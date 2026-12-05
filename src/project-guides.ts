import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import type { QueueSelection } from './project-queue.js';
import type { StateStore } from './state.js';

const heartbeatLifetime = 10_000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const windowKeys = ['task','job','lease','session','generation','turn'] as const;
type Window = {task:string;job:string;lease:string;session:string;generation:string;turn:number};
type State = 'queued'|'delivering'|'admitted'|'sent'|'consumed'|'rejected'|'unknown';
type Job = {job:string;lease:string;session:string;project:string;instance:string;context:string;
  window:string|null;lastSeen:number;closed:0|1|2};
type Command = {commandId:string;job:string;actor:string;message:string;fingerprint:string;admittedAt:number;state:State;
  attempted:number;proof:'admitted'|'sent'|null;eventSeq:number|null;receiptSequence:number|null};
type Receipt = {commandId:string;sessionId:string;foregroundExecutionId:string;state:State;
  message:string;admittedAt:number;consumedEventSeq?:number;receiptSequence?:number};
type Delivery = Window & {id:string;message:string};
type QueueAdmission = QueueSelection & {admissionOrder:number};

const validId = (value:unknown):value is string => typeof value==='string' && uuid.test(value);
const workerError = () => new AppError('invalid_guide_worker_event',409);
const notFound = () => new AppError('project_guide_not_found',404);

function guideWindow(raw:unknown): Window {
  if (!raw || typeof raw!=='object' || Array.isArray(raw) || Object.keys(raw).length!==windowKeys.length)
    throw workerError();
  const {task,job,lease,session,generation,turn}=raw as Record<string,unknown>;
  if (!validId(task) || !validId(job) || !validId(lease) || !validId(session) || !validId(generation) ||
      typeof turn!=='number' || !Number.isSafeInteger(turn) || turn<1) throw workerError();
  return {task,job,lease,session,generation,turn};
}

export class ProjectGuides {
  private readonly instance=randomUUID();

  constructor(private readonly store:StateStore) {}

  private job(id:string):Job|undefined {
    return this.store.db.prepare('SELECT * FROM harness_guide_jobs WHERE job=?').get(id) as Job|undefined;
  }

  private command(id:string):Command|undefined {
    return this.store.db.prepare('SELECT * FROM harness_guide_commands WHERE commandId=?').get(id) as Command|undefined;
  }

  reserves(session:string,id:string):boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM harness_guide_commands c JOIN harness_guide_jobs j ON j.job=c.job
      WHERE c.commandId=? AND j.session=?`).get(id,session);
  }

  // A job can have at most one eligible launch, including across a restart or transfer.
  claim(job:string, lease:string, session:string, project:string, context:string):boolean {
    if (!validId(lease)) return false;
    return !!this.store.db.prepare(`INSERT OR IGNORE INTO harness_guide_jobs(job,lease,session,project,instance,context,lastSeen)
      VALUES(?,?,?,?,?,?,?)`).run(job,lease,session,project,this.instance,context,Date.now()).changes;
  }

  private current(row:Job, context:string|undefined):boolean {
    return row.closed===0 && row.instance===this.instance && row.context===context &&
      row.lastSeen>=Date.now()-heartbeatLifetime;
  }

  private finish(where:string,...params:(string|number)[]) {
    const closed=this.store.db.prepare(`UPDATE harness_guide_jobs SET closed=1 WHERE closed<>1 AND ${where} RETURNING job`)
      .all(...params);
    for (const row of closed) this.store.db.prepare(`UPDATE harness_guide_commands SET
      state=CASE WHEN state='queued' THEN 'rejected' ELSE 'unknown' END
      WHERE job=? AND state IN ('queued','delivering','admitted','sent')`).run(row.job!);
  }

  close(job:string) { this.finish('job=?',job); }
  closeProject(project:string) { this.finish('project=?',project); }
  expire() { this.finish('instance!=? OR (closed=0 AND lastSeen<?)',this.instance,Date.now()-heartbeatLifetime); }

  // Closure value 1 invalidates the window. Value 2 preserves an exact sealed
  // window until that same execution reports its terminal result.
  private seal(job:string) {
    this.store.db.prepare('UPDATE harness_guide_jobs SET closed=2 WHERE job=? AND closed=0').run(job);
    this.store.db.prepare(`UPDATE harness_guide_commands SET
      state=CASE WHEN state='queued' THEN 'rejected' ELSE 'unknown' END
      WHERE job=? AND state IN ('queued','delivering','admitted','sent') AND NOT EXISTS (
        SELECT 1 FROM harness_guide_queue_admissions a WHERE a.commandId=harness_guide_commands.commandId)`).run(job);
  }

  available(session:string, job:string, context:string|undefined):boolean {
    const row=this.job(job);
    return !!row && row.session===session && !!row.window && this.current(row,context);
  }

  receive(session:string, job:string, lease:string, raw:unknown, context:string|undefined):Delivery[] {
    const row=this.job(job);
    if (!row || row.lease!==lease || row.session!==session) {
      if (raw!==null) throw workerError();
      return [];
    }
    // A sealed window cannot reopen, but its admitted commands can still settle.
    if (row.closed===2 && row.instance===this.instance && row.context===context) return [];
    if (!this.current(row,context)) {
      this.close(job);
      return [];
    }
    if (raw===null) {
      if (row.window) this.seal(job);
      else this.store.db.prepare('UPDATE harness_guide_jobs SET lastSeen=? WHERE job=?').run(Date.now(),job);
      return [];
    }
    const window=guideWindow(raw);
    const serialized=JSON.stringify(window);
    if (window.task!==session || window.job!==job || window.lease!==lease ||
        (row.window!==null && row.window!==serialized)) throw workerError();
    this.store.db.prepare('UPDATE harness_guide_jobs SET window=?,lastSeen=? WHERE job=?')
      .run(serialized,Date.now(),job);
    const ready=this.store.db.prepare(`SELECT commandId,message FROM harness_guide_commands
      WHERE job=? AND state='queued' ORDER BY rowid LIMIT 8`).all(job) as {commandId:string;message:string}[];
    for (const item of ready) this.store.db.prepare("UPDATE harness_guide_commands SET state='delivering',attempted=1 WHERE commandId=?")
      .run(item.commandId);
    return ready.map(item=>({...window,id:item.commandId,message:item.message}));
  }

  private view(row:Job, command:Command, context:string|undefined):Receipt {
    const settling=row.closed===2 && row.instance===this.instance && row.context===context;
    const state=this.current(row,context) || settling ? command.state :
      command.state==='queued' ? 'rejected' :
      ['delivering','admitted','sent'].includes(command.state) ? 'unknown' : command.state;
    return {commandId:command.commandId,sessionId:row.session,foregroundExecutionId:row.job,state,
      message:command.message,admittedAt:command.admittedAt,...(command.eventSeq===null?{}:{consumedEventSeq:command.eventSeq}),
      ...(command.receiptSequence===null?{}:{receiptSequence:command.receiptSequence})};
  }

  receipt(actor:string, session:string, commandId:string, identity:(job:string)=>string|undefined):Receipt {
    const command=this.command(commandId);
    const row=command && this.job(command.job);
    if (!command || !row || command.actor!==actor || row.session!==session) throw notFound();
    return this.view(row,command,identity(row.job));
  }

  visible(actor:string, session:string, jobs:string[], identity:(job:string)=>string|undefined) {
    if (!jobs.length) return {commands:[],truncated:false};
    const rows=this.store.db.prepare(`SELECT c.* FROM harness_guide_commands c
      JOIN harness_guide_jobs j ON j.job=c.job WHERE c.actor=? AND j.session=?
      AND c.job IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM turn_annotations a WHERE a.turnId=c.job AND a.editedAt IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM harness_queue_commands q WHERE q.commandId=c.commandId)
      ORDER BY c.rowid DESC LIMIT 17`)
      .all(actor,session,JSON.stringify(jobs)) as Command[];
    const commands=rows.slice(0,16).reverse().map(command=>this.view(this.job(command.job)!,command,identity(command.job)));
    return {commands,truncated:rows.length>16};
  }

  conversionRevision(actor:string,session:string) {
    return this.store.db.prepare(`SELECT count(*) AS count, max(q.admissionOrder) AS latest FROM harness_queue_commands q
      JOIN harness_guide_queue_admissions a USING(commandId) WHERE q.actor=? AND q.sessionId=?`).get(actor,session);
  }

  submit(actor:string, session:string, commandId:string, job:string, message:string,
    identity:(job:string)=>string|undefined, reserve?:()=>QueueAdmission):Receipt {
    if (!validId(commandId) || !validId(job) || typeof message!=='string' || !message.trim() ||
        message.includes('\0') || Buffer.byteLength(message)>16384) throw new AppError('invalid_project_guide');
    const previous=this.command(commandId);
    const fingerprint=createHash('sha256').update(message).digest('hex');
    if (previous) {
      const receipt=this.receipt(actor,session,commandId,identity);
      if (previous.job!==job || previous.fingerprint!==fingerprint)
        throw new AppError('project_guide_command_conflict',409);
      return receipt;
    }
    if (this.store.messageRequest(session,commandId) ||
        this.store.db.prepare('SELECT 1 FROM harness_queue_commands WHERE commandId=?').get(commandId))
      throw new AppError('project_guide_command_conflict',409);
    const context=identity(job);
    const row=this.job(job);
    if (!row || row.session!==session || !row.window || !this.current(row,context))
      throw new AppError('project_guide_unavailable',409);
    const outstanding=this.store.db.prepare(`SELECT count(*) AS total FROM harness_guide_commands
      WHERE job=? AND state IN ('queued','delivering','admitted','sent','unknown')`).get(job);
    if (Number(outstanding?.total)>=8) throw new AppError('project_guide_queue_full',409);
    const admittedAt=Date.now();
    const admission=reserve?.();
    this.store.db.prepare(`INSERT INTO harness_guide_commands(commandId,job,actor,message,fingerprint,admittedAt,state)
      VALUES(?,?,?,?,?,?,'queued')`).run(commandId,job,actor,message,fingerprint,admittedAt);
    if (admission) this.store.db.prepare(`INSERT INTO harness_guide_queue_admissions(commandId,admissionOrder,context,model,level)
      VALUES(?,?,?,?,?)`).run(commandId,admission.admissionOrder,admission.context,admission.model,admission.level);
    return {commandId,sessionId:session,foregroundExecutionId:job,state:'queued',message,admittedAt};
  }

  provedUndispatched(job:string,lease:string,context:string|undefined) {
    const row=this.job(job);
    if (!row || row.lease!==lease || row.instance!==this.instance || row.context!==context || !row.window ||
        (row.closed!==2 && !this.current(row,context))) return [];
    return this.store.db.prepare(`SELECT c.commandId,c.actor,c.message,c.admittedAt,a.admissionOrder,a.context,a.model,a.level
      FROM harness_guide_commands c JOIN harness_guide_queue_admissions a USING(commandId)
      WHERE c.job=? AND ((c.attempted=0 AND c.state='queued') OR
        (c.attempted=1 AND c.state='admitted' AND c.proof='admitted' AND a.notDispatchedSeq IS NOT NULL))
      ORDER BY a.admissionOrder`).all(job) as (QueueAdmission & Pick<Command,'commandId'|'actor'|'message'|'admittedAt'>)[];
  }

  report(job:string, lease:string, sequence:number, data:Record<string,unknown>, replay:boolean) {
    const w=guideWindow(data.window);
    const {id,eventSeq,state:reported}=data;
    const row=this.job(job);
    const entry=validId(id) ? this.command(id) : undefined;
    if (!row || row.lease!==lease || row.window!==JSON.stringify(w) || !entry || entry.job!==job || !entry.attempted ||
        (reported!=='admitted' && reported!=='sent' && reported!=='consumed' && reported!=='rejected' && reported!=='unknown' && reported!=='notDispatched') ||
        (reported==='consumed' ? typeof eventSeq!=='number' || !Number.isSafeInteger(eventSeq) || eventSeq<0 : eventSeq!==undefined))
      throw workerError();
    if (!replay && this.store.db.prepare('SELECT 1 FROM harness_queue_commands WHERE commandId=?').get(entry.commandId))
      throw workerError();
    if (reported==='notDispatched') {
      const fallback=this.store.db.prepare('SELECT 1 FROM harness_guide_queue_admissions WHERE commandId=?').get(entry.commandId);
      if (fallback) {
        if (replay || row.closed===1 || row.instance!==this.instance) return;
        if (row.closed!==2) throw workerError();
        if (entry.state!=='admitted' || entry.proof!=='admitted') throw workerError();
        this.store.db.prepare(`UPDATE harness_guide_queue_admissions SET notDispatchedSeq=?
          WHERE commandId=? AND notDispatchedSeq IS NULL`).run(sequence,entry.commandId);
        return;
      }
    }
    const state=reported==='notDispatched' ? 'rejected' : reported;
    if (replay) {
      if (state==='consumed' && entry.eventSeq!==eventSeq) throw workerError();
      return;
    }
    if (entry.state==='consumed' || entry.state==='rejected') {
      if (entry.state===state && entry.eventSeq===(eventSeq??null)) return;
      throw workerError();
    }
    const proof=entry.proof;
    if ((state==='consumed' && proof!=='sent') || (state==='sent' && proof===null) ||
        (state==='admitted' && proof==='sent') || (state==='rejected' && proof==='sent')) throw workerError();
    if (state==='consumed' && this.store.db.prepare('SELECT 1 FROM harness_guide_commands WHERE job=? AND eventSeq=?').get(job,eventSeq as number))
      throw workerError();
    const lastProof=state==='admitted' || state==='sent' ? state : proof;
    const next=entry.state==='unknown' && (state==='admitted' || state==='sent') ? 'unknown' : state;
    this.store.db.prepare('UPDATE harness_guide_commands SET state=?,proof=?,eventSeq=?,receiptSequence=? WHERE commandId=?')
      .run(next,lastProof,(eventSeq as number|undefined)??null,state==='consumed'?sequence:null,entry.commandId);
  }
}
