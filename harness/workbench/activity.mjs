import { expandAssistantStream } from '@deepseek-ai/dsh-llm';

const deepSeekWorkbenchModels=new Set(['deepseek-v4-flash','deepseek-v4.1-flash','deepseek-v4-pro']);
const reasoningTextBudget=64*1024;

export function hasWorkbenchReasoning(model) {
  return deepSeekWorkbenchModels.has(model);
}

// H accepts a 256 KiB JSON event. Reserve 1 KiB for the worker/turn envelope.
export function receiptModelText(text, budget=255*1024) {
  if (Buffer.byteLength(JSON.stringify(text))<=budget) return text;
  let end=0,bytes=2;
  for (const point of text) {
    bytes+=Buffer.byteLength(JSON.stringify(point))-2;
    if (bytes>budget) break;
    end+=point.length;
  }
  return text.slice(0,end);
}

function collectReasoning(reasoning, {chunk,time}) {
  if (chunk.type==='block-start' && chunk.blockType==='reasoning') {
    reasoning.startedAt ??= time;
    reasoning.endedAt=undefined;
  } else if (chunk.type==='reasoning-delta') {
    reasoning.startedAt ??= time;
    if (reasoning.text.length < reasoningTextBudget) reasoning.text+=chunk.text;
  } else if (chunk.type==='block-end' && chunk.block.type==='reasoning') {
    reasoning.endedAt=time;
  }
}

function reasoningReceipt({text,startedAt,endedAt}) {
  return {text:receiptModelText(text,reasoningTextBudget),startedAt,endedAt};
}

// 现有 DeepSeek OpenAI 兼容路由的可展示文本来自适配器的 reasoning-delta。
// 只读取该文本流，不读取 block-end 正文、签名或供应商回放元数据。
export function modelPhaseObserver({displayReasoning=false,displayText=false}={}) {
  const active=new WeakMap();
  return ({agent,frame})=>{
    const model=active.get(agent);
    if (model && frame.revision<=model.revision) return;
    if (frame.type==='start') {
      active.set(agent,{attempt:frame.attemptId,id:agent.session.id+'/model/'+frame.turn+'/'+frame.step,
        revision:frame.revision,phase:'generating',reasoning:{text:''},
        textId:agent.session.id+'/answer/'+frame.turn+'/'+frame.step,text:'',textBytes:2,block:undefined});
      return;
    }
    if (!model || frame.attemptId!==model.attempt) return;
    model.revision=frame.revision;
    if (frame.type==='end') {
      model.attempt=undefined;
      if (displayText && model.text && frame.outcome?.eventType!=='assistant/message')
        return {kind:'assistantDraft',id:model.textId,text:model.text,failed:true};
      return;
    }
    if (frame.type!=='chunk') return;
    if (displayText && frame.chunk.type==='text-delta') {
      const {chunk}=frame;
      if (!chunk.text || model.full) return;
      const separator=model.block!==undefined && model.block!==chunk.index ? '\n\n' : '';
      const delta=separator+chunk.text;
      const remaining=255*1024-model.textBytes;
      const bytes=Buffer.byteLength(JSON.stringify(delta))-2;
      model.full=bytes>remaining;
      model.text+=model.full ? receiptModelText(delta,remaining+2) : delta;
      model.textBytes+=Math.min(remaining,bytes);
      model.block=chunk.index;
      return {kind:'assistantDraft',id:model.textId,text:model.text,eventTime:frame.time};
    }
    if (displayReasoning) {
      const previousEnd=model.reasoning.endedAt;
      collectReasoning(model.reasoning,frame);
      const changed=frame.chunk.type==='reasoning-delta' &&
        (model.publishedAt===undefined || frame.time-model.publishedAt>=80);
      const finished=frame.chunk.type==='block-end' && model.reasoning.endedAt!==previousEnd;
      if ((changed || finished) && model.reasoning.text.trim()) {
        model.publishedAt=frame.time;
        return {kind:'modelReasoning',id:model.id,eventTime:frame.time,reasoning:reasoningReceipt(model.reasoning)};
      }
    }
    if (frame.chunk.type!=='block-start') return;
    const phase=frame.chunk.blockType==='reasoning'?'thinking':'generating';
    if (phase===model.phase) return;
    model.phase=phase;
    return {kind:'modelPhase',id:model.id,phase,eventTime:frame.time};
  };
}

// The SDK's settled event carries the exact same deltas and recovers the final
// prefix if a live update was throttled or reached H after the settlement.
function settledReasoning(stream) {
  if (!Array.isArray(stream) || !stream.some(run=>run.type==='reasoning-chunks')) return;
  const reasoning={text:''};
  try {
    for (const frame of expandAssistantStream(stream)) collectReasoning(reasoning,frame);
  } catch { return; }
  if (reasoning.text.trim()) return reasoningReceipt(reasoning);
}

export function activityFromNotification({method, params}, toolNames, modelInfo) {
  if (method !== 'session.event' || typeof params.sessionId !== 'string') return;
  const {sessionId, event} = params;
  const data = event?.data;
  if (!data) return;
  const timing = Number.isSafeInteger(event.time) && event.time>=0 ? {eventTime:event.time} : {};
  const modelId = sessionId+'/model/'+data.turn+'/'+data.step;
  if (event.type==='step/start') return {kind:'modelStart',id:modelId,...timing,
    ...(modelInfo?.provider ? {provider:modelInfo.provider} : {}), ...(modelInfo?.model ? {model:modelInfo.model} : {})};
  if (event.type==='todo/write' && Array.isArray(data.todos)) {
    const snapshot=JSON.stringify({todos:data.todos});
    for (const call of toolNames.values()) {
      if (call?.sessionId===sessionId && call.expected===snapshot && !call.snapshot) {
        call.snapshot=snapshot;
        break;
      }
    }
    return;
  }
  if (event.type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
    const id = sessionId+'/'+data.callId;
    const name = data.name === 'exit_plan_mode' ? 'ExitPlanMode' : data.name;
    toolNames.set(id,name);
    let argumentText = String(data.arguments ?? '');
    if (data.name === 'muse_phone') {
      try {
        const input = JSON.parse(argumentText);
        if (input.action === 'input.guarded_node_text') argumentText = '申请替换手机输入框内容';
      } catch { argumentText = ''; }
    }
    if (name==='todo_write') {
      // Keep the complete tool JSON, or an explicit omission if the event cannot fit H's envelope.
      const text=Buffer.byteLength(JSON.stringify(argumentText))<=255*1024 ? argumentText : '待办列表超出单条活动容量';
      try {
        const expected=JSON.parse(text).todos.map(({content,status})=>({content:content.trim(),status}));
        toolNames.set(id,{name,sessionId,expected:JSON.stringify({todos:expected})});
      } catch { /* Invalid tool input still has an ordinary error receipt. */ }
      return {kind:'toolStart',id,name,text};
    }
    return {kind:'toolStart', id, name, text:argumentText.slice(0,name==='ExitPlanMode' ? 26000 : 1800)};
  }
  if (event.type === 'tool/result' && typeof data.message?.toolCallId === 'string') {
    const {message,error} = data;
    const id = sessionId+'/'+message.toolCallId;
    const call = toolNames.get(id);
    const name = typeof call==='string' ? call : call?.name;
    if (!name) return;
    toolNames.delete(id);
    let output = Array.isArray(message.content)
      ? message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n')
      : '';
    if (name==='todo_write' && !message.isError && call.snapshot) {
      return {kind:'toolEnd',id,failed:false,text:call.snapshot};
    }
    if (name === 'muse_phone' && !message.isError) {
      try {
        const screen = JSON.parse(output);
        if (screen?.snapshotVersion === 2 && screen.redactSensitive === false) output = '已读取任务虚拟屏';
      } catch { /* Keep the existing activity format for other phone results. */ }
    }
    // Reads are already visible through their path and range. Keep file contents on the executor.
    if (name === 'read_project_lines' && !message.isError) {
      try {
        const read = JSON.parse(output);
        output = read.file + ' · 已读取 ' + read.text.split('\n').filter(Boolean).length + ' 行';
      } catch { output = '已读取文件'; }
    }
    let failed=message.isError===true;
    if (name==='run_project_test' && !failed) {
      try {
        const test=JSON.parse(output);
        if (Number.isInteger(test.exitCode)) {
          failed=test.exitCode!==0;
          let tail=test.output.slice(-850);
          // Escaped control characters may exceed the event budget even after clipping characters.
          while (JSON.stringify(tail).length>2300) tail=tail.slice(Math.ceil(tail.length/4));
          output=JSON.stringify({exitCode:test.exitCode,output:tail,
            ...(test.truncated===true || tail.length<test.output.length ? {truncated:true} :
              test.truncated===false ? {truncated:false} : {})});
        }
      } catch { /* Preserve errors from unstructured tool output. */ }
    }
    return {kind:'toolEnd', id, failed,text:(error?.reason || output).slice(0,name==='ExitPlanMode' ? 26000 : 2400),
      ...(name==='create_project_file' && !failed && !error ? {createdFileResult:true} : {})};
  }
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
    const chunks = (data.stream ?? []).filter(chunk=>chunk.type==='reasoning-chunks');
    const source = data.message?.source;
    const reasoning=hasWorkbenchReasoning(modelInfo?.model) ? settledReasoning(data.stream) : undefined;
    return {kind:'modelEnd',id:modelId,...timing,reasoned:chunks.length>0,
      ...(reasoning ? {reasoning} : {}),
      ...(source?.provider ? {provider:source.provider} : {}), ...(source?.model ? {model:source.model} : {}),
      ...(data.usage && typeof data.usage==='object' ? {usage:data.usage} : {}),
      failed:event.type==='assistant/attempt' || data.interrupted===true};
  }
}

export function assistantTextFromNotification({method,params}) {
  const event=params?.event;
  if(method!=='session.event' || event?.type!=='assistant/message' || event.surfaceOp!=='append') return;
  const blocks=event.data?.message?.content;
  if(!Array.isArray(blocks)) return;
  const text=blocks.filter(block=>block.type==='text' && typeof block.text==='string').map(block=>block.text).join('\n\n');
  if(text.trim()) return {kind:'assistantText',id:Number.isSafeInteger(event.data.turn) && Number.isSafeInteger(event.data.step)
    ? params.sessionId+'/answer/'+event.data.turn+'/'+event.data.step : params.sessionId+'/text/'+event.seq,text:receiptModelText(text),
    failed:event.data.interrupted===true};
}
