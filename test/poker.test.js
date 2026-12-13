// Poker engine tests:  node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, parse } = require('../src/poker/cards');
const { Hand } = require('../src/poker/hand');

const ev = s => evaluate(parse(s));
const beats = (a, b) => assert.ok(ev(a).score > ev(b).score, `${a} (${ev(a).name}) should beat ${b} (${ev(b).name})`);
const ties = (a, b) => assert.equal(ev(a).score, ev(b).score, `${a} should tie ${b}`);

test('hand names', () => {
  assert.equal(ev('As Ks Qs Js Ts 2d 3c').name, 'Royal Flush');
  assert.equal(ev('5h 4h 3h 2h Ah Kd Kc').name, 'Straight Flush, Five high');
  assert.equal(ev('9c 9d 9h 9s Ah 2c 3d').name, 'Four of a Kind, Nines');
  assert.equal(ev('Kc Kd Kh 7s 7h 7c 2d').name, 'Full House, Kings full of Sevens');
  assert.equal(ev('Ac Td 2h 3s 4h 5c Kd').name, 'Straight, Five high');
  assert.equal(ev('2c 2d 5h 5s 9h 9c Kd').name, 'Two Pair, Nines and Fives');
  assert.equal(ev('2c 7d 9h Js Ah 4c 5d').name, 'Ace High');
});

test('hand order and kickers', () => {
  beats('As Ks Qs Js Ts', '9h 9d 9c 9s Ad');
  beats('9h 9d 9c 9s 2d', '8h 8d 8c 8s Ad');
  beats('9h 9d 9c 9s 3d 2c 2h', '9h 9d 9c 9s 2d 2c 2h');      // quads: best kicker
  beats('2h 4h 6h 8h Th', 'Ac Kd Qh Js Tc');                  // flush > straight
  beats('6c 5d 4h 3s 2c', 'Ac 2d 3h 4s 5c');                  // 6-high straight > wheel
  beats('Ah Ad Kc Kd 2c', 'Ah Ad Qc Qd Kc');                  // two pair
  beats('Ah Ad Kc Kd 5c 5d 3h', 'Ah Ad Kc Kd 4c 4d 3h');       // two pair, 3 pairs: kicker is the best leftover card
  beats('Kh Kd 8c 7d 5c', 'Kh Kd 8c 7d 4c');
  ties('Ah Kd Qc Jd 9h 2c 3d', 'As Kc Qd Jh 9s 2d 4c');
  beats('Kc Kd Kh 7s 7h 7c Ad', 'Qc Qd Qh As Ah 2c 3d');      // full house from two trips
});

// deck that deals in the given order (Hand pops from the end)
const fixed = s => parse(s).reverse();
const mk = (stacks, button = 0, cards = null, ante = 0) =>
  new Hand({ seats: stacks.map((st, i) => st == null ? null : { pid: 'p' + i, stack: st }), button, sb: 50, bb: 100, ante, cards });
const stacks = h => h.ps.map(p => p ? p.stack : null);

test('heads-up: button posts the small blind and acts first preflop, last after', () => {
  const h = mk([1000, 1000], 0);
  assert.equal(h.sbSeat, 0); assert.equal(h.bbSeat, 1);
  assert.equal(h.toAct, 0);
  assert.equal(h.act(0, 'call'), null);
  assert.equal(h.toAct, 1);                                   // big blind option
  assert.equal(h.act(1, 'check'), null);
  assert.equal(h.phase, 'street_done');
  h.nextStreet();
  assert.equal(h.toAct, 1);                                   // big blind first after the flop
});

test('blinds, BB option, raise sizes', () => {
  const h = mk([5000, 5000, 5000, 5000], 0);                  // sb 1, bb 2, utg 3
  assert.equal(h.toAct, 3);
  assert.equal(h.legal(3).minTo, 200);
  assert.match(h.act(3, 'raise', 150), /Minimum is 200/);
  assert.equal(h.act(3, 'raise', 300), null);                 // raise of 200
  assert.equal(h.legal(0).minTo, 500);
  assert.equal(h.act(0, 'raise', 500), null);
  assert.equal(h.act(1, 'fold'), null);
  assert.equal(h.act(2, 'fold'), null);
  assert.equal(h.act(3, 'call'), null);
  assert.equal(h.phase, 'street_done');
  assert.equal(h.potTotal(), 50 + 100 + 500 + 500);
});

test('uncontested: uncalled bet is returned', () => {
  const h = mk([1000, 1000, 1000], 0);                        // sb 1, bb 2, button 0 first
  h.act(0, 'raise', 1000);                                    // all in
  h.act(1, 'fold'); h.act(2, 'fold');
  assert.equal(h.phase, 'done');
  assert.deepEqual(stacks(h), [1150, 950, 900]);
});

test('incomplete all-in raise does not re-open the betting', () => {
  const h = mk([5000, 5000, 5000, 280], 3);                   // button 3 -> sb 0, bb 1, utg 2 ... seat 3 short
  h.act(2, 'call');                                           // 100
  h.act(3, 'allin');                                          // 280: raise of 180 (full, >= 100)
  h.act(0, 'call'); h.act(1, 'call');
  h.act(2, 'call');
  assert.equal(h.phase, 'street_done');

  const g = mk([5000, 5000, 5000, 150], 3);
  assert.equal(g.act(2, 'raise', 200), null);                 // utg raises to 200
  g.act(3, 'allin');                                          // to 150 < 200: just a call
  g.act(0, 'call'); g.act(1, 'call');
  assert.equal(g.phase, 'street_done');
  const k = mk([5000, 5000, 1000], 2);                        // button 2: sb 0, bb 1, seat 2 first
  k.act(2, 'call'); k.act(0, 'call'); k.act(1, 'check'); k.nextStreet();
  k.act(0, 'bet', 700);                                       // bet 700
  k.act(1, 'call');
  k.act(2, 'allin');                                          // 900 total: raise of 200 < 700 -> incomplete
  assert.equal(k.toAct, 0);
  assert.equal(k.legal(0).canRaise, false, 'already acted, facing an incomplete raise: call or fold only');
  k.act(0, 'call');
  assert.equal(k.legal(1).canRaise, false);
});

test('side pots and uncalled excess', () => {
  // seat0 100, seat1 300, seat2 500 all in preflop. seat0 best, seat1 second, seat2 worst.
  // deal order: sb (1), bb (2), btn (0) twice; then burn+flop, burn+turn, burn+river
  const cards = fixed('Kd 2c Ah Kc 3d As  9s  Ad 7h 8c  9d  Js  9h  Qh');
  const h = mk([100, 300, 500], 0, cards);
  h.act(0, 'allin'); h.act(1, 'allin'); h.act(2, 'allin');
  while (h.phase === 'street_done') h.nextStreet();
  assert.equal(h.phase, 'done');
  // pots: 300 (all) -> seat0, 400 (seats 1,2) -> seat1, 200 uncalled back to seat2
  assert.deepEqual(stacks(h), [300, 400, 200]);
  assert.equal(h.result.pots.length, 2);
});

test('split pot with odd chip goes left of the button', () => {
  const cards = fixed('2c 3c 2d 3d 4h 4s  9s  Ah Kh Qh  9d  Jh  9h  Th');   // board royal in hearts: everyone ties
  const h = mk([1000, 1000, 1000], 0, cards, 1);               // ante 1 -> pot not divisible
  h.act(0, 'call'); h.act(1, 'call'); h.act(2, 'check');
  while (h.phase !== 'done') { if (h.phase === 'street_done') h.nextStreet(); else h.act(h.toAct, 'check'); }
  const total = stacks(h).reduce((a, b) => a + b, 0);
  assert.equal(total, 3000);
  assert.equal(h.result.pots[0].winners.length, 3);
  assert.equal(stacks(h)[1], Math.max(...stacks(h)));         // seat 1 is first left of the button
});

test('random play never creates or loses chips', () => {
  const acts = ['fold', 'check', 'call', 'raise', 'allin'];
  for (let i = 0; i < 30000; i++) {
    const n = 2 + (i % 8);
    const st = Array.from({ length: n }, () => 1 + Math.floor(Math.random() * 3000));
    const h = mk(st, i % n, null, i % 3 ? 0 : 10);
    const before = st.reduce((a, b) => a + b, 0);
    let guard = 0;
    while (h.phase !== 'done' && guard++ < 500) {
      if (h.phase === 'street_done') { h.nextStreet(); continue; }
      const L = h.legal(h.toAct);
      const a = acts[Math.floor(Math.random() * acts.length)];
      const to = L.minTo + Math.floor(Math.random() * Math.max(1, L.maxTo - L.minTo));
      if (h.act(h.toAct, a, to)) h.act(h.toAct, L.canCheck ? 'check' : 'fold');
    }
    assert.equal(h.phase, 'done', 'hand finished');
    assert.equal(stacks(h).reduce((a, b) => a + (b || 0), 0), before, 'chips conserved');
    assert.ok(stacks(h).every(s => s === null || s >= 0));
  }
});

test('7-card result equals the best of all 21 five-card hands', () => {
  const { deck } = require('../src/poker/cards');
  for (let i = 0; i < 20000; i++) {
    const c = deck().slice(0, 7);
    let best = -1;
    for (let a = 0; a < 7; a++) for (let b = a + 1; b < 7; b++) best = Math.max(best, evaluate(c.filter((_, k) => k !== a && k !== b)).score);
    assert.equal(evaluate(c).score, best);
  }
});

test('describe: what a player holds, before and after the flop', () => {
  const { describe } = require('../src/poker/cards');
  assert.equal(describe(parse('Kh Kd')).name, 'Pocket Kings');
  assert.equal(describe(parse('Ah Kh')).name, 'Ace-King suited');
  assert.equal(describe(parse('Ks Ah')).name, 'Ace-King');
  assert.equal(describe(parse('7c 2d')).name, 'Seven-Two');
  assert.equal(describe(parse('Kh 7d'), parse('Ks 7c 2h')).name, 'Two Pair, Kings and Sevens');
  assert.equal(describe(parse('Ah 9h'), parse('2h 5h Kh Qc')).name, 'Flush, Ace high');
  const p = describe(parse('Qs Jd'), parse('Qh 4c 8s 2d 3h'));
  assert.equal(p.name, 'Pair of Queens'); assert.equal(p.cat, 1); assert.deepEqual(p.best.map(c => c % 13).sort(), [10, 10]);   // the two queens, no kickers
  assert.equal(describe(parse('Kh 7d'), parse('Ks 7c 2h')).best.length, 4);
  assert.equal(describe(parse('Ah 9h'), parse('2h 5h Kh Qc')).best.length, 5);
  assert.deepEqual(describe(parse('Ah 9d'), parse('2h 5c Kh Qc')).best, []);
  assert.equal(describe(parse('Ah')), null);
});
