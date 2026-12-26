'use strict';
const fs=require('fs'),path=require('path'),net=require('net'),{createHash,randomUUID}=require('crypto');
const money=new Set(['buy-one','close-all','breakout-one','stop-one','lower-low','trailing-stop']);
const terminal=new Set(['fill-verified','cancelled','rejected','merged','superseded','unfilled','simulated','expired-position-needs-attention','expired']);
function group(action){return ['stop-one','lower-low','trailing-stop'].includes(action)?'stop':action;}
function validate(data){
 if(!data||Array.isArray(data)||data.version!==1||!data.records||typeof data.records!=='object'||Array.isArray(data.records))throw Error('invalid pending state root');
 for(const [key,r]of Object.entries(data.records))if(!r||typeof r!=='object'||!money.has(r.action)||typeof r.id!=='string'||!/^\w[\w-]{0,63}$/.test(r.id)||!/^[A-Z]{1,10}$/.test(r.symbol)||key!==r.symbol+':'+group(r.action)||typeof r.received!=='boolean'||typeof r.triggered!=='boolean'||typeof r.disconnected!=='boolean')throw Error('invalid pending record');
 return data;
}

function createAuthority(dir,fileName='delivery-pending.json'){
 if(!/^delivery-pending(-[a-z0-9-]{1,32})?\.json$/.test(fileName))throw Error('invalid pending file name');
 fs.mkdirSync(dir,{recursive:true});const file=path.join(fs.realpathSync(dir),fileName);let state={version:1,records:{}},error=null,owned=false,persisted=false;
 let startedEmpty=false;try{state=validate(JSON.parse(fs.readFileSync(file,'utf8')));persisted=true;}catch(e){if(e.code==='ENOENT')startedEmpty=true;else error='The pending-confirmation record is corrupt; check orders and position at the broker and repair the record. New submissions are blocked';}
 const name='TradingSys-pending-'+createHash('sha256').update(process.platform==='win32'?file.toLowerCase():file).digest('hex').slice(0,32);
 const endpoint=process.platform==='win32'?String.fromCharCode(92,92)+'.'+String.fromCharCode(92)+'pipe'+String.fromCharCode(92)+name:path.join(dir,name+'.sock');
 const server=net.createServer(s=>s.destroy());server.unref();const ready=new Promise(resolve=>{server.once('error',()=>{error='Another backend holds write access to the pending-confirmation record; new submissions are blocked';resolve(false)});server.listen(endpoint,()=>{owned=true;resolve(true)});});
 const snapshot=()=>({error:error||(!owned?'The pending-confirmation service is not ready yet':null),records:JSON.parse(JSON.stringify(state.records))});
 function check(){if(error||!owned)throw Error(snapshot().error);try{const disk=validate(JSON.parse(fs.readFileSync(file,'utf8')));if(JSON.stringify(disk)!==JSON.stringify(state))throw Error('state changed outside authority');}catch(e){if(e.code==='ENOENT'&&!persisted)return;error='The pending-confirmation record is corrupt or was modified externally; new submissions are blocked. Check and repair the record';throw Error(error);}}
 function commit(records){check();const next=validate({version:1,records}),tmp=file+'.'+randomUUID()+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(next),{flag:'wx'});fs.renameSync(tmp,file);state=next;persisted=true;}catch(e){error='The pending-confirmation record cannot be saved; new submissions are blocked';throw Error(error);}finally{try{fs.unlinkSync(tmp)}catch{}}}
 function claim(c, allowEdit=false){
  check();if(!money.has(c.action))return null;
  const intents=[c];if(c.stopAfter)intents.push({...c.stopAfter,symbol:c.symbol,action:c.stopAfter.action||'stop-one',parentId:c.id});
  const records={...state.records};
  for(const i of intents){if(!money.has(i.action)||typeof i.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(i.id)||!/^[A-Z]{1,10}$/.test(i.symbol||''))throw Error('invalid pending intent');const key=i.symbol+':'+group(i.action),old=records[key];if(old&&group(i.action)==='stop'&&old.disconnected&&!old.triggered&&!old.filled)delete records[key];
    if(records[key]){const old=records[key];if(allowEdit&&group(i.action)==='stop'&&old.received&&!old.triggered&&!old.disconnected&&old.id!==i.id&&!old.editIds?.includes(i.id)){if(!i.parentId)records[key]={...old,editIds:[...(old.editIds||[]),i.id]};continue;}return {...old};}records[key]={id:i.id,action:i.action,symbol:i.symbol,received:false,triggered:false,disconnected:false,...(i.parentId?{parentId:i.parentId}:{})};}
  commit(records);return null;
 }
 function observe(e){
  if(error||!owned||typeof e.id!=='string')return;
  const result=e.event==='result';
  if(result&&typeof e.stopId==='string')observe({event:'result',id:e.stopId,status:e.stopStatus});
  if(result){const k=Object.keys(state.records).find(k=>state.records[k].editIds?.includes(e.id));if(k){commit({...state.records,[k]:{...state.records[k],editIds:state.records[k].editIds.filter(id=>id!==e.id)}});return;}}
  const key=Object.keys(state.records).find(k=>state.records[k].id===e.id);
  const records={...state.records},r=records[key];
  const notExecuted=result&&(e.status==='busy'||(e.status==='reconcile'&&e.notExecuted===true));
  const failedClose=result&&r?.action==='close-all'&&e.status==='position-needs-attention'&&['rejected','unfilled','expired'].includes(e.closeStatus);
  const settled=e.event==='reconciled'&&e.settled===true;
  if(notExecuted&&(r?.received||r?.triggered||r?.filled))return;
  if(settled&&r?.received&&!r.triggered&&!r.disconnected&&!r.filled&&group(r.action)==='stop')return;
  if((result&&terminal.has(e.status))||notExecuted||failedClose||settled){
   if(key)delete records[key];

   const orphans=e.status==='fill-verified'?[]:Object.keys(records).filter(k=>records[k].parentId===e.id&&!records[k].received&&!records[k].triggered&&!records[k].filled);
   for(const k of orphans)delete records[k];
   if(key||orphans.length)commit(records);
   return;
  }
  if(!key)return;
  if(e.event==='fillVerified' && e.side==='buy' && ['buy-one','breakout-one'].includes(r.action)) delete records[key];
  else if(e.event==='fillVerified' && e.side==='sell' && e.partial!==true && group(r.action)==='stop') records[key]={...r,filled:true,triggered:true,pendingState:'completed-sell'};
  else if(r.filled && ['rearmed','received','signal','merged'].includes(e.event)) return;
  else if(e.event==='merged' && !r.triggered && !r.disconnected && group(e.action)==='stop') records[key]={...r,action:e.action};
  else if(e.event==='received')records[key]={...r,received:true};
  else if(e.event==='signal')records[key]={...r,triggered:true,disconnected:false,pendingState:group(r.action)==='stop'?'pending-sell':'pending'};
  else if(e.event==='rearmed')records[key]={...r,triggered:false,disconnected:false,pendingState:null};

  else if(result&&/^disconnected/.test(e.status??''))records[key]={...r,disconnected:true};
  else return;
  commit(records);
 }

 function replaceDisconnected(oldId,c){
  check();const key=c.symbol+':'+group(c.action),old=state.records[key];
  if(!old||old.id!==oldId||group(old.action)!=='stop'||old.action!==c.action||old.triggered||old.filled||!old.disconnected||old.id===c.id)throw Error('There is no disconnected evidence of an untriggered stop with the original ID; it cannot be re-armed automatically');
  const basis=old.received?'executor disconnected; received stop; never signalled or rearmed':'executor disconnected before the stop was received; never armed';
  commit({...state.records,[key]:{id:c.id,action:c.action,symbol:c.symbol,received:false,triggered:false,disconnected:false}});
  return {event:'pendingReplaced',oldId,newId:c.id,basis};
 }
 function confirm(id,affirm){check();if(affirm!==true)throw Error('You must explicitly confirm that you checked with the broker and this order was not executed');const records={...state.records};const key=Object.keys(records).find(k=>records[k].id===id);if(!key)throw Error('The original pending-confirmation record has changed; refresh');delete records[key];commit(records);}
 return {ready,claim,observe,confirm,replaceDisconnected,snapshot,startedEmpty:()=>startedEmpty,close:()=>new Promise(resolve=>{owned=false;server.close(()=>resolve())})};
}
module.exports={createAuthority,validate,group};
