/**
 * tournament.js — a multi-table No-Limit Hold'em tournament, built on hand.js. No sockets here: server.js feeds it
 * actions and calls tick() a few times a second; it builds per-viewer views (hole cards only for their owner).
 *
 *   status        'lobby' (players register) -> 'running' <-> 'paused' -> 'finished'
 *   blinds        cfg.levels [{ sb, bb, ante, min }], the clock runs while 'running'; new blinds apply from the next hand
 *   late reg      allowed while the level number is <= cfg.lateLevel (0 = off); re-entry up to cfg.reentries per player
 *   timers        cfg.decision seconds per action, then the time bank (cfg.timebank, refilled every cfg.bankHands hands);
 *                 running out checks or folds and sits the player out (they are dealt in and blinded until they come back)
 *   tables        cfg.perTable seats; between hands the field is balanced (the player due the big blind moves) and
 *                 tables are broken when the rest fit in fewer
 *   places        last player standing wins; everyone else by bust order (same hand: bigger starting stack places higher)
 *   restart       toJSON()/fromJSON(): player stacks only change when a hand ends, so a snapshot is always a clean
 *                 hand boundary; a hand in progress during a restart is simply void and the tournament comes back paused
 */
const { Hand } = require('./hand');
const { describe } = require('./cards');

const DEFAULT_LEVELS = [
  [10, 20], [15, 30], [25, 50], [50, 100], [75, 150], [100, 200], [150, 300], [200, 400], [300, 600], [400, 800],
  [500, 1000], [700, 1400], [1000, 2000], [1500, 3000], [2000, 4000], [3000, 6000], [4000, 8000], [5000, 10000],
].map(([sb, bb]) => ({ sb, bb, ante: 0, min: 10 }));

const STREET_MS = 900;          // pause before dealing the next street
const RUNOUT_MS = 1800;         // all-in run-out, slower so people can watch
const UNCONTESTED_MS = 1600;    // everyone folded: show who took it
const AUTO_MS = 400;            // a sitting-out player "acts" after this
const CHAT_KEEP = 120;
const REENTRY_WAIT_MS = 60000; // last player standing while re-entry is still possible

const int = (v, d, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

function normConfig(c = {}) {
  let levels = Array.isArray(c.levels) ? c.levels.map(l => ({
    sb: int(l.sb, 0, 0, 1e9), bb: int(l.bb, 0, 1, 1e9), ante: int(l.ante, 0, 0, 1e9), min: int(l.min, 10, 1, 240),
  })).filter(l => l.bb > 0 && l.sb <= l.bb) : [];
  if (!levels.length) levels = DEFAULT_LEVELS.map(l => ({ ...l }));
  return {
    eid: String(c.eid ?? ''),
    title: String(c.title ?? 'Poker tournament').slice(0, 80),
    stack: int(c.stack, 10000, 100, 1e8),
    perTable: int(c.perTable, 8, 2, 9),
    antes: c.antes === undefined ? true : !!c.antes,
    levels,
    lateLevel: int(c.lateLevel, 1, 0, levels.length),
    reentries: int(c.reentries, 0, 0, 20),
    decision: int(c.decision, 20, 5, 300),
    timebank: int(c.timebank, 30, 0, 600),
    bankHands: int(c.bankHands, 10, 0, 1000),
    offlineMin: int(c.offlineMin, 0, 0, 120),
    showdown: int(c.showdown, 6, 1, 15),
    // the event's table colour and card deck: only passed on to the browsers, the game itself ignores them
    felt: /^[a-z0-9_-]{1,40}$/i.test(String(c.felt ?? '')) ? String(c.felt) : '',
    deck: /^[a-z0-9_-]{1,40}$/i.test(String(c.deck ?? '')) ? String(c.deck) : '',
  };
}

// how applyConfig() names each setting in the chat
const CFG_NAMES = {
  title: 'name', stack: 'starting stack', perTable: 'players per table', antes: 'antes', levels: 'blind schedule',
  lateLevel: 'late registration', reentries: 're-entries', decision: 'decision time', timebank: 'time bank',
  bankHands: 'time bank refills', offlineMin: 'offline removal', showdown: 'showdown time', felt: 'table colour', deck: 'card deck',
};
const LOCKED_AFTER_START = ['stack', 'perTable'];   // seats and chips already handed out: these only change in the lobby

class Tournament {
  constructor(cfg, opts = {}) {
    this.cfg = normConfig(cfg);
    this.now = opts.now || Date.now;
    this.rand = opts.rand || Math.random;
    this.onEvent = opts.onEvent || (() => {});
    this.status = 'lobby';
    this.players = new Map();
    this.tables = [];
    this.nextTableId = 1;
    this.levelIdx = 0;
    this.levelEndsAt = 0;
    this.levelLeft = 0;
    this.out = [];              // { pid, seq, start, at, how, level }
    this.seq = 0;
    this.removedChips = 0;
    this.chat = [];
    this.chatSeq = 0;
    this.handsDone = 0;
    this.startedAt = 0;
    this.finishedAt = 0;
    this.standings = null;
    this.rev = 0;               // bumps on every change; the server broadcasts when it moves
    this.soloSince = 0;
    this.approved = null;       // approved sign-ups from the site, see setApproved()
    this.approvedS = '';
  }

  touch() { this.rev++; }

  // ───────────── info ─────────────
  level(i = this.levelIdx) { const L = this.cfg.levels[Math.min(i, this.cfg.levels.length - 1)]; return { ...L, ante: this.cfg.antes ? L.ante : 0 }; }
  active() { return [...this.players.values()].filter(p => p.status === 'playing'); }
  lateOpen() { return this.status !== 'finished' && this.levelIdx + 1 <= this.cfg.lateLevel; }
  tableOf(pid) { const p = this.players.get(pid); return p && p.table ? this.tables.find(t => t.id === p.table) : null; }
  count(tb) { return tb.seats.filter(Boolean).length; }
  levelMsLeft() {
    if (this.status === 'running') return Math.max(0, this.levelEndsAt - this.now());
    if (this.status === 'paused') return this.levelLeft;
    return this.level().min * 60000;
  }

  // ───────────── registration ─────────────
  /** Returns null or an error. info: { name, avatar } */
  register(pid, info = {}) {
    pid = String(pid);
    let p = this.players.get(pid);
    if (this.status === 'finished') return 'The tournament is over';
    if (p && (p.status === 'playing' || p.status === 'registered')) return 'You are already in';
    if (p && p.status === 'removed') return 'You were removed from this tournament';
    if (this.status !== 'lobby') {
      if (!this.lateOpen()) return 'Registration is closed';
      if (p && p.entries > this.cfg.reentries) return this.cfg.reentries ? 'No re-entries left' : 'Re-entry is not allowed';
    }
    if (!p) {
      p = { pid, name: '', avatar: '', status: 'registered', stack: 0, table: null, seat: -1, entries: 0, bank: this.cfg.timebank,
        bankCount: 0, sittingOut: false, online: true, offlineSince: 0, leaving: false, joinedAt: this.now() };
      this.players.set(pid, p);
    }
    p.name = String(info.name || p.name || 'Player').slice(0, 32);
    p.avatar = String(info.avatar || p.avatar || '').slice(0, 300);
    p.status = 'registered';
    if (this.status !== 'lobby') this.enter(p);
    this.touch();
    return null;
  }

  unregister(pid) {
    const p = this.players.get(String(pid));
    if (!p || p.status !== 'registered' || this.status !== 'lobby') return 'You can only leave before the start';
    this.players.delete(p.pid); this.touch(); return null;
  }

  /** A new entry (first, late or re-entry): fresh stack, seat at the emptiest table. */
  enter(p) {
    p.status = 'playing'; p.entries++; p.stack = this.cfg.stack; p.bank = this.cfg.timebank; p.bankCount = 0;
    p.sittingOut = !p.online; p.leaving = false;
    let tb = this.tables.filter(t => this.count(t) < this.cfg.perTable).sort((a, b) => this.count(a) - this.count(b))[0];
    if (!tb) tb = this.newTable();
    this.seatAt(p, tb);
    if (p.entries > 1) this.sys(`${p.name} re-entered`); else if (this.status !== 'lobby') this.sys(`${p.name} joined late`);
  }

  newTable() {
    const tb = this.blankTable(this.nextTableId++);
    this.tables.push(tb);
    return tb;
  }

  seatAt(p, tb) {
    const free = tb.seats.map((s, i) => s ? -1 : i).filter(i => i >= 0);
    const seat = free[Math.floor(this.rand() * free.length)];
    tb.seats[seat] = p.pid; p.table = tb.id; p.seat = seat;
  }

  unseat(p) {
    const tb = this.tables.find(t => t.id === p.table);
    if (tb && tb.seats[p.seat] === p.pid) tb.seats[p.seat] = null;
    p.table = null; p.seat = -1;
  }

  // ───────────── staff ─────────────
  start() {
    if (this.status !== 'lobby') return 'Already started';
    const regs = [...this.players.values()].filter(p => p.status === 'registered');
    if (regs.length < 2) return 'At least 2 players have to join first';
    // shuffle, then deal them round the tables so the tables start even
    for (let i = regs.length - 1; i > 0; i--) { const j = Math.floor(this.rand() * (i + 1)); [regs[i], regs[j]] = [regs[j], regs[i]]; }
    const n = Math.ceil(regs.length / this.cfg.perTable);
    for (let i = 0; i < n; i++) this.newTable();
    regs.forEach((p, i) => {
      p.status = 'playing'; p.entries = 1; p.stack = this.cfg.stack; p.bank = this.cfg.timebank; p.bankCount = 0;
      p.sittingOut = !p.online;
      this.seatAt(p, this.tables[i % n]);
    });
    this.status = 'running';
    this.startedAt = this.now();
    this.levelIdx = 0;
    this.levelEndsAt = this.now() + this.level().min * 60000;
    this.sys(`The tournament has started: ${regs.length} players, ${n} table${n > 1 ? 's' : ''}`);
    this.onEvent({ t: 'started', players: regs.length });
    this.touch();
    return null;
  }

  pause() {
    if (this.status !== 'running') return 'Not running';
    this.levelLeft = Math.max(0, this.levelEndsAt - this.now());
    this.status = 'paused';
    this.sys('Paused by staff: hands in play finish, then the tables wait');
    this.touch(); return null;
  }

  resume() {
    if (this.status !== 'paused') return 'Not paused';
    this.status = 'running';
    this.levelEndsAt = this.now() + this.levelLeft;
    for (const p of this.players.values()) if (!p.online) p.offlineSince = this.now();   // the pause does not count as offline time
    this.sys('Play resumed');
    this.touch(); return null;
  }

  setLevel(delta) {
    if (this.status === 'lobby' || this.status === 'finished') return 'Not running';
    const i = Math.max(0, Math.min(this.cfg.levels.length - 1, this.levelIdx + delta));
    if (i === this.levelIdx) return 'No more levels that way';
    this.levelIdx = i;
    const ms = this.level().min * 60000;
    if (this.status === 'running') this.levelEndsAt = this.now() + ms; else this.levelLeft = ms;
    const L = this.level();
    this.sys(`Staff moved to level ${i + 1}: blinds ${L.sb}/${L.bb}${L.ante ? `, ante ${L.ante}` : ''}`);
    this.touch(); return null;
  }

  /**
   * New settings from the site, applied in place (lobby, running or paused). Blinds, antes and minutes count from the
   * next hand; the level clock keeps the time already played in the current level (shorter minutes can end it at once).
   * Starting stack and players per table only change in the lobby. Returns { changed: [names], kept: [names] }.
   */
  applyConfig(raw) {
    const res = { changed: [], kept: [] };
    if (this.status === 'finished') return res;
    const o = this.cfg, n = normConfig({ ...raw, eid: o.eid });
    const started = this.status !== 'lobby';
    if (started) for (const k of LOCKED_AFTER_START) if (n[k] !== o[k]) { res.kept.push(CFG_NAMES[k]); n[k] = o[k]; }
    for (const k of Object.keys(CFG_NAMES)) if (JSON.stringify(n[k]) !== JSON.stringify(o[k])) res.changed.push(k);
    if (!res.changed.length) return res;
    const wasOpen = this.lateOpen();
    const played = started ? Math.max(0, this.level().min * 60000 - this.levelMsLeft()) : 0;
    this.cfg = n;
    if (this.levelIdx > n.levels.length - 1) this.levelIdx = n.levels.length - 1;
    if (started) {
      const left = Math.max(0, this.level().min * 60000 - played);
      if (this.status === 'running') this.levelEndsAt = this.now() + left; else this.levelLeft = left;
      if (n.timebank < o.timebank) for (const p of this.active()) p.bank = Math.min(p.bank, n.timebank);
    }
    this.sys(`Staff updated the settings: ${res.changed.map(k => CFG_NAMES[k]).join(', ')}`
      + (res.kept.length ? ` (${res.kept.join(' and ')} stay as they were: play has started)` : ''));
    if (started && wasOpen && !this.lateOpen()) this.sys('Late registration is closed');
    res.changed = res.changed.map(k => CFG_NAMES[k]);
    this.touch();
    return res;
  }

  /**
   * Who staff approved on the site ([{ uid, name, avatar }], sign-up order). Not saved with the tournament: the server
   * fetches it again with the settings. summary().notJoined lists the ones who have not taken their seat. True if changed.
   */
  setApproved(list) {
    const clean = (Array.isArray(list) ? list : []).slice(0, 500)
      .map(a => ({ pid: String(a && a.uid != null ? a.uid : ''), name: String((a && a.name) || 'Player').slice(0, 32), avatar: String((a && a.avatar) || '').slice(0, 300) }))
      .filter(a => /^\d{1,25}$/.test(a.pid));
    const s = JSON.stringify(clean);
    if (s === this.approvedS) return false;
    this.approved = clean; this.approvedS = s;
    this.touch(); return true;
  }

  /** Approved but not in the tournament yet (never pressed join): only while they could still join. */
  notJoined() {
    if (!this.approved || !(this.status === 'lobby' || (this.status !== 'finished' && this.lateOpen()))) return [];
    return this.approved.filter(a => !this.players.has(a.pid));
  }

  /** Staff removal, or auto-removal of an offline player. Mid-hand: folded now, out at the end of the hand. */
  remove(pid, why = 'removed by staff') {
    const p = this.players.get(String(pid));
    if (!p) return 'No such player';
    if (p.status === 'registered') { this.players.delete(p.pid); this.touch(); return null; }
    if (p.status !== 'playing') return 'Not playing';
    p.leaving = why; p.sittingOut = true;
    const tb = this.tableOf(p.pid);
    if (!tb || !tb.hand || !tb.hand.ps[p.seat]) this.takeOut(p);
    this.touch(); return null;
  }

  takeOut(p) {
    this.removedChips += p.stack;
    this.out.push({ pid: p.pid, seq: ++this.seq, start: p.stack, at: this.now(), how: 'removed', level: this.levelIdx + 1 });
    this.sys(`${p.name} left the tournament (${p.leaving || 'removed'})`);
    this.unseat(p);
    p.status = 'removed'; p.stack = 0; p.leaving = false;
  }

  // ───────────── players ─────────────
  setOnline(pid, on) {
    const p = this.players.get(String(pid));
    if (!p || p.online === on) return;
    p.online = on; p.offlineSince = on ? 0 : this.now();
    this.touch();
  }

  sitOut(pid, out) {
    const p = this.players.get(String(pid));
    if (!p || p.status !== 'playing') return 'Not playing';
    p.sittingOut = !!out; this.touch(); return null;
  }

  act(pid, action, to) {
    const p = this.players.get(String(pid));
    if (!p || p.status !== 'playing') return 'You are not playing';
    const tb = this.tableOf(p.pid);
    const h = tb && tb.hand;
    if (!h || h.toAct !== p.seat || h.phase !== 'betting') return 'Not your turn';
    const err = h.act(p.seat, action, to);
    if (err) return err;
    if (tb.usingBank) p.bank = Math.max(0, p.bank - Math.ceil((this.now() - tb.bankStart) / 1000));
    p.sittingOut = false;
    this.advance(tb);
    return null;
  }

  say(pid, name, text, role = 'player') {
    text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!text) return 'Empty message';
    this.chat.push({ id: ++this.chatSeq, pid: String(pid), name: String(name).slice(0, 32), role, text, at: this.now() });
    if (this.chat.length > CHAT_KEEP) this.chat.splice(0, this.chat.length - CHAT_KEEP);
    this.touch(); return null;
  }

  sys(text) {
    this.chat.push({ id: ++this.chatSeq, pid: '', name: '', role: 'system', text, at: this.now() });
    if (this.chat.length > CHAT_KEEP) this.chat.splice(0, this.chat.length - CHAT_KEEP);
  }

  // ───────────── the clock ─────────────
  tick() {
    const now = this.now();
    if (this.status === 'running' && now >= this.levelEndsAt) {
      if (this.levelIdx < this.cfg.levels.length - 1) {
        const wasOpen = this.lateOpen();
        this.levelIdx++;
        const L = this.level();
        this.sys(`Level ${this.levelIdx + 1}: blinds ${L.sb}/${L.bb}${L.ante ? `, ante ${L.ante}` : ''}`);
        if (wasOpen && !this.lateOpen()) this.sys('Late registration is closed');
      }
      this.levelEndsAt = now + this.level().min * 60000;
      this.touch();
    }
    if (this.status === 'running' || this.status === 'paused') {
      if (this.cfg.offlineMin > 0 && this.status === 'running') {
        for (const p of this.active()) if (!p.online && !p.leaving && p.offlineSince && now - p.offlineSince >= this.cfg.offlineMin * 60000) {
          this.remove(p.pid, `offline for ${this.cfg.offlineMin} min`);
        }
      }
      for (const tb of [...this.tables]) this.tickTable(tb, now);
      this.balance();
      if (this.status === 'running') for (const tb of this.tables) if (!tb.hand && now >= tb.waitUntil) this.startHand(tb);
      // one player left: over, unless a busted player may still re-enter (they get REENTRY_WAIT_MS to do it)
      const left = this.active();
      if (left.length <= 1 && !this.tables.some(t => t.hand)) {
        const canRe = left.length === 1 && this.lateOpen() && [...this.players.values()].some(p => p.status === 'busted' && p.entries <= this.cfg.reentries);
        if (!canRe) this.finish();
        else if (!this.soloSince) { this.soloSince = now; this.sys(`One player left: busted players have ${REENTRY_WAIT_MS / 1000} seconds to re-enter`); this.touch(); }
        else if (now - this.soloSince >= REENTRY_WAIT_MS) this.finish();
      } else this.soloSince = 0;
    }
  }

  tickTable(tb, now) {
    const h = tb.hand;
    if (!h) return;
    if (now < tb.waitUntil) return;
    if (h.phase === 'street_done') { h.nextStreet(); this.advance(tb); return; }
    if (h.phase === 'done') { this.endHand(tb); return; }
    if (h.toAct < 0) return;
    const p = this.players.get(h.ps[h.toAct].pid);
    if (p.sittingOut || p.leaving) {
      if (now - tb.turnStart >= AUTO_MS) this.autoAct(tb, h.toAct);
      return;
    }
    if (now >= tb.deadline) {
      if (!tb.usingBank && p.bank > 0) {
        tb.usingBank = true; tb.bankStart = now; tb.deadline = now + p.bank * 1000; this.touch();
      } else {
        if (tb.usingBank) p.bank = 0;
        p.sittingOut = true;
        this.autoAct(tb, h.toAct);
      }
    }
  }

  autoAct(tb, seat) {
    const L = tb.hand.legal(seat);
    tb.hand.act(seat, L && L.canCheck ? 'check' : 'fold');
    this.advance(tb);
  }

  /** After anything changed in a hand: set the next turn timer, or the pause before the next street / the end. */
  advance(tb) {
    const h = tb.hand, now = this.now();
    tb.usingBank = false;
    if (h.phase === 'betting' && h.toAct >= 0) {
      tb.turnStart = now; tb.deadline = now + this.cfg.decision * 1000; tb.waitUntil = 0;
    } else if (h.phase === 'street_done') {
      if (h.runout) for (const p of h.contenders()) tb.revealed.add(p.seat);       // all in: cards face up
      tb.waitUntil = now + (h.runout ? RUNOUT_MS : STREET_MS); tb.deadline = 0;
    } else if (h.phase === 'done') {
      if (!h.result.uncontested) for (const s of Object.keys(h.result.shows)) tb.revealed.add(Number(s));
      tb.result = this.resultView(tb);
      tb.waitUntil = now + (h.result.uncontested ? UNCONTESTED_MS : this.cfg.showdown * 1000); tb.deadline = 0;
    }
    this.touch();
  }

  startHand(tb) {
    const seats = tb.seats.map(pid => {
      const p = pid && this.players.get(pid);
      return p && p.status === 'playing' && p.stack > 0 ? { pid, stack: p.stack, sittingOut: p.sittingOut } : null;
    });
    if (seats.filter(Boolean).length < 2) return;
    const occ = seats.map((s, i) => s ? i : -1).filter(i => i >= 0);
    if (tb.button < 0) tb.button = occ[Math.floor(this.rand() * occ.length)];
    else tb.button = occ.find(i => i > tb.button) ?? occ[0];
    const L = this.level();
    tb.hand = new Hand({ seats, button: tb.button, sb: L.sb, bb: L.bb, ante: L.ante });
    tb.handNo++; tb.revealed = new Set(); tb.result = null;
    for (const s of seats) if (s) {
      const p = this.players.get(s.pid);
      if (this.cfg.bankHands > 0 && ++p.bankCount >= this.cfg.bankHands) { p.bankCount = 0; p.bank = this.cfg.timebank; }
    }
    this.advance(tb);
  }

  endHand(tb) {
    const h = tb.hand;
    const busted = [];
    for (const hp of h.ps) if (hp) {
      const p = this.players.get(hp.pid);
      p.stack = hp.stack;
      if (p.leaving) this.takeOut(p);
      else if (p.stack <= 0) busted.push({ p, start: hp.start });
    }
    // same hand: the bigger starting stack places higher, so it busts "later"
    busted.sort((a, b) => a.start - b.start);
    for (const { p, start } of busted) {
      this.out.push({ pid: p.pid, seq: ++this.seq, start, at: this.now(), how: 'bust', level: this.levelIdx + 1 });
      this.unseat(p);
      p.status = 'busted'; p.stack = 0; p.sittingOut = false;
      const place = this.active().length + 1;
      this.sys(`${p.name} is out in ${ordinal(place)} place`);
      this.onEvent({ t: 'bust', pid: p.pid, place });
    }
    tb.hand = null; tb.deadline = 0; tb.usingBank = false; tb.result = null; tb.revealed = new Set();
    tb.lastAt = this.now();
    tb.waitUntil = this.now() + 600;
    this.handsDone++;
    this.onEvent({ t: 'hand', table: tb.id });
    this.touch();
  }

  // ───────────── balancing ─────────────
  balance() {
    for (let guard = 0; guard < 100; guard++) {
      // tables nobody sits at any more
      const empty = this.tables.find(t => !t.hand && this.count(t) === 0);
      if (empty && this.tables.length > 1) { this.tables = this.tables.filter(t => t !== empty); this.touch(); continue; }
      const R = this.active().length;
      const need = Math.max(1, Math.ceil(R / this.cfg.perTable));
      if (this.tables.length > need) {
        const idle = this.tables.filter(t => !t.hand).sort((a, b) => this.count(a) - this.count(b))[0];
        if (!idle) return;
        const movers = idle.seats.filter(Boolean).map(pid => this.players.get(pid));
        this.tables = this.tables.filter(t => t !== idle);
        for (const p of movers) {
          const to = this.tables.filter(t => this.count(t) < this.cfg.perTable).sort((a, b) => this.count(a) - this.count(b))[0];
          p.table = null; p.seat = -1;
          this.seatAt(p, to);
        }
        this.sys(`Table ${idle.id} is broken up: its players move to other tables`);
        this.touch();
        continue;
      }
      if (this.tables.length < 2) return;
      const sorted = [...this.tables].sort((a, b) => this.count(a) - this.count(b));
      const small = sorted[0], big = sorted[sorted.length - 1];
      if (this.count(big) - this.count(small) < 2) return;
      const from = sorted.slice().reverse().find(t => !t.hand && this.count(t) - this.count(small) >= 2);
      if (!from) return;
      const p = this.players.get(from.seats[this.dueBigBlind(from)]);
      this.unseat(p);
      this.seatAt(p, small);
      this.sys(`${p.name} moves to table ${small.id} to balance the tables`);
      this.touch();
    }
  }

  /** The seat that would post the big blind in this table's next hand. */
  dueBigBlind(tb) {
    const occ = tb.seats.map((s, i) => s ? i : -1).filter(i => i >= 0);
    const nextOf = (i) => occ.find(s => s > i) ?? occ[0];
    let btn = tb.button < 0 ? occ[0] : nextOf(tb.button);
    if (occ.length === 2) return nextOf(btn);                 // heads-up: button is the small blind
    return nextOf(nextOf(btn));
  }

  finish() {
    if (this.status === 'finished') return;
    this.status = 'finished';
    this.finishedAt = this.now();
    this.standings = this.computeStandings();
    const w = this.standings[0];
    if (w) this.sys(`${w.name} wins the tournament!`);
    this.onEvent({ t: 'finished', standings: this.standings });
    this.touch();
  }

  computeStandings() {
    const rows = [];
    const alive = this.active().sort((a, b) => b.stack - a.stack);
    for (const p of alive) rows.push(p.pid);
    const seen = new Set(rows);
    const outs = [...this.out].sort((a, b) => b.seq - a.seq);
    for (const o of outs) if (!seen.has(o.pid)) { seen.add(o.pid); rows.push(o.pid); }
    return rows.map((pid, i) => {
      const p = this.players.get(pid);
      const o = this.out.filter(x => x.pid === pid).sort((a, b) => b.seq - a.seq)[0];
      return { place: i + 1, pid, name: p.name, avatar: p.avatar, entries: p.entries, how: p.status === 'playing' ? 'winner' : o ? o.how : '', level: o ? o.level : this.levelIdx + 1 };
    });
  }

  // ───────────── views ─────────────
  resultView(tb) {
    const h = tb.hand, r = h.result;
    const nm = s => this.players.get(h.ps[s].pid)?.name || '';
    return {
      uncontested: r.uncontested,
      pots: r.pots.map(p => ({ amount: p.amount, winners: p.winners, names: p.winners.map(nm), hand: p.hand || '' })),
      wins: r.wins,
      shows: Object.fromEntries(Object.entries(r.shows).map(([s, v]) => [s, { name: v.name, best: v.best }])),
    };
  }

  summary() {
    const act = this.active();
    const L = this.level(), N = this.level(this.levelIdx + 1);
    const chips = act.reduce((s, p) => s + p.stack, 0);
    return {
      eid: this.cfg.eid, title: this.cfg.title, status: this.status,
      level: this.levelIdx + 1, blinds: L, next: this.levelIdx + 1 < this.cfg.levels.length ? N : null,
      // nothing here may change by itself every moment (the server compares it to skip sending): while running the
      // browser counts down to levelEndsAt itself
      levelMs: this.status === 'running' ? 0 : this.levelMsLeft(), levelEndsAt: this.status === 'running' ? this.levelEndsAt : 0,
      lateOpen: this.lateOpen(), lateLevel: this.cfg.lateLevel, reentries: this.cfg.reentries,
      left: act.length, entries: [...this.players.values()].reduce((s, p) => s + p.entries, 0),
      registered: [...this.players.values()].filter(p => p.status === 'registered').length,
      avg: act.length ? Math.round(chips / act.length) : 0,
      tables: this.tables.map(t => ({ id: t.id, players: this.count(t), hand: t.handNo })),
      cfg: { stack: this.cfg.stack, perTable: this.cfg.perTable, decision: this.cfg.decision, timebank: this.cfg.timebank,
        bankHands: this.cfg.bankHands, showdown: this.cfg.showdown, antes: this.cfg.antes, offlineMin: this.cfg.offlineMin,
        levels: this.cfg.levels.map((l, i) => ({ ...this.level(i) })) },
      look: { felt: this.cfg.felt, deck: this.cfg.deck },
      approved: this.approved ? this.approved.length : null, notJoined: this.notJoined(),
      standings: this.standings,
      startedAt: this.startedAt,
    };
  }

  playersView() {
    return [...this.players.values()].map(p => ({
      pid: p.pid, name: p.name, avatar: p.avatar, status: p.status, stack: p.stack, table: p.table, entries: p.entries,
      online: p.online, sittingOut: p.sittingOut,
    })).sort((a, b) => (b.status === 'playing') - (a.status === 'playing') || b.stack - a.stack || a.name.localeCompare(b.name));
  }

  me(pid) {
    const p = pid && this.players.get(String(pid));
    if (!p) return null;
    return { pid: p.pid, status: p.status, table: p.table, seat: p.seat, stack: p.stack, entries: p.entries, bank: p.bank,
      sittingOut: p.sittingOut, canReenter: p.status === 'busted' && this.lateOpen() && p.entries <= this.cfg.reentries,
      place: p.status === 'busted' || p.status === 'removed' ? this.placeOf(p.pid) : 0 };
  }

  placeOf(pid) {
    if (this.standings) return this.standings.find(s => s.pid === pid)?.place || 0;
    const outs = [...this.out].sort((a, b) => b.seq - a.seq);
    const idx = outs.findIndex(o => o.pid === pid);
    return idx < 0 ? 0 : this.active().length + idx + 1;
  }

  /** One table as `viewer` sees it: their own hole cards, everyone else's only once revealed. */
  tableView(id, viewer) {
    const tb = this.tables.find(t => t.id === Number(id));
    if (!tb) return null;
    const h = tb.hand;
    const seats = tb.seats.map((pid, i) => {
      const hp = h && h.ps[i];
      const id = hp ? hp.pid : pid;
      if (!id) return null;
      const p = this.players.get(id);
      const mine = viewer && id === String(viewer);
      return {
        seat: i, pid: id, name: p.name, avatar: p.avatar, online: p.online, sittingOut: p.sittingOut,
        stack: hp ? hp.stack : p.stack, bet: hp ? hp.bet : 0, inHand: !!hp, folded: hp ? hp.folded : false,
        allIn: hp ? hp.allIn : false, last: hp ? hp.last : null,
        cards: hp && !hp.folded ? (mine || tb.revealed.has(i) ? hp.hole : 2) : hp && mine ? hp.hole : 0,
        won: tb.result && tb.result.wins[i] ? tb.result.wins[i] : 0,
        hand: tb.result && tb.result.shows[i] ? tb.result.shows[i].name : '',
      };
    });
    const out = { id: tb.id, handNo: tb.handNo, button: tb.button, seats, perTable: this.cfg.perTable, board: [], pot: 0, total: 0,
      toAct: -1, deadline: 0, usingBank: false, phase: h ? h.phase : 'idle', street: h ? h.street : '', result: tb.result,
      sb: h ? h.sb : this.level().sb, bb: h ? h.bb : this.level().bb, ante: h ? h.ante : this.level().ante, legal: null,
      sbSeat: h ? h.sbSeat : -1, bbSeat: h ? h.bbSeat : -1 };
    if (h) {
      out.board = h.board.slice();
      const bets = h.ps.reduce((s, p) => s + (p ? p.bet : 0), 0);
      out.total = h.potTotal(); out.pot = out.total - bets;
      out.toAct = h.toAct; out.deadline = tb.deadline; out.usingBank = tb.usingBank;
      out.bankFrom = tb.usingBank ? tb.bankStart : 0;
      if (viewer && h.toAct >= 0 && h.ps[h.toAct] && h.ps[h.toAct].pid === String(viewer)) out.legal = h.legal(h.toAct);
      if (h.phase === 'done' && tb.result) out.pot = 0;
      // the viewer's own hand, named (only in their own view: built from their hole cards)
      const ms = viewer ? h.ps.findIndex(p => p && p.pid === String(viewer)) : -1;
      if (ms >= 0 && !h.ps[ms].folded) out.mine = describe(h.ps[ms].hole, h.board);
    }
    return out;
  }

  // ───────────── save / restore ─────────────
  toJSON() {
    return {
      v: 1, cfg: this.cfg, status: this.status, players: [...this.players.values()], nextTableId: this.nextTableId,
      tables: this.tables.map(t => ({ id: t.id, seats: t.seats, button: t.button, handNo: t.handNo })),
      levelIdx: this.levelIdx, levelLeft: this.levelMsLeft(), out: this.out, seq: this.seq, removedChips: this.removedChips,
      chat: this.chat.slice(-50), chatSeq: this.chatSeq, handsDone: this.handsDone, startedAt: this.startedAt,
      finishedAt: this.finishedAt, standings: this.standings,
    };
  }

  static fromJSON(d, opts = {}) {
    const t = new Tournament(d.cfg, opts);
    t.status = d.status === 'running' ? 'paused' : d.status;
    for (const p of d.players) t.players.set(p.pid, { ...p, online: false, offlineSince: t.now(), leaving: p.leaving || false });
    t.nextTableId = d.nextTableId;
    t.tables = d.tables.map(x => ({ ...t.blankTable(x.id), seats: x.seats, button: x.button, handNo: x.handNo }));
    t.levelIdx = d.levelIdx; t.levelLeft = d.levelLeft; t.levelEndsAt = t.now() + d.levelLeft;
    Object.assign(t, { out: d.out, seq: d.seq, removedChips: d.removedChips, chat: d.chat, chatSeq: d.chatSeq,
      handsDone: d.handsDone, startedAt: d.startedAt, finishedAt: d.finishedAt, standings: d.standings });
    for (const p of t.players.values()) if (p.leaving && p.status === 'playing') t.takeOut(p);
    if (d.status === 'running') t.sys('The poker server restarted: hands in play were cancelled (stacks restored). Staff can resume.');
    return t;
  }

  blankTable(id) {
    return { id, seats: Array(this.cfg.perTable).fill(null), button: -1, hand: null, handNo: 0, waitUntil: 0, deadline: 0,
      turnStart: 0, usingBank: false, bankStart: 0, revealed: new Set(), result: null, lastAt: 0 };
  }

  /** For tests: chips in play + chips taken out with removed players = entries x starting stack. */
  chipsInPlay() {
    let s = this.removedChips;
    for (const p of this.players.values()) if (p.status === 'playing') s += p.stack;     // hand-start stacks while a hand runs
    return s;
  }
}

function ordinal(n) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }

module.exports = { Tournament, normConfig, DEFAULT_LEVELS, ordinal };
