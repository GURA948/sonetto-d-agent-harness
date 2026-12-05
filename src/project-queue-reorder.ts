import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { isQueueObservation, isQueueUuid, isQueueVersion, priorQueueMutation, QueueMutationObservation,
  queueDeleteDigest, queueMutationClock, recordQueueMutation, type QueueDeleteScope } from './project-queue-delete.js';
import type { OrderedQueueItem, ProjectQueueItem, QueueOrderSlot } from './project-queue.js';

export const queueReorderNotFound=()=>new AppError('project_queue_reorder_not_found',404);
const invalid=()=>new AppError('invalid_project_queue_reorder');
export const QUEUE_REORDER_INTENT_HEADER='x-sonetto-queue-reorder-intent';
const intentHeaderLimit=4096;

type ReorderExpected={queueItemId:string;beforeQueueItemId:string|null;expectedQueueVersion:string;expectedSegmentVersion:string};
export type QueueReorderKey=ReorderExpected & {observation:string};
type ReorderBase=ReorderExpected & {version:1;commandId:string;sessionId:string};
type ReorderReceipt=ReorderBase & {disposition:'reordered'|'unchanged';queueVersion:string};
type ReorderNotApplied=ReorderBase & {disposition:'notApplied';reason:'observationExpired'};
type ReorderSegment={segmentVersion:string;rows:OrderedQueueItem[];endBeforeQueueItemId?:string|null};

export function queueReorderInput(commandId:string,input:unknown):QueueReorderKey {
  if (!isQueueUuid(commandId) || !input || typeof input!=='object' || Array.isArray(input)) throw invalid();
  const {version,queueItemId,beforeQueueItemId,expectedQueueVersion,expectedSegmentVersion,observation,...extra}=
    input as Record<string,unknown>;
  if (version!==1 || Object.keys(extra).length || !isQueueUuid(queueItemId) || commandId===queueItemId ||
    (beforeQueueItemId!==null && !isQueueUuid(beforeQueueItemId)) || (beforeQueueItemId!==null &&
      (beforeQueueItemId===queueItemId || beforeQueueItemId===commandId)) ||
    !isQueueVersion(expectedQueueVersion) || !isQueueVersion(expectedSegmentVersion) || !isQueueObservation(observation)) throw invalid();
  return {queueItemId,beforeQueueItemId,expectedQueueVersion,expectedSegmentVersion,observation};
}

export function queueReorderIntentHeader(commandId:string,header:string) {
  if (header.length>intentHeaderLimit || !/^[A-Za-z0-9_-]+$/.test(header)) throw invalid();
  const bytes=Buffer.from(header,'base64url');
  if (bytes.toString('base64url')!==header) throw invalid();
  let parsed:unknown;
  try { parsed=JSON.parse(bytes.toString('utf8')); } catch { throw invalid(); }
  return queueReorderInput(commandId,parsed);
}

export function queueReorderSegments(slots:readonly QueueOrderSlot[],visibleIds:ReadonlySet<string>,
  foreground:{execution:string;lease:string;generation:string|null;heldVersion?:string},eligible:(row:ProjectQueueItem)=>boolean) {
  const segments:ReorderSegment[]=[];
  let rows:OrderedQueueItem[]=[];
  function finish(next?:QueueOrderSlot) {
    if (rows.length>=2 && rows.every(row=>visibleIds.has(row.commandId))) {
      const endBeforeQueueItemId=next===undefined ? null : next.kind==='queue' && visibleIds.has(next.row.commandId)
        ? next.row.commandId : undefined;
      const segmentVersion=queueDeleteDigest(['queue-reorder-segment-v1',foreground.execution,foreground.lease,foreground.generation,
        rows.map(row=>[row.commandId,row.effectiveOrder]),endBeforeQueueItemId===undefined?false:endBeforeQueueItemId,
        ...(foreground.heldVersion?[foreground.heldVersion]:[])]);
      segments.push({segmentVersion,rows,...(endBeforeQueueItemId===undefined?{}:{endBeforeQueueItemId})});
    }
    rows=[];
  }
  for (const slot of slots) {
    if (slot.kind==='queue' && !slot.convertedGuide && slot.row.turnId===null &&
      (foreground.heldVersion ? slot.row.state==='held' :
        slot.row.state==='queued' && slot.row.foregroundExecutionId===foreground.execution) && eligible(slot.row)) rows.push(slot.row);
    else finish(slot);
  }
  finish();
  return segments;
}

export function reorderedQueueSegment(segment:ReorderSegment,key:QueueReorderKey) {
  const source=segment.rows.find(row=>row.commandId===key.queueItemId);
  if (!source) return;
  const rows=segment.rows.filter(row=>row!==source);
  const anchor=rows.findIndex(row=>row.commandId===key.beforeQueueItemId);
  if (anchor<0 && key.beforeQueueItemId!==segment.endBeforeQueueItemId) return;
  rows.splice(anchor<0?rows.length:anchor,0,source);
  return rows;
}

function receiptBase(scope:QueueDeleteScope,commandId:string,key:ReorderExpected):ReorderBase {
  const {queueItemId,beforeQueueItemId,expectedQueueVersion,expectedSegmentVersion}=key;
  return {version:1,commandId,sessionId:scope.sessionId,queueItemId,beforeQueueItemId,expectedQueueVersion,expectedSegmentVersion};
}

export class ProjectQueueReorderAuthority {
  private readonly observations:QueueMutationObservation;

  constructor(private readonly db:DatabaseSync,private readonly now:()=>number=queueMutationClock()) {
    this.observations=new QueueMutationObservation(db,'reorder',now);
  }

  issue(scope:QueueDeleteScope,queueVersion:string,segment:ReorderSegment) {
    const {segmentVersion,rows,endBeforeQueueItemId}=segment;
    const itemIds=rows.map(row=>row.commandId);
    const issued=this.observations.issue(scope,[queueVersion,segmentVersion,itemIds,
      endBeforeQueueItemId===undefined?false:endBeforeQueueItemId]);
    return {segmentVersion,itemIds,...(endBeforeQueueItemId===undefined?{}:{endBeforeQueueItemId}),...issued};
  }

  private read(scope:QueueDeleteScope,key:QueueReorderKey) {
    const observed=this.observations.read(scope,key.observation,invalid,4);
    const [queueVersion,segmentVersion,ids,end]=observed.fields;
    if (queueVersion!==key.expectedQueueVersion || segmentVersion!==key.expectedSegmentVersion ||
      !Array.isArray(ids) || !ids.includes(key.queueItemId)) throw invalid();
    if (key.beforeQueueItemId!==end && !ids.includes(key.beforeQueueItemId))
      throw new AppError('project_queue_reorder_blocked',409);
    return observed;
  }

  verifyNew(scope:QueueDeleteScope,key:QueueReorderKey) {
    if (!this.observations.canCommit(this.read(scope,key))) throw new AppError('project_queue_reorder_expired',409);
  }

  prior(scope:QueueDeleteScope,commandId:string) {
    if (!isQueueUuid(commandId)) throw invalid();
    return priorQueueMutation<ReorderReceipt>(this.db,'reorder',scope,commandId,queueReorderNotFound);
  }

  private fingerprint(scope:QueueDeleteScope,key:QueueReorderKey) {
    return queueDeleteDigest(['reorder-v1',scope.actor,scope.sessionId,scope.project,key.queueItemId,key.beforeQueueItemId,
      key.expectedQueueVersion,key.expectedSegmentVersion,key.observation]);
  }

  replay(scope:QueueDeleteScope,previous:{receipt:ReorderReceipt;fingerprint:string},key?:QueueReorderKey) {
    if (key && previous.fingerprint!==this.fingerprint(scope,key)) throw new AppError('project_queue_reorder_conflict',409);
    return previous.receipt;
  }

  unsubmitted(scope:QueueDeleteScope,commandId:string,key:QueueReorderKey):ReorderNotApplied {
    if (this.now()<this.read(scope,key).expiresAt) throw queueReorderNotFound();
    return {...receiptBase(scope,commandId,key),disposition:'notApplied',reason:'observationExpired'};
  }

  record(scope:QueueDeleteScope,commandId:string,key:QueueReorderKey,queueVersion:string,changed:boolean) {
    const receipt:ReorderReceipt={...receiptBase(scope,commandId,key),queueVersion,disposition:changed?'reordered':'unchanged'};
    recordQueueMutation(this.db,'reorder',scope,commandId,key.queueItemId,this.fingerprint(scope,key),receipt,this.now());
    return receipt;
  }
}
