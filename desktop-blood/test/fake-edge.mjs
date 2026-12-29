// A local stand-in for the edge, for running the Blood client end to end without touching prod:
// PKCE sign-in (/auth/app/*), the computer API routes the client calls (feed, events, turns,
// sessions) and the /live socket, with a fake agent that streams a reply to every message.
// No dependencies: node:http plus a minimal RFC 6455 server.
//
//   node test/fake-edge.mjs [port]      # prints the edge URL; OC_EDGE=<url> ocdesk
//
// The API key `osb_test` is accepted as a bearer. /auth/app/authorize signs in at once and
// redirects back to the app with a code (no login page).
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 8787)
const API = '/api/managed-agents/computer'
const ACCESS_LIFE = Number(process.env.FAKE_ACCESS_LIFE ?? 900)
const log = (...a) => console.error('[fake-edge]', ...a)

// ---- State ---------------------------------------------------------------------------------

let version = 0
const sessions = new Map() // id -> row (+ v: version it last changed at)
const events = new Map() // id -> event[]
let seq = 0
const codes = new Map() // code -> { challenge, redirect }
const refresh = new Map() // refresh token -> device
const access = new Set(['osb_test'])
const sockets = new Set()

const iso = (ms) => new Date(ms).toISOString()
const id16 = (p) => p + randomBytes(10).toString('hex').slice(0, 16)

function touch(row) {
  version += 1
  row.v = version
  sessions.set(row.id, row)
  pushFeed()
}

function addEvent(sessionId, type, data, via, turnId) {
  seq += 1
  const e = { id: `ev_${seq}`, seq, createdAt: iso(Date.now()), sessionId, turnId, type, actor: { via, name: via === 'agent' ? 'Agent' : 'You' }, data }
  if (!events.has(sessionId)) events.set(sessionId, [])
  events.get(sessionId).push(e)
  for (const s of sockets) {
    if (!s.subs.has(`events:${sessionId}`)) continue
    send(s, { t: 'events', session: sessionId, from: `e${seq - 1}`, to: `e${seq}`, events: [e] })
  }
  return e
}

function seed() {
  const now = Date.now()
  const threads = [
    ['Fix login redirect loop', 'The callback now keeps the original path.', 'running'],
    ['Stripe webhook retries', 'Retries back off exponentially; PR is open.', 'idle'],
    ['Weekly usage report', 'Sent the report for last week.', 'idle'],
    ['Tidy the sidebar by prompt', 'Grouped threads by the prompt that started them.', 'idle'],
  ]
  threads.forEach(([title, last, status], i) => {
    const id = `cs_seed${i}aaaaaaaaaaa`.slice(0, 19)
    const at = now - i * 3_600_000
    sessions.set(id, { kind: 'session', id, title, agentTitle: title, status, archived: false, lastActiveAt: iso(at), lastText: last, page: { summary: last }, v: 0 })
    addEvent(id, 'message.received', { input: `Can you take a look at: ${title.toLowerCase()}?` }, 'user', 'tn_seed')
    addEvent(id, 'message.completed', { text: `On it. ${last}` }, 'agent', 'tn_seed')
  })
}
seed()

// ---- The fake agent: streams a reply over deltas, then completes ----------------------------

/** Blocks streaming now, by session, for `block` asks. */
const blocks = new Map()

function agentReply(sessionId, turnId, input) {
  const row = sessions.get(sessionId)
  row.status = 'running'
  touch(row)
  const reply = `Got it: "${String(input).slice(0, 60)}". Here’s what I did — read the code, made the change, and ran the tests. All green ✅`
  const words = reply.split(' ')
  let text = ''
  let i = 0
  const blockId = `blk_${seq}`
  blocks.set(sessionId, { blockId, turnId, get text() { return text } })
  const tick = setInterval(() => {
    if (i >= words.length) {
      clearInterval(tick)
      blocks.delete(sessionId)
      addEvent(sessionId, 'message.completed', { text: reply }, 'agent', turnId)
      row.status = 'idle'
      row.lastText = reply
      row.lastActiveAt = iso(Date.now())
      touch(row)
      return
    }
    const piece = (i ? ' ' : '') + words[i++]
    // Like the real edge: UTF-16 code units, a JavaScript string's length.
    const offset = text.length
    text += piece
    for (const s of sockets) {
      if (!s.subs.has(`deltas:${sessionId}`)) continue
      send(s, { t: 'delta', session: sessionId, type: 'message.delta', turnId, data: { blockId, text: piece }, offset, ...(offset === 0 ? { whole: true } : {}) })
    }
  }, 80)
}

// ---- HTTP ----------------------------------------------------------------------------------

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const fail = (res, status, code, extra = {}) => json(res, status, { error: { code, message: code, ...extra } })
const body = (req) => new Promise((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)) })
const strip = ({ v, ...row }) => row

function issue(device) {
  const tok = `acc_${randomBytes(12).toString('hex')}`
  const ref = `ref_${randomBytes(12).toString('hex')}`
  access.add(tok)
  refresh.set(ref, device)
  setTimeout(() => access.delete(tok), ACCESS_LIFE * 1000 + 60_000).unref()
  return { access_token: tok, token_type: 'Bearer', expires_in: ACCESS_LIFE, refresh_token: ref, device_id: device }
}

function authed(req) {
  const h = req.headers.authorization ?? ''
  return h.startsWith('Bearer ') && access.has(h.slice(7))
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const path = url.pathname
  log(req.method, path + (url.search.length > 80 ? url.search.slice(0, 80) + '…' : url.search))

  if (path === '/auth/app/authorize' && req.method === 'GET') {
    const q = url.searchParams
    if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return fail(res, 400, 'bad_challenge')
    const redirect = q.get('redirect_uri') ?? ''
    if (!/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect)) return fail(res, 400, 'bad_redirect')
    const code = randomBytes(16).toString('hex')
    codes.set(code, { challenge: q.get('code_challenge'), redirect })
    res.writeHead(302, { location: `${redirect}?code=${code}&state=${encodeURIComponent(q.get('state') ?? '')}` })
    return res.end()
  }
  if (path === '/auth/app/token' && req.method === 'POST') {
    if (!String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded')) return fail(res, 400, 'not_form')
    const f = new URLSearchParams(await body(req))
    if (f.get('grant_type') === 'authorization_code') {
      const c = codes.get(f.get('code') ?? '')
      codes.delete(f.get('code') ?? '')
      if (!c) return fail(res, 400, 'invalid_grant')
      if (c.redirect !== f.get('redirect_uri')) return fail(res, 400, 'invalid_grant')
      const challenge = createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url')
      if (challenge !== c.challenge) return fail(res, 400, 'invalid_grant')
      return json(res, 200, issue(`dev_${randomBytes(6).toString('hex')}`))
    }
    if (f.get('grant_type') === 'refresh_token') {
      const dev = refresh.get(f.get('refresh_token') ?? '')
      refresh.delete(f.get('refresh_token') ?? '')
      if (!dev) return fail(res, 400, 'invalid_grant')
      return json(res, 200, issue(dev))
    }
    return fail(res, 400, 'unsupported_grant_type')
  }
  if (path.startsWith('/auth/app/devices/') && req.method === 'DELETE') {
    res.writeHead(204)
    return res.end()
  }

  if (!path.startsWith(API)) return fail(res, 404, 'not_found')
  if (!authed(req)) return fail(res, 401, 'unauthorized')
  if (req.headers['x-oc-app'] !== '1') return fail(res, 400, 'missing_x_oc_app')
  const sub = path.slice(API.length)

  if (sub === '/feed' && req.method === 'GET') {
    const after = url.searchParams.get('after')
    const since = after ? Number(after.slice(1)) : -1
    if (after && (Number.isNaN(since) || since > version)) return fail(res, 409, 'reset', { cursor: undefined })
    const rows = [...sessions.values()].filter((r) => r.v > since).map(strip)
    return json(res, 200, { from: after ?? null, to: `c${version}`, more: false, rows, gone: [], version: 1 })
  }
  let m
  if ((m = sub.match(/^\/sessions\/([^/]+)\/events$/)) && req.method === 'GET') {
    const list = events.get(m[1])
    if (!list) return fail(res, 404, 'not_found')
    const after = url.searchParams.get('after')
    const picked = after ? list.filter((e) => e.seq > Number(after.slice(1))) : list.slice(-Number(url.searchParams.get('limit') ?? 200))
    return json(res, 200, { events: picked, lastSeq: seq, hasMore: false, cursor: `e${seq}`, earlier: false })
  }
  if ((m = sub.match(/^\/sessions\/([^/]+)\/turns$/)) && req.method === 'POST') {
    const row = sessions.get(m[1])
    if (!row) return fail(res, 404, 'not_found')
    const b = JSON.parse(await body(req))
    if (!/^tn_[0-9a-hjkmnp-tv-z]{12}$/.test(b.id) || req.headers['idempotency-key'] !== b.id) return fail(res, 400, 'bad_turn')
    addEvent(row.id, 'message.received', { input: b.input }, 'user', b.id)
    row.lastActiveAt = iso(Date.now())
    touch(row)
    setTimeout(() => agentReply(row.id, b.id, b.input), 300)
    return json(res, 202, { id: b.id })
  }
  if (sub === '/sessions' && req.method === 'POST') {
    const b = JSON.parse(await body(req))
    if (!/^cs_[0-9a-hjkmnp-tv-z]{16}$/.test(b.id)) return fail(res, 400, 'bad_id')
    const title = String(b.input).split('\n')[0].slice(0, 48)
    const row = { kind: 'session', id: b.id, title, status: 'running', archived: false, lastActiveAt: iso(Date.now()), lastText: '', page: { summary: '' } }
    events.set(b.id, [])
    addEvent(b.id, 'message.received', { input: b.input }, 'user', b.turnId)
    touch(row)
    setTimeout(() => agentReply(row.id, b.turnId, b.input), 300)
    return json(res, 201, strip(row))
  }
  return fail(res, 404, 'not_found')
})

// ---- The /live socket ----------------------------------------------------------------------

function pushFeed() {
  for (const s of sockets) {
    if (s.feed === undefined) continue
    const since = Number(s.feed.slice(1))
    const rows = [...sessions.values()].filter((r) => r.v > since).map(strip)
    if (!rows.length) continue
    send(s, { t: 'feed', from: s.feed, to: `c${version}`, rows, gone: [], version: 1 })
    s.feed = `c${version}`
  }
}

function frame(op, payload) {
  const n = payload.length
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h })()
  return Buffer.concat([head, payload])
}
function send(s, obj) {
  if (!s.sock.destroyed) s.sock.write(frame(1, Buffer.from(JSON.stringify(obj))))
}

function onFrame(s, text) {
  let f
  try { f = JSON.parse(text) } catch { return }
  log('live <-', text.length > 120 ? text.slice(0, 120) + '…' : text)
  if (f.t === 'hello') return send(s, { t: 'ready', protocol: 1 })
  if (f.t === 'ping') return send(s, { t: 'pong' })
  if (f.t === 'auth') { if (access.has(f.token)) s.token = f.token; return }
  if (f.t === 'unsub') { s.subs.delete(f.stream); if (f.stream === 'feed') s.feed = undefined; return }
  if (f.t === 'block') {
    const b = blocks.get(f.session)
    if (b && b.blockId === f.blockId) send(s, { t: 'delta', session: f.session, type: 'message.delta', turnId: b.turnId, data: { blockId: b.blockId, text: b.text }, offset: 0, whole: true })
    return
  }
  if (f.t === 'sub') {
    s.subs.add(f.stream)
    if (f.stream === 'feed') {
      s.feed = f.after ?? `c${version}`
      send(s, { t: 'subd', stream: 'feed', head: `c${version}` })
      pushFeed()
    } else if (f.stream.startsWith('events:')) {
      const id = f.stream.slice(7)
      send(s, { t: 'subd', stream: f.stream, head: `e${seq}` })
      const after = f.after ? Number(f.after.slice(1)) : seq
      const missed = (events.get(id) ?? []).filter((e) => e.seq > after)
      if (missed.length) send(s, { t: 'events', session: id, from: f.after, to: `e${seq}`, events: missed })
    } else {
      send(s, { t: 'subd', stream: f.stream, head: null })
    }
  }
}

server.on('upgrade', (req, sock) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim())
  const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
  if (url.pathname !== `${API}/live` || !protocols.includes('oc.live.v1') || !access.has(bearer)) {
    log('live: refused upgrade', url.pathname, protocols, bearer ? 'token?' : 'no token')
    sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    return
  }
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: oc.live.v1\r\n\r\n`)
  const s = { sock, subs: new Set(), feed: undefined, token: bearer }
  sockets.add(s)
  log('live: connected')
  let buf = Buffer.alloc(0)
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      if (buf.length < 2) return
      const op = buf[0] & 15
      let len = buf[1] & 127
      let at = 2
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4 }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10 }
      const masked = (buf[1] & 128) !== 0
      if (buf.length < at + (masked ? 4 : 0) + len) return
      const mask = masked ? buf.subarray(at, at + 4) : null
      at += masked ? 4 : 0
      const payload = Buffer.from(buf.subarray(at, at + len))
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      buf = buf.subarray(at + len)
      if (op === 1) onFrame(s, payload.toString('utf8'))
      else if (op === 8) { sock.end(frame(8, payload.subarray(0, 2))); }
      else if (op === 9) sock.write(frame(10, payload))
    }
  })
  sock.on('close', () => { sockets.delete(s); log('live: closed') })
  sock.on('error', () => sockets.delete(s))
})

server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`))
