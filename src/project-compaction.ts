import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { QueueMutationObservation, isQueueObservation, priorQueueMutation, queueDeleteDigest, queueMutationClock,
  recordQueueMutation, type QueueDeleteScope } from './project-queue-delete.js';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const digest=/^[0-9a-f]{64}$/;
const pendingMs=30_000;
const runMs=330_000;
const isId=(value:unknown): value is string=>typeof value==='string' && uuid.test(value);
const isDigest=(value:unknown): value is string=>typeof value==='string' && digest.test(value);
const isSeq=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
export const compactionNotFound=()=>new AppError('project_compaction_not_found',404);
const stale=()=>new AppError('project_compaction_stale',409);

export type CompactionScope={actor:string;sessionId:string;project:string;context:string};
export type CompactionIntent=CompactionScope & {sourceTurnId:string;affinity:string;generation:string|null;
  nativeVersion:string;modelVersion:string;model:string|null;level:string|null;preset:string};
type State='pending'|'running'|'applied'|'noop'|'unknown'|'notDispatched';
export type NativeCompactAnchor={sourceTurnId:string;nativeSessionId:string};
type Saved=CompactionIntent & {commandId:string;observation:string;instance:string;state:State;queued:number;
  nativeSessionId:string|null;selectedStop:string|null;stopRequested:number;
  admittedAt:number;claimedAt:number|null;completedAt:number|null;lease:string|null;launchNonce:string|null;
  isolated:number;proof:string|null};

export function compactionObservation(input:unknown) {
  if (!input || typeof input!=='object' || Array.isArray(input)) throw new AppError('invalid_project_compaction');
  const {version,observation,...extra}=input as Record<string,unknown>;
  if (version!==1 || !isDigest(observation) || Object.keys(extra).length) throw new AppError('invalid_project_compaction');
  return observation;
}

function nativeProof(commandId:string,value:unknown) {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new AppError('invalid_compaction_worker_proof');
  const {version,commandId:id,sessionId,sdkCommandId,outcome,commandSeq,doneSeq,compactionId,summarySeq,replacementSeq,endSeq,...extra}
    =value as Record<string,unknown>;
  if (version!==1 || id!==commandId || !isId(sessionId) || typeof sdkCommandId!=='string' ||
      !/^cmd-[a-zA-Z0-9-]{1,90}$/.test(sdkCommandId) || !isSeq(commandSeq) || !isSeq(doneSeq) ||
      commandSeq>=doneSeq || Object.keys(extra).length) throw new AppError('invalid_compaction_worker_proof');
  const proof={version,commandId,sessionId,sdkCommandId,commandSeq,doneSeq};
  if (outcome==='noop' && [compactionId,summarySeq,replacementSeq,endSeq].every(item=>item===undefined))
    return {...proof,outcome};
  if (outcome!=='applied' || !isId(compactionId) || !isSeq(summarySeq) || !isSeq(replacementSeq) ||
      !isSeq(endSeq) || !(commandSeq<summarySeq && summarySeq<replacementSeq && replacementSeq<endSeq && endSeq<doneSeq))
    throw new AppError('invalid_compaction_worker_proof');
  return {...proof,outcome,compactionId,summarySeq,replacementSeq,endSeq};
}

export class ProjectCompaction {
  private readonly instance=randomUUID();
  private readonly secret=randomBytes(32);
  constructor(private readonly db:DatabaseSync) {}

  observation(intent:CompactionIntent) {
    return createHmac('sha256',this.secret).update(JSON.stringify(intent)).digest('hex');
  }
  presence(project:string,affinity:string,generation:string|null,version:unknown,model:unknown,level:unknown,queueVersion:unknown) {
    if (version===1 && typeof model==='string' && /^[^\x00-\x20\x7f]{1,160}$/.test(model) &&
        (level===undefined || typeof level==='string' && /^(off|minimal|low|medium|high|xhigh|max)$/.test(level)))
      this.db.prepare(`INSERT INTO harness_compaction_workers(project,affinity,generation,lastSeen,model,level,queueVersion) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(project,affinity) DO UPDATE SET generation=excluded.generation,lastSeen=excluded.lastSeen,
        model=excluded.model,level=excluded.level,queueVersion=excluded.queueVersion
        WHERE excluded.generation IS NOT harness_compaction_workers.generation
          OR excluded.model IS NOT harness_compaction_workers.model OR excluded.level IS NOT harness_compaction_workers.level
          OR excluded.queueVersion IS NOT harness_compaction_workers.queueVersion
          OR excluded.lastSeen-harness_compaction_workers.lastSeen>=2000`)
        .run(project,affinity,generation,Date.now(),model,level??null,queueVersion===1?1:null);
    else this.db.prepare('DELETE FROM harness_compaction_workers WHERE project=? AND affinity=?').run(project,affinity);
  }
  route(project:string,affinity:string,generation:string|null,requireReady:boolean,queued=false) {
    return this.db.prepare(`SELECT model,level FROM harness_compaction_workers WHERE project=? AND affinity=?
      AND generation IS ? AND (?=0 OR lastSeen>?) AND (?=0 OR queueVersion=1)`)
      .get(project,affinity,generation,Number(requireReady),Date.now()-pendingMs,Number(queued)) as {model:string;level:string|null}|undefined;
  }
  private read(commandId:string) {
    return this.db.prepare('SELECT * FROM harness_compaction_commands WHERE commandId=?').get(commandId) as Saved|undefined;
  }
  reserves(commandId:string) {
    return !!this.read(commandId);
  }
  private currentPending(row:Saved) {
    return row.queued===1 || row.instance===this.instance && row.admittedAt>Date.now()-pendingMs;
  }
  private view(row:Saved) {
    let state=row.state;
    if (state==='pending' && !this.currentPending(row)) state='notDispatched';
    if (state==='running' && (row.instance!==this.instance || (row.claimedAt??0)<=Date.now()-runMs)) state='unknown';
    return {version:1 as const,commandId:row.commandId,sessionId:row.sessionId,sourceTurnId:row.sourceTurnId,state,
      ...(row.completedAt===null?{}:{completedAt:row.completedAt})};
  }
  blocked(session:string) {
    return !!this.db.prepare(`SELECT 1 FROM harness_compaction_commands WHERE sessionId=? AND
      state IN ('running','unknown') AND isolated=0`).get(session);
  }
  pending(session:string) {
    return !!this.db.prepare(`SELECT 1 FROM harness_compaction_commands WHERE sessionId=? AND
      queued=0 AND state='pending' AND instance=? AND admittedAt>?`).get(session,this.instance,Date.now()-pendingMs);
  }
  uncertainAt(session:string,source:string) {
    return !!this.db.prepare(`SELECT 1 FROM harness_compaction_commands WHERE sessionId=? AND sourceTurnId=?
      AND state='unknown'`).get(session,source);
  }
  prior(scope:CompactionScope,commandId:string) {
    const row=this.read(commandId);
    if (row && (row.actor!==scope.actor || row.sessionId!==scope.sessionId || row.project!==scope.project)) throw compactionNotFound();
    return row;
  }
  receipt(scope:CompactionScope,commandId:string,visible:(source:string)=>boolean,observation?:string) {
    const row=this.prior(scope,commandId);
    if (!row || row.queued || !visible(row.sourceTurnId)) throw compactionNotFound();
    if (observation!==undefined && row.observation!==observation) throw new AppError('project_compaction_conflict',409);
    return this.view(row);
  }
  recent(scope:CompactionScope,visible:(source:string)=>boolean) {
    return (this.db.prepare(`SELECT * FROM harness_compaction_commands WHERE sessionId=? AND actor=? AND project=?
      AND queued=0 ORDER BY admittedAt DESC,rowid DESC LIMIT 16`).all(scope.sessionId,scope.actor,scope.project) as Saved[])
      .filter(row=>visible(row.sourceTurnId)).map(row=>this.view(row));
  }
  admit(intent:CompactionIntent,commandId:string,observation:string) {
    if (this.observation(intent)!==observation || this.pending(intent.sessionId) || this.blocked(intent.sessionId)) throw stale();
    this.db.prepare(`INSERT INTO harness_compaction_commands
      (commandId,actor,sessionId,project,context,sourceTurnId,affinity,generation,nativeVersion,modelVersion,
      model,level,preset,observation,instance,state,admittedAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`).run(commandId,intent.actor,intent.sessionId,intent.project,
      intent.context,intent.sourceTurnId,intent.affinity,intent.generation,intent.nativeVersion,intent.modelVersion,
      intent.model,intent.level,intent.preset,observation,this.instance,Date.now());
    return this.view(this.read(commandId)!);
  }
  claim(project:string,affinity:string,generation:string|null,lease:string,eligible:(session:string)=>CompactionIntent|undefined) {
    const rows=this.db.prepare(`SELECT * FROM harness_compaction_commands WHERE project=? AND affinity=? AND generation IS ?
      AND queued=0 AND state='pending' AND instance=? ORDER BY admittedAt,rowid`).all(project,affinity,generation,this.instance) as Saved[];
    for (const row of rows) {
      const current=this.currentPending(row) && eligible(row.sessionId);
      if (!current || this.observation(current)!==row.observation) {
        this.db.prepare("UPDATE harness_compaction_commands SET state='notDispatched',completedAt=? WHERE commandId=?")
          .run(Date.now(),row.commandId);
        continue;
      }
      const launchNonce=randomUUID();
      this.db.prepare("UPDATE harness_compaction_commands SET state='running',lease=?,launchNonce=?,claimedAt=? WHERE commandId=?")
        .run(lease,launchNonce,Date.now(),row.commandId);
      return {version:1 as const,commandId:row.commandId,sessionId:row.sessionId,launchNonce,affinity,
        context:{session:row.sessionId,job:row.commandId,version:row.nativeVersion,previousJob:row.sourceTurnId,
          requirePrevious:true as const,peerHistory:[]},agentPreset:row.preset,model:row.model,reasoningLevel:row.level};
    }
  }
  admitQueued(intent:CompactionIntent,commandId:string,observation:string) {
    this.db.prepare(`INSERT INTO harness_compaction_commands
      (commandId,actor,sessionId,project,context,sourceTurnId,affinity,generation,nativeVersion,modelVersion,
      model,level,preset,observation,instance,state,admittedAt,queued)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,1)`).run(commandId,intent.actor,intent.sessionId,intent.project,
      intent.context,intent.sourceTurnId,intent.affinity,intent.generation,intent.nativeVersion,intent.modelVersion,
      intent.model,intent.level,intent.preset,observation,this.instance,Date.now());
  }
  queued(scope:CompactionScope,commandId:string) {
    const row=this.read(commandId);
    if (row?.queued===1 && row.sessionId===scope.sessionId && row.actor===scope.actor && row.project===scope.project) return row;
  }
  queuedBusy(session:string) {
    return !!this.db.prepare(`SELECT 1 FROM harness_compaction_commands c JOIN harness_queue_commands q USING(commandId)
      WHERE c.sessionId=? AND c.queued=1 AND (c.state IN ('running','unknown') OR (c.state='pending' AND q.state IN ('queued','held')))`)
      .get(session);
  }
  queuedPending(session:string) {
    return !!this.db.prepare(`SELECT 1 FROM harness_compaction_commands c JOIN harness_queue_commands q USING(commandId)
      WHERE c.sessionId=? AND c.queued=1 AND c.state='pending' AND q.state IN ('queued','held')`).get(session);
  }
  activeQueued(session:string) {
    return this.db.prepare(`SELECT * FROM harness_compaction_commands WHERE sessionId=? AND queued=1
      AND state IN ('running','unknown') AND isolated=0`).get(session) as Saved|undefined;
  }
  selected(project:string) {
    return this.db.prepare(`SELECT * FROM harness_compaction_commands WHERE project=? AND queued=1
      AND state='pending' AND selectedStop IS NOT NULL ORDER BY admittedAt,rowid`).all(project) as Saved[];
  }
  selectedIn(session:string) {
    return !!this.db.prepare(`SELECT 1 FROM harness_compaction_commands WHERE sessionId=? AND queued=1
      AND state='pending' AND selectedStop IS NOT NULL`).get(session);
  }
  select(row:Saved,stopId:string) {
    if (this.db.prepare(`UPDATE harness_compaction_commands SET selectedStop=? WHERE commandId=? AND queued=1
      AND state='pending' AND selectedStop IS NULL`).run(stopId,row.commandId).changes!==1)
      throw new AppError('project_queue_compact_stale',409);
  }
  abandon(row:Saved) {
    if (this.db.prepare(`UPDATE harness_compaction_commands SET state='notDispatched',completedAt=?
      WHERE commandId=? AND queued=1 AND state='pending'`).run(Date.now(),row.commandId).changes===1)
      this.db.prepare(`UPDATE harness_queue_commands SET state='deleted' WHERE commandId=? AND kind='compact'
        AND state IN ('queued','held')`).run(row.commandId);
  }
  queuedState(row:Saved) {
    const state=this.view(row).state;
    return row.stopRequested && state==='running'?'stopping' as const:state;
  }
  startQueued(row:Saved,anchor:NativeCompactAnchor,lease:string) {
    const launchNonce=randomUUID();
    if (this.db.prepare(`UPDATE harness_compaction_commands SET state='running',sourceTurnId=?,nativeSessionId=?,
      lease=?,launchNonce=?,claimedAt=?,instance=? WHERE commandId=? AND state='pending'`)
      .run(anchor.sourceTurnId,anchor.nativeSessionId,lease,launchNonce,Date.now(),this.instance,row.commandId).changes!==1)
      throw new AppError('project_queue_compact_stale',409);
    return {version:1 as const,commandId:row.commandId,sessionId:row.sessionId,affinity:row.affinity,launchNonce,
      context:{session:row.sessionId,job:row.commandId,version:row.nativeVersion,previousJob:anchor.sourceTurnId,
        expectedNativeSessionId:anchor.nativeSessionId,requirePrevious:true as const,peerHistory:[]},
      agentPreset:row.preset,model:row.model,reasoningLevel:row.level,queueVersion:1 as const};
  }
  successful(scope:CompactionScope,commandId?:string) {
    return this.db.prepare(`SELECT * FROM harness_compaction_commands WHERE sessionId=? AND actor=? AND project=?
      AND context=? AND queued=1 AND state IN ('applied','noop') AND (? IS NULL OR commandId=?)
      ORDER BY claimedAt DESC,rowid DESC LIMIT 1`)
      .get(scope.sessionId,scope.actor,scope.project,scope.context,commandId??null,commandId??null) as Saved|undefined;
  }
  requestStop(row:Saved) {
    return this.db.prepare(`UPDATE harness_compaction_commands SET stopRequested=1 WHERE commandId=?
      AND queued=1 AND state='running' AND stopRequested=0`).run(row.commandId).changes===1;
  }
  workerStop(commandId:string,worker:unknown,nonce:unknown) {
    const row=this.read(commandId);
    if (!row?.queued || row.lease!==worker || row.launchNonce!==nonce || row.state!=='running')
      throw compactionNotFound();
    return {stop:row.stopRequested===1};
  }
  finish(commandId:string,data:Record<string,unknown>,current:(row:Saved)=>boolean,holdTail:(session:string)=>void) {
    const {version,sessionId,launchNonce,worker,generation,affinity,isolated,proof,...extra}=data;
    if (version!==1 || !isId(sessionId) || !isId(launchNonce) || !isId(worker) || !isDigest(affinity) ||
        (generation!==null && !isId(generation)) || typeof isolated!=='boolean' || Object.keys(extra).length ||
        (proof!==undefined && !isolated)) throw new AppError('invalid_compaction_worker_proof');
    const row=this.read(commandId);
    if (!row || row.sessionId!==sessionId || row.lease!==worker || row.launchNonce!==launchNonce ||
        row.generation!==generation || row.affinity!==affinity) throw compactionNotFound();
    const native=proof===undefined ? undefined : nativeProof(commandId,proof);
    const encoded=native===undefined ? null : JSON.stringify(native);
    if (row.isolated) {
      if (!isolated || row.proof!==encoded) throw new AppError('project_compaction_conflict',409);
      return {accepted:true as const};
    }
    if (row.state!=='running' && row.state!=='unknown') throw compactionNotFound();
    const state=native && !row.stopRequested && this.view(row).state==='running' &&
      (!row.queued || native.sessionId===row.nativeSessionId) && current(row) ? native.outcome : 'unknown';
    this.db.prepare('UPDATE harness_compaction_commands SET state=?,isolated=?,proof=?,completedAt=? WHERE commandId=?')
      .run(state,Number(isolated),encoded,isolated?Date.now():null,commandId);
    if (row.queued && state==='unknown') holdTail(row.sessionId);
    return {accepted:true as const};
  }
}

export const QUEUE_COMPACT_HEADER='x-sonetto-queue-compact-observation';
export const queueCompactNotFound=()=>new AppError('project_queue_compact_not_found',404);
export const queueCompactStale=()=>new AppError('project_queue_compact_stale',409);
type CompactOperation='enqueue'|'promote';
type CompactMutation={operation:CompactOperation;queueItemId:string;admissionTargetId:string};
export function queueCompactInput(value:unknown) {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new AppError('invalid_project_queue_compact');
  const {version,operation,queueItemId,observation,...extra}=value as Record<string,unknown>;
  if (version!==1 || (operation!=='enqueue' && operation!=='promote') || !isQueueObservation(observation) ||
    (operation==='enqueue' ? queueItemId!==undefined : !isId(queueItemId)) || Object.keys(extra).length)
    throw new AppError('invalid_project_queue_compact');
  return {operation,queueItemId:queueItemId as string|undefined,observation};
}
export class QueueCompactAuthority {
  private readonly now=queueMutationClock();
  private readonly observations:QueueMutationObservation;
  constructor(private readonly db:DatabaseSync) { this.observations=new QueueMutationObservation(db,'compact',this.now); }
  issue(scope:QueueDeleteScope,fields:readonly unknown[]) { return this.observations.issue(scope,fields); }
  private read(scope:QueueDeleteScope,observation:string) {
    return this.observations.read(scope,observation,()=>new AppError('invalid_project_queue_compact'),10);
  }
  verify(scope:QueueDeleteScope,observation:string,fields:readonly unknown[]) {
    const signed=this.read(scope,observation);
    if (!this.observations.canCommit(signed) || JSON.stringify(fields)!==JSON.stringify(signed.fields)) throw queueCompactStale();
  }
  prior(scope:QueueDeleteScope,id:string,observation?:string) {
    const existing=priorQueueMutation<CompactMutation>(this.db,'compact',scope,id,queueCompactNotFound);
    if (existing && observation!==undefined && existing.fingerprint!==queueDeleteDigest([id,observation]))
      throw new AppError('project_queue_compact_conflict',409);
    return existing?.receipt;
  }
  absent(scope:QueueDeleteScope,observation?:string) {
    if (!observation || this.now()<this.read(scope,observation).expiresAt) throw queueCompactNotFound();
  }
  record(scope:QueueDeleteScope,id:string,observation:string,receipt:CompactMutation) {
    recordQueueMutation(this.db,'compact',scope,id,receipt.queueItemId,queueDeleteDigest([id,observation]),receipt,Date.now());
    return receipt;
  }
}
