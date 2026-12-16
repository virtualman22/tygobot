/**
 * server.js — the poker room server (HTTP + WebSocket), running inside the bot on Railway.
 *
 *   Needs:    PORT (Railway sets it; generate a public domain for the service), SITE_URL, BRIDGE_SECRET
 *   Site:     config 'poker_ws_url' = wss://<railway domain>/poker
 *   Auth:     poker.php signs { uid, name, avatar, eid, play, staff, exp } with HMAC-SHA256 over the bridge secret;
 *             the browser sends it as its first message. Only pages on SITE_URL may connect (Origin check).
 *   Config:   fetched from the site (api_bridge action poker_config) when a room opens, then checked again every 10 s
 *             while someone has the table open (every minute otherwise) and when staff press RELOAD SETTINGS;
 *             a change saved on the site is applied in place, before or during play (see Tournament.applyConfig)
 *   Results:  final standings go back to the site (poker_result) and are retried until the site says ok
 *   Wake:     POST /bridge/wake with "Authorization: Bearer <bridge secret>": the site calls it when it writes an event, so
 *             the bot fetches at once instead of polling the site every few seconds (bridge.js)
 *   Restarts: every room is saved to SQLite (poker_rooms) a couple of times a second at most; see tournament.js fromJSON
 */
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { db } = require('../db');
const bridge = require('../bridge');
const { Tournament } = require('./tournament');

db.exec(`CREATE TABLE IF NOT EXISTS poker_rooms (
  eid TEXT PRIMARY KEY, data TEXT NOT NULL, status TEXT, result_sent INTEGER DEFAULT 0, updated_at INTEGER
)`);

const SECRET = process.env.BRIDGE_SECRET || '';
const SITE = (process.env.SITE_URL || '').replace(/\/+$/, '').replace(/^(?!https?:\/\/)(?=.)/, 'https://');
const TICK_MS = 250;
const SAVE_MS = 1500;
const MAX_MSG = 4096;

const rooms = new Map();           // eid -> room
let started = false;

// ───────────── auth ─────────────
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function verifyToken(tok) {
  if (!SECRET || typeof tok !== 'string' || tok.length > 2000) return null;
  const [body, sig] = tok.split('.');
  if (!body || !sig) return null;
  const want = b64u(crypto.createHmac('sha256', SECRET).update('poker:' + body).digest());
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let d;
  try { d = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { return null; }
  if (!d || !d.uid || !d.eid || !(Number(d.exp) > Date.now() / 1000)) return null;
  return { uid: String(d.uid), name: String(d.name || 'Player').slice(0, 32), avatar: String(d.avatar || '').slice(0, 300),
    eid: String(d.eid), play: !!d.play && !d.guest, staff: !!d.staff && !d.guest, guest: !!d.guest };
}

function originOk(origin) {
  if (!SITE) return true;
  if (!origin) return false;
  try {
    const want = new URL(SITE).hostname.replace(/^www\./, '');
    const got = new URL(origin).hostname.replace(/^www\./, '');
    const extra = (process.env.POKER_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    return got === want || extra.includes(got);
  } catch { return false; }
}

// ───────────── rooms ─────────────
async function fetchConfig(eid) {
  if (!bridge.enabled()) return { eid, title: 'Poker tournament' };
  const j = await bridge.api('POST', { action: 'poker_config', eid }, '', 20_000);
  if (!j || !j.ok) throw new Error(j && j.error ? j.error : 'The site did not send the tournament settings');
  // approved: the approved sign-ups (missing from an older site version: then the table just does not list them)
  return { ...(j.poker || {}), eid, title: j.event?.title || 'Poker tournament', approved: Array.isArray(j.approved) ? j.approved : undefined };
}

/**
 * Keeps a room on the settings saved on the site: polled every SYNC_MS while someone has the table open (SYNC_IDLE_MS
 * otherwise) and right after a room loads. Only a change on the site is applied (room.cfgFp), so a setting the
 * tournament keeps after the start (starting stack, seats) is not announced again on every poll. force: staff pressed
 * SYNC, errors are thrown to them.
 */
const SYNC_MS = 10_000, SYNC_IDLE_MS = 60_000;
const cfgPrint = cfg => JSON.stringify({ ...cfg, approved: undefined });   // the settings alone: approvals are not a settings change
async function syncConfig(room, force = false) {
  if (!bridge.enabled() || room.syncing || room.t.status === 'finished') return null;
  const now = Date.now();
  if (!force && now - room.syncAt < (room.clients.size ? SYNC_MS : SYNC_IDLE_MS)) return null;
  room.syncing = true; room.syncAt = now;
  try {
    const cfg = await fetchConfig(room.eid);
    if (cfg.approved && room.t.setApproved(cfg.approved)) broadcast(room);   // a new approval: listed, no settings message
    const fp = cfgPrint(cfg);
    if (fp === room.cfgFp && !force) return null;
    room.cfgFp = fp;
    const r = room.t.applyConfig(cfg);
    if (r.changed.length) { broadcast(room); save(room, true); }
    return r;
  } catch (e) {
    if (force) throw e;
    if (now - (room.syncErrAt || 0) > 300_000) { room.syncErrAt = now; console.error('[poker] settings sync failed for room', room.eid + ':', e.message); }
    return null;
  } finally { room.syncing = false; }
}

const loading = new Map();
async function getRoom(eid) {
  if (rooms.has(eid)) return rooms.get(eid);
  if (loading.has(eid)) return loading.get(eid);
  const p = (async () => {
    const row = db.prepare('SELECT data, result_sent FROM poker_rooms WHERE eid = ?').get(eid);
    let t, cfgFp = null, syncAt = 0;
    if (row) t = Tournament.fromJSON(JSON.parse(row.data), { onEvent: e => onEvent(eid, e) });   // syncs with the site on the first tick
    else { const cfg = await fetchConfig(eid); cfgFp = cfgPrint(cfg); syncAt = Date.now(); t = new Tournament(cfg, { onEvent: e => onEvent(eid, e) }); if (cfg.approved) t.setApproved(cfg.approved); }
    const room = { eid, t, clients: new Set(), lastRev: -1, savedRev: -1, savedAt: 0, resultSent: row ? !!row.result_sent : false, resultTry: 0,
      cfgFp, syncAt, syncing: false, syncErrAt: 0 };
    rooms.set(eid, room);
    return room;
  })().finally(() => loading.delete(eid));
  loading.set(eid, p);
  return p;
}

function save(room, force = false) {
  const now = Date.now();
  if (!force && (room.savedRev === room.t.rev || now - room.savedAt < SAVE_MS)) return;
  db.prepare(`INSERT INTO poker_rooms (eid, data, status, result_sent, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(eid) DO UPDATE SET data = excluded.data, status = excluded.status, result_sent = excluded.result_sent, updated_at = excluded.updated_at`)
    .run(room.eid, JSON.stringify(room.t.toJSON()), room.t.status, room.resultSent ? 1 : 0, now);
  room.savedRev = room.t.rev; room.savedAt = now;
}

function onEvent(eid, e) {
  const room = rooms.get(eid);
  if (e.t === 'finished' && room) { room.resultSent = false; room.resultTry = 0; save(room, true); }
}

async function sendResult(room) {
  if (room.resultSent || room.t.status !== 'finished' || !bridge.enabled() || Date.now() < room.resultTry) return;
  room.resultTry = Date.now() + 30_000;
  try {
    const t = room.t;
    const j = await bridge.api('POST', { action: 'poker_result', eid: room.eid, standings: t.standings,
      started_at: Math.floor(t.startedAt / 1000), finished_at: Math.floor(t.finishedAt / 1000), hands: t.handsDone,
      entries: t.summary().entries }, '', 10_000);
    if (j && j.ok) { room.resultSent = true; save(room, true); }
  } catch (e) { console.error('[poker] could not send the result:', e.message); }
}

// ───────────── views ─────────────
function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }

/**
 * Only what changed for this viewer is sent: 'tour' (shared summary), 'players' (shared list), 'table' (the table they
 * see) and 'me' are left out when they are the same as last time, and nothing is sent at all when nothing changed.
 * The browser keeps the last copy of whatever was left out. Shared parts are built once per broadcast (cache), and
 * everyone not seated at a table shares one view of it (no hole cards in it).
 */
function sendState(room, c, cache = null, force = false) {
  const t = room.t;
  cache = cache || newCache(room);
  const me = t.me(c.user.uid);
  let tid = me && me.table ? me.table : c.watch;
  if (!t.tables.some(x => x.id === tid)) tid = t.tables[0] ? t.tables[0].id : 0;
  c.watch = tid;
  let tableS = 'null';
  if (tid && me && me.table === tid) tableS = JSON.stringify(t.tableView(tid, c.user.uid));
  else if (tid) { if (!cache.tables.has(tid)) cache.tables.set(tid, JSON.stringify(t.tableView(tid, null))); tableS = cache.tables.get(tid); }
  const meS = JSON.stringify(me);
  const chat = t.chat.filter(m => m.id > c.chatId);
  const s = c.sent || (c.sent = {});
  const parts = [];
  if (force || cache.tour !== s.tour) { parts.push('"tour":' + cache.tour); s.tour = cache.tour; }
  if (force || cache.players !== s.players) { parts.push('"players":' + cache.players); s.players = cache.players; }
  if (force || tableS !== s.table) { parts.push('"table":' + tableS); s.table = tableS; }
  if (force || meS !== s.me) { parts.push('"me":' + meS); s.me = meS; }
  if (chat.length) { parts.push('"chat":' + JSON.stringify(chat)); c.chatId = chat[chat.length - 1].id; }
  if (!parts.length || c.ws.readyState !== 1) return;
  c.ws.send('{"t":"state","now":' + Date.now() + (force ? ',"full":true' : '') + ',' + parts.join(',') + '}');
}

function newCache(room) { return { tour: JSON.stringify(room.t.summary()), players: JSON.stringify(room.t.playersView()), tables: new Map() }; }

function broadcast(room) {
  if (room.t.rev === room.lastRev) return;
  room.lastRev = room.t.rev;
  const cache = newCache(room);
  for (const c of room.clients) sendState(room, c, cache);
}

function syncOnline(room, uid) {
  const on = [...room.clients].some(c => c.user.uid === uid);
  room.t.setOnline(uid, on);
}

// ───────────── messages ─────────────
async function onMessage(c, raw) {
  if (raw.length > MAX_MSG) return;
  const now = Date.now();
  c.bucket = Math.min(20, c.bucket + (now - c.bucketAt) / 100); c.bucketAt = now;   // ~10 msgs/s, bursts of 20
  if (c.bucket < 1) return;
  c.bucket--;
  let m; try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m.op !== 'string') return;

  if (!c.user) {
    if (m.op !== 'auth') return;
    const u = verifyToken(m.token);
    if (!u) { send(c.ws, { t: 'fatal', code: 'auth', msg: 'Your seat ticket expired or could not be checked. Reload the page.' }); return c.ws.close(); }
    let room;
    try { room = await getRoom(u.eid); }
    catch (e) { send(c.ws, { t: 'fatal', msg: 'The poker room could not open: ' + e.message }); return c.ws.close(); }
    c.user = u; c.room = room; c.chatId = Math.max(0, room.t.chatSeq - 60);
    room.clients.add(c);
    syncOnline(room, u.uid);
    send(c.ws, { t: 'hello', you: { uid: u.uid, name: u.name, play: u.play, staff: u.staff, guest: u.guest } });
    sendState(room, c, null, true);
    return;
  }

  const { room, user: u } = c, t = room.t;
  let err = null;
  const staffOnly = () => { if (!u.staff) { err = 'Staff only'; return false; } return true; };
  switch (m.op) {
    case 'join': err = u.play ? t.register(u.uid, { name: u.name, avatar: u.avatar }) : 'Only approved sign-ups can play. You can watch.'; break;
    case 'leave': err = t.unregister(u.uid); break;
    case 'act': err = t.act(u.uid, String(m.a || ''), Number(m.to) || 0); break;
    case 'sitout': err = t.sitOut(u.uid, !!m.v); break;
    case 'watch': c.watch = Number(m.table) || 0; sendState(room, c, null, true); return;
    case 'chat': {
      if (u.guest) { err = 'Log in to chat'; break; }
      if (now - (c.chatAt || 0) < 1200) { err = 'Slow down a little'; break; }
      c.chatAt = now;
      err = t.say(u.uid, u.name, m.text, u.staff ? 'staff' : t.players.has(u.uid) ? 'player' : 'rail');
      break;
    }
    case 'start': if (staffOnly()) err = t.start(); break;
    case 'pause': if (staffOnly()) err = t.pause(); break;
    case 'resume': if (staffOnly()) err = t.resume(); break;
    case 'level': if (staffOnly()) err = t.setLevel(Number(m.d) > 0 ? 1 : -1); break;
    case 'remove': if (staffOnly()) err = t.remove(String(m.pid || '')); break;
    case 'reload':
      if (!staffOnly()) break;
      if (t.status === 'finished') { err = 'The tournament is over'; break; }
      try {
        const r = await syncConfig(room, true);
        if (!r) err = 'Settings are being checked right now, try again in a second';
        else if (!r.changed.length) err = 'Already up to date: the table uses the settings saved on the site';
      } catch (e) { err = 'Could not reload: ' + e.message; }
      break;
    case 'reset':
      if (!staffOnly()) break;
      try {
        const cfg = await fetchConfig(room.eid);
        const fresh = new Tournament(cfg, { onEvent: e => onEvent(room.eid, e) });
        fresh.chatSeq = t.chatSeq; fresh.rev = t.rev + 1;
        fresh.sys(`${u.name} reset the tournament: everyone can join again`);
        if (cfg.approved) fresh.setApproved(cfg.approved);
        room.t = fresh; room.resultSent = false; room.cfgFp = cfgPrint(cfg); room.syncAt = Date.now();
        for (const x of room.clients) x.chatId = 0;
        save(room, true);
      } catch (e) { err = 'Could not reset: ' + e.message; }
      break;
    default: return;
  }
  if (err) send(c.ws, { t: 'err', msg: err });
  broadcast(room);
}

// ───────────── start ─────────────
function start() {
  if (started) return;
  const port = Number(process.env.PORT || process.env.POKER_PORT);
  if (!port) { console.log('[poker] no PORT set: poker room server is off'); return; }
  if (!SECRET) { console.log('[poker] BRIDGE_SECRET missing: poker room server is off'); return; }
  started = true;

  const wakeKey = crypto.createHash('sha256').update('Bearer ' + SECRET).digest();
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
    if (req.method === 'POST' && (req.url || '').split('?')[0] === '/bridge/wake') {
      req.resume();                                    // no body needed
      const got = crypto.createHash('sha256').update(String(req.headers.authorization || '')).digest();
      if (!crypto.timingSafeEqual(got, wakeKey)) { res.writeHead(403); res.end(); return; }
      bridge.wake();
      res.writeHead(204); res.end(); return;
    }
    res.writeHead(404); res.end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG });
  server.on('upgrade', (req, sock, head) => {
    const path = (req.url || '').split('?')[0];
    if (path !== '/poker' || !originOk(req.headers.origin)) { sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req));
  });

  wss.on('connection', ws => {
    const c = { ws, user: null, room: null, watch: 0, chatId: 0, bucket: 20, bucketAt: Date.now(), alive: true };
    const authTimer = setTimeout(() => { if (!c.user) ws.close(); }, 10_000);
    ws.on('pong', () => { c.alive = true; });
    ws.on('message', data => { onMessage(c, data.toString()).catch(e => console.error('[poker] message error:', e)); });
    ws.on('close', () => {
      clearTimeout(authTimer);
      if (c.room) { c.room.clients.delete(c); syncOnline(c.room, c.user.uid); }
    });
    ws.on('error', () => {});
    ws._c = c;
  });

  setInterval(() => {
    for (const ws of wss.clients) { const c = ws._c; if (!c.alive) { ws.terminate(); continue; } c.alive = false; ws.ping(); }
  }, 25_000).unref();

  setInterval(() => {
    for (const room of rooms.values()) {
      try {
        room.t.tick();
        broadcast(room);
        save(room);
        sendResult(room);
        syncConfig(room).catch(() => {});
      } catch (e) { console.error('[poker] tick error in room', room.eid, e); }
    }
  }, TICK_MS).unref();

  server.listen(port, () => console.log(`[poker] room server listening on :${port} (path /poker)`));

  // Railway stops the old container on every deploy: save the rooms first
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => {
    for (const room of rooms.values()) { try { save(room, true); } catch {} }
    process.exit(0);
  });
}

module.exports = { start, verifyToken, originOk, rooms, _getRoom: getRoom };
