import assert from 'node:assert/strict';
import test from 'node:test';
import {activityFromNotification} from '../harness/workbench/activity.mjs';

test('todo output uses the matching session log receipt for each concurrent tool call',()=>{
  const pending=new Map();
  const emit=(sessionId,type,data)=>activityFromNotification({method:'session.event',params:{sessionId,event:{type,data}}},pending);
  const todos=(content)=>[{content,status:'in_progress'}];
  const start=(session,id,content)=>emit(session,'tool/call',{callId:id,name:'todo_write',arguments:JSON.stringify({todos:todos(content)})});
  const end=(session,id)=>emit(session,'tool/result',{message:{toolCallId:id,content:[{type:'text',text:'count summary'}]}});
  const long='长'.repeat(3200);
  assert.equal(JSON.parse(start('parent','a',long).text).todos[0].content,long);
  start('parent','b',' second ');
  start('child','a',long);
  emit('child','todo/write',{todos:todos(long)});
  emit('parent','todo/write',{todos:todos('second')});
  assert.deepEqual(JSON.parse(end('parent','b').text),{todos:todos('second')});
  assert.equal(end('parent','a').text,'count summary');
  assert.deepEqual(JSON.parse(end('child','a').text),{todos:todos(long)});
  assert.equal(start('parent','c','长'.repeat(100000)).text,'待办列表超出单条活动容量');
});

test('test tool output keeps its truncation evidence through the activity budget',()=>{
  for(const [output,truncated,expected] of [['tiny',false,false],['tiny',true,true],['x'.repeat(851),false,true],
    ['\0'.repeat(850),false,true],['legacy',undefined,undefined]]) {
    const event={method:'session.event',params:{sessionId:'parent',event:{type:'tool/result',data:{
      message:{toolCallId:'test',content:[{type:'text',text:JSON.stringify({exitCode:0,output,truncated})}]}}}}};
    const receipt=activityFromNotification(event,new Map([['parent/test','run_project_test']]));
    assert.equal(JSON.parse(receipt.text).truncated,expected);
    assert.ok(receipt.text.length<=2400);
  }
});
