/**
 * hand.js — one hand of No-Limit Texas Hold'em at one table. Pure rules, no timers: the table (tournament.js) drives it.
 *
 *   new Hand({ seats, button, sb, bb, ante })   seats: [{ pid, stack, sittingOut } | null], button: seat index
 *   hand.toAct                                   seat index whose turn it is (-1 when nobody can act)
 *   hand.legal(seat)                             what that seat may do now
 *   hand.act(seat, action, to)                   fold | check | call | bet | raise | allin  ('to' = total bet this street)
 *   hand.phase                                   'betting' | 'street_done' (call nextStreet()) | 'done' (see hand.result)
 *
 * Rules: antes are dead money; heads-up the button posts the small blind and acts first before the flop; a short all-in big
 * blind still has to be called for the full big blind; a raise must be at least the previous full raise; an all-in raise
 * smaller than that does not re-open the betting for players who already acted; an uncalled bet goes back to its owner;
 * side pots by contribution; an odd chip goes to the first winner left of the button.
 */
const { deck, evaluate } = require('./cards');

class Hand {
  constructor({ seats, button, sb, bb, ante = 0, cards = null }) {
    this.n = seats.length;
    this.sb = sb; this.bb = bb; this.ante = ante;
    this.deck = cards ? cards.slice() : deck();      // tests can pass a fixed deck (dealt from the end)
    this.board = [];
    this.street = 'preflop';
    this.phase = 'betting';
    this.log = [];
    this.result = null;
    this.ps = seats.map((s, i) => s && s.stack > 0 ? {
      pid: s.pid, seat: i, stack: s.stack, start: s.stack, hole: [], folded: false, allIn: false,
      bet: 0, total: 0, acted: false, seen: 0, sittingOut: !!s.sittingOut, last: null,
    } : null);
    const live = this.ps.filter(Boolean);
    if (live.length < 2) throw new Error('A hand needs two players');
    this.button = button;
    const after = (i) => this.next(i, p => true);
    if (live.length === 2) { this.sbSeat = this.ps[button] ? button : after(button); this.bbSeat = after(this.sbSeat); }
    else { this.sbSeat = after(button); this.bbSeat = after(this.sbSeat); }

    for (let r = 0; r < 2; r++) for (const p of this.order(this.sbSeat)) p.hole.push(this.deck.pop());
    if (ante > 0) for (const p of live) { const a = Math.min(ante, p.stack); p.stack -= a; p.total += a; if (!p.stack) p.allIn = true; }
    this.post(this.sbSeat, sb, 'sb');
    this.post(this.bbSeat, bb, 'bb');
    this.currentBet = Math.max(bb, ...live.map(p => p.bet));
    this.minRaise = bb;
    this.raiseId = 1;
    this.toAct = -1;
    this.setTurn(this.bbSeat);
    this.checkRound();
  }

  /** Seats in order starting at `from` (inclusive), players only. */
  order(from) { const out = []; for (let k = 0; k < this.n; k++) { const p = this.ps[(from + k) % this.n]; if (p) out.push(p); } return out; }
  /** Next seat after i whose player matches f. */
  next(i, f) { for (let k = 1; k <= this.n; k++) { const p = this.ps[(i + k) % this.n]; if (p && f(p)) return p.seat; } return -1; }

  post(seat, amount, kind) {
    const p = this.ps[seat];
    const a = Math.min(amount, p.stack);
    p.stack -= a; p.bet += a; p.total += a;
    if (!p.stack) p.allIn = true;
    this.log.push({ seat, pid: p.pid, a: kind, amt: a });
  }

  contenders() { return this.ps.filter(p => p && !p.folded); }
  canActCount() { return this.ps.filter(p => p && !p.folded && !p.allIn).length; }
  needsAction(p) { return p && !p.folded && !p.allIn && (!p.acted || p.bet < this.currentBet); }
  potTotal() { return this.ps.reduce((s, p) => s + (p ? p.total : 0), 0); }

  setTurn(afterSeat) { this.toAct = this.next(afterSeat, p => this.needsAction(p)); }

  legal(seat) {
    const p = this.ps[seat];
    if (this.phase !== 'betting' || seat !== this.toAct || !p) return null;
    const toCall = Math.max(0, this.currentBet - p.bet);
    const call = Math.min(toCall, p.stack);
    const others = this.ps.some(o => o && o !== p && !o.folded && !o.allIn);
    const reopened = !p.acted || p.seen < this.raiseId;
    const canRaise = p.stack > toCall && reopened && others;          // nobody left who can call a raise: call or fold only
    const maxTo = p.bet + p.stack;
    const minTo = Math.min(maxTo, this.currentBet === 0 ? this.bb : this.currentBet + this.minRaise);
    return { toCall, call, canCheck: toCall === 0, canRaise: canRaise && maxTo > this.currentBet, minTo, maxTo, isBet: this.currentBet === 0, bet: p.bet, stack: p.stack };
  }

  /** Returns null when done, or an error message. */
  act(seat, action, to = 0) {
    const L = this.legal(seat);
    if (!L) return 'Not your turn';
    const p = this.ps[seat];
    if (action === 'allin') {
      if (L.canRaise) { action = 'raise'; to = L.maxTo; }
      else if (L.toCall > 0) action = 'call';
      else action = 'check';
    }
    if (action === 'bet') action = 'raise';
    if (action === 'fold') {
      p.folded = true; p.last = 'fold';
    } else if (action === 'check') {
      if (!L.canCheck) return 'You cannot check';
      p.last = 'check';
    } else if (action === 'call') {
      if (L.toCall === 0) { p.last = 'check'; }
      else { this.pay(p, L.call); p.last = p.allIn ? 'allin' : 'call'; }
    } else if (action === 'raise') {
      if (!L.canRaise) return L.toCall > 0 ? 'You can only call or fold' : 'You cannot bet';
      to = Math.floor(Number(to));
      if (!Number.isFinite(to)) return 'Bad amount';
      if (to > L.maxTo) to = L.maxTo;
      if (to < L.minTo && to !== L.maxTo) return `Minimum is ${L.minTo}`;
      if (to <= this.currentBet) return 'Raise must be higher than the current bet';
      const size = to - this.currentBet;
      if (size >= this.minRaise) { this.minRaise = size; this.raiseId++; }   // a full raise re-opens the betting
      const wasBet = this.currentBet === 0;
      this.currentBet = to;
      this.pay(p, to - p.bet);
      p.last = p.allIn ? 'allin' : wasBet ? 'bet' : 'raise';
    } else return 'Unknown action';
    p.acted = true; p.seen = this.raiseId;
    this.log.push({ seat, pid: p.pid, a: p.last, amt: p.bet, street: this.street });
    this.lastAction = { seat, a: p.last, amt: p.bet };
    if (this.contenders().length === 1) { this.finishUncontested(); return null; }
    this.setTurn(seat);
    this.checkRound();
    return null;
  }

  pay(p, amt) { amt = Math.min(amt, p.stack); p.stack -= amt; p.bet += amt; p.total += amt; if (!p.stack) p.allIn = true; }

  /** Betting round over? Then return the uncalled part of the top bet and stop for the next street (or the showdown). */
  checkRound() {
    if (this.phase !== 'betting') return;
    if (this.contenders().length === 1) { this.finishUncontested(); return; }
    if (this.toAct !== -1) return;
    this.returnUncalled();
    for (const p of this.ps) if (p) p.bet = 0;
    this.currentBet = 0;
    if (this.street === 'river') { this.showdown(); return; }
    this.phase = 'street_done';
    this.runout = this.canActCount() <= 1;            // nobody left to bet against: just deal the rest
  }

  returnUncalled() {
    const ps = this.ps.filter(Boolean).sort((a, b) => b.bet - a.bet);
    if (ps.length < 2) return;
    const diff = ps[0].bet - ps[1].bet;
    if (diff > 0) {
      const p = ps[0];
      p.bet -= diff; p.total -= diff; p.stack += diff;
      if (p.stack > 0) p.allIn = false;
      this.log.push({ seat: p.seat, pid: p.pid, a: 'return', amt: diff });
      this.returned = { seat: p.seat, amt: diff };
    }
  }

  nextStreet() {
    if (this.phase !== 'street_done') return;
    this.deck.pop();                                    // burn
    if (this.street === 'preflop') { this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop()); this.street = 'flop'; }
    else if (this.street === 'flop') { this.board.push(this.deck.pop()); this.street = 'turn'; }
    else { this.board.push(this.deck.pop()); this.street = 'river'; }
    this.phase = 'betting';
    for (const p of this.ps) if (p) { p.acted = false; p.last = p.folded ? 'fold' : p.allIn ? 'allin' : null; }
    this.minRaise = this.bb; this.raiseId++; this.currentBet = 0; this.lastAction = null;
    if (this.canActCount() <= 1) { this.toAct = -1; }
    else this.setTurn(this.button);
    this.checkRound();
  }

  finishUncontested() {
    this.returnUncalled();
    const w = this.contenders()[0];
    const amount = this.potTotal();
    for (const p of this.ps) if (p) p.bet = 0;
    w.stack += amount;
    this.phase = 'done'; this.toAct = -1;
    this.result = { uncontested: true, pots: [{ amount, winners: [w.seat] }], wins: { [w.seat]: amount }, shows: {} };
  }

  pots() {
    const ps = this.ps.filter(Boolean);
    const cont = ps.filter(p => !p.folded && p.total > 0);
    const levels = [...new Set(cont.map(p => p.total))].sort((a, b) => a - b);
    const pots = []; let prev = 0;
    for (const L of levels) {
      const amount = ps.reduce((s, p) => s + Math.min(p.total, L) - Math.min(p.total, prev), 0);
      if (amount > 0) pots.push({ amount, eligible: cont.filter(p => p.total >= L).map(p => p.seat) });
      prev = L;
    }
    const extra = ps.reduce((s, p) => s + Math.max(0, p.total - prev), 0);   // folded money above every live stack
    if (extra && pots.length) pots[pots.length - 1].amount += extra;
    // a pot only one player can win (their own over-call never happens after returnUncalled, but keep it tidy)
    return pots;
  }

  showdown() {
    while (this.board.length < 5) { this.deck.pop(); this.board.push(this.deck.pop()); }
    this.street = 'showdown';
    const cont = this.contenders();
    const shows = {};
    for (const p of cont) { const e = evaluate([...p.hole, ...this.board]); shows[p.seat] = { score: e.score, name: e.name, best: e.best, hole: p.hole }; }
    const wins = {}, out = [];
    for (const pot of this.pots()) {
      const best = Math.max(...pot.eligible.map(s => shows[s].score));
      const winners = pot.eligible.filter(s => shows[s].score === best);
      const share = Math.floor(pot.amount / winners.length);
      let odd = pot.amount - share * winners.length;
      // odd chips: first winner(s) to the left of the button
      const ordered = this.order((this.button + 1) % this.n).map(p => p.seat).filter(s => winners.includes(s));
      for (const s of ordered) { const amt = share + (odd > 0 ? 1 : 0); if (odd > 0) odd--; wins[s] = (wins[s] || 0) + amt; this.ps[s].stack += amt; }
      out.push({ amount: pot.amount, winners, hand: shows[winners[0]].name });
    }
    for (const p of this.ps) if (p) p.bet = 0;
    this.phase = 'done'; this.toAct = -1;
    this.result = { uncontested: false, pots: out, wins, shows };
  }
}

module.exports = { Hand };
