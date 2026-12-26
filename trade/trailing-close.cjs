'use strict';

const positive = n => Number.isFinite(n) && n > 0;
function validatePercent(percent) {
  if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) throw Error('percent must be greater than 0 and less than 100');
}

function fraction(value) {
  const [digits, exponent='0']=String(value).toLowerCase().split('e');
  const places=(digits.split('.')[1]??'').length-Number(exponent);
  const numerator=BigInt(digits.replace('.',''));
  return places>=0 ? [numerator,10n**BigInt(places)] : [numerator*10n**BigInt(-places),1n];
}
function below(close, high, percent) {
  if(!positive(close) || !positive(high) || !Number.isFinite(percent)) return false;
  const [c,cd]=fraction(close),[h,hd]=fraction(high),[p,pd]=fraction(percent);
  return c*hd*100n*pd < h*(100n*pd-p)*cd;
}
function update(state, rows, now) {
  validatePercent(state.percent);
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(state.armedAt) || state.armedAt<0 ||
      !(state.high===null || positive(state.high)) || !(state.lastStart===null || Number.isSafeInteger(state.lastStart))) throw Error('invalid trailing state');
  if (!Array.isArray(rows) || !rows.length) throw Error('1m bars unavailable');
  const next={...state, triggered:false, missedBreach:null};
  let previous=-Infinity, breach=null, count=0;
  for (const bar of rows) {
    if (!Number.isSafeInteger(bar.start) || bar.start>Math.floor(now/60000)*60000 || bar.start<=previous || !['open','high','low','close'].every(k=>positive(bar[k])) ||
        bar.low>Math.min(bar.open,bar.close) || bar.high<Math.max(bar.open,bar.close)) throw Error('invalid bars');
    previous=bar.start;
    if(bar.start+60000>now || bar.start+60000<=state.armedAt || (next.lastStart!==null && bar.start<=next.lastStart)) continue;

    const expected=next.lastStart===null ? Math.floor(state.armedAt/60000)*60000 : next.lastStart+60000;
    if(bar.start>expected) next.incomplete=true;
    next.high=Math.max(next.high??0,bar.close);
    next.lastStart=bar.start;
    next.lastClose=bar.close;
    next.level=next.high*(1-next.percent/100);
    if(bar.start+60000>(state.modifiedAt??0) && below(bar.close,next.high,next.percent)) breach={start:bar.start,close:bar.close,level:next.level};
    count++;
  }
  if(count) {
    next.triggered=below(next.lastClose,next.high,next.percent) && next.lastStart+60000>(state.modifiedAt??0);
    if(!next.triggered && breach) next.missedBreach=breach;
  }
  return next;
}
function setPercent(state,percent,modifiedAt=0) {
  validatePercent(percent);
  return {...state,percent,modifiedAt,retrying:false,level:state.high===null?null:state.high*(1-percent/100),triggered:false,missedBreach:null};
}
module.exports={update,setPercent,below,validatePercent};
