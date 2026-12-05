import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const name='project-guide-steering';
export const inject=['agents','sessions','tools'];
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keys=['task','job','lease','session','generation'];
export const guideBindingDigest=scope=>createHash('sha256').update(JSON.stringify(keys.map(k=>scope[k]))).digest('hex');
const validId=value=>typeof value==='string' && uuid.test(value);
export function matchesGuide(target,window) {
  return !!window && !!target && keys.every(key=>validId(target[key]) && target[key]===window[key]) &&
    Number.isSafeInteger(target.turn) && target.turn>0 && target.turn===window.turn;
}
function put(path,value) {
  writeFileSync(path+'.tmp',JSON.stringify(value),{mode:0o600});
  renameSync(path+'.tmp',path);
}
const get=path=>JSON.parse(readFileSync(path,'utf8'));
const validInput=input=>validId(input?.id) && typeof input.message==='string' && input.message.trim() &&
  !input.message.includes('\0') && Buffer.byteLength(input.message)<=16384 &&
  Object.keys(input).every(k=>[...keys,'turn','id','message'].includes(k));

/** Run-side single-writer mailbox. Its directory is private to this exact SDK launch. */
export function guideMailbox(directory,scope,report) {
  let anchor,turn=0,window,closed=false,ended=false,order=0;
  const requests=new Map();
  function publish(id,state,seq) {
    report({guideReceipt:{...scope,turn,id,state,...(seq===undefined?{}:{seq})}});
  }
  function collect() {
    for(const [id,entry] of requests) {
      if(entry.state==='consumed') continue;
      const path=join(directory,id+'.result');
      if(!existsSync(path)) continue;
      const {state,seq}=get(path);
      if(state==='dispatching') {entry.state=state;continue;}
      if(state===entry.state) continue;
      if(state==='consumed' && ['admitted','dispatching'].includes(entry.state)) publish(id,'sent');
      entry.state=state;
      publish(id,state,seq);
    }
  }
  return {
    anchor(id) { anchor=id; put(join(directory,'anchor'),id); },
    observe(event) {
      if(window && event.type==='turn/end' && event.data.turn===turn) {
        ended=true;
        this.seal();
        collect();
      }
      if(closed) return;
      if(event.type==='step/start' && !window) turn=event.data.turn;
      if(event.type==='user/message' && event.data.id===anchor && turn>0 && !window) {
        window={...scope,turn};
        report({guideWindow:window});
      }
      collect();
    },
    receive(input) {
      if(!validId(input?.id)) return;
      if(!validInput(input) || !matchesGuide(input,window) || closed) {
        report({guideReceipt:{...scope,turn:input.turn,id:input.id,state:'rejected'}}); return;
      }
      const previous=requests.get(input.id);
      if(previous) {
        if(previous.text!==input.message) publish(input.id,'rejected');
        else collect();
        return;
      }
      if([...requests.values()].filter(entry=>!['consumed','rejected'].includes(entry.state)).length>=8) { publish(input.id,'rejected');return; }
      requests.set(input.id,{text:input.message,state:'admitted'});
      put(join(directory,String(++order).padStart(10,'0')+'.input'),{binding:guideBindingDigest(scope),turn,id:input.id,message:input.message});
      publish(input.id,'admitted');
    },
    seal() {
      if(closed) return;
      closed=true;
      put(join(directory,'sealed'),true);
      if(window) report({guideClosed:window});
    },
    finish(completed=false) {
      this.seal(); collect();
      for(const [id,entry] of requests) {
        if(entry.state==='consumed') continue;
        const undispatched=completed && ended && entry.state==='admitted' && !existsSync(join(directory,id+'.result'));
        publish(id,undispatched?'notDispatched':['dispatching','sent','unknown'].includes(entry.state)?'unknown':'rejected');
      }
    },
  };
}

/** The last committed tool result precedes the next-step claim. An ordinary
 * tool error can continue the loop. A concluding result or abort cannot. */
export function apply(ctx,{directory,sessionId,binding,pause}) {
  let active,finished=false,stepOpen=false,anchorIds=[],step=0;
  const sent=new Set(),flushes=new Set(),calls=new Set(),results=new Set(),continuing=new Set();
  // A process can die after the durable inbox splice and before its claim. On
  // resume the SDK may claim next-step input in a *different* turn. Reject that
  // stale admission even in a later run whose claim did not enable guides.
  const proof=message=>message.source?.sonettoGuide;
  ctx.on('agent/pre-step',async({agent,turn,signal,messages},next)=>{
    const stale=messages.filter(m=>proof(m) && (agent.session.id!==sessionId || !directory || finished || signal.aborted ||
      existsSync(join(directory,'sealed')) || pause && existsSync(pause) ||
      proof(m).binding!==binding || proof(m).turn!==turn || !sent.has(m.id)));
    if(stale.length) {
      // The SDK already claimed both inbox lists. Preserve a fresh ordinary user
      // message claimed beside an orphan; never submit the orphan to the model.
      const excluded=new Set(stale.map(m=>m.id));
      if(!messages.some(m=>m.source?.kind!=='runtime-context' && !excluded.has(m.id))) return {kind:'reject'};
      const decision=await next();
      return decision.kind==='enter' ? {...decision,messages:decision.messages.filter(m=>!excluded.has(m.id))} : decision;
    }
    return next();
  });
  if(!directory) return;
  const result=(id,state,seq)=>put(join(directory,id+'.result'),{state,seq});
  ctx.on('agent/pre-step',async({agent,turn,step:current,signal,messages},next)=>{
    if(agent.session.id===sessionId && !finished) {
      if(!active || active.turn!==turn) {
        active={agent,turn,signal};
        anchorIds=messages.filter(m=>m.source?.kind==='user').map(m=>m.id);
      }
      step=current; calls.clear(); results.clear(); continuing.clear();
    }
    return next();
  });
  ctx.on('tools/result',(exec,outcome)=>{
    if(exec.agent===active?.agent && !outcome.concludesTurn) continuing.add(exec.callId);
  });
  ctx.on('session/event',(session,event)=>{
    if(!active || finished || session!==active.agent.session) return;
    const d=event.data;
    if(event.type==='turn/end' && d.turn===active.turn) { finished=true;return; }
    if(d.turn===active.turn && d.step===step) {
      if(event.type==='step/start') stepOpen=true;
      if(event.type==='step/end') stepOpen=false;
    }
    if(event.type==='assistant/message' && d.turn===active.turn && d.step===step)
      for(const block of d.message.content) if(block.type==='tool-call') calls.add(block.id);
    if(event.type==='tool/result' && d.turn===active.turn && d.step===step) results.add(d.message.toolCallId);
    if(event.type==='user/message' && sent.has(d.id) && d.role==='user' && d.source?.kind==='user' && proof(d)?.turn===active.turn && proof(d).binding===binding) {
      const flushed=Promise.resolve(ctx.sessions.flush(session)).then(ok=>{
        if(ok) result(d.id,'consumed',event.seq);
      }).catch(()=>{}).finally(()=>flushes.delete(flushed));
      flushes.add(flushed);
    }
    if(event.type!=='tool/result' || d.turn!==active.turn || d.step!==step || !calls.size ||
       ![...calls].every(id=>continuing.has(id) && results.has(id))) return;
    // Session publication forbids reentrant append. The final tool commit returns
    // to an awaited batch before the SDK claims the next step.
    queueMicrotask(()=>{
      if(finished || !stepOpen || active.turn!==d.turn || step!==d.step || active.signal.aborted ||
        active.agent.status!=='running' || ctx.agents.get(sessionId)!==active.agent ||
        existsSync(join(directory,'sealed')) || (pause && existsSync(pause)) ||
        !existsSync(join(directory,'anchor')) || !anchorIds.includes(get(join(directory,'anchor')))) return;
      for(const file of readdirSync(directory).filter(f=>/^\d{10}\.input$/.test(f)).sort()) {
        const input=get(join(directory,file));
        if(input.binding!==binding || input.turn!==active.turn || !validId(input.id) || sent.has(input.id)) continue;
        sent.add(input.id);
        result(input.id,'dispatching');
        try {
          active.agent.steer({id:input.id,role:'user',source:{kind:'user',sonettoGuide:{binding,turn:active.turn}},
            content:[{type:'text',text:input.message}]});
          result(input.id,'sent');
          unlinkSync(join(directory,file));
        } catch { /* The SDK may have persisted the splice. Never resubmit this identity. */ }
      }
    });
  });
  ctx.on('agent/turn-stopping',async({agent,turn})=>{
    if(agent!==active?.agent || turn!==active.turn) return;
    finished=true;
    await Promise.allSettled(flushes);
  });
}
