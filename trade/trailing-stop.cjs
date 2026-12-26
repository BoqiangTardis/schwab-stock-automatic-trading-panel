'use strict';
const {update,below}=require('./trailing-close.cjs');
async function poll(io, verifyOnly = false) {
  const prior=io.trailing?.();
  if(!prior) return false;
  let frame,next,effective;
  try {
    frame=await io.bars();
    if(!io.active()) return false;
    if(frame.symbol!==io.symbol || frame.resolution!=='1' || Math.abs(io.now()-frame.observedAt)>=5000 || io.now()-(frame.rows?.at(-1)?.start??0)>600000) throw Error('No fresh 1-minute candles');

    const current=io.trailing(); effective=current;
    if(!current) return false;
    next=update(current,frame.rows,io.now());
    if(next.lastStart!==null && io.now()-(next.lastStart+60000)>600000) throw Error('The last closed candle is more than 10 minutes old');
  } catch(error) {
    if(io.active()) { io.setTrailing({...io.trailing(),feedError:'The stop is not working'}); }
    if(io.active() && io.now()-(prior.warnedAt??0)>60000) { io.setTrailing({...io.trailing(),warnedAt:io.now()}); io.note?.({event:'warning',code:'TRAILING_FEED',message:`The trailing stop is not working: ${error.message}`}); }
    return false;
  }
  if(effective.retrying && !below(next.lastClose,next.high,next.percent)) next.retrying=false;
  next.feedError=null;
  io.setTrailing(next);
  if(next.missedBreach) io.note?.({event:'warning',code:'TRAILING_MISSED',direct:true,message:`During the connection gap, the close at ${new Date(next.missedBreach.start+60000).toISOString()} was ${next.missedBreach.close}, below the trailing line ${next.missedBreach.level}; the price is back above the line now and nothing was sold, please check`});
  if(next.incomplete && !prior.incomplete) io.note?.({event:'warning',code:'TRAILING_HISTORY',direct:true,message:'The history window of the trailing stop may have gaps; the recorded high may be incomplete'});
  if(verifyOnly) {
    const valid=below(next.lastClose,next.high,next.percent);
    if(!valid) io.note?.({event:'retryStopped',message:'The latest close is back above the trailing line; resending stopped, still watching'});
    return valid;
  }
  const retry=effective.retrying && below(next.lastClose,next.high,next.percent);
  if(effective.retrying && !retry) io.note?.({event:'retryStopped',message:'The close is back above the trailing line; retrying stopped, still watching'});
  if(!next.triggered && !retry) return false;
  const signal={event:'trailing-stop',trigger:'trailing',symbol:io.symbol,t:frame.observedAt,observedAt:frame.observedAt,high:next.high,percent:next.percent,threshold:next.level,price:next.lastClose};
  try { await io.filled('sell',await io.send('sell',signal)); return true; }
  catch(error) { if(!error.notSent) throw error; io.setTrailing({...io.trailing(),retrying:true}); return false; }
}
async function watch(io) {
  await io.prepare('sell');
  while(io.active()) {
    if(io.upgrade?.()) return 'upgrade';
    if(io.floor?.()>0) {
      const q=await io.quote();
      if(!io.active()) break;
      if(io.upgrade?.()) return 'upgrade';
      const floor=io.floor?.();
      if(Number.isFinite(floor) && floor>0 && Number.isSafeInteger(q?.t) && io.now()-q.t>=0 && io.now()-q.t<=io.maxQuoteAge && Number.isFinite(q.price) && q.price>0 && q.price<floor) {
        try { await io.filled('sell',await io.send('sell',{trigger:'price',symbol:io.symbol,t:q.t,price:q.price,threshold:floor})); return 'done'; }
        catch(error) { if(!error.notSent) throw error; }
      }
    }
    if(await poll(io)) return 'done';
    await io.pause();
  }
  return 'expired-position-needs-attention';
}
module.exports=watch; module.exports.poll=poll;
