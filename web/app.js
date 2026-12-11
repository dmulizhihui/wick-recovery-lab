const el = id => document.getElementById(id);
const controls = ['pool','ticket','depth','cost','mode'];
const names = {RECOVERED:'Recovered', UNRECOVERED:'Unrecovered', UNWITNESSED:'No buy witness', CENSORED:'Window cut short', DATA_GAP:'Coverage gap'};
const costTexts = {
  reference:'Observed swap prices. No extra fees, slippage or network cost.',
  standard:'Each side adds 0.05% adverse slippage and 0.0003 USDC in network costs. Additional fee: 0%.',
  stress:'Each side adds 0.15% slippage, 0.05% additional fee and 0.005 USDC in network costs.'
};
const state = {catalog:null, cache:new Map(), pool:null, view:null, event:null, page:0, token:0};
const pageSize = 8;
const num = n => typeof n === 'number' && Number.isFinite(n);
const amount = n => num(n) ? n.toLocaleString('en-US',{maximumSignificantDigits:6}) : '—';
const sign = n => num(n) ? (n>0?'+':'') + n.toFixed(1) + ' bp' : '—';
const utc = t => num(t) ? new Date(t*1000).toISOString().slice(5,16).replace('T',' ') : '—';
const stamp = t => num(t) ? new Date(t*1000).toISOString().replace('T',' ').slice(0,16)+' UTC' : '—';
const elapsed = value => { if (!num(value)) return '—'; const secs=Math.round(value*60); return secs<60 ? secs+'s' : Math.floor(secs/60)+'m '+String(secs%60).padStart(2,'0')+'s'; };
const info = message => {el('notice').textContent=message;el('notice').hidden=!message;};
const node = (tag, text, cls) => {const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
function badge(status){return node('span', names[status]||'No event', 'pill '+(status==='RECOVERED'?'good':status==='UNRECOVERED'?'down':'neutral'));}
function median(values){if(!values.length)return null; const a=values.slice().sort((x,y)=>x-y);const i=Math.floor(a.length/2);return a.length%2?a[i]:(a[i-1]+a[i])/2;}
async function json(url){const response=await fetch(url);if(!response.ok)throw new Error('Data file returned '+response.status);return response.json();}
function validHash(v){return typeof v==='string'&&/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(v);}
function linkFor(label,signature){if(!validHash(signature))return null;const a=node('a',label+' ↗');a.href='https://solscan.io/tx/'+signature;a.target='_blank';a.rel='noopener noreferrer';return a;}
function svgEl(tag,attrs,content){const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));if(content!==undefined)n.textContent=content;return n;}
function draw(event){
 const target=el('plot'); target.replaceChildren();
 const points=(event?.trace||[]).filter(p=>p.length>=2&&num(p[0])&&num(p[1])&&p[0]>=0);
 if(!points.length){target.append(node('div',!event?'No wicks met this depth in the selected pool.':event.entryAt?'No size-qualified sell print was observed for this event.':'The candle touched the level. There is no size-qualified buy witness for this execution rule.','empty')); return;}
 const width=660,height=154,m={l:48,r:13,t:12,b:22},innerWidth=width-m.l-m.r,innerHeight=height-m.t-m.b;
 const values=points.map(p=>p[1]); const lo=Math.min(0,...values),hi=Math.max(0,...values);const pad=Math.max(.018,(hi-lo)*.15);
 const bottom=lo-pad,top=hi+pad, timeMax=Math.max(60,...points.map(p=>p[0]));
 const x=v=>m.l+v/timeMax*innerWidth,y=v=>m.t+(top-v)/(top-bottom)*innerHeight;
 const svg=svgEl('svg',{role:'img','aria-label':'Observed after-cost sell returns in percent versus minutes since the buy witness',viewBox:'0 0 '+width+' '+height,preserveAspectRatio:'none'});
 svg.append(svgEl('title',{},'After-cost exit observations in '+state.pool.name));
 for(const level of [lo<-.00001?lo:null,0,hi>.00001?hi:null].filter(num)){
   const yy=y(level); svg.append(svgEl('line',{x1:m.l,x2:width-m.r,y1:yy,y2:yy,stroke:level===0?'#e4bd80':'#426254','stroke-dasharray':level===0?'6 4':'2 5'}));svg.append(svgEl('text',{x:m.l-7,y:yy+3,'text-anchor':'end',fill:'#b5c9b6','font-size':10},level.toFixed(2)));
 }
 for(const t of [0,15,30,45,60]){svg.append(svgEl('line',{x1:x(t),x2:x(t),y1:m.t,y2:height-m.b,stroke:'#355248','stroke-dasharray':'2 7'}));svg.append(svgEl('text',{x:x(t),y:height-4,'text-anchor':t===60?'end':'middle',fill:'#c0cdbc','font-size':10},t+'m'));}
 for(const [t,v] of points){const circle=svgEl('circle',{cx:x(t),cy:y(v),r:3.5,fill:v>=0?'#d2ee88':'#a3c5ac',stroke:'#173a2c','stroke-width':.8});circle.append(svgEl('title',{},elapsed(t)+' · '+v.toFixed(3)+'%'));svg.append(circle);}
 target.append(svg);
}
function displayEvent(e){
 state.event=e;const tick=el('ticket').value,mode=el('mode').value;const title=e?state.pool.name+' · '+utc(e.t):'After-cost exit path';
 el('chart-title').textContent=title;el('event-time').textContent=e?utc(e.t)+' UTC':'No selected event';
 const b=badge(e?.status);b.id='detail-status';el('detail-status').replaceWith(b);
 const dl=el('evidence');dl.replaceChildren();
 const add=(k,v)=>{let line=node('div');line.append(node('dt',k),node('dd',v));dl.append(line);};
 if(e){add('Mode',mode==='confirmed'?'Post-wick buy':'Posted limit');add('Entry price',amount(e.entryPrice));add('Break-even sell price',amount(e.breakEvenPrice));add('Time to recovery',elapsed(e.recoveryMinutes));if(num(e.bestObservedNetUSD))add('Best witnessed net proceeds',amount(e.bestObservedNetUSD)+' USDC');add('CoinGecko basis',sign(e.basisBps));if(num(e.basisAt))add('Benchmark timestamp',utc(e.basisAt)+' UTC');}
 const receipts=el('receipts');receipts.replaceChildren();if(e){const links=[linkFor('Buy print',e.entryTx),linkFor('Sell print',e.exitTx)].filter(Boolean);receipts.append(...links);}
 el('chart-caption').textContent=e&&e.entryAt?'Ticket '+tick+' USDC · sampled sell prints up to 60 minutes · zero is full after-cost recovery.':'A candle-only estimate is excluded from the recovery rate.';
 draw(e);for(const tr of el('rows').children)tr.classList.toggle('selected',tr.dataset.event===String(e?.id));
}
function getFiltered(){return (state.view?.events||[]).filter(e=>el('outcome').value==='all'||e.status===el('outcome').value).slice().sort((a,b)=>b.t-a.t);}
function table(){
 const rows=el('rows');rows.replaceChildren();const all=getFiltered();
 state.page=Math.max(0,Math.min(state.page,Math.max(0,Math.ceil(all.length/pageSize)-1)));
 const start=state.page*pageSize;const list=all.slice(start,start+pageSize);
 for(const e of list){
   const tr=node('tr');tr.dataset.event=e.id;const first=node('td');const button=node('button',utc(e.t));button.type='button';button.setAttribute('aria-label','Inspect '+utc(e.t)+' UTC, '+names[e.status]);first.append(button);
   const result=node('td');result.append(badge(e.status));tr.append(first,node('td',num(e.dipBps)?(e.dipBps/100).toFixed(2)+'%':'—'),result,node('td',elapsed(e.recoveryMinutes)),node('td',sign(e.basisBps)));tr.addEventListener('click',()=>displayEvent(e));tr.classList.toggle('selected',state.event?.id===e.id);rows.append(tr);
 }
 if(!list.length){const cell=node('td','No events match this selection.');cell.colSpan=5;const tr=node('tr');tr.append(cell);rows.append(tr);}
 el('count').textContent=all.length?String(start+1)+'–'+(start+list.length)+' of '+all.length+' events':'0 events';
 el('prev').disabled=start===0;el('next').disabled=start+list.length>=all.length;
}
function writeSelection(){const q=new URLSearchParams();for(const id of controls)q.set(id,el(id).value);history.replaceState(null,'','?'+q+location.hash);}
function render(){
 const s=state.pool.scenarios[[el('ticket').value,el('depth').value,el('cost').value].join('|')];const view=el('mode').value==='confirmed'?s?.confirmed:s;
 if(!view)throw new Error('Scenario is unavailable in this snapshot.');
 state.view=view;state.page=0;el('outcome').value='all';info('');
 el('cost-description').textContent=costTexts[el('cost').value]+' '+(el('mode').value==='confirmed'?'Post-wick buy: first eligible buy print within 15 minutes after the wick closes.':'Posted limit: requires a buy witness at or below the adjusted limit in the wick minute.');
 el('wick-label').textContent=el('mode').value==='confirmed'?'Qualifying wicks':'Limit touches';el('wick-hint').textContent=el('mode').value==='confirmed'?'Retrospective lower wicks':'Wicks touching a pre-set limit';el('witness-hint').textContent=el('mode').value==='confirmed'?'At size, within 15 min of close':'At size and inside the limit';el('k-wicks').textContent=view.summary.wickCount;el('k-entries').textContent=view.summary.witnessedEntries;
 const rate=view.summary.rates.find(r=>r.minutes===60);
 el('k-rate').textContent=num(rate?.rate)?Math.round(rate.rate*100)+'%':'—';
 el('k-denominator').textContent=rate?.mature?rate.recovered+' / '+rate.mature+' fully observed entries':'No fully observed entries';
 el('k-median').textContent=elapsed(median(view.events.map(e=>e.recoveryMinutes).filter(num)));
 const events=getFiltered();const selected=events.find(e=>e.entryAt&&e.trace?.length)||events.find(e=>e.entryAt)||events[0]||null;
 if(selected)state.page=Math.floor(events.findIndex(e=>e.id===selected.id)/pageSize);
 table();displayEvent(selected);writeSelection();
}
async function loadPool(){
 const id=el('pool').value;const descriptor=state.catalog.pools.find(p=>p.symbol===id);const token=++state.token;
 try{
   if(!state.cache.has(id))state.cache.set(id,json('./data/'+encodeURIComponent(descriptor.file)).catch(err=>{state.cache.delete(id);throw err;}));
   const value=await state.cache.get(id);if(token!==state.token)return;
   state.pool=value;render();
 }catch(err){if(token===state.token){info('Unable to load verified evidence. Use Reload to retry. '+err.message);}}
}
async function init(){
 const query=new URLSearchParams(location.search);state.catalog=await json('./data/index.json');
 const p=el('pool');for(const pool of state.catalog.pools)p.append(new Option(pool.name+' · '+pool.dex,pool.symbol));p.value=state.catalog.pools.some(o=>o.symbol==='SOL')?'SOL':state.catalog.pools[0].symbol;
 for(const id of controls){const v=query.get(id);if(v&&[...el(id).options].some(o=>o.value===v))el(id).value=v;}
 el('snapshot-date').textContent=stamp(state.catalog.asOf);el('snapshot-note').textContent=state.catalog.pools.length+' Solana pools · UTC';
 for(const id of controls){el(id).addEventListener('change',()=>{if(id==='pool')loadPool();else if(state.pool)render();});}
 el('outcome').addEventListener('change',()=>{state.page=0;table();displayEvent(getFiltered()[0]||null);});
 el('prev').addEventListener('click',()=>{state.page--;table();});el('next').addEventListener('click',()=>{state.page++;table();});
 await loadPool();
}
init().catch(err=>info('Unable to load the data index. '+err.message));
