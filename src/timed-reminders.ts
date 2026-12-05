import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
import { shortText } from './life-state.js';
import { addCalendarDays, isCalendarDate, isClockTime, localCalendar } from './calendar.js';
import { slashCommand } from './slash-command.js';
export interface TimedReminder { id: string; sessionId: string; title: string; dueAt: number; timeZone: string; version: string; status: 'scheduled'|'delivered'|'cancelled'|'paused'; requestKey: string; sourceTurnId: string|null; createdAt: number; updatedAt: number; messageId: string|null }
/** Resolve a wall clock once; DST gaps/overlaps require a less ambiguous choice. */
export function reminderInstant(date: unknown,time: unknown,timeZone: string): number {
 if(!isCalendarDate(date)||!isClockTime(time)) throw new AppError('invalid_reminder_time');
 const nominal=Date.parse(`${date}T${time}:00Z`), matches:number[]=[];
 for(let offset=-14*60;offset<=14*60;offset+=15){const at=nominal+offset*60000,local=localCalendar(at,timeZone);if(local.date===date&&local.time===time) matches.push(at);}
 if(matches.length!==1) throw new AppError('ambiguous_reminder_time');return matches[0]!;
}
export function timedReminderRequest(text:string,date:string){const command=slashCommand(text);if(!command||command.name!=='alarm')return undefined;const match=/^(今天|明天|\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/u.exec(command.rest);if(!match)return undefined;return {date:match[1]==='今天'?date:match[1]==='明天'?addCalendarDays(date,1):match[1]!,time:match[2]!,title:match[3]!};}
export class TimedReminderService {
 private timer:NodeJS.Timeout|undefined;
 constructor(readonly store:StateStore,readonly timeZone='Asia/Shanghai',private readonly now=Date.now){}
 list():TimedReminder[]{return (this.store.db.prepare('SELECT r.* FROM timed_reminders r JOIN sessions s ON s.id=r.sessionId WHERE s.deletedAt IS NULL ORDER BY r.dueAt,r.createdAt').all() as unknown as TimedReminder[]).map(row=>({...row,title:this.store.life.protectedText(row.title)}));}
 defaultDate(){return localCalendar(this.now(),this.timeZone).date;}
 create(raw:unknown):TimedReminder {const v=strictFields(raw,['sessionId','title','date','time','requestKey','sourceTurnId','decision']);return this.store.atomic(()=>{
  const sessionId=shortText(v.sessionId),session=this.store.session(sessionId);if(session.kind==='temporary')throw new AppError('temporary_reminder_forbidden');
  if(v.decision!=='create_once')throw new AppError('reminder_confirmation_required');
  const requestKey=shortText(v.requestKey,200),title=this.store.life.protectedText(shortText(v.title,300)),dueAt=reminderInstant(v.date,v.time,this.timeZone);
  const old=this.list().find(r=>r.sessionId===sessionId&&r.requestKey===requestKey);if(old){if(old.title!==title||old.dueAt!==dueAt)throw new AppError('reminder_key_conflict',409);return old;}
  if(dueAt<=this.now())throw new AppError('reminder_time_passed');
  const sourceTurnId=v.sourceTurnId===undefined?null:shortText(v.sourceTurnId);if(sourceTurnId&&this.store.turn(sourceTurnId).sessionId!==sessionId)throw new AppError('invalid_reminder_source');
  const at=this.now(),row:TimedReminder={id:randomUUID(),sessionId,title,dueAt,timeZone:this.timeZone,version:randomUUID(),status:'scheduled',requestKey,sourceTurnId,createdAt:at,updatedAt:at,messageId:null};
  this.store.db.prepare('INSERT INTO timed_reminders VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(row.id,row.sessionId,row.title,row.dueAt,row.timeZone,row.version,row.status,row.requestKey,row.sourceTurnId,row.createdAt,row.updatedAt,row.messageId);return row;
 });}
 change(id:string,raw:unknown):TimedReminder {const v=strictFields(raw,['version','decision','title','date','time']);return this.store.atomic(()=>{const old=this.list().find(r=>r.id===id);if(!old)throw new AppError('reminder_not_found',404);if(old.version!==v.version||old.status!=='scheduled')throw new AppError('reminder_stale',409);if(!['cancel','confirm_update'].includes(String(v.decision)))throw new AppError('reminder_confirmation_required');
 const title=v.decision==='cancel'?old.title:this.store.life.protectedText(shortText(v.title,300)),dueAt=v.decision==='cancel'?old.dueAt:reminderInstant(v.date,v.time,this.timeZone);if(v.decision!=='cancel'&&dueAt<=this.now())throw new AppError('reminder_time_passed');
 this.store.db.prepare('UPDATE timed_reminders SET title=?,dueAt=?,version=?,status=?,updatedAt=? WHERE id=?').run(title,dueAt,randomUUID(),v.decision==='cancel'?'cancelled':'scheduled',this.now(),id);return this.list().find(r=>r.id===id)!;});}
 tick(){if((this.store.db.prepare("SELECT payload FROM recovery_settings WHERE key='paused'").get() as {payload:string}|undefined)?.payload==='true')return;
 this.store.atomic(()=>{for(const row of this.list().filter(r=>r.status==='scheduled'&&r.dueAt<=this.now())){const local=localCalendar(row.dueAt,row.timeZone);const message=this.store.delivery.enqueue({stableKey:`timed:${row.id}:${row.version}`,sessionId:row.sessionId,kind:'reminder',reminderId:row.id,title:row.title,text:`提醒：${row.title}`,date:local.date,timeZone:row.timeZone,expiryTime:'23:59',dueAt:row.dueAt});this.store.db.prepare("UPDATE timed_reminders SET status='delivered',messageId=?,updatedAt=? WHERE id=?").run(message.id,this.now(),row.id);}});
 }
 start(){this.tick();this.timer=setInterval(()=>{try{this.tick();}catch{/* Retry next tick, no sensitive diagnostics. */}},1000);this.timer.unref();}
 close(){if(this.timer)clearInterval(this.timer);this.timer=undefined;}
 execute(raw:unknown,sessionId:string){const v=strictFields(raw,['action']);if(!['request','list'].includes(String(v.action)))throw new AppError('invalid_reminder_input');const turn=this.store.activeTurn(sessionId);if(!turn||turn.status!=='running')throw new AppError('no_active_turn',409);this.store.life.assertCurrent(turn.id);if(v.action==='list')return {reminders:this.list(),message:this.list().map(r=>`${r.title} · ${r.status}`).join('\n')||'还没有单次定时提醒。'};const request=timedReminderRequest(turn.message,this.defaultDate());if(!request)return {message:'请发送 /alarm 日期 HH:mm 内容，例如「/alarm 明天 08:00 带虚构材料」。尚未创建提醒。'};const reminder=this.create({...request,sessionId,sourceTurnId:turn.id,requestKey:`turn:${turn.id}`,decision:'create_once'});return {reminder,message:`已创建单次提醒：${request.date} ${request.time}，${reminder.title}。修改或取消请到待办页确认；当前仅模拟通知。`};}
}
export function timedReminderTool(service:TimedReminderService,conversationId:(id:string)=>string|undefined=id=>id):ToolDefinition{return {name:'muse_timed_reminder',description:'仅按当前用户明确的日期、HH:mm 与提醒内容创建单次提醒。缺项先询问，不从资料自动创建。list 查看；修改取消引导待办页确认。',parameters:{type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:['request','list']}}},output:{schema:{type:'object'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},async execute(args,exec){exec.signal.throwIfAborted();const id=exec.agent&&conversationId(exec.agent.session.id);if(!id)throw new AppError('no_active_session');try{return service.execute(args,id);}catch(error){return {error:error instanceof AppError?error.code:'reminder_request_failed',message:'未能创建或读取提醒，请核对日期、时间和内容；没有执行新的提醒安排。'};}}};}
