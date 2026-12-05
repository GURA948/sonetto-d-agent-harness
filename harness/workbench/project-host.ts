// Legacy Host entry: the business definition now lives in the app-server project gateway.
// This module only re-exports it for fused-project-host plus the child subscription helper.
import { V4_WIRE_PROTOCOL_VERSION, type ConversationTopicWireCandidate } from '@zcode/shared/zcode-protocol-v4';
import { openProjectHost } from 'fused-project-gateway';

export { openProjectHost };

export function createFusedChildSubscriptions(host:Awaited<ReturnType<typeof openProjectHost>>,
  publish:(frame:ConversationTopicWireCandidate)=>void,signal:AbortSignal) {
  const subscriptions=new Map<string,()=>void>();
  signal.addEventListener('abort',()=>{for(const stop of subscriptions.values()) stop();subscriptions.clear();},{once:true});
  return {
    async subscribe(session:string) {
      const load=host.childSnapshot(session);
      const initial=await load();
      if(signal.aborted) throw Error('Project workbench closed.');
      let ordinal=0,lastSeq=-1, active=true,busy=false;
      function deliver(state:typeof initial) {
        if(!active || lastSeq===state.snapshot.seq) return;
        lastSeq=state.snapshot.seq;
        const order=++ordinal;
        publish({wireVersion:V4_WIRE_PROTOCOL_VERSION,kind:'complete',deliveryKind:order===1?'initial':'online',
          logicalFrameId:initial.ack.subscriptionId+':'+order,logicalFrameOrdinal:order,topic:state.frame.topic,
          subscriptionId:initial.ack.subscriptionId,frame:state.frame});
      }
      const timer=setInterval(async ()=>{
        if(busy) return;
        busy=true;
        try { deliver(await load()); } catch { /* Retain the last child view until the service returns. */ }
        finally { busy=false; }
      },750);
      subscriptions.set(initial.ack.subscriptionId,()=>{active=false;clearInterval(timer);});
      deliver(initial);
      return {ack:initial.ack};
    },
    unsubscribe(subscriptionId:string) {
      const stop=subscriptions.get(subscriptionId);
      if(!stop) return false;
      stop();
      subscriptions.delete(subscriptionId);
      return true;
    },
  };
}
