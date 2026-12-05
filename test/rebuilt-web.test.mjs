import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,request,until} from './helpers.mjs';
import {ConversationService} from '../dist/conversation.js';
import {createLogger} from '../dist/logger.js';
import {DeliveryWorker} from '../dist/delivery.js';
import {apiHandler} from '../dist/server.js';
import {loadTrialClient,openTrialDom,openSecondary} from './p1d-helpers.mjs';
import {TimetableService} from '../dist/timetable.js';
const at=Date.parse('2026-11-13T04:00:00Z');
async function setup(t,now=at){
 const f=await fixture(t,{},()=>now),main=f.store.createSession({kind:'main'}),chat=new ConversationService(f.store,{async close(){}},createLogger([],()=>{}),[]),worker=new DeliveryWorker(f.store.delivery,undefined,()=>now);f.cleanup(()=>chat.close());f.cleanup(()=>worker.close());
 const table=new TimetableService(f.config.timetableFile,'Asia/Shanghai',[],undefined,()=>f.store.life.todos());const clocked={query:day=>table.query(day,now),week:()=>table.week(now)};
 return {...f,main,chat,worker,api:apiHandler(f.config,chat,undefined,clocked,undefined,undefined,worker)};
}
test('reconstructed client locates a notification older than 200 records and invalidates cancelled pinned data',async t=>{
 const f=await setup(t);const data={date:'2026-11-13',timeZone:'Asia/Shanghai',expiryTime:'23:59',kind:'arrival',title:'虚构旧提醒',text:'旧记录',sessionId:f.main.id};
 f.store.delivery.enqueue({...data,stableKey:'old'});await f.worker.tick();const old=f.store.delivery.inbox('sim-classroom')[0];f.store.delivery.acknowledge(old.id,{deviceId:'sim-classroom',decision:'device_confirmed'});
 for(let i=0;i<205;i++)f.store.delivery.enqueue({...data,stableKey:`new-${i}`});
 const Client=await loadTrialClient();const client=new Client(async(path,init={})=>{const r=await request(f.api,init.method,path,init.body);return{ok:r.status<400,status:r.status,json:async()=>r.body};});await client.refresh();
 assert.equal(await client.resolvePhoneReminder(old.id),f.main.id);assert.equal(await client.loadPhoneReminderDelivery(f.main.id,old.id),true);await client.refresh();assert.ok(client.getSnapshot().deliveries.some(row=>row.id===old.id));
 f.store.db.prepare("UPDATE delivery_outbox SET status='cancelled' WHERE id=?").run(old.id);await client.refresh();assert.ok(!client.getSnapshot().deliveries.some(row=>row.id===old.id));
});
test('reconstructed Today and Week render shared schedule while reminder creation remains explicit',async t=>{
 const f=await setup(t);f.store.life.addTodo({sessionId:f.main.id,title:'虚构未定任务',dueDate:null,requestKey:'floating'});
 const dom=await openTrialDom(t,f.api,()=>at);const {document,click}=dom;click(await until(()=>document.querySelector('[data-nav="today"]')));
 await until(()=>document.querySelector('[aria-label="今天的完整安排"]')?.textContent.includes('虚构未定任务'));
 click(Array.from(document.querySelectorAll('button')).find(row=>row.textContent==='本周'));await until(()=>document.querySelector('[aria-label="本周安排"]')?.textContent.includes('2026-11-09'));
 await openSecondary(dom,'todos');await until(()=>document.querySelector('[aria-label="单次定时提醒"]'));assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM timed_reminders').get().n,0);
});
test('schedule distinguishes first-load failure, retry, a valid empty day, and a stale week', async (t) => {
 const emptyDate = Date.parse('2026-11-10T04:00:00Z');
 const f = await setup(t, emptyDate), first = Promise.withResolvers();
 let failDay = true, failWeek = false;
 const unavailable = () => ({ ok: false, status: 503, json: async () => ({ error: 'request_failed' }) });
 const dom = await openTrialDom(t, f.api, () => emptyDate, (window) => {
  const fetch = window.fetch.bind(window);
  window.fetch = async (path, init) => {
   if (path === '/v1/agenda/today' && failDay) { await first.promise; return unavailable(); }
   if (path === '/v1/timetable/week' && failWeek) return unavailable();
   return fetch(path, init);
  };
 });
 const { document, click } = dom;
 const find = (area, name) => Array.from(area.querySelectorAll('button')).find((button) => button.textContent === name);
 click(await until(() => document.querySelector('[data-nav="today"]')));
 const today = await until(() => document.querySelector('.today-view [aria-label="今天的完整安排"]'));
 assert.match(today.querySelector('[role="status"]').textContent, /正在读取/);
 first.resolve();
 const firstError = await until(() => today.querySelector('[role="alert"]'));
 assert.doesNotMatch(firstError.textContent, /过时/);
 assert.ok(!today.querySelector('[role="status"]'));
 failDay = false;
 click(find(today, '重试读取今天的安排'));
 await until(() => today.textContent.includes('今天暂无安排。'));
 assert.ok(!today.querySelector('[role="alert"]'));
 click(find(document, '本周'));
 await until(() => document.querySelector('[aria-label="本周安排"]')?.textContent.includes('2026-11-09'));
 click(find(document, '今天'));
 failWeek = true;
 click(find(document, '本周'));
 const staleWeek = await until(() => { const page = document.querySelector('[aria-label="本周安排"]'); return page?.querySelector('[role="alert"]') && page; });
 assert.match(staleWeek.querySelector('[role="alert"]').textContent, /可能过时/);
 assert.match(staleWeek.textContent, /2026-11-09/);
 assert.ok(!staleWeek.querySelector('[role="status"]'));
 failWeek = false;
 click(find(staleWeek, '重试读取本周安排'));
 await until(() => !staleWeek.querySelector('[role="alert"]') && !staleWeek.querySelector('[role="status"]'));
});
test('late side-chat creation cannot pull navigation away from the goals page',async t=>{
 const f=await setup(t),captured=Promise.withResolvers(),release=Promise.withResolvers();let held=false;
 const dom=await openTrialDom(t,f.api,()=>at,w=>{const fetch=w.fetch.bind(w);w.fetch=async(path,init={})=>{const response=await fetch(path,init);if(!held&&path==='/v1/sessions'&&init.method==='POST'&&JSON.parse(init.body).kind==='side'){held=true;captured.resolve();await release.promise;}return response;};});
 const {document,click}=dom;await until(()=>document.querySelector('.suggestions button')&&!document.querySelector('.suggestions button').disabled);click(document.querySelector('[data-nav="sessions"]'));
 const form=(await until(()=>document.querySelector('#side-title'))).closest('form');const event=document.createEvent('Event');event.initEvent('submit',true,true);form.dispatchEvent(event);await captured.promise;
 click(document.querySelector('[data-nav="development"]'));await until(()=>document.querySelector('[data-nav="development"]').getAttribute('aria-current')==='page');release.resolve();
 await until(()=>dom.calls.some(call=>call.path.startsWith('/v1/sync')));await new Promise(resolve=>setTimeout(resolve,150));
 assert.equal(document.querySelector('[data-nav="development"]').getAttribute('aria-current'),'page');
});
