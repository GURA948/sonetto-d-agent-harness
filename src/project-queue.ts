import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import { queueDeleteDigest, queueDeleteNotFound, type QueueDeleteScope } from './project-queue-delete.js';
import type { StateStore } from './state.js';

type QueueState = 'queued'|'promoted'|'held'|'deleted';
export type QueueSelection = {context:string;model:string|null;level:string|null};
type QueueInput = QueueSelection & {commandId:string;actor:string;sessionId:string;project:string;
  foregroundExecutionId:string;message:string;admittedAt:number;admissionOrder:number};
export type ProjectQueueItem = QueueInput & {state:QueueState;turnId:string|null;fingerprint:string;kind:'sendText'|'compact'};
export type OrderedQueueItem = ProjectQueueItem & {effectiveOrder:number};
export type QueueOrderSlot = {order:number;kind:'queue';row:OrderedQueueItem;convertedGuide:boolean} |
  {order:number;kind:'guide';commandId:string};
export type QueueStopAttempt = {job:string;lease:string;actor:string;sessionId:string;project:string;
  context:string;generation:string|null;launchNonce:string;exited:number;nativeClaim?:string|null;nativeSessionId?:string|null};
export type QueueStopBatch = QueueStopAttempt & {stopId:string;queueVersion:string;firstOrder:number};
type QueueResume = {stopId:string;expectedVersion:string;queueVersion:string};
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const historyLimit=16;
export const queueCapacity=8;

const notFound=()=>new AppError('project_queue_command_not_found',404);
const fingerprint=(foreground:string,message:string)=>createHash('sha256').update(JSON.stringify(['queue',foreground,message])).digest('hex');
const effectiveOrder='coalesce(o.effectiveOrder,q.admissionOrder)';
const effectiveOrderJoin='LEFT JOIN harness_queue_effective_order o USING(commandId)';
const editJoin='LEFT JOIN harness_queue_item_edits e ON e.commandId=q.commandId';
const activeGuideReservations=`FROM harness_guide_queue_admissions a JOIN harness_guide_commands c USING(commandId)
  JOIN harness_guide_jobs j ON j.job=c.job WHERE j.session=? AND j.closed IN (0,2)
  AND c.state IN ('queued','delivering','admitted','sent')
  AND NOT EXISTS(SELECT 1 FROM harness_queue_commands q WHERE q.commandId=c.commandId)`;

export class ProjectQueue {
  constructor(private readonly store:StateStore, private readonly clean:(message:string)=>string) {}

  permitsText(message:string):boolean {
    return this.clean(message)===message;
  }

  private receipt(row:ProjectQueueItem,includeRemoved=false) {
    const base={commandId:row.commandId,sessionId:row.sessionId,
      foregroundExecutionId:row.foregroundExecutionId,admittedAt:row.admittedAt};
    if (row.state==='deleted') {
      if (!includeRemoved) throw new AppError('project_queue_item_deleted',410);
      return {...base,state:'deleted' as const};
    }
    if (row.kind==='compact') return {...base,state:row.state,kind:row.kind,model:row.model,level:row.level};
    return {...base,state:row.state,message:this.clean(row.message),...(row.turnId===null?{}:{turnId:row.turnId})};
  }

  private item(commandId:string) {
    return this.store.db.prepare('SELECT * FROM harness_queue_commands WHERE commandId=?')
      .get(commandId) as ProjectQueueItem|undefined;
  }

  reserves(session:string,commandId:string):boolean {
    return this.item(commandId)?.sessionId===session;
  }

  deletedOriginal(actor:string,session:string,commandId:string):boolean {
    const row=this.item(commandId);
    return row?.state==='deleted' && row.actor===actor && row.sessionId===session;
  }

  hasWaiting(session:string):boolean {
    return !!this.store.db.prepare("SELECT 1 FROM harness_queue_commands WHERE sessionId=? AND state='queued' LIMIT 1").get(session);
  }

  pendingCount(session:string,actor:string,context:string,generation:string|null):number {
    const pending=this.store.db.prepare(`SELECT
      (SELECT count(*) FROM harness_queue_commands WHERE sessionId=? AND state='queued')+
      (SELECT count(*) ${activeGuideReservations})+
      (SELECT count(DISTINCT q.commandId) FROM harness_queue_commands q JOIN harness_queue_stop_members m USING(commandId)
        JOIN harness_queue_stop_batches b USING(stopId) JOIN harness_queue_stop_attempts a USING(job,lease)
        WHERE q.sessionId=? AND q.state='held' AND b.armed=0 AND a.actor=? AND a.context=? AND a.generation IS ?) AS n`)
      .get(session,session,session,actor,context,generation);
    return Number(pending?.n);
  }

  // Both admission paths call this under the same SQLite writer transaction.
  reserveOrder(session:string,actor:string,context:string,generation:string|null):number {
    if (this.pendingCount(session,actor,context,generation)>=queueCapacity) throw new AppError('project_queue_full',409);
    return Number(this.store.db.prepare(`UPDATE harness_queue_admission_order SET lastOrder=
      max(lastOrder,(SELECT coalesce(max(admissionOrder),0) FROM harness_queue_commands),
        (SELECT coalesce(max(admissionOrder),0) FROM harness_guide_queue_admissions),
        (SELECT coalesce(max(admissionOrder),0) FROM harness_team_work_waits))+1
      WHERE id=1 RETURNING lastOrder`).get()?.lastOrder);
  }

  private ownerItem(actor:string,session:string,id:string,visible:(row:ProjectQueueItem)=>boolean) {
    const row=this.item(id);
    if (!row || row.actor!==actor || row.sessionId!==session || !visible(row)) throw notFound();
    return row;
  }

  ownerReceipt(actor:string,session:string,id:string,visible:(row:ProjectQueueItem)=>boolean,includeRemoved=false) {
    const row=this.ownerItem(actor,session,id,visible);
    if (row.kind==='compact') throw notFound();
    return this.receipt(row,includeRemoved);
  }

  visible(actor:string,session:string,visible:(row:ProjectQueueItem)=>boolean,includeCompact=false) {
    const rows=this.store.db.prepare(`SELECT q.*,${effectiveOrder} AS effectiveOrder FROM harness_queue_commands q
      ${effectiveOrderJoin}
      LEFT JOIN turns t ON t.id=q.foregroundExecutionId AND t.sessionId=q.sessionId
      LEFT JOIN harness_jobs j ON j.id=t.id AND j.project=q.project AND j.assistant='Vertin'
      WHERE q.actor=? AND q.sessionId=? AND q.state!='deleted' AND (? OR q.kind='sendText')
        AND (j.id IS NOT NULL OR EXISTS(SELECT 1 FROM harness_compaction_commands c
          WHERE c.commandId=q.foregroundExecutionId AND c.sessionId=q.sessionId AND c.project=q.project AND c.queued=1))
        AND NOT EXISTS(SELECT 1 FROM turn_supersessions WHERE source=t.id)
        AND NOT EXISTS(SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
        AND NOT EXISTS(SELECT 1 FROM turn_annotations WHERE turnId=t.id AND (deletedAt IS NOT NULL OR editedAt IS NOT NULL))
      ORDER BY q.admissionOrder DESC LIMIT ?`)
      .all(actor,session,Number(includeCompact),historyLimit+1) as OrderedQueueItem[];
    const admitted=rows.slice(0,historyLimit).filter(visible).reverse();
    const active=admitted.filter(row=>row.state!=='promoted').sort((a,b)=>a.effectiveOrder-b.effectiveOrder);
    let next=0;
    // Keep the original history window and promoted receipts. Only the live row order changes.
    const commands=admitted.map(row=>this.receipt(row.state==='promoted'?row:active[next++]!));
    return {commands,truncated:rows.length>historyLimit};
  }

  submit(actor:string,session:string,id:string,foreground:string,message:unknown,
    source:()=>{project:string;context:string;model:string|null;level:string|null},
    visible:(row:ProjectQueueItem)=>boolean,scope:{context:string;generation:string|null},batch?:QueueStopBatch) {
    if (!uuid.test(id) || !uuid.test(foreground) || typeof message!=='string' || !message.trim() ||
        message.includes('\0') || Buffer.byteLength(message)>16384) throw new AppError('invalid_project_queue_input');
    const known=this.item(id);
    if (known) {
      const current=this.ownerItem(actor,session,id,visible);
      if (current.state!=='deleted' && !this.permitsText(message)) throw new AppError('project_queue_protected_text',422);
      if (known.fingerprint!==fingerprint(foreground,message)) throw new AppError('project_queue_command_conflict',409);
      return this.receipt(current);
    }
    if (!this.permitsText(message)) throw new AppError('project_queue_protected_text',422);
    if (this.store.messageRequest(session,id) || this.store.db.prepare('SELECT 1 FROM harness_guide_commands WHERE commandId=?').get(id))
      throw new AppError('project_queue_command_conflict',409);
    const admissionOrder=this.reserveOrder(session,actor,scope.context,scope.generation);
    const target=source();
    const admittedAt=Date.now();
    return this.insert({commandId:id,actor,sessionId:session,...target,foregroundExecutionId:foreground,
      message,admittedAt,admissionOrder},'sendText',batch);
  }

  // An already approved delivery keeps its own identity and order when inserted.
  insert(input:QueueInput,kind:'sendText'|'compact'='sendText',batch?:QueueStopBatch) {
    const digest=kind==='compact'?queueDeleteDigest(['compact',input.commandId]):fingerprint(input.foregroundExecutionId,input.message);
    const state=batch?'held':'queued';
    this.store.db.prepare(`INSERT INTO harness_queue_commands
      (commandId,actor,sessionId,project,foregroundExecutionId,message,fingerprint,context,model,level,admittedAt,admissionOrder,state,kind)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.commandId,input.actor,input.sessionId,input.project,
      input.foregroundExecutionId,input.message,digest,input.context,input.model,input.level,input.admittedAt,input.admissionOrder,state,kind);
    if (batch) {
      this.store.db.prepare('INSERT INTO harness_queue_stop_members VALUES(?,?)').run(batch.stopId,input.commandId);
      this.rotateBatch(batch);
    }
    return this.receipt({...input,fingerprint:digest,state,kind,turnId:null});
  }

  head(session:string):OrderedQueueItem|undefined {
    return this.store.db.prepare(`SELECT q.*,${effectiveOrder} AS effectiveOrder FROM harness_queue_commands q ${effectiveOrderJoin}
      WHERE q.sessionId=? AND q.state='queued' ORDER BY effectiveOrder LIMIT 1`).get(session) as OrderedQueueItem|undefined;
  }

  heads(project:string):OrderedQueueItem[] {
    return this.store.db.prepare(`SELECT q.*,${effectiveOrder} AS effectiveOrder
      FROM harness_queue_commands q ${effectiveOrderJoin}
      WHERE q.project=? AND q.state='queued' AND NOT EXISTS (
        SELECT 1 FROM harness_queue_commands older
        LEFT JOIN harness_queue_effective_order prior USING(commandId)
        WHERE older.sessionId=q.sessionId AND older.state='queued'
          AND coalesce(prior.effectiveOrder,older.admissionOrder)<${effectiveOrder})
      ORDER BY effectiveOrder`).all(project) as OrderedQueueItem[];
  }

  promote(item:ProjectQueueItem,turnId:string) {
    this.store.db.prepare("UPDATE harness_queue_commands SET state='promoted',turnId=? WHERE commandId=? AND state='queued'")
      .run(turnId,item.commandId);
  }

  promoteCompact(item:ProjectQueueItem,batch?:QueueStopBatch) {
    const result=this.store.db.prepare(`UPDATE harness_queue_commands SET state='promoted'
      WHERE commandId=? AND kind='compact' AND state=? AND turnId IS NULL`).run(item.commandId,batch?'held':'queued');
    if (result.changes!==1) throw new AppError('project_queue_compact_stale',409);
    if (batch) this.rotateBatch(batch);
  }

  visibleItem(scope:QueueDeleteScope,id:string,visible:(row:ProjectQueueItem)=>boolean) {
    const row=this.item(id);
    if (row && row.sessionId===scope.sessionId && row.actor===scope.actor && row.project===scope.project && visible(row)) return row;
  }

  deleteTarget(scope:QueueDeleteScope,id:string,visible:(row:ProjectQueueItem)=>boolean) {
    const row=this.visibleItem(scope,id,visible);
    if (!row) throw queueDeleteNotFound();
    return row;
  }

  orderSlots(session:string):QueueOrderSlot[] {
    const rows=this.store.db.prepare(`SELECT q.*,${effectiveOrder} AS effectiveOrder,
      EXISTS(SELECT 1 FROM harness_guide_queue_admissions a WHERE a.commandId=q.commandId) AS convertedGuide
      FROM harness_queue_commands q ${effectiveOrderJoin} WHERE q.sessionId=? AND q.state IN ('queued','held')`)
      .all(session) as (OrderedQueueItem & {convertedGuide:number})[];
    const reserved=this.store.db.prepare(`SELECT a.admissionOrder,c.commandId ${activeGuideReservations}`)
      .all(session) as {admissionOrder:number;commandId:string}[];
    const slots:QueueOrderSlot[]=rows.map(row=>({order:row.effectiveOrder,kind:'queue',row,convertedGuide:row.convertedGuide===1}));
    slots.push(...reserved.map(({admissionOrder,commandId})=>({order:admissionOrder,kind:'guide' as const,commandId})));
    return slots.sort((a,b)=>a.order-b.order);
  }

  reorderSlots(session:string,before:readonly OrderedQueueItem[],after:readonly OrderedQueueItem[]) {
    const clear=this.store.db.prepare('DELETE FROM harness_queue_effective_order WHERE commandId=?');
    const assign=this.store.db.prepare('INSERT INTO harness_queue_effective_order(commandId,effectiveOrder) VALUES(?,?)');
    for (const row of before) clear.run(row.commandId);
    for (const [index,row] of after.entries()) {
      const order=before[index]!.effectiveOrder;
      if (order!==row.admissionOrder) assign.run(row.commandId,order);
    }
    this.store.db.prepare(`INSERT INTO harness_queue_order_revision(sessionId,revision) VALUES(?,?)
      ON CONFLICT(sessionId) DO UPDATE SET revision=excluded.revision`).run(session,randomUUID());
  }

  deleteView(scope:QueueDeleteScope,batch:QueueStopBatch|undefined,bound:boolean,allowed:(row:ProjectQueueItem)=>boolean) {
    const rows=this.store.db.prepare(`SELECT q.*,${effectiveOrder} AS effectiveOrder,coalesce(e.revision,0) AS editRevision,
        (SELECT x.queueVersion FROM harness_queue_stop_members m JOIN harness_queue_stop_batches x USING(stopId)
          WHERE m.commandId=q.commandId ORDER BY x.rowid DESC LIMIT 1) AS stopVersion
      FROM harness_queue_commands q ${effectiveOrderJoin} ${editJoin} WHERE q.sessionId=? AND q.actor=? AND q.project=? AND q.context=? AND
        (q.state='queued' OR (q.state='held' AND EXISTS(SELECT 1 FROM harness_queue_stop_members m
          JOIN harness_queue_stop_batches b USING(stopId) JOIN harness_queue_stop_attempts a USING(job,lease)
          WHERE m.commandId=q.commandId AND b.armed=0 AND a.context=q.context AND a.generation IS ?)))
      ORDER BY effectiveOrder`).all(scope.sessionId,scope.actor,scope.project,scope.context,scope.generation) as
        (OrderedQueueItem & {stopVersion:string|null;editRevision:number})[];
    const watermarks=this.store.db.prepare(`SELECT
      (SELECT max(admissionOrder) FROM harness_queue_commands WHERE sessionId=? AND actor=? AND project=?) AS fifo,
      (SELECT max(a.admissionOrder) FROM harness_guide_queue_admissions a JOIN harness_guide_commands c USING(commandId)
        JOIN harness_guide_jobs j ON j.job=c.job WHERE j.session=? AND c.actor=? AND j.project=?) AS guide`)
      .get(scope.sessionId,scope.actor,scope.project,scope.sessionId,scope.actor,scope.project);
    const heldIds=new Set(bound && batch ? this.heldMembers(batch.stopId).map(item=>item.commandId) : []);
    const slots=this.orderSlots(scope.sessionId);
    const revision=this.store.db.prepare('SELECT revision FROM harness_queue_order_revision WHERE sessionId=?').get(scope.sessionId)?.revision;
    const versions=rows.map(row=>queueDeleteDigest(['queue-item-v1',row.commandId,row.foregroundExecutionId,
      row.admissionOrder,row.effectiveOrder,row.state,row.turnId,row.stopVersion,row.editRevision]));
    const queueVersion=queueDeleteDigest(['queue-delete-view-v1',scope.actor,scope.sessionId,scope.project,scope.context,
      scope.generation,watermarks?.fifo,watermarks?.guide,batch?.queueVersion,revision,versions,
      slots.map(slot=>slot.kind==='guide'?[slot.commandId,slot.order]:[slot.row.commandId,slot.order,slot.row.state])]);
    return {queueVersion,slots,items:rows.flatMap((row,index)=>{
      if (row.turnId!==null || (row.state!=='queued' && !heldIds.has(row.commandId)) || !allowed(row)) return [];
      return [{row,itemVersion:versions[index]!,pausedBatchVersion:row.state==='held'?batch!.queueVersion:null}];
    })};
  }

  deleteItem(item:ProjectQueueItem,batch?:QueueStopBatch) {
    const stale=()=>new AppError('project_queue_delete_stale',409);
    if ((item.state!=='queued' && item.state!=='held') || (item.state==='held')!==(batch!==undefined)) throw stale();
    const changed=this.store.db.prepare(`UPDATE harness_queue_commands SET state='deleted'
      WHERE commandId=? AND state=? AND turnId IS NULL`).run(item.commandId,item.state);
    if (changed.changes!==1) throw stale();
    return this.rotateBatch(batch);
  }

  rotateBatch(batch?:QueueStopBatch) {
    if (!batch) return null;
    const rotated=randomUUID();
    if (this.store.db.prepare('UPDATE harness_queue_stop_batches SET queueVersion=? WHERE stopId=? AND queueVersion=? AND armed=0')
      .run(rotated,batch.stopId,batch.queueVersion).changes!==1) throw new AppError('project_queue_delete_stale',409);
    return rotated;
  }

  hold(session:string, actor?:string,preemptStopId?:string) {
    this.store.db.prepare(`UPDATE harness_queue_item_edits SET revision=revision+1,lockId=NULL,editorId=NULL,clientId=NULL,generation=NULL,
      preemptStopId=NULL WHERE lockId IS NOT NULL AND (? IS NULL OR preemptStopId IS NOT ?) AND commandId IN (
        SELECT commandId FROM harness_queue_commands WHERE sessionId=? AND state='queued'${actor===undefined?'':' AND actor=?'})`)
      .run(preemptStopId??null,preemptStopId??null,session,...(actor===undefined?[]:[actor]));
    this.store.db.prepare(`UPDATE harness_queue_commands SET state='held' WHERE sessionId=? AND state='queued'${actor===undefined?'':' AND actor=?'}`)
      .run(session,...(actor===undefined?[]:[actor]));
  }

  stopAttempt(job:string,lease:string) {
    return this.store.db.prepare('SELECT * FROM harness_queue_stop_attempts WHERE job=? AND lease=?')
      .get(job,lease) as QueueStopAttempt|undefined;
  }

  recordStopAttempt(attempt:Omit<QueueStopAttempt,'launchNonce'|'exited'>) {
    const launchNonce=randomUUID();
    this.store.db.prepare(`INSERT INTO harness_queue_stop_attempts(job,lease,actor,sessionId,project,context,generation,launchNonce,nativeClaim)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(attempt.job,attempt.lease,attempt.actor,attempt.sessionId,attempt.project,
      attempt.context,attempt.generation,launchNonce,attempt.nativeClaim??null);
    return {launchNonce,generation:attempt.generation};
  }

  recordExit(attempt:QueueStopAttempt,nativeSessionId?:string) {
    this.store.db.prepare('UPDATE harness_queue_stop_attempts SET exited=1,nativeSessionId=? WHERE job=? AND lease=? AND exited=0')
      .run(nativeSessionId??null,attempt.job,attempt.lease);
    this.store.db.prepare('UPDATE harness_queue_stop_batches SET queueVersion=? WHERE job=? AND lease=? AND armed=0')
      .run(randomUUID(),attempt.job,attempt.lease);
  }

  waiting(session:string,actor:string) {
    return this.store.db.prepare(`SELECT q.* FROM harness_queue_commands q ${effectiveOrderJoin}
      WHERE q.sessionId=? AND q.actor=? AND q.state='queued' ORDER BY ${effectiveOrder}`).all(session,actor) as ProjectQueueItem[];
  }

  stopBatch(stopId:string,attempt:QueueStopAttempt,items:ProjectQueueItem[]) {
    this.store.db.prepare('INSERT INTO harness_queue_stop_batches(stopId,job,lease,queueVersion) VALUES(?,?,?,?)')
      .run(stopId,attempt.job,attempt.lease,randomUUID());
    for (const item of items) this.store.db.prepare('INSERT INTO harness_queue_stop_members VALUES(?,?)').run(stopId,item.commandId);
  }

  pausedBatch(session:string,actor:string,context:string,generation:string|null) {
    return this.store.db.prepare(`SELECT a.*,b.stopId,b.queueVersion,min(${effectiveOrder}) AS firstOrder
      FROM harness_queue_stop_batches b JOIN harness_queue_stop_attempts a USING(job,lease)
      JOIN harness_queue_stop_members m USING(stopId) JOIN harness_queue_commands q USING(commandId)
      ${effectiveOrderJoin}
      WHERE a.sessionId=? AND a.actor=? AND a.context=? AND a.generation IS ? AND b.armed=0 AND q.state='held'
      GROUP BY b.stopId ORDER BY firstOrder LIMIT 1`).get(session,actor,context,generation) as QueueStopBatch|undefined;
  }

  stoppedBatch(stopId:string) {
    return this.store.db.prepare(`SELECT a.*,b.stopId,b.queueVersion,0 AS firstOrder
      FROM harness_queue_stop_batches b JOIN harness_queue_stop_attempts a USING(job,lease)
      WHERE b.stopId=? AND b.armed=0`).get(stopId) as QueueStopBatch|undefined;
  }

  heldMembers(stopId:string) {
    return this.store.db.prepare(`SELECT q.* FROM harness_queue_stop_members m JOIN harness_queue_commands q USING(commandId)
      ${effectiveOrderJoin} WHERE m.stopId=? AND q.state='held' ORDER BY ${effectiveOrder}`).all(stopId) as ProjectQueueItem[];
  }

  latestArmedStop(commandId:string) {
    return this.store.db.prepare(`SELECT a.* FROM harness_queue_stop_members m JOIN harness_queue_stop_batches b USING(stopId)
      JOIN harness_queue_stop_attempts a USING(job,lease) WHERE m.commandId=? AND b.armed=1 ORDER BY b.rowid DESC LIMIT 1`)
      .get(commandId) as QueueStopAttempt|undefined;
  }

  clearedStop(item:ProjectQueueItem,job:string,generation:string|null):boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM harness_queue_stop_members m JOIN harness_queue_stop_batches b USING(stopId)
      JOIN harness_queue_stop_attempts a USING(job,lease) JOIN harness_jobs j ON j.id=a.job AND j.lease=a.lease
      JOIN turns t ON t.id=j.id AND t.sessionId=a.sessionId
      WHERE m.commandId=? AND a.job=? AND a.actor=? AND a.context=? AND a.generation IS ? AND a.exited=1
      AND b.armed=1 AND t.status='cancelled'`).get(item.commandId,job,item.actor,item.context,generation);
  }

  /** A one-row promotion changes held membership without consenting to resume the batch. */
  promoteSelected(item:ProjectQueueItem,turnId:string,batch:QueueStopBatch,autoDrain:boolean) {
    const stale=()=>new AppError('project_queue_send_now_stale',409);
    if (this.store.db.prepare(`UPDATE harness_queue_commands SET state='promoted',turnId=?
      WHERE commandId=? AND state='held' AND turnId IS NULL AND EXISTS(
        SELECT 1 FROM harness_queue_stop_members WHERE stopId=? AND commandId=?)`)
      .run(turnId,item.commandId,batch.stopId,item.commandId).changes!==1) throw stale();
    // Running preemption restores the prior auto-drain policy only after the selected row is promoted.
    if (this.store.db.prepare(`UPDATE harness_queue_stop_batches SET armed=?,queueVersion=?
      WHERE stopId=? AND queueVersion=? AND armed=0`)
      .run(Number(autoDrain),randomUUID(),batch.stopId,batch.queueVersion).changes!==1) throw stale();
    if (autoDrain) this.store.db.prepare(`UPDATE harness_queue_commands SET state='queued' WHERE state='held'
      AND commandId IN (SELECT commandId FROM harness_queue_stop_members WHERE stopId=?)`).run(batch.stopId);
  }

  resumeReceipt(session:string,actor:string,commandId:string) {
    return this.store.db.prepare(`SELECT r.stopId,r.expectedVersion,r.queueVersion FROM harness_queue_resume_commands r
      JOIN harness_queue_stop_batches b USING(stopId) JOIN harness_queue_stop_attempts a USING(job,lease)
      WHERE r.commandId=? AND a.sessionId=? AND a.actor=?`).get(commandId,session,actor) as QueueResume|undefined;
  }

  resumeExists(commandId:string) {
    return !!this.store.db.prepare('SELECT 1 FROM harness_queue_resume_commands WHERE commandId=?').get(commandId);
  }

  armBatch(batch:QueueStopBatch,commandId:string) {
    const queueVersion=randomUUID();
    this.store.db.prepare(`UPDATE harness_queue_stop_batches SET armed=1,queueVersion=? WHERE stopId=?`)
      .run(queueVersion,batch.stopId);
    this.store.db.prepare(`UPDATE harness_queue_commands SET state='queued' WHERE state='held' AND commandId IN
      (SELECT commandId FROM harness_queue_stop_members WHERE stopId=?)`).run(batch.stopId);
    this.store.db.prepare('INSERT INTO harness_queue_resume_commands VALUES(?,?,?,?)')
      .run(commandId,batch.stopId,batch.queueVersion,queueVersion);
    return queueVersion;
  }
}
