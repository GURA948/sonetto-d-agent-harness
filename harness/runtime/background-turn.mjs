import { dshChatOutcome } from '../../dist/dsh-chat-events.js';

export async function runBackgroundTurn(client, sessionId, prompt, observe, timeoutMs=300000, live, images = []) {
  const subscription=client.subscribeSessionTree(sessionId);
  const timer=setTimeout(()=>subscription.close(),timeoutMs);
  const pending=new Set();
  const jobs=new Set();
  const submitted=new Map();
  const activeInputs=[];
  let submitting=Promise.resolve(), stopped, backgroundWake=false;
  let admitted=false, events=[], result;
  try {
    const messageId=await client.prompt(sessionId,[{type:'text',text:prompt},...images]);
    live?.anchor?.(messageId);
    stopped=live?.listen(({id,message,images:attachments=[]})=>{
      submitting=submitting.then(async()=>{
        try {
          submitted.set(await client.prompt(sessionId,[{type:'text',text:message},...attachments]),id);
        } catch {
          live.reply({input:id,text:'无法确认这条消息是否送达。系统不会重复发送。',failed:true});
        }
      });
    });
    while(true) {
      const notification=await subscription.next();
      timer.refresh();
      const {method,params}=notification;
      const event=method==='session.event' && params.sessionId===sessionId ? params.event : undefined;
      if (!admitted) {
        admitted=event?.type==='agent/inbox/spliced' && event.data?.inserted?.some(item=>item.id===messageId);
        if (!admitted) continue;
      }
      const inputReply = event?.type==='assistant/message' && activeInputs.length>0 && !backgroundWake;
      observe(inputReply ? {...notification,inputReply:true} : notification);
      if (method==='subagent.started' && params.parentSessionId===sessionId) {
        pending.add(params.childSessionId);
      } else if (event) {
        if (event.type==='turn/start') events=[];
        events.push(event);
        if (event.type==='user/message' && event.data?.source?.kind==='user' && live) {
          await submitting;
          const id=event.data.id;
          if (submitted.has(id)) {
            activeInputs.push(submitted.get(id));
            submitted.delete(id);
          }
        }
        if (event.type==='turn/end') {
          const outcome=dshChatOutcome({events});
          const answered=activeInputs.splice(0);
          for (const input of answered) live.reply({input,
            text:outcome.text?.slice(0,4500) || '原会话没有生成这条消息的回复。',failed:outcome.status!=='completed'});
          if (!result || !answered.length || backgroundWake || outcome.reason==='aborted') result=outcome;
          backgroundWake=false;
        }
        if (event.type==='job/registered' && event.data?.kind==='project-test') jobs.add(event.data.jobId);
        if (event.type==='job/settled') jobs.delete(event.data?.jobId);
        const source=event.type==='user/message' ? event.data?.source : undefined;
        if (source && source.kind!=='user') backgroundWake=true;
        if (source?.kind==='subagent-settled') pending.delete(source.senderSessionId);
        if (source?.kind==='agent-message' && pending.has(source.senderSessionId))
          observe({method:'project.backgroundMessage',params:{sessionId,childId:source.senderSessionId}});
      } else if (method==='session.status' && params.sessionId===sessionId && params.status==='idle' && result) {
        if (result.reason==='aborted') return result;
        if (!pending.size&&!jobs.size) {
          await submitting;
          if (!submitted.size && !activeInputs.length && (!live || await live.seal())) return result;
        } else observe({method:'project.backgroundIdle',params:{sessionId,pending:pending.size+jobs.size}});
      }
    }
  } finally {
    clearTimeout(timer);
    stopped?.();
    subscription.close();
  }
}
