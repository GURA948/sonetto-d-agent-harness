import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { isQueueObservation, isQueueUuid, isQueueVersion, priorQueueMutation, queueDeleteDigest,
  queueMutationClock, QueueMutationObservation, recordQueueMutation, type QueueDeleteScope } from './project-queue-delete.js';
import type { ProjectQueueItem } from './project-queue.js';

const invalid=()=>new AppError('invalid_project_queue_edit');
export const queueEditNotFound=()=>new AppError('project_queue_edit_not_found',404);
export const queueEditStale=()=>new AppError('project_queue_edit_stale',409);
export const queueEditConflict=()=>new AppError('project_queue_edit_conflict',409);
const identity=(value:unknown):value is string=>typeof value==='string' && /^[-\w.:]{1,128}$/.test(value);

type EditTarget={queueItemId:string;itemVersion:string;editorId:string;clientId:string};
type EditKey=EditTarget & ({op:'lock';observation:string} | {op:'save';lockId:string;newText:string} |
  {op:'release';lockId:string;observation?:string});
type EditReceipt={version:1;commandId:string;sessionId:string;queueItemId:string;op:EditKey['op'];
  disposition:'locked'|'edited'|'released';lockId:string;itemVersion:string;intent:string};
export type QueueEditState={revision:number;text:string|null;
  lockId:string|null;editorId:string|null;clientId:string|null;generation:string|null;preemptStopId:string|null};

export function queueEditInput(commandId:string,input:unknown):EditKey {
  if (!isQueueUuid(commandId) || !input || typeof input!=='object' || Array.isArray(input)) throw invalid();
  const {version,op,queueItemId,itemVersion,editorId,clientId,...extra}=input as Record<string,unknown>;
  if (version!==1 || !isQueueUuid(queueItemId) || commandId===queueItemId || !isQueueVersion(itemVersion) ||
      !identity(editorId) || !identity(clientId)) throw invalid();
  const target={queueItemId,itemVersion,editorId,clientId};
  if (op==='lock' && Object.keys(extra).length===1 && isQueueObservation(extra.observation))
    return {...target,op,observation:extra.observation};
  if (op==='save' && Object.keys(extra).length===2 && isQueueUuid(extra.lockId) && typeof extra.newText==='string' &&
      extra.newText.trim() && !extra.newText.includes('\0') && Buffer.byteLength(extra.newText)<=16384)
    return {...target,op,lockId:extra.lockId,newText:extra.newText};
  if (op==='release' && isQueueUuid(extra.lockId)) {
    if (Object.keys(extra).length===1) return {...target,op,lockId:extra.lockId};
    if (Object.keys(extra).length===2 && isQueueObservation(extra.observation))
      return {...target,op,lockId:extra.lockId,observation:extra.observation};
  }
  throw invalid();
}

function intent(key:EditKey) {
  return queueDeleteDigest(['queue-edit-v1',key.op,key.queueItemId,key.itemVersion,key.editorId,key.clientId,
    'lockId' in key?key.lockId:null,'observation' in key?key.observation:null,'newText' in key?key.newText:null]);
}

export function queueEditItemVersion(item:ProjectQueueItem,edit:QueueEditState|undefined) {
  return queueDeleteDigest(['queue-edit-item-v1',item.commandId,item.state,item.turnId,edit?.revision??0]);
}

export class ProjectQueueEdit {
  private readonly observations:QueueMutationObservation;

  constructor(private readonly db:DatabaseSync,private readonly now:()=>number=queueMutationClock()) {
    this.observations=new QueueMutationObservation(db,'edit',now);
  }

  state(commandId:string):QueueEditState|undefined {
    return this.db.prepare('SELECT * FROM harness_queue_item_edits WHERE commandId=?').get(commandId) as QueueEditState|undefined;
  }

  retainForPreemption(items:readonly ProjectQueueItem[],selected:string,stopId:string) {
    const retain=this.db.prepare('UPDATE harness_queue_item_edits SET preemptStopId=? WHERE commandId=? AND lockId IS NOT NULL');
    for (const item of items) if (item.commandId!==selected) retain.run(stopId,item.commandId);
  }

  issue(scope:QueueDeleteScope,fields:readonly unknown[]) {
    return this.observations.issue(scope,[queueDeleteDigest([scope.context,scope.generation]),...fields]).observation;
  }

  verify(scope:QueueDeleteScope,observation:string,fields:readonly unknown[]) {
    const observed=this.observations.read(scope,observation,invalid,fields.length+1);
    if (queueDeleteDigest(observed.fields)!==queueDeleteDigest([queueDeleteDigest([scope.context,scope.generation]),...fields]))
      throw queueEditStale();
    if (!this.observations.canCommit(observed)) throw new AppError('project_queue_edit_expired',409);
  }

  prior(scope:QueueDeleteScope,commandId:string,key?:EditKey) {
    const known=priorQueueMutation<EditReceipt>(this.db,'edit',scope,commandId,queueEditNotFound);
    if (known && key && known.fingerprint!==intent(key)) throw queueEditConflict();
    return known?.receipt;
  }

  apply(scope:QueueDeleteScope,commandId:string,item:ProjectQueueItem,edit:QueueEditState|undefined,key:EditKey) {
    const version=queueEditItemVersion(item,edit);
    if (version!==key.itemVersion) throw queueEditStale();
    let disposition:EditReceipt['disposition'];
    let lockId:string;
    if (key.op==='lock') {
      if (edit?.lockId) throw new AppError('project_queue_item_edit_locked',409);
      this.verify(scope,key.observation,['lock',item.commandId,version]);
      lockId=randomUUID();
      this.db.prepare(`INSERT INTO harness_queue_item_edits(commandId,revision,lockId,editorId,clientId,generation)
        VALUES(?,1,?,?,?,?) ON CONFLICT(commandId) DO UPDATE SET revision=revision+1,lockId=excluded.lockId,
        editorId=excluded.editorId,clientId=excluded.clientId,generation=excluded.generation,preemptStopId=NULL`)
        .run(item.commandId,lockId,key.editorId,key.clientId,scope.generation);
      disposition='locked';
    } else {
      if (edit?.lockId!==key.lockId) throw new AppError('project_queue_edit_lock_lost',409);
      lockId=key.lockId;
      if (key.op==='release' && key.observation) this.verify(scope,key.observation,['release',item.commandId,version,lockId]);
      else if (edit.editorId!==key.editorId || edit.clientId!==key.clientId || edit.generation!==scope.generation)
        throw new AppError('project_queue_edit_lock_lost',409);
      this.db.prepare(`UPDATE harness_queue_item_edits SET revision=revision+1,lockId=NULL,editorId=NULL,clientId=NULL,generation=NULL,
        preemptStopId=NULL,text=coalesce(?,text) WHERE commandId=?`).run(key.op==='save'?key.newText:null,item.commandId);
      disposition=key.op==='save'?'edited':'released';
    }
    const receipt:EditReceipt={version:1,commandId,sessionId:scope.sessionId,queueItemId:item.commandId,
      op:key.op,disposition,lockId,itemVersion:queueEditItemVersion(item,this.state(item.commandId)),intent:intent(key)};
    recordQueueMutation(this.db,'edit',scope,commandId,item.commandId,receipt.intent,receipt,this.now());
    return receipt;
  }
}
