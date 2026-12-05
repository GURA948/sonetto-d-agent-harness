import * as React from 'react';
import type { TrialClient, ViewState } from './client.js';
import type { DaySchedule } from '../src/timetable.js';
import type { TimedReminder } from '../src/timed-reminders.js';
const statuses: Record<string,string> = {scheduled:'等待提醒',delivered:'已生成站内消息',cancelled:'已取消',paused:'恢复后暂停'};
function Work({title,rows}:{title:string;rows:DaySchedule['todos']}) { return rows.length ? <section><h3>{title}</h3>{rows.map(row=><p key={row.id}>{row.title} · {row.dueDate || '时间未定'}</p>)}</section> : null; }
export function DailySchedule({state,onRetry}:{state:ViewState;onRetry?:()=>Promise<void>}) {
 const day=state.dayAgenda, error=state.errors.timetable;
 const [retrying,setRetrying]=React.useState(false);
 const empty=day?.timetable.status==='available' && !day.timeline.length && !day.todos.length && !day.earlierTodos.length && !day.unscheduledTodos.length;
 async function retry() {
  setRetrying(true);
  try { await onRetry?.(); } finally { setRetrying(false); }
 }
 return <section className="schedule-section class-schedule-section" aria-label="今天的完整安排">
  <div className="section-heading"><h2>今天的安排</h2></div>
  {(retrying || (!day && !error)) && <p role="status">正在读取安排…</p>}
  {error && !retrying && <>
   <p role="alert">{error}{day && ' 已有内容可能过时。'}</p>
   {onRetry && <button type="button" className="text-button" onClick={()=>void retry()}>重试读取今天的安排</button>}
  </>}
  {day && <>
   {empty && <p>今天暂无安排。</p>}
   {day.timeline.length > 0 && <ol className="lesson-list">{day.timeline.map(item=><li className="lesson" key={item.kind==='course'?item.lesson.id:item.reminder.id}><time>{item.time}</time><div><h3>{item.kind==='course'?item.lesson.name:item.reminder.title}</h3><p>{item.kind==='course'?[item.lesson.building,item.lesson.classroom || '教室待补充'].filter(Boolean).join(' · '):`单次提醒 · ${statuses[item.reminder.status]}`}</p></div></li>)}</ol>}
   <Work title="当天待办" rows={day.todos}/><Work title="此前尚未完成" rows={day.earlierTodos}/><Work title="未定日期" rows={day.unscheduledTodos}/>
   {day.timetable.status==='missing' && <p className="missing-text">{day.timetable.message}</p>}
   {day.timetable.status==='available' && <p className="source-note">{day.timetable.version?'已校对合成课表':'合成测试课表'}{day.timetable.version&&` · 版本 ${day.timetable.version}`}</p>}
   {day.limitations.map(text=><p className="source-note" key={text}>{text}</p>)}
  </>}
 </section>;
}
export function AgendaSwitch({state,client}:{state:ViewState;client:TrialClient}) {
 const [mode,setMode]=React.useState<'today'|'week'>('today');
 return <>
  <div className="inline-actions" aria-label="安排范围">
   <button type="button" className="text-button" aria-pressed={mode==='today'} onClick={()=>setMode('today')}>今天</button>
   <button type="button" className="text-button" aria-pressed={mode==='week'} onClick={()=>{setMode('week');void client.loadWeek();}}>本周</button>
  </div>
  {mode==='today' ? <DailySchedule state={state} onRetry={client.refresh}/> : <section aria-label="本周安排">
   {state.loadingWeek && <p role="status">正在读取本周安排…</p>}
   {state.errors.week && !state.loadingWeek && <>
    <p role="alert">{state.errors.week}{state.week && ' 已有内容可能过时。'}</p>
    <button type="button" className="text-button" onClick={()=>void client.loadWeek()}>重试读取本周安排</button>
   </>}
   {state.week?.days.map(day=><section key={day.date}><h3>{day.date}</h3>{day.timeline.map(item=><p key={item.kind==='course'?item.lesson.id:item.reminder.id}>{item.time} · {item.kind==='course'?item.lesson.name:item.reminder.title}</p>)}<Work title="当天待办" rows={day.todos}/>{day.timetable.status==='missing'&&<p>{day.timetable.message}</p>}</section>)}
   {state.week && <><Work title="此前尚未完成" rows={state.week.earlierTodos}/><Work title="未定日期" rows={state.week.unscheduledTodos}/>{state.week.limitations.map(text=><p key={text}>{text}</p>)}</>}
  </section>}
 </>;
}
function EditReminder({row,client,busy,timeZone}:{row:TimedReminder;client:TrialClient;busy:boolean;timeZone:string}) {
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(row.dueAt); const part=(type:string)=>parts.find(p=>p.type===type)?.value;
 const [title,setTitle]=React.useState(row.title),[date,setDate]=React.useState(`${part('year')}-${part('month')}-${part('day')}`),[time,setTime]=React.useState(`${part('hour')}:${part('minute')}`),[review,setReview]=React.useState(false);
 return <details><summary>修改提醒</summary><form onSubmit={e=>{e.preventDefault();setReview(true);}}><label>内容<input value={title} disabled={busy} onChange={e=>{setTitle(e.currentTarget.value);setReview(false);}}/></label><label>日期<input type="date" value={date} disabled={busy} onChange={e=>{setDate(e.currentTarget.value);setReview(false);}}/></label><label>时间<input type="time" value={time} disabled={busy} onChange={e=>{setTime(e.currentTarget.value);setReview(false);}}/></label><button disabled={busy||!title.trim()||!date||!time}>核对修改</button></form>{review&&<div><p>原来：{row.title} · {new Date(row.dueAt).toLocaleString('zh-CN',{timeZone})}</p><p>改为：{title} · {date} {time}（{timeZone}）</p><button disabled={busy} onClick={()=>void client.changeTimedReminder(row,'confirm_update',title,date,time)}>确认修改提醒</button><button disabled={busy} onClick={()=>setReview(false)}>保留原提醒</button></div>}</details>;
}
export function TimedReminders({state,client}:{state:ViewState;client:TrialClient}) {
 const [title,setTitle]=React.useState(''),[date,setDate]=React.useState(''),[time,setTime]=React.useState('');const key=React.useRef('');
 const busy=Boolean(state.mutating)||state.connection!=='ready'||!state.session||state.session.kind==='temporary';
 return <section aria-label="单次定时提醒"><h2>单次定时提醒</h2><p className="source-note">时间按 {state.reminderTimeZone}。延迟送达只补站内，不保证后台实时推送。</p><form className="life-form" onSubmit={async e=>{e.preventDefault();key.current ||= globalThis.crypto?.randomUUID?.()??`reminder-${Date.now()}-${Math.random()}`;if(await client.createTimedReminder(title,date,time,key.current)){setTitle('');setDate('');setTime('');key.current='';}}}><label>提醒内容<input value={title} maxLength={200} disabled={busy} onChange={e=>{setTitle(e.currentTarget.value);key.current='';}}/></label><label>提醒日期<input type="date" value={date} disabled={busy} onChange={e=>{setDate(e.currentTarget.value);key.current='';}}/></label><label>提醒时间<input type="time" value={time} disabled={busy} onChange={e=>{setTime(e.currentTarget.value);key.current='';}}/></label><button className="button-primary" disabled={busy||!title.trim()||!date||!time}>创建提醒</button></form>{state.timedReminders.map(row=><article key={row.id}><h3>{row.title}</h3><p>{new Date(row.dueAt).toLocaleString('zh-CN',{timeZone:state.reminderTimeZone})} · {statuses[row.status]}</p>{row.status==='scheduled'&&<><EditReminder key={row.version} row={row} client={client} busy={busy} timeZone={state.reminderTimeZone}/><button className="text-button" disabled={busy} onClick={()=>void client.changeTimedReminder(row,'cancel')}>取消提醒</button></>}</article>)}</section>;
}
