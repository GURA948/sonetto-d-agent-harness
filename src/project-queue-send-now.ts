import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { isQueueObservation, isQueueUuid, isQueueVersion, priorQueueMutation, queueDeleteDigest, queueMutationClock,
  QueueMutationObservation, recordQueueMutation, type QueueDeleteScope } from './project-queue-delete.js';
import type { QueueStopAttempt } from './project-queue.js';

export const QUEUE_SEND_NOW_OBSERVATION_HEADER='x-sonetto-queue-send-now-observation';
export const queueSendNowNotFound=()=>new AppError('project_queue_send_now_not_found',404);
export const queueSendNowStale=()=>new AppError('project_queue_send_now_stale',409);
const invalid=()=>new AppError('invalid_project_queue_send_now');

type Target={queueItemId:string;expectedQueueVersion:string;expectedItemVersion:string;
  expectedPausedBatchVersion:string|null;expectedForegroundExecutionId:string};
type Key=Target & {observation:string};
type Receipt=Target & {version:1;commandId:string;sessionId:string};
type State='waitingForExit'|'ready'|'promoted'|'held';
type Reason='exitUnverified'|'scopeChanged';
type QueueSendNowRow={commandId:string;sessionId:string;project:string;stopId:string;lease:string;
  launchNonce:string;autoDrain:number;waitUntil:number;state:State;turnId:string|null;reason:Reason|null};

function target(item:unknown,queue:unknown,version:unknown,paused:unknown,foreground:unknown):Target {
  if (!isQueueUuid(item) || !isQueueVersion(queue) || !isQueueVersion(version) ||
      (paused!==null && !isQueueUuid(paused)) || !isQueueUuid(foreground)) throw invalid();
  return {queueItemId:item,expectedQueueVersion:queue,expectedItemVersion:version,
    expectedPausedBatchVersion:paused,expectedForegroundExecutionId:foreground};
}

export function queueSendNowInput(commandId:string,input:unknown):Key {
  if (!isQueueUuid(commandId) || !input || typeof input!=='object' || Array.isArray(input)) throw invalid();
  const {version,queueItemId,expectedQueueVersion,expectedItemVersion,expectedPausedBatchVersion,
    expectedForegroundExecutionId,observation,...extra}=input as Record<string,unknown>;
  if (version!==1 || Object.keys(extra).length || commandId===queueItemId || !isQueueObservation(observation)) throw invalid();
  return {...target(queueItemId,expectedQueueVersion,expectedItemVersion,expectedPausedBatchVersion,
    expectedForegroundExecutionId),observation};
}

const fields=(key:Target)=>[key.queueItemId,key.expectedQueueVersion,key.expectedItemVersion,
  key.expectedPausedBatchVersion,key.expectedForegroundExecutionId];
const receipt=(scope:QueueDeleteScope,commandId:string,key:Target):Receipt=>({version:1,commandId,sessionId:scope.sessionId,
  queueItemId:key.queueItemId,expectedQueueVersion:key.expectedQueueVersion,expectedItemVersion:key.expectedItemVersion,
  expectedPausedBatchVersion:key.expectedPausedBatchVersion,expectedForegroundExecutionId:key.expectedForegroundExecutionId});

export class ProjectQueueSendNow {
  private readonly observations:QueueMutationObservation;

  constructor(private readonly db:DatabaseSync,private readonly now:()=>number=queueMutationClock()) {
    this.observations=new QueueMutationObservation(db,'send-now',now);
  }

  issue(scope:QueueDeleteScope,key:Target) {
    return {queueItemId:key.queueItemId,itemVersion:key.expectedItemVersion,
      pausedBatchVersion:key.expectedPausedBatchVersion,foregroundExecutionId:key.expectedForegroundExecutionId,
      ...this.observations.issue(scope,fields(key))};
  }

  read(scope:QueueDeleteScope,observation:string) {
    const {fields:[item,queue,version,paused,foreground],instance,expiresAt}=this.observations.read(scope,observation,invalid,5);
    return {...target(item,queue,version,paused,foreground),instance,expiresAt};
  }

  verifyNew(scope:QueueDeleteScope,key:Key) {
    const observed=this.read(scope,key.observation);
    if (JSON.stringify(fields(observed))!==JSON.stringify(fields(key))) throw invalid();
    if (!this.observations.canCommit(observed)) throw new AppError('project_queue_send_now_expired',409);
  }

  private fingerprint(scope:QueueDeleteScope,key:Key) {
    return queueDeleteDigest(['send-now-v1',scope.actor,scope.sessionId,scope.project,...fields(key),key.observation]);
  }

  prior(scope:QueueDeleteScope,commandId:string,key?:Key) {
    const prior=priorQueueMutation<Receipt>(this.db,'send-now',scope,commandId,queueSendNowNotFound);
    if (!prior) return;
    if (key && prior.fingerprint!==this.fingerprint(scope,key)) throw new AppError('project_queue_send_now_conflict',409);
    const row=this.db.prepare('SELECT * FROM harness_queue_send_now_commands WHERE commandId=?').get(commandId) as QueueSendNowRow|undefined;
    if (!row) throw queueSendNowNotFound();
    return this.view(prior.receipt,row);
  }

  unsubmitted(scope:QueueDeleteScope,commandId:string,observed:ReturnType<ProjectQueueSendNow['read']>) {
    if (commandId===observed.queueItemId || this.now()<observed.expiresAt) throw queueSendNowNotFound();
    return {...receipt(scope,commandId,observed),disposition:'notApplied' as const,reason:'observationExpired' as const};
  }

  private view(base:Receipt,row:QueueSendNowRow) {
    const expired=row.state==='waitingForExit' && row.waitUntil<=this.now();
    return {...base, disposition:expired?'held' as const:row.state,
      ...(row.turnId ? {turnId:row.turnId} : {}),
      ...(expired ? {reason:'exitUnverified' as const} : row.reason ? {reason:row.reason} : {})};
  }

  active(session:string) {
    return this.db.prepare(`SELECT m.queueItemId FROM harness_queue_send_now_commands s
      JOIN harness_queue_mutation_commands m USING(commandId) WHERE s.sessionId=? AND
      (s.state='ready' OR (s.state='waitingForExit' AND s.waitUntil>?))`).get(session,this.now()) as {queueItemId:string}|undefined;
  }

  ready(project:string) {
    return this.db.prepare(`SELECT s.*,m.queueItemId,m.actor,m.context,m.generation FROM harness_queue_send_now_commands s
      JOIN harness_queue_mutation_commands m USING(commandId) WHERE s.project=? AND s.state='ready' ORDER BY m.rowid`)
      .all(project) as (QueueSendNowRow & {queueItemId:string;actor:string;context:string;generation:string|null})[];
  }

  siblingStop(item:string,stopId:string) {
    return this.db.prepare(`SELECT a.* FROM harness_queue_send_now_commands r
      JOIN harness_queue_mutation_commands c ON c.commandId=r.commandId
      JOIN harness_queue_stop_batches b ON b.stopId=r.stopId AND b.lease=r.lease
      JOIN harness_queue_stop_members m ON m.stopId=b.stopId
      JOIN harness_queue_stop_attempts a ON a.job=b.job AND a.lease=b.lease AND a.launchNonce=r.launchNonce
      WHERE r.stopId=? AND m.commandId=? AND r.autoDrain=1 AND c.queueItemId<>m.commandId`)
      .get(stopId,item) as QueueStopAttempt|undefined;
  }

  record(scope:QueueDeleteScope,commandId:string,key:Key,stopId:string,attempt:QueueStopAttempt,autoDrain:boolean,waitMs:number) {
    const at=this.now(),waitUntil=at+waitMs;
    const state=autoDrain?'waitingForExit':'ready';
    // Slot expiration is a report of missing proof, never an authorization to send.
    this.db.prepare(`UPDATE harness_queue_send_now_commands SET state='held',reason='exitUnverified'
      WHERE sessionId=? AND state='waitingForExit' AND waitUntil<=?`).run(scope.sessionId,at);
    const base=receipt(scope,commandId,key);
    recordQueueMutation(this.db,'send-now',scope,commandId,key.queueItemId,this.fingerprint(scope,key),base,at);
    this.db.prepare(`INSERT INTO harness_queue_send_now_commands
      (commandId,sessionId,project,stopId,lease,launchNonce,autoDrain,waitUntil,state) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(commandId,scope.sessionId,scope.project,stopId,attempt.lease,attempt.launchNonce,Number(autoDrain),waitUntil,state);
    return {...base,disposition:state};
  }

  recordExit(attempt:QueueStopAttempt) {
    this.db.prepare(`UPDATE harness_queue_send_now_commands SET state='ready'
      WHERE sessionId=? AND project=? AND lease=? AND launchNonce=? AND state='waitingForExit' AND waitUntil>?
      AND stopId IN (SELECT stopId FROM harness_queue_stop_batches WHERE job=? AND lease=? AND armed=0)`)
      .run(attempt.sessionId,attempt.project,attempt.lease,attempt.launchNonce,this.now(),attempt.job,attempt.lease);
  }

  held(commandId:string) {
    this.db.prepare("UPDATE harness_queue_send_now_commands SET state='held',reason='scopeChanged' WHERE commandId=? AND state='ready'")
      .run(commandId);
  }

  promoted(commandId:string,turnId:string) {
    if (this.db.prepare("UPDATE harness_queue_send_now_commands SET state='promoted',turnId=? WHERE commandId=? AND state='ready'")
      .run(turnId,commandId).changes!==1) throw queueSendNowStale();
  }
}
