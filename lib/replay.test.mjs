import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzePool, summarizeEvents} from './replay.mjs';

const flat = (t, p = 100, v = 20) => ({t, o:p, h:p, l:p, c:p, v});
const wick = {t:60, o:100, h:102, l:85, c:98, v:800};
const buy = (t = 80, price = 90, usd = 500, tx = `in-${t}`) => ({t, side:'buy', price, usd, tx});
const sell = (t = 160, price = 94, usd = 500, tx = `out-${t}`) => ({t, side:'sell', price, usd, tx});
const baseline = {ticketUSD:10, depthBps:500, feeBps:0, slippageBps:0, networkFeeUSD:0};
const basePool = {id:'P', candles:[flat(0),wick], trades:[], coverageStart:0, coverageEnd:5000, asOf:5000};
const run = (p = {}, s = {}) => analyzePool({...basePool, ...p}, {...baseline, ...s});
const first = (p, s) => run(p,s).events[0];
const row = (r, h) => r.summary.rates.find(x=>x.minutes===h);
function near(actual, expected) { assert.ok(Math.abs(actual-expected) <= Math.max(Math.abs(expected),1)*1e-11, `${actual} vs ${expected}`); }

test('post-wick signal is known before the buy witness and has no limit-price assumption', () => {
  const e=first({candles:[wick,flat(120,150),flat(180,150),flat(240,150),flat(300,150)],
    trades:[buy(100,1),buy(240,110),sell(240,140),sell(241,120)]}, {mode:'confirmed'});
  assert.equal(e.limitPrice,null); assert.equal(e.priorClose,null); assert.equal(e.entryAt,240);
  assert.equal(e.entryPrice,110); assert.equal(e.recoveredAt,241); assert.equal(e.proxy.firstCloseAt,360);
  const no=first({trades:[buy(119,1),buy(1020,5)]},{mode:'confirmed'});
  assert.equal(no.entryAt,null); assert.equal(no.proxy.entryAssumption,'NO_ENTRY'); assert.equal(no.proxy.firstCloseAt,null);
});

test('post-wick earliest second with two size-qualified buys or reused entry stays unwitnessed', () => {
  const collision=first({trades:[buy(130,90,500,'one'),buy(130,91,500,'two'),buy(140)]},{mode:'confirmed'});
  assert.equal(collision.entryReason,'AMBIGUOUS_FIRST_BUY_SECOND');
  const s=run({candles:[wick,{...wick,t:120}],trades:[buy(190,90,500,'same'),sell(191)]},{mode:'confirmed'});
  assert.equal(s.summary.witnessedEntries,1); assert.equal(s.events[1].entryReason,'SHARED_ENTRY_WITNESS');
});

test('post-wick complete unanswered horizons count and absent tape stays outside denominator', () => {
  const p={candles:[wick],trades:[buy(100,10,1000),buy(145,120,1000),sell(185,100)]};
  assert.equal(row(run(p,{mode:'confirmed'}),60).unrecovered,1);
  assert.equal(row(run({...p,coverageEnd:744},{mode:'confirmed'}),10).dataGaps,1);
  assert.equal(row(run({...p,coverageEnd:745},{mode:'confirmed'}),10).dataGaps,1);
  assert.equal(row(run({...p,coverageEnd:746},{mode:'confirmed'}),10).mature,1);
  assert.equal(row(run({...p,asOf:745},{mode:'confirmed'}),10).censored,1);
});

test('limit was available before the wick and only a closed lower shadow is classified', () => {
  const r=run({trades:[buy(),sell()]}); const e=r.events[0];
  assert.equal(e.id,'P:60'); assert.equal(e.priorClose,100); assert.equal(e.limitPrice,95);
  assert.equal(e.entryPrice,90); assert.equal(e.status,'RECOVERED'); assert.equal(e.recoveryMinutes,80/60);
  assert.equal(e.exitTx,'out-160'); assert.equal(e.firstObservedExitExactOnTape,true); near(e.exitNetUSD,10*94/90);
  assert.equal(run({asOf:119,trades:[buy()]}).events.length,0);
  assert.equal(run({candles:[flat(0),{...wick,c:85}]}).events.length,0);
  assert.equal(run({candles:[flat(0),{...wick,l:96}]}).events.length,0);
});

test('a wick low or a mark crossing alone cannot manufacture a paid fill', () => {
  const r=run({candles:[flat(0),wick,flat(120,100)],trades:[sell(87,89)]});
  assert.equal(r.events[0].status,'UNWITNESSED'); assert.equal(r.events[0].entryTx,null);
  assert.equal(r.events[0].entryReason,'NO_BUY_PRINT');
  assert.equal(r.events[0].proxy.entryAssumption,'HYPOTHETICAL_AT_LIMIT');
  assert.equal(r.events[0].proxy.firstCloseAt,180); assert.equal(r.summary.witnessedEntries,0);
  assert.equal(row(r,60).rate,null);
});

test('one signed buy must individually meet limit and size after adverse execution', () => {
  const r=first({trades:[buy(70,94,2),buy(71,94,5),buy(72,94.9,500),{...buy(73,85),tx:''},buy(120,90)]},
    {slippageBps:100});
  assert.equal(r.status,'UNWITNESSED');assert.equal(r.entryReason,'INSUFFICIENT_BUY_SIZE');
  assert.equal(r.observations.buyPrints,3);assert.equal(r.observations.atLimit,2);
  assert.equal(first({trades:[buy(72,96)]}).entryReason,'NO_BUY_AT_LIMIT');
});

test('ticket includes buy cost, each fee and adverse price are applied exactly once per leg', () => {
  const options={feeBps:100,slippageBps:100,entryNetworkFeeUSD:0.1,exitNetworkFeeUSD:0.2};
  const q=(10-0.1)/(90*1.01*1.01);
  const price=(10+0.2)/(q*0.99*0.99);
  const e=first({trades:[buy(),sell(300,price*0.999),sell(301,price)]},options);
  near(e.entryPrice,90.9); near(e.quantity,q); near(e.breakEvenPrice,price);
  assert.equal(e.recoveredAt,301); near(e.exitNetUSD,10);
  const buyOnly=first({trades:[buy()]},{networkFeeUSD:0.1,exitNetworkFeeUSD:0});
  near(buyOnly.breakEvenPrice,10/(9.9/90));
});

test('later signed sell witness must cover the entire base quantity', () => {
  const e=first({trades:[buy(80,90,200),sell(79,120),sell(80,120),sell(81,120,500,'in-80'),
    sell(82,120,100),buy(83,120),sell(84,120,200)]},{ticketUSD:100});
  assert.equal(e.recoveredAt,84);assert.equal(e.observations.sellPrintsAtSize,1);
  assert.equal(e.exitTx,'out-84');
});

test('same-second ambiguity is resolved conservatively and independent of incoming order', () => {
  const trades=[buy(80,90,500,'better'),buy(80,93,500,'worse'),sell(83,97,400,'high'),sell(83,94,400,'low')];
  const a=first({trades});const b=first({trades:[...trades].reverse()});
  assert.deepEqual(a,b);assert.equal(a.entryTx,'worse');assert.equal(a.exitTx,'low');
  assert.equal(first({trades:[...trades, trades[0], trades[3]]}).exitTx,'low');
});

test('complete mature failures remain in their horizon denominator', () => {
  const r=run({trades:[buy(),sell(80+11*60,91)]});
  assert.equal(row(r,10).mature,1); assert.equal(row(r,10).unrecovered,1); assert.equal(row(r,10).rate,0);
  assert.equal(row(r,30).rate,1);assert.equal(row(r,60).rate,1);
  assert.equal(first({trades:[buy(),sell(190,88)]}).status,'UNRECOVERED');
});

test('observed successes on partial tapes are reported but excluded from complete-case rates', () => {
  const r=run({trades:[buy(),sell(160)],tradeCoverage:[]});
  assert.equal(r.events[0].status,'RECOVERED');assert.equal(r.events[0].firstObservedExitExactOnTape,false);
  assert.equal(row(r,60).observedRecoveries,1);assert.equal(row(r,60).mature,0);assert.equal(row(r,60).rate,null);
  assert.equal(row(r,60).dataGaps,1);
});

test('right censoring, missing tape and absence of an observed entry are distinct', () => {
  const recent=run({trades:[buy()],asOf:500});const missing=run({trades:[buy()],tradeCoverage:[{start:0,end:180},{start:181,end:5000}]});
  const unknown=run({trades:[],tradeCoverage:[]});
  assert.equal(recent.events[0].status,'CENSORED');assert.equal(missing.events[0].status,'DATA_GAP');
  assert.equal(unknown.events[0].status,'UNWITNESSED');assert.equal(unknown.events[0].completeEntryTape,false);
  const combined=summarizeEvents([...recent.events,...missing.events,...unknown.events]);
  assert.equal(combined.wickCount,3);assert.equal(combined.witnessedEntries,2);assert.equal(combined.unwitnessed,1);
  assert.equal(combined.rates[2].censored,1);assert.equal(combined.rates[2].dataGaps,1);
});

test('the horizon includes its exact second; coverage and asOf are exclusive endpoints', () => {
  const trades=[buy(),sell(680)];
  const r=run({trades,asOf:681,coverageEnd:681},{horizonMinutes:10});
  assert.equal(r.events[0].recoveredAt,680);assert.equal(row(r,10).rate,1);
  assert.equal(first({trades,asOf:680},{horizonMinutes:10}).status,'CENSORED');
  assert.equal(first({trades:[buy()],asOf:681,coverageEnd:680},{horizonMinutes:10}).status,'DATA_GAP');
});

test('same candle high/close, zero-volume closes and future observations cannot trigger mark or sale', () => {
  const c=[flat(0),wick,flat(120,110,0),flat(180,88),flat(240,100)];
  const e=first({candles:c,trades:[buy(80,90)],asOf:290});
  assert.equal(e.proxy.firstCloseAt,null);assert.equal(e.proxy.observedBars,2);
  const e2=first({candles:c,trades:[buy(80,90)],asOf:300});
  assert.equal(e2.proxy.firstCloseAt,300);assert.equal(e2.status,'CENSORED');
  assert.equal(e2.recoveredAt,null);
});

test('missing bars and conflicting duplicate references do not create a wick entry', () => {
  assert.equal(run({candles:[flat(0),{...wick,t:120}]}).events.length,0);
  const conflict=run({candles:[flat(0),flat(0,101),wick]});
  assert.equal(conflict.events.length,0);assert.equal(conflict.dataQuality.conflictedCandles,1);
  assert.equal(run({candles:[flat(0),flat(0),wick]}).events.length,1);
  const r=run({candles:[flat(0),wick,flat(180,90)],asOf:5000,trades:[buy()]});
  assert.equal(r.events[0].proxy.maturity,'DATA_GAP');
});

test('adjacent complete tape intervals merge and malformed records fail closed', () => {
  const r=run({trades:[null,buy(80,-5),buy(),sell()],tradeCoverage:[null,{start:0,end:100},{start:100,end:5000}]});
  assert.deepEqual(r.dataQuality.tradeCoverage,[{start:0,end:5000}]);assert.equal(row(r,60).rate,1);
  assert.equal(analyzePool().events.length,0);
  for (const options of [{feeBps:-1},{slippageBps:10000},{ticketUSD:0},{entryNetworkFeeUSD:10},{horizonMinutes:0}]) {
    assert.throws(()=>run({},options),RangeError);
  }
});
