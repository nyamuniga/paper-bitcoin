import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
const url = new URL('../src/services/currencyService.ts', import.meta.url).href;
const stub = source => 'data:text/javascript,' + encodeURIComponent(source);
registerHooks({resolve(specifier, context, next) {
  if (context.parentURL === url) {
    if (specifier === '@tauri-apps/plugin-http') return {url:stub('export const fetch=(...args)=>globalThis.__currencyFetch(...args);'),shortCircuit:true};
    if (specifier === '../constants.local') return {url:stub('export const EXCHANGE_RATE_API_URL="https://ticker.example",SATS_PER_BTC=100000000,SPREAD=0.01,RWF_USD_PEG=1500;'),shortCircuit:true};
  }
  return next(specifier,context);
}});
const service = await import(url);

test('Bitcoin is available in currency settings with eight decimal places',()=>{
  assert.deepEqual(service.CURRENCIES.BTC,{code:'BTC',name:'Bitcoin',symbol:'₿',decimals:8});
  assert.ok(service.POPULAR_CURRENCIES.includes('BTC'));
});
test('sats convert to BTC offline, including one sat and a zero balance',()=>{
  assert.equal(service.convertSatsToFiat(1,'BTC',{}).formatted,'₿0.00000001 BTC');
  assert.equal(service.convertSatsToFiat(2997,'BTC',{}).formatted,'₿0.00002997 BTC');
  assert.equal(service.convertSatsToFiat(0,'BTC',{}).formatted,'₿0.00000000 BTC');
  assert.equal(service.convertSatsToFiat(100000000,'BTC',{BTC:123},0.5).value,1);
});
test('BTC preference persists and ticker refresh keeps the BTC identity rate',async()=>{
  const data=new Map();
  globalThis.localStorage={getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};
  service.setStoredPreferredCurrency('BTC');
  assert.equal(service.getStoredPreferredCurrency(),'BTC');
  globalThis.__currencyFetch=async()=>({ok:true,json:async()=>({USD:{last:75000},BTC:{last:123}})});
  const rates=await service.fetchAllTickerRates();
  assert.equal(rates.BTC,1);assert.equal(rates.USD,75000);
  assert.equal(service.getCachedRates().BTC,1);
});
test('fiat display conversions retain their existing decimal precision',()=>{
  assert.equal(service.convertSatsToFiat(1000,'USD',{USD:75000}).formatted,'$0.75 USD');
  assert.equal(service.convertSatsToFiat(1000,'USD',{}).formatted,'••• USD');
});


test('ticker polling shares concurrent work and reuses a result for three seconds',async()=>{
  const originalNow=Date.now;
  let now=originalNow()+10000; Date.now=()=>now;
  let calls=0;let finish;
  globalThis.__currencyFetch=async()=>{calls++;await new Promise(resolve=>{finish=resolve});return {ok:true,json:async()=>({USD:{last:76000}})}};
  try {
    const a=service.fetchAllTickerRates();const b=service.fetchAllTickerRates();
    assert.equal(calls,1);finish();
    assert.deepEqual(await a,await b);
    await service.fetchAllTickerRates();assert.equal(calls,1);
    now+=3001;
    const next=service.fetchAllTickerRates();assert.equal(calls,2);finish();await next;
  } finally {Date.now=originalNow;}
});

test('compact fiat estimate formats normal, sub-minimum, zero, and missing rates',()=>{
  const rates={USD:75000,EUR:70000,CHF:70000,JPY:10000000,RWF:75000*1500};
  assert.equal(service.formatCompactFiatEstimate(1000,'USD',rates),'~$0.75');
  assert.equal(service.formatCompactFiatEstimate(1,'USD',rates),'<$0.01');
  assert.equal(service.formatCompactFiatEstimate(10,'USD',rates),'<$0.01');
  assert.equal(service.formatCompactFiatEstimate(1,'EUR',rates),'<€0.01');
  assert.equal(service.formatCompactFiatEstimate(1,'CHF',rates),'<0.01 CHF');
  assert.equal(service.formatCompactFiatEstimate(1000,'CHF',rates),'~0.70 CHF');
  assert.equal(service.formatCompactFiatEstimate(1,'JPY',rates),'<¥1');
  assert.equal(service.formatCompactFiatEstimate(1,'RWF',{RWF:50000000}),'<1 RWF');
  assert.equal(service.formatCompactFiatEstimate(1000,'RWF',rates),'~1,136 RWF');
  assert.equal(service.formatCompactFiatEstimate(0,'USD',rates),'~$0.00');
  assert.equal(service.formatCompactFiatEstimate(0,'RWF',rates),'~0 RWF');
  assert.equal(service.formatCompactFiatEstimate(1000,'USD',{}),null);
  assert.equal(service.formatCompactFiatEstimate(1,'BTC',{}),'~₿0.00000001');
});

test('fiat-to-sats conversion and editable input helpers round-trip cleanly',()=>{
  const rates={USD:75000,RWF:75000*1500};
  assert.equal(service.convertFiatToSats(0.75,'USD',rates),1000);
  assert.equal(service.convertFiatToSats(0.001,'BTC',{}),100000);
  assert.equal(service.convertFiatToSats(0,'USD',rates),0);
  assert.equal(service.convertFiatToSats(-5,'USD',rates),0);
  assert.equal(service.convertFiatToSats(Number.NaN,'USD',rates),0);
  assert.equal(service.convertFiatToSats(10,'USD',{}),0);

  const rwfFor10k=Number(service.formatFiatInputFromSats(10000,'RWF',rates));
  const backToSats=service.convertFiatToSats(rwfFor10k,'RWF',rates);
  assert.ok(Math.abs(backToSats-10000)<=2,`expected RWF round-trip near 10000, got ${backToSats}`);

  assert.equal(service.formatFiatInputFromSats(1000,'USD',rates),'0.75');
  assert.equal(service.formatFiatInputFromSats(1000,'BTC',{}),'0.00001');
  assert.equal(service.formatFiatInputFromSats(0,'USD',rates),'');

  assert.equal(service.sanitizeFiatInput('0012.345',2),'12.34');
  assert.equal(service.sanitizeFiatInput('.5',2),'0.5');
  assert.equal(service.sanitizeFiatInput('1.2.3',2),'1.23');
  assert.equal(service.sanitizeFiatInput('005',0),'5');
  assert.equal(service.sanitizeFiatInput('12.34',0),'1234');
});
