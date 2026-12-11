/**
 * Conditional Solana wick study. Times are integer UTC seconds. Each wick is
 * a separate hypothetical ticket. See METHODOLOGY.md for evidence assumptions.
 */
export const DEFAULT_SETTINGS = Object.freeze({
  ticketUSD: 10,
  depthBps: 50,
  feeBps: 0,
  slippageBps: 10,
  networkFeeUSD: 0.005,
  horizonMinutes: 60,
});

const BPS = 10_000;

function numeric(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}

function atLeast(value, floor) {
  const tolerance = 8 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(floor));
  return value + tolerance >= floor;
}

function settingsFor(input) {
  const s = {};
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    s[key] = numeric(input[key] ?? fallback);
  }
  s.entryNetworkFeeUSD = numeric(input.entryNetworkFeeUSD ?? s.networkFeeUSD);
  s.exitNetworkFeeUSD = numeric(input.exitNetworkFeeUSD ?? s.networkFeeUSD);
  for (const key of ['feeBps', 'slippageBps', 'depthBps']) {
    if (!(s[key] >= 0 && s[key] < BPS)) throw new RangeError(`${key} must be in [0, 10000)`);
  }
  for (const key of ['networkFeeUSD', 'entryNetworkFeeUSD', 'exitNetworkFeeUSD']) {
    if (!(Number.isFinite(s[key]) && s[key] >= 0)) throw new RangeError(`${key} must be finite and nonnegative`);
  }
  if (!Number.isFinite(s.ticketUSD) || s.ticketUSD <= s.entryNetworkFeeUSD) {
    throw new RangeError('ticketUSD must exceed the entry network fee');
  }
  if (!Number.isSafeInteger(s.horizonMinutes) || s.horizonMinutes < 1) {
    throw new RangeError('horizonMinutes must be a positive integer');
  }
  return s;
}

function validCandles(input, asOf) {
  const byMinute = new Map();
  const conflicts = new Set();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const c = {};
    for (const k of ['t', 'o', 'h', 'l', 'c']) c[k] = numeric(raw[k]);
    c.v = Number.isFinite(numeric(raw.v)) ? numeric(raw.v) : null;
    if (!Number.isSafeInteger(c.t) || c.t % 60 !== 0 || c.t + 60 > asOf) continue;
    if (![c.o, c.h, c.l, c.c].every(p => Number.isFinite(p) && p > 0)) continue;
    if (c.l > Math.min(c.o, c.c) || c.h < Math.max(c.o, c.c) || (c.v !== null && c.v < 0)) continue;
    if (conflicts.has(c.t)) continue;
    const previous = byMinute.get(c.t);
    if (previous && ['o', 'h', 'l', 'c', 'v'].some(k => previous[k] !== c[k])) {
      byMinute.delete(c.t);
      conflicts.add(c.t);
    } else byMinute.set(c.t, c);
  }
  return {byMinute, ordered: [...byMinute.values()].sort((a, b) => a.t - b.t), conflicts: conflicts.size};
}

function validTrades(input, asOf) {
  const swaps = [];
  const seen = new Set();
  for (const row of input) {
    if (!row || typeof row !== 'object') continue;
    const t = numeric(row.t);
    const price = numeric(row.price);
    const usd = numeric(row.usd);
    const statedQuantity = numeric(row.baseAmount);
    const base = Number.isFinite(statedQuantity) && statedQuantity > 0 ? statedQuantity : usd / price;
    const tx = typeof row.tx === 'string' ? row.tx.trim() : '';
    const side = row.side;
    if (!tx || (side !== 'buy' && side !== 'sell') || !Number.isSafeInteger(t) || t >= asOf) continue;
    if (!(Number.isFinite(price) && price > 0 && Number.isFinite(base) && base > 0)) continue;
    const key = `${tx}|${t}|${side}|${price}|${base}`;
    if (seen.has(key)) continue;
    seen.add(key);
    swaps.push({t, price, base, tx, side});
  }
  // Within one second use the least favorable matching price. Opposite-side
  // prints in the entry second never establish a later sale.
  return swaps.sort((a, b) => a.t - b.t || a.side.localeCompare(b.side) ||
    (a.side === 'buy' ? b.price - a.price : a.price - b.price) || a.tx.localeCompare(b.tx));
}

function coverageRanges(pool, asOf) {
  const ranges = pool.tradeCoverage ?? [{start: pool.coverageStart, end: pool.coverageEnd}];
  const ordered = ranges.filter(x => x && typeof x === 'object')
    .map(x => ({start: numeric(x.start), end: Math.min(asOf, numeric(x.end))}))
    .filter(x => Number.isSafeInteger(x.start) && Number.isSafeInteger(x.end) && x.end > x.start)
    .sort((a,b) => a.start - b.start);
  const merged = [];
  for (const range of ordered) {
    const last = merged.at(-1);
    if (last && last.end >= range.start) last.end = Math.max(last.end, range.end);
    else merged.push({...range});
  }
  return merged;
}

function covers(ranges, start, end) {
  return ranges.some(r => r.start <= start && r.end >= end);
}

function lowerBound(rows, t) {
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (rows[mid].t < t) low = mid + 1;
    else high = mid;
  }
  return low;
}

function position(entryPrice, s) {
  const fee = s.feeBps / BPS;
  const grossSwapUSD = (s.ticketUSD - s.entryNetworkFeeUSD) / (1 + fee);
  const quantity = grossSwapUSD / entryPrice;
  const netPerReferenceDollar = quantity * (1 - s.slippageBps / BPS) * (1 - fee);
  const breakEvenPrice = (s.ticketUSD + s.exitNetworkFeeUSD) / netPerReferenceDollar;
  return {quantity, breakEvenPrice, netPerReferenceDollar};
}

function findEntry(swaps, c, limit, s) {
  const observations = {buyPrints: 0, atLimit: 0, sellPrintsAtSize: 0};
  for (let i = lowerBound(swaps, c.t); i < swaps.length && swaps[i].t < c.t + 60; i++) {
    const w = swaps[i];
    if (w.side !== 'buy') continue;
    observations.buyPrints++;
    const price = w.price * (1 + s.slippageBps / BPS);
    if (!atLeast(limit, price)) continue;
    observations.atLimit++;
    const p = position(price, s);
    if (atLeast(w.base, p.quantity)) return {witness: w, price, ...p, observations};
  }
  return {witness: null, observations};
}

function findConfirmedEntry(swaps, c, s, usedBuys) {
  const from = c.t + 60;
  const observations = {buyPrints: 0, atLimit: 0, sellPrintsAtSize: 0};
  let first = null;
  for (let i = lowerBound(swaps, from); i < swaps.length && swaps[i].t < from + 900; i++) {
    const w = swaps[i];
    if (first && w.t > first.witness.t) break;
    if (w.side !== 'buy') continue;
    observations.buyPrints++;
    // Ticket coverage uses the actual quantity exchanged as well as its
    // effective quote notional. The standby ticket is never added to the tape.
    if (!atLeast(w.price * w.base, s.ticketUSD)) continue;
    const price = w.price * (1 + s.slippageBps / BPS);
    const p = position(price, s);
    if (!atLeast(w.base, p.quantity)) continue;
    if (first) return {witness: null, observations, reason: 'AMBIGUOUS_FIRST_BUY_SECOND'};
    first = {witness: w, price, ...p, observations};
  }
  if (!first) return {witness: null, observations, reason: 'NO_BUY_AT_SIZE_AFTER_CLOSE'};
  if (usedBuys.has(first.witness.tx)) return {witness: null, observations, reason: 'SHARED_ENTRY_WITNESS'};
  usedBuys.add(first.witness.tx);
  return first;
}

function scanExits(swaps, entry, s, horizons) {
  const t = entry.witness.t;
  const selectedDeadline = t + s.horizonMinutes * 60;
  const finalDeadline = t + horizons.at(-1) * 60;
  let first = null;
  let bestNetUSD = null;
  for (let i = lowerBound(swaps, t + 1); i < swaps.length && swaps[i].t <= finalDeadline; i++) {
    const w = swaps[i];
    if (w.side !== 'sell' || w.tx === entry.witness.tx || !atLeast(w.base, entry.quantity)) continue;
    const netUSD = w.price * entry.netPerReferenceDollar - s.exitNetworkFeeUSD;
    if (w.t <= selectedDeadline) {
      entry.observations.sellPrintsAtSize++;
      bestNetUSD = Math.max(bestNetUSD ?? -Infinity, netUSD);
    }
    if (!first && atLeast(netUSD, s.ticketUSD)) first = {w, netUSD};
  }
  return {first, bestNetUSD};
}

function exitWindows(entry, exit, ranges, asOf, horizons) {
  const windows = {};
  for (const h of horizons) {
    const deadline = entry.t + h * 60;
    const completed = deadline < asOf;
    const completeTape = covers(ranges, entry.t + 1, deadline + 1);
    const maturity = !completed ? 'CENSORED' : completeTape ? 'COMPLETE' : 'DATA_GAP';
    const beforeDeadline = exit && exit.w.t <= deadline;
    windows[h] = {maturity, recoveredAt: beforeDeadline ? exit.w.t : null};
  }
  return windows;
}

function closeMark(candles, c, entry, s, asOf, limit) {
  // A candle low cannot witness a trade. For unverified entries this path is
  // explicitly conditional on a full ticket at the posted limit, timed from
  // wick close. In both cases exclude the entry candle's high and close.
  const live = !!entry.witness;
  const start = live ? entry.witness.t : c.t + 60;
  const p = live ? entry : position(limit, s);
  const deadline = start + s.horizonMinutes * 60;
  const cutoff = Math.min(asOf, deadline);
  const firstMarkOpen = live ? Math.max(c.t + 60, Math.floor(start / 60) * 60 + 60) : c.t + 60;
  const expected = Math.max(0, Math.floor((cutoff - firstMarkOpen) / 60));
  let observed = 0;
  let cross = null;
  for (let i = lowerBound(candles, firstMarkOpen); i < candles.length; i++) {
    const next = candles[i];
    const closeAt = next.t + 60;
    if (closeAt > cutoff) break;
    observed++;
    if (cross === null && next.v > 0 && atLeast(next.c, p.breakEvenPrice)) cross = closeAt;
  }
  const maturity = deadline > asOf ? 'CENSORED' : observed === expected ? 'COMPLETE' : 'DATA_GAP';
  return {entryAssumption: live ? 'SWAP_WITNESS' : 'HYPOTHETICAL_AT_LIMIT',
    clockStart: start, breakEvenPrice: p.breakEvenPrice, firstCloseAt: cross,
    minutes: cross === null ? null : (cross - start) / 60,
    maturity, observedBars: observed, expectedBars: expected};
}

function analyzeWick(poolId, candles, swaps, c, prior, s, ranges, asOf, horizons, mode, usedBuys) {
  const posted = mode === 'posted';
  const limitPrice = posted ? prior.c * (1 - s.depthBps / BPS) : null;
  const from = posted ? c.t : c.t + 60;
  const until = posted ? c.t + 60 : from + 900;
  const entry = posted ? findEntry(swaps, c, limitPrice, s) : findConfirmedEntry(swaps, c, s, usedBuys);
  const proxy = posted || entry.witness ? closeMark(candles, c, entry, s, asOf, limitPrice) :
    {entryAssumption: 'NO_ENTRY', clockStart: null, breakEvenPrice: null, firstCloseAt: null,
      minutes: null, maturity: 'NO_ENTRY', observedBars: 0, expectedBars: 0};
  const e = {id: `${poolId}:${c.t}`, t: c.t, priorClose: prior?.c ?? null, limitPrice, wickLow: c.l,
    dipBps: (1 - c.l / (posted ? prior.c : Math.min(c.o, c.c))) * BPS, entryAt: null, entryTx: null, entryPrice: null,
    entryReferencePrice: null, quantity: null, breakEvenPrice: null, recoveredAt: null,
    recoveryMinutes: null, exitTx: null, exitReferencePrice: null, exitNetUSD: null,
    bestObservedNetUSD: null, status: 'UNWITNESSED', entryReason: null, firstObservedExitExactOnTape: false,
    completeEntryTape: covers(ranges, from, until), firstObservedEntryExactOnTape: false,
    observations: entry.observations, windows: {}, proxy};
  if (!entry.witness) {
    e.entryReason = entry.reason ?? (entry.observations.atLimit ? 'INSUFFICIENT_BUY_SIZE' :
      entry.observations.buyPrints ? 'NO_BUY_AT_LIMIT' : 'NO_BUY_PRINT');
    return e;
  }
  e.entryAt = entry.witness.t;
  e.entryTx = entry.witness.tx;
  e.entryPrice = entry.price;
  e.entryReferencePrice = entry.witness.price;
  e.quantity = entry.quantity;
  e.breakEvenPrice = entry.breakEvenPrice;
  e.entryReason = posted ? 'BUY_PRINT_AT_SIZE_AND_PRICE' : 'BUY_PRINT_AT_SIZE_AFTER_CLOSE';
  e.firstObservedEntryExactOnTape = covers(ranges, from, e.entryAt + 1);
  const {first, bestNetUSD} = scanExits(swaps, entry, s, horizons);
  e.bestObservedNetUSD = bestNetUSD;
  e.windows = exitWindows(entry.witness, first, ranges, asOf, horizons);
  const selected = e.windows[s.horizonMinutes];
  if (selected.recoveredAt !== null) {
    e.status = 'RECOVERED';
    e.recoveredAt = first.w.t;
    e.recoveryMinutes = (first.w.t - e.entryAt) / 60;
    e.exitTx = first.w.tx;
    e.exitReferencePrice = first.w.price;
    e.exitNetUSD = first.netUSD;
    e.firstObservedExitExactOnTape = covers(ranges, e.entryAt + 1, first.w.t + 1);
  } else e.status = selected.maturity === 'COMPLETE' ? 'UNRECOVERED' : selected.maturity;
  return e;
}

export function summarizeEvents(events, horizons = [10, 30, 60]) {
  const witnessed = events.filter(e => e.entryAt !== null);
  const rates = horizons.map(minutes => {
    const row = {minutes, mature: 0, recovered: 0, unrecovered: 0, censored: 0, dataGaps: 0,
      observedRecoveries: 0, rate: null};
    for (const event of witnessed) {
      const window = event.windows[minutes];
      if (!window) continue;
      if (window.recoveredAt !== null) row.observedRecoveries++;
      if (window.maturity === 'CENSORED') row.censored++;
      else if (window.maturity === 'DATA_GAP') row.dataGaps++;
      else {
        row.mature++;
        if (window.recoveredAt !== null) row.recovered++;
        else row.unrecovered++;
      }
    }
    if (row.mature > 0) row.rate = row.recovered / row.mature;
    return row;
  });
  return {wickCount: events.length, witnessedEntries: witnessed.length,
    unwitnessed: events.length - witnessed.length, rates};
}

export function analyzePool(pool = {}, inputSettings = {}) {
  const settings = settingsFor(inputSettings);
  const mode = inputSettings.mode ?? 'posted';
  if (mode !== 'posted' && mode !== 'confirmed') throw new RangeError('mode must be posted or confirmed');
  const asOf = numeric(pool.asOf ?? Math.floor(Date.now() / 1000));
  if (!Number.isSafeInteger(asOf)) throw new RangeError('asOf must be Unix seconds');
  const candles = validCandles(pool.candles ?? [], asOf);
  const swaps = validTrades(pool.trades ?? [], asOf);
  const ranges = coverageRanges(pool, asOf);
  const horizons = [...new Set([10, 30, 60, settings.horizonMinutes])].sort((a,b) => a-b);
  const events = [];
  const usedBuys = new Set();
  for (const c of candles.ordered) {
    const prior = candles.byMinute.get(c.t - 60);
    if (!(c.v > 0) || c.l >= Math.min(c.o, c.c) || (mode === 'posted' && !(prior?.v > 0))) continue;
    const reference = mode === 'posted' ? prior.c : Math.min(c.o, c.c);
    if (!atLeast(reference * (1 - settings.depthBps / BPS), c.l)) continue;
    events.push(analyzeWick(pool.id ?? 'pool', candles.ordered, swaps, c, prior, settings, ranges, asOf, horizons, mode, usedBuys));
  }
  return {asOf, settings: {...settings, mode}, events, summary: summarizeEvents(events, horizons),
    dataQuality: {closedCandles: candles.ordered.length, swaps: swaps.length,
      conflictedCandles: candles.conflicts, tradeCoverage: ranges}};
}
