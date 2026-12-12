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
