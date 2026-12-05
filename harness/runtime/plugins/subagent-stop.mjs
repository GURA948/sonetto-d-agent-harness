import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadSdkPackage } from '../sdk-packages.mjs';

const {carrierKeyOf}=await loadSdkPackage('dsh-scope');
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const identity=['parentSessionId','parentTurnStartSeq','childSessionId','runId','childTurn','childTurnStartSeq'];
export const name='project-subagent-stop';
export const inject=['agents','sessions','subagents'];

export function apply(ctx,{directory,nonce,parentSessionId,pause}) {
  const children=new Map(),used=new Set();
  let parentTurn,mailboxActive=true;
  const observe=event=>{
    if (!mailboxActive) return;
    try { appendFileSync(join(directory,'events.jsonl'),JSON.stringify(event)+'\n'); }
    catch { mailboxActive=false; }
  };
  ctx.on('subagent/start',function(info) {
    const parent=carrierKeyOf(this),agent=ctx.agents.get(info.id);
    if (info.local && parent?.session.id===parentSessionId && agent?.session.header.parentSession===parentSessionId)
      children.set(info.id,{parent,agent,runId:info.runId});
  });
  ctx.on('subagent/end',function(info) {
    const child=children.get(info.id);
    if (!child || child.runId!==info.runId || child.parent!==carrierKeyOf(this)) return;
    children.delete(info.id);
    if (child.last) observe({type:'released',...child.last,aborted:info.stopReason==='aborted'});
  });
  ctx.on('session/event',(session,event)=>{
    if (event.type!=='turn/start' && event.type!=='turn/end') return;
    const start=event.type==='turn/start';
    if (session.id===parentSessionId) {
      if (start) parentTurn={session,turn:event.data.turn,seq:event.seq};
      else if (parentTurn?.session===session && parentTurn.turn===event.data.turn) {
        observe({type:'endedParent',parentSessionId,parentTurnStartSeq:parentTurn.seq});
        parentTurn=undefined;
      }
      return;
    }
    const child=children.get(session.id);
    if (child?.agent.session!==session) return;
    if (start && parentTurn?.session===child.parent.session) {
      const scope={parentSessionId,parentTurnStartSeq:parentTurn.seq,childSessionId:session.id,runId:child.runId,
        childTurn:event.data.turn,childTurnStartSeq:event.seq};
      child.active=child.last=scope;
      observe({type:'started',...scope});
    } else if (!start && child.active?.childTurn===event.data.turn) {
      const scope=child.active;
      child.active=undefined;
      const reason=event.data.reason;
      observe({type:'ended',...scope,endSeq:event.seq,userAbort:reason?.kind==='aborted' && reason.reason?.kind==='user'});
    }
  });

  const poll=setInterval(()=>{
    if (!mailboxActive || pause && existsSync(pause)) return;
    // The directory and nonce belong to one immutable worker lease and SDK launch.
    let entries;
    try { entries=readdirSync(directory); } catch { mailboxActive=false;return; }
    for (const file of entries) {
      const [commandId,stage]=file.split('.');
      if (file!==commandId+'.'+stage || !uuid.test(commandId) || !['offer','permit'].includes(stage) || used.has(file)) continue;
      used.add(file);
      let input;
      try { input=JSON.parse(readFileSync(join(directory,file),'utf8')); } catch { mailboxActive=false;return; }
      if (input.commandId!==commandId || input.stage!==stage || input.nonce!==nonce || input.parentSessionId!==parentSessionId) continue;
      const child=children.get(input.childSessionId);
      const exact=child?.active && identity.every(key=>child.active[key]===input[key]) &&
        child.agent.session.header.parentSession===parentSessionId && ctx.agents.get(child.agent.id)===child.agent &&
        parentTurn?.session===child.parent.session && parentTurn.seq===input.parentTurnStartSeq &&
        ctx.agents.get(child.parent.id)===child.parent && Number.isSafeInteger(input.expiresAt) && input.expiresAt>=Date.now();
      const target=Object.fromEntries(identity.map(key=>[key,input[key]]));
      if (stage==='offer' && exact) {
        observe({type:'ready',commandId,...target});
        continue;
      }
      let issued=false;
      if (stage==='permit' && exact && used.has(commandId+'.offer')) {
        try {
          ctx.subagents.interrupt(child.agent.session.id,{kind:'user',parentSessionId});
          issued=true;
        } catch { /* Only the explicit SDK result can confirm completion. */ }
      }
      observe({type:'signal',commandId,issued,...target});
    }
  },50);
  poll.unref();
  ctx.effect(()=>()=>clearInterval(poll));
}
