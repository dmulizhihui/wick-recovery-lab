import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { compileCapture } from '../scripts/compile-evidence.mjs';

const id='1'.repeat(44), buy='2'.repeat(85), sell='3'.repeat(86);
function capture(change={}) {
  const p={id,symbol:'SOL',name:'SOL/USDC',dex:'meteora',benchmarkCoinId:'solana',
    source:{trades:'https://api.geckoterminal.com/api/v2/demo?key=must-not-publish'},
    candles:[[0,100,100,100,100,20],[60,100,101,90,100,50],[180,100,101,100,100.2,20]],
    trades:[{t:130,side:'buy',price:100,baseAmount:10,quoteAmount:1000,signature:buy},
      {t:131,side:'sell',price:100.2,baseAmount:10,quoteAmount:1002,signature:sell}],
    benchmark:[[100,99],[139,200]],coverage:{startRequested:0,endExclusive:6000,fullyObservedFrom:0,
      fullyObservedUntilExclusive:6000,swapRowsReturned:2,tradeEndpointSaturated:false,swapExcluded:{}}};
  return {schemaVersion:1,asOf:6000,unit:'USDC',network:'solana',pools:[{...p,...change}]};
}

test('compiler publishes 18 separate cost/depth/ticket scenarios and two explicit methods', () => {
  const {index,documents}=compileCapture(capture());
  assert.equal(index.pools[0].file,'SOL.json'); assert.equal(index.defaultMode,'confirmed');
  assert.equal(Object.keys(documents.SOL.scenarios).length,18);
  const baseline=documents.SOL.scenarios['10|5|standard'];
  assert.equal(baseline.summary.witnessedEntries,0);
  assert.equal(baseline.confirmed.summary.witnessedEntries,1);
  assert.equal(baseline.confirmed.summary.rates[2].rate,1);
  assert.equal(documents.SOL.scenarios['10|5|stress'].confirmed.summary.rates[2].rate,0);
});

test('derived event evidence is a backward-looking market comparison and a size-checked relative trace', () => {
  const {documents}=compileCapture(capture());
  const e=documents.SOL.scenarios['10|5|standard'].confirmed.events[0];
  assert.equal(e.basisAt,100); assert.equal(e.basisAgeSeconds,30); assert.equal(e.basisBps,101.01);
  assert.equal(e.receipts.entry,'https://solscan.io/tx/'+buy);
  assert.equal(e.receipts.exit,'https://solscan.io/tx/'+sell);
  assert.ok(e.trace.some(([x,y])=>Math.abs(x-1/60)<0.00005 && y>0));
  assert.ok(e.proxyTrace.some(([x])=>x>1)); assert.ok(!documents.SOL.source.trades.includes('must-not-publish'));
  const stale=compileCapture(capture({benchmark:[[131,20]]})).documents.SOL.scenarios['10|5|standard'].confirmed.events[0];
  assert.equal(stale.basisAt,null); assert.equal(stale.basisBps,null);
});

test('uncertified trade coverage never promotes elapsed losses to mature failures', () => {
  const {documents}=compileCapture(capture({coverage:{fullyObservedFrom:0,fullyObservedUntilExclusive:6000,
    swapExcluded:{anomalous:1}},trades:[{t:130,side:'buy',price:100,baseAmount:1,quoteAmount:100,signature:buy}]}));
  const e=documents.SOL.scenarios['10|5|standard'].confirmed;
  assert.equal(e.summary.rates[2].rate,null); assert.equal(e.summary.rates[2].dataGaps,1);
  assert.equal(e.summary.rates[2].unrecovered,0); assert.equal(e.events[0].status,'DATA_GAP');
  assert.throws(()=>compileCapture(capture({symbol:'../example'})),/Invalid/);
});

test('published assets have reconciled denominators, verified links and no serialized source tapes', async () => {
  const dir=new URL('../web/data/',import.meta.url);
  const load=async f=>JSON.parse(await readFile(new URL(f,dir),'utf8'));
  const index=await load('index.json');
  assert.equal(index.pools.length,new Set(index.pools.map(p=>p.symbol)).size);
  assert.match(index.inputSHA256,/^[a-f0-9]{64}$/);
  let recovered=0,mature=0,posted=0;
  for (const item of index.pools) {
    const doc=await load(item.file);
    assert.equal(doc.asOf,index.asOf); assert.equal(doc.symbol,item.symbol);
    for(const key of ['candles','trades','benchmark','provenance']) assert.equal(doc[key],undefined);
    for(const d of Object.values(doc.scenarios)) for(const scenario of [d,d.confirmed]) {
      const s=scenario.summary;
      assert.equal(s.witnessedEntries+s.unwitnessed,s.wickCount);
      assert.ok(scenario.events.length<=index.maxPublishedEventsPerMode);
      for(const r of s.rates) {
        assert.equal(r.recovered+r.unrecovered,r.mature);
        assert.equal(r.mature+r.censored+r.dataGaps,s.witnessedEntries);
        assert.equal(r.rate,r.mature?r.recovered/r.mature:null);
      }
      for(const e of scenario.events) {
        if(e.entryAt!==null) assert.match(e.receipts.entry,/^https:\/\/solscan\.io\/tx\/[1-9A-HJ-NP-Za-km-z]+$/);
        if(e.recoveredAt!==null) {
          assert.ok(e.recoveredAt>e.entryAt);
          assert.match(e.receipts.exit,/^https:\/\/solscan\.io\/tx\//);
          assert.ok(e.exitNetUSD>=scenario.settings.ticketUSD*(1-1e-12));
        }
        for(const series of [e.trace,e.proxyTrace]) {
          assert.ok(series.length<=13);
          assert.ok(series.every(([x,y])=>Number.isFinite(x)&&x>0&&x<=60&&Number.isFinite(y)));
        }
      }
    }
    const def=doc.scenarios[index.defaultScenario];
    recovered+=def.confirmed.summary.rates[2].recovered;
    mature+=def.confirmed.summary.rates[2].mature; posted+=def.summary.witnessedEntries;
  }
  if(index.inputSHA256==='3b8e78c8359ba5199ea2f5ce0046ad1533d4d24c25722e5867bc49b738c586cc') {
    assert.deepEqual([recovered,mature,posted],[1,3,0]);
    const sol=await load('SOL.json');
    assert.equal(sol.scenarios['10|5|standard'].confirmed.events[0].recoveredAt,1796915748);
    assert.equal(sol.scenarios['10|5|stress'].confirmed.summary.rates[2].rate,0);
  }
});
