'use strict'

// Tests for server/data.mjs proxy behavior: DISPLAY_SOCKS_PROXY routes all
// external requests through a SOCKS5 proxy, local Mempool targets stay
// direct, DISPLAY_FORCE_TOR fails closed, and a broken proxy never falls
// back to direct connections. data.mjs runs against an isolated server
// directory; every network peer is an in-process fake — no real network.

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const net = require('node:net')
const http = require('node:http')
const { test } = require('node:test')

const root = join(__dirname, '..')
const u16 = (port) => Buffer.from([(port >> 8) & 0xff, port & 0xff])

// parse a CONNECT request; returns { addr, port, consumed } or null when
// the bytes are incomplete
const tryParseRequest = (buf) => {
  if (buf.length < 5) return null
  const atyp = buf[3]
  if (atyp === 0x01) {
    if (buf.length < 10) return null
    return { addr: [...buf.slice(4, 8)].join('.'), port: buf.readUInt16BE(8), consumed: 10 }
  }
  if (atyp === 0x03) {
    const len = buf[4]
    if (buf.length < 5 + len + 2) return null
    return {
      addr: buf.slice(5, 5 + len).toString('latin1'),
      port: buf.readUInt16BE(5 + len),
      consumed: 5 + len + 2,
    }
  }
  return null
}

// fake SOCKS5 server: logs every CONNECT target as "addr:port"; CONNECTs to
// pipePorts are piped to 127.0.0.1:<port>, everything else gets accepted and
// closed (simulating an unreachable https peer)
const startFakeSocks = (pipePorts = []) =>
  new Promise((resolve) => {
    const connectLog = []
    const server = net.createServer((c) => {
      let pending = Buffer.alloc(0)
      let stage = 'greet'
      c.on('error', () => {})
      c.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk])
        if (stage === 'greet' && pending.length >= 3) {
          pending = pending.slice(3)
          c.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
        if (stage === 'request') {
          const req = tryParseRequest(pending)
          if (!req) return
          connectLog.push(`${req.addr}:${req.port}`)
          pending = pending.slice(req.consumed)
          stage = 'done'
          c.write(Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0]), u16(req.port)]))
          if (pipePorts.includes(req.port)) {
            const upstream = net.connect(req.port, '127.0.0.1')
            upstream.on('error', () => {})
            c.pipe(upstream)
            upstream.pipe(c)
          } else {
            setTimeout(() => c.destroy(), 10)
          }
        }
      })
    })
    server.listen(0, '127.0.0.1', () =>
      resolve({ port: server.address().port, connectLog, close: () => new Promise((r) => server.close(r)) }),
    )
  })

// fake Mempool instance serving the endpoints data.mjs hits on the plain
// theme, counting every request
const startFakeMempool = () =>
  new Promise((resolve) => {
    const hits = []
    const server = http.createServer((req, res) => {
      hits.push(req.url)
      if (req.url === '/api/v1/blocks') {
        res.end(JSON.stringify([{ height: 875001 }]))
      } else if (req.url === '/api/v1/prices') {
        res.end(JSON.stringify({ USD: 60000 }))
      } else {
        res.statusCode = 404
        res.end()
      }
    })
    server.listen(0, '127.0.0.1', () =>
      resolve({ port: server.address().port, hits, close: () => new Promise((r) => server.close(r)) }),
    )
  })

// isolated server/ copy: data.mjs + helpers.mjs, node_modules symlink, and a
// sentinel data.json that failing runs must leave untouched
const makeServerDir = () => {
  const serverDir = join(mkdtempSync(join(tmpdir(), 'kd-data-')), 'server')
  mkdirSync(serverDir)
  copyFileSync(join(root, 'data.mjs'), join(serverDir, 'data.mjs'))
  copyFileSync(join(root, 'helpers.mjs'), join(serverDir, 'helpers.mjs'))
  copyFileSync(join(root, 'socks.mjs'), join(serverDir, 'socks.mjs'))
  symlinkSync(join(root, 'node_modules'), join(serverDir, 'node_modules'), 'dir')
  mkdirSync(join(serverDir, 'data'))
  writeFileSync(join(serverDir, 'data', 'data.json'), JSON.stringify({ sentinel: true }))
  return serverDir
}

// spawn asynchronously: spawnSync would block this process's event loop,
// which owns the fake servers the child talks to
const runData = async (serverDir, env = {}) => {
  let stdout = ''
  let stderr = ''
  const status = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['data.mjs'], {
      cwd: serverDir,
      env: {
        ...process.env,
        DISPLAY_THEME: 'plain',
        DISPLAY_RATE1: 'USD',
        DISPLAY_RATE2: 'EUR',
        MEMPOOL_BASE_URL: '',
        DISPLAY_SOCKS_PROXY: '',
        DISPLAY_FORCE_TOR: '',
        ...env,
      },
    })
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) => resolve(code))
  })
  return { status, stdout, stderr }
}

const readJson = (serverDir) => JSON.parse(readFileSync(join(serverDir, 'data', 'data.json'), 'utf8'))

test('skips public requests when Tor is required but no proxy is set', async () => {
  const mempool = await startFakeMempool()
  const serverDir = makeServerDir()
  try {
    // local Mempool keeps updating; the public quote is skipped, not sent
    // directly
    const run = await runData(serverDir, {
      MEMPOOL_BASE_URL: `http://127.0.0.1:${mempool.port}`,
      DISPLAY_FORCE_TOR: 'true',
    })
    assert.equal(run.status, 0)
    assert.ok(run.stderr.includes('skipping public requests'), `stderr: ${run.stderr}`)
    const data = readJson(serverDir)
    assert.equal(data.block.height, 875001)
    assert.equal(data.quote, null)
  } finally {
    await mempool.close()
  }
})

test('skipping public requests yields null fields for external targets', async () => {
  const mempool = await startFakeMempool()
  const serverDir = makeServerDir()
  try {
    // mempool.test is external-classified: with the proxy missing and Tor
    // required, its requests are skipped instead of going out directly
    const run = await runData(serverDir, {
      MEMPOOL_BASE_URL: `http://mempool.test:${mempool.port}`,
      DISPLAY_FORCE_TOR: 'true',
    })
    assert.equal(run.status, 0)
    assert.equal(mempool.hits.length, 0)
    assert.equal(readJson(serverDir).block, null)
  } finally {
    await mempool.close()
  }
})

test('routes external requests through the SOCKS proxy', async () => {
  const mempool = await startFakeMempool()
  const socks = await startFakeSocks([mempool.port])
  const serverDir = makeServerDir()
  try {
    const run = await runData(serverDir, {
      MEMPOOL_BASE_URL: `http://mempool.test:${mempool.port}`,
      DISPLAY_SOCKS_PROXY: `127.0.0.1:${socks.port}`,
      DISPLAY_FORCE_TOR: 'true',
    })
    assert.equal(run.status, 0)
    assert.ok(
      socks.connectLog.includes(`mempool.test:${mempool.port}`),
      `mempool CONNECT missing in: ${socks.connectLog}`,
    )
    assert.ok(
      socks.connectLog.includes('www.bitcoin-quotes.com:443'),
      `quote CONNECT missing in: ${socks.connectLog}`,
    )
    const data = readJson(serverDir)
    assert.equal(data.block.height, 875001)
    assert.equal(data.rates[0].rate, 60000)
    // the fake proxy accepts the TLS CONNECT and then drops the socket, so
    // the quote fetch fails — but it still went through the proxy
    assert.equal(data.quote, null)
  } finally {
    await Promise.all([mempool.close(), socks.close()])
  }
})

test('local Mempool bypasses the proxy', async () => {
  const mempool = await startFakeMempool()
  const socks = await startFakeSocks([])
  const serverDir = makeServerDir()
  try {
    const run = await runData(serverDir, {
      MEMPOOL_BASE_URL: `http://127.0.0.1:${mempool.port}`,
      DISPLAY_SOCKS_PROXY: `127.0.0.1:${socks.port}`,
    })
    assert.equal(run.status, 0)
    assert.ok(mempool.hits.length >= 2, `mempool hits: ${mempool.hits}`)
    assert.ok(
      !socks.connectLog.some((entry) => entry.includes('127.0.0.1')),
      `local target went through the proxy: ${socks.connectLog}`,
    )
    assert.equal(readJson(serverDir).block.height, 875001)
  } finally {
    await Promise.all([mempool.close(), socks.close()])
  }
})

test('an unreachable proxy yields null data without direct fallback', async () => {
  const mempool = await startFakeMempool()
  const serverDir = makeServerDir()
  try {
    // port 1 on localhost: nothing listens there, connections are refused
    const run = await runData(serverDir, {
      MEMPOOL_BASE_URL: `http://mempool.test:${mempool.port}`,
      DISPLAY_SOCKS_PROXY: '127.0.0.1:1',
    })
    assert.equal(run.status, 0)
    assert.equal(mempool.hits.length, 0, 'mempool was reached directly')
    assert.equal(readJson(serverDir).block, null)
  } finally {
    await mempool.close()
  }
})

test('invalid DISPLAY_SOCKS_PROXY fails without direct requests', async () => {
  const serverDir = makeServerDir()
  const run = await runData(serverDir, { DISPLAY_SOCKS_PROXY: 'nohost' })
  assert.equal(run.status, 1)
  assert.ok(run.stderr.includes('Invalid DISPLAY_SOCKS_PROXY'), `stderr: ${run.stderr}`)
  assert.deepEqual(readJson(serverDir), { sentinel: true })
})
