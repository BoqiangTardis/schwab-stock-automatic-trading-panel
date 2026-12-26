'use strict';

const TERMINAL=['FILLED','CANCELED','EXPIRED','REJECTED'];
module.exports=async function recoverSend({now=Date.now,pause,until,before,after=null,readOrder,readPosition,readWorking,cancel,note=()=>{},onAmbiguous=()=>{}}){
 let missingSince=null,cancelAt=-Infinity,cancelPending=null,ambiguousSince=null,ambiguity=null;
 const bounded=async fn=>{let timer;try{return await Promise.race([Promise.resolve().then(fn),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2000)})])}catch{return null}finally{clearTimeout(timer)}};
 const fresh=p=>Number.isFinite(p?.observedAt)&&now()-p.observedAt>=0&&now()-p.observedAt<=5000;
 const unchanged=async()=>{const p=await bounded(readPosition);return Number.isSafeInteger(before)&&p?.positionQuantity===before&&fresh(p)};
 const reached=async()=>{
  if(!Number.isSafeInteger(after)||typeof readWorking!=='function')return false;
  const p=await bounded(readPosition);
  if(!(p?.positionQuantity===after&&fresh(p)))return false;
  return await bounded(readWorking)===0;
 };
 const settledCandidates=order=>Array.isArray(order?.candidates)&&order.candidates.length>0&&order.candidates.every(c=>TERMINAL.includes(c?.status));
 while(now()<until){
  const order=await bounded(readOrder);
  if(order?.ambiguous) onAmbiguous(order);
  if(order?.ambiguous&&settledCandidates(order)&&await reached())return{kind:'filled',byPosition:true,order};
  if(order?.ambiguous || (ambiguity && !order?.orderId)){missingSince=null;ambiguousSince??=now();ambiguity=order?.ambiguous?order:ambiguity;if(now()-ambiguousSince>=180000){note(ambiguity);return{kind:'ambiguous',order:ambiguity}}}
  else if(order?.filled){return{kind:'filled',order}}

  else if(!cancel){if(order?.missing&&await reached())return{kind:'filled',byPosition:true}}
  else if(order?.orderId){missingSince=null;ambiguousSince=null;ambiguity=null;
   if(['CANCELED','REJECTED','EXPIRED'].includes(order.status)&&Number(order.order?.filledQuantity)===0&&await unchanged())return{kind:'retry',order};
   if(['WORKING','QUEUED','PENDING_ACTIVATION','AWAITING_PARENT_ORDER'].includes(order.status)&&!cancelPending&&now()-cancelAt>=5000){
    cancelAt=now();
    cancelPending=Promise.resolve().then(()=>cancel(order.orderId)).catch(()=>null).finally(()=>{cancelPending=null});
    await bounded(()=>cancelPending);
   }
  }else if(order?.missing&&await reached()){return{kind:'filled',byPosition:true}}
  else if(order?.missing&&await unchanged()){
   missingSince??=now();
   if(now()-missingSince>=30000){const last=await bounded(readOrder);if(last?.filled)return{kind:'filled',order:last};if(last?.ambiguous){ambiguity=last;ambiguousSince=now();onAmbiguous(last);}if(last?.missing&&await unchanged())return{kind:'retry'};missingSince=null;}
  }else missingSince=null;
  await pause(2000);
 }
 return{kind:'unknown'};
};
