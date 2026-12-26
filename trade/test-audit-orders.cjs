'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createResident}=require('./order-resident.cjs');
test('no receipt never authorizes cancelling or retrying a transient match',async()=>{
  const recover=require('./recover-send.cjs');
  for(const status of ['WORKING','CANCELED','missing']){
    let now=0;
    const out=await recover({now:()=>now,pause:async ms=>{now+=ms;},until:40000,before:10,
      readPosition:async()=>({positionQuantity:10,observedAt:now}),readWorking:async()=>0,
      readOrder:async()=>status==='missing'?{missing:true}:{orderId:'9',status,order:{filledQuantity:0}}});
    assert.equal(out.kind,'unknown');
  }
});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function setup(t,held=0){
  const b={now:Date.now(),held,events:[],sends:[],lookups:[],price:11};
  const transport=async(op,side,c)=>{
    if(op==='state')return b.state??{source:'api',working:0,positionQuantity:b.held};
    if(op==='cancelKnownOrder'){b.cancelled=true;return true;}
    if(op==='send'){
      b.sends.push([side,c.quantity]);
      if(b.fail)throw Object.assign(Error('refused'),{notPlaced:true});
      if(b.timeout)throw Error('timeout');
      if(side==='sell')b.held=0;
      return {route:'api',orderId:'123',sendButtonCalledAt:b.now};
    }
    if(op==='inspectSell'){b.lookups.push(c);return b.order;}
    if(op==='verifyFill')return b.order?.filled?{orderId:'123'}:null;
    return null;
  };
  const r=await createResident({symbol:'SOXL',mode:'live',journal:()=>{},sessionEnd:b.now+900000,now:()=>b.now,transport,
    quote:async()=>({price:b.price,t:b.now}),log:e=>b.events.push(e),pause:async ms=>{if(ms!==750)b.now+=ms;await tick();},
    maxBuy:async()=>{await b.funds;return {quantity:10,at:b.now};},orderRoute:{get recoverSend(){return b.recover;},pick:()=> 'api',transport,setGate:()=>{}}});
  t.after(()=>r.shutdown());
  b.do=(action,id,extra)=>r.dispatch({symbol:'SOXL',mode:'live',action,id,expiresAt:b.now+800000,...extra});
  b.r=r;b.check=async()=>{await r.reconcile();b.now+=31000;return r.reconcile();};return b;
}
test('a known working order cannot age out; late fill uses the original id and arms exactly one child',async t=>{
  const b=await setup(t);
  assert.equal((await b.do('buy-one','buy',{quantity:10,stopAfter:{id:'child',threshold:10,expiresAt:b.now+800000}})).status,'reconcile');
  b.order={orderId:'123',status:'WORKING'};
  assert.equal(await b.check(),false);b.now+=181000;assert.equal(await b.r.reconcile(),false);
  assert.equal(b.lookups.at(-1).orderId,'123');
  b.order={orderId:'123',status:'FILLED',filled:true};b.held=10;
  assert.equal(await b.r.reconcile(),true);assert.equal(b.r.status().rule?.id,'child');
  assert.equal(b.events.filter(e=>e.event==='received'&&e.id==='child').length,1);
  assert.deepEqual(b.sends,[['buy',10]]);
});
test('Max timeout retains fixed limit; a terminal partial protects actual shares',async t=>{
  const b=await setup(t);b.timeout=true;
  await b.do('buy-one','max',{quantity:10,max:true,limit:12,stopAfter:{id:'child',threshold:10,expiresAt:b.now+800000}});
  b.order={orderId:'234',status:'CANCELED',order:{filledQuantity:4}};
  assert.equal(await b.check(),false,'hold until position catches up');
  b.held=4;assert.equal(await b.r.reconcile(),true);assert.equal(b.lookups[0].limit,12);
  assert.equal(b.lookups.at(-1).orderId,undefined,'an inferred order is not a receipt');
  assert.equal(b.events.find(e=>e.event==='fillVerified')?.quantity,4);assert.equal(b.r.status().rule?.id,'child');
});
test('a Max addon cannot reopen after the original stop was superseded',async t=>{
  const b=await setup(t,7);const stop=b.do('stop-one','stop',{threshold:10});await tick();
  let release;b.funds=new Promise(resolve=>{release=resolve;});
  const add=b.do('buy-one','max',{quantity:10,max:true,limit:12});await tick();
  assert.equal((await b.do('close-all','close')).status,'fill-verified');await stop;release();
  assert.equal((await add).status,'busy');assert.deepEqual(b.sends,[['sell',7]]);
});
test('lost receipt stays read-only when a provisional fill disappears',async t=>{
  const b=await setup(t,7);b.timeout=b.recover=true;
  let reads=0;Object.defineProperty(b,'order',{get:()=>++reads===1?{filled:true,orderId:'7',status:'FILLED'}:{orderId:'7',status:'WORKING'}});
  await b.do('close-all','lost');assert(b.lookups.length>1);assert(!b.cancelled);
});
for(const sold of [25,50])test(`late close ${sold} of 50 from 80 retains the remaining stop`,async t=>{
  const b=await setup(t,80);const stop=b.do('stop-one','stop',{threshold:10});await tick();b.timeout=true;
  b.state={positionQuantity:50,brokerPosition:80,pagePosition:50,working:0,sellQuantity:50,verificationStatus:'conflict'};
  await b.do('close-all','close');assert.deepEqual(b.sends,[['sell',50]]);b.state=null;
  b.order={orderId:'123',status:sold===50?'FILLED':'CANCELED',filled:sold===50,order:{filledQuantity:sold}};
  assert.equal(await b.check(),false);b.held-=sold;assert.equal(await b.r.reconcile(),true);
  assert(b.events.some(e=>e.event==='fillVerified'&&e.partial&&e.quantity===sold));
  assert(b.events.some(e=>e.event==='reconciled'&&e.settled&&e.id==='close'));assert.equal(b.r.status().rule.id,'stop');
});
test('late close execution waits for flat holdings before retiring the stop',async t=>{
  const b=await setup(t,7);const stop=b.do('stop-one','stop',{threshold:10});await tick();b.timeout=true;
  await b.do('close-all','close');b.order={orderId:'123',status:'FILLED',filled:true};
  assert.equal(await b.check(),false);b.held=0;assert.equal(await b.r.reconcile(),true);
  assert.equal((await stop).status,'superseded');assert.deepEqual(b.sends,[['sell',7]]);
});
test('failed close preserves the original stop; only successful close supersedes it',async t=>{
  const b=await setup(t,7);const stop=b.do('stop-one','stop',{threshold:10});await tick();b.fail=true;
  assert.equal((await b.do('close-all','close')).status,'position-needs-attention');
  assert.equal(b.r.status().rule?.id,'stop');b.fail=false;
  assert.equal((await b.do('close-all','retry')).status,'fill-verified');assert.equal((await stop).status,'superseded');
});
test('addon timeout cannot be overwritten by a stop, and can reconcile while watching',async t=>{
  const b=await setup(t,7);b.do('stop-one','stop',{threshold:10});await tick();b.timeout=true;
  assert.equal((await b.do('buy-one','add')).status,'reconcile');b.price=9;b.now+=5;await tick();await tick();
  assert.deepEqual(b.sends,[['buy',1]]);b.order={orderId:'123',status:'CANCELED',order:{filledQuantity:0}};b.price=11;
  await b.check();assert.equal(b.r.requiresReconciliation(),false);assert.equal(b.r.status().rule?.id,'stop');
  assert(b.events.some(e=>e.event==='reconciled'&&e.id==='add'&&e.settled));
});
