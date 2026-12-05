export const name='project-queue-stop-observer';
export const inject=['tools'];
export const queueStopMarker=launchNonce=>'\x1eproject-queue-stop '+launchNonce+' ';

export function apply(ctx,{launchNonce}) {
  const report=phase=>new Promise(resolve=>{
    process.stderr.write('\n'+queueStopMarker(launchNonce)+phase+'\n',error=>resolve(!error));
  });
  let dispatched=false;
  ctx.on('tools/execute',async(_execution,next)=>{
    if (!dispatched) {
      dispatched=true;
      await report('dispatched');
    }
    return next();
  });
  ctx.effect(async()=>{
    const ready=await report('ready');
    return async()=>{ if (ready && !dispatched) await report('closed'); };
  },'project-queue-stop-observer');
}
