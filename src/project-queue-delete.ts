import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const version=/^[0-9a-f]{64}$/;
const timeBucketMs=30_000;
const observationLifetimeMs=60_000;

export const queueDeleteNotFound=()=>new AppError('project_queue_delete_not_found',404);
const invalid=()=>new AppError('invalid_project_queue_delete');
export const queueDeleteDigest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

export type QueueDeleteScope={actor:string;sessionId:string;project:string;context:string;generation:string|null};
type QueueDeleteExpected={queueItemId:string;expectedQueueVersion:string;expectedItemVersion:string;
  expectedPausedBatchVersion:string|null};
export type QueueDeleteKey=QueueDeleteExpected & {observation:string};
type ReceiptBase=QueueDeleteExpected & {version:1;commandId:string;sessionId:string};
export type QueueDeletedReceipt=ReceiptBase & {disposition:'deleted';queueVersion:string;pausedBatchVersion:string|null};
type QueueDeleteNotApplied=ReceiptBase & {disposition:'notApplied';reason:'observationExpired'};
type Observation=QueueDeleteExpected & {instance:string;expiresAt:number};
type MutationKind='delete'|'reorder'|'edit'|'send-now'|'compact';
type MutationRecord={kind:MutationKind;actor:string;sessionId:string;project:string;fingerprint:string;receipt:string};

export const isQueueUuid=(value:unknown):value is string=>typeof value==='string' && uuid.test(value);
export const isQueueVersion=(value:unknown):value is string=>typeof value==='string' && version.test(value);
export const isQueueObservation=(value:unknown):value is string=>typeof value==='string' && value.length<=2048 &&
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value);

function expected(item:unknown,queue:unknown,row:unknown,paused:unknown):QueueDeleteExpected {
  if (!isQueueUuid(item) || !isQueueVersion(queue) || !isQueueVersion(row) || (paused!==null && !isQueueUuid(paused))) throw invalid();
  return {queueItemId:item,expectedQueueVersion:queue,expectedItemVersion:row,expectedPausedBatchVersion:paused};
}

export function queueDeleteInput(commandId:string,value:unknown):QueueDeleteKey {
  if (!isQueueUuid(commandId) || !value || typeof value!=='object' || Array.isArray(value)) throw invalid();
  const {version,queueItemId,expectedQueueVersion,expectedItemVersion,expectedPausedBatchVersion,observation,...extra}=
    value as Record<string,unknown>;
  if (version!==1 || Object.keys(extra).length || commandId===queueItemId || !isQueueObservation(observation)) throw invalid();
  return {...expected(queueItemId,expectedQueueVersion,expectedItemVersion,expectedPausedBatchVersion),observation};
}

const receiptBase=(scope:QueueDeleteScope,commandId:string,target:QueueDeleteExpected):ReceiptBase=>({
  version:1,commandId,sessionId:scope.sessionId,queueItemId:target.queueItemId,
  expectedQueueVersion:target.expectedQueueVersion,expectedItemVersion:target.expectedItemVersion,
  expectedPausedBatchVersion:target.expectedPausedBatchVersion,
});

export function queueMutationClock() {
  const startedAt=Date.now(), started=performance.now();
  return ()=>startedAt+Math.floor(performance.now()-started);
}

export class QueueMutationObservation {
  private readonly instance=randomUUID();
  private readonly secret:Uint8Array;

  constructor(db:DatabaseSync,private readonly kind:MutationKind,private readonly now:()=>number) {
    const secret=db.prepare('SELECT secret FROM harness_queue_delete_authority WHERE id=1').get()?.secret;
    if (!(secret instanceof Uint8Array) || secret.byteLength!==32) throw Error('Invalid queue delete authority');
    this.secret=secret;
  }

  private mac(scope:QueueDeleteScope,payload:string) {
    return createHmac('sha256',this.secret).update(JSON.stringify([`queue-${this.kind}-v1`,scope.actor,scope.project,payload])).digest();
  }

  issue(scope:QueueDeleteScope,fields:readonly unknown[]) {
    const expiresAt=Math.floor(this.now()/timeBucketMs)*timeBucketMs+observationLifetimeMs;
    const payload=Buffer.from(JSON.stringify([1,scope.sessionId,...fields,
      this.instance,expiresAt])).toString('base64url');
    return {expiresAt,observation:payload+'.'+this.mac(scope,payload).toString('base64url')};
  }

  read(scope:QueueDeleteScope,observation:string,invalid:()=>AppError,fieldCount:number) {
    if (!isQueueObservation(observation)) throw invalid();
    const [payload,tag]=observation.split('.') as [string,string];
    const actual=Buffer.from(tag,'base64url');
    if (actual.length!==32 || actual.toString('base64url')!==tag || !timingSafeEqual(actual,this.mac(scope,payload))) throw invalid();
    const data=JSON.parse(Buffer.from(payload,'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(data) || data.length!==fieldCount+4) throw invalid();
    const [wire,session]=data as unknown[];
    const instance:unknown=data.at(-2), expiresAt:unknown=data.at(-1);
    if (wire!==1 || session!==scope.sessionId || !isQueueUuid(instance) || typeof expiresAt!=='number' ||
      !Number.isSafeInteger(expiresAt) || expiresAt<=0 || expiresAt%timeBucketMs!==0) throw invalid();
    return {fields:data.slice(2,-2) as unknown[],instance,expiresAt};
  }

  canCommit(observed:{instance:string;expiresAt:number}) {
    return observed.instance===this.instance && this.now()<observed.expiresAt;
  }
}

export function priorQueueMutation<Receipt>(db:DatabaseSync,kind:MutationKind,scope:QueueDeleteScope,commandId:string,notFound:()=>AppError) {
  const saved=db.prepare(`SELECT kind,actor,sessionId,project,fingerprint,receipt FROM harness_queue_mutation_commands
    WHERE commandId=?`).get(commandId) as MutationRecord|undefined;
  if (!saved) return;
  if (saved.kind!==kind || saved.actor!==scope.actor || saved.sessionId!==scope.sessionId || saved.project!==scope.project) throw notFound();
  return {receipt:JSON.parse(saved.receipt) as Receipt,fingerprint:saved.fingerprint};
}

export function recordQueueMutation(db:DatabaseSync,kind:MutationKind,scope:QueueDeleteScope,commandId:string,queueItemId:string,
  fingerprint:string,receipt:unknown,at:number) {
  db.prepare(`INSERT INTO harness_queue_mutation_commands
    (commandId,kind,actor,sessionId,project,context,generation,queueItemId,fingerprint,receipt,decidedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(commandId,kind,scope.actor,scope.sessionId,scope.project,scope.context,
    scope.generation,queueItemId,fingerprint,JSON.stringify(receipt),at);
}

export class ProjectQueueDeleteAuthority {
  private readonly observations:QueueMutationObservation;

  constructor(private readonly db:DatabaseSync,private readonly now:()=>number=queueMutationClock()) {
    this.observations=new QueueMutationObservation(db,'delete',now);
  }

  issue(scope:QueueDeleteScope,queueVersion:string,itemVersion:string,queueItemId:string,pausedBatchVersion:string|null) {
    return {queueItemId,itemVersion,pausedBatchVersion,
      ...this.observations.issue(scope,[queueItemId,queueVersion,itemVersion,pausedBatchVersion])};
  }

  read(scope:QueueDeleteScope,observation:string):Observation {
    const {fields:[item,queue,row,paused],instance,expiresAt}=this.observations.read(scope,observation,invalid,4);
    return {...expected(item,queue,row,paused),instance,expiresAt};
  }

  verifyNew(scope:QueueDeleteScope,key:QueueDeleteKey) {
    const observed=this.read(scope,key.observation);
    if (observed.queueItemId!==key.queueItemId || observed.expectedQueueVersion!==key.expectedQueueVersion ||
      observed.expectedItemVersion!==key.expectedItemVersion || observed.expectedPausedBatchVersion!==key.expectedPausedBatchVersion)
      throw invalid();
    if (!this.observations.canCommit(observed)) throw new AppError('project_queue_delete_expired',409);
  }

  private fingerprint(scope:QueueDeleteScope,key:QueueDeleteKey) {
    return queueDeleteDigest(['delete-v1',scope.actor,scope.sessionId,scope.project,key.queueItemId,key.expectedQueueVersion,
      key.expectedItemVersion,key.expectedPausedBatchVersion,key.observation]);
  }

  prior(scope:QueueDeleteScope,commandId:string) {
    if (!isQueueUuid(commandId)) throw invalid();
    return priorQueueMutation<QueueDeletedReceipt>(this.db,'delete',scope,commandId,queueDeleteNotFound);
  }

  replay(scope:QueueDeleteScope,prior:{receipt:QueueDeletedReceipt;fingerprint:string},key:QueueDeleteKey) {
    if (prior.fingerprint!==this.fingerprint(scope,key)) throw new AppError('project_queue_delete_conflict',409);
    return prior.receipt;
  }

  readReplay(scope:QueueDeleteScope,prior:{receipt:QueueDeletedReceipt;fingerprint:string},observation?:string) {
    if (observation===undefined) return prior.receipt;
    return this.replay(scope,prior,{...this.read(scope,observation),observation});
  }

  unsubmitted(scope:QueueDeleteScope,commandId:string,observed:Observation):QueueDeleteNotApplied {
    if (commandId===observed.queueItemId || this.now()<observed.expiresAt) throw queueDeleteNotFound();
    return {...receiptBase(scope,commandId,observed),disposition:'notApplied',reason:'observationExpired'};
  }

  record(scope:QueueDeleteScope,commandId:string,key:QueueDeleteKey,queueVersion:string,pausedBatchVersion:string|null) {
    const receipt:QueueDeletedReceipt={...receiptBase(scope,commandId,key),disposition:'deleted',queueVersion,pausedBatchVersion};
    recordQueueMutation(this.db,'delete',scope,commandId,key.queueItemId,this.fingerprint(scope,key),receipt,this.now());
    return receipt;
  }
}
