const test = require('node:test');
const assert = require('node:assert');
const { Tournament } = require('../src/poker/tournament');

function rng(seed) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; }; }

function run({ seed, n, perTable, reentries = 1, lateLevel = 2, restoreAt = 0, removeAt = 0 }) {
  const r = rng(seed);
  let clock = 1_000_000;
  const opts = { now: () => clock, rand: r };
  let t = new Tournament({ eid: 'x', stack: 3000, perTable, lateLevel, reentries, decision: 10, timebank: 5, bankHands: 5,
    levels: Array.from({ length: 30 }, (_, i) => ({ sb: 10 * 2 ** Math.floor(i / 2) * (i % 2 ? 1.5 : 1) | 0, bb: 20 * 2 ** Math.floor(i / 2) * (i % 2 ? 1.5 : 1) | 0, ante: i > 2 ? 5 * 2 ** Math.floor(i / 2) : 0, min: 3 })) }, opts);
  for (let i = 0; i < n; i++) assert.equal(t.register('p' + i, { name: 'P' + i }), null);
  assert.equal(t.start(), null);
  const late = new Set();
  let ticks = 0, restored = false, removed = false, maxTables = t.tables.length;
  const check = () => {
    const entries = [...t.players.values()].reduce((s, p) => s + p.entries, 0);
    assert.equal(t.chipsInPlay(), entries * 3000, 'chips conserved');
    const seen = new Set();
    for (const tb of t.tables) {
      assert.ok(t.count(tb) <= perTable);
      tb.seats.forEach((pid, i) => { if (!pid) return; assert.ok(!seen.has(pid), 'seated twice'); seen.add(pid);
        const p = t.players.get(pid); assert.equal(p.status, 'playing'); assert.equal(p.table, tb.id); assert.equal(p.seat, i); });
    }
    for (const p of t.active()) assert.ok(seen.has(p.pid), 'playing but not seated');
  };
  while (t.status !== 'finished' && ticks < 400000) {
    ticks++;
    clock += 250;
    // bots act on their turn: mostly quickly, sometimes they let the clock run
    for (const tb of t.tables) {
      const h = tb.hand;
      if (!h || h.phase !== 'betting' || h.toAct < 0) continue;
      const pid = h.ps[h.toAct].pid;
      if (r() < 0.002) continue;                           // this one goes AFK for a bit
      const L = h.legal(h.toAct);
      const x = r();
      let err;
      if (x < 0.25 && !L.canCheck) err = t.act(pid, 'fold');
      else if (x < 0.7) err = t.act(pid, 'call');
      else if (x < 0.85 && L.canRaise) err = t.act(pid, 'raise', L.minTo + Math.floor(r() * (L.maxTo - L.minTo)));
      else if (L.canRaise && x > 0.97) err = t.act(pid, 'allin');
      else err = t.act(pid, L.canCheck ? 'check' : 'call');
      assert.equal(err, null);
    }
    for (const p of t.active()) if (p.sittingOut && r() < 0.01) t.sitOut(p.pid, false);
    // late entries and re-entries
    if (t.lateOpen() && r() < 0.002) { const id = 'late' + late.size; late.add(id); assert.equal(t.register(id, { name: id }), null); }
    for (const p of t.players.values()) if (p.status === 'busted' && t.lateOpen() && p.entries <= reentries && r() < 0.01) assert.equal(t.register(p.pid, {}), null);
    if (removeAt && !removed && t.handsDone >= removeAt) { removed = true; t.remove(t.active()[0].pid); }
    t.tick();
    maxTables = Math.max(maxTables, t.tables.length);
    if (ticks % 7 === 0) check();
    if (restoreAt && !restored && t.handsDone >= restoreAt) {
      restored = true;
      const d = JSON.parse(JSON.stringify(t.toJSON()));
      t = Tournament.fromJSON(d, opts);
      assert.equal(t.status, 'paused');
      for (const p of t.players.values()) t.setOnline(p.pid, true);
      check();
      assert.equal(t.resume(), null);
    }
  }
  assert.equal(t.status, 'finished', 'tournament finished');
  check();
  const st = t.standings;
  assert.equal(st.length, t.players.size);
  assert.deepEqual(st.map(s => s.place), st.map((_, i) => i + 1));
  assert.equal(st[0].how, 'winner');
  assert.equal(t.active().length, 1);
  assert.equal(t.active()[0].stack + t.removedChips, [...t.players.values()].reduce((s, p) => s + p.entries, 0) * 3000);
  return { t, maxTables, late: late.size, hands: t.handsDone, ticks };
}

test('50 players, 8 per table, late reg + re-entry, restart halfway, staff removal', () => {
  const r = run({ seed: 7, n: 50, perTable: 8, restoreAt: 150, removeAt: 40 });
  assert.ok(r.maxTables >= 7);
  assert.ok(r.t.standings.some(s => s.how === 'removed'));
});

test('several seeds and table sizes finish cleanly', () => {
  for (const [seed, n, per] of [[1, 9, 9], [2, 2, 8], [3, 17, 6], [4, 30, 2], [5, 23, 9], [6, 3, 2]]) run({ seed, n, perTable: per });
});

test('balanced tables while everyone is between hands', () => {
  let clock = 0;
  const t = new Tournament({ stack: 1000, perTable: 6 }, { now: () => clock, rand: rng(9) });
  for (let i = 0; i < 20; i++) t.register('p' + i, { name: 'p' + i });
  t.start();
  assert.deepEqual(t.tables.map(x => t.count(x)).sort(), [5, 5, 5, 5]);
  // knock 6 out of one table between hands; balance must even things out and break a table
  for (const tb of t.tables) tb.hand = null;
  const tb = t.tables[0];
  for (const pid of tb.seats.filter(Boolean)) { const p = t.players.get(pid); t.unseat(p); p.status = 'busted'; p.stack = 0; }
  const other = t.tables[1];
  for (const pid of other.seats.filter(Boolean).slice(0, 1)) { const p = t.players.get(pid); t.unseat(p); p.status = 'busted'; p.stack = 0; }
  t.balance();
  const c = t.tables.map(x => t.count(x));
  assert.equal(c.reduce((a, b) => a + b, 0), 14);
  assert.equal(t.tables.length, 3);
  assert.ok(Math.max(...c) - Math.min(...c) <= 1);
});

test('timeouts: time bank then sit out; views hide hole cards', () => {
  let clock = 0;
  const t = new Tournament({ stack: 1000, perTable: 6, decision: 10, timebank: 20 }, { now: () => clock, rand: rng(3) });
  t.register('a', { name: 'A' }); t.register('b', { name: 'B' }); t.register('c', { name: 'C' });
  t.start(); t.tick();
  const tb = t.tables[0], h = tb.hand;
  const pid = h.ps[h.toAct].pid;
  clock += 10_000; t.tick();
  assert.equal(tb.usingBank, true);
  assert.equal(t.players.get(pid).sittingOut, false);
  clock += 20_000; t.tick();
  assert.equal(t.players.get(pid).sittingOut, true);
  assert.equal(t.players.get(pid).bank, 0);
  const viewer = h.ps.find(p => p && p.pid !== pid).pid;
  const v = t.tableView(tb.id, viewer);
  for (const s of v.seats) if (s && s.inHand && !s.folded) {
    if (s.pid === viewer) assert.equal(s.cards.length, 2); else assert.equal(s.cards, 2);
  }
  const spect = t.tableView(tb.id, null);
  assert.ok(spect.seats.every(s => !s || typeof s.cards === 'number'));
});

test('last player standing: ends at once, or after the re-entry window', () => {
  for (const reentries of [0, 1]) {
    let clock = 0;
    const t = new Tournament({ stack: 1000, perTable: 6, lateLevel: 3, reentries }, { now: () => clock, rand: rng(5) });
    t.register('a', { name: 'A' }); t.register('b', { name: 'B' }); t.start(); t.tick();
    // play shove / call until someone busts
    for (let i = 0; i < 5000 && t.active().length > 1; i++) {
      clock += 250;
      const tb = t.tables[0], h = tb.hand;
      if (h && h.phase === 'betting' && h.toAct >= 0) { const L = h.legal(h.toAct); t.act(h.ps[h.toAct].pid, L.canRaise ? 'allin' : 'call'); }
      t.tick();
    }
    clock += 5000; t.tick();
    if (!reentries) { assert.equal(t.status, 'finished'); continue; }
    assert.equal(t.status, 'running');                       // waiting for a re-entry
    clock += 61000; t.tick();
    assert.equal(t.status, 'finished');
    assert.equal(t.standings.length, 2);
  }
});

test('settings saved on the site apply in the lobby and during play', () => {
  let clock = 0;
  const lv = (min, ante = 0) => [{ sb: 10, bb: 20, ante, min }, { sb: 20, bb: 40, ante, min }, { sb: 50, bb: 100, ante, min }];
  const base = { eid: '7', stack: 1000, perTable: 6, lateLevel: 1, antes: false, decision: 20, levels: lv(10, 5) };
  const t = new Tournament(base, { now: () => clock, rand: rng(9) });
  // nothing changed: nothing announced
  assert.deepEqual(t.applyConfig(base).changed, []);
  // lobby: everything applies, stack too
  let r = t.applyConfig({ ...base, stack: 5000, antes: true, levels: lv(15, 5), felt: 'crimson', deck: 'four' });
  assert.deepEqual(r.changed.sort(), ['antes', 'blind schedule', 'card deck', 'starting stack', 'table colour'].sort());
  assert.equal(t.levelMsLeft(), 15 * 60000);
  assert.equal(t.level().ante, 5);
  assert.deepEqual(t.summary().look, { felt: 'crimson', deck: 'four' });
  t.register('a', { name: 'A' }); t.register('b', { name: 'B' }); t.start();
  assert.equal(t.players.get('a').stack, 5000);
  // 4 minutes into a 15 minute level, staff make levels 10 minutes: 6 left, not 10 or 15
  clock += 4 * 60000; t.tick();
  r = t.applyConfig({ ...base, stack: 9999, perTable: 9, antes: true, levels: [{ sb: 25, bb: 50, ante: 10, min: 10 }, ...lv(10, 5).slice(1)], decision: 40 });
  assert.ok(r.changed.includes('blind schedule') && r.changed.includes('decision time'));
  assert.deepEqual(r.kept.sort(), ['players per table', 'starting stack']);
  assert.equal(t.cfg.stack, 5000); assert.equal(t.cfg.perTable, 6);
  assert.equal(t.levelEndsAt - clock, 6 * 60000);
  assert.deepEqual(t.level(), { sb: 25, bb: 50, ante: 10, min: 10 });
  assert.equal(t.summary().blinds.sb, 25);
  // shorter than the time already played: the level ends on the next tick
  r = t.applyConfig({ ...base, antes: true, levels: lv(3, 5), decision: 40 });
  t.tick();
  assert.equal(t.levelIdx, 1);
  assert.equal(t.levelEndsAt - clock, 3 * 60000);
  // antes switched off mid-game: the current level shows no ante
  t.applyConfig({ ...base, antes: false, levels: lv(3, 5), decision: 40 });
  assert.equal(t.level().ante, 0);
  // fewer levels than the one being played: stays on the last one
  t.applyConfig({ ...base, levels: lv(3).slice(0, 1), decision: 40 });
  assert.equal(t.levelIdx, 0);
  // paused: the remaining time is kept as levelLeft
  t.pause(); const left = t.levelLeft;
  t.applyConfig({ ...base, levels: [{ sb: 10, bb: 20, ante: 0, min: 6 }], decision: 40 });
  assert.ok(t.levelLeft > left);
  assert.ok(t.chat.some(c => c.role === 'system' && /Staff updated the settings/.test(c.text)));
  // survives a restart
  const back = Tournament.fromJSON(JSON.parse(JSON.stringify(t.toJSON())), { now: () => clock });
  assert.equal(back.cfg.levels[0].min, 6);
  t.finish && (t.status = 'finished');
  assert.deepEqual(t.applyConfig({ ...base, stack: 1 }).changed, []);
});

test('approved sign-ups who have not joined are listed until they could no longer join', () => {
  let clock = 0;
  const t = new Tournament({ stack: 1000, perTable: 6, lateLevel: 1, levels: [{ sb: 10, bb: 20, ante: 0, min: 1 }, { sb: 20, bb: 40, ante: 0, min: 1 }] },
    { now: () => clock, rand: rng(3) });
  assert.equal(t.summary().approved, null);                          // older site: nothing listed
  assert.equal(t.setApproved([{ uid: '11', name: 'A' }, { uid: '12', name: 'B' }, { uid: '13', name: 'C' }, { uid: 'g1', name: 'guest' }]), true);
  assert.equal(t.setApproved([{ uid: '11', name: 'A' }, { uid: '12', name: 'B' }, { uid: '13', name: 'C' }]), false);   // same list: no change
  assert.equal(t.summary().approved, 3);
  t.register('11', { name: 'A' }); t.register('12', { name: 'B' });
  assert.deepEqual(t.summary().notJoined.map(a => a.pid), ['13']);
  t.start(); t.tick();
  assert.deepEqual(t.notJoined().map(a => a.pid), ['13']);           // late registration still open
  clock += 61_000; t.tick();
  assert.deepEqual(t.notJoined(), []);                               // late reg closed: nobody can join any more
  // approvals are not settings
  assert.deepEqual(t.applyConfig({ ...t.cfg, approved: [{ uid: '99' }] }).changed, []);
});

test('a player sees the name of their own hand, nobody else does', () => {
  let clock = 0;
  const t = new Tournament({ stack: 1000, perTable: 6 }, { now: () => clock, rand: rng(11) });
  t.register('a', { name: 'A' }); t.register('b', { name: 'B' }); t.register('c', { name: 'C' }); t.start(); t.tick();
  const tb = t.tables[0], h = tb.hand;
  for (const pid of ['a', 'b', 'c']) {
    const v = t.tableView(tb.id, pid), seat = h.ps.findIndex(p => p && p.pid === pid);
    assert.ok(v.mine && typeof v.mine.name === 'string' && v.mine.name.length > 2, 'own hand named');
    assert.deepEqual(v.mine, require('../src/poker/cards').describe(h.ps[seat].hole, h.board));
  }
  assert.equal(t.tableView(tb.id, null).mine, undefined, 'spectators get nothing');
  assert.equal(t.tableView(tb.id, 'zz').mine, undefined, 'someone not at the table gets nothing');
  // whoever acts first folds: no label for them any more
  const pid = h.ps[h.toAct].pid;
  assert.equal(t.act(pid, 'fold'), null);
  assert.equal(t.tableView(tb.id, pid).mine, undefined);
});
