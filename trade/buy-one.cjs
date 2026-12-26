'use strict';
async function buyOne(io){await io.prepare('buy');if(!io.active())throw Error('session expired');const r=await io.send('buy');await io.filled('buy',r);return 'done'}
module.exports=buyOne;
