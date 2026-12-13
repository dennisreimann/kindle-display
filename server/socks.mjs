// SOCKS5 CONNECT tunnel (RFC 1928) used by data.mjs to route external
// requests through a SOCKS5 proxy such as Tor. No dependencies: the target
// address is sent to the proxy (FQDN or IP literal), so hostname resolution
// happens on the proxy side — with Tor, DNS resolves inside the circuit.
import net from 'node:net'
import tls from 'node:tls'

const u16 = (port) => Buffer.from([(port >> 8) & 0xff, port & 0xff])

// parse a "host:port" proxy address; returns { host, port } or null.
// IPv6 hosts are written bracketed ("[::1]:9050") and returned bare.
export const parseSocksProxy = (value) => {
  const raw = (value || '').trim()
  const i = raw.lastIndexOf(':')
  if (i < 1) return null
  const host = raw.slice(0, i)
  const port = Number(raw.slice(i + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host: host.replace(/^\[(.*)\]$/, '$1'), port }
}

const ipv6Bytes = (host) => {
  const [headRaw, tailRaw = ''] = host.split('::')
  const head = headRaw ? headRaw.split(':') : []
  const tail = tailRaw ? tailRaw.split(':') : []
  const groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
  return Buffer.from(groups.flatMap((g) => {
    const n = parseInt(g || '0', 16)
    return [(n >> 8) & 0xff, n & 0xff]
  }))
}

// CONNECT request with the target: FQDN (ATYP 03) so the proxy resolves the
// name, or IP literals via ATYP 01/04
const connectRequest = (host, port) => {
  if (net.isIPv4(host)) {
    return Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x01]),
      Buffer.from(host.split('.').map(Number)),
      u16(port),
    ])
  }
  if (net.isIPv6(host)) {
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), ipv6Bytes(host), u16(port)])
  }
  const name = Buffer.from(host, 'latin1')
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, u16(port)])
}

// parse the variable-length CONNECT reply; returns { rep, consumed } or null
// while the bytes are incomplete
const tryParseReply = (buf) => {
  if (buf.length < 4) return null
  const atyp = buf[3]
  const len = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? buf[4] : -1
  if (len < 0) return null
  const consumed = atyp === 0x03 ? 5 + len + 2 : 4 + len + 2
  if (buf.length < consumed) return null
  return { rep: buf[1], consumed }
}

// open a SOCKS5 CONNECT tunnel to host:port via the proxy and resolve with a
// socket usable as http(s).request's createConnection result: a plain socket
// for http targets, a TLS socket (servername set, verification per insecure)
// for https targets. Rejects on TCP errors, handshake errors, or timeout.
export const socksTunnel = ({
  proxy,
  host,
  port,
  tls: useTls = false,
  insecure = false,
  timeoutMs = 15000,
}) =>
  new Promise((resolve, reject) => {
    let settled = false
    let socket
    const timer = setTimeout(
      () => fail(new Error(`SOCKS5: tunnel to ${host}:${port} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    function fail(err) {
      socket?.destroy()
      settle(reject, err)
    }

    socket = net.connect(proxy.port, proxy.host, () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]))
    })
    socket.once('error', (err) => fail(new Error(`SOCKS5: proxy connection failed: ${err.message}`)))
    socket.once('close', () => {
      if (!settled) fail(new Error('SOCKS5: proxy closed the connection during the handshake'))
    })

    let stage = 'greet'
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greet' && buf.length >= 2) {
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          return fail(new Error(`SOCKS5: proxy rejected the auth method (0x${buf[1]?.toString(16)})`))
        }
        buf = buf.slice(2)
        stage = 'connect'
        socket.write(connectRequest(host.replace(/^\[(.*)\]$/, '$1'), port))
      }
      if (stage === 'connect') {
        const reply = tryParseReply(buf)
        if (!reply) return
        if (reply.rep !== 0x00) {
          return fail(new Error(`SOCKS5: CONNECT to ${host}:${port} failed (reply 0x${reply.rep.toString(16)})`))
        }
        stage = 'done'
        socket.removeAllListeners('close')
        socket.once('close', () => {})
        if (useTls) {
          const tlsSocket = tls.connect(
            {
              socket,
              servername: host.replace(/^\[(.*)\]$/, '$1'),
              rejectUnauthorized: !insecure,
            },
            () => settle(resolve, tlsSocket),
          )
          tlsSocket.once('error', (err) => fail(err))
        } else {
          settle(resolve, socket)
        }
      }
    })
  })
