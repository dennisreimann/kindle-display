'use strict'

// Tests for server/socks.mjs: SOCKS5 CONNECT tunnel used by data.mjs to route
// external requests through a SOCKS5 proxy (e.g. Tor). All tests run against
// in-process fake SOCKS5 servers and a local HTTP target; no real network.

const assert = require('node:assert/strict')
const net = require('node:net')
const http = require('node:http')
const { test } = require('node:test')

const u16 = (port) => Buffer.from([(port >> 8) & 0xff, port & 0xff])

// parse a CONNECT request (VER CMD RSV ATYP ADDR... PORT); returns
// { atyp, addr, addrBytes, port } or null while the bytes are incomplete
const tryParseRequest = (buf) => {
  if (buf.length < 5) return null
  const atyp = buf[3]
  if (atyp === 0x01) {
    if (buf.length < 10) return null
    return {
      atyp,
      addr: [...buf.slice(4, 8)].join('.'),
      addrBytes: buf.slice(4, 8),
      port: buf.readUInt16BE(8),
      consumed: 10,
    }
  }
  if (atyp === 0x04) {
    if (buf.length < 22) return null
    return {
      atyp,
      addr: buf.slice(4, 20).toString('hex'),
      addrBytes: buf.slice(4, 20),
      port: buf.readUInt16BE(20),
      consumed: 22,
    }
  }
  if (atyp === 0x03) {
    const len = buf[4]
    if (buf.length < 5 + len + 2) return null
    return {
      atyp,
      addr: buf.slice(5, 5 + len).toString('latin1'),
      addrBytes: buf.slice(5, 5 + len),
      port: buf.readUInt16BE(5 + len),
      consumed: 5 + len + 2,
    }
  }
  return null
}

const connectReply = (port, rep) =>
  Buffer.concat([Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0]), u16(port)])

// fake SOCKS5 server. modes:
//  - ok-pipe: handshake succeeds, pipe the client to targetHost:targetPort
//  - no-auth-options: reject the greeting with "no acceptable methods"
//  - connect-fail: reply with a non-zero CONNECT error code
//  - accept-then-close: complete the handshake, then destroy the socket
const startFakeSocks = (mode, { targetHost, targetPort } = {}) =>
  new Promise((resolve) => {
    const state = { greeting: [], connect: [], targetCount: 0 }
    const server = net.createServer((c) => {
      let pending = Buffer.alloc(0)
      let stage = 'greet'
      c.on('error', () => {})
      c.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk])
        if (stage === 'greet' && pending.length >= 3) {
          state.greeting.push(pending.slice(0, 3))
          pending = pending.slice(3)
          c.write(Buffer.from([0x05, mode === 'no-auth-options' ? 0xff : 0x00]))
          stage = 'request'
        }
        if (stage === 'request') {
          const req = tryParseRequest(pending)
          if (!req) return
          state.connect.push(req)
          pending = pending.slice(req.consumed)
          stage = 'done'
          if (mode === 'connect-fail') {
            c.write(connectReply(req.port, 0x01))
            c.end()
            return
          }
          c.write(connectReply(req.port, 0x00))
          if (mode === 'ok-pipe') {
            const upstream = net.connect(targetPort, targetHost)
            upstream.on('error', () => {})
            state.targetCount++
            c.pipe(upstream)
            upstream.pipe(c)
          } else if (mode === 'accept-then-close') {
            setTimeout(() => c.destroy(), 10)
          }
        }
      })
    })
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        state,
        close: () => new Promise((r) => server.close(r)),
      }),
    )
  })

// local plain-HTTP target the fake proxy pipes to
const startHttpTarget = () =>
  new Promise((resolve) => {
    const hits = []
    const server = http.createServer((req, res) => {
      hits.push(req.url)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify([{ height: 875001 }]))
    })
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        hits,
        close: () => new Promise((r) => server.close(r)),
      }),
    )
  })

test('parses host:port, [IPv6]:port, and rejects malformed values', async () => {
  const { parseSocksProxy } = await import('../socks.mjs')
  assert.deepEqual(parseSocksProxy('127.0.0.1:9050'), {
    host: '127.0.0.1',
    port: 9050,
  })
  assert.deepEqual(parseSocksProxy('host.docker.internal:9050'), {
    host: 'host.docker.internal',
    port: 9050,
  })
  assert.deepEqual(parseSocksProxy('[::1]:9050'), { host: '::1', port: 9050 })
  assert.equal(parseSocksProxy('localhost'), null)
  assert.equal(parseSocksProxy('host:0'), null)
  assert.equal(parseSocksProxy('host:99999'), null)
  assert.equal(parseSocksProxy(''), null)
})

test('tunnels an http target through the proxy with FQDN addressing', async () => {
  const { socksTunnel } = await import('../socks.mjs')
  const target = await startHttpTarget()
  const socks = await startFakeSocks('ok-pipe', {
    targetHost: '127.0.0.1',
    targetPort: target.port,
  })
  try {
    const tunnel = socksTunnel({
      proxy: { host: '127.0.0.1', port: socks.port },
      host: 'mempool.test',
      port: target.port,
    })
    const res = await new Promise((resolve, reject) => {
      const req = http.request(
        `http://mempool.test:${target.port}/api/v1/blocks`,
        // createConnection must not return anything: a truthy return value
      // (the promise) would make node use the promise itself as the socket
      { createConnection: (opts, cb) => { tunnel.then((s) => cb(null, s), cb) } },
        resolve,
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(res.statusCode, 200)
    const body = JSON.parse(
      await new Promise((resolve, reject) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks).toString()))
        res.on('error', reject)
      }),
    )
    assert.equal(body[0].height, 875001)
    // greeting offered no-auth only, CONNECT addressed the FQDN, not an IP
    assert.deepEqual([...socks.state.greeting[0]], [0x05, 0x01, 0x00])
    const req = socks.state.connect[0]
    assert.equal(req.atyp, 0x03)
    assert.equal(req.addr, 'mempool.test')
    assert.equal(req.port, target.port)
    assert.ok(target.hits.includes('/api/v1/blocks'))
  } finally {
    await Promise.all([socks.close(), target.close()])
  }
})

test('uses ATYP 01 for IPv4-literal targets', async () => {
  const { socksTunnel } = await import('../socks.mjs')
  const target = await startHttpTarget()
  const socks = await startFakeSocks('ok-pipe', {
    targetHost: '127.0.0.1',
    targetPort: target.port,
  })
  let tunnelSocket
  try {
    tunnelSocket = await socksTunnel({
      proxy: { host: '127.0.0.1', port: socks.port },
      host: '127.0.0.1',
      port: target.port,
    })
    const req = socks.state.connect[0]
    assert.equal(req.atyp, 0x01)
    assert.equal(req.addrBytes.length, 4)
    assert.deepEqual([...req.addrBytes], [127, 0, 0, 1])
    assert.equal(req.port, target.port)
  } finally {
    tunnelSocket?.destroy()
    await Promise.all([socks.close(), target.close()])
  }
})

test('rejects when the proxy offers no acceptable method', async () => {
  const { socksTunnel } = await import('../socks.mjs')
  const socks = await startFakeSocks('no-auth-options')
  try {
    await assert.rejects(
      socksTunnel({
        proxy: { host: '127.0.0.1', port: socks.port },
        host: 'mempool.test',
        port: 80,
        timeoutMs: 3000,
      }),
      /SOCKS5/,
    )
    assert.equal(socks.state.connect.length, 0)
  } finally {
    await socks.close()
  }
})

test('rejects on non-zero CONNECT reply', async () => {
  const { socksTunnel } = await import('../socks.mjs')
  const socks = await startFakeSocks('connect-fail')
  try {
    await assert.rejects(
      socksTunnel({
        proxy: { host: '127.0.0.1', port: socks.port },
        host: 'mempool.test',
        port: 80,
        timeoutMs: 3000,
      }),
      /SOCKS5/,
    )
  } finally {
    await socks.close()
  }
})

test('wraps https targets in TLS; the failure after the proxy accepts is not a SOCKS error', async () => {
  const { socksTunnel } = await import('../socks.mjs')
  const socks = await startFakeSocks('accept-then-close')
  try {
    await assert.rejects(
      socksTunnel({
        proxy: { host: '127.0.0.1', port: socks.port },
        host: 'www.bitcoin-quotes.com',
        port: 443,
        tls: true,
        timeoutMs: 3000,
      }),
      // the SOCKS handshake itself succeeded, so the rejection must come
      // from the TLS stage, not be prefixed with the SOCKS5 error marker
      (err) => {
        assert.ok(
          !err.message.startsWith('SOCKS5:'),
          `expected a TLS-stage error, got: ${err.message}`,
        )
        return true
      },
    )
    const req = socks.state.connect[0]
    assert.equal(req.addr, 'www.bitcoin-quotes.com')
    assert.equal(req.port, 443)
  } finally {
    await socks.close()
  }
})
