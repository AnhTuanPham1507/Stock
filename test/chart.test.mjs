import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const code=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
function functionCode(name){
  const start=code.search(new RegExp(`^(?:async )?function ${name}\\(`,'m'));
  assert.notEqual(start,-1,`Missing ${name}`);
  const end=code.indexOf('\n}',start);
  // Multiline functions in this dashboard close their outer scope at column zero.
  return code.slice(start,end+2);
}
function context(names,initial=''){
  const ctx=vm.createContext({console,Date,Map,Set,Math,Number});
  vm.runInContext(initial+'\n'+names.map(functionCode).join('\n'),ctx);
  return ctx;
}
function bars(n,sign=1){return Array.from({length:n},(_,i)=>({time:1800000000+i*60,open:100+i*sign,high:102+i*sign,low:99+i*sign,close:101+i*sign,volume:100}));}

test('Wilder ADX warms up for 2p-1 bars and reaches 100 on an uninterrupted trend',()=>{
  const ctx=context(['swiftADXCalculate']);
  for(const sign of [1,-1]){
    const values=ctx.swiftADXCalculate(bars(60,sign));
    assert.equal(values[26].adx,null);
    assert.equal(values[27].adx,100);
    assert.equal(values.at(-1).adx,100);
    assert.ok(sign>0?values.at(-1).plus>values.at(-1).minus:values.at(-1).minus>values.at(-1).plus);
  }
});
test('flat and insufficient candles do not produce NaN ADX',()=>{
  const ctx=context(['swiftADXCalculate']);
  assert.equal(ctx.swiftADXCalculate(bars(5)).every(r=>r.adx===null),true);
  const flat=bars(40).map(b=>({...b,open:100,high:100,low:100,close:100}));
  assert.equal(ctx.swiftADXCalculate(flat).at(-1).adx,0);
});
test('automatic DI crosses require ADX >=18 and exclude the forming candle',()=>{
  const ctx=context(['swiftUpdateAutoDICrosses'],'let swiftAutoDICrosses=[];');
  const input=[{plus:10,minus:20,adx:30},{plus:20,minus:10,adx:17},{plus:10,minus:20,adx:18},{plus:20,minus:10,adx:50}];
  ctx.swiftUpdateAutoDICrosses(bars(4),input);
  assert.equal(vm.runInContext('swiftAutoDICrosses.length',ctx),1);
  assert.equal(vm.runInContext('swiftAutoDICrosses[0].index',ctx),2);
  assert.equal(vm.runInContext('swiftAutoDICrosses[0].bullish',ctx),false);
});
test('candle scanner recognizes engulfing and rejects malformed OHLC',()=>{
  const ctx=context(['osCandlePatterns']);
  const rows=[{open:101,close:100,high:101.2,low:99.8},{open:99.9,close:101.2,high:101.4,low:99.7}];
  assert.ok(ctx.osCandlePatterns(rows,1).some(p=>p.name==='Bullish Engulfing'&&p.bias===1));
  assert.equal(ctx.osCandlePatterns([{open:102,close:100,high:101,low:99}],0).length,0);
});
test('Flow Force weights premium by absolute delta and resets rolling windows between sessions',()=>{
  const ctx=context(['buildFlowForceRows'],`let tvTimeframe=1,flowForceLen=2;let tvBars=[{time:60},{time:120},{time:180},{time:18060}];let flowForceLedger=new Map([[60,{bull:500,bear:0,live:500}],[120,{bull:0,bear:100,estimated:100}],[18060,{bull:0,bear:200,live:200}]]);`);
  const rows=ctx.buildFlowForceRows();
  assert.equal(rows.get(60).score,100);
  assert.ok(Math.abs(rows.get(120).score-66.6666666667)<1e-6);
  assert.equal(rows.get(180).score,-100);
  assert.equal(rows.get(18060).wBull,0);
  assert.equal(rows.get(18060).score,-100);
});
test('Flow Force does not invent delta or classify unclear trades',()=>{
  const ctx=context(['flowForceRecord'],`const CHART_WINDOW_MODE=false;let flowForceLedger=new Map(),flowForceVersion=0;function tapeTsMs(v){return Number(v);}function scheduleFlowForceRefresh(){}function scheduleFlowForcePersist(){}`);
  ctx.flowForceRecord(1800000000000,200000,undefined,'BULLISH');
  ctx.flowForceRecord(1800000000000,200000,.5,'UNCLEAR');
  assert.equal(vm.runInContext('flowForceLedger.size',ctx),0);
  ctx.flowForceRecord(1800000000000,200000,-.5,'BULLISH','live');
  assert.equal(vm.runInContext('[...flowForceLedger.values()][0].bull',ctx),100000);
  assert.equal(vm.runInContext('[...flowForceLedger.values()][0].live',ctx),100000);
});
test('candle lookup never bridges a session gap for a flow print',()=>{
  const ctx=context(['tapeTsMs','resolveFlowCandleEntry'],'let tvTimeframe=1,tvBars=[];');
  const start=1800000000,input=[{time:start},{time:start+60},{time:start+3000}];
  assert.equal(ctx.resolveFlowCandleEntry((start+30)*1000,input)?.bar.time,start);
  assert.equal(ctx.resolveFlowCandleEntry((start+1000)*1000,input),null);
});
test('SSE trade integration records each unique valid print once in the candle contract totals and the bull/bear ribbon',()=>{
  const ctx=context(['handleMassiveTrade'],`
    let chain=[{details:{strike_price:562,contract_type:'call'},greeks:{delta:.5}}];
    let seenOptionTradeKeys=new Set(),seenOptionTradeQueue=[],tapePrints=[],tapeGroupedDirty=false,lastOptionTradeTs=0,massiveTradeCount=0;
    const TAPE_RAW_MAX=20000;let captures=[],forces=[];
    function flowForceRecord(...args){forces.push(args);}
    let hedges=[];function osHedgeRecord(p){hedges.push(p);}
    function parseOCC(){return {expiration:'2026-10-28',strike:562,type:'call'};}
    function getSelectedExpiry(){return '2026-10-28';}
    function normalizeOptionWsTs(t){return t;}
    function classifyOrderPressure(sym,type,price,ts,conditions){return conditions.includes(201)?{skip:true}:{direction:'BULLISH',execution:'ASK BUY'};}
    function recordCandleContracts(...args){captures.push(args);}
    function tradeAttachedQuote(){return null;}
    function scheduleTapePersist(){}function scheduleChartFlowArchive(){}function addPressurePrint(){}function scheduleTapeRender(){}
  `);
  const trade={sym:'O:SPY261028C00562000',p:2.05,s:1200,q:1,t:1800000000000,c:[]};
  ctx.handleMassiveTrade(trade);ctx.handleMassiveTrade(trade);
  ctx.handleMassiveTrade({...trade,q:2,c:[201]});
  assert.equal(vm.runInContext('captures.length',ctx),1);
  assert.equal(vm.runInContext('captures[0][1]',ctx),'call');
  assert.equal(vm.runInContext('captures[0][2]',ctx),1200);
  assert.equal(vm.runInContext('captures[0][3]',ctx),246000);
  assert.equal(vm.runInContext('forces.length',ctx),1,'one weighted force per unique valid print');
  assert.equal(vm.runInContext('forces[0][1]',ctx),246000);
  assert.equal(vm.runInContext('forces[0][2]',ctx),.5);
  assert.equal(vm.runInContext('hedges.length',ctx),2,'dealer hedge sees each unique WS print once');
});

test('dealer hedge converts classified WS prints into share equivalents and skips the rest',()=>{
  const ctx=context(['osHedgeShares'],'');
  assert.equal(ctx.osHedgeShares({source:'ws',execution:'ASK BUY',side:'call',delta:.5,size:10}),500);
  assert.equal(ctx.osHedgeShares({source:'ws',execution:'BID SELL',side:'put',delta:-.4,size:5}),200);
  assert.equal(ctx.osHedgeShares({source:'ws',execution:'ASK BUY',side:'put',delta:-.4,size:5}),-200);
  assert.equal(ctx.osHedgeShares({source:'ws',execution:'UNCLEAR',side:'call',delta:.5,size:10}),null);
  assert.equal(ctx.osHedgeShares({source:'rest-estimated',execution:'ASK BUY',side:'call',delta:.5,size:10}),null);
  assert.equal(ctx.osHedgeShares({source:'ws',execution:'ASK BUY',side:'call',delta:-.5,size:10}),null);
});
test('a standalone chart changes timeframe locally and rejects unsupported intervals',()=>{
  const ctx=context(['setChartTimeframe'],`
    const CHART_WINDOW_MODE=true,window={opener:null},document={querySelectorAll(){return [];}};
    let tvTimeframe=1,tvLoadedTf=1,loads=0,commands=0;
    function loadTradingChart(){loads++;}function sendChartWindowCommand(){commands++;}
  `);
  ctx.setChartTimeframe(5);
  assert.equal(vm.runInContext('tvTimeframe',ctx),5);
  assert.equal(vm.runInContext('loads',ctx),1);
  assert.equal(vm.runInContext('commands',ctx),0);
  ctx.setChartTimeframe(999);
  assert.equal(vm.runInContext('tvTimeframe',ctx),5);
});
test('the browser keeps a Stocks price when the option chain is unavailable',async()=>{
  const ctx=context(['fetchAll'],`
    const API_KEY='server-managed',MASSIVE_KEY='server-managed',DEMO_MODE=false,SIM_MODE=false,SYMBOL='SPY';
    let chainRequestId=0,chain=[],spyPrevClose=null,seenPrice=null,renderCount=0,lastStatus='';
    const nodes=new Map();
    const document={getElementById(id){if(!nodes.has(id))nodes.set(id,{style:{},textContent:''});return nodes.get(id);}};
    function getSelectedExpiry(){return '2030-01-04';}function updateExpiryNote(){}
    function setStatus(message){lastStatus=message;}function diffAndAccumulate(){throw Error('Must not accumulate an empty chain');}
    function applySpyPrice(price){seenPrice=price;}function renderAll(){renderCount++;}function showErr(message){throw Error(message);}
  `);
  ctx.URLSearchParams=URLSearchParams;
  ctx.fetch=async()=>({ok:true,json:async()=>({symbol:'SPY',stock:{price:500,previousClose:499,source:'rest'},chain:[],optionsError:{status:403,message:'Not entitled'}})});
  await ctx.fetchAll();
  assert.equal(vm.runInContext('seenPrice',ctx),500);
  assert.equal(vm.runInContext('document.getElementById("mode-badge").textContent',ctx),'STOCKS ONLY');
  assert.match(vm.runInContext('document.getElementById("plan-box").textContent',ctx),/SPY candles/);
  assert.equal(vm.runInContext('renderCount',ctx),1);
});
test('the complete chart markup and CSP action allowlist ship together',()=>{
  for(const id of ['tv-main-chart','tv-volume-chart','swift-adx-canvas','swift-adx-resizer','swift-adx-bottom-resizer','tv-flow-storage-status','tv-sd-summary','tv-bfly-summary'])assert.ok(html.includes(`id="${id}"`),id);
  assert.doesNotMatch(html,/(?<!data-)\bon(?:click|change|input|keydown)\s*=/i);
  const allowlist=code.slice(code.indexOf('const UI_ACTIONS='),code.indexOf('function parseUiArgument'));
  const chart=html.slice(html.indexOf('<!-- ══ TRADING CHART TAB'));
  for(const match of chart.matchAll(/data-on\w+="([A-Za-z_$][\w$]*)\(/g))assert.ok(new RegExp(`\\b${match[1]}\\b`).test(allowlist),match[1]);
  assert.match(code,/if\(event\.origin!==location\.origin\)return;/);
  assert.doesNotMatch(code,/postMessage\([^\n]*,"\*"\)/);
});
test('lastStudyPoints matches the final point of the full studyData recompute',()=>{
  const ctx=context(['emaData','bollingerData','studyData','lastStudyPoints']);
  for(const n of [1,5,20,250]){
    const input=bars(n).map((b,i)=>({...b,close:b.close+Math.sin(i)*.7,volume:50+i%13,vwap:i%3?b.close:undefined}));
    const full=ctx.studyData(input),last=ctx.lastStudyPoints(input);
    for(const key of ['vwap','ema7','ema9','ema21','ema200'])assert.deepEqual(last[key],full[key].at(-1),`${key} for ${n} bars`);
    for(const key of ['upper','middle','lower'])assert.deepEqual(last.bb[key],full.bb[key].at(-1),`bb.${key} for ${n} bars`);
  }
});
test('embedded chart coalesces a burst of SPY ticks into one flush',()=>{
  const ctx=context(['tapeTsMs','heikinAshiBar','scheduleTradingChartTickFlush','cancelTradingChartTickFlush','lastStudyPoints','flushTradingChartTicks','updateTradingChartTick'],`
    const CHART_WINDOW_MODE=false,CHART_TICK_FLUSH_MS=80,CHART_TICK_FLUSH_HIDDEN_MS=1000;
    let tvTickDirtyFrom=-1,tvTickFlushTimer=null,tvLastTickPrice=null,tvTimeframe=1,tvChartMode='candles',tvLiveFollow=true;
    let tvBars=[{time:1800000000,open:100,high:100,low:100,close:100,volume:0}],tvDisplayBars=[...tvBars];
    let candleUpdates=[],sdRuns=0,timers=[];
    const tvCandles={update:r=>candleUpdates.push(r)},tvVolume={update(){}},tvStudies={vwap:false,ema7:false,ema9:false,ema21:false,ema200:false,bb:false};
    const document={getElementById:()=>null};
    function setTimeout(fn){timers.push(fn);return timers.length;}
    function clearTimeout(){}
    function tradingChartVisible(){return true;}
    function isChartWindowOpen(){return false;}
    function scheduleFlowCandleLabels(){}
    function refreshSupplyDemandZones(){sdRuns++;}
    function scrollTradingChartToLatest(){}
    function reconcileFinalizedTradingCandles(){}`);
  const t0=1800000000*1000;
  for(let i=0;i<200;i++)ctx.updateTradingChartTick(100+i*.01,t0+i*400); // 80 s of ticks: crosses into a new candle
  assert.equal(vm.runInContext('candleUpdates.length+sdRuns',ctx),0,'nothing heavy runs per tick');
  assert.equal(vm.runInContext('timers.length',ctx),1,'one flush is scheduled for the whole burst');
  vm.runInContext('timers[0]()',ctx);
  assert.equal(vm.runInContext('sdRuns',ctx),1);
  const updates=vm.runInContext('candleUpdates',ctx);
  assert.equal(updates.length,2,'the finished candle and the new one are each drawn once');
  assert.equal(updates[0].close,vm.runInContext('tvBars[0].close',ctx));
  assert.equal(updates[1].close,vm.runInContext('tvBars.at(-1).close',ctx));
});
test('popup flow sync sends only changed rows and the popup rebuilds the same state (4d.2)',()=>{
  const ctx=context(['chartFlowOrderSig','candleTotalsSig','flowForceRowSig','diffKeyedRows','rememberChartWindowFlow','chartWindowFlowMessage',
    'candleContractTotalsEntry','applyKeyedDelta','chartFlowOrderEntry','setSyncedChartFlowOrders','receiveCandleContractTotals',
    'flowForceEntry','receiveFlowForce'],`
    const CHART_WINDOW_FULL_RESYNC_MS=60000;
    let chartWindowSent=null,chartWindowFlowOrderMap=new Map(),chartFlowOrders=[],tvCandleContractTotals=new Map(),flowForceLedger=new Map();
    let chartFlowMinPremium=200000,liveWallLevels={callGex:570};
    function normalizeChartFlowOrder(o){return o&&o.prem>0?{chartFlowId:o.chartFlowId,ts:o.ts,prem:o.prem,size:o.size}:null;}
    function popupApply(m){
      if(m.delta)applyKeyedDelta(tvCandleContractTotals,m.candleContractTotals,candleContractTotalsEntry,Number);
      else receiveCandleContractTotals(m.candleContractTotals);
      if(m.delta)applyKeyedDelta(flowForceLedger,m.flowForce,flowForceEntry,Number);
      else receiveFlowForce(m.flowForce);
      setSyncedChartFlowOrders(m.largeOrders,!!m.delta);
    }`);
  const order=(id,ts,prem,liveBid=1)=>({chartFlowId:id,ts,prem,size:10,price:2,printCount:1,orderType:'SWEEP',liveBid,liveAsk:liveBid+.1,capturedAt:Date.now()});
  const totals=(time,prints)=>({time,callContracts:prints,putContracts:1,callPremium:5,putPremium:6,prints});
  const state0={largeOrders:[order('B',2000,300000),order('A',1000,250000)],candleContractTotals:[totals(60,1),totals(120,2)],flowForce:[[60,100,0,100,0],[120,0,50,0,50]]};
  ctx.popupApply(ctx.chartWindowFlowMessage(state0));
  const state1={largeOrders:[order('C',3000,400000),order('A',1000,260000)],candleContractTotals:[totals(60,1),totals(120,3)],flowForce:[[60,100,0,100,0],[180,30,0,30,0]]};
  const delta=ctx.chartWindowFlowMessage(state1);
  assert.equal(delta.delta,true);
  assert.deepEqual([...delta.largeOrders.upserts.map(o=>o.chartFlowId)],['C','A']);
  assert.deepEqual([...delta.largeOrders.removed],['B']);
  assert.deepEqual([...delta.candleContractTotals.upserts.map(r=>r.time)],[120]);
  assert.deepEqual([...delta.flowForce.upserts.map(r=>r[0])],[180]);
  assert.deepEqual([...delta.flowForce.removed],[120]);
  ctx.popupApply(delta);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('chartFlowOrders',ctx))),[{chartFlowId:'C',ts:3000,prem:400000,size:10},{chartFlowId:'A',ts:1000,prem:260000,size:10}]);
  assert.equal(vm.runInContext('tvCandleContractTotals.get(120).prints',ctx),3);
  assert.equal(vm.runInContext('tvCandleContractTotals.size',ctx),2);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('[...flowForceLedger.entries()]',ctx))),
    [[60,{bull:100,bear:0,live:100,estimated:0}],[180,{bull:30,bear:0,live:30,estimated:0}]],'popup ribbon ledger matches the dashboard');
  // A quote-only change (the popup never draws it) must not trigger a resend.
  const state2={...state1,largeOrders:state1.largeOrders.map(o=>({...o,liveBid:9,capturedAt:o.capturedAt+5}))};
  assert.equal(ctx.chartWindowFlowMessage(state2),null);
  // Wall levels still propagate on their own.
  vm.runInContext('liveWallLevels={callGex:571}',ctx);
  assert.equal(ctx.chartWindowFlowMessage(state2).liveWallLevels.callGex,571);
});
test('snapshot prints are skipped while the live stream covers the strike, and old duplicates are dropped',()=>{
  const ctx=context(['tapeTsMs','optionStreamCoversStrike','dropSnapshotDuplicates'],`
    const OPTION_STREAM_STALE_MS=15000;
    let serverEvents={readyState:1},lastOptionTradeTs=Date.now(),wsRangeDollars=10,spyPrice=560;`);
  assert.equal(ctx.optionStreamCoversStrike(565),true);
  assert.equal(ctx.optionStreamCoversStrike(575),false,'outside the streamed range');
  vm.runInContext('lastOptionTradeTs=Date.now()-20000',ctx);
  assert.equal(ctx.optionStreamCoversStrike(565),false,'stream silent: snapshot is the fallback');
  vm.runInContext('lastOptionTradeTs=Date.now();serverEvents.readyState=0',ctx);
  assert.equal(ctx.optionStreamCoversStrike(565),false,'stream reconnecting');
  vm.runInContext('serverEvents.readyState=1;wsRangeDollars=0',ctx);
  assert.equal(ctx.optionStreamCoversStrike(700),true,'range 0 streams every strike');
  const sym='O:SPY261130C00565000',t=1800000000000;
  const kept=ctx.dropSnapshotDuplicates([
    {sym,price:2,size:10,ts:t,source:'ws'},
    {sym,price:2,size:10,ts:t+1500,source:'snapshot'},  // copy of the WS print
    {sym,price:2,size:10,ts:t+60000,source:'snapshot'}, // a later trade only the snapshot saw
    {sym,price:3,size:10,ts:t,source:'snapshot'}]);
  assert.deepEqual([...kept.map(p=>`${p.source}@${p.ts-t}:${p.price}`)],['ws@0:2','snapshot@60000:2','snapshot@0:3']);
});
test('trades are classified against the NBBO the server attached when it is newer than the local quotes',()=>{
  const ctx=context(['tapeTsMs','normalizeOptionWsTs','tradeAttachedQuote','classifyOrderPressure'],`
    const CANCELED_OPTION_CONDITIONS=new Set(),LATE_OPTION_CONDITIONS=new Set(),MULTILEG_OPTION_CONDITIONS=new Set();
    const optionQuoteMap=new Map([['S',[{bid:1.00,ask:1.10,ts:1800000000000}]]]);`);
  const t=1800000000100;
  // Local history still has the old 1.00 x 1.10 quote: a 1.30 print looked like an ASK BUY of a stale book.
  const msg={bp:1.30,ap:1.40,qt:1800000000050};
  const attached=ctx.tradeAttachedQuote(msg,t);
  assert.equal(ctx.classifyOrderPressure('S','call',1.30,t,[],attached).execution,'BID SELL');
  assert.equal(ctx.classifyOrderPressure('S','call',1.30,t,[],null).execution,'ASK BUY');
  assert.equal(ctx.tradeAttachedQuote({bp:1,ap:1.1,qt:t+5},t),null,'a quote after the trade is not the prevailing one');
  assert.equal(ctx.tradeAttachedQuote({},t),null);
});
test('tape redraws wait at least twice as long as the previous redraw took',()=>{
  const ctx=context(['tapeRenderDelay'],'const TAPE_RENDER_MIN_MS=100,TAPE_RENDER_MAX_MS=1000;let tapeRenderCostMs=0;');
  assert.equal(ctx.tapeRenderDelay(),100);
  vm.runInContext('tapeRenderCostMs=130',ctx);assert.equal(ctx.tapeRenderDelay(),260);
  vm.runInContext('tapeRenderCostMs=900',ctx);assert.equal(ctx.tapeRenderDelay(),1000);
  vm.runInContext('tapeRenderCostMs=130',ctx);assert.equal(ctx.tapeRenderDelay(500),500);
});

test('15m ORB uses 09:30-09:45 New York candles and locks only when all 15 minutes are present',()=>{
  const ctx=context(['swiftORBTime','swiftORBLevels','swiftORBCompute'],`let swiftORBCacheKey='',swiftORBCacheValue=null,swiftORBCacheAt=0;const swiftORBClock=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});let tvTimeframe=1;`);
  const open=Date.UTC(2026,10,30,14,30)/1000; // 09:30 EST
  const bars=[{time:open-60,high:999,low:1}]; // 09:29 không được tính
  for(let i=0;i<15;i++)bars.push({time:open+i*60,high:600+i,low:590-i});
  bars.push({time:open+15*60,high:700,low:500}); // 09:45 không được tính
  const orb=ctx.swiftORBLevels(bars);
  assert.equal(orb.high,614);assert.equal(orb.low,576);assert.equal(orb.mid,595);assert.equal(orb.complete,true);
  const partial=ctx.swiftORBLevels([...bars.slice(0,8),bars.at(-1)]);
  assert.equal(partial.complete,false);
});

test('pressure prints drop expired entries from the tail without a full prune on every new print',()=>{
  const ctx=context(['normalizePressureRecord','capPressurePrints','prunePressurePrints','addPressurePrint'],`
    const PRESSURE_KEEP_PREMIUM=50000,PRESSURE_RETENTION_MS=60000,PRESSURE_MEMORY_MAX=20000;let pressurePrints=[],pressurePrintIds=new Set(),pressureChannel=null,prunes=0;
    function tapeTsMs(v){return Number(v);}const fTS=ts=>tapeTsMs(ts);function getSelectedExpiry(){return '2026-11-30';}function isValidExpiry(){return true;}
    function schedulePressurePersist(){}`);
  vm.runInContext('const fullPrune=prunePressurePrints;prunePressurePrints=function(){prunes++;return fullPrune();};',ctx);
  const now=Date.now(),rec=(id,ts)=>({id,ts,expiration:'2026-11-30',side:'call',strike:700,price:1,size:1,prem:100});
  ctx.addPressurePrint(rec('old1',now-90000),{persist:false});
  ctx.addPressurePrint(rec('old2',now-70000),{persist:false});
  ctx.addPressurePrint(rec('fresh',now-1000),{persist:false});
  ctx.addPressurePrint(rec('new',now),{persist:false});
  assert.equal(vm.runInContext('pressurePrints.map(p=>p.id).join()',ctx),'new,fresh');
  assert.equal(vm.runInContext('pressurePrintIds.has("old1")||pressurePrintIds.has("old2")',ctx),false);
  assert.equal(vm.runInContext('prunes',ctx),0,'no full prune per print');
  assert.equal(ctx.addPressurePrint(rec('new',now),{persist:false}),false,'duplicate rejected');
});

test('pressure prints at the memory cap drop the oldest print instead of a full prune',()=>{
  const ctx=context(['normalizePressureRecord','capPressurePrints','prunePressurePrints','addPressurePrint'],`
    const PRESSURE_KEEP_PREMIUM=50000,PRESSURE_RETENTION_MS=3600000,PRESSURE_MEMORY_MAX=3;let pressurePrints=[],pressurePrintIds=new Set(),pressureChannel=null,prunes=0;
    function tapeTsMs(v){return Number(v);}const fTS=ts=>tapeTsMs(ts);function getSelectedExpiry(){return '2026-11-30';}function isValidExpiry(){return true;}
    function schedulePressurePersist(){}`);
  vm.runInContext('const fullPrune=prunePressurePrints;prunePressurePrints=function(){prunes++;return fullPrune();};',ctx);
  const now=Date.now(),rec=(id,ts)=>({id,ts,expiration:'2026-11-30',side:'put',strike:700,price:1,size:1,prem:100});
  for(let i=0;i<6;i++)ctx.addPressurePrint(rec('p'+i,now-60000+i*1000),{persist:false});
  assert.equal(vm.runInContext('pressurePrints.map(p=>p.id).join()',ctx),'p5,p4,p3');
  assert.equal(vm.runInContext('pressurePrintIds.size',ctx),3);
  assert.equal(vm.runInContext('prunes',ctx),0);
});

test('dealer hedge history round-trips through the compact storage format',()=>{
  const ctx=context(['osHedgePack','osHedgeUnpack'],'');
  const map=new Map([['2026-11-30|1000|700',{t:1000,expiry:'2026-11-30',k:700,buy:123.456,sell:0,valid:3,excluded:1}],['2026-11-30|2000|701',{t:2000,expiry:'2026-11-30',k:701,buy:0,sell:50,valid:1,excluded:0}]]);
  ctx.map=map;
  const back=vm.runInContext('osHedgeUnpack(JSON.parse(JSON.stringify(osHedgePack(map))))',ctx);
  assert.equal(back.size,2);
  const a=back.get('2026-11-30|1000|700');
  assert.equal(a.buy,123.5);assert.equal(a.valid,3);assert.equal(a.excluded,1);assert.equal(a.k,700);assert.equal(a.expiry,'2026-11-30');
  assert.equal(vm.runInContext('osHedgeUnpack([1,2]).size',ctx),0,'old v9 array format is ignored');
});

test('grouped tape is rebuilt at most once per TAPE_GROUP_MIN_MS and a skipped rebuild schedules a redraw',()=>{
  const ctx=context(['getGroupedTapeOrders'],`
    const TAPE_GROUP_MIN_MS=250;let tapeGroupedRetryTimer=null,tapeGroupedDirty=true,tapeGroupedCacheAt=0,tapeGroupedCache=[],tapePrints=[1],builds=0,redraws=0,timers=[];
    function reconstructTape(p){builds++;return ['g'+p.length];}
    function setTimeout(fn){timers.push(fn);return timers.length;}
    function scheduleFlowCandleLabels(){redraws++;}function scheduleTapeRender(){}`);
  assert.equal(vm.runInContext('getGroupedTapeOrders()[0]',ctx),'g1');
  vm.runInContext('tapePrints=[1,2];tapeGroupedDirty=true;',ctx);
  assert.equal(vm.runInContext('getGroupedTapeOrders()[0]',ctx),'g1','inside the window the cache is reused');
  vm.runInContext('getGroupedTapeOrders();',ctx);
  assert.equal(vm.runInContext('builds',ctx),1);
  assert.equal(vm.runInContext('timers.length',ctx),1,'one retry scheduled');
  vm.runInContext('timers[0]();tapeGroupedCacheAt=Date.now()-300;',ctx);
  assert.equal(vm.runInContext('redraws',ctx),1);
  assert.equal(vm.runInContext('getGroupedTapeOrders()[0]',ctx),'g2','rebuilt after the window');
  vm.runInContext('tapeGroupedDirty=true;tapeGroupedCacheAt=0;',ctx);
  vm.runInContext('getGroupedTapeOrders();',ctx);
  assert.equal(vm.runInContext('builds',ctx),3,'cache reset forces an immediate rebuild');
});

test('0DTE expiry rolls to the next weekday at 16:00 New York time',()=>{
  const names=['etTodayYmd','etMinutesNow','nextWeekday','activeExpiry','expiryDteLabel'];
  const at=iso=>{
    const RealDate=Date;
    class FakeDate extends RealDate{constructor(...a){super(...(a.length?a:[iso]));}static now(){return new RealDate(iso).getTime();}}
    const ctx=vm.createContext({console,Date:FakeDate,Intl,Math,Number,Object});
    vm.runInContext('const EXPIRY_ROLL_MINUTES_ET=16*60;\n'+names.map(functionCode).join('\n'),ctx);
    return ctx;
  };
  // Thứ Hai 14/12/2026, 15:59 ET (EST = UTC-5)
  let ctx=at('2026-12-14T20:59:00Z');
  assert.equal(ctx.activeExpiry(),'2026-12-14');
  assert.equal(ctx.expiryDteLabel('2026-12-14'),'0DTE · today');
  // 16:00 ET: 12/14 đã hết hạn, chuyển sang 12/15
  ctx=at('2026-12-14T21:00:00Z');
  assert.equal(ctx.activeExpiry(),'2026-12-15');
  assert.equal(ctx.expiryDteLabel('2026-12-14'),'expired');
  assert.equal(ctx.expiryDteLabel('2026-12-15'),'1DTE · next session');
  // Thứ Sáu 18/12 sau 16:00 ET → thứ Hai 21/12
  ctx=at('2026-12-18T21:30:00Z');
  assert.equal(ctx.activeExpiry(),'2026-12-21');
  // Sáng hôm sau, tab cũ vẫn giữ 12/14 → hiện expired
  ctx=at('2026-12-15T14:00:00Z');
  assert.equal(ctx.activeExpiry(),'2026-12-15');
  assert.equal(ctx.expiryDteLabel('2026-12-14'),'expired');
});

test('symbol choice falls back safely and SPY keeps its existing storage keys',()=>{
  const ctx=context(['pickSymbol'],'const SYMBOLS=["SPY","QQQ"];');
  assert.equal(ctx.pickSymbol(null,null,null),'SPY');
  assert.equal(ctx.pickSymbol('qqq','SPY'),'QQQ');
  assert.equal(ctx.pickSymbol('TSLA','QQQ','SPY'),'QQQ');
  const line=code.split('\n').find(row=>row.startsWith('const symbolDataKey'));
  const key=vm.runInContext(`const DEMO_MODE=false;${line};symbolDataKey`,ctx);
  assert.equal(key('SPY','options_swift_flow_tape_v2'),'options_swift_flow_tape_v2');
  assert.equal(key('QQQ','options_swift_flow_tape_v2'),'QQQ:options_swift_flow_tape_v2');
});

test('storage cleanup removes only data of past expirations',()=>{
  const ctx=context(['expiredStorageKeys']);
  const old=['options_swift_flow_tape_v2:2026-12-24','QQQ:spy_pressure_prints_v5:2026-12-24','options_swift_gex_ratio_2026-12-24_60000','options_swift_flow_tape_v2:[object BeforeUnloadEvent]'];
  const keep=['options_swift_flow_tape_v2:2026-12-28','QQQ:options_swift_gex_ratio_2026-12-28_60000','spyflow_selected_expiry','options_swift_chart_mode','optionsSwift.hedge.v10','options_swift_chart_flow_history_v1'];
  assert.equal([...ctx.expiredStorageKeys([...old,...keep],'2026-12-28')].join(),old.join());
});

test('compact flow tape storage round-trips and still reads the previous format',()=>{
  const fields=code.split('\n').find(row=>row.startsWith('const TAPE_STORE_FIELDS'));
  const ctx=context(['packTapePrint','unpackTapePrint','normalizeTapeRecord','parseOCC'],`const SYMBOL='QQQ';function tapeTsMs(v){return Number(v);}${fields}`);
  const print={sym:'O:QQQ261228C00478000',ts:1798255869270,side:'call',strike:478,price:2.05,size:1200,prem:246000,iv:.2,delta:.5,conditions:[232],execution:'ASK BUY',direction:'BULLISH',bid:1.95,ask:2.05,exchange:1,isNew:true,source:'ws'};
  const read=row=>JSON.stringify(ctx.normalizeTapeRecord(ctx.unpackTapePrint(JSON.parse(JSON.stringify(row)))));
  const packed=ctx.packTapePrint(print);
  assert.equal(read(packed),read(print));
  assert.ok(JSON.stringify(packed).length<JSON.stringify(print).length*.6);
  assert.equal(JSON.parse(read(ctx.packTapePrint({...print,delta:null,bid:undefined}))).delta,null,'a missing value must not become 0');
  assert.equal(JSON.parse(read({...print,sym:'O:SPY261228C00478000'})).sym,'','a contract of the other symbol is not trusted');
});

test('large pressure prints survive the memory cap and the saved copy, small ones give way',()=>{
  const ctx=context(['normalizePressureRecord','capPressurePrints','prunePressurePrints','addPressurePrint','persistPressurePrints'],`
    const PRESSURE_KEEP_PREMIUM=50000,PRESSURE_RETENTION_MS=3900000,PRESSURE_MEMORY_MAX=5,PRESSURE_STORE_MAX=3;let pressurePrints=[],pressurePrintIds=new Set(),pressureChannel=null,saved='';
    const localStorage={setItem(_,v){saved=v;}},document={getElementById(){return null;}};
    function pressureStoreKey(){return 'k';}
    function tapeTsMs(v){return Number(v);}const fTS=ts=>tapeTsMs(ts);function getSelectedExpiry(){return '2026-12-28';}function isValidExpiry(){return true;}
    function schedulePressurePersist(){}`);
  const now=Date.now(),rec=(id,ts,size=1)=>({id,ts,expiration:'2026-12-28',side:'call',strike:675,price:1,size,prem:size*100});
  ctx.addPressurePrint(rec('expired',now-3950000,1000),{persist:false});
  ctx.addPressurePrint(rec('big1',now-3000000,1000),{persist:false});
  ctx.addPressurePrint(rec('big2',now-2000000,500),{persist:false});
  for(let i=0;i<20;i++)ctx.addPressurePrint(rec('s'+i,now-60000+i*1000),{persist:false});
  assert.equal(vm.runInContext('pressurePrints.map(p=>p.id).join()',ctx),'s19,s18,s17,big2,big1');
  assert.equal(vm.runInContext('pressurePrintIds.size',ctx),5);
  ctx.persistPressurePrints();
  assert.equal(JSON.parse(vm.runInContext('saved',ctx)).map(p=>p.id).join(),'s19,big2,big1');
  for(let i=0;i<8;i++)ctx.addPressurePrint(rec('b'+i,now-1000+i,900),{persist:false});
  assert.equal(vm.runInContext('pressurePrints.map(p=>p.id).join()',ctx),'b7,b6,b5,b4,b3','only large prints left: the oldest goes');
});
