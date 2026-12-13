/**
 * cards.js — deck and 7-card hand evaluator for Texas Hold'em.
 * A card is a number 0..51: rank = c % 13 (0 = deuce … 12 = ace), suit = Math.floor(c / 13) (0 s, 1 h, 2 d, 3 c).
 * evaluate(cards) takes 5 to 7 cards and returns { score, cat, name, best } — a higher score wins, equal scores split.
 */
const crypto = require('crypto');

const RANKS = '23456789TJQKA';
const SUITS = 'shdc';
const RANK_NAME = ['Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Jack', 'Queen', 'King', 'Ace'];
const PLURAL = ['Twos', 'Threes', 'Fours', 'Fives', 'Sixes', 'Sevens', 'Eights', 'Nines', 'Tens', 'Jacks', 'Queens', 'Kings', 'Aces'];
const CATS = ['High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush', 'Full House', 'Four of a Kind', 'Straight Flush'];

const rankOf = c => c % 13;
const suitOf = c => Math.floor(c / 13);
const str = c => RANKS[rankOf(c)] + SUITS[suitOf(c)];

/** A freshly shuffled deck (Fisher-Yates with crypto randomness). */
function deck() {
  const d = Array.from({ length: 52 }, (_, i) => i);
  for (let i = d.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

/** Score from a category and up to 5 tie-break ranks (base 13, most important first). */
const pack = (cat, ks) => { let s = cat; for (let i = 0; i < 5; i++) s = s * 13 + (ks[i] ?? 0); return s; };

/** Highest straight in a set of ranks (5 = wheel A-5); returns the top rank or -1. */
function straightTop(rankSet) {
  for (let top = 12; top >= 4; top--) if ([0, 1, 2, 3, 4].every(k => rankSet.has(top - k))) return top;
  return [12, 0, 1, 2, 3].every(r => rankSet.has(r)) ? 3 : -1;   // the wheel: A-2-3-4-5, five high
}
const straightRanks = top => top === 3 ? [3, 2, 1, 0, 12] : [top, top - 1, top - 2, top - 3, top - 4];

function evaluate(cards) {
  const byRank = Array.from({ length: 13 }, () => []);
  const bySuit = [[], [], [], []];
  for (const c of cards) { byRank[rankOf(c)].push(c); bySuit[suitOf(c)].push(c); }

  // straight flush / flush
  const fl = bySuit.find(s => s.length >= 5);
  if (fl) {
    const fr = new Set(fl.map(rankOf));
    const st = straightTop(fr);
    if (st >= 0) {
      const best = straightRanks(st).map(r => fl.find(c => rankOf(c) === r));
      return { score: pack(8, [st]), cat: 8, name: st === 12 ? 'Royal Flush' : `Straight Flush, ${RANK_NAME[st]} high`, best };
    }
  }
  const groups = [];
  for (let r = 12; r >= 0; r--) if (byRank[r].length) groups.push({ r, n: byRank[r].length });
  groups.sort((a, b) => b.n - a.n || b.r - a.r);
  const quads = groups.find(g => g.n === 4);
  if (quads) {
    const k = Math.max(...groups.filter(g => g.r !== quads.r).map(g => g.r));   // the highest other card, not the biggest group
    return { score: pack(7, [quads.r, k]), cat: 7, name: `Four of a Kind, ${PLURAL[quads.r]}`, best: [...byRank[quads.r], byRank[k][0]] };
  }
  const trips = groups.filter(g => g.n === 3);
  const pairs = groups.filter(g => g.n === 2);
  if (trips.length && (trips.length > 1 || pairs.length)) {
    const t = trips[0].r;
    const p = Math.max(trips[1] ? trips[1].r : -1, pairs[0] ? pairs[0].r : -1);
    return { score: pack(6, [t, p]), cat: 6, name: `Full House, ${PLURAL[t]} full of ${PLURAL[p]}`, best: [...byRank[t], ...byRank[p].slice(0, 2)] };
  }
  if (fl) {
    const top5 = fl.slice().sort((a, b) => rankOf(b) - rankOf(a)).slice(0, 5);
    return { score: pack(5, top5.map(rankOf)), cat: 5, name: `Flush, ${RANK_NAME[rankOf(top5[0])]} high`, best: top5 };
  }
  const st = straightTop(new Set(cards.map(rankOf)));
  if (st >= 0) return { score: pack(4, [st]), cat: 4, name: `Straight, ${RANK_NAME[st]} high`, best: straightRanks(st).map(r => byRank[r][0]) };
  const kick = (skip, n) => groups.filter(g => !skip.includes(g.r)).map(g => g.r).sort((a, b) => b - a).slice(0, n);
  if (trips.length) {
    const t = trips[0].r, ks = kick([t], 2);
    return { score: pack(3, [t, ...ks]), cat: 3, name: `Three of a Kind, ${PLURAL[t]}`, best: [...byRank[t], ...ks.map(r => byRank[r][0])] };
  }
  if (pairs.length >= 2) {
    const [a, b] = [pairs[0].r, pairs[1].r].sort((x, y) => y - x), ks = kick([a, b], 1);
    return { score: pack(2, [a, b, ...ks]), cat: 2, name: `Two Pair, ${PLURAL[a]} and ${PLURAL[b]}`, best: [...byRank[a], ...byRank[b], ...ks.map(r => byRank[r][0])] };
  }
  if (pairs.length) {
    const p = pairs[0].r, ks = kick([p], 3);
    return { score: pack(1, [p, ...ks]), cat: 1, name: `Pair of ${PLURAL[p]}`, best: [...byRank[p], ...ks.map(r => byRank[r][0])] };
  }
  const ks = kick([], 5);
  return { score: pack(0, ks), cat: 0, name: `${RANK_NAME[ks[0]]} High`, best: ks.map(r => byRank[r][0]) };
}

/**
 * What a player is holding right now, for their own eyes only: { name, cat, best } where best = the cards that make the
 * hand (from the flop on). Before the flop: "Pocket Kings" or "Ace-King suited".
 */
function describe(hole, board = []) {
  if (!Array.isArray(hole) || hole.length !== 2) return null;
  if (board.length >= 3) {
    const e = evaluate([...hole, ...board]);
    // the cards that make it, without kickers: pairs / trips / quads keep only the matched ranks; straights, flushes,
    // full houses use all five; a plain high card has none
    const n = r => e.best.filter(c => rankOf(c) === r).length;
    const core = [1, 2, 3, 7].includes(e.cat) ? e.best.filter(c => n(rankOf(c)) >= 2) : e.cat === 0 ? [] : e.best;
    return { name: e.name, cat: e.cat, best: core };
  }
  const [a, b] = hole.map(rankOf).sort((x, y) => y - x);
  if (a === b) return { name: `Pocket ${PLURAL[a]}`, cat: 1, best: hole.slice() };
  return { name: `${RANK_NAME[a]}-${RANK_NAME[b]}${suitOf(hole[0]) === suitOf(hole[1]) ? ' suited' : ''}`, cat: 0, best: [] };
}

/** "As Kh" -> [51, ...] (tests and logs). */
const parse = s => s.trim().split(/\s+/).map(t => RANKS.indexOf(t[0].toUpperCase()) + 13 * SUITS.indexOf(t[1].toLowerCase()));

module.exports = { deck, evaluate, describe, str, parse, rankOf, suitOf, CATS };
