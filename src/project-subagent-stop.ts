import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { admissionUuid } from './project-admission.js';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

const launches='harness_subagent_stop_launches', executions='harness_subagent_stop_executions', commands='harness_subagent_stop_commands';
export const subagentStopTables=[launches,executions,commands] as const;
const unavailable=()=>new AppError('subagent_stop_invalid');
const isId=(value:unknown):value is string=>typeof value==='string' && admissionUuid.test(value);
const sequence=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
type Scope={parentSessionId:string;parentTurnStartSeq:number;childSessionId:string;runId:string;childTurn:number;childTurnStartSeq:number};
type Execution=Scope&{id:string;job:string;launch:string;active:number;turnEnd:string|null;residencyEnded:number};
type Launch={job:string;session:string;lease:string;nonce:string;permissionRevision:number;lastSeen:number};
type Command={actor:string;session:string;commandId:string;taskId:string;executionId:string;job:string|null;launch:string|null;
  disposition:'accepted'|'stale';outcome:'pending'|'offered'|'ready'|'authorized'|'signalIssued'|'stopped'|'stale'|'unknown';offerUntil:number|null};
const scopeKeys=['parentSessionId','parentTurnStartSeq','childSessionId','runId','childTurn','childTurnStartSeq'] as const;

export function initializeSubagentStopSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${launches}(job TEXT PRIMARY KEY NOT NULL,session TEXT NOT NULL,lease TEXT NOT NULL,
    nonce TEXT NOT NULL UNIQUE,permissionRevision INTEGER NOT NULL,lastSeen INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ${executions}(id TEXT PRIMARY KEY NOT NULL,job TEXT NOT NULL,launch TEXT NOT NULL,
    parentSessionId TEXT NOT NULL,parentTurnStartSeq INTEGER NOT NULL,childSessionId TEXT NOT NULL,
    runId TEXT NOT NULL,childTurn INTEGER NOT NULL,childTurnStartSeq INTEGER NOT NULL,
    active INTEGER NOT NULL,turnEnd TEXT,residencyEnded INTEGER NOT NULL DEFAULT 0,
    UNIQUE(job,launch,parentSessionId,parentTurnStartSeq,childSessionId,runId,childTurn,childTurnStartSeq));
  CREATE INDEX IF NOT EXISTS subagent_stop_active ON ${executions}(job,launch,active);
  CREATE INDEX IF NOT EXISTS subagent_stop_child ON ${executions}(job,childSessionId);
  CREATE TABLE IF NOT EXISTS ${commands}(commandId TEXT PRIMARY KEY NOT NULL,actor TEXT NOT NULL,
    session TEXT NOT NULL,taskId TEXT NOT NULL,executionId TEXT NOT NULL,job TEXT,launch TEXT,
    disposition TEXT NOT NULL,outcome TEXT NOT NULL,offerUntil INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS subagent_stop_once ON ${commands}(executionId) WHERE disposition='accepted';`);
}

function scope(value:Record<string,unknown>):Scope {
  const {parentSessionId,parentTurnStartSeq,childSessionId,runId,childTurn,childTurnStartSeq}=value;
  if (!isId(parentSessionId) || !isId(childSessionId) || parentSessionId===childSessionId || !isId(runId) ||
      !sequence(parentTurnStartSeq) || !sequence(childTurnStartSeq) || !sequence(childTurn) || !childTurn) throw unavailable();
  return {parentSessionId,parentTurnStartSeq,childSessionId,runId,childTurn,childTurnStartSeq};
}
function scopeArgs(value:Scope) { return scopeKeys.map(key=>value[key]); }
function record(value:unknown):Record<string,unknown> {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw unavailable();
  return value as Record<string,unknown>;
}
const awaitingPermit=['offered','ready','authorized'];
const unsettled=['pending',...awaitingPermit,'signalIssued'];
const desired=(row:Command)=>({commandId:row.commandId,sessionId:row.session,taskId:row.taskId,executionId:row.executionId,
  disposition:row.disposition,outcome:awaitingPermit.includes(row.outcome) ? 'pending' : row.outcome});

export class ProjectSubagentStop {
  constructor(private store:StateStore) {}

  arm(job:string,session:string,lease:string,fresh:boolean) {
    const earlier=this.launch(job);
    if (!fresh) return earlier?.lease===lease ? earlier.nonce : undefined;
    const nonce=randomUUID();
    this.store.db.prepare(`INSERT OR REPLACE INTO ${launches} VALUES(?,?,?,?,?,?)`)
      .run(job,session,lease,nonce,this.store.permissions.revision(),0);
    return nonce;
  }
  private launch(job:string) {
    return this.store.db.prepare(`SELECT * FROM ${launches} WHERE job=?`).get(job) as Launch|undefined;
  }
  private execution(id:string) {
    return this.store.db.prepare(`SELECT * FROM ${executions} WHERE id=?`).get(id) as Execution|undefined;
  }
  private command(id:string) {
    return this.store.db.prepare(`SELECT * FROM ${commands} WHERE commandId=?`).get(id) as Command|undefined;
  }
  private live(armed:Launch|undefined,nonce:string) {
    if (!armed || armed.nonce!==nonce || armed.permissionRevision!==this.store.permissions.revision() ||
        armed.lastSeen<Date.now()-8500) return false;
    return !!this.store.db.prepare(`SELECT 1 FROM harness_jobs j JOIN turns t ON t.id=j.id JOIN sessions s ON s.id=t.sessionId
      WHERE j.id=? AND j.lease=? AND t.sessionId=? AND t.status='running' AND s.deletedAt IS NULL AND s.archived=0
      AND NOT EXISTS (SELECT 1 FROM harness_paused_projects p WHERE p.project=j.project)
      AND NOT EXISTS (SELECT 1 FROM turn_annotations a WHERE a.turnId=t.id AND (a.deletedAt IS NOT NULL OR a.editedAt IS NOT NULL))`)
      .get(armed.job,armed.lease,armed.session);
  }

  controls(job:string,session:string) {
    const armed=this.launch(job);
    if (!armed || armed.session!==session || !this.live(armed,armed.nonce)) return [];
    return this.store.db.prepare(`SELECT e.id AS executionId,e.childSessionId AS taskId FROM ${executions} e
      WHERE e.job=? AND e.launch=? AND e.active=1 AND NOT EXISTS
        (SELECT 1 FROM ${commands} c WHERE c.executionId=e.id AND c.disposition='accepted')`).all(job,armed.nonce);
  }

  receipt(actor:string,session:string,commandId:string) {
    const row=this.command(commandId);
    if (!row || row.session!==session || row.actor!==actor) throw new AppError('subagent_stop_not_found',404);
    if ((awaitingPermit.includes(row.outcome) && (row.offerUntil??0)<Date.now()) ||
        (row.job && row.launch && unsettled.includes(row.outcome) && !this.live(this.launch(row.job),row.launch)))
      return desired({...row,outcome:'unknown'});
    return desired(row);
  }

  request(actor:string,session:string,commandId:string,value:Record<string,unknown>) {
    const {taskId,executionId}=value;
    if (!isId(taskId) || !isId(executionId) || Object.keys(value).length!==2) throw unavailable();
    return this.store.atomic(()=>{
      const prior=this.command(commandId);
      if (prior) {
        if (prior.actor!==actor || prior.session!==session) throw new AppError('subagent_stop_not_found',404);
        if (prior.taskId!==taskId || prior.executionId!==executionId) throw new AppError('subagent_stop_request_conflict',409);
        return this.receipt(actor,session,commandId);
      }
      const target=this.execution(executionId);
      const armed=target && this.launch(target.job);
      const admitted=target?.childSessionId===taskId && target.active===1 && armed?.session===session &&
        this.live(armed,target.launch) && !this.store.db.prepare(`SELECT 1 FROM ${commands} WHERE executionId=? AND disposition='accepted'`).get(executionId);
      const row:Command={commandId,actor,session,taskId,executionId,job:admitted ? target.job : null,launch:admitted ? target.launch : null,
        disposition:admitted?'accepted':'stale',outcome:admitted?'pending':'stale',offerUntil:null};
      this.store.db.prepare(`INSERT INTO ${commands}(commandId,actor,session,taskId,executionId,job,launch,disposition,outcome) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(row.commandId,row.actor,row.session,row.taskId,row.executionId,row.job,row.launch,row.disposition,row.outcome);
      return desired(row);
    });
  }

  pulse(job:string,lease:string,raw:unknown,allowStop:boolean) {
    const data=record(raw);
    const armed=this.launch(job);
    if (!armed || armed.lease!==lease || armed.nonce!==data.nonce ||
        !Array.isArray(data.events) || data.events.length>128) return [];
    const permitted=armed.permissionRevision===this.store.permissions.revision();
    // Revocation closes future authorization. This exact lease may still report
    // what already happened for a command the SDK actually received.
    for (const value of data.events) {
      const event=record(value);
      if (permitted || ['ended','released','endedParent','signal'].includes(String(event.type))) this.observe(armed,event);
    }
    if (!permitted) return [];
    const now=Date.now();
    this.store.db.prepare(`UPDATE ${launches} SET lastSeen=? WHERE job=?`).run(now,job);
    if (!allowStop || !this.live({...armed,lastSeen:now},armed.nonce)) return [];
    const unsent=this.store.db.prepare(`SELECT c.commandId,c.executionId,c.outcome FROM ${commands} c JOIN ${executions} e ON e.id=c.executionId
      WHERE c.job=? AND c.launch=? AND e.active=1 AND (c.outcome='pending' OR (c.outcome='ready' AND c.offerUntil>=?))
      ORDER BY c.rowid LIMIT 8`).all(job,armed.nonce,now);
    return unsent.map(row=>{
      const target=this.execution(String(row.executionId))!;
      // Only the SDK process that observed the full live scope may return ready. This
      // second, single-use authorization checks permission and lease again after ready.
      const permit=row.outcome==='ready';
      const expiresAt=now+(permit ? 1200 : 4500);
      this.store.db.prepare(`UPDATE ${commands} SET outcome=?,offerUntil=? WHERE commandId=?`)
        .run(permit?'authorized':'offered',expiresAt,row.commandId!);
      const {parentSessionId,parentTurnStartSeq,childSessionId,runId,childTurn,childTurnStartSeq}=target;
      return {nonce:armed.nonce,commandId:row.commandId,expiresAt,stage:permit?'permit':'offer',parentSessionId,parentTurnStartSeq,
        childSessionId,runId,childTurn,childTurnStartSeq};
    });
  }

  private observe(armed:Launch,event:Record<string,unknown>) {
    if (event.type==='endedParent') {
      if (!isId(event.parentSessionId) || !sequence(event.parentTurnStartSeq)) throw unavailable();
      this.store.db.prepare(`UPDATE ${executions} SET active=0 WHERE job=? AND launch=? AND parentSessionId=? AND parentTurnStartSeq=?`)
        .run(armed.job,armed.nonce,event.parentSessionId,event.parentTurnStartSeq);
      return;
    }
    const target=scope(event);
    const args=[armed.job,armed.nonce,...scopeArgs(target)];
    const current=this.store.db.prepare(`SELECT * FROM ${executions} WHERE job=? AND launch=? AND parentSessionId=? AND parentTurnStartSeq=?
      AND childSessionId=? AND runId=? AND childTurn=? AND childTurnStartSeq=?`).get(...args) as Execution|undefined;
    if (event.type==='started') {
      if (current || this.store.db.prepare(`SELECT 1 FROM ${executions} WHERE job=? AND launch=? AND childSessionId=? AND childTurnStartSeq>=?`)
        .get(armed.job,armed.nonce,target.childSessionId,target.childTurnStartSeq)) return;
      this.store.db.prepare(`UPDATE ${executions} SET active=0 WHERE job=? AND launch=? AND childSessionId=?`)
        .run(armed.job,armed.nonce,target.childSessionId);
      this.store.db.prepare(`INSERT INTO ${executions}
        (id,job,launch,parentSessionId,parentTurnStartSeq,childSessionId,runId,childTurn,childTurnStartSeq,active)
        VALUES(?,?,?,?,?,?,?,?,?,1)`).run(randomUUID(),...args);
      return;
    }
    if (!current) return;
    if (event.type==='ended') {
      if (!sequence(event.endSeq) || event.endSeq<=target.childTurnStartSeq || typeof event.userAbort!=='boolean') throw unavailable();
      this.store.db.prepare(`UPDATE ${executions} SET active=0,turnEnd=coalesce(turnEnd,?) WHERE id=?`)
        .run(event.userAbort ? 'aborted/user':'ended',current.id);
    } else if (event.type==='released') {
      if (typeof event.aborted!=='boolean') throw unavailable();
      this.store.db.prepare(`UPDATE ${executions} SET active=0,residencyEnded=max(residencyEnded,?) WHERE id=?`)
        .run(event.aborted ? 2 : 1,current.id);
    } else if (event.type==='ready' && isId(event.commandId)) {
      if (current.active===1) this.store.db.prepare(`UPDATE ${commands} SET outcome='ready'
        WHERE commandId=? AND executionId=? AND job=? AND launch=? AND outcome='offered' AND offerUntil>=?`)
        .run(event.commandId,current.id,armed.job,armed.nonce,Date.now());
    } else if (event.type==='signal' && isId(event.commandId) && typeof event.issued==='boolean') {
      this.store.db.prepare(`UPDATE ${commands} SET outcome=? WHERE commandId=? AND executionId=? AND job=? AND launch=?
        AND (outcome='authorized' OR (?=0 AND outcome IN ('offered','ready')))`)
        .run(event.issued?'signalIssued':'stale',event.commandId,current.id,armed.job,armed.nonce,Number(event.issued));
    } else throw unavailable();
    const ended=this.execution(current.id)!;
    if (ended.turnEnd==='aborted/user' && ended.residencyEnded===2) {
      this.store.db.prepare(`UPDATE ${commands} SET outcome='stopped' WHERE executionId=? AND outcome='signalIssued'`).run(ended.id);
    } else if (ended.turnEnd && ended.residencyEnded) {
      this.store.db.prepare(`UPDATE ${commands} SET outcome='stale' WHERE executionId=? AND outcome='pending'`).run(ended.id);
    }
  }

  stoppedChildren(job:string) {
    return this.store.db.prepare(`SELECT e.childSessionId FROM ${executions} e WHERE e.job=?
      AND e.turnEnd='aborted/user' AND e.residencyEnded=2 AND NOT EXISTS (SELECT 1 FROM ${executions} newer
        WHERE newer.job=e.job AND newer.childSessionId=e.childSessionId AND newer.rowid>e.rowid)`).all(job)
      .map(row=>String(row.childSessionId));
  }
}
