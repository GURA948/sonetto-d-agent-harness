import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers.mjs';
import {TimetableService,daySchedule,timetableTool} from '../dist/timetable.js';
import {MorningBriefingService} from '../dist/briefing.js';
import {TimedReminderService} from '../dist/timed-reminders.js';
import {createLogger} from '../dist/logger.js';
import {WeatherService} from '../dist/weather.js';
const at=Date.parse('2026-11-12T23:30:00Z');
async function setup(t) {const f=await fixture(t,{},()=>at), session=f.store.createSession();const reminders=new TimedReminderService(f.store,'Asia/Shanghai',()=>at);const table=new TimetableService(f.config.timetableFile,'Asia/Shanghai',[],undefined,()=>f.store.life.todos(),()=>reminders.list());return {...f,session,reminders,table};}
function todo(f,title,dueDate){return f.store.life.addTodo({sessionId:f.session.id,title,dueDate,requestKey:title});}
function remind(f,title,time,date='2026-11-13'){return f.reminders.create({sessionId:f.session.id,title,date,time,requestKey:title,decision:'create_once'});}
test('rebuilt week includes exactly local Monday to Sunday and excludes completed/outside week',async t=>{
 const f=await setup(t);todo(f,'虚构周五','2026-11-13');todo(f,'虚构下周','2026-11-16');todo(f,'虚构此前','2026-11-08');todo(f,'虚构未定',null);const done=todo(f,'虚构完成','2026-11-13');f.store.life.setTodo(done.id,'completed',done.version);remind(f,'虚构八点','08:00');
 const week=await f.table.week(at);assert.equal(week.start,'2026-11-09');assert.equal(week.end,'2026-11-15');assert.equal(week.days.length,7);assert.equal(week.days[4].todos[0].title,'虚构周五');assert.equal(week.days[4].reminders[0].title,'虚构八点');assert.equal(week.earlierTodos[0].title,'虚构此前');assert.equal(week.unscheduledTodos[0].title,'虚构未定');assert.ok(!week.message.includes('虚构下周'));assert.ok(!week.message.includes('虚构完成'));
});
test('rebuilt day and tool share sorted course/reminder projection and keep undated tasks separate',async t=>{
 const f=await setup(t);todo(f,'虚构待办','2026-11-13');todo(f,'虚构未定',null);remind(f,'虚构提醒十点','10:00');remind(f,'虚构提醒八点','08:00');
 const day=await f.table.day('today',at);assert.deepEqual(day.timeline.map(r=>r.time),day.timeline.map(r=>r.time).sort());assert.equal(day.todos.length,1);assert.equal(day.unscheduledTodos.length,1);assert.match(day.message,/手机日历尚未接入/);
 const clocked={query:day=>f.table.query(day,at),day:day=>f.table.day(day,at),week:()=>f.table.week(at)};assert.deepEqual(await timetableTool(clocked).execute({day:'agenda_today'},{signal:new AbortController().signal}),day);
 const missing=daySchedule({status:'missing',source:'local_synthetic_timetable',date:'2026-11-13',timeZone:'Asia/Shanghai',reason:'file_unavailable',message:'课程缺项'},f.store.life.todos(),f.reminders.list());assert.match(missing.message,/课程缺项/);assert.match(missing.message,/虚构待办/);
});
test('rebuilt briefing snapshots reminders only once without mutating or creating schedules',async t=>{
 const f=await setup(t);remind(f,'虚构早报九点','09:00');remind(f,'虚构早报八点','08:00');remind(f,'虚构明天','08:00','2026-11-14');
 const svc=new MorningBriefingService(f.config,f.store,f.table,new WeatherService(f.config.weather),createLogger([],()=>{}),[],()=>at);f.cleanup(()=>svc.close());
 const results=await Promise.all([svc.tick(),svc.tick()]);assert.equal(results[0].id,results[1].id);assert.deepEqual(results[0].sources.reminders.items.map(r=>r.title),['虚构早报八点','虚构早报九点']);assert.equal(f.reminders.list().length,3);assert.equal(f.store.briefings().length,1);const old=JSON.stringify(results[0]);const current=f.reminders.list()[0];f.reminders.change(current.id,{version:current.version,decision:'cancel'});assert.equal(JSON.stringify(await svc.tick()),old,'saved daily snapshot is immutable');
});
test('rebuilt briefing refreshes reminder source after other source waits and safely reports failure',async t=>{
 const f=await setup(t),item=remind(f,'虚构待取消','08:00');const side=f.store.createSession({kind:'side'});f.reminders.create({sessionId:side.id,title:'虚构删源提醒',date:'2026-11-13',time:'09:00',requestKey:'deleted-source',decision:'create_once'});let release;const wait=new Promise(r=>release=r);const weather={async forDate(){await wait;return {status:'missing',source:'unavailable',date:'2026-11-13',location:f.config.weather.location,reason:'provider_unavailable',message:'天气缺项'};}};
 const svc=new MorningBriefingService(f.config,f.store,f.table,weather,createLogger([],()=>{}),[],()=>at);f.cleanup(()=>svc.close());const pending=svc.tick();f.reminders.change(item.id,{version:item.version,decision:'cancel'});f.store.db.prepare('UPDATE sessions SET deletedAt=? WHERE id=?').run(at,side.id);release();const result=await pending;assert.equal(result.sources.reminders.items.length,0);assert.match(result.message,/天气缺项/);
 const other=await setup(t);const faulty=new MorningBriefingService(other.config,other.store,other.table,new WeatherService(other.config.weather),createLogger([],()=>{}),[],()=>at,()=>{throw new Error('secret exception');});other.cleanup(()=>faulty.close());const missing=await faulty.tick();assert.equal(missing.sources.reminders.status,'missing');assert.ok(missing.missingSources.some(r=>r.source==='reminders'));assert.ok(!JSON.stringify(missing).includes('secret exception'));
});
