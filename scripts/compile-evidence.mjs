import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyzePool } from '../lib/replay.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TICKETS = [10, 100];
const DEPTHS = [5, 15, 30];
const COSTS = {
  reference: {feeBps: 0, slippageBps: 0, networkFeeUSD: 0},
  standard: {feeBps: 0, slippageBps: 5, networkFeeUSD: 0.0003},
  stress: {feeBps: 5, slippageBps: 15, networkFeeUSD: 0.005},
};
const COVERAGE_KEYS = ['startRequested', 'endExclusive', 'fullyObservedFrom', 'fullyObservedUntilExclusive',
  'tradeEndpointSaturated', 'swapRowsReturned'];
const MAX_CASES = 8;
const MAX_TRACE_BINS = 12;
const iso = t => new Date(t * 1_000).toISOString().replace('.000Z', 'Z');
const round = (v, places = 6) => Number(v.toFixed(places));

function safeSource(source = {}) {
  const result = {};
  const hosts = new Set(['api.geckoterminal.com', 'www.geckoterminal.com', 'api.coingecko.com', 'pro-api.coingecko.com']);
  for (const key of ['meta', 'candles', 'trades', 'benchmark', 'benchmarkQuote', 'poolExplorer']) {
    if (!source[key]) continue;
    const url = new URL(source[key]);
    if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.username || url.password) {
      throw new Error('Unrecognized provider URL');
    }
    for (const name of [...url.searchParams.keys()]) {
      if (!['vs_currency','days','token','currency','aggregate','limit','include_empty_intervals','before_timestamp','include'].includes(name)) {
        url.searchParams.delete(name);
      }
    }
    url.hash = '';
    result[key] = url.href;
  }
  return result;
}

function adapt(raw, asOf) {
  const coverage = raw.coverage ?? {};
  const excluded = coverage.swapExcluded ?? {};
  const complete = !excluded.anomalous && !excluded.otherPair &&
    Number.isSafeInteger(coverage.fullyObservedFrom) && Number.isSafeInteger(coverage.fullyObservedUntilExclusive);
  return {id: raw.id, asOf,
    tradeCoverage: complete ? [{start: coverage.fullyObservedFrom, end: coverage.fullyObservedUntilExclusive}] : [],
    candles: raw.candles.map(([t,o,h,l,c,v]) => ({t,o,h,l,c,v})),
    trades: raw.trades.map(row => ({t: row.t, side: row.side, price: row.price, baseAmount: row.baseAmount,
      usd: row.quoteAmount, tx: row.signature})),
  };
}

function benchmarkAt(rows, t, reference) {
  let found = null;
  for (const [time, price] of rows) {
    if (time > t) break;
    if (Number.isFinite(price) && price > 0) found = [time, price];
  }
  if (!found || t - found[0] > 600 || !Number.isFinite(reference) || reference <= 0) {
    return {basisBps: null, basisAt: null, basisAgeSeconds: null};
  }
  return {basisBps: round((reference / found[1] - 1) * 10_000, 3),
    basisAt: found[0], basisAgeSeconds: t - found[0]};
}

// Publish one last eligible print per five-minute bucket, plus the exact
// first signed recovery. Never export intrabucket ticks or quote histories.
function trace(points, duration, hitMinute = null) {
  const width = duration / MAX_TRACE_BINS;
  const bins = new Map();
  let firstHit = null;
  for (const [minute, pct] of points.sort((a,b) => a[0] - b[0] || b[1] - a[1])) {
    const point = [round(minute, 4), round(pct, 6)];
    bins.set(Math.min(MAX_TRACE_BINS - 1, Math.floor(minute / width)), point);
    if (hitMinute !== null && Math.abs(hitMinute - minute) < 1e-8 && pct >= -1e-10) firstHit = point;
  }
  const picked = [...bins.values()];
  if (firstHit && !picked.some(([t,y]) => t === firstHit[0] && y === firstHit[1])) picked.push(firstHit);
  return picked.sort((a,b) => a[0] - b[0] || a[1] - b[1]);
}

function selectCases(events) {
  const order = ['RECOVERED', 'UNRECOVERED', 'CENSORED', 'DATA_GAP', 'UNWITNESSED'];
  const groups = order.map(status => events.filter(e => e.status === status));
  const chosen = [];
  // Round-robin, earliest event first within each class; charts are examples.
  for (let index = 0; chosen.length < MAX_CASES && index < events.length; index++) {
    for (const group of groups) {
      if (group[index] && chosen.length < MAX_CASES) chosen.push(group[index]);
    }
  }
  return chosen;
}

function publicEvent(e, pool, benchmark, settings) {
  const {ticketUSD, slippageBps, feeBps, exitNetworkFeeUSD, horizonMinutes} = settings;
  const sellFactor = (1 - slippageBps / 10000) * (1 - feeBps / 10000);
  const candle = pool.candles.find(c => c.t === e.t);
  const basisTime = e.entryAt ?? (e.t + 60);
  const basisReference = e.entryAt === null ? 'WICK_CLOSE' : 'ENTRY_SWAP';
  const basis = benchmarkAt(benchmark, basisTime, e.entryReferencePrice ?? candle?.c);
  const toPct = (net) => (net / ticketUSD - 1) * 100;
  const points = [];
  if (e.entryAt !== null) {
    for (const sale of pool.trades) {
      if (sale.t <= e.entryAt || sale.t > e.entryAt + horizonMinutes * 60 || sale.t >= pool.asOf ||
          sale.tx === e.entryTx || sale.side !== 'sell' || !(sale.baseAmount > 0) ||
          sale.baseAmount + 8 * Number.EPSILON * Math.max(e.quantity,sale.baseAmount) < e.quantity) continue;
      points.push([(sale.t - e.entryAt) / 60, toPct(sale.price * e.quantity * sellFactor - exitNetworkFeeUSD)]);
    }
  }
  const marks = [];
  if (e.proxy.breakEvenPrice !== null) {
    const clock = e.proxy.clockStart;
    const openAfter = Math.max(e.t + 60, e.entryAt === null ? clock : Math.floor(clock / 60) * 60 + 60);
    for (const c of pool.candles) {
      const close = c.t + 60;
      if (c.v <= 0 || c.t < openAfter || close > clock + horizonMinutes * 60 || close > pool.asOf) continue;
      const net = c.c / e.proxy.breakEvenPrice * (ticketUSD + exitNetworkFeeUSD) - exitNetworkFeeUSD;
      marks.push([(close - clock) / 60, toPct(net)]);
    }
  }
  const receipt = tx => tx && /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(tx) ? 'https://solscan.io/tx/' + tx : null;
  return {...e, basisReference, ...basis, receipts: {entry: receipt(e.entryTx), exit: receipt(e.exitTx)},
    trace: trace(points, horizonMinutes, e.recoveryMinutes), proxyTrace: trace(marks, horizonMinutes, e.proxy.minutes)};
}

function project(raw, pool, options) {
  const {settings, summary, events} = analyzePool(pool, options);
  const selected = selectCases(events);
  return {settings, summary, sampled: selected.length,
    events: selected.map(e => publicEvent(e, pool, raw.benchmark ?? [], settings))};
}

export function compileCapture(input) {
  if (input.schemaVersion !== 1 || input.unit !== 'USDC' || input.network !== 'solana' ||
      !Number.isSafeInteger(input.asOf) || !Array.isArray(input.pools) || !input.pools.length) throw new Error('Invalid snapshot header');
  const documents = {};
  const pools = [];
  for (const raw of input.pools) {
    if (!/^[A-Z0-9]{2,12}$/.test(raw.symbol) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw.id) ||
        Object.hasOwn(documents, raw.symbol)) throw new Error('Invalid or duplicate pool ID/symbol');
    const pool = adapt(raw, input.asOf);
    const common = {symbol: raw.symbol, name: raw.name, poolAddress: raw.id, dex: raw.dex, asOf: input.asOf};
    const coverage = Object.fromEntries(COVERAGE_KEYS.map(k => [k, raw.coverage[k] ?? null]));
    coverage.positiveVolumeMinutes = raw.candles.length;
    coverage.acceptedSwaps = raw.trades.length;
    coverage.benchmarkObservations = raw.benchmark.length;
    coverage.declaredTradeRanges = pool.tradeCoverage;
    const cases = {};
    for (const amount of TICKETS) for (const depth of DEPTHS) for (const [label,cost] of Object.entries(COSTS)) {
      const options = {ticketUSD: amount, depthBps: depth, ...cost, horizonMinutes: 60};
      const posted = project(raw, pool, {...options, mode: 'posted'});
      const confirmed = project(raw, pool, {...options, mode: 'confirmed'});
      cases[[amount,depth,label].join('|')] = {...posted, confirmed};
    }
    const source = safeSource(raw.source);
    const sourceUrls = new Set(Object.values(source));
    source.receipts = (input.provenance ?? [])
      .filter(r => sourceUrls.has(r.url) && /^[a-f0-9]{64}$/.test(r.sha256) && Number.isFinite(Date.parse(r.fetchedAt)))
      .map(r => ({url: r.url, fetchedAt: r.fetchedAt, sha256: r.sha256}));
    documents[raw.symbol] = {...common, asOfISO: iso(input.asOf), source, coverage,
      benchmarkCoinId: raw.benchmarkCoinId, scenarios: cases};
    pools.push({...common, file: raw.symbol + '.json'});
  }
  return {index: {schemaVersion: 1, asOf: input.asOf, asOfISO: iso(input.asOf), unit: input.unit,
    network: input.network, defaultPool: pools.some(p => p.symbol === 'SOL') ? 'SOL' : pools[0].symbol,
    defaultMode: 'confirmed', defaultScenario: '10|5|standard', tickets: TICKETS, depthsBps: DEPTHS, costs: COSTS,
    traceMethod: 'Last eligible observation in each 5-minute bucket, plus first qualifying recovery',
    maxPublishedEventsPerMode: MAX_CASES, pools}, documents};
}

async function main(args) {
  const flags = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (!['--input','--out'].includes(args[i]) || !args[i+1]) throw new Error('Expected --input PATH [--out DIRECTORY]');
    flags.set(args[i], args[i+1]);
  }
  if (!flags.has('--input')) throw new Error('Specify --input pointing to a private observations.json');
  const bytes = await readFile(resolve(flags.get('--input')));
  const {index, documents} = compileCapture(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
  index.inputSHA256 = createHash('sha256').update(bytes).digest('hex');
  const out = resolve(flags.get('--out') ?? join(ROOT, 'web', 'data'));
  await mkdir(out, {recursive: true});
  for (const pool of index.pools) await writeFile(join(out, basename(pool.file)), JSON.stringify(documents[pool.symbol]) + '\n');
  await writeFile(join(out, 'index.json'), JSON.stringify(index) + '\n');
  console.log(`Compiled ${index.pools.length} pools at ${index.asOfISO}; input SHA-256 ${index.inputSHA256}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
}
