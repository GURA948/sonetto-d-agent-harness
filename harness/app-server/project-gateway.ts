import { installedDirectory } from "./installed-gateway.mjs";
// Bundled with the existing ZCode desktop Host. Only the selected project uses this transport.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir,readFile,realpath,stat,writeFile } from 'node:fs/promises';
import { dirname,join,resolve } from 'node:path';
import { z } from 'zod';
import { matchesProjectCopy, projectArtifactTarget, projectFileArtifact, protectedProjectCopy, readVerifiedProjectArtifact,
  type ProjectArtifactTarget } from './project-artifact-reader.ts';
import { attachmentCards, messageImages, teamRows, teamSummary } from 'project-surface';
import { fileChangesFromActivity, confirmedFileChangesFromActivity, fileChangeTotals, subagentProjection, approvalInteraction } from 'project-projection';
import { createInitialConversationSnapshot } from 'fused-upstream-projection';
import { v4ConversationFileRewindPreviewResultSchema,assistantTextRowSchema,reasoningRowSchema,managedCompactionTargetSchema,managedCompactionReceiptSchema,
  findManagedQueueReorderSegment,isManagedQueueReorderReceipt,managedQueueReorderKeySchema,managedQueueReorderProjectionSchema,
  managedQueueReorderReceiptSchema,isManagedQueueEditReceipt,managedQueueEditKeySchema,managedQueueEditIntent,
  managedQueueEditProjectionSchema,managedQueueEditReceiptSchema,managedQueueEditObservationSchema,V4_WIRE_PROTOCOL_VERSION,PROTOCOL_V4_LIMITS as limits,
  commandAckSchema as upstreamCommandAckSchema,commandsQueryParamsSchema as upstreamCommandsQueryParamsSchema,
  commandsQueryResultSchema as upstreamCommandsQueryResultSchema,conversationTopicFrameSchema as upstreamConversationTopicFrameSchema,
  type ConversationTopicWireCandidate,type ManagedQueueReorderKey,type ManagedQueueEditKey } from '@zcode/shared/zcode-protocol-v4';

const localReasoningSupported='localOnly' in reasoningRowSchema.shape;
const nativeTextSelectionsSupported='projectSelectionMessageId' in assistantTextRowSchema.shape;
const titleVersionSchema=z.string().regex(/^[0-9a-f]{64}$/);
const titleSourceSchema=z.enum(['default','generated','custom']);
const managedTitleSchema=z.object({title:z.string(),titleSource:titleSourceSchema,titleVersion:titleVersionSchema});
const renameReceiptSchema=z.object({version:z.literal(1),rootSessionId:z.uuid(),sessionId:z.uuid(),commandId:z.uuid(),
  expectedTitleVersion:titleVersionSchema,titleVersion:titleVersionSchema,titleDigest:titleVersionSchema,
  disposition:z.enum(['renamed','unchanged'])});
type RenameReceipt=z.infer<typeof renameReceiptSchema>;
type RenameIntent={title:string;expectedTitleVersion:string};
const modelReasoningSchema=z.object({text:z.string(),startedAt:z.number().int().nonnegative(),
  endedAt:z.number().int().nonnegative().optional()});

const configSchema = z.strictObject({
  origin: z.url(), session: z.uuid(), project: z.string().min(1), workspace: z.string().min(1), model: z.string().min(1),
  pairingToken: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/).optional(),
});
const assistantApi='/v1/harness/assistant-sessions/v1';
const assistantRole=z.enum(['Vertin','Sonetto']);
const assistantKind=z.enum(['main','side']);
const assistantAuthorityId=z.string().regex(/^[0-9a-f]{64}$/);
const assistantSessionId=z.string().regex(/^sess_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const assistantRequestId=z.uuid();
const assistantTarget=z.strictObject({role:assistantRole,kind:assistantKind,mainSessionId:assistantSessionId,sessionId:assistantSessionId})
  .refine(target=>(target.kind==='main')===(target.mainSessionId===target.sessionId));
const assistantWorkspace=z.strictObject({workspacePath:z.string(),workspaceKey:z.string()});
const assistantParams={workspace:assistantWorkspace,authorityId:assistantAuthorityId};
const assistantGroupParams={...assistantParams,role:assistantRole,mainSessionId:assistantSessionId,requestId:assistantRequestId};
const assistantSessionParams={...assistantParams,target:assistantTarget};
export const managedAssistantSchemas={
  list:z.strictObject({workspace:assistantWorkspace}),
  create:z.strictObject({...assistantGroupParams,title:z.string().max(80).refine(title=>title.trim() && !title.includes('\0')).optional()}),
  creationReceipt:z.strictObject(assistantGroupParams),
  subscribe:z.strictObject(assistantSessionParams),
  rowsRange:z.strictObject({...assistantSessionParams,beforeRowId:z.number().int().nonnegative().optional(),
    limit:z.number().int().min(1).max(limits.snapshotTailWindowRows)}),
  send:z.strictObject({...assistantSessionParams,requestId:assistantRequestId,
    message:z.string().refine(message=>Boolean(message.trim()) && !message.includes('\0') && Buffer.byteLength(message)<=16384)}),
  messageReceipt:z.strictObject({...assistantSessionParams,requestId:assistantRequestId}),
};
const marketProfileId=z.string().regex(/^[0-9a-f]{64}$/);
const marketName=z.string().regex(/^(?:@[a-z0-9][a-z0-9._-]{0,49}\/)?[a-z0-9][a-z0-9._-]{0,99}$/);
const marketSource=z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const marketParams={workspace:assistantWorkspace,profileId:marketProfileId};
const marketChange={...marketParams,operationId:z.uuid(),inventoryRevision:marketProfileId,
  version:z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)};
const marketCapability=z.object({version:z.literal(1),profileId:marketProfileId});
export const managedPluginMarketSchemas={
  overview:z.strictObject({...marketParams,profileId:marketProfileId.optional(),sourceId:marketSource.optional(),
    query:z.string().max(100).optional(),page:z.number().int().min(0).max(99).optional()}),
  entry:z.strictObject({...marketParams,sourceId:marketSource,entryId:marketName}),
  change:z.discriminatedUnion('action',[
    z.strictObject({...marketChange,action:z.literal('install'),sourceId:marketSource,entryId:marketName}),
    z.strictObject({...marketChange,action:z.literal('remove'),bundleId:marketName}),
  ]),
  receipt:z.strictObject({...marketParams,operationId:z.uuid()}),
};
type AssistantScope={authorityId:string;target:z.infer<typeof assistantTarget>};
const assistantRow=z.strictObject({sessionId:z.uuid(),title:z.string(),updatedAt:z.number().int().nonnegative(),
  roleChat:z.strictObject({role:assistantRole,kind:assistantKind,mainSessionId:z.uuid()}),
  availability:z.strictObject({state:z.enum(['online','starting','offline']),canSend:z.boolean()})});
const assistantDirectory=z.strictObject({version:z.literal(1),authorityId:assistantAuthorityId,
  groups:z.array(z.strictObject({role:assistantRole,main:assistantRow,sides:z.array(assistantRow)})).length(2),
});
const assistantCreation=z.strictObject({version:z.literal(1),authorityId:assistantAuthorityId,requestId:z.uuid(),
  session:assistantRow.nullable()});
function assistantRowView(row:z.infer<typeof assistantRow>,role:z.infer<typeof assistantRole>,
  kind:z.infer<typeof assistantKind>,main:string) {
  if(row.roleChat.role!==role || row.roleChat.kind!==kind || row.roleChat.mainSessionId!==main ||
    (row.sessionId===main)!==(kind==='main')) throw Error('assistant_session_scope_mismatch');
  const {roleChat,sessionId,...details}=row;
  return {...details,target:assistantTarget.parse({...roleChat,sessionId:'sess_'+sessionId,mainSessionId:'sess_'+main})};
}
function assistantScopePath({target}:AssistantScope) {
  return assistantApi+'/sessions/'+[target.role,target.kind,target.mainSessionId.slice(5),target.sessionId.slice(5)].join('/')+'/';
}

const planSchema = z.object({
  turnId:z.string(),activityId:z.string(),name:z.string(),plan:z.string(),status:z.string(),
  // H 的计划决策接口落库后，plans[] 与 turns[].plan 共享这些字段；旧后端没有，保持可选。
  decision:z.enum(['approve','reject']).nullable().optional(),
  decidedAt:z.number().nullable().optional(),
  feedback:z.string().nullable().optional(),
  followUpTurnId:z.string().nullable().optional(),
});
const planDecisionReceiptSchema=z.object({plan:planSchema,followUpTurnId:z.string().nullable().optional()});
const selectionSourceSchema=z.strictObject({source:z.uuid(),sourceVersion:z.string().regex(/^[0-9a-f]{64}$/)});
const selectionTextSchema=z.string().min(1).max(8000).refine(text=>Boolean(text.trim()));
const selectionCommentSchema=z.string().max(2000).optional();
const textSelectionSchema=selectionSourceSchema.extend({
  role:z.enum(['user','assistant']), text:selectionTextSchema, comment:selectionCommentSchema,
});
const selectionGroup=<T extends z.ZodType<{text:string}>>(item:T)=>
  z.array(item).min(1).max(8).refine(items=>items.reduce((sum,{text})=>sum+text.length,0)<=16000);
const textSelectionGroup=selectionGroup(textSelectionSchema);
type TextSelection=z.infer<typeof textSelectionSchema>;
type ProjectSelection={kind:'projectUserSelection';source:string;text:string;comment?:string} |
  {kind:'projectTextSelections';version:1;items:TextSelection[]};

const turnSchema = z.object({
  id:z.uuid(), position:z.number().int().positive(), createdAt:z.number(), updatedAt:z.number(),
  message:z.string(), reply:z.string().nullable(), assistant:z.enum(['Vertin','Sonetto']),
  status:z.enum(['queued','running','completed','failed','interrupted','cancelled']), requestId:z.string().nullable(),
  canSelectUserText:z.literal(true).optional(),userSelection:z.object({source:z.uuid(),text:z.string(),comment:z.string().optional()}).optional(),
  userSelectionSource:selectionSourceSchema.optional(),assistantSelectionSource:selectionSourceSchema.optional(),
  textSelections:textSelectionGroup.optional(),
  final:z.string().optional(),modelText:z.string().optional(),
  terminalLabel:z.string().nullish(),deliveryReceipt:z.string().optional(),
  executionAssistant:z.enum(['Vertin','Sonetto']).nullish(),
  owned:z.number().optional(),
  feedback:z.enum(['like','dislike']).nullable().optional(),
  managedCanEdit:z.boolean().optional(),canEdit:z.boolean().optional(),canRetry:z.boolean().optional(),canFeedback:z.boolean().optional(),canFork:z.boolean().optional(),
  canRewind:z.number().optional(),canRewindFiles:z.boolean().optional(),
  rewound:z.literal(true).optional(),
  artifacts:z.array(z.object({id:z.string(),name:z.string(),type:z.string(),mime:z.string(),size:z.number(),
    sha:z.string(),ref:z.string(),created:z.number()})).optional(),
  projectFileArtifacts:z.array(projectFileArtifact).catch([]).optional(),
  attachments:z.array(z.object({attachmentId:z.string(),name:z.string(),mediaType:z.string(),
    bytes:z.number().int().nonnegative()})).optional(),
  stream:z.object({text:z.string()}).optional(),
  subagentStopControls:z.array(z.object({taskId:z.uuid(),executionId:z.uuid()})).optional(),
  subagentStoppedChildren:z.array(z.uuid()).optional(),
  activity:z.array(z.object({
    id:z.string(),seq:z.number().int().positive(),kind:z.enum(['tool','model','subagent','assistant']),
    name:z.string().nullable(),input:z.string().nullable(),output:z.string().nullable(),
    failed:z.number().nullable(),started:z.number(),ended:z.number().nullable(),duration:z.number().nullable(),
  })).default([]),
  // 计划回合：ExitPlanMode 的正文、状态和服务器决定随回合返回，窗口据此出示原生计划卡。
  plan:planSchema.optional(),
});
const historyPageSchema=z.object({revision:z.string().regex(/^[a-f0-9]{64}$/),nextTurn:z.number().int().positive().nullable(),
  nextActivity:z.record(z.string(),z.number().int().positive())});
const todoResultSchema=z.object({todos:z.array(z.object({content:z.string(),status:z.enum(['pending','in_progress','completed'])}))});
const delegationSchema=z.object({title:z.string(),instruction:z.string(),parentToolCallId:z.string()});
const queueSchema=z.object({items:z.array(z.object({id:z.string(),text:z.string(),request:z.string().nullable(),
  state:z.string(),created:z.number(),editor:z.string().nullable(),position:z.number()})),autoDrain:z.boolean()});
const goalSchema=z.object({targetId:z.string(),objective:z.string(),summaryTitle:z.string().nullable(),
  timeUsedSeconds:z.number(),activeRunStartedAtMs:z.number().nullable(),status:z.string(),iteration:z.number(),
  verifications:z.array(z.unknown()).default([]),iterations:z.array(z.unknown()).default([])});
const compactionSchema=z.object({summary:z.string(),tokensBefore:z.number().nullable(),tokensAfter:z.number().nullable(),
  through:z.number(),created:z.number()});
const compactOfferSchema=managedCompactionTargetSchema.extend({model:z.string().min(1),level:z.string().min(1).nullable()});
const compactReceiptSchema=managedCompactionReceiptSchema.extend({version:z.literal(1),sessionId:z.uuid()}).refine(receipt=>
  !['applied','noop'].includes(receipt.state) || receipt.completedAt!==undefined);
const compactSelectionSchema=z.strictObject({providerId:z.literal('project-gateway'),modelId:z.string().min(1),
  options:z.strictObject({reasoningLevel:z.string().min(1)})});
const compactIntentSchema=managedCompactionTargetSchema.extend({managedCompactionVersion:z.literal(1),modelSelection:compactSelectionSchema});
type CompactReceipt=z.infer<typeof compactReceiptSchema>;
function compactAck(receipt:CompactReceipt,revisionAtDecision:number) {
  const {version:_version,commandId,sessionId,...result}=receipt;
  const status=receipt.state==='noop'?'noop' as const:receipt.state==='unknown'?'failed' as const:
    receipt.state==='notDispatched'?'rejected' as const:'accepted' as const;
  return {commandId,status,revisionAtDecision,...(status!=='accepted'?{reasonCode:'sonetto.compact.'+receipt.state}:{}),
    result:{...result,type:'managedCompaction' as const,sessionId:'sess_'+sessionId}};
}
const workflowSchema=z.object({id:z.string(),title:z.string(),status:z.string(),started:z.number(),
  ended:z.number().nullable(),output:z.string().nullable()});
const backgroundSchema=z.object({id:z.string(),kind:z.string().optional(),title:z.string(),status:z.string(),started:z.number(),
  ended:z.number().nullable(),output:z.string().nullable()});
const resourceWaitSchema=z.strictObject({
  stages:z.array(z.enum(['plan','implement','replan'])).min(1).refine(stages=>
    new Set(stages).size===stages.length && (!stages.includes('plan') || stages.length===1)),
});
const guardianResumeTargetSchema=z.object({requestId:z.uuid(),generation:z.number().int().positive(),waitRunId:z.uuid()});
const guardianResumeReceiptSchema=guardianResumeTargetSchema.extend({
  commandId:z.uuid(),runId:z.uuid().nullable(),rejection:z.string().optional(),
}).refine(receipt=>receipt.runId!==receipt.waitRunId && !(receipt.runId && receipt.rejection));
const guardianResumePrefix='guardian-resume:';
const guardianResumeOption='continue-implementation';
type GuardianResumeTarget=z.infer<typeof guardianResumeTargetSchema>;
const teamSchema=z.object({
  roles:z.array(z.object({name:z.string(),code:z.string(),purpose:z.string(),model:z.string()})).default([]),
  tasks:z.array(z.object({title:z.string(),employee:z.string(),review:z.string(),artifact:z.string().optional(),
    turnId:z.string().optional(),sha:z.string().optional(),requestId:z.string().optional(),
    resourceWait:z.unknown().optional().transform(value=>{
      const result=resourceWaitSchema.safeParse(value);
      return result.success ? result.data : undefined;
    }),
    // H 的交付失败回执：必须保留 code/message，窗口才能在原任务行显示失败原因。
    deliveryError:z.object({code:z.string(),message:z.string(),at:z.number(),
      retryable:z.boolean()}).optional()})).default([]),
}).optional();
const attachmentRefSchema=z.object({ref:z.string().min(1),fileName:z.string().min(1),mime:z.string().min(1),
  bytes:z.number().nonnegative(),sourceKind:z.string().optional(),messageCount:z.number().optional(),
  previewRef:z.string().optional()});
const ATTACHMENT_IMAGE_MIMES=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const ATTACHMENT_MAX_IMAGE_BYTES=50*1024*1024;
const ATTACHMENT_MAX_ITEMS=20;
const ATTACHMENT_MAX_BATCH_BYTES=200*1024*1024; // H image-input.ts IMAGE_LIMITS.maxMessageImageBytes
const managedSelections=selectionGroup(z.strictObject({messageId:z.string(),text:selectionTextSchema,comment:selectionCommentSchema}));
function selectionMessageId(session:string,source:string) {return 'sonetto:user:'+session+':'+source;}
function isProjectSlashCommand(text:string) {
  return /^\/[A-Za-z][A-Za-z0-9-]*(?:\s+[\s\S]+)?$/.test(text.trim().replace(/[。！!？?]+$/u,'').trim());
}
function textSelectionMessageId(session:string,role:'user'|'assistant',source:z.infer<typeof selectionSourceSchema>) {
  return ['sonetto','selection-v1',session,role,source.source,source.sourceVersion].join(':');
}
function parseProjectSelections(session:string,raw:unknown):ProjectSelection|null|undefined {
  if(raw===undefined || (Array.isArray(raw) && raw.length===0)) return undefined;
  const parsed=managedSelections.safeParse(raw);
  if(!parsed.success) return null;
  const [first]=parsed.data;
  const legacy=first?.messageId.split(':')[3];
  if(parsed.data.length===1 && legacy && first?.messageId===selectionMessageId(session,legacy) &&
    z.uuid().safeParse(legacy).success) {
    const {text,comment}=first;
    return {kind:'projectUserSelection',source:legacy,text,...(comment!==undefined?{comment}:{})};
  }
  const items:TextSelection[]=[];
  for(const {messageId,text,comment} of parsed.data) {
    const [prefix,format,scope,role,source,sourceVersion,...extra]=messageId.split(':');
    if(prefix!=='sonetto' || format!=='selection-v1' || scope!==session || extra.length) return null;
    const item=textSelectionSchema.safeParse({role,source,sourceVersion,text,comment});
    if(!item.success) return null;
    items.push(item.data);
  }
  return {kind:'projectTextSelections',version:1,items};
}
const guideReceiptSchema=z.object({commandId:z.uuid(),sessionId:z.uuid(),foregroundExecutionId:z.uuid(),message:z.string(),
  admittedAt:z.number().int().nonnegative(),state:z.enum(['queued','delivering','admitted','sent','consumed','rejected','unknown']),
  consumedEventSeq:z.number().int().nonnegative().optional(),receiptSequence:z.number().int().nonnegative().optional()})
  .refine(r=>r.state==='consumed' ? r.consumedEventSeq!==undefined && r.receiptSequence!==undefined :
    r.consumedEventSeq===undefined && r.receiptSequence===undefined);
const queueCommandSchema=z.object({commandId:z.uuid(),sessionId:z.uuid(),foregroundExecutionId:z.uuid(),message:z.string(),
  state:z.enum(['queued','held','promoted']),admittedAt:z.number().int().nonnegative(),turnId:z.uuid().optional()})
  .refine(r=>(r.state==='promoted')===(r.turnId!==undefined));
const queueCapability=z.object({managedQueueCommandVersion:z.literal(1)});
const queueResumeCapability=z.object({managedQueueResumeVersion:z.literal(1)});
const queueResumePolicy=z.strictObject({queueVersion:z.uuid(),autoDrain:z.literal(false),
  pauseReason:z.literal('stopped'),canResume:z.boolean()});
const queueResumeIntent=z.strictObject({managedQueueResumeVersion:z.literal(1),autoDrain:z.literal(true),
  expectedQueueVersion:z.uuid()});
const queueResumeReceiptSchema=z.strictObject({commandId:z.uuid(),sessionId:z.uuid(),
  queueVersion:z.uuid(),disposition:z.literal('armed')});
const queueDeleteVersion=z.string().regex(/^[0-9a-f]{64}$/);
const queueDeleteObservation=z.string().min(1).max(2048).regex(/^[A-Za-z0-9_.-]+$/);
const queueDeleteKey=z.strictObject({queueItemId:z.uuid(),expectedQueueVersion:queueDeleteVersion,
  expectedItemVersion:queueDeleteVersion,expectedPausedBatchVersion:z.uuid().nullable(),observation:queueDeleteObservation});
const queueDeleteIntent=queueDeleteKey.extend({managedQueueDeleteVersion:z.literal(1)});
const queueDeleteProjection=z.strictObject({queueVersion:queueDeleteVersion,
  items:z.array(z.strictObject({queueItemId:z.uuid(),itemVersion:queueDeleteVersion,
    pausedBatchVersion:z.uuid().nullable(),expiresAt:z.number().int().positive(),observation:queueDeleteObservation})).max(8)})
  .refine(({items})=>new Set(items.map(item=>item.queueItemId)).size===items.length);
const queueDeleteReceiptBase=queueDeleteKey.omit({observation:true}).extend({
  version:z.literal(1),commandId:z.uuid(),sessionId:z.uuid()});
const queueDeleteReceipt=z.discriminatedUnion('disposition',[
  queueDeleteReceiptBase.extend({disposition:z.literal('deleted'),queueVersion:queueDeleteVersion,
    pausedBatchVersion:z.uuid().nullable()}),
  queueDeleteReceiptBase.extend({disposition:z.literal('notApplied'),reason:z.literal('observationExpired')}),
]);
const queueEditCapability=z.object({managedQueueEditVersion:z.literal(1)});
const queueEditHeader={'X-Sonetto-Queue-Edit':'1'};
const queueEditReceipt=managedQueueEditReceiptSchema.extend({version:z.literal(1),commandId:z.uuid(),sessionId:z.uuid()})
  .refine(isManagedQueueEditReceipt);
const queueEditOperations=new Map([['lockQueueItemEdit','lock'],['editQueueItem','save'],['releaseQueueItemEdit','release']] as const);
const queueReorderCapability=z.object({managedQueueReorderVersion:z.literal(1)});
const queueReorderIntent=managedQueueReorderKeySchema.extend({managedQueueReorderVersion:z.literal(1)});
const queueReorderReceipt=managedQueueReorderReceiptSchema.extend({version:z.literal(1),commandId:z.uuid(),sessionId:z.uuid()})
  .refine(isManagedQueueReorderReceipt);
const queueSendNowObservation=z.string().max(2048).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
const queueSendNowOffer=z.strictObject({queueItemId:z.uuid(),itemVersion:queueDeleteVersion,pausedBatchVersion:z.uuid().nullable(),
  foregroundExecutionId:z.uuid(),observation:queueSendNowObservation,expiresAt:z.number().int().positive()});
const queueSendNowProjectionSchema=z.strictObject({queueVersion:queueDeleteVersion,items:z.array(queueSendNowOffer).max(8)})
  .refine(({items})=>new Set(items.map(item=>item.queueItemId)).size===items.length);
const queueSendNowCapabilitySchema=z.object({managedQueueSendNowVersion:z.literal(1)});
const queueSendNowTarget=z.strictObject({queueItemId:z.uuid(),expectedQueueVersion:queueDeleteVersion,
  expectedItemVersion:queueDeleteVersion,expectedPausedBatchVersion:z.uuid().nullable(),expectedForegroundExecutionId:z.uuid()});
const queueSendNowKeySchema=queueSendNowTarget.extend({observation:queueSendNowObservation});
type QueueSendNowKey=z.infer<typeof queueSendNowKeySchema>;
export const queueSendNowIntentSchema=queueSendNowKeySchema.extend({managedQueueSendNowVersion:z.literal(1)});
function queueSendNowDispositions<S extends z.ZodRawShape>(scope:S) {
  const base=queueSendNowTarget.extend(scope);
  return z.discriminatedUnion('disposition',[
    base.extend({disposition:z.literal('waitingForExit')}),
    base.extend({disposition:z.literal('ready')}),
    base.extend({disposition:z.literal('promoted'),turnId:z.uuid()}),
    base.extend({disposition:z.literal('held'),reason:z.enum(['exitUnverified','scopeChanged'])}),
    base.extend({disposition:z.literal('notApplied'),reason:z.literal('observationExpired')}),
  ]);
}
const queueSendNowReceiptSchema=queueSendNowDispositions({version:z.literal(1),commandId:z.uuid(),sessionId:z.uuid()});
const queueCompactBinding=z.strictObject({admissionTargetId:z.uuid(),observation:queueSendNowObservation});
const queueCompactEnqueueKey=queueCompactBinding.extend({operation:z.literal('enqueue')});
const queueCompactPromoteKey=queueCompactBinding.extend({operation:z.literal('promote'),queueItemId:z.uuid()});
const queueCompactKey=z.discriminatedUnion('operation',[queueCompactEnqueueKey,queueCompactPromoteKey]);
type QueueCompactKey=z.infer<typeof queueCompactKey>;
const queueCompactIntent=z.discriminatedUnion('operation',[
  queueCompactEnqueueKey.extend({managedQueueCompactionVersion:z.literal(1)}),
  queueCompactPromoteKey.extend({managedQueueCompactionVersion:z.literal(1)}),
]);
const queueCompactModel={model:z.string().min(1),level:z.string().min(1).nullable()};
const queueCompactOfferFields={...queueCompactModel,pausedBatchVersion:z.uuid().nullable(),expiresAt:z.number().int().positive()};
const queueCompactProjection=z.strictObject({
  order:z.array(z.uuid()).max(16),
  items:z.array(z.strictObject({kind:z.literal('compact'),queueItemId:z.uuid(),admissionTargetId:z.uuid(),
    state:z.enum(['queued','held','selected']),...queueCompactModel,admittedAt:z.number().int().nonnegative(),
    promote:queueCompactPromoteKey.extend(queueCompactOfferFields).optional()})).max(8),
  enqueue:queueCompactEnqueueKey.extend(queueCompactOfferFields).optional(),
  active:z.strictObject({queueItemId:z.uuid(),sourceTurnId:z.uuid(),state:z.enum(['running','stopping','unknown']),
    canStop:z.boolean(),acceptsQueue:z.boolean()}).optional(),
});
const queueCompactHProjection=queueCompactProjection.extend({queueDelete:queueDeleteProjection,
  queueReorder:managedQueueReorderProjectionSchema});
const queueCompactStage=z.strictObject({operation:z.enum(['enqueue','promote']),queueItemId:z.uuid(),admissionTargetId:z.uuid(),
  state:z.enum(['queued','held','selected','running','stopping','applied','noop','unknown','notDispatched','deleted']),
  sourceTurnId:z.uuid().optional(),completedAt:z.number().int().nonnegative().optional()});
const queueCompactAbsent=z.strictObject({state:z.literal('notApplied'),reason:z.literal('observationExpired')});
function queueCompactReceipt<S extends z.ZodRawShape>(scope:S) {
  return z.union([queueCompactStage.extend(scope).refine(receipt=>{
    const started=['running','stopping','applied','noop','unknown'].includes(receipt.state);
    const settled=['applied','noop','notDispatched'].includes(receipt.state);
    return started===(receipt.sourceTurnId!==undefined) &&
      (receipt.state==='unknown' || settled===(receipt.completedAt!==undefined));
  }),queueCompactAbsent.extend(scope)]);
}
const queueCompactHReceipt=queueCompactReceipt({version:z.literal(1),commandId:z.uuid(),sessionId:z.uuid()});
const queueCompactResult=queueCompactReceipt({type:z.literal('managedQueueCompaction'),sessionId:z.string()});

const admissionPreset=z.enum(['standard','minimal']);
const admissionTemplateId=z.string().regex(/^[a-z0-9-]{1,64}$/);
const admissionTemplateVersion=z.string().regex(/^[!-~]{1,128}$/);
const admissionVersion=z.literal(1);
export const sessionAdmissionChoiceSchema=z.strictObject({
  template:z.strictObject({id:admissionTemplateId,expectedVersion:admissionTemplateVersion}).nullable(),
  preset:admissionPreset.optional(),
});
const frozenSessionConfiguration=z.strictObject({version:admissionVersion,state:z.literal('frozen'),
  template:z.strictObject({id:admissionTemplateId,version:admissionTemplateVersion}).nullable(),
  preset:admissionPreset,presetSource:z.enum(['explicit','template','project']),
}).refine(value=>value.presetSource!=='template' || value.template!==null);
const sessionConfigurationSchema=z.union([
  z.strictObject({version:admissionVersion,state:z.literal('draft')}),frozenSessionConfiguration,
]);
const admissionCapabilitiesSchema=z.strictObject({version:admissionVersion,receiptVersion:admissionVersion,defaultPreset:admissionPreset,
  presets:z.array(z.strictObject({id:admissionPreset,name:z.string().min(1)})),templatesAvailable:z.boolean(),
}).refine(value=>value.presets.length===2 && new Set(value.presets.map(preset=>preset.id)).size===2);
const admissionTemplateList=z.object({templates:z.array(z.object({id:admissionTemplateId,name:z.string().min(1),
  version:admissionTemplateVersion,defaultPreset:admissionPreset.optional(),
}))}).refine(value=>new Set(value.templates.map(template=>template.id)).size===value.templates.length);
const managedAdmissionResult=z.strictObject({type:z.literal('managedSessionAdmission'),
  sessionId:z.string(),turnId:z.uuid(),sessionConfiguration:frozenSessionConfiguration});
const teamWorkState=z.strictObject({version:z.literal(1),phase:z.enum(['draft','discussion','started','unavailable']),
  start:z.strictObject({requestId:z.uuid().nullable(),source:z.enum(['user','leader','sonetto','workflow','history']),
    sourceTurnId:z.uuid(),startedAt:z.number().int().nonnegative()}).nullable()}).refine(value=>
  (value.phase==='started')===(value.start!==null) && (!value.start || (value.start.source==='history')===(value.start.requestId===null)));
const teamWorkView=z.strictObject({teamWork:teamWorkState,sessionConfiguration:sessionConfigurationSchema.optional()});
const teamWorkReceipt=z.strictObject({requestId:z.uuid(),sessionId:z.uuid(),turnId:z.uuid().nullable(),teamWork:teamWorkState});
const teamWorkResult=z.strictObject({type:z.literal('managedTeamWorkStart'),sessionId:z.string(),turnId:z.uuid().nullable(),
  teamWork:teamWorkState,sessionConfiguration:frozenSessionConfiguration.optional()});
const admissionCreatedResult=z.strictObject({type:z.literal('createSession'),
  sessionId:z.string(),managedSessionAdmissionVersion:admissionVersion});

// Add the managed Send Now fields at the G boundary. The frozen Native checkout still
// supplies the ordinary envelope, command, query and conversation schemas.
const sendNowResult=queueSendNowDispositions({type:z.literal('managedQueueSendNow'),sessionId:z.string()});
export const commandAckSchema=upstreamCommandAckSchema.extend({
  result:z.union([admissionCreatedResult,managedAdmissionResult,teamWorkResult,upstreamCommandAckSchema.shape.result.unwrap(),
    sendNowResult,queueCompactResult]).optional(),
});
const commandKey=upstreamCommandsQueryParamsSchema.shape.commands.element.safeExtend({
  managedQueueSendNow:queueSendNowKeySchema.optional(),
  managedQueueCompaction:queueCompactKey.optional(),
  managedSessionAdmissionVersion:admissionVersion.optional(),
  managedTeamWorkStartVersion:admissionVersion.optional(),
});
export const commandsQueryParamsSchema=upstreamCommandsQueryParamsSchema.safeExtend({
  commands:z.array(commandKey).min(1).max(64),
});
const queryItem=upstreamCommandsQueryResultSchema.shape.results.element;
export const commandsQueryResultSchema=upstreamCommandsQueryResultSchema.extend({
  results:z.array(z.strictObject({...queryItem.shape,key:commandKey,result:z.union([commandAckSchema,z.literal('unknown')])})
    .refine(item=>!item.turn || item.key.sessionId!==null,'global commands carry no turn')).min(1).max(64),
});
const [snapshotPayload,deltaPayload]=upstreamConversationTopicFrameSchema.shape.payload.options;
const upstreamSnapshot=snapshotPayload.shape.snapshot;
const conversationTopicFrameSchema=upstreamConversationTopicFrameSchema.safeExtend({
  payload:z.discriminatedUnion('kind',[snapshotPayload.safeExtend({snapshot:upstreamSnapshot.safeExtend({
    config:upstreamSnapshot.shape.config.safeExtend({sessionConfiguration:sessionConfigurationSchema.optional()}),
    control:upstreamSnapshot.shape.control.safeExtend({
      managedQueueSendNowVersion:z.literal(1).optional(),queueSendNow:queueSendNowProjectionSchema.optional(),
      managedQueueCompactionVersion:z.literal(1).optional(),queueCompaction:queueCompactProjection.optional(),
    }),
  })}),deltaPayload]),
});
const removedQueueReceipt=z.strictObject({commandId:z.uuid(),sessionId:z.uuid(),foregroundExecutionId:z.uuid(),
  admittedAt:z.number().int().nonnegative(),state:z.literal('deleted')});
const guideCapability=z.object({managedGuideCommandVersion:z.literal(1)});
const guideFallbackCapability=z.object({managedGuideQueueFallbackVersion:z.literal(1)});
const guideInput=z.strictObject({managedGuideCommandVersion:z.literal(1),requestedDelivery:z.literal('guide'),
  managedGuideQueueFallbackVersion:z.literal(1).optional(),
  expectedForegroundExecutionId:z.uuid(),text:z.string().min(1),mode:z.literal('build').optional(),planEnabled:z.literal(false).optional(),
  modelSelection:z.object({providerId:z.string(),modelId:z.string(),options:z.record(z.string(),z.unknown())}).optional(),
  attachments:z.tuple([]).optional(),genUiContext:z.tuple([]).optional(),conversationQuotes:z.tuple([]).optional()});
const queueInput=guideInput.omit({managedGuideCommandVersion:true,managedGuideQueueFallbackVersion:true})
  .extend({managedQueueCommandVersion:z.literal(1),requestedDelivery:z.literal('queue'),
    managedQueueIdleEditObservation:managedQueueEditObservationSchema.optional()});
const sendInputSchema=z.object({text:z.string().optional(),mode:z.string().optional(),planEnabled:z.boolean().optional(),
  images:z.array(z.object({data:z.string(),mimeType:z.string(),name:z.string().optional()})).optional(),
  attachments:z.array(attachmentRefSchema).max(ATTACHMENT_MAX_ITEMS).optional()});
function jsonValue(value:string|null):unknown {
  try { return JSON.parse(value??''); } catch { return undefined; }
}

function toolOutput(name: string | null, text: string) {
  let result: Record<string,unknown>;
  try { result=JSON.parse(text); } catch { return {text}; }
  if (!result || typeof result!=='object') return {text};
  if (name==='run_project_test' && typeof result.exitCode==='number' && typeof result.output==='string') {
    const output='退出码 '+result.exitCode+'\n'+result.output;
    return typeof result.truncated==='boolean' ? {text:output,display:{kind:'bash_output',output,truncated:result.truncated}} : {text:output};
  }
  if (name==='edit_project_text' && typeof result.file==='string' && typeof result.line==='number' &&
      typeof result.removed==='string' && typeof result.inserted==='string' && result.truncated===false) {
    const oldLines=result.removed.split(/\r?\n/), newLines=result.inserted.split(/\r?\n/);
    return {text:result.file,display:{kind:'file_diff',filePath:result.file,additions:newLines.length,deletions:oldLines.length,
      structuredPatch:[{oldStart:result.line,newStart:result.line,oldLines:oldLines.length,newLines:newLines.length,
        lines:[...oldLines.map(line=>'-'+line),...newLines.map(line=>'+'+line)]}]}};
  }
  if (name==='read_project_lines' && typeof result.text==='string') return {text:result.text};
  if (name==='list_project_files' && Array.isArray(result.entries))
    return {text:result.entries.map(entry=>entry.name).join('\n')};
  if (name==='create_project_file' && typeof result.file==='string') return {text:'已写入 '+result.file};
  return {text};
}

// H 的审批投影字段随风险类型变化；只取原生权限卡需要的部分，坏行丢弃而不是整份失败。
const approvalRowSchema=z.object({
  id:z.string(),sessionId:z.string(),turnId:z.string(),version:z.string(),status:z.string(),
  kind:z.string().optional(),risk:z.string().optional(),
  target:z.string().nullable().optional(),consequence:z.string().nullable().optional(),
  explanation:z.string().nullable().optional(),command:z.string().nullable().optional(),
  workdir:z.string().nullable().optional(),active:z.boolean().optional(),
  canApprove:z.boolean().optional(),canDeny:z.boolean().optional(),createdAt:z.number().optional(),
});
type ApprovalRow=z.infer<typeof approvalRowSchema>;
const approvalDecisionSchema=approvalRowSchema.pick({id:true,sessionId:true,version:true,status:true})
  .extend({turnId:z.string().optional()});
type ApprovalTarget=Pick<ApprovalRow,'id'|'sessionId'|'turnId'|'version'>;
type ApprovalDecision='approve'|'deny';
type ApprovalResult={status:'accepted'} | {status:'stale'|'rejected';reasonCode:string};
type ApprovalAttempt={
  target:ApprovalTarget;
  interactionId:string;
  decision:ApprovalDecision;
  revisionAtDecision:number;
  firstReply:Promise<ApprovalResult|null>;
};
const approvalAnswerSchema=z.object({interactionId:z.string(),answer:z.object({optionId:z.enum(['allowOnce','deny'])})});

function isOrdinaryApproval(row:Pick<ApprovalRow,'kind'|'risk'>) {
  return row.kind!=='phone_approval' && row.risk!=='phone_guarded_click';
}

function matchesApproval(target:ApprovalTarget, row:z.infer<typeof approvalDecisionSchema>) {
  return row.id===target.id && row.sessionId===target.sessionId && row.version===target.version &&
    (row.turnId===undefined || row.turnId===target.turnId);
}

function confirmsDecision(decision:ApprovalDecision,status:string) {
  return decision==='approve' ? status==='approved' || status==='consumed' : status==='denied';
}
function approvalRows(rows:readonly unknown[]) {
  return rows.flatMap(row=>{const parsed=approvalRowSchema.safeParse(row);return parsed.success?[parsed.data]:[]});
}

// 项目工具对模型暴露的是项目语义名；工作台按 ZCode 原生工具卡呈现，需要映射回原生名与原生字段，
// 否则未登记的工具名会掉进通用兜底卡，既没有「已读取/已编辑/已写入/已执行」的动词，也不能展开详情。
const NATIVE_TOOL_NAMES: Record<string,string> = {
  // 原生没有独立的目录列举工具；目录列举在原生里就是「已读取 <目录>」（Read 的 directory 形态）。
  list_project_files:'Read', read_project_lines:'Read', edit_project_text:'Edit',
  create_project_file:'Write', run_project_test:'Bash', update_project_todos:'TodoWrite', todo_write:'TodoWrite',
};
function nativeToolName(name: string | null | undefined) {
  return name ? NATIVE_TOOL_NAMES[name] ?? name : name;
}
function nativeToolInput(name: string | null, input: unknown, workspace: string): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const value = input as Record<string, unknown>;
  const text = (key: string) => typeof value[key] === 'string' ? value[key] as string : undefined;
  // 原生卡片用绝对路径打开代码查看器；展示名由渲染器相对 workspacePath 截短。
  const absolute = (path: string) => resolve(workspace, path);
  if (name === 'list_project_files') {
    const path = text('path') ?? '.';
    // 目录列举走原生 Read 的 directory 形态：卡片显示「已读取 <目录>」，点开是文件列表。
    return {file_path: absolute(path), type: 'directory'};
  }
  if (name === 'read_project_lines') return {
    file_path: absolute(text('path') ?? ''), offset: typeof value.start === 'number' ? value.start : 1,
    limit: typeof value.count === 'number' ? value.count : 50,
  };
  if (name === 'edit_project_text') return {
    file_path: absolute(text('path') ?? ''), old_string: text('oldText'), new_string: text('newText'),
  };
  if (name === 'create_project_file') return {file_path: absolute(text('path') ?? ''), content: text('text')};
  if (name === 'run_project_test') {
    const args = Array.isArray(value.args) ? value.args.filter(item => typeof item === 'string') : [];
    const command = [text('command'), ...args].filter(Boolean).join(' ');
    return {command, cwd: absolute(text('directory') ?? '.')};
  }
  return input;
}

type ManagedArchiveRow = {taskId:string;title:string;createdAt:number;updatedAt:number;version:string;archived:boolean;
  status:'running'|'completed'|'error'|null};
export async function openProjectHost(file: string, {managed=false,ordinaryTask=false,assistantScope}:{
  managed?:boolean;ordinaryTask?:boolean;assistantScope?:AssistantScope
}={}, taskSession?:string) {
  const config = configSchema.parse(JSON.parse(await readFile(file,'utf8')));
  const origin = new URL(config.origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.username || origin.password)
    throw Error('Project workbench requires the local chat service or its loopback tunnel.');
  const workspacePath = await realpath(config.workspace);
  const copy = managed && !assistantScope && protectedProjectCopy(file,workspacePath,config);
  async function copyCurrent() {
    try {
      return Boolean(copy && copy.stillBound() && matchesProjectCopy(copy.copy,
        await request('workbench',undefined,config.session,{'x-sonetto-worker-copy':copy.copy.enrollmentId})) && copy.stillBound());
    } catch { return false; }
  }
  const id = assistantScope?.target.sessionId.slice(5) ?? taskSession ?? config.session;
  const sessionId = 'sess_'+id, nonce = randomUUID(), epoch = randomUUID();
  const expectedProject=assistantScope ? '@secretaries' : config.project;
  const expectedRole=assistantScope?.target.role??'Vertin';
  const conversationScope={session:z.literal(id),project:z.literal(expectedProject),role:z.literal(expectedRole)};
  const branches = new Set([sessionId]);
  // 计划决定由 H 的 `/v1/turns/{turnId}/plan/decision` 独占，本机不再落盘决定或请求映射。
  // H 的 requestId 要求 UUID：v4 commandId 默认已是 uuidv7；非 UUID 时按 commandId 稳定
  // 派生同一个 UUID，重试才会命中 H 的幂等记录，而不是另建一次决定。
  function planRequestId(commandId:string) {
    const lower=commandId.toLowerCase();
    if(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(lower)) return lower;
    const hash=createHash('sha256').update('sonetto.plan-decision:'+commandId).digest('hex');
    return `${hash.slice(0,8)}-${hash.slice(8,12)}-5${hash.slice(13,16)}-8${hash.slice(17,20)}-${hash.slice(20,32)}`;
  }
  // 输入附件的字节只在本机缓存：桌面选图给绝对路径（零上传），粘贴截图走
  // begin/chunk/commit 落到 profile 的 attachments/，发送时再转成后端 images[]。
  const attachmentsDir=join(dirname(file),'attachments');
  type UploadOwner={sessionId:string;uploadId:string;connectionId?:string};
  const uploadKey=(p:UploadOwner)=>managed ? JSON.stringify([p.sessionId,p.connectionId,p.uploadId]) : p.uploadId;
  const uploads=new Map<string,{uploadId:string;sessionId:string;fileName:string;mime:string;totalBytes:number;
    totalChunks:number;checksum:string;chunks:Map<number,Buffer>;received:number;expires:number;ref?:string;verified?:Buffer}>();
  function ownedUpload(params:UploadOwner) {
    if(managed) for(const [key,row] of uploads) if(!row.ref && row.expires<=Date.now()) uploads.delete(key);
    if(managed && (!params.connectionId || params.sessionId!==sessionId)) throw Error('sonetto.workbench.attachment_upload_unknown');
    return uploads.get(uploadKey(params));
  }
  // Process-local committed bytes: no renderer path or previously cached file can authorize a managed send.
  function stagedMessageImages(target:string,items?:z.infer<typeof attachmentRefSchema>[]) {
    if(!items?.length) return undefined;
    let total=0;
    const matches=items.map(item=>{
      const row=[...uploads.values()].find(row=>row.sessionId===target && row.ref===item.ref && row.verified);
      if(!row?.verified || row.fileName!==item.fileName || row.mime!==item.mime || row.totalBytes!==item.bytes)
        throw Error('sonetto.workbench.attachment_invalid');
      total+=row.totalBytes;
      if(total>ATTACHMENT_MAX_BATCH_BYTES) throw Error('sonetto.workbench.attachment_limit');
      return {bytes:row.verified,mimeType:row.mime,name:row.fileName};
    });
    return matches.map(({bytes,...meta})=>({...meta,data:bytes.toString('base64')}));
  }
  const attachmentCache=new Map<string,Promise<{bytes:Buffer;mediaType:string}>>();
  function assertAttachmentSession(target:string) {
    if(!branches.has(target)) throw Error('Unknown project session.');
  }
  async function projectAttachment(session:string,ref:string) {
    const key=session+'|'+ref;
    const cached=attachmentCache.get(key);
    if(cached) return cached;
    const pending=(async()=>{
      const api=new URL('/v1/sessions/'+session+'/attachments/'+encodeURIComponent(ref),origin);
      const token=config.pairingToken ?? process.env.SONETTO_WORKBENCH_PAIRING_TOKEN;
      const response=await fetch(api,{redirect:'error',signal:AbortSignal.timeout(15000),
        headers:token?{authorization:'Bearer '+token}:{}});
      if(!response.ok) throw Error('Project attachment HTTP '+response.status);
      return {bytes:Buffer.from(await response.arrayBuffer()),
        mediaType:response.headers.get('content-type')??'application/octet-stream'};
    })();
    attachmentCache.set(key,pending);
    while(attachmentCache.size>8) attachmentCache.delete(attachmentCache.keys().next().value!);
    try { return await pending; } catch (error) { attachmentCache.delete(key); throw error; }
  }
  // Managed preview prefetch of an already-sent H original. Only an immutable `sha256:<hex>` ref is
  // accepted, always from the bound session on the fixed loopback origin, and the body is held to the
  // upstream image preview cap. This cache is separate from the legacy send cache above: offset 0
  // always re-reads H so a buffer from an earlier open cannot stand in for current authorization,
  // while later chunks reuse that one fresh read for a short TTL and a small byte budget.
  const MANAGED_READ_REF=/^sha256:[0-9a-f]{64}$/;
  const managedReadCache=new Map<string,{bytes:Buffer;mediaType:string;fetchedAt:number}>();
  async function fetchManagedOriginal(ref:string) {
    const api=new URL('/v1/sessions/'+id+'/attachments/'+encodeURIComponent(ref),origin);
    if(api.origin!==origin.origin) throw Error('sonetto.workbench.attachment_read_unavailable');
    const token=config.pairingToken ?? process.env.SONETTO_WORKBENCH_PAIRING_TOKEN;
    const response=await fetch(api,{redirect:'error',signal:AbortSignal.timeout(15000),
      headers:token?{authorization:'Bearer '+token}:{}}).catch(()=> {
        throw Error('sonetto.workbench.attachment_read_unavailable');
      });
    const mediaType=(response.headers.get('content-type')??'').split(';')[0]!.trim().toLowerCase();
    const declared=Number(response.headers.get('content-length'));
    // Native image preview uses attachmentMaxBytes, not the larger video preview cap.
    if(!response.ok || !ATTACHMENT_IMAGE_MIMES.has(mediaType) || declared>limits.attachmentMaxBytes) {
      await response.body?.cancel().catch(()=>undefined);
      if(!response.ok && response.status!==404) throw Error('sonetto.workbench.attachment_read_unavailable');
      throw Error('sonetto.workbench.attachment_read_denied');
    }
    const reader=response.body?.getReader();
    if(!reader) throw Error('sonetto.workbench.attachment_read_unavailable');
    const parts:Uint8Array[]=[]; let total=0;
    try {
      for(;;) {
        const {done,value}=await reader.read();
        if(done) break;
        total+=value.byteLength;
        if(total>limits.attachmentMaxBytes) throw Error('sonetto.workbench.attachment_read_denied');
        parts.push(value);
      }
    } catch(error) {
      try { await reader.cancel(); } catch { /* the refused body is never reused */ }
      throw error instanceof Error && error.message.startsWith('sonetto.workbench.attachment_read_')
        ? error : Error('sonetto.workbench.attachment_read_unavailable');
    }
    if(!total) throw Error('sonetto.workbench.attachment_read_unavailable');
    return {bytes:Buffer.concat(parts,total),mediaType};
  }
  async function managedAttachmentRead(params:{sessionId:string;ref:string;offset:number;limit:number}) {
    if(params.sessionId!==sessionId || !MANAGED_READ_REF.test(params.ref) ||
      !Number.isSafeInteger(params.offset) || params.offset<0 ||
      !Number.isSafeInteger(params.limit) || params.limit<1 || params.limit>limits.attachmentChunkMaxBytes)
      throw Error('sonetto.workbench.attachment_read_denied');
    const key=sessionId+'|'+params.ref; // exact bound session + immutable digest
    if(params.offset>0) {
      const cached=managedReadCache.get(key);
      if(cached && Date.now()-cached.fetchedAt<=limits.attachmentReadCacheTtlMs) return cached;
      managedReadCache.delete(key);
      throw Error('sonetto.workbench.attachment_read_denied'); // continuations need a fresh offset-0 read
    }
    // A failed new read must not leave the previous authorization available for later chunks.
    managedReadCache.delete(key);
    const fresh=await fetchManagedOriginal(params.ref);
    managedReadCache.set(key,{...fresh,fetchedAt:Date.now()});
    while(managedReadCache.size>4 ||
      [...managedReadCache.values()].reduce((sum,row)=>sum+row.bytes.length,0)>limits.attachmentReadCacheMaxBytes)
      managedReadCache.delete(managedReadCache.keys().next().value!);
    return fresh;
  }
  async function attachmentImageBytes(item:z.infer<typeof attachmentRefSchema>) {
    const mime=item.mime.split(';')[0]!.trim().toLowerCase();
    if(!ATTACHMENT_IMAGE_MIMES.has(mime)) throw Error('sonetto.workbench.image_type_unsupported');
    let bytes:Buffer;
    if(item.ref.startsWith('sonetto:sha256:')) {
      const hex=item.ref.slice('sonetto:sha256:'.length);
      if(!/^[0-9a-f]{64}$/.test(hex)) throw Error('sonetto.workbench.attachment_invalid');
      bytes=await readFile(join(attachmentsDir,hex));
    } else if(/^(?:[a-z]:[\\/]|\/)/i.test(item.ref)) {
      bytes=await readFile(item.ref);
    } else throw Error('sonetto.workbench.attachment_unreadable');
    if(bytes.length>ATTACHMENT_MAX_IMAGE_BYTES) throw Error('sonetto.workbench.image_too_large');
    return {data:bytes.toString('base64'),mimeType:mime,name:item.fileName};
  }
  async function imagesFromAttachments(items?:z.infer<typeof attachmentRefSchema>[]) {
    if(!items?.length) return undefined;
    if(items.length>ATTACHMENT_MAX_ITEMS) throw Error('sonetto.workbench.attachment_limit');
    return Promise.all(items.map(attachmentImageBytes));
  }
  let followupMode:'queue'|'guide'='queue';
  const snapshots = new Map<string, ReturnType<typeof conversation>>();
  // 原生计划弹窗只带 interactionId；决定时要用回该计划的回合与活动标识。
  // 最近一次快照按回合聚合的文件变更；conversationFileChangesV4 按 turnId 直接读这里。
  const previews=new Map<string,Promise<unknown>>();
  const shownPreviews=new Map<string,{source:string;rowId:number;epoch:string;commandId?:string}>();
  const applyV1=z.object({managedFileRewindApplyVersion:z.literal(1)});
  type TurnFileChange=ReturnType<typeof fileChangesFromActivity>[number];
  const fileChangesByTurn = new Map<string,TurnFileChange[]>();
  let lastCapabilities:unknown=null;
  // 最近一次成功快照的 revision：已确认落 H 的发送即使随后展示快照失败，也按它回报。
  let lastRevision=0;
  let observedDefaultCompactSelection:z.infer<typeof compactSelectionSchema>|undefined;
  const compactFlights=new Map<string,{intent:string,result:Promise<ReturnType<typeof compactAck>|null>}>();
  const uncertainCompactions=new Set<string>();
  let latestTeam:z.infer<typeof teamSchema>=undefined;
  // workbench 的 team 投影不带 sourceTurnId；从任务接口低频补齐“任务 → 原消息回合”的锚点。
  let teamTurns=new Map<string,string>();
  let guardianResumeTargets=new Map<string,GuardianResumeTarget>();
  let teamTurnsAt=0;
  let lastGuardianWaits='';
  async function refreshTeamTurns(waits: string) {
    if(Date.now()-teamTurnsAt<15000 && lastGuardianWaits===waits) return;
    teamTurnsAt=Date.now();
    lastGuardianWaits=waits;
    guardianResumeTargets=new Map();
    try {
      // H 的任务员工名来自项目角色缓存；先读一次 /roles 预热，否则窗口会先显示 actor
      // （如 developer）而不是「派工执行员」，要等用户打开设置页才纠正。
      const [detail] = await Promise.all([
        request('workbench/team/tasks'),
        request('workbench/team/roles').catch(()=>null),
      ]);
      // H 的 tasks 把 requestId 放在 sonetto 里；两种形状都要认，否则任务永远拿不到原回合锚点。
      const parsed=z.object({tasks:z.array(z.object({requestId:z.string().optional(),sourceSessionId:z.string().optional(),
        sonetto:z.object({requestId:z.string().optional(),sourceTurnId:z.string(),generation:z.number().optional()}).optional()}).passthrough()).default([])})
        .parse(detail);
      teamTurns=new Map(parsed.tasks.flatMap(task=>{
        if(task.sourceSessionId!==undefined && task.sourceSessionId!==id) return [];
        const requestId=task.requestId??task.sonetto?.requestId;
        if(managed && task.sourceSessionId===id && task.status==='blocked' &&
           resourceWaitSchema.safeParse(task.resourceWait).data?.stages.includes('implement') &&
           z.uuid().safeParse(task.sonetto?.sourceTurnId).success &&
           task.sonetto?.requestId===requestId) {
          const target=guardianResumeTargetSchema.safeParse({requestId,generation:task.sonetto?.generation,
            waitRunId:task.implementationWaitRunId});
          if(target.success) guardianResumeTargets.set(target.data.requestId,target.data);
        }
        return requestId && task.sonetto?.sourceTurnId ? [[requestId,task.sonetto.sourceTurnId] as const] : [];
      }));
    } catch { /* 统一后端未提供任务接口时保持空锚点 */ }
  }
  const initialSelection = {providerId:'project-gateway',modelId:config.model,options:{reasoningLevel:'high'}};
  async function request(path: string, body?: object, session=id, readHeaders?: Record<string,string>, timeoutMs=8000) {
    if(assistantScope) {
      if(session!==id || !/^workbench(?:\?|$)/.test(path)) throw Error('assistant_session_route_not_supported');
      path=assistantScopePath(assistantScope)+path;
      readHeaders={'x-sonetto-assistant-authority':assistantScope.authorityId};
    }
    // 计划决策在 /v1/turns/{turnId}/…，不在会话前缀下；允许绝对 /v1/ 路径。
    const api = path.startsWith('/v1/') ? origin : new URL('/v1/sessions/'+session+'/',origin);
    const token = config.pairingToken ?? process.env.SONETTO_WORKBENCH_PAIRING_TOKEN;
    const response = await fetch(new URL(path,api),{method:body?'POST':'GET',redirect:'error',
      signal:AbortSignal.timeout(timeoutMs), headers:{...readHeaders,...(token ? {authorization:'Bearer '+token} : {}),
        ...(body ? {'content-type':'application/json'} : {})}, ...(body ? {body:JSON.stringify(body)} : {})});
    if (!response.ok) {
      // 非 2xx 的 JSON error 映射成业务 code；调用方按 H 的真实错误分类，
      // 不再把 404 当“接口不存在”做本机兜底。
      let code:string|undefined;
      try {
        const detail=await response.json() as {error?:unknown};
        if(typeof detail?.error==='string') code=detail.error;
      } catch { /* 非 JSON 错误体保持无 code */ }
      const error=Error('Project chat HTTP '+response.status) as Error & {status?:number;code?:string};
      error.status=response.status;
      if(code) error.code=code;
      throw error;
    }
    return response.json();
  }
  const marketPath='/v1/workbench/windows-plugin-market/v1/'+config.session+'/';
  async function marketCapabilities() {
    if (!managed || assistantScope || !config.project.startsWith('windows-')) return null;
    try { return marketCapability.safeParse(await request(marketPath+'capabilities')).data??null; }
    catch { return null; }
  }
  async function readCompaction(commandId:string,sourceTurnId:string,observation?:string) {
    const body=observation===undefined ? undefined : {version:1,observation};
    let raw;
    try { raw=await request('workbench/compact-commands/'+commandId,body); }
    catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!body && status===404 && ['project_compaction_not_found','not_found'].includes(code??'')) return null;
      throw error;
    }
    const receipt=compactReceiptSchema.parse(raw);
    if(receipt.commandId!==commandId || receipt.sessionId!==id || receipt.sourceTurnId!==sourceTurnId)
      throw Error('compaction_receipt_scope_mismatch');
    return receipt;
  }
  async function readQueueResume(commandId:string,expectedVersion:string,revision:number,submit=false) {
    let raw;
    try {
      raw=await request('workbench/queue-resume-commands/'+commandId,
        submit?{expectedQueueVersion:expectedVersion,autoDrain:true}:undefined);
    } catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_queue_resume_not_found') return null;
      throw error;
    }
    const receipt=queueResumeReceiptSchema.parse(raw);
    if(receipt.commandId!==commandId || receipt.sessionId!==id || receipt.queueVersion===expectedVersion)
      throw Error('conflicting queue resume receipt');
    return {commandId,status:'accepted' as const,revisionAtDecision:revision,
      result:{type:'managedQueueResume' as const,sessionId,queueVersion:receipt.queueVersion,disposition:receipt.disposition}};
  }
  type QueueResumeAck=NonNullable<Awaited<ReturnType<typeof readQueueResume>>>;
  type QueueResumeFailure={commandId:string;status:'stale'|'rejected';revisionAtDecision:number;reasonCode:string};
  const resumeFlights=new Map<string,{expectedVersion:string;result:Promise<QueueResumeAck|QueueResumeFailure>}>();
  const uncertainResumes=new Set<string>();
  type QueueDeleteKey=z.infer<typeof queueDeleteKey>;
  let queueDeleteSupport:boolean|undefined;
  async function supportsQueueDelete() {
    if(!managed || !ordinaryTask) return false;
    if(queueDeleteSupport===undefined) await snapshot();
    return queueDeleteSupport===true;
  }
  async function readQueueDelete(commandId:string,key:QueueDeleteKey,revision:number,submit=false) {
    let raw;
    try {
      raw=await request('workbench/queue-delete-commands/'+commandId,submit?{version:1,...key}:undefined,
        id,submit?undefined:{'X-Sonetto-Queue-Delete-Observation':key.observation});
    } catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_queue_delete_not_found') return null;
      throw error;
    }
    const {version,commandId:actualId,sessionId:actualSession,...result}=queueDeleteReceipt.parse(raw);
    if(actualId!==commandId || actualSession!==id || result.queueItemId!==key.queueItemId ||
      result.expectedQueueVersion!==key.expectedQueueVersion || result.expectedItemVersion!==key.expectedItemVersion ||
      result.expectedPausedBatchVersion!==key.expectedPausedBatchVersion || (result.disposition==='deleted' &&
        (result.queueVersion===key.expectedQueueVersion || (key.expectedPausedBatchVersion===null
          ? result.pausedBatchVersion!==null : !result.pausedBatchVersion || result.pausedBatchVersion===key.expectedPausedBatchVersion))))
      throw Error('conflicting queue delete receipt');
    return {commandId,status:result.disposition==='deleted'?'accepted' as const:'rejected' as const,revisionAtDecision:revision,
      result:{type:'managedQueueDelete' as const,sessionId,...result}};
  }
  type QueueDeleteAck=NonNullable<Awaited<ReturnType<typeof readQueueDelete>>>;
  const deleteFlights=new Map<string,{intent:string;result:Promise<QueueDeleteAck|QueueResumeFailure>}>();
  const uncertainDeletes=new Set<string>();
  let queueReorderSupport:boolean|undefined;
  async function readQueueReorder(commandId:string,key:ManagedQueueReorderKey,revision:number,submit=false) {
    const intent={version:1,...key};
    const encoded=submit?undefined:Buffer.from(JSON.stringify(intent)).toString('base64url');
    if(encoded && encoded.length>4096) throw Error('queue reorder intent too long');
    let raw;
    try {
      raw=await request('workbench/queue-reorder-commands/'+commandId,submit?intent:undefined,id,
        encoded?{'X-Sonetto-Queue-Reorder-Intent':encoded}:undefined);
    } catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_queue_reorder_not_found') return null;
      throw error;
    }
    const {version,commandId:actualId,sessionId:actualSession,...result}=queueReorderReceipt.parse(raw);
    if(actualId!==commandId || actualSession!==id || result.queueItemId!==key.queueItemId ||
      result.beforeQueueItemId!==key.beforeQueueItemId || result.expectedQueueVersion!==key.expectedQueueVersion ||
      result.expectedSegmentVersion!==key.expectedSegmentVersion) throw Error('conflicting queue reorder receipt');
    const status=result.disposition==='reordered'?'accepted':result.disposition==='unchanged'?'noop':'rejected';
    return {commandId,status,revisionAtDecision:revision,result:{type:'managedQueueReorder' as const,sessionId,...result}} as const;
  }
  type QueueReorderAck=NonNullable<Awaited<ReturnType<typeof readQueueReorder>>>;
  const reorderFlights=new Map<string,{intent:string;result:Promise<QueueReorderAck|QueueResumeFailure>}>();
  const uncertainReorders=new Set<string>();
  let queueSendNowSupport:boolean|undefined;
  async function readQueueSendNow(commandId:string,key:QueueSendNowKey,revision:number,submit=false) {
    let raw;
    try {
      raw=await request('workbench/queue-send-now-commands/'+commandId,submit?{version:1,...key}:undefined,id,
        submit?undefined:{'X-Sonetto-Queue-Send-Now-Observation':key.observation});
    } catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_queue_send_now_not_found') return null;
      throw error;
    }
    const {version,commandId:actualId,sessionId:actualSession,...result}=queueSendNowReceiptSchema.parse(raw);
    if(actualId!==commandId || actualSession!==id || result.queueItemId!==key.queueItemId ||
      result.expectedQueueVersion!==key.expectedQueueVersion || result.expectedItemVersion!==key.expectedItemVersion ||
      result.expectedPausedBatchVersion!==key.expectedPausedBatchVersion ||
      result.expectedForegroundExecutionId!==key.expectedForegroundExecutionId) throw Error('conflicting queue send-now receipt');
    const pending=result.disposition==='waitingForExit'||result.disposition==='ready';
    const status=result.disposition==='promoted'?'accepted':pending?'noop':'rejected';
    return {commandId,status,revisionAtDecision:revision,
      ...(status==='accepted'?{}:{reasonCode:'sonetto.queue.sendNow.'+result.disposition}),
      result:{type:'managedQueueSendNow' as const,sessionId,...result}} as const;
  }
  type QueueSendNowAck=NonNullable<Awaited<ReturnType<typeof readQueueSendNow>>>;
  const sendNowFlights=new Map<string,{intent:string;result:Promise<QueueSendNowAck|QueueResumeFailure>}>();
  const uncertainSendNow=new Set<string>();
  let queueCompactionSupport:boolean|undefined;
  let observedQueueCompact:{id:string;at:number}|undefined;
  async function readQueueCompact(commandId:string,key:QueueCompactKey,revision:number,submit=false) {
    const body=submit ? {version:1,operation:key.operation,observation:key.observation,
      ...(key.operation==='promote'?{queueItemId:key.queueItemId}:{})} : undefined;
    let raw;
    try {
      raw=await request('workbench/queue-compact-commands/'+commandId,body,id,
        submit?undefined:{'X-Sonetto-Queue-Compact-Observation':key.observation});
    } catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_queue_compact_not_found') return null;
      throw error;
    }
    const {version,commandId:actualId,sessionId:actualSession,...result}=queueCompactHReceipt.parse(raw);
    if(actualId!==commandId || actualSession!==id || (result.state!=='notApplied' &&
      (result.operation!==key.operation || result.admissionTargetId!==key.admissionTargetId ||
        result.queueItemId!==(key.operation==='enqueue'?commandId:key.queueItemId))))
      throw Error('queue_compaction_receipt_scope_mismatch');
    const status=result.state==='unknown'?'failed':result.state==='noop'?'noop':
      ['notApplied','notDispatched','deleted'].includes(result.state)?'rejected':'accepted';
    return {commandId,status,revisionAtDecision:revision,
      ...(status==='accepted'?{}:{reasonCode:'sonetto.queue.compaction.'+result.state}),
      result:{type:'managedQueueCompaction' as const,sessionId,...result}} as const;
  }
  type QueueCompactAck=NonNullable<Awaited<ReturnType<typeof readQueueCompact>>>;
  const queueCompactFlights=new Map<string,{intent:string;result:Promise<QueueCompactAck|QueueResumeFailure>}>();
  const uncertainQueueCompacts=new Set<string>();
  let queueEditSupport:boolean|undefined;
  async function readQueueEdit(commandId:string,key:ManagedQueueEditKey,revision:number,submit=false) {
    let raw;
    try {
      raw=await request('workbench/queue-edit-commands/'+commandId,submit?{version:1,...key}:undefined);
    } catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_queue_edit_not_found') return null;
      throw error;
    }
    const {version,commandId:actualId,sessionId:actualSession,...result}=queueEditReceipt.parse(raw);
    const intent=createHash('sha256').update(managedQueueEditIntent(key)).digest('hex');
    if(actualId!==commandId || actualSession!==id || result.queueItemId!==key.queueItemId ||
      result.op!==key.op || result.intent!==intent || result.itemVersion===key.itemVersion ||
      (key.op!=='lock' && result.lockId!==key.lockId)) throw Error('conflicting queue edit receipt');
    return {commandId,status:'accepted' as const,revisionAtDecision:revision,
      result:{type:'managedQueueEdit' as const,sessionId,...result}};
  }
  type QueueEditAck=NonNullable<Awaited<ReturnType<typeof readQueueEdit>>>;
  const editFlights=new Map<string,{intent:string;result:Promise<QueueEditAck|QueueResumeFailure>}>();
  const uncertainEdits=new Set<string>();
  async function admissionPath(route:'queue-commands'|'guide-commands',commandId:string,submit:boolean) {
    const v1=!submit && await supportsQueueDelete();
    return `workbench/${route}/${commandId}${v1?'?view=queue-delete-v1':''}`;
  }
  function removedQueueAck(raw:unknown,commandId:string,target:string,fromGuide:boolean) {
    const terminal=(fromGuide?removedQueueReceipt.extend({delivery:z.literal('queue')}):removedQueueReceipt).parse(raw);
    if(terminal.commandId!==commandId || terminal.sessionId!==id || terminal.foregroundExecutionId!==target)
      throw Error('conflicting removed queue receipt');
    return {commandId,status:'accepted' as const,revisionAtDecision:lastRevision,result:{type:'managedQueueRemoved' as const,
      sessionId,foregroundExecutionId:target,admittedAt:terminal.admittedAt,
      ...(fromGuide?{originalDelivery:'guide' as const}:{})}};
  }
  async function guideReceipt(commandId:string,target:string,message?:string,submit=false,allowQueueFallback=false) {
    if(!managed || !z.uuid().safeParse(commandId).success || !z.uuid().safeParse(target).success) throw Error('invalid guide key');
    let raw;
    try {raw=await request(await admissionPath('guide-commands',commandId,submit),submit?{expectedForegroundExecutionId:target,message,
      ...(allowQueueFallback?{allowQueueFallback:true}:{})}:undefined);}
    catch(error){
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_guide_not_found') return null;
      if(submit && status===410 && code==='project_queue_item_deleted' && await supportsQueueDelete())
        return removedQueueAck(await request(await admissionPath('guide-commands',commandId,false)),commandId,target,true);
      throw error;
    }
    if(typeof raw==='object' && raw!==null && 'delivery' in raw){
      if(raw.delivery!=='queue' || 'consumedEventSeq' in raw || 'receiptSequence' in raw) throw Error('invalid guide delivery');
      if(!submit && queueDeleteSupport===true && 'state' in raw && raw.state==='deleted'){
        if(message!==undefined) throw Error('original guide is terminal');
        return removedQueueAck(raw,commandId,target,true);
      }
      return managedQueueAck(raw,commandId,target,message,true);
    }
    if(typeof raw==='object' && raw!==null && 'turnId' in raw) throw Error('invalid guide receipt');
    const r=guideReceiptSchema.parse(raw);
    if(r.sessionId!==id || r.commandId!==commandId || r.foregroundExecutionId!==target || (message!==undefined && message!==r.message))
      throw Error('conflicting guide receipt');
    return {commandId,revisionAtDecision:lastRevision,status:r.state==='rejected'?'rejected' as const:
      ['admitted','sent','consumed'].includes(r.state)?'accepted' as const:'noop' as const,
      reasonCode:'sonetto.guide.'+r.state,result:{type:'managedGuide' as const,sessionId,foregroundExecutionId:target,message:r.message,state:r.state,
        ...(r.state==='consumed'?{consumedEventSeq:r.consumedEventSeq,receiptSequence:r.receiptSequence}:{})}};
  }
  async function queueReceipt(commandId:string,target:string,message?:string,submit=false,idleEditObservation?:string) {
    if(!managed || !z.uuid().safeParse(commandId).success || !z.uuid().safeParse(target).success) throw Error('invalid queue key');
    let value;
    try {value=await request(await admissionPath('queue-commands',commandId,submit),submit?{expectedForegroundExecutionId:target,message,...(idleEditObservation?{idleEditObservation}:{})}:undefined);}
    catch(error){
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && code==='project_queue_command_not_found') return null;
      if(submit && status===410 && code==='project_queue_item_deleted' && await supportsQueueDelete())
        return removedQueueAck(await request(await admissionPath('queue-commands',commandId,false)),commandId,target,false);
      throw error;
    }
    if(typeof value==='object' && value!==null && 'delivery' in value) throw Error('invalid direct queue receipt');
    if(!submit && queueDeleteSupport===true && typeof value==='object' && value!==null && 'state' in value && value.state==='deleted'){
      if(message!==undefined) throw Error('original queue submission is terminal');
      return removedQueueAck(value,commandId,target,false);
    }
    return managedQueueAck(value,commandId,target,message,false);
  }
  function managedQueueAck(value:unknown,commandId:string,target:string,message:string|undefined,fromGuide:boolean) {
    const {sessionId:owner,commandId:actual,...r}=queueCommandSchema.parse(value);
    if(owner!==id || actual!==commandId || r.foregroundExecutionId!==target || (message!==undefined && r.message!==message))
      throw Error('conflicting queue receipt');
    return {commandId,revisionAtDecision:lastRevision,status:'accepted' as const,result:{...r,type:'managedQueue' as const,sessionId,
      ...(fromGuide?{originalDelivery:'guide' as const}:{})}};
  }
  const subagentStopTarget=z.object({taskId:z.uuid(),executionId:z.uuid()}).strict();
  async function readSubagentStop(commandId:string,revision:number,target?:z.infer<typeof subagentStopTarget>,submit=false) {
    let raw;
    try { raw=await request('workbench/subagent-stop/v1/'+commandId,submit ? target : undefined); }
    catch (error) {
      const {status,code}=error as {status?:number;code?:string};
      if (status===404 && ['not_found','subagent_stop_not_found'].includes(code??'')) return null;
      throw error;
    }
    const receipt=z.object({commandId:z.literal(commandId),sessionId:z.literal(id),taskId:z.uuid(),executionId:z.uuid(),
      disposition:z.enum(['accepted','stale']),outcome:z.enum(['pending','signalIssued','stopped','stale','unknown'])}).parse(raw);
    if (target && (target.taskId!==receipt.taskId || target.executionId!==receipt.executionId)) throw Error('subagent_stop_request_conflict');
    return {commandId,revisionAtDecision:revision,status:receipt.disposition};
  }
  const attemptedQueues=new Set<string>();
  const attemptedGuides=new Set<string>();
  const exactStopV1=z.object({managedStopCommandVersion:z.literal(1)});
  async function readStop(commandId:string,revision:number,target?:string,submit=false){
    const path='workbench/stop-commands/'+commandId;
    let raw;
    try { raw=await request(path,submit?{expectedForegroundExecutionId:target}:undefined); }
    catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!submit && status===404 && ['not_found','workbench_stop_command_not_found'].includes(code??'')) return null;
      throw error;
    }
    const receipt=z.object({commandId:z.literal(commandId),sessionId:z.literal(id),foregroundExecutionId:z.uuid(),
      disposition:z.enum(['stoppedByCommand','alreadyStopped','alreadyEnded','targetChanged'])}).parse(raw);
    if(target && receipt.foregroundExecutionId!==target) throw Error('conflicting stop target');
    return {commandId,revisionAtDecision:revision,status:receipt.disposition==='stoppedByCommand'?'accepted' as const:'stale' as const,
      result:{type:'managedStop' as const,sessionId,foregroundExecutionId:receipt.foregroundExecutionId,disposition:receipt.disposition}};
  }
  type StopAck=NonNullable<Awaited<ReturnType<typeof readStop>>>;
  const stopFlights=new Map<string,{target:string;result:Promise<StopAck>}>();
  // For delivery-unknown in this reader, the same command can only query H again.
  const uncertainStops=new Map<string,string>();
  function submitStop(commandId:string,revision:number,target:string){
    const flight=stopFlights.get(commandId);
    if(flight){
      if(flight.target!==target) throw Error('conflicting stop target');
      return flight.result;
    }
    const result=(async()=>{
      const prior=await readStop(commandId,revision,target);
      if(prior){uncertainStops.delete(commandId);return prior;}
      if(uncertainStops.has(commandId)) throw Error('stop_receipt_unconfirmed');
      uncertainStops.set(commandId,target);
      let outcome;
      try { outcome=await readStop(commandId,revision,target,true); }
      catch { outcome=await readStop(commandId,revision,target); }
      if(!outcome) throw Error('stop_receipt_unconfirmed');
      uncertainStops.delete(commandId);
      return outcome;
    })().finally(()=>stopFlights.delete(commandId));
    stopFlights.set(commandId,{target,result});
    return result;
  }
  async function rewindCommand(commandId:string, revision:number) {
    if(!ordinaryTask || !z.uuid().safeParse(commandId).success) return null;
    let raw;
    try { raw=await request('workbench/rewind-commands/'+commandId); }
    catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(status===404 && ['workspace_rewind_not_found','not_found'].includes(code??'')) return null;
      throw error;
    }
    const receipt=z.object({version:z.literal(1),sessionId:z.literal(id),commandId:z.literal(commandId),
      source:z.uuid(),previewId:z.uuid(),disposition:z.enum(['pending','applied','notApplied','needsReview']),
      preview:v4ConversationFileRewindPreviewResultSchema.optional(),response:z.string().optional()}).parse(raw);
    if((receipt.disposition==='applied' && (!receipt.preview?.canApply || !receipt.preview.safeFiles.length || receipt.preview.unsafeFiles.length)) ||
        (['applied','notApplied'].includes(receipt.disposition) && (!receipt.preview || receipt.response===undefined))) throw Error('rewind_receipt_unconfirmed');
    return {commandId,revisionAtDecision:revision,status:'accepted' as const,result:{type:'managedFileRewind' as const,
      source:receipt.source,previewId:receipt.previewId,disposition:receipt.disposition,
      ...(receipt.response?{response:receipt.response}:{})}};
  }
  const guardianCommandPath=(commandId:string)=>'workbench/team/resume-commands/'+commandId;
  async function guardianCommandReceipt(commandId:string, target?:GuardianResumeTarget) {
    let value;
    try {
      value=await request(guardianCommandPath(commandId),target);
    } catch(error) {
      const {status,code}=error as {status?:number;code?:string};
      if(!target && status===404 && ['guardian_command_not_found','not_found','team_unavailable'].includes(code??'')) return;
      throw error;
    }
    const receipt=guardianResumeReceiptSchema.parse(value);
    if(receipt.commandId!==commandId || (target && (target.requestId!==receipt.requestId ||
        target.generation!==receipt.generation || target.waitRunId!==receipt.waitRunId)))
      throw Error('guardian_resume_unconfirmed');
    return receipt;
  }
  function guardianAck(commandId:string, receipt:z.infer<typeof guardianResumeReceiptSchema>, revision:number) {
    if(receipt.rejection) return {commandId,status:'rejected' as const,reasonCode:receipt.rejection,revisionAtDecision:revision};
    if(receipt.runId) return {commandId,status:'accepted' as const,revisionAtDecision:revision};
    return null;
  }
  // This index is process-local and only routes retries/queries back to H's approval ledger.
  const approvalAttempts=new Map<string,ApprovalAttempt>();
  async function readApprovalDecision(target:ApprovalTarget,decision:ApprovalDecision):Promise<ApprovalResult|null> {
    const scope=new URLSearchParams({sessionId:target.sessionId,turnId:target.turnId});
    const path='/v1/approvals/'+encodeURIComponent(target.id)+'?'+scope;
    let response:unknown;
    try { response=await request(path); }
    catch(error) {
      if((error as {status?:number}).status===404) return {status:'stale',reasonCode:'approval_not_found'};
      return null;
    }
    const detail=z.object({approval:approvalRowSchema}).safeParse(response);
    if(!detail.success) return null;
    const row=detail.data.approval;
    if(!isOrdinaryApproval(row) || !matchesApproval(target,row))
      return {status:'stale',reasonCode:'approval_identity_mismatch'};
    if(confirmsDecision(decision,row.status)) return {status:'accepted'};
    if(['approved','consumed','denied','expired','cancelled'].includes(row.status))
      return {status:'stale',reasonCode:'approval_stale'};
    return null;
  }

  async function submitApprovalDecision(target:ApprovalTarget,decision:ApprovalDecision):Promise<ApprovalResult|null> {
    let response:unknown;
    try {
      response=await request('/v1/approvals/'+encodeURIComponent(target.id),
        {sessionId:target.sessionId,version:target.version,decision});
    } catch(error) {
      const failure=error as {code?:string;status?:number};
      if(failure.code==='approval_preview_unavailable' || failure.code==='invalid_decision')
        return {status:'rejected',reasonCode:failure.code};
      const observed=await readApprovalDecision(target,decision);
      // A definitive H rejection does not attest that this client made a decision.
      if(failure.code==='approval_stale' || failure.code==='approval_not_found')
        return {status:'stale',reasonCode:failure.code};
      if(failure.status===401 || failure.status===403) return {status:'rejected',reasonCode:'pairing_required'};
      return observed;
    }
    const receipt=approvalDecisionSchema.safeParse(response);
    if(receipt.success && matchesApproval(target,receipt.data) && confirmsDecision(decision,receipt.data.status))
      return {status:'accepted'};
    return readApprovalDecision(target,decision);
  }

  async function approvalCommandReceipt(commandId:string,attempt:ApprovalAttempt) {
    const result=await attempt.firstReply ?? await readApprovalDecision(attempt.target,attempt.decision);
    return result && {commandId,revisionAtDecision:attempt.revisionAtDecision,...result};
  }

  async function replayApprovalCommand(attempt:ApprovalAttempt,envelope:{type:string;sessionId:string;commandId:string;payload:unknown}) {
    const answer=approvalAnswerSchema.safeParse(envelope.payload);
    const {commandId}=envelope;
    if(envelope.type!=='resolveInteraction' || envelope.sessionId!=='sess_'+attempt.target.sessionId ||
      !answer.success || answer.data.interactionId!==attempt.interactionId ||
      (answer.data.answer.optionId==='allowOnce'?'approve':'deny')!==attempt.decision)
      return {commandId,status:'stale' as const,reasonCode:'approval_identity_mismatch',
        revisionAtDecision:attempt.revisionAtDecision};
    const receipt=await approvalCommandReceipt(commandId,attempt);
    if(!receipt) throw Error('approval_decision_unconfirmed');
    return receipt;
  }

  const catalogSchema=z.object({data:z.array(z.object({id:z.string(),owned_by:z.string(),provider:z.string().optional(),
    reasoning_levels:z.array(z.string()).optional(),default_reasoning_level:z.string().nullable().optional()}))});
  const modelChoices=assistantScope?[]:await request('/v1/models').then(data=>{
    const parsed=catalogSchema.parse(data);
    return parsed.data.flatMap(row=>{
      const declared=[...new Set([...(row.reasoning_levels??[]),...(row.default_reasoning_level?[row.default_reasoning_level]:[])])];
      const levels=declared.length?declared:['high'];
      return [{modelId:row.id,provider:row.provider??row.owned_by,levels}];
    }).filter((item,index,all)=>all.findIndex(candidate=>candidate.modelId===item.modelId)===index);
  }).catch(()=>[]);
  const modelChoicesById=new Map(modelChoices.map(item=>[item.modelId,item]));
  // 预热 H 的项目角色缓存：任务行员工名要按角色解析，首个快照之前就要有缓存。
  if(!assistantScope) await request('workbench/team/roles').catch(()=>undefined);
  const modelSetting=z.object({version:z.string(),choice:z.object({provider:z.string(),model:z.string(),level:z.string()}).nullable()});
  function conversation(target:string,child?:string) {
    const session = child ? id : target.slice(5);
    const subscriptionId=target===sessionId?nonce:randomUUID();
    const logEpoch=target===sessionId?epoch:randomUUID();
    let historyCache:{revision:string;turns:z.infer<typeof turnSchema>[];guides?:z.infer<typeof guideReceiptSchema>[];guideTruncated?:boolean} | undefined;
    let fillRevision:string | undefined;
    let fillPending:Promise<void> | undefined;
    let signature='', seq=0;
    // 审批列表只用于补齐原生权限卡；1s 缓存避免每个 300ms 轮询都打一次后端。
    let approvalCache:{at:number;rows:ApprovalRow[]}|null=null;
    const approvalsFor=async ()=>{
      const now=Date.now();
      if(!approvalCache || now-approvalCache.at>1000) {
        const scope=new URLSearchParams({sessionId:session,includePhone:'false'});
        const data=await request('/v1/approvals?'+scope).catch(()=>null) as {approvals?:unknown}|null;
        // 只有真实数组才是 H 的权威列表（空数组=全部消失）；失联/畸形保留上次成功列表。
        if(data && Array.isArray(data.approvals)) approvalCache={at:now,rows:approvalRows(data.approvals)
          .filter(row=>row.sessionId===session && isOrdinaryApproval(row))};
      }
      return approvalCache?.rows??[];
    };
    return async function snapshot() {
    const query=new URLSearchParams();
    if(managed) query.set('history','1');
    if(child) query.set('child',child);
    if(managed && localReasoningSupported) query.set('displayReasoning','1');
    const workbenchScope={...conversationScope,session:z.literal(session)};
    const state = z.object({...workbenchScope,
      inputAvailable:z.boolean().optional(),
      history:historyPageSchema.optional(),activityScope:z.literal('direct').optional(),turns:z.array(turnSchema),draftPlanEnabled:z.literal(true).optional(),modelSelection:modelSetting.optional(),sessionTitle:managedTitleSchema.optional(),pendingInteractions:z.array(z.object({id:z.string(),job:z.string(),name:z.string(),
        summary:z.string(),created:z.number(),sessionId:z.string().optional(),version:z.string().optional(),
        canApprove:z.boolean().optional(),canDeny:z.boolean().optional()})).default([]),queue:queueSchema.optional(),goal:goalSchema.nullable().optional(),
      compaction:compactionSchema.optional(),workflows:z.array(workflowSchema).default([]),
      managedCompaction:z.unknown().optional(),managedCompactionCommands:z.unknown().optional(),
      queueExecutionId:z.uuid().nullable().optional(),queueCommands:z.array(queueCommandSchema).optional(),queueCommandsTruncated:z.literal(true).optional(),
      guideExecutionId:z.uuid().nullable().optional(),guideCommands:z.array(guideReceiptSchema).optional(),guideCommandsTruncated:z.literal(true).optional(),
      backgroundWorks:z.array(backgroundSchema).default([]),team:teamSchema,queuePolicy:z.unknown().optional(),
      queueDelete:z.unknown().optional(),queueReorder:z.unknown().optional(),queueEdit:z.unknown().optional(),
      queueSendNow:z.unknown().optional(),queueCompaction:z.unknown().optional(),capabilities:z.unknown().optional(),
      sessionConfiguration:z.unknown().optional(),
      // H 的计划目录：`GET /v1/turns/{id}` 也带 plan，workbench 现在两者同源返回。
      // 计划审批从 plans[] 驱动；turns[].plan 仅用于兼容旧响应。
      plans:z.array(planSchema).default([])})
      .parse(await request(query.size?'workbench?'+query:'workbench',undefined,session,
        managed && ordinaryTask && !child && target===sessionId ? queueEditHeader : undefined));
    if(assistantScope) {
      // The role transport exposes a transcript and ordinary text, without project mutations.
      state.capabilities=undefined;
      state.team=undefined;
      state.plans=[];
      state.pendingInteractions=[];
      state.backgroundWorks=[];
    }
    const projectTextSelections=managed && ordinaryTask && !child &&
      z.object({projectTextSelectionVersion:z.literal(1)}).safeParse(state.capabilities).success;
    let historyComplete=false;
    if(state.history) {
      const history=state.history;
      if(history.nextTurn===null && Object.keys(history.nextActivity).length===0) {
        historyCache={revision:history.revision,turns:state.turns};
        fillRevision=undefined;
      } else if(historyCache?.revision!==history.revision && !fillPending) {
        fillRevision=history.revision;
        const initial=structuredClone(state.turns);
        const fill=async()=>{
          const earlierGuides=new Map<string,z.infer<typeof guideReceiptSchema>>();
          let earlierTruncated=false;
          const continuation=z.object({...workbenchScope,
            history:historyPageSchema,turns:z.array(turnSchema),guideCommands:z.array(guideReceiptSchema).optional(),guideCommandsTruncated:z.literal(true).optional()});
          async function fetchPage(params:Record<string,string>) {
            if(fillRevision!==history.revision) throw Error('history_changed');
            const next=new URLSearchParams(query);
            next.set('historyRevision',history.revision);
            for(const [key,value] of Object.entries(params)) next.set(key,value);
            const page=continuation.parse(await request('workbench?'+next,undefined,session));
            if(page.history.revision!==history.revision) throw Error('history_changed');
            for(const r of page.guideCommands??[]) if(r.sessionId===session && page.turns.some(t=>t.owned===1 && t.id===r.foregroundExecutionId)) earlierGuides.set(r.commandId,r);
            earlierTruncated ||= Boolean(page.guideCommandsTruncated);
            return page;
          }
          const turns:z.infer<typeof turnSchema>[]=[];
          let page={history,turns:initial};
          let beforeTurn=Infinity;
          for(;;) {
            for(const turn of page.turns) {
              let beforeSeq=page.history.nextActivity[String(turn.position)];
              const blocks=[turn.activity];
              const artifacts=[...(turn.projectFileArtifacts??[])];
              while(beforeSeq!==undefined) {
                const earlier=await fetchPage({activityTurn:String(turn.position),beforeSeq:String(beforeSeq)});
                const part=earlier.turns[0];
                if(earlier.turns.length!==1 || part?.id!==turn.id || part.position!==turn.position ||
                    part.activity.some(event=>event.seq>=beforeSeq!)) throw Error('invalid_activity_page');
                blocks.push(part.activity);
                artifacts.push(...(part.projectFileArtifacts??[]));
                const next=earlier.history.nextActivity[String(turn.position)];
                if(next!==undefined && next>=beforeSeq) throw Error('invalid_activity_cursor');
                beforeSeq=next;
              }
              turn.activity=blocks.reverse().flat();
              if(artifacts.length) turn.projectFileArtifacts=artifacts;
            }
            turns.unshift(...page.turns);
            const next=page.history.nextTurn;
            if(next===null) break;
            if(next>=beforeTurn || page.turns[0]?.position!==next) throw Error('invalid_turn_cursor');
            beforeTurn=next;
            page=await fetchPage({beforeTurn:String(next)});
            if(page.turns.some(turn=>turn.position>=beforeTurn)) throw Error('invalid_turn_page');
          }
          if(fillRevision===history.revision) historyCache={revision:history.revision,turns,guides:[...earlierGuides.values()],guideTruncated:earlierTruncated};
        };
        fillPending=fill().catch(()=>{}).finally(()=>{fillRevision=undefined;fillPending=undefined;});
      }
      if(historyCache?.revision===history.revision) {
        historyComplete=true;
        const live=new Map(state.turns.map(turn=>[turn.id,turn]));
        if(state.guideCommands && historyCache.guides) state.guideCommands=[...historyCache.guides.filter(r=>!live.has(r.foregroundExecutionId)),...state.guideCommands];
        if(historyCache.guideTruncated) state.guideCommandsTruncated=true;
        state.turns=historyCache.turns.map(cached=>{
          const current=live.get(cached.id);
          if(!current) return {...cached,subagentStopControls:undefined};
          const before=history.nextActivity[String(current.position)];
          if(before===undefined) return current;
          const earlier=cached.activity.filter(item=>item.seq<before);
          const earlierIds=new Set(earlier.map(item=>item.id));
          const artifacts=[...(cached.projectFileArtifacts??[]).filter(item=>earlierIds.has(item.activityId)),...(current.projectFileArtifacts??[])];
          return {...current,activity:[...earlier,...current.activity],...(artifacts.length?{projectFileArtifacts:artifacts}:{})};
        });
      }
    }
    // B ad1c934 namespaces child tool activity under child/<uuid>/<seq>. The parent
    // summary must not carry child-only output; the child subscription owns that detail.
    for (const turn of state.turns) {
      turn.activity=child
        ? turn.activity.filter(item=>item.kind!=='subagent' || item.id!=='child/'+child)
        : turn.activity.filter(item=>!(item.id.startsWith('child/') && item.id.slice(6).includes('/')));
    }
    if(!child) {
      if(state.team?.tasks.length) await refreshTeamTurns(state.team.tasks
        .filter(task=>task.resourceWait?.stages.includes('implement')).map(task=>task.requestId).join(','));
      const tasks=(state.team?.tasks??[]).map(task=>({...task,turnId:task.turnId??teamTurns.get(task.requestId??'')}));
      latestTeam=state.team?{...state.team,tasks}:state.team;
    }
    const displayTeam=child?undefined:latestTeam;
    const copyAvailable=Boolean(copy && state.history && state.turns.some(turn=>turn.projectFileArtifacts?.some(item=>
      item.source.executor===copy.copy.executor && item.source.workspaceAffinity===copy.copy.workspaceAffinity)) && await copyCurrent());
    const resumeTargets=new Map<string,GuardianResumeTarget>();
    for(const task of displayTeam?.tasks??[]) {
      const target=task.requestId && guardianResumeTargets.get(task.requestId);
      if(target && task.review==='blocked' && task.resourceWait?.stages.includes('implement'))
        resumeTargets.set(guardianResumePrefix+[target.requestId,target.generation,target.waitRunId].join(':'),target);
    }
    // A late detail read can supply the original turn even when the workbench body is unchanged.
    const changed = JSON.stringify({followupMode,...state,history:undefined,team:displayTeam,resume:[...resumeTargets.keys()]});
    // H 的 workbench 可能不回旧回合的 owned（真实 H 的镜像回合只存 completed）。无显式
    // owned=1 活跃行时，仅用绑定行 activeTurnId 与同 workbench 未知归属的 queued/running
    // 行按 id 精确求交；不按 running/位置猜，显式 owned=0 不参与兜底，列表缺/读失败不可停。
    const explicitActive = !child ? state.turns.find(t=>t.owned===1 && ['queued','running'].includes(t.status)) : undefined;
    let active = explicitActive;
    const candidates = !child && !explicitActive
      ? state.turns.filter(t=>t.owned===undefined && ['queued','running'].includes(t.status)) : [];
    if (candidates.length) {
      try {
        const authority=(await boundSessionRow()).activeTurnId;
        active = authority ? candidates.find(t=>t.id===authority) : undefined;
      } catch { active = undefined; }
    }
    // 绑定会话的可见审批是快照的一部分：其出现/消失/同 ID 新版本/权限或预览变化必须推动
    // revision；只取同一会话实际会挂卡的项，不签整个列表、不签时间。
    const visibleApprovals = child || assistantScope ? [] : (await approvalsFor().catch(()=>[]))
      .filter(approval=>approval.status==='pending' && approval.active!==false)
      .flatMap(approval=>{
        const interaction=approvalInteraction(approval,
          approval.workdir?resolve(workspacePath,approval.workdir):workspacePath);
        return interaction ? [{approval,interaction}] : [];
      });
    const approvalSignature = visibleApprovals.map(({approval,interaction}) =>
      approval.version + '|' + JSON.stringify(interaction.payload)).join('\n');
    // 权威归属变化也要出帧；签名只加最终有效 activeId，不把列表其他行投影进帧。
    const signed = changed + (active ? '\nactive:' + active.id : '') + '\napprovals:' + approvalSignature + (copyAvailable?'\nproject_copy':'');
    if (signature !== signed) { seq++; signature=signed; }
    // 子代理 reader 的 revision 只属于该 child 闭包：它的轮询不得推进父会话的 lastRevision。
    if(!child) lastRevision=seq;
    const view = createInitialConversationSnapshot(target,logEpoch);
    Object.assign(view,{seq,revision:seq});
    if(managed && !child && state.sessionTitle) {
      const {title,titleSource}=state.sessionTitle;
      view.meta={title,titleSource};
    }
    const configuration=sessionConfigurationSchema.safeParse(state.sessionConfiguration).data;
    if(managed && !child && configuration) Object.assign(view.config,{sessionConfiguration:configuration});
    const choice=state.modelSelection?.choice;
    const compactCapable=managed && ordinaryTask && !child &&
      z.object({managedCompactionVersion:z.literal(1)}).safeParse(state.capabilities).success;
    const compactOffer=compactCapable ? compactOfferSchema.safeParse(state.managedCompaction).data : undefined;
    const compactSelection=compactOffer && !active && state.turns.some(turn=>turn.id===compactOffer.sourceTurnId &&
      turn.owned===1 && turn.status==='completed') && (!choice ||
        (choice.model===compactOffer.model && choice.level===(compactOffer.level??'default')))
      ? {providerId:'project-gateway' as const,modelId:compactOffer.model,options:{reasoningLevel:compactOffer.level??'default'}}
      : undefined;
    const compactReceipts=(compactCapable ? z.array(compactReceiptSchema).max(16).safeParse(state.managedCompactionCommands).data : undefined)
      ?.filter(receipt=>receipt.sessionId===session)??[];
    if(!child) {
      if(!compactCapable || choice) observedDefaultCompactSelection=undefined;
      else if(compactSelection) observedDefaultCompactSelection=compactSelection;
    }
    const selection=choice ? {...initialSelection,modelId:choice.model,options:{reasoningLevel:choice.level}} :
      (!child ? observedDefaultCompactSelection : undefined)??initialSelection;
    if(compactCapable) Object.assign(view.control,{managedCompactionVersion:1,
      ...(compactOffer && compactSelection ? {managedCompaction:{observation:compactOffer.observation,
        sourceTurnId:compactOffer.sourceTurnId,modelSelection:compactSelection,
        ...(!choice?{usesSessionDefault:true as const}:{})}} : {}),
      managedCompactionCommands:compactReceipts.map(({version:_version,sessionId:_sessionId,...receipt})=>receipt)});
    if(!assistantScope || choice) Object.assign(view.config,{provider:selection.providerId,model:selection.modelId,modelSelection:selection,
      thought:selection.options.reasoningLevel,thoughtLevels:modelChoicesById.get(selection.modelId)?.levels??[selection.options.reasoningLevel],
      ...(state.draftPlanEnabled ? {planEnabled:true} : {}),followupMode});
    const guideCapable=managed && !child && guideCapability.safeParse(state.capabilities).success;
    const queueCapable=managed && !child && queueCapability.safeParse(state.capabilities).success;
    const queueResumeCapable=queueCapable && ordinaryTask && target===sessionId &&
      queueResumeCapability.safeParse(state.capabilities).success;
    const policy=queueResumeCapable?queueResumePolicy.safeParse(state.queuePolicy).data:undefined;
    if(queueResumeCapable) Object.assign(view.control,{managedQueueResumeVersion:1,...(policy?{queuePolicy:policy}:{})});
    const fifo=queueCapable?(state.queueCommands??[]).filter(r=>r.sessionId===session):[];
    const waiting=fifo.filter(item=>item.state!=='promoted');
    const queueTarget=queueCapable && active?.id===state.queueExecutionId?active?.id:null;
    if(target===sessionId) queueCompactionSupport=queueCapable && ordinaryTask &&
      z.object({managedQueueCompactionVersion:z.literal(1)}).safeParse(state.capabilities).success;
    const queueCompact=queueCompactionSupport && target===sessionId
      ? queueCompactHProjection.safeParse(state.queueCompaction).data : undefined;
    const mixed=new Map<string,{state:string;foregroundExecutionId:string}>(waiting.map(row=>[row.commandId,row]));
    const mixedIds=[...waiting.map(row=>row.commandId),...queueCompact?.items.map(row=>row.queueItemId)??[]];
    const typed=queueCompact && new Set(mixedIds).size===mixedIds.length && queueCompact.order.length===mixedIds.length &&
      new Set(queueCompact.order).size===mixedIds.length && mixedIds.every(id=>queueCompact.order.includes(id)) ? queueCompact : undefined;
    for (const row of typed?.items??[])
      mixed.set(row.queueItemId,{state:row.state,foregroundExecutionId:row.admissionTargetId});
    const activeCompact=typed?.active && !active && !mixed.has(typed.active.queueItemId) &&
      typed.active.sourceTurnId!==typed.active.queueItemId &&
      (typed.active.state==='running' || !typed.active.acceptsQueue) ? typed.active : undefined;
    const offerBatchMatches=(value:{pausedBatchVersion:string|null;admissionTargetId:string})=>value.pausedBatchVersion===null
      ? !policy && queueTarget===value.admissionTargetId : !active && policy?.queueVersion===value.pausedBatchVersion;
    const compactEnqueueOffer=typed?.enqueue && !activeCompact && offerBatchMatches(typed.enqueue)?typed.enqueue:undefined;
    const typedItems=(typed?.items??[]).map(({promote,...row})=>({...row,
      ...(promote && !activeCompact && row.state==='held' && promote.queueItemId===row.queueItemId &&
        promote.pausedBatchVersion!==null && offerBatchMatches(promote) && promote.model===row.model &&
        promote.level===row.level?{promote}:{})}));
    if(queueCompactionSupport && target===sessionId) Object.assign(view.control,{managedQueueCompactionVersion:1,
      ...(typed?{queueCompaction:{order:typed.order,items:typedItems,...(compactEnqueueOffer?{enqueue:compactEnqueueOffer}:{}),
        ...(activeCompact?{active:activeCompact}:{})}}:{})});
    if(target===sessionId) queueDeleteSupport=queueCapable && ordinaryTask &&
      z.object({managedQueueDeleteVersion:z.literal(1)}).safeParse(state.capabilities).success;
    const deletion=queueDeleteSupport && target===sessionId?typed?.queueDelete??queueDeleteProjection.safeParse(state.queueDelete).data:undefined;
    if(queueDeleteSupport && target===sessionId) Object.assign(view.control,{managedQueueDeleteVersion:1});
    if(deletion) Object.assign(view.control,{queueDelete:{queueVersion:deletion.queueVersion,items:deletion.items.filter(item=>{
      const row=mixed.get(item.queueItemId);
      return row && (row.state==='queued' ? item.pausedBatchVersion===null :
        row.state==='held' && item.pausedBatchVersion!==null && item.pausedBatchVersion===policy?.queueVersion);
    })}});
    const fifoIds=new Set(fifo.map(r=>r.commandId));
    if(guideCapable && queueCapable && guideFallbackCapability.safeParse(state.capabilities).success)
      view.control.managedGuideQueueFallbackVersion=1;
    if(target===sessionId) queueSendNowSupport=queueCapable && ordinaryTask &&
      queueSendNowCapabilitySchema.safeParse(state.capabilities).success;
    if(queueSendNowSupport && target===sessionId) {
      const sendNow=queueSendNowProjectionSchema.safeParse(state.queueSendNow).data;
      Object.assign(view.control,{managedQueueSendNowVersion:1,...(sendNow?{queueSendNow:{
        queueVersion:sendNow.queueVersion,items:sendNow.items.filter(item=>{
          const rows=fifo.filter(row=>row.commandId===item.queueItemId);
          return rows.length===1 && (item.pausedBatchVersion===null
            ? rows[0].state==='queued' && !policy && queueTarget===item.foregroundExecutionId
            : rows[0].state==='held' && !active && item.pausedBatchVersion===policy?.queueVersion);
        }),
      }}:{})});
    }
    if(target===sessionId) queueReorderSupport=queueCapable && ordinaryTask && queueReorderCapability.safeParse(state.capabilities).success;
    if(queueReorderSupport && target===sessionId) {
      view.control.managedQueueReorderVersion=1;
      const reorder=typed?.queueReorder??managedQueueReorderProjectionSchema.safeParse(state.queueReorder).data;
      const order=typed?.order??waiting.map(item=>item.commandId);
      if(reorder && reorder.items.length===order.length &&
         reorder.items.every(({queueItemId},index)=>queueItemId===order[index]) &&
         reorder.segments.every(segment=>segment.itemIds.every(id=>{
           const row=mixed.get(id);
           return policy ? !!typed && row?.state==='held' && deletion?.items.some(item=>
             item.queueItemId===id && item.pausedBatchVersion===policy.queueVersion) :
             !!queueTarget && row?.state==='queued' && row.foregroundExecutionId===queueTarget;
         }))) view.control.queueReorder=reorder;
    }
    if(target===sessionId) queueEditSupport=queueCapable && ordinaryTask && queueEditCapability.safeParse(state.capabilities).success;
    const editProjection=queueEditSupport && target===sessionId
      ? managedQueueEditProjectionSchema.safeParse(state.queueEdit).data : undefined;
    const editableQueueRows=new Map((editProjection?.items??[]).filter(item=>
      fifo.some(row=>row.commandId===item.queueItemId && row.state!=='promoted' &&
        (row.state==='queued' || (!item.observation&&!item.lock) ||
          (queueSendNowSupport===true && item.observation && item.lock)))).map(item=>[item.queueItemId,item]));
    const idleAppend=editProjection?.idleAppend && !active && !policy &&
      editableQueueRows.get(fifo.find(row=>row.state!=='promoted')?.commandId??'')?.lock && editProjection.idleAppend;
    if(queueEditSupport && target===sessionId) {
      view.control.managedQueueEditVersion=1;
      if(editProjection) view.control.queueEdit={items:[...editableQueueRows.values()],...(idleAppend?{idleAppend}:{})};
    }
    if(queueCapable) Object.assign(view.control,{managedQueueCommandVersion:1,
      queueExecutionId:queueTarget??(activeCompact?.acceptsQueue?activeCompact.queueItemId:undefined)??idleAppend?.foregroundExecutionId??null,
      queueCommands:fifo.map(({sessionId,...r})=>r),...(state.queueCommandsTruncated?{queueCommandsTruncated:true}:{})});
    const guides=guideCapable?(state.guideCommands??[]).filter(r=>r.sessionId===session && !fifoIds.has(r.commandId) &&
      state.turns.some(t=>t.id===r.foregroundExecutionId && t.owned===1)):[];
    const guideHistoryIncomplete=guides.some(r=>r.state==='consumed' && (r.receiptSequence!>=499999 ||
      state.turns.find(t=>t.id===r.foregroundExecutionId)?.activity.some(a=>a.seq===r.receiptSequence)));
    const guideTarget=guideCapable && active?.id===state.guideExecutionId?active?.id:null;
    if(guideCapable) Object.assign(view.control,{managedGuideCommandVersion:1,guideExecutionId:guideTarget??null,guideCommands:guides.map(({sessionId,admittedAt,...r})=>r),
      ...(state.guideCommandsTruncated || guideHistoryIncomplete?{guideCommandsTruncated:true}:{})});
    const busy = child ? state.turns.some(t=>t.status==='running' || t.status==='queued') : Boolean(active || activeCompact);
    const fileDetails=new Map<string,{ rowId:number; state:'active'|'reverted'; items:TurnFileChange[] }>();
    const editRows=new Map<string,number>();
    const editEnabled=managed && !child && choice?.provider==='sonetto' &&
      z.object({managedEditPreserve:z.literal(true)}).safeParse(state.capabilities).success;
    const confirmRewindEnabled=applyV1.safeParse(state.capabilities).success;
    const forkEnabled=managed && !child && z.object({managedFork:z.literal(true)}).safeParse(state.capabilities).success;
    const turnActions=new Map<string,{rowId:number;canRetry:boolean;canFeedback:boolean;canFork:boolean}>();
    const projectArtifactReads=new Map<number,{target:ProjectArtifactTarget;read:()=>Promise<{ref:string;text:string}>}>();
    const currentHistory=state.history?.revision;
    const rows = state.turns.flatMap(t=>{
      const running=['queued','running'].includes(t.status);
      const state=running?'running':t.status==='completed'?'completedSuccess':t.status==='failed'?'failed':'completedInterrupted';
      const base={turnId:t.id,productTurnId:t.id,createdAt:t.createdAt,createdAtSeq:t.position};
      const source=t.requestId?{sourceCommandId:t.requestId}:{};
      const start=t.position*1_000_000;
      const agents=t.activity.filter(item=>item.kind==='subagent').map(item=>({
        id:item.id.slice('child/'.length),definition:delegationSchema.safeParse(jsonValue(item.input)),
      }));
      const delegated=new Set(agents.filter(agent=>agent.definition.success).map(agent=>agent.id));
      const direct=t.activity.filter(item=>{
        if (child || state.activityScope==='direct') return true;
        if(item.kind==='subagent') {
          const parent=delegationSchema.safeParse(jsonValue(item.input));
          return !parent.success || !delegated.has(parent.data.parentToolCallId.split('/')[0]!);
        }
        return !delegated.has(item.id.split('/')[0]!);
      });
      const links=new Map(agents.flatMap(agent=>agent.definition.success ?
        [[agent.definition.data.parentToolCallId,agent.definition.data] as const] : []));
      const lastMessage=direct.findLast(item=>item.kind==='assistant');
      const streamText=t.stream?.text??'';
      // 旧 final / reply 可包含角色、进度、计划和回执。只从明确的模型记录取正文。
      const reply=t.modelText ?? streamText;
      const issuedSource=(source:z.infer<typeof selectionSourceSchema>|undefined,role:'user'|'assistant')=>
        nativeTextSelectionsSupported && projectTextSelections && t.owned===1 && t.status==='completed' &&
        source?.source===t.id ? textSelectionMessageId(session,role,source) : undefined;
      const assistantSelectionId=t.modelText && issuedSource(t.assistantSelectionSource,'assistant');
      const userSelectionId=issuedSource(t.userSelectionSource,'user') ??
        (managed && !child && t.canSelectUserText ? selectionMessageId(session,t.id) : undefined);
      const duplicate=lastMessage?.output===reply;
      const replaceIncompleteDuplicate=Boolean(assistantSelectionId && duplicate &&
        lastMessage && (lastMessage.ended===null || lastMessage.failed));
      const showReply=Boolean(reply && (!duplicate || replaceIncompleteDuplicate));
      const lastAssistant=direct.findLast(item=>item.kind==='assistant' && item.output);
      const canRetry=managed && !child && !assistantScope && t.owned===1 && t.canRetry===true;
      const canFeedback=managed && !child && !assistantScope && t.owned===1 && t.canFeedback===true;
      const canFork=forkEnabled && t.owned===1 && t.status==='completed' && t.canFork===true;
      const actionRowId=showReply ? start+999_995 : lastAssistant && start+1+lastAssistant.seq;
      if(actionRowId!==undefined && (canRetry || canFeedback || canFork)) turnActions.set(t.id,{rowId:actionRowId,canRetry,canFeedback,canFork});
      const nativeActions=(rowId:number)=>turnActions.get(t.id)?.rowId===rowId ? {
        entityId:t.id,...(canRetry || canFork?{actions:{...(canRetry?{canRetry:true as const}:{}),
          ...(canFork?{canFork:true as const}:{})}}:{}),
        ...(canFeedback && t.feedback?{feedback:t.feedback}:{}),
      } : {};
      const activity=direct.flatMap(item=>{
        const row={...base,rowId:start+1+item.seq,createdAt:item.started};
        if (item.kind==='assistant') {
          if (!item.output || (replaceIncompleteDuplicate && item===lastMessage)) return [];
          return [{...row,...(managed?nativeActions(row.rowId):{entityId:item.id}),
            ...(assistantSelectionId && duplicate && item===lastMessage ? {projectSelectionMessageId:assistantSelectionId} : {}),
            kind:'assistantText',text:item.output,state:item.failed || (item.ended===null && !running)?'interrupted':item.ended===null?'streaming':'complete'}];
        }
        const activityRow={...row,entityId:item.id};
        if (item.kind==='model') {
          const interrupted=Boolean(item.failed || (item.ended===null&&!running));
          const active=item.ended===null && !interrupted;
          const reasoning=managed && localReasoningSupported ? modelReasoningSchema.safeParse(jsonValue(item.input)) : undefined;
          if (reasoning?.success && reasoning.data.text.trim()) {
            const {text,startedAt,endedAt}=reasoning.data;
            const streaming=endedAt===undefined && active && item.name==='thinking';
            const stoppedAt=endedAt??item.ended??(active?undefined:t.updatedAt);
            return [{...activityRow,kind:'reasoning',localOnly:true,text,
              state:streaming?'streaming':endedAt===undefined && interrupted?'interrupted':'complete',
              ...(stoppedAt===undefined?{}:{durationMs:Math.max(0,stoppedAt-startedAt)})}];
          }
          const label=interrupted?'模型生成中断':active?(item.name==='thinking'?'模型正在思考':'模型正在生成')
            :item.output==='模型完成了一轮推理。'?'模型已完成思考':'模型已生成输出';
          return [{...activityRow,kind:'timelineMarker',lane:'assistantWork',marker:{type:'projectActivity',
            label,status:item.failed?'failed':interrupted?'interrupted':active?'running':'completed',durationMs:item.duration??undefined}}];
        }
        if (item.kind==='subagent') {
          const task=delegationSchema.safeParse(jsonValue(item.input));
          return [{...activityRow,kind:'subagent',subagentType:item.name??t.assistant,
            ...(task.success?{childSessionId:'sess_'+item.id.slice('child/'.length),parentToolCallId:task.data.parentToolCallId}:{}),
            summaryText:item.output??(task.success?task.data.title:item.input)??'',
            status:item.ended?(item.failed?'failed':'success'):running?'running':'cancelled',
            startedAt:item.started,endedAt:item.ended??undefined}];
        }
        if (item.name==='todo_write' && item.ended!=null && !item.failed) {
          const receipt=todoResultSchema.safeParse(jsonValue(item.output));
          if (receipt.success && (!view.plan || item.ended>=view.plan.updatedAt)) {
            view.plan={updatedAt:item.ended,items:receipt.data.todos.map(({content,status})=>({
              id:content,content,status:status==='in_progress'?'inProgress':status}))};
          }
        }
        const task=assistantScope ? undefined : links.get(item.id);
        const input=task?{description:task.title,prompt:task.instruction,subagent_type:'Employee',color:'pink'}:nativeToolInput(item.name,jsonValue(item.input),workspacePath);
        const toolName=task?'Agent':nativeToolName(item.name);
        return [{...activityRow,kind:'toolCall',toolCallId:item.id,toolName,input,
          inputText:item.input??'',status:item.ended?(item.failed?'error':'success'):running?'running':'cancelled',
          startedAt:item.started,endedAt:item.ended??undefined,
          ...(item.output===null?{}:{output:toolOutput(item.name,item.output)}),
          ...(item.failed?{error:{code:'project_tool_failed',message:item.output||'工具调用失败'}}:{})}];
      });
      const statusLabel={queued:'任务排队中',running:'任务执行中',completed:'任务完成',failed:'任务失败',
        interrupted:'任务中断',cancelled:'任务已停止'}[t.status];
      const executor=t.executionAssistant??t.assistant;
      const planStatus=t.plan?.decision==='approve'?'计划已批准。'
        :t.plan?.decision==='reject'?'计划已退回。'+(t.plan.feedback?'\n\n修改意见：'+t.plan.feedback:''):'';
      const actionable=!child && t.owned===1 && t.assistant==='Vertin' && t.status==='completed';
      const artifacts=(t.artifacts??[]).map((item,index)=>({...base,rowId:start+500_000+index,kind:'artifact',
        artifactVersionId:item.id,logicalArtifactKey:item.id,displayName:item.name,artifactType:item.type,
        mimeType:item.mime,sizeBytes:item.size,sha256:item.sha,ref:item.ref,state:'current' as const}));
      if(managed && (child || t.owned===1)) {
        const activities=new Map(direct.filter(item=>item.kind==='tool' && item.name==='create_project_file' &&
          item.failed===0 && item.ended!==null).map(item=>[item.id,item.seq]));
        for(const item of (t.projectFileArtifacts??[]).filter(item=>activities.has(item.activityId) &&
          (child || item.sourceTurnId===t.id)).sort((a,b)=>activities.get(a.activityId)!-activities.get(b.activityId)!)) {
          const rowId=start+500_000+artifacts.length;
          const {sourceTurnId,activityId}=item;
          const activitySeq=activities.get(activityId)!;
          const openable=Boolean(copyAvailable && copy && currentHistory && item.source.executor===copy.copy.executor &&
            item.source.workspaceAffinity===copy.copy.workspaceAffinity);
          artifacts.push({...base,rowId,kind:'artifact',artifactVersionId:item.id,logicalArtifactKey:item.id,displayName:item.name,
            artifactType:'text',mimeType:item.mime,sizeBytes:item.size,sha256:item.sha,ref:item.ref,state:'current',
            ...(openable?{managedProjectFile:{sourceTurnId,activityId}}:{})});
          if(!openable || !currentHistory) continue;
          const verifySource=async ()=>{
            const page=new URLSearchParams(query);
            page.set('historyRevision',currentHistory);
            page.set('activityTurn',String(t.position));
            page.set('beforeSeq',String(activitySeq+1));
            const current=z.object({...workbenchScope,
              history:historyPageSchema,turns:z.array(turnSchema)}).parse(await request('workbench?'+page,undefined,session));
            const turn=current.turns[0];
            return current.history.revision===currentHistory && current.turns.length===1 && turn?.id===t.id && turn.position===t.position &&
              (child || turn.owned===1) && turn.activity.some(event=>event.id===activityId && event.seq===activitySeq &&
                event.kind==='tool' && event.name==='create_project_file' && event.failed===0 && event.ended!==null) &&
              turn.projectFileArtifacts?.some(candidate=>JSON.stringify(candidate)===JSON.stringify(item));
          };
          projectArtifactReads.set(rowId,{target:{rowId,artifactVersionId:item.id,sourceTurnId,activityId,ref:item.ref},read:async()=>{
            if(!await copyCurrent() || !await verifySource()) throw Error('project_artifact_unavailable');
            const text=await readVerifiedProjectArtifact(workspacePath,item);
            if(!await verifySource() || !await copyCurrent()) throw Error('project_artifact_unavailable');
            return {ref:item.ref,text};
          }});
        }
      }
      const rewound=t.rewound ? [{...base,rowId:start+900_001,kind:'timelineMarker',
        lane:'assistantWork' as const,marker:{type:'checkpointRestored' as const,checkpointId:t.id}}] : [];
      // 受管摘要和展开结果共用同一份已证实的补丁；不能把未知行数或半段保护成完整 diff。
      const turnFiles=managed
        ? (child ? [] : confirmedFileChangesFromActivity(direct).files.flatMap(({ complete, ...item }) => complete ? [item] : []))
        : fileChangesFromActivity(direct);
      const fileState=managed && t.rewound ? 'reverted' as const : 'active' as const;
      if(!child && turnFiles.length) {
        if(managed) fileDetails.set(t.id,{rowId:start,state:fileState,items:turnFiles});
        else fileChangesByTurn.set(t.id,turnFiles);
      }
      const canEdit=editEnabled && t.assistant==='Vertin' && t.owned===1 && t.canEdit===true && t.managedCanEdit===true && !t.attachments?.length;
      if(canEdit) editRows.set(t.id,start+1);
      return [
        {...base,...source,rowId:start,entityId:t.id,kind:'turnHeader',origin:'userInput',state,startedAt:t.createdAt,
          ...(managed && ordinaryTask && !child && t.owned===1 && t.assistant==='Vertin' && t.canRewindFiles===true && !t.rewound && turnFiles.length ? {actions:{canPreviewFileRewind:true as const,...(confirmRewindEnabled?{canConfirmFileRewind:true as const}:{})}} : {}),
          ...(turnFiles.length?{fileChanges:{...fileChangeTotals(turnFiles),state:fileState}}:{}),
          ...(running?{}:{endedAt:t.updatedAt})},
        {...base,...source,rowId:start+1,kind:'userInput',origin:t.assistant==='Vertin'?'realUser':'mailbox',text:t.message,
          ...(userSelectionId ? {projectSelectionMessageId:userSelectionId} : {}),
          ...(nativeTextSelectionsSupported && projectTextSelections && t.owned===1 && t.textSelections ?
            {conversationQuotes:t.textSelections.map(({role,source,sourceVersion,text,comment})=>({
              messageId:textSelectionMessageId(session,role,{source,sourceVersion}),text,comment,
            }))} : managed && !child && t.userSelection ?
            {conversationQuotes:[{messageId:selectionMessageId(session,t.userSelection.source),text:t.userSelection.text,comment:t.userSelection.comment}]} : {}),
          ...(canEdit?{entityId:t.id,actions:{canEdit:true as const}}:{}),
          ...(attachmentCards(t.attachments).length?{attachments:attachmentCards(t.attachments)}:{})},
        ...activity,...guides.filter(r=>r.foregroundExecutionId===t.id && r.state==='consumed' && r.receiptSequence!<499999 &&
          !direct.some(item=>item.seq===r.receiptSequence)).map(r=>({...base,rowId:start+1+r.receiptSequence!,createdAt:r.admittedAt,
          createdAtSeq:r.receiptSequence!,kind:'userInput',origin:'realUser',sourceCommandId:r.commandId,text:r.message})),...artifacts,...rewound,
        ...(showReply?[{...base,rowId:start+999_995,kind:'assistantText',text:reply,
          ...(assistantSelectionId ? {projectSelectionMessageId:assistantSelectionId} : {}),
          ...(managed?nativeActions(start+999_995):actionable?{entityId:t.id}:{}),
          state:running?'streaming':state==='failed'?'failed':state==='completedInterrupted'?'interrupted':'complete'}]:[]),
        ...(t.deliveryReceipt?[{...base,rowId:start+999_996,kind:'timelineMarker',lane:'turnTailBoundary',
          marker:{type:'projectActivity',label:t.deliveryReceipt,status:'completed'}}]:[]),
        ...(planStatus?[{...base,rowId:start+999_997,kind:'timelineMarker',lane:'turnTailBoundary',
          marker:{type:'projectActivity',label:planStatus,status:'completed'}}]:[]),
        {...base,rowId:start+999_998,kind:'timelineMarker',lane:'turnTailBoundary',
          marker:{type:'projectActivity',label:t.terminalLabel || executor+' · '+statusLabel,status:t.status}},
      ];
    });
    // team 任务有 turnId 时挂到原任务回合上，保留员工/审查/成果与原任务、原会话的对应关系；
    // 没有锚点的任务与角色一起放原任务顶部，避免把状态从对象旁边挪走。
    const mapped=child?{rows:[] as any[],remaining:state.team?.tasks??[]}:teamRows(displayTeam?.tasks??[],state.turns);
    rows.push(...mapped.rows);
    const teamText = teamSummary(displayTeam?{roles:displayTeam.roles,tasks:mapped.remaining}:undefined);
    if (teamText) rows.unshift({turnId:'team-surface',productTurnId:'team-surface',createdAt:Date.now(),
      createdAtSeq:0,rowId:1,kind:'assistantText',text:teamText,state:'complete'});
    if (managed) {
      const occupied=new Set(rows.map(row=>row.rowId));
      for(const receipt of compactReceipts) {
        if(receipt.state!=='applied' || receipt.completedAt===undefined) continue;
        const source=state.turns.find(turn=>turn.id===receipt.sourceTurnId && turn.owned===1 && turn.status==='completed');
        if(!source) continue;
        const base=source.position*1_000_000;
        let rowId=base+900_100+createHash('sha256').update(receipt.commandId).digest().readUInt32BE(0)%99_000;
        while(occupied.has(rowId)) rowId++;
        occupied.add(rowId);
        rows.push({turnId:source.id,productTurnId:source.id,createdAt:receipt.completedAt,createdAtSeq:source.position,
          rowId,kind:'timelineMarker',lane:'assistantWork',sourceCommandId:receipt.commandId,
          marker:{type:'compact',origin:'manual',status:'success'}});
      }
    } else if (state.compaction && state.turns.length) {
      const lastTurn=state.turns.at(-1)!;
      rows.push({turnId:lastTurn.id,productTurnId:lastTurn.id,createdAt:state.compaction.created,
        createdAtSeq:lastTurn.position,rowId:lastTurn.position*1_000_000+900_000,kind:'timelineMarker',lane:'assistantWork',
        marker:{type:'compact',origin:'manual',status:'success',tokensBefore:state.compaction.tokensBefore??undefined,
          tokensAfter:state.compaction.tokensAfter??undefined}} as any);
    }
    // The managed workbench summary can arrive before the scoped list. Only list-backed cards can be decided.
    view.pendingInteractions=(managed?[]:state.pendingInteractions).filter(item=>
      (item.sessionId===undefined || item.sessionId===session) &&
      isOrdinaryApproval({kind:item.name,risk:item.name}) &&
      !visibleApprovals.some(({approval})=>approval.id===item.id)).map(item=>{
      // 权限卡的 title 与参数预览是两个区域；detail 再放一遍同一行 summary 会把动作显示两次。
      // 这里把 summary 拆回对应工具的原生入参，确认窗按原生文件/命令预览呈现。
      const [head,...rest]=item.summary.split('\n');
      let detail:unknown={rawInput:{}};
      const create=/^创建 (.+)$/.exec(head ?? '');
      const edit=/^修改 (.+)$/.exec(head ?? '');
      const run=/^在 (.+) 执行 (.+)$/.exec(head ?? '');
      if(item.name==='create_project_file' && create)
        detail={rawInput:{file_path:resolve(workspacePath,create[1]!)}};
      else if(item.name==='edit_project_text' && edit)
        detail={rawInput:{file_path:resolve(workspacePath,edit[1]!),
          old_string:(rest.find(line=>line.startsWith('- '))??'').slice(2),
          new_string:(rest.find(line=>line.startsWith('+ '))??'').slice(2)}};
      else if(item.name==='run_project_test' && run)
        detail={rawInput:{command:run[2],cwd:resolve(workspacePath,run[1]!)}};
      return {interactionId:item.id,kind:'permission',anchorRowId:null,createdAt:item.created,
        payload:{kind:'permission',toolCallId:item.id,toolName:nativeToolName(item.name),
          summary:head??item.summary,detail,options:[...(item.canApprove===false?[]:[{optionId:'allowOnce',label:'允许一次',kind:'allowOnce'}]),
          ...(item.canDeny===false?[]:[{optionId:'deny',label:'拒绝',kind:'deny'}])]}};
    });
    // H 的 plans[] 现在是权威目录，turns[].plan 共享同一投影；两者都可能出现，
    // 这里按 activityId 去重，只给仍未决定的计划生成一次待审交互。
    // 原生 v4 的 ElicitationDialog 直接消费这条 userInput 交互（schema=plan_approval），
    // 批准/退回由原生弹窗提交，窗口层不再另注入审批条。
    const pendingPlans: typeof state.plans = [];
    const seenPlans = new Set<string>();
    for (const plan of [...state.plans,
      ...state.turns.flatMap(turn=>turn.plan?[{...turn.plan,activityId:turn.plan.activityId,
        turnId:turn.plan.turnId ?? turn.id}]:[])]) {
      if(seenPlans.has(plan.activityId)) continue;
      seenPlans.add(plan.activityId);
      pendingPlans.push(plan);
    }
    const planTargets=new Map<string,{turnId:string;activityId:string}>();
    for(const plan of pendingPlans) {
      if(plan.status!=='pending_review' && !plan.decision) continue;
      const interactionId='plan:'+plan.activityId;
      const turn=state.turns.find(item=>item.id===plan.turnId);
      planTargets.set(interactionId,{turnId:plan.turnId,activityId:plan.activityId});
      if(plan.decision) continue;
      view.pendingInteractions.push({interactionId,kind:'userInput',anchorRowId:null,
        createdAt:turn?.updatedAt??Date.now(),
        // 原生 ExitPlanMode 只有一个「批准」选项；退回意见走同一个自由输入框，
        // 提交非 approve 文本即为退回。多列一个「退回」选项会让弹窗提交无意见的
        // deny，服务器（退回必须带意见）无法落库。
        payload:{kind:'userInput',prompt:'计划待批准',freeText:true,toolName:'ExitPlanMode',
          toolCallId:plan.activityId,
          questions:[{question:'批准后按该计划继续；如需退回，请在输入框填写修改意见后提交。',header:'计划审批',
            options:[{value:'approve',label:'批准计划'}]}],
          schema:{interaction:'plan_approval',requireSelectedOption:true,toolName:'ExitPlanMode',turnId:plan.turnId,
            activityId:plan.activityId,plan:plan.plan},
          input:{interaction:'plan_approval',toolName:'ExitPlanMode',plan:plan.plan},
          traceId:plan.turnId}} as never);
    }
    // H 的命令类审批映射成原生权限卡：原生弹窗负责文件/命令预览与「允许一次/拒绝」，
    // 决定走 POST /v1/approvals/{id}（版本校验）。手机审批要设备预览，不搬进桌面。
    // 审批目标只随本次快照构建并返回，由发起该次 action 的调用消费；不跨会话共享。
    const approvalTargets=new Map<string,ApprovalTarget>();
    for(const {approval,interaction} of visibleApprovals) {
      const {id,sessionId,turnId,version}=approval;
      approvalTargets.set(interaction.interactionId,{id,sessionId,turnId,version});
      view.pendingInteractions.push(interaction as never);
    }
    for(const [interactionId,target] of resumeTargets) {
      const turnId=teamTurns.get(target.requestId);
      const anchor=rows.find(row=>row.turnId===turnId && row.kind==='userInput');
      const turn=state.turns.find(item=>item.id===turnId);
      view.pendingInteractions.push({interactionId,kind:'userInput',anchorRowId:anchor?.rowId??null,createdAt:turn?.updatedAt??0,
        payload:{kind:'userInput',prompt:'此任务正在等待资源。继续后仍由原员工实施。',freeText:false,
          options:[{optionId:guardianResumeOption,label:'继续实施'}]}} as never);
    }
    const last=state.turns.at(-1)?.status;
    if (process.env.SONETTO_PROJECT_DEBUG === '1') console.log(JSON.stringify({
      event:'project.interactions', session:sessionId,
      plans:state.plans.map(p=>({turnId:p.turnId,status:p.status,activityId:p.activityId})),
      interactions:view.pendingInteractions.map(item=>({id:item.interactionId,kind:item.kind,payload:item.payload.kind})),
      teamTasks:(displayTeam?.tasks??[]).map(task=>({title:task.title,requestId:task.requestId,turnId:task.turnId,
        deliveryError:task.deliveryError?.code??null})),
    }));
    view.control.phase = busy?'running':last==='failed'?'error':
      last==='cancelled'||last==='interrupted'?'completedInterrupted':rows.length?'completedSuccess':'draft';
    const disabled = {allowed:false as const,reasonCode:'sonetto.workbench.read_only'};
    const deny=(reasonCode:string)=>({allowed:false as const,reasonCode});
    // The native queue panel binds mutation callbacks whenever items are projected.
    const queue=(managed?undefined:state.queue)??{items:[],autoDrain:true};
    const queueItems=queue.items.map((item,index)=>({
      sourceCommandId:item.request??item.id,queueItemId:item.id,clientId:'project-workbench',kind:'sendText' as const,
      text:item.text,attachments:[],delivery:{requested:'queue' as const,admitted:'queue' as const},
      order:{admissionSeq:index+1,queuePosition:index},steer:{state:'notRequested' as const},
      dispatch:{state:'queued' as const},admittedAt:item.created,
      modelSelection:selection,mode:'build' as const,planEnabled:false,
      ...(item.editor?{editLock:{editorId:item.editor,clientId:'project-workbench'}}:{}),
    }));
    const fifoItems=fifo.flatMap((r,i)=>r.state==='promoted'?[]:[{sourceCommandId:r.commandId,queueItemId:r.commandId,
      clientId:'project-workbench',kind:'sendText' as const,text:editableQueueRows.get(r.commandId)?.text??r.message,
      ...(editableQueueRows.get(r.commandId)?.lock ? {editLock:{
        editorId:editableQueueRows.get(r.commandId)!.lock!.editorId,clientId:editableQueueRows.get(r.commandId)!.lock!.clientId,
      }}:{}),attachments:[],managedQueueState:r.state,
      delivery:{requested:'queue' as const,admitted:'queue' as const},order:{admissionSeq:i+1,queuePosition:i},
      steer:{state:'notRequested' as const},dispatch:{state:'queued' as const},admittedAt:r.admittedAt}]);
    const maintenanceItems=typedItems.map(row=>({sourceCommandId:row.queueItemId,queueItemId:row.queueItemId,
      clientId:'project-workbench',kind:'compact' as const,text:'',attachments:[],
      managedQueueState:row.state==='queued'?'queued' as const:'held' as const,
      order:{admissionSeq:0},steer:{state:'notRequested' as const},
      delivery:{requested:'queue' as const,admitted:'queue' as const},
      dispatch:{state:row.state==='selected'?'reserved' as const:'queued' as const},admittedAt:row.admittedAt,
      modelSelection:{providerId:'project-gateway',modelId:row.model,options:{reasoningLevel:row.level??'default'}}}));
    const mixedItems=new Map([...fifoItems,...maintenanceItems].map(row=>[row.queueItemId,row]));
    const orderedItems=typed?typed.order.map((id,index)=>({...mixedItems.get(id)!,
      order:{admissionSeq:index+1,queuePosition:index}})):fifoItems;
    view.queue={...(policy?{pauseReason:policy.pauseReason}:{}),
      items:[...queueItems,...orderedItems,...guides.filter(r=>r.foregroundExecutionId===active?.id && (r.state==='admitted'||r.state==='sent')).map((r,i)=>({
      sourceCommandId:r.commandId,queueItemId:r.commandId,clientId:'project-workbench',kind:'sendText' as const,text:r.message,attachments:[],
      delivery:{requested:'guide' as const,admitted:'guide' as const},order:{admissionSeq:i+1},steer:{state:'steering' as const},
      dispatch:{state:'queued' as const},admittedAt:r.admittedAt}))],
      autoDrain:policy?.autoDrain??(orderedItems.length?orderedItems.some(r=>r.managedQueueState==='queued'):queue.autoDrain)};
    view.goal=state.goal?{...state.goal,status:state.goal.status as any,verifications:[],iterations:[]}:null;
    // 运行中子智能体条与子会话 tab 清理读 snapshot.subagents；纯投影见 project-projection.mjs。
    const subagents=subagentProjection(state.turns,view.revision);
    if(subagents && !assistantScope) view.subagents=subagents as never;
    const goalStatus=state.goal?.status??null;
    view.availability = {
      fork:[...turnActions.values()].some(row=>row.canFork)?{allowed:true}:deny('forkUnsupported'),
      compact:compactSelection||compactEnqueueOffer?{allowed:true}:deny('compactUnsupported'),
      switchModelConfig:!child && !assistantScope && modelChoices.length ? {allowed:true} : disabled,
      setFollowupMode:child||assistantScope?disabled:{allowed:true},
      queueEdit:managed?editProjection&&editProjection.items.length?{allowed:true}:deny('queueUnsupported'):child?disabled:{allowed:true},
      sendQueuedNow:managed?deny('queueUnsupported'):
        !child && busy && queueItems.length?{allowed:true}:deny('sendQueuedNowRequiresRunning'),
      pauseGoal:!child && ['active','verifying','notSatisfied'].includes(goalStatus??'')?{allowed:true}:deny(goalStatus===null?'noGoalToPause':'goalNotActive'),
      resumeGoal:!child && goalStatus==='paused'?{allowed:true}:deny(goalStatus===null?'noGoalToResume':'goalNotPaused'),
      rewindFiles:deny('rewindUnsupported'),
      editUserQuery:editRows.size?{allowed:true}:deny('editUserQueryUnsupported'),
      feedback:[...turnActions.values()].some(row=>row.canFeedback)?{allowed:true}:deny('feedbackUnsupported'),
    };
    view.backgroundWorks=[];
    if (!child) for (const item of state.backgroundWorks) {
      const childId=/^child\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(item.id)?.[1];
      const kind=item.kind??(childId?'subagent':'bash');
      const status=item.status==='interrupted'?'cancelled':item.status;
      if (kind!=='bash' && kind!=='subagent' && kind!=='workflow') continue;
      if (status!=='running' && status!=='failed' && status!=='cancelled' && status!=='resultPending') continue;
      view.backgroundWorks.push({workId:item.id,kind,title:item.title,status,startedAt:item.started,
        ...(item.ended==null?{}:{endedAt:item.ended}),...(kind==='subagent'&&childId?{childSessionId:'sess_'+childId}:{}),
        anchorRowId:null});
    }
    view.workflowRuns={revision:state.workflows.length,runs:state.workflows.map(item=>({
      runId:item.id,status:item.status as any,usage:{spentTokens:0,nodesUsed:0},actors:[],nodes:[],
      lastEventSequence:0,...(item.output?{resultPreview:item.output.slice(0,2000)}:{})}))};
    view.control.sessionEnded=!busy && rows.length>0;
    if(managed && !child && exactStopV1.safeParse(state.capabilities).success) Object.assign(view.control,{managedStopCommandVersion:1});
    if(active) {
      view.control.activeWorks=[{kind:'primaryTurn',foregroundExecutionId:active.id,startedAt:active.createdAt}];
      if(!assistantScope) Object.assign(view.control,{canStop:true,stopState:'stoppable',stopTargetKind:'assistant'});
    }
    if(target===sessionId) {
      if (!activeCompact) observedQueueCompact=undefined;
      else {
        if(observedQueueCompact?.id!==activeCompact.queueItemId) observedQueueCompact={id:activeCompact.queueItemId,at:Date.now()};
        Object.assign(view.control,{canStop:activeCompact.canStop,
          ...(activeCompact.canStop?{stopState:'stoppable'}:{}),stopTargetKind:'compact',
          activeWorks:[{kind:'compact',foregroundExecutionId:activeCompact.queueItemId,
            sourceCommandId:activeCompact.queueItemId,startedAt:observedQueueCompact.at}]});
      }
    }
    view.inputRouting=child?{mode:'reject',reasonCode:'sonetto.workbench.read_only'}
      :activeCompact ? activeCompact.acceptsQueue?{mode:'enqueue'}:{mode:'reject',reasonCode:'sonetto.queue.compaction.pending'}:
        idleAppend?{mode:'enqueue'}:busy && managed?guideCapable && guideTarget && followupMode==='guide'?{mode:'guide'}:
        queueTarget && followupMode==='queue'?{mode:'enqueue'}:{mode:'reject',reasonCode:'sonetto.guide.unavailable'}:busy?{mode:'enqueue'}:
        (queueItems.length||typed?.order.length)&&!view.queue.autoDrain?{mode:'choice',reasonCode:'heldQueueInputRequiresChoice'}:{mode:'startNow'};
    if(assistantScope) view.inputRouting=state.inputAvailable===true ? {mode:'startNow'} :
      {mode:'reject',reasonCode:'sonetto.workbench.assistant_input_unavailable'};
    // capabilities 是父会话的状态：child 轮询只投影，不覆盖父通道的最近值。
    if(!child) lastCapabilities=state.capabilities??null;
    if(state.history) {
      rows.sort((a,b)=>a.rowId-b.rowId);
      if(rows.some((row,index)=>!Number.isSafeInteger(row.rowId) || (index && rows[index-1]!.rowId===row.rowId)))
        throw Error('ambiguous_history_row');

    }
    const ack={subscriptionId,mode:'snapshot' as const,logEpoch};
    const frame=conversationTopicFrameSchema.parse({topic:'conversation/'+target,subscriptionId,fromSeq:0,toSeq:seq,
      sentAt:Date.now(),payload:{kind:'snapshot',snapshot:{...view,rows:{window:state.history?rows.slice(-limits.snapshotTailWindowRows):rows,totalCount:rows.length,firstRowId:rows[0]?.rowId??null}}}});
    if (frame.payload.kind!=='snapshot') throw Error('Unexpected frame');
    // The H plans list and per-turn plan share one ledger. A directory entry also needs a real,
    // navigable activity row. The bounded H history can omit that row even for a known plan.
    const planKey=(turnId:string,activityId:string)=>JSON.stringify([turnId,activityId]);
    const directory=new Map(state.plans.map(plan=>[planKey(plan.turnId,plan.activityId),plan]));
    const turnsById=new Map(state.turns.map(turn=>[turn.id,turn]));
    const planRows=(state.history?rows:frame.payload.snapshot.rows.window).flatMap(row=>{
      if(row.kind!=='toolCall' || row.toolName!=='ExitPlanMode' || !['success','error','cancelled'].includes(row.status)) return [];
      const attached=turnsById.get(row.turnId)?.plan;
      const matching=attached?.activityId===row.toolCallId ? attached : undefined;
      const plan=directory.get(planKey(matching?.turnId??row.turnId,row.toolCallId))??matching;
      if(plan?.name!=='ExitPlanMode' || !plan.plan.trim()) return [];
      const input=row.input && typeof row.input==='object' && !Array.isArray(row.input) ? row.input : {};
      if('plan' in input && input.plan===plan.plan) return [row];
      const canonical={...input,plan:plan.plan};
      return [{...row,input:canonical,inputText:JSON.stringify(canonical)}];
    }).sort((a,b)=>b.rowId-a.rowId);
    if (process.env.SONETTO_PROJECT_DEBUG === '1') console.log(JSON.stringify({
      event: 'project.snapshot', session: id, seq, turns: state.turns.length, rows: rows.length,
      kinds: rows.map((row:{kind:string})=>row.kind), frameChars: JSON.stringify(frame).length,
    }));
    return {ack,frame,historyPending:state.history && !historyComplete?fillPending:undefined,historyRows:historyComplete?rows:undefined,snapshot:frame.payload.snapshot,inputAvailable:assistantScope?state.inputAvailable===true:!child&&!busy,inputCommandId:undefined,
      modelVersion:state.modelSelection?.version,projectTextSelections,planTargets,approvalTargets,resumeTargets,fileDetails,turnActions,editRows,planRows,
      async readProjectArtifact(target:ProjectArtifactTarget) {
        const admitted=projectArtifactReads.get(target.rowId);
        if(!admitted || JSON.stringify(admitted.target)!==JSON.stringify(target)) throw Error('project_artifact_unavailable');
        return admitted.read();
      }};
    };
  }
  const snapshot=conversation(sessionId);
  snapshots.set(sessionId,snapshot);
  async function loadBranches() {
    // 统一后端不提供分支路由时降级为空：主会话照常打开，只是没有分叉任务。
    const rows=await request('workbench/branches').then(data=>
      z.array(z.object({id:z.uuid(),createdAt:z.number(),sourceSessionId:z.uuid().nullable()})).parse(data)
    ).catch(()=>[]);
    const allowed=new Set([id]);
    for (const row of rows) if(row.sourceSessionId && allowed.has(row.sourceSessionId)) allowed.add(row.id);
    return rows.filter(row=>allowed.has(row.id)).map(row=>{
      const id='sess_'+row.id;
      if(!snapshots.has(id)) snapshots.set(id,conversation(id));
      branches.add(id);
      return {id,createdAt:row.createdAt};
    });
  }
  if(!assistantScope) await loadBranches();
  // POST 回执是 H 的顶层 turn（{id,sessionId,...,requestId}），GET 回执是 {requestId,turn|null}；
  // 两个端点形状不同，各自解析，只共用 turn 的 ID/会话归属校验。
  const sentTurnSchema=z.object({id:z.uuid(),sessionId:z.uuid(),requestId:z.string()});
  const receivedReceiptSchema=z.object({requestId:z.string(),admissionVersion:z.unknown().optional(),
    sessionConfiguration:z.unknown().optional(),managedEdit:z.object({source:z.uuid(),intent:z.string().regex(/^[0-9a-f]{64}$/)}).optional(),turn:z.object({id:z.uuid(),sessionId:z.uuid(),
    requestId:z.string().nullable().optional()}).nullable()});
  function assertTurnIdentity(turn:{id:string;sessionId:string;requestId?:string|null},session:string,requestId:string) {
    if(turn.sessionId!==session) throw Error('engine_input_unconfirmed');
    if(turn.requestId!=null && turn.requestId!==requestId) throw Error('engine_input_unconfirmed');
  }
  async function sendMessage(session:string,requestId:string,text:string,
    images?:{data:string;mimeType:string;name?:string}[],quote?:ProjectSelection,worktreeScope?:string) {
    const parsed=sentTurnSchema.safeParse(await request('messages',
      {requestId,message:text,...(images?.length?{images}:{}),...(quote?{quote}:{})},session,
      worktreeScope ? {'x-sonetto-worktree-scope':worktreeScope} : undefined));
    if(!parsed.success || parsed.data.requestId!==requestId) throw Error('engine_input_unconfirmed');
    assertTurnIdentity(parsed.data,session,requestId);
  }
  async function readMessageReceipt(session:string,requestId:string) {
    const parsed=receivedReceiptSchema.safeParse(await request('messages/'+encodeURIComponent(requestId),undefined,session));
    if(!parsed.success || parsed.data.requestId!==requestId) throw Error('engine_input_unconfirmed');
    // 显式 turn:null 才是 H 的“未知”；缺 turn 字段按畸形回执处理，不能静默当成未知。
    if(parsed.data.turn===null) return null;
    assertTurnIdentity(parsed.data.turn,session,requestId);
    return {...parsed.data.turn,managedEdit:parsed.data.managedEdit,admissionVersion:parsed.data.admissionVersion,
      sessionConfiguration:parsed.data.sessionConfiguration};
  }
  const editPayload=z.object({
    target:z.object({rowId:z.number().int(),entityId:z.uuid()}).strict(),newText:z.string().min(1),
    workspaceMode:z.literal('preserve').optional(),mode:z.literal('build').optional(),planEnabled:z.literal(false).optional(),
    attachments:z.array(z.never()).max(0).optional(),conversationQuotes:z.array(z.never()).max(0).optional(),
    modelSelection:z.object({providerId:z.literal('project-gateway'),modelId:z.string(),
      options:z.object({reasoningLevel:z.string()}).strict()}).strict().optional(),
  }).strict();
  function editAck(commandId:string,session:string,revision:number) {
    return {commandId,status:'accepted' as const,revisionAtDecision:revision,
      result:{type:'editUserQuery' as const,disposition:'rewind' as const,sessionId:session}};
  }
  const nativeTargetSchema=z.object({target:z.object({rowId:z.number(),entityId:z.uuid()}),
    feedback:z.enum(['like','dislike']).nullable().optional()});
  const retryReceiptSchema=z.object({requestId:z.string(),turnId:z.uuid(),replayed:z.boolean()});
  const feedbackReceiptSchema=z.object({turnId:z.uuid(),feedback:z.enum(['like','dislike']).nullable()});
  type NativeDecision={status:'accepted'|'stale'|'rejected';reasonCode?:string};
  type RetryAttempt={session:string;source:string;rowId:number;epoch:string;revision:number;decision:Promise<NativeDecision|null>};
  const retryAttempts=new Map<string,RetryAttempt>();
  function nativeFailure(error:unknown):NativeDecision|null {
    const {status,code}=error as {status?:number;code?:string};
    if(status!==undefined && status>=400 && status<500)
      return {status:status===404 || status===409 || status===410?'stale':'rejected',...(code?{reasonCode:code}:{})};
    return null;
  }
  async function retryDecision(commandId:string,attempt:RetryAttempt,reconcile:boolean) {
    let result=await attempt.decision;
    if(!result && reconcile) {
      const confirmed=await readMessageReceipt(attempt.session,commandId);
      if(confirmed && confirmed.id!==attempt.source) result={status:'accepted'};
    }
    return result && {commandId,revisionAtDecision:attempt.revision,...result};
  }
  async function replayRetry(attempt:RetryAttempt,envelope:{type:string;sessionId:string;commandId:string;
    baseLogEpoch?:string;baseRevision?:number;payload:unknown}) {
    const payload=nativeTargetSchema.safeParse(envelope.payload);
    if(envelope.type!=='retryTurn' || envelope.sessionId!=='sess_'+attempt.session || !payload.success ||
      payload.data.target.entityId!==attempt.source || payload.data.target.rowId!==attempt.rowId ||
      envelope.baseLogEpoch!==attempt.epoch || envelope.baseRevision!==attempt.revision)
      return {commandId:envelope.commandId,status:'stale' as const,reasonCode:'message_request_conflict',
        revisionAtDecision:attempt.revision};
    const result=await retryDecision(envelope.commandId,attempt,true);
    if(!result) throw Error('engine_input_unconfirmed');
    return result;
  }
  // H GET /v1/sessions 的绑定行：sessionMeta 与权威活跃归属共用同一解析。
  // activeTurnId 是 H 现有的物理活跃回合（ConversationService.sessions: activeTurnIds）。
  function projectTaskRequest(suffix:string, body?:object) {
    return request('workbench/tasks'+suffix+'?project='+encodeURIComponent(config.project),body,config.session);
  }
  const sessionAdmissionPath=(target=config.session)=>'workbench/admission/v1?project='+encodeURIComponent(config.project)+
    (target===config.session ? '' : '&root='+config.session);
  const teamWorkPath='workbench/team-work-start/v1?project='+encodeURIComponent(config.project)+'&root='+config.session;
  async function teamWorkCapabilities() {
    if (!managed || !(config.pairingToken??process.env.SONETTO_WORKBENCH_PAIRING_TOKEN)) return null;
    try { return z.strictObject({version:z.literal(1),receiptVersion:z.literal(1)})
      .safeParse(await request(teamWorkPath,undefined,config.session)).data??null; }
    catch { return null; }
  }
  function teamWorkAck(commandId:string,output:z.infer<typeof teamWorkReceipt>,configuration?:z.infer<typeof frozenSessionConfiguration>) {
    if (output.requestId!==commandId || output.sessionId!==id || output.teamWork.phase!=='started') throw Error('team_work_unconfirmed');
    return {commandId,status:'accepted' as const,revisionAtDecision:lastRevision,result:{
      type:'managedTeamWorkStart' as const,sessionId,turnId:output.turnId,teamWork:output.teamWork,
      ...(configuration ? {sessionConfiguration:configuration} : {}),
    }};
  }
  async function userTeamWork(commandId:string,configuration?:z.infer<typeof sessionAdmissionChoiceSchema>) {
    const decision=(status:'rejected'|'stale',reasonCode:string)=>({commandId,status,reasonCode,revisionAtDecision:lastRevision});
    if (!ordinaryTask || !await teamWorkCapabilities()) return decision('rejected','team_work_unsupported');
    try {
      const {sessionConfiguration,...receipt}=teamWorkReceipt.extend({sessionConfiguration:frozenSessionConfiguration})
        .parse(await request(teamWorkPath,{requestId:commandId,...(configuration ? {configuration} : {})}));
      return teamWorkAck(commandId,receipt,sessionConfiguration);
    } catch (error) {
      const code=(error as {code?:string}).code??'';
      if (['project_task_already_started','team_template_version_stale','message_request_conflict'].includes(code))
        return decision('stale',code);
      if (['team_work_not_found','team_work_template_required','invalid_team_work','invalid_session_admission','pairing_required',
        'session_archived','team_template_not_found','project_assistant_unavailable','project_compaction_busy','team_unavailable',
        'project_queue_full','project_queue_pending','message_request_gone'].includes(code))
        return decision('rejected',code);
      throw error;
    }
  }
  async function admissionCapabilities() {
    if(!managed || !(config.pairingToken??process.env.SONETTO_WORKBENCH_PAIRING_TOKEN)) return null;
    try {
      return admissionCapabilitiesSchema.safeParse(await request(sessionAdmissionPath(),undefined,config.session)).data??null;
    } catch { return null; }
  }
  function admissionAck(commandId:string,turnId:string,sessionConfiguration:z.infer<typeof frozenSessionConfiguration>) {
    return {commandId,status:'accepted' as const,revisionAtDecision:lastRevision,
      result:{type:'managedSessionAdmission' as const,sessionId,turnId,sessionConfiguration}};
  }
  async function admitMessage(commandId:string,message:string,configuration:z.infer<typeof sessionAdmissionChoiceSchema>,
    images?:{data:string;mimeType:string;name?:string}[],quote?:ProjectSelection) {
    const decision=(status:'rejected'|'stale',reasonCode:string)=>
      ({commandId,status,reasonCode,revisionAtDecision:lastRevision});
    if(!ordinaryTask || !await admissionCapabilities()) return decision('rejected','session_admission_unsupported');
    const responseSchema=sentTurnSchema.extend({sessionConfiguration:frozenSessionConfiguration});
    let output;
    try {
      output=responseSchema.parse(await request(sessionAdmissionPath(id),
        {requestId:commandId,message,configuration,...(images?.length?{images}:{}),...(quote?{quote}:{})}));
    } catch(error) {
      const code=(error as {code?:string}).code??'';
      if(['project_task_already_started','team_template_version_stale','message_request_conflict'].includes(code))
        return decision('stale',code);
      if(['session_admission_not_found','project_task_root_unavailable','pairing_required','invalid_session_admission',
        'session_admission_required','team_template_not_found','team_unavailable','project_quote_unsupported',
        'project_quote_unavailable','invalid_message','invalid_plan_request','project_assistant_unavailable',
        'session_archived','message_request_gone'].includes(code)) return decision('rejected',code);
      throw error;
    }
    if(output.requestId!==commandId) throw Error('session_admission_unconfirmed');
    assertTurnIdentity(output,id,commandId);
    const frozen=output.sessionConfiguration;
    if(frozen.template?.id!==configuration.template?.id || frozen.template?.version!==configuration.template?.expectedVersion ||
      (configuration.preset===undefined ? frozen.presetSource==='explicit' :
        frozen.presetSource!=='explicit' || frozen.preset!==configuration.preset))
      throw Error('session_admission_unconfirmed');
    return admissionAck(commandId,output.id,frozen);
  }
  const taskCreationReceipt=z.object({session:z.uuid(),state:z.enum(['draft','active','discarded']),
    admissionVersion:admissionVersion.optional()});
  const taskCreationRead=z.object({receipt:taskCreationReceipt.extend({fingerprint:z.string()}).nullable()});
  const forkRow=z.object({sourceSessionId:z.uuid(),turnId:z.uuid(),sessionId:z.uuid(),requestId:z.string()});
  const forkPath=(key:string)=>'/forks/'+id+'/'+encodeURIComponent(key);
  const worktreePlacement=z.strictObject({version:z.literal(1),executionScopeId:z.uuid(),
    state:z.enum(['ready','waiting_worker','needs_local_binding'])});
  const worktreeForkReceipt=z.strictObject({version:z.literal(1),requestId:z.uuid(),sourceSessionId:z.uuid(),
    turnId:z.uuid(),childSessionId:z.uuid(),executionScopeId:z.uuid(),status:z.enum(['prepared','committed'])});
  async function readWorktreeFork(source:string,key:string,turnId?:string) {
    const suffix='/forks/'+source+'/'+key+'/worktree/v1';
    const {receipt}=z.strictObject({receipt:worktreeForkReceipt.nullable()}).parse(await projectTaskRequest(suffix,
      turnId ? {action:'prepare',turnId} : undefined));
    if (receipt && (receipt.sourceSessionId!==source || receipt.requestId!==key || receipt.childSessionId===source ||
      (turnId && receipt.turnId!==turnId))) throw Error('worktree_fork_receipt_unconfirmed');
    return receipt;
  }
  async function worktreeForkCapabilities() {
    if (!managed || assistantScope || !config.project.startsWith('windows-')) return false;
    try {
      const scope=z.object({session:z.uuid(),project:z.string(),
        capabilities:z.object({managedWorktreeForkVersion:z.literal(1)}).optional()}).parse(await request('workbench?history=1',undefined,config.session));
      return scope.session===config.session && scope.project===config.project && scope.capabilities?.managedWorktreeForkVersion===1;
    } catch { return false; }
  }
  function checkedFork(row:z.infer<typeof forkRow>,key:string,turn?:string) {
    if(row.sourceSessionId!==id || row.requestId!==key || row.sessionId===id || (turn && row.turnId!==turn))
      throw Error('fork_receipt_unconfirmed');
    return row;
  }
  async function forkReceipt(key:string) {
    if(!z.uuid().safeParse(key).success) return null;
    try {
      const {receipt}=z.object({receipt:forkRow.nullable()}).parse(await projectTaskRequest(forkPath(key)));
      return receipt && checkedFork(receipt,key);
    } catch(error) {
      if((error as {status?:number;code?:string}).status===404 && (error as {code?:string}).code==='not_found') return null;
      throw error;
    }
  }
  function forkAck(commandId:string,child:string,revision:number) {
    return {commandId,status:'accepted' as const,revisionAtDecision:revision,
      result:{type:'forkAssistant' as const,sessionId:'sess_'+child}};
  }
  const boundSessionRowSchema=z.object({id:z.string(),title:z.string(),createdAt:z.number().int().nonnegative(),
    updatedAt:z.number().int().nonnegative().optional(),sourceSessionId:z.string().nullable().optional(),
    activeTurnId:z.string().nullable().optional()});
  async function boundSessionRow() {
    if (process.env.SONETTO_INSTALLED_BINDING_SHA256) {
      for await (const page of installedDirectory(origin.origin,process.env.SONETTO_WORKBENCH_PAIRING_TOKEN)) {
        const row=page.find((candidate:{id?:string})=>candidate?.id===id);
        if (row) return boundSessionRowSchema.parse(row);
      }
      throw Error('bound_session_not_found');
    }
    const list=await request('/v1/sessions') as {sessions?:unknown};
    const rows=Array.isArray(list?.sessions)?list.sessions:[];
    const found=rows.map((candidate)=>boundSessionRowSchema.safeParse(candidate))
      .find((result)=>result.success && result.data.id===id); // match on the raw H UUID
    if(!found?.success) throw Error('bound_session_not_found');
    return found.data;
  }
  const archiveFlights=new Map<string,{version:string;archived:boolean;result:Promise<ManagedArchiveRow>}>();
  function renameAck(receipt:RenameReceipt) {
    return {commandId:receipt.commandId,status:receipt.disposition==='renamed'?'accepted' as const:'noop' as const,
      revisionAtDecision:lastRevision,
      ...(receipt.disposition==='unchanged'?{reasonCode:'project_session_title_unchanged'}:{}),
      result:{type:'managedSessionRename' as const,sessionId:'sess_'+receipt.sessionId,
        expectedTitleVersion:receipt.expectedTitleVersion,titleVersion:receipt.titleVersion,
        titleDigest:receipt.titleDigest,disposition:receipt.disposition}};
  }
  function renameFailure(commandId:string,reasonCode:string,status:'rejected'|'stale'|'failed'='rejected') {
    return {commandId,status,reasonCode,revisionAtDecision:lastRevision};
  }
  async function readRenameReceipt(target:string,commandId:string,intent?:RenameIntent) {
    const {receipt}=z.object({receipt:renameReceiptSchema.nullable()}).parse(
      await projectTaskRequest('/rename/'+target+'/'+commandId,intent ? {version:1,...intent}:undefined));
    if(!receipt) return null;
    if(receipt.rootSessionId!==config.session || receipt.sessionId!==target || receipt.commandId!==commandId ||
       (receipt.disposition==='unchanged')!==(receipt.expectedTitleVersion===receipt.titleVersion))
      throw Error('invalid rename receipt');
    return receipt;
  }
  const renameFlights=new Map<string,{fingerprint:string;result:Promise<ReturnType<typeof renameAck>|ReturnType<typeof renameFailure>>}>();
  const uncertainRenames=new Set<string>();
  return {workspacePath,sessionId,nonce,modelChoices,loadBranches,project:config.project,id,snapshot,projectArtifactTarget,
    get capabilities() { return lastCapabilities; },
    ownsSession(target:string) { return branches.has(target); },
    // Native cold-open session/list: H rows stay keyed by the raw H UUID; the ZCode-facing id is
    // the deterministic one-to-one host sessionId. The upstream list is full, so only the bound
    // row is projected.
    async sidebarDirectory() {
      const row=z.object({id:z.uuid(),title:z.string(),createdAt:z.number().int().nonnegative(),
        updatedAt:z.number().int().nonnegative(),version:z.string(),visibility:z.enum(['active','archived','deleted']),
        parentSessionId:z.uuid().nullish(),titleVersion:titleVersionSchema.optional(),titleSource:titleSourceSchema.optional(),
        worktreePlacement:worktreePlacement.optional(),
        status:z.enum(['running','queued','completed','interrupted','cancelled','failed']).nullable()});
      try {
        const response=await request('workbench/tasks?project='+encodeURIComponent(config.project)+'&view=index',undefined,config.session);
        // Older project-task servers ignore the view parameter and return their normal directory.
        if(response && !('index' in response) && Array.isArray(response.tasks)) return null;
        const {index,capabilities}=z.object({index:z.array(row),capabilities:z.object({managedSessionRenameVersion:z.literal(1).optional()}).optional()}).parse(response);
        if(index[0]?.id!==config.session || new Set(index.map(item=>item.id)).size!==index.length)
          throw Error('invalid bound project index');
        const renameCapable=managed && Boolean(config.pairingToken??process.env.SONETTO_WORKBENCH_PAIRING_TOKEN) &&
          capabilities?.managedSessionRenameVersion===1;
        return index.map(item=>({...item,managedTitleVersion:renameCapable && item.visibility==='active' && item.titleSource
          ? item.titleVersion??null : null}));
      } catch(error) {
        if((error as {status?:number;code?:string}).status===404 && (error as {code?:string}).code==='not_found') return null;
        throw error;
      }
    },
    async renameReceipt(target:string,commandId:string) {
      if(!managed || !z.uuid().safeParse(target).success || !z.uuid().safeParse(commandId).success) return null;
      const row=(await this.sidebarDirectory())?.find(item=>item.id===target && item.visibility==='active');
      if(!row?.managedTitleVersion) return null;
      const receipt=await readRenameReceipt(target,commandId);
      return receipt ? renameAck(receipt):null;
    },
    async renameSession(target:string,commandId:string,intent:RenameIntent) {
      if(!managed || !z.uuid().safeParse(target).success || !z.uuid().safeParse(commandId).success)
        return renameFailure(commandId,'project_session_rename_not_found');
      const titleDigest=createHash('sha256').update(JSON.stringify(intent.title)).digest('hex');
      const fingerprint=JSON.stringify([target,intent.expectedTitleVersion,titleDigest]);
      const conflict=()=>renameFailure(commandId,'project_session_rename_request_conflict');
      const decide=(receipt:RenameReceipt)=>receipt.expectedTitleVersion===intent.expectedTitleVersion && receipt.titleDigest===titleDigest
        ? renameAck(receipt) : conflict();
      const prior=renameFlights.get(commandId);
      if(prior) return prior.fingerprint===fingerprint ? prior.result : conflict();
      const result=(async()=>{
        const row=(await this.sidebarDirectory())?.find(item=>item.id===target && item.visibility==='active');
        if(!row?.managedTitleVersion) return renameFailure(commandId,'project_session_rename_unavailable');
        const receipt=await readRenameReceipt(target,commandId);
        if(receipt) {
          uncertainRenames.delete(commandId);
          return decide(receipt);
        }
        if(uncertainRenames.has(commandId)) return renameFailure(commandId,'project_session_rename_unconfirmed','failed');
        if(row.managedTitleVersion!==intent.expectedTitleVersion)
          return renameFailure(commandId,'project_session_title_stale','stale');
        try {
          const confirmed=await readRenameReceipt(target,commandId,intent);
          if(confirmed) return decide(confirmed);
        } catch(error) {
          const {status,code}=error as {status?:number;code?:string};
          if(status && status<500) {
            if(code==='project_session_title_stale') return renameFailure(commandId,code,'stale');
            return renameFailure(commandId,[
              'project_session_rename_request_conflict','project_session_rename_not_found','invalid_project_session_title',
            ].includes(code??'') ? code! : 'project_session_rename_unavailable');
          }
        }
        uncertainRenames.add(commandId);
        const recovered=await readRenameReceipt(target,commandId).catch(()=>null);
        if(!recovered) return renameFailure(commandId,'project_session_rename_unconfirmed','failed');
        uncertainRenames.delete(commandId);
        return decide(recovered);
      })();
      renameFlights.set(commandId,{fingerprint,result});
      try { return await result; } finally { renameFlights.delete(commandId); }
    },
    async archiveDirectory():Promise<ManagedArchiveRow[]> {
      if (!managed || id !== config.session || !(config.pairingToken ?? process.env.SONETTO_WORKBENCH_PAIRING_TOKEN))
        throw Error('archive requires the paired project root');
      const directory = await this.sidebarDirectory();
      if (!directory) return [];
      return directory.filter(row => row.id !== config.session && !row.parentSessionId && row.visibility !== 'deleted')
        .map(row => ({taskId:'sess_'+row.id,title:row.title,createdAt:row.createdAt,updatedAt:row.updatedAt,
          version:row.version,archived:row.visibility === 'archived',status:row.status===null?null:
            row.status==='queued' || row.status==='running'?'running':row.status==='failed'?'error':'completed'}));
    },
    async setTaskArchive(taskId:string, version:string, archived:boolean) {
      const prior=archiveFlights.get(taskId);
      if(prior) {
        if(prior.version!==version || prior.archived!==archived) throw Error('archive target changed; refresh the project');
        return prior.result;
      }
      const result=(async()=>{
        const before=(await this.archiveDirectory()).find(row=>row.taskId===taskId);
        if (!before || before.version!==version || before.archived===archived) throw Error('archive target changed; refresh the project');
        try {
          await request('archive',{archived,version},taskId.slice(5));
        } catch (error) {
          const status=(error as {status?:number}).status;
          if (status && status<500) throw error;
          // H may already have committed; only read the original owned task from here.
        }
        const current=(await this.archiveDirectory()).find(row=>row.taskId===taskId);
        if (!current || current.archived!==archived || current.version===version)
          throw Error('archive state unconfirmed; refresh the project');
        return current;
      })();
      archiveFlights.set(taskId,{version,archived,result});
      try { return await result; } finally { archiveFlights.delete(taskId); }
    },
    async projectTasks() {
      try {
        const directory=z.object({tasks:z.array(z.object({id:z.uuid(),state:z.enum(['draft','active']),title:z.string(),createdAt:z.number(),updatedAt:z.number(),status:z.string().nullable()}))});
        return directory.parse(await projectTaskRequest('')).tasks;
      } catch(error) {
        if ((error as {status?:number}).status===404) return [];
        throw error;
      }
    },
    async taskChildParent(child:string) {
      try {
        return z.object({session:z.uuid().nullable()}).parse(await projectTaskRequest('/child-parent/'+child.slice(5))).session;
      } catch(error) {
        if((error as {status?:number}).status===404) return null;
        throw error;
      }
    },
    admissionCapabilities,
    worktreeForkCapabilities,
    readWorktreeFork,
    async worktreeForkQuery(source:string,key:string) {
      const receipt=await readWorktreeFork(source,key);
      if (!receipt) return 'unknown' as const;
      return receipt.status==='committed' ? forkAck(key,receipt.childSessionId,lastRevision) : {
        commandId:key,status:'failed' as const,reasonCode:'fault.command.queryUnavailable',revisionAtDecision:lastRevision,
      };
    },
    async prepareWorktreeFork(envelope:{sessionId:string;commandId:string;baseLogEpoch?:string;baseRevision?:number;payload:unknown}) {
      const {target}=z.strictObject({target:z.strictObject({rowId:z.number().int(),entityId:z.uuid()})}).parse(envelope.payload);
      const prior=await readWorktreeFork(id,envelope.commandId);
      if (prior) {
        if (prior.turnId!==target.entityId) throw Error('message_request_conflict');
        return prior;
      }
      const current=await snapshot();
      const row=current.turnActions.get(target.entityId);
      if (envelope.sessionId!==sessionId || current.snapshot.logEpoch!==envelope.baseLogEpoch ||
        current.snapshot.revision!==envelope.baseRevision || !row?.canFork || row.rowId!==target.rowId)
        throw Error('worktree_fork_source_changed');
      return readWorktreeFork(id,envelope.commandId,target.entityId);
    },
    teamWorkCapabilities,
    async teamWorkState() {
      if (!ordinaryTask || !await teamWorkCapabilities()) throw Error('team_work_unsupported');
      return teamWorkView.parse(await request(teamWorkPath));
    },
    async teamWorkReceipt(commandId:string) {
      if (!ordinaryTask || !await teamWorkCapabilities()) return null;
      const output=z.strictObject({receipt:teamWorkReceipt.nullable(),sessionConfiguration:frozenSessionConfiguration.optional()})
        .parse(await request(teamWorkPath+'&requestId='+encodeURIComponent(commandId)));
      return output.receipt ? teamWorkAck(commandId,output.receipt,output.sessionConfiguration) : null;
    },
    marketCapabilities,
    async marketRequest(operation:keyof typeof managedPluginMarketSchemas,input:{profileId?:string;operationId?:string}) {
      if (!managed || assistantScope || !config.project.startsWith('windows-')) throw Error('market_unavailable');
      if (operation==='change') {
        const capability=await marketCapabilities();
        if (!capability || capability.profileId!==input.profileId)
          throw Object.assign(Error('market_authority_changed'),{status:409,code:'market_authority_changed'});
      }
      const result=await request(marketPath+operation,input,config.session,undefined,operation==='change'?60000:15000);
      const checked=marketCapability.parse(result);
      if (input.profileId!==undefined && checked.profileId!==input.profileId ||
          input.operationId!==undefined && (result.operationId!==input.operationId || !['applied','rejected','running','unknown'].includes(result.status)))
        throw Error('market_answer_identity_changed');
      return result;
    },
    async assistantDirectory() {
      if(!managed || assistantScope || !(config.pairingToken??process.env.SONETTO_WORKBENCH_PAIRING_TOKEN)) return null;
      let directory;
      try {
        directory=assistantDirectory.parse(await request(assistantApi));
        // The same carrier must still be bound to an actual project on this paired H.
        await projectTaskRequest('');
      } catch { return null; }
      const sessions=new Set<string>();
      const groups=directory.groups.map(group=>{
        const main=assistantRowView(group.main,group.role,'main',group.main.sessionId);
        const sides=group.sides.map(row=>assistantRowView(row,group.role,'side',group.main.sessionId));
        for(const row of [main,...sides]){
          if(sessions.has(row.target.sessionId)) throw Error('assistant_session_scope_mismatch');
          sessions.add(row.target.sessionId);
        }
        return {role:group.role,main,sides};
      });
      if(groups[0]?.role===groups[1]?.role) throw Error('assistant_session_scope_mismatch');
      return {...directory,groups};
    },
    async assistantCreation(input:z.infer<typeof managedAssistantSchemas.create>,submit:boolean) {
      const {authorityId,role,mainSessionId,requestId,title}=input;
      const main=mainSessionId.slice(5);
      const path=submit?assistantApi:assistantApi+'/receipts/'+[role,main,requestId].join('/');
      const raw=await request(path,submit?{role,mainSessionId:main,requestId,...(title!==undefined?{title}:{})}:undefined,
        config.session,{'x-sonetto-assistant-authority':authorityId});
      const receipt=assistantCreation.parse(raw);
      if(receipt.authorityId!==authorityId || receipt.requestId!==requestId || (submit && !receipt.session))
        throw Error('assistant_creation_unconfirmed');
      const session=receipt.session && assistantRowView(receipt.session,role,'side',main);
      return {requestId,state:session?'recorded' as const:'unknown' as const,...(session?{session}:{})};
    },
    async assistantMessage(input:z.infer<typeof managedAssistantSchemas.messageReceipt>,message?:string) {
      const {requestId,authorityId,target}=input;
      const path=assistantScopePath(input)+'messages';
      const publicTurn=sentTurnSchema.extend({status:z.string().min(1)});
      const headers={'x-sonetto-assistant-authority':authorityId};
      let turn;
      if(message!==undefined) turn=publicTurn.parse(await request(path,{requestId,message},config.session,headers));
      else {
        const receipt=z.object({requestId:z.uuid(),turn:publicTurn.nullable()})
          .parse(await request(path+'/'+requestId,undefined,config.session,headers));
        if(receipt.requestId!==requestId) throw Error('engine_input_unconfirmed');
        turn=receipt.turn;
      }
      if(!turn) return {requestId,state:'unknown' as const};
      assertTurnIdentity(turn,target.sessionId.slice(5),requestId);
      return {requestId,state:'recorded' as const,turnId:turn.id,turnStatus:turn.status};
    },
    async admissionOptions() {
      const capabilities=await admissionCapabilities();
      if(!capabilities) return null;
      const templates=capabilities.templatesAvailable ?
        admissionTemplateList.parse(await request('workbench/team/templates',undefined,config.session)).templates : [];
      const {receiptVersion:_receiptVersion,...options}=capabilities;
      return {...options,templates};
    },
    async createTask(commandId:string,payload:{workspaceId:string;sessionId?:string;config?:Record<string,unknown>;
      managedSessionAdmissionVersion?:1}) {
      const configRequest=payload.config??{};
      const fingerprint=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const version=payload.managedSessionAdmissionVersion;
      if(version && !await admissionCapabilities())
        return {commandId,status:'rejected',reasonCode:'session_admission_unsupported',revisionAtDecision:0};
      const reservedId=payload.sessionId?.slice(5);
      const prior=taskCreationRead.parse(await projectTaskRequest('/receipts/'+encodeURIComponent(commandId))).receipt;
      const accepted=(receipt:z.infer<typeof taskCreationReceipt>)=>{
        if(receipt.admissionVersion!==version || (reservedId && receipt.session!==reservedId) || receipt.state==='discarded')
          throw Error('project task receipt mismatch');
        return {commandId,status:'accepted',revisionAtDecision:0,
          result:{type:'createSession',sessionId:'sess_'+receipt.session,
            ...(version ? {managedSessionAdmissionVersion:version} : {})}};
      };
      if(prior) {
        if(prior.fingerprint!==fingerprint) {
          if(!version) throw Error('project task request conflict');
          return {commandId,status:'stale',reasonCode:'message_request_conflict',revisionAtDecision:0};
        }
        return accepted(prior);
      }
      const loaded=await snapshot();
      const parent=loaded.snapshot.config;
      for(const [key,value] of Object.entries(configRequest)) {
        if(key==='planEnabled' && typeof value==='boolean') continue;
        if(key==='mode' && (value==='build' || (value==='plan' && configRequest.planEnabled!==false))) continue;
        if(key==='modelSelection') {
          const selected=z.object({providerId:z.string(),modelId:z.string(),options:z.object({reasoningLevel:z.string().optional()}).strict().optional()}).strict().parse(value);
          if(selected.providerId!==parent.provider || selected.modelId!==parent.model ||
             (selected.options?.reasoningLevel && selected.options.reasoningLevel!==parent.thought)) throw Error('unsupported draft model');
        } else if(value!=='' && value!==(parent as Record<string,unknown>)[key] && !(key==='planEnabled' && value===false))
          throw Error('unsupported draft configuration');
      }
      const result=taskCreationReceipt.parse(await projectTaskRequest('',{requestId:commandId,fingerprint,
        modelVersion:loaded.modelVersion??'1',...(configRequest.planEnabled===true || configRequest.mode==='plan'?{planEnabled:true}:{}),
        reservedId,...(version ? {admissionVersion:version} : {})}));
      return accepted(result);
    },
    async taskReceipt(commandId:string,version?:1) {
      const {receipt}=taskCreationRead.parse(await projectTaskRequest('/receipts/'+encodeURIComponent(commandId)));
      if(!receipt || receipt.admissionVersion!==version) return null;
      if(receipt.state==='discarded') return {commandId,status:'rejected',reasonCode:'project_task_discarded',revisionAtDecision:0};
      return {commandId,status:'accepted',revisionAtDecision:0,result:{type:'createSession',sessionId:'sess_'+receipt.session,
        ...(version ? {managedSessionAdmissionVersion:version} : {})}};
    },
    async admissionReceipt(commandId:string) {
      if(!managed || !ordinaryTask || !z.uuid().safeParse(commandId).success) return null;
      const receipt=await readMessageReceipt(id,commandId);
      if(receipt?.admissionVersion!==1) return null;
      if(receipt.requestId!==commandId) throw Error('session_admission_unconfirmed');
      return admissionAck(commandId,receipt.id,frozenSessionConfiguration.parse(receipt.sessionConfiguration));
    },
    async discardTask(target:string,commandId:string) {
      await projectTaskRequest('/discard/'+target.slice(5),{});
      return {commandId,status:'accepted',revisionAtDecision:0};
    },
    async sessionMeta() {
      const row=await boundSessionRow();
      // H 把独立项目聊天也存为 kind:side；只有 sourceSessionId 表示实际父链。
      // 本通道只服务绑定根会话，不把真正的子会话谎报成原生根会话。
      if(row.sourceSessionId) throw Error('bound_session_not_root');
      const {snapshot:view}=await snapshot();
      const phase=view.control.phase;
      const status=phase==='running'?'running':phase==='error'?'error':phase==='draft'?'idle':'completed';
      return {sessionId,sessionKind:'interactive' as const,title:row.title,
        mode:view.config.mode??'build',model:view.config.modelSelection,status,
        createdAt:row.createdAt,updatedAt:row.updatedAt??row.createdAt};
    },
    async action(envelope: {type:string;sessionId:string;commandId:string;clientId?:string;baseLogEpoch?:string;baseRevision?:number;payload:unknown;worktreeScope?:string}) {
      const load=snapshots.get(envelope.sessionId);
      if(!load) throw Error('Unknown project session.');
      if (envelope.type==='stopSubagent') {
        const {commandId,payload}=envelope;
        const stale={commandId,revisionAtDecision:lastRevision,status:'stale' as const};
        const target=subagentStopTarget.safeParse(payload);
        if (!managed || assistantScope || envelope.sessionId!==sessionId || !z.uuid().safeParse(commandId).success || !target.success) return stale;
        return await readSubagentStop(commandId,lastRevision,target.data,true) ?? stale;
      }
      if((envelope.type==='compact' || envelope.type==='sendQueuedNow') &&
        (envelope.payload as {managedQueueCompactionVersion?:unknown})?.managedQueueCompactionVersion!==undefined) {
        const {commandId,baseLogEpoch,baseRevision}=envelope;
        const refused:QueueResumeFailure={commandId,status:'rejected',revisionAtDecision:lastRevision,
          reasonCode:'sonetto.queue.compaction.notSubmitted'};
        const parsed=queueCompactIntent.safeParse(envelope.payload);
        if(!managed || !ordinaryTask || envelope.sessionId!==sessionId || !z.uuid().safeParse(commandId).success ||
          !baseLogEpoch || baseRevision===undefined || !Number.isSafeInteger(baseRevision) || baseRevision<0 ||
          !parsed.success || commandId===parsed.data.admissionTargetId ||
          (parsed.data.operation==='enqueue' ? envelope.type!=='compact' :
            envelope.type!=='sendQueuedNow' || commandId===parsed.data.queueItemId)) return refused;
        const {managedQueueCompactionVersion,...key}=parsed.data;
        const intent=JSON.stringify(key);
        const flight=queueCompactFlights.get(commandId);
        if(flight) return flight.intent===intent?flight.result:refused;
        const result=(async()=>{
          const {snapshot}=await load();
          const failure={...refused,revisionAtDecision:snapshot.revision};
          const stale={...failure,status:'stale' as const,reasonCode:'sonetto.queue.compaction.stale'};
          if(snapshot.logEpoch!==baseLogEpoch || baseRevision>snapshot.revision) return stale;
          if(snapshot.control.managedQueueCompactionVersion!==1) return failure;
          const prior=await readQueueCompact(commandId,key,snapshot.revision);
          if(prior) {uncertainQueueCompacts.delete(commandId);return prior;}
          if(uncertainQueueCompacts.has(commandId)) throw Error('queue_compaction_submission_unconfirmed');
          const projection=snapshot.control.queueCompaction;
          const offered=key.operation==='enqueue'?projection?.enqueue:
            projection?.items.find(row=>row.queueItemId===key.queueItemId)?.promote;
          if(!offered || offered.admissionTargetId!==key.admissionTargetId) return stale;
          uncertainQueueCompacts.add(commandId);
          let ack;
          try {ack=await readQueueCompact(commandId,key,snapshot.revision,true);}
          catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if((status===409 && ['project_queue_compact_stale','project_queue_compact_conflict','project_queue_full'].includes(code??'')) ||
              (status===401 && code==='pairing_required') || (status===404 && code==='project_queue_compact_not_found') ||
              (status===400 && code==='invalid_project_queue_compact')) {
              uncertainQueueCompacts.delete(commandId);
              return code==='project_queue_compact_stale'?stale:failure;
            }
            ack=await readQueueCompact(commandId,key,snapshot.revision);
          }
          if(!ack) throw Error('queue_compaction_submission_unconfirmed');
          uncertainQueueCompacts.delete(commandId);
          return ack;
        })().finally(()=>queueCompactFlights.delete(commandId));
        queueCompactFlights.set(commandId,{intent,result});
        return result;
      }
      if(envelope.type==='sendQueuedNow' && (managed ||
        (envelope.payload as {managedQueueSendNowVersion?:unknown})?.managedQueueSendNowVersion!==undefined)) {
        const {commandId,baseLogEpoch,baseRevision}=envelope;
        const denied:QueueResumeFailure={commandId,status:'rejected',revisionAtDecision:lastRevision,
          reasonCode:'sonetto.queue.sendNow.notSubmitted'};
        const parsed=queueSendNowIntentSchema.safeParse(envelope.payload);
        if(!managed || !ordinaryTask || envelope.sessionId!==sessionId || !z.uuid().safeParse(commandId).success || !baseLogEpoch ||
          baseRevision===undefined || !Number.isSafeInteger(baseRevision) || baseRevision<0 ||
          !parsed.success || commandId===parsed.data.queueItemId) return denied;
        const {managedQueueSendNowVersion,...key}=parsed.data;
        const intent=JSON.stringify(key);
        const previous=sendNowFlights.get(commandId);
        if(previous) return previous.intent===intent?previous.result:denied;
        const result=(async()=>{
          const {snapshot}=await load();
          const failure={...denied,revisionAtDecision:snapshot.revision};
          const stale={...failure,status:'stale' as const,reasonCode:'sonetto.queue.sendNow.stale'};
          if(snapshot.logEpoch!==baseLogEpoch || baseRevision>snapshot.revision) return stale;
          if(snapshot.control.managedQueueSendNowVersion!==1) return failure;
          const prior=await readQueueSendNow(commandId,key,snapshot.revision);
          if(prior) {uncertainSendNow.delete(commandId);return prior;}
          if(uncertainSendNow.has(commandId)) throw Error('queue_send_now_unconfirmed');
          const offered=snapshot.control.queueSendNow;
          const item=offered?.items.find(row=>row.queueItemId===key.queueItemId);
          // A newer poll may refresh the observation without changing the authorized target.
          // Only H verifies the original signed observation and decides the write.
          if(!item || offered?.queueVersion!==key.expectedQueueVersion || item.itemVersion!==key.expectedItemVersion ||
            item.pausedBatchVersion!==key.expectedPausedBatchVersion ||
            item.foregroundExecutionId!==key.expectedForegroundExecutionId) return stale;
          uncertainSendNow.add(commandId);
          let ack;
          try {ack=await readQueueSendNow(commandId,key,snapshot.revision,true);}
          catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if((status===409 && ['project_queue_send_now_stale','project_queue_send_now_expired',
              'project_queue_send_now_conflict'].includes(code??'')) ||
              (status===401 && code==='pairing_required') ||
              (status===404 && code==='project_queue_send_now_not_found') ||
              (status===400 && code==='invalid_project_queue_send_now')) {
              uncertainSendNow.delete(commandId);
              return code==='project_queue_send_now_stale'||code==='project_queue_send_now_expired'?stale:failure;
            }
            ack=await readQueueSendNow(commandId,key,snapshot.revision);
          }
          if(!ack) throw Error('queue_send_now_unconfirmed');
          uncertainSendNow.delete(commandId);
          return ack;
        })().finally(()=>sendNowFlights.delete(commandId));
        sendNowFlights.set(commandId,{intent,result});
        return result;
      }
      if(managed && envelope.type==='sendText' &&
        /^\s*\/(?:compact|compress)(?=\s|$)/i.test((envelope.payload as {text:string}).text)) {
        return {commandId:envelope.commandId,status:'rejected' as const,reasonCode:'compactUnsupported',revisionAtDecision:lastRevision};
      }
      if (managed && envelope.type==='sendText' && Object.hasOwn(envelope.payload,'managedTeamWorkStartVersion')) {
        const payload=envelope.payload as {managedTeamWorkStartVersion?:unknown;configuration?:unknown;text?:string;requestedDelivery?:string};
        if (payload.managedTeamWorkStartVersion!==1 || payload.text?.trim()!=='/astra' || payload.requestedDelivery!=='queue' ||
            envelope.sessionId!==sessionId || !z.uuid().safeParse(envelope.commandId).success) throw Error('invalid_team_work');
        return userTeamWork(envelope.commandId,payload.configuration===undefined ? undefined : sessionAdmissionChoiceSchema.parse(payload.configuration));
      }
      if(managed && envelope.type==='compact') {
        const {commandId,baseLogEpoch,baseRevision}=envelope;
        const denied={commandId,status:'rejected' as const,reasonCode:'compactUnsupported',revisionAtDecision:lastRevision};
        const parsed=compactIntentSchema.safeParse(envelope.payload);
        if(!ordinaryTask || envelope.sessionId!==sessionId || !parsed.success || !z.uuid().safeParse(commandId).success ||
          !baseLogEpoch || baseRevision===undefined || commandId===parsed.data.sourceTurnId) return denied;
        const {sourceTurnId,observation,modelSelection}=parsed.data;
        const stale={...denied,status:'stale' as const,reasonCode:'sonetto.compact.stale'};
        const intent=JSON.stringify(parsed.data);
        const previous=compactFlights.get(commandId);
        if(previous) return previous.intent===intent ? (await previous.result)??stale : stale;
        const result=(async()=>{
          const {snapshot}=await load();
          if(snapshot.control.managedCompactionVersion!==1) return null;
          const prior=await readCompaction(commandId,sourceTurnId);
          if(prior) {uncertainCompactions.delete(commandId);return compactAck(prior,snapshot.revision);}
          if(uncertainCompactions.has(commandId)) throw Error('compaction_submission_unconfirmed');
          const offered=snapshot.control.managedCompaction;
          if(baseLogEpoch!==snapshot.logEpoch || baseRevision>snapshot.revision || !offered ||
            offered.sourceTurnId!==sourceTurnId || offered.observation!==observation ||
            offered.modelSelection.modelId!==modelSelection.modelId ||
            offered.modelSelection.options?.reasoningLevel!==modelSelection.options.reasoningLevel) return null;
          uncertainCompactions.add(commandId);
          let receipt:CompactReceipt|null;
          try { receipt=await readCompaction(commandId,sourceTurnId,observation); }
          catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if((status===409 && ['project_compaction_stale','project_compaction_busy','project_compaction_conflict'].includes(code??'')) ||
               (status===404 && code==='project_compaction_not_found') || (status===401 && code==='pairing_required')) {
              uncertainCompactions.delete(commandId);
              return null;
            }
            receipt=await readCompaction(commandId,sourceTurnId);
          }
          if(!receipt) throw Error('compaction_submission_unconfirmed');
          uncertainCompactions.delete(commandId);
          return compactAck(receipt,snapshot.revision);
        })().finally(()=>compactFlights.delete(commandId));
        compactFlights.set(commandId,{intent,result});
        return (await result)??stale;
      }
      const queueEditOp=queueEditOperations.get(envelope.type as 'lockQueueItemEdit'|'editQueueItem'|'releaseQueueItemEdit');
      if(managed && queueEditOp){
        const {commandId,baseLogEpoch,baseRevision,clientId}=envelope;
        const denied:QueueResumeFailure={commandId,status:'rejected',revisionAtDecision:lastRevision,reasonCode:'sonetto.queue.edit.notSubmitted'};
        const {managedQueueEditVersion,...raw}=(envelope.payload??{}) as Record<string,unknown>;
        const parsed=managedQueueEditKeySchema.safeParse({...raw,op:queueEditOp,clientId});
        if(!ordinaryTask || envelope.sessionId!==sessionId || !z.uuid().safeParse(commandId).success || !baseLogEpoch ||
          baseRevision===undefined || managedQueueEditVersion!==1 || !parsed.success || commandId===parsed.data.queueItemId)
          return denied;
        const key=parsed.data,intent=managedQueueEditIntent(key);
        const previous=editFlights.get(commandId);
        if(previous) return previous.intent===intent?previous.result:denied;
        if(uncertainEdits.has(commandId)) throw Error('queue_edit_unconfirmed');
        const result=(async()=>{
          const {snapshot}=await load();
          const failure={...denied,revisionAtDecision:snapshot.revision};
          const stale={...failure,status:'stale' as const,reasonCode:'sonetto.queue.edit.stale'};
          if(snapshot.logEpoch!==baseLogEpoch || baseRevision>snapshot.revision) return stale;
          if(snapshot.control.managedQueueEditVersion!==1) return failure;
          const prior=await readQueueEdit(commandId,key,snapshot.revision);
          if(prior) return prior;
          const row=snapshot.control.queueEdit?.items.find(item=>item.queueItemId===key.queueItemId);
          if(!row || row.itemVersion!==key.itemVersion ||
            (key.op==='lock'
              ? Boolean(row.lock) || !row.observation
              : row.lock?.lockId!==key.lockId ||
                ((key.op==='release' && key.observation) ? !row.observation :
                  row.lock.editorId!==key.editorId || row.lock.clientId!==key.clientId))) return stale;
          uncertainEdits.add(commandId);
          let ack;
          try {ack=await readQueueEdit(commandId,key,snapshot.revision,true);}
          catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if(status===409 && ['project_queue_edit_stale','project_queue_edit_expired','project_queue_edit_lock_lost',
              'project_queue_item_edit_locked','project_queue_edit_conflict'].includes(code??'')) {
              uncertainEdits.delete(commandId);return code==='project_queue_item_edit_locked'?{
                ...failure,reasonCode:'guard.queueItemEditLocked'}:stale;
            }
            if((status===401 && code==='pairing_required') || (status===404 && code==='project_queue_edit_not_found') ||
              (status===400 && code==='invalid_project_queue_edit')) {
              uncertainEdits.delete(commandId);return failure;
            }
            ack=await readQueueEdit(commandId,key,snapshot.revision);
          }
          if(!ack) throw Error('queue_edit_unconfirmed');
          uncertainEdits.delete(commandId);
          return ack;
        })().finally(()=>editFlights.delete(commandId));
        editFlights.set(commandId,{intent,result});
        return result;
      }
      if(managed && envelope.type==='reorderQueueItem'){
        const {commandId,baseLogEpoch,baseRevision}=envelope;
        const denied:QueueResumeFailure={commandId,status:'rejected',revisionAtDecision:lastRevision,reasonCode:'sonetto.queue.reorder.notSubmitted'};
        const parsed=queueReorderIntent.safeParse(envelope.payload);
        if(!ordinaryTask || envelope.sessionId!==sessionId || !z.uuid().safeParse(commandId).success || !baseLogEpoch ||
          baseRevision===undefined || !parsed.success || commandId===parsed.data.queueItemId || commandId===parsed.data.beforeQueueItemId ||
          parsed.data.queueItemId===parsed.data.beforeQueueItemId) return denied;
        const {managedQueueReorderVersion,...key}=parsed.data;
        const intent=JSON.stringify(key);
        const previous=reorderFlights.get(commandId);
        if(previous) return previous.intent===intent?previous.result:denied;
        if(uncertainReorders.has(commandId)) throw Error('queue_reorder_unconfirmed');
        const result=(async()=>{
          const {snapshot}=await load();
          const failure={...denied,revisionAtDecision:snapshot.revision};
          const stale={...failure,status:'stale' as const,reasonCode:'sonetto.queue.reorder.stale'};
          if(snapshot.logEpoch!==baseLogEpoch || baseRevision>snapshot.revision) return stale;
          if(snapshot.control.managedQueueReorderVersion!==1) return failure;
          const prior=await readQueueReorder(commandId,key,snapshot.revision);
          if(prior) return prior;
          if(!findManagedQueueReorderSegment(snapshot.control.queueReorder,key)) return stale;
          uncertainReorders.add(commandId);
          let ack;
          try {ack=await readQueueReorder(commandId,key,snapshot.revision,true);}
          catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if(status===409 && ['project_queue_reorder_stale','project_queue_reorder_blocked','project_queue_reorder_expired',
              'project_queue_reorder_conflict'].includes(code??'')) {
              uncertainReorders.delete(commandId);
              return code==='project_queue_reorder_stale'||code==='project_queue_reorder_expired'?stale:failure;
            }
            if((status===401 && code==='pairing_required') || (status===404 && code==='project_queue_reorder_not_found') ||
              (status===400 && code==='invalid_project_queue_reorder')) {
              uncertainReorders.delete(commandId);return failure;
            }
            ack=await readQueueReorder(commandId,key,snapshot.revision);
          }
          if(!ack) throw Error('queue_reorder_unconfirmed');
          uncertainReorders.delete(commandId);
          return ack;
        })().finally(()=>reorderFlights.delete(commandId));
        reorderFlights.set(commandId,{intent,result});
        return result;
      }
      if(managed && envelope.type==='deleteQueueItem'){
        const {commandId,baseLogEpoch,baseRevision}=envelope;
        const denied:QueueResumeFailure={commandId,status:'rejected',revisionAtDecision:lastRevision,reasonCode:'sonetto.queue.delete.notSubmitted'};
        const parsed=queueDeleteIntent.safeParse(envelope.payload);
        if(!ordinaryTask || envelope.sessionId!==sessionId || !z.uuid().safeParse(commandId).success ||
          !baseLogEpoch || baseRevision===undefined || !parsed.success || commandId===parsed.data.queueItemId) return denied;
        const {managedQueueDeleteVersion,...key}=parsed.data;
        const intent=JSON.stringify(key);
        const previous=deleteFlights.get(commandId);
        if(previous) return previous.intent===intent?previous.result:denied;
        if(uncertainDeletes.has(commandId)) throw Error('queue_delete_unconfirmed');
        const result=(async()=>{
          const {snapshot}=await load();
          const failure={...denied,revisionAtDecision:snapshot.revision};
          const stale={...failure,status:'stale' as const,reasonCode:'sonetto.queue.delete.stale'};
          if(snapshot.logEpoch!==baseLogEpoch || baseRevision>snapshot.revision) return stale;
          if(snapshot.control.managedQueueDeleteVersion!==1) return failure;
          const prior=await readQueueDelete(commandId,key,snapshot.revision);
          if(prior) return prior;
          const policy=snapshot.control.queueDelete;
          const row=policy?.items.find(item=>item.queueItemId===key.queueItemId);
          if(!policy || !row || policy.queueVersion!==key.expectedQueueVersion || row.itemVersion!==key.expectedItemVersion ||
            row.pausedBatchVersion!==key.expectedPausedBatchVersion) return stale;
          const visible=snapshot.queue.items.filter(item=>item.queueItemId===key.queueItemId);
          if(visible.length!==1 || visible[0].sourceCommandId!==key.queueItemId || !visible[0].managedQueueState ||
            visible[0].editLock || visible[0].dispatch.state!=='queued') return failure;
          uncertainDeletes.add(commandId);
          let ack;
          try {ack=await readQueueDelete(commandId,key,snapshot.revision,true);}
          catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if(status===409 && ['project_queue_delete_stale','project_queue_delete_blocked','project_queue_delete_expired',
              'project_queue_delete_conflict'].includes(code??'')) {
              uncertainDeletes.delete(commandId);
              return code==='project_queue_delete_stale'||code==='project_queue_delete_expired'?stale:failure;
            }
            if((status===401 && code==='pairing_required') || (status===404 && code==='project_queue_delete_not_found')){
              uncertainDeletes.delete(commandId);return failure;
            }
            ack=await readQueueDelete(commandId,key,snapshot.revision);
          }
          if(!ack) throw Error('queue_delete_unconfirmed');
          uncertainDeletes.delete(commandId);
          return ack;
        })().finally(()=>deleteFlights.delete(commandId));
        deleteFlights.set(commandId,{intent,result});
        return result;
      }
      if(managed && envelope.type==='setAutoDrain'){
        const {commandId,baseLogEpoch,baseRevision}=envelope;
        const denied:QueueResumeFailure={commandId,status:'rejected',revisionAtDecision:lastRevision,reasonCode:'sonetto.queue.resume.notSubmitted'};
        const parsed=queueResumeIntent.safeParse(envelope.payload);
        if(!ordinaryTask || envelope.sessionId!==sessionId || !z.uuid().safeParse(commandId).success ||
           !baseLogEpoch || baseRevision===undefined || !parsed.success) return denied;
        const expectedVersion=parsed.data.expectedQueueVersion;
        const previous=resumeFlights.get(commandId);
        if(previous) return previous.expectedVersion===expectedVersion?previous.result:denied;
        if(uncertainResumes.has(commandId)) throw Error('queue_resume_unconfirmed');
        const result=(async()=>{
          const {snapshot}=await load();
          const current=snapshot.control.queuePolicy;
          const failure={...denied,revisionAtDecision:snapshot.revision};
          if(snapshot.logEpoch!==baseLogEpoch || baseRevision>snapshot.revision ||
            (current && current.queueVersion!==expectedVersion))
            return {...failure,status:'stale' as const,reasonCode:'sonetto.queue.resume.stale'};
          if(snapshot.control.managedQueueResumeVersion!==1 || !current?.canResume || snapshot.queue.autoDrain)
            return failure;
          // A cold read authenticates the action ID, but H does not echo the old expected version.
          // Existing actions must recover through the explicit query key rather than reinterpret a POST.
          if(await readQueueResume(commandId,expectedVersion,snapshot.revision)) return failure;
          uncertainResumes.add(commandId);
          let ack;
          try { ack=await readQueueResume(commandId,expectedVersion,snapshot.revision,true); }
          catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if(status===409 && ['project_queue_resume_stale','project_queue_resume_blocked','project_queue_resume_conflict'].includes(code??'')) {
              uncertainResumes.delete(commandId);
              return code==='project_queue_resume_stale'
                ? {...failure,status:'stale' as const,reasonCode:'sonetto.queue.resume.stale'} : failure;
            }
            if((status===401 && code==='pairing_required') || (status===404 && code==='project_queue_resume_not_found')){
              uncertainResumes.delete(commandId);return failure;
            }
            ack=await readQueueResume(commandId,expectedVersion,snapshot.revision);
          }
          if(!ack) throw Error('queue_resume_unconfirmed');
          uncertainResumes.delete(commandId);
          return ack;
        })().finally(()=>resumeFlights.delete(commandId));
        resumeFlights.set(commandId,{expectedVersion,result});
        return result;
      }
      const admission=managed && envelope.type==='sendText'
        ? (envelope.payload as {managedSessionAdmissionVersion?:unknown;configuration?:unknown}) : undefined;
      const configuration=admission?.managedSessionAdmissionVersion===1
        ? sessionAdmissionChoiceSchema.parse(admission.configuration) : undefined;
      if(managed && envelope.type==='sendText' && !configuration){
        const raw=envelope.payload as {managedQueueCommandVersion?:unknown;managedGuideCommandVersion?:unknown;
          managedGuideQueueFallbackVersion?:unknown;requestedDelivery?:string};
        const refusal={commandId:envelope.commandId,status:'rejected' as const,reasonCode:'sonetto.guide.notSubmitted',revisionAtDecision:lastRevision};
        if(raw.managedGuideCommandVersion!==undefined || raw.managedQueueCommandVersion!==undefined || raw.managedGuideQueueFallbackVersion!==undefined){
          const isQueue=raw.managedQueueCommandVersion!==undefined;
          const refused=isQueue?{...refusal,reasonCode:'sonetto.queue.notSubmitted'}:refusal;
          const parsed=(isQueue?queueInput:guideInput).safeParse(raw);
          if(!parsed.success || envelope.sessionId!==sessionId || !z.uuid().safeParse(envelope.commandId).success) return refused;
          const {expectedForegroundExecutionId:target,text,modelSelection}=parsed.data;
          const key=envelope.commandId,read=isQueue?queueReceipt:guideReceipt,attempts=isQueue?attemptedQueues:attemptedGuides;
          const prior=await read(key,target,text);
          if(prior) {attempts.delete(key);return prior;}
          if(attempts.has(key)) throw Error('follow-up already attempted');
          const {snapshot}=await load();
          const current=isQueue?snapshot.control.queueExecutionId:snapshot.control.guideExecutionId;
          const idleOffer=snapshot.control.queueEdit?.idleAppend;
          const idleProof='managedQueueIdleEditObservation' in parsed.data?parsed.data.managedQueueIdleEditObservation:undefined;
          if(isQueue && (idleProof ? idleOffer?.foregroundExecutionId!==target : Boolean(idleOffer))) return refused;
          if(current!==target || (!isQueue && snapshot.config.followupMode!=='guide') ||
             !text.trim() || text.includes('\0') || Buffer.byteLength(text)>16384 || (isQueue && text.trimStart().startsWith('/')) ||
             (modelSelection && (modelSelection.providerId!==snapshot.config.provider || modelSelection.modelId!==snapshot.config.model ||
             Object.keys(modelSelection.options).some(k=>k!=='reasoningLevel') || modelSelection.options.reasoningLevel!==snapshot.config.thought))) return refused;
          if(attempts.has(key)) throw Error('follow-up already attempted');
          attempts.add(key);
          let ack;
          const allowFallback='managedGuideQueueFallbackVersion' in parsed.data && parsed.data.managedGuideQueueFallbackVersion===1 &&
            snapshot.control.managedGuideQueueFallbackVersion===1 && snapshot.control.queueExecutionId===target;
          try {ack=isQueue?await queueReceipt(key,target,text,true,idleProof):await guideReceipt(key,target,text,true,allowFallback);}
          catch(error) {
            if(['project_guide_unavailable','invalid_project_guide','project_guide_queue_full','invalid_project_queue_input',
              'project_queue_full','project_queue_target_changed','project_queue_protected_text','project_queue_edit_stale','project_queue_edit_expired','invalid_project_queue_edit'].includes((error as {code?:string}).code??'')){
              attempts.delete(key);return refused;
            }
            ack=await read(key,target,text);
          }
          if(!ack) throw Error('follow-up unconfirmed');
          attempts.delete(key);
          return ack;
        }
        if(raw.requestedDelivery==='queue'||raw.requestedDelivery==='guide' || 'expectedForegroundExecutionId' in raw) return refusal;
      }
      const managedStop=managed && envelope.type==='stop' && (envelope.payload as {managedStopCommandVersion?:unknown})?.managedStopCommandVersion===1;
      if(managedStop){
        const intent=z.strictObject({expectedForegroundExecutionId:z.uuid(),managedStopCommandVersion:z.literal(1)}).parse(envelope.payload);
        if(envelope.sessionId!==sessionId || !z.uuid().safeParse(envelope.commandId).success) throw Error('invalid stop scope');
        const prior=await readStop(envelope.commandId,lastRevision,intent.expectedForegroundExecutionId);
        if(prior) {uncertainStops.delete(envelope.commandId);return prior;}
        const flight=stopFlights.get(envelope.commandId);
        if(flight && flight.target===intent.expectedForegroundExecutionId) return flight.result;
        if(flight || uncertainStops.has(envelope.commandId)) throw Error('stop_receipt_unconfirmed');
      }
      const selectionRefused={commandId:envelope.commandId,status:'rejected' as const,
        reasonCode:'sonetto.workbench.conversation_quotes_unsupported',revisionAtDecision:lastRevision};
      let quote:ProjectSelection|undefined;
      if(managed && envelope.type==='sendText') {
        const input=envelope.payload as {conversationQuotes?:unknown;text?:string;mode?:string;planEnabled?:boolean;
          requestedDelivery?:string;attachments?:unknown[];genUiContext?:unknown[];context_refs?:unknown[];
          heldQueueDisposition?:string;expectedHeldQueueItemIds?:unknown[]};
        const selected=parseProjectSelections(id,input.conversationQuotes);
        if(selected===null || (selected && (!taskSession || envelope.sessionId!==sessionId ||
          !z.uuid().safeParse(envelope.commandId).success || input.planEnabled || input.mode==='plan' ||
          typeof input.text!=='string' || !input.text.trim() || input.text.includes('\0') ||
          Buffer.byteLength(input.text)>16384 || isProjectSlashCommand(input.text) || input.heldQueueDisposition!==undefined ||
          input.expectedHeldQueueItemIds!==undefined || (!configuration && input.requestedDelivery!==undefined && input.requestedDelivery!=='startNow') ||
          (selected.kind==='projectTextSelections' && (!ordinaryTask || input.attachments?.length ||
           input.genUiContext?.length || input.context_refs?.length))))) return selectionRefused;
        quote=selected;
      }
      if(managed && envelope.type==='editUserQuery') {
        const {commandId,sessionId,baseRevision,baseLogEpoch}=envelope;
        const session=sessionId.slice(5);
        const refusal={commandId,status:'rejected' as const,reasonCode:'unsupported_edit',revisionAtDecision:lastRevision};
        const parsed=editPayload.safeParse(envelope.payload);
        if(!parsed.success || !z.uuid().safeParse(commandId).success || !baseLogEpoch || baseRevision===undefined) return refusal;
        const {target,newText,modelSelection}=parsed.data;
        const intent=createHash('sha256').update(JSON.stringify([sessionId,baseLogEpoch,baseRevision,target.entityId,
          target.rowId,newText,modelSelection?.modelId,modelSelection?.options.reasoningLevel])).digest('hex');
        const confirm=(receipt:Awaited<ReturnType<typeof readMessageReceipt>>)=>receipt?.managedEdit?.source===target.entityId &&
          receipt.managedEdit.intent===intent && receipt.id!==target.entityId;
        const previous=await readMessageReceipt(session,commandId);
        if(previous) return confirm(previous)?editAck(commandId,sessionId,baseRevision):{...refusal,reasonCode:'message_request_conflict'};
        const {snapshot,modelVersion,editRows}=await load();
        const stale={commandId,status:'stale' as const,revisionAtDecision:snapshot.revision};
        if(snapshot.logEpoch!==baseLogEpoch || snapshot.revision!==baseRevision || editRows.get(target.entityId)!==target.rowId)
          return confirm(await readMessageReceipt(session,commandId))?editAck(commandId,sessionId,baseRevision):stale;
        const model=snapshot.config.model,level=snapshot.config.thought;
        if(!modelVersion || !model || !level || (modelSelection &&
            (modelSelection.modelId!==model || modelSelection.options.reasoningLevel!==level))) return refusal;
        try {
          const response=await request('/v1/turns/'+target.entityId+'/rerun-edited',{sessionId:session,requestId:commandId,text:newText,
            managed:{intent,modelVersion,model,level}});
          const receipt=z.object({sessionId:z.literal(session),requestId:z.literal(commandId),turnId:z.uuid(),
            filesRewound:z.literal(false),replayed:z.boolean(),
            managedEdit:z.object({source:z.literal(target.entityId),intent:z.literal(intent)})}).parse(response);
          if(receipt.turnId===target.entityId) throw Error('edit_unconfirmed');
        } catch(error) {
          if(confirm(await readMessageReceipt(session,commandId))) return editAck(commandId,sessionId,baseRevision);
          const decision=nativeFailure(error);
          if(decision) return {...stale,...decision};
          throw error;
        }
        return editAck(commandId,sessionId,baseRevision);
      }
      const previousApproval=approvalAttempts.get(envelope.commandId);
      if(previousApproval) return replayApprovalCommand(previousApproval,envelope);
      const previousRetry=retryAttempts.get(envelope.commandId);
      if(previousRetry) return replayRetry(previousRetry,envelope);
      // Reject uncommitted refs before load() contacts H. The legacy Host keeps its original attachment path.
      const checked=managed && envelope.type==='sendText' ? sendInputSchema.parse(envelope.payload) : undefined;
      if(checked?.images!==undefined) throw Error('sonetto.workbench.attachment_invalid');
      const staged=checked ? stagedMessageImages(envelope.sessionId,checked.attachments) : undefined;
      const {snapshot,historyRows,modelVersion,projectTextSelections,planTargets,approvalTargets,resumeTargets,turnActions}=await load();
      const accepted={commandId:envelope.commandId,status:'accepted' as const,revisionAtDecision:snapshot.revision};
      const stale={...accepted,status:'stale' as const};
      const session=envelope.sessionId.slice(5);
      if(managed && envelope.type==='applyFileRewind') {
        const parsed=z.strictObject({target:z.strictObject({entityId:z.uuid(),rowId:z.number().int()}),managedPreviewId:z.uuid()}).safeParse(envelope.payload);
        if(!ordinaryTask || !parsed.success || !z.uuid().safeParse(envelope.commandId).success) return stale;
        const {target,managedPreviewId}=parsed.data;
        const key=envelope.commandId;
        const lease=shownPreviews.get(managedPreviewId);
        const row=(historyRows??snapshot.rows.window).find(row=>row.rowId===target.rowId && row.kind==='turnHeader' && row.entityId===target.entityId);
        const prior=await rewindCommand(key,snapshot.revision);
        if(prior) return row && prior.result.source===target.entityId && prior.result.previewId===managedPreviewId ? prior : stale;
        if(!lease || !row?.actions?.canConfirmFileRewind || lease.source!==target.entityId || lease.rowId!==target.rowId ||
            lease.epoch!==envelope.baseLogEpoch || snapshot.logEpoch!==lease.epoch || snapshot.revision!==envelope.baseRevision)
          return stale;
        if(lease.commandId) {
          if(lease.commandId!==key) return stale;
          throw Error('rewind_delivery_unconfirmed');
        }
        lease.commandId=key;
        let failure;
        try { await request('/v1/turns/'+target.entityId+'/rewind',{sessionId:id,requestId:key,previewId:managedPreviewId}); }
        catch(error) {failure=error;}
        const receipt=await rewindCommand(key,snapshot.revision);
        if(receipt && receipt.result.source===target.entityId && receipt.result.previewId===managedPreviewId) return receipt;
        const decision=failure && nativeFailure(failure);
        if(decision) return {...stale,...decision};
        throw Error('rewind_delivery_unconfirmed');
      }
      if(managed && envelope.type==='forkAssistant') {
        if(snapshot.logEpoch!==envelope.baseLogEpoch || snapshot.revision!==envelope.baseRevision) return stale;
        const {target}=z.strictObject({target:nativeTargetSchema.shape.target}).parse(envelope.payload);
        const authorized=turnActions.get(target.entityId);
        if(!authorized?.canFork || authorized.rowId!==target.rowId) return stale;
        const key=envelope.commandId;
        if(!z.uuid().safeParse(key).success) return {...accepted,status:'rejected' as const,reasonCode:'invalid_message_request_id'};
        const prior=await forkReceipt(key);
        if(prior) return prior.turnId===target.entityId ? forkAck(key,prior.sessionId,snapshot.revision) :
          {...stale,reasonCode:'message_request_conflict'};
        try {
          const row=checkedFork(forkRow.parse(await projectTaskRequest(forkPath(key),{turnId:target.entityId})),key,target.entityId);
          return forkAck(key,row.sessionId,snapshot.revision);
        } catch(error) {
          const decision=nativeFailure(error);
          if(decision) return {...accepted,...decision};
          const recovered=await forkReceipt(key);
          if(recovered?.turnId===target.entityId) return forkAck(key,recovered.sessionId,snapshot.revision);
          throw error;
        }
      }
      if(managed && (envelope.type==='retryTurn' || envelope.type==='setAssistantFeedback')) {
        const concurrent=retryAttempts.get(envelope.commandId);
        if(concurrent) return replayRetry(concurrent,envelope);
        if(snapshot.logEpoch!==envelope.baseLogEpoch || snapshot.revision!==envelope.baseRevision) return stale;
        const {target,feedback}=nativeTargetSchema.parse(envelope.payload);
        const authorized=turnActions.get(target.entityId);
        if(!authorized || authorized.rowId!==target.rowId) return stale;
        const path='/v1/turns/'+target.entityId;
        if(envelope.type==='setAssistantFeedback') {
          if(!authorized.canFeedback || feedback===undefined) return stale;
          try {
            const receipt=feedbackReceiptSchema.parse(await request(path+'/feedback',{sessionId:session,feedback}));
            if(receipt.turnId!==target.entityId || receipt.feedback!==feedback) throw Error('feedback_unconfirmed');
            return accepted;
          } catch(error) {
            const decision=nativeFailure(error);
            if(!decision) throw error;
            return {...accepted,...decision};
          }
        }
        if(!authorized.canRetry) return stale;
        const commandId=envelope.commandId;
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(commandId))
          return {...accepted,status:'rejected' as const,reasonCode:'invalid_message_request_id'};
        // Only the original validated envelope may consult this routing hint. H owns the receipt.
        const decision=request(path+'/retry',{sessionId:session,requestId:commandId}).then((response):NativeDecision|null=>{
          const receipt=retryReceiptSchema.safeParse(response);
          return receipt.success && receipt.data.requestId===commandId && receipt.data.turnId!==target.entityId
            ? {status:'accepted'} : null;
        },nativeFailure);
        const attempt={session,source:target.entityId,rowId:target.rowId,epoch:snapshot.logEpoch,revision:snapshot.revision,decision};
        retryAttempts.set(commandId,attempt);
        const result=await retryDecision(commandId,attempt,false);
        if(!result) throw Error('engine_input_unconfirmed');
        return result;
      }
      if(envelope.type==='sendText') {
        const input=checked??sendInputSchema.parse(envelope.payload);
        if(quote?.kind==='projectTextSelections' && !projectTextSelections) return selectionRefused;
        const selectionBlocked=quote && (snapshot.config.planEnabled || snapshot.inputRouting.mode==='choice' ||
          snapshot.pendingInteractions.some(item=>item.payload.kind==='userInput' && item.payload.toolName==='ExitPlanMode'));
        if(managed && !configuration && (snapshot.control.activeWorks.length || selectionBlocked) && !await readMessageReceipt(session,envelope.commandId))
          return quote ? selectionRefused : {...accepted,status:'rejected' as const,reasonCode:'sonetto.guide.notSubmitted'};
        // 原生提交 mode 与后续投递的 queue/guide 属于不同命令。执行策略仍由 H 决定。
        if((input.mode!==undefined && input.mode!=='build' && input.mode!=='plan') || (input.mode==='plan' && input.planEnabled===false))
          return {...accepted,status:'rejected' as const,reasonCode:'sonetto.workbench.execution_mode_unsupported'};
        const text=input.text??'';
        const plan=input.planEnabled??(input.mode==='plan');
        if(plan && !text.trim()) return {...accepted,status:'rejected' as const,reasonCode:'invalid_plan_request'};
        const message=plan && !/^\s*\/plan(?:\s|$)/i.test(text) ? '/plan '+text : text;
        const images=managed ? staged : input.images ? messageImages(input.images) : await imagesFromAttachments(input.attachments);
        if(configuration) return admitMessage(envelope.commandId,message,configuration,images,quote);
        try {await sendMessage(session,envelope.commandId,message,images,quote,envelope.worktreeScope);}
        catch(error) {
          const code=(error as {code?:string}).code??'';
          if(quote && ['project_quote_unsupported','project_quote_unavailable'].includes(code))
            return {...selectionRefused,revisionAtDecision:snapshot.revision};
          if(quote && ['message_request_conflict','project_assistant_unavailable'].includes(code))
            return {...selectionRefused,reasonCode:code,revisionAtDecision:snapshot.revision};
          throw error;
        }
        return accepted;
      }
      const payload=z.object({target:z.object({rowId:z.number(),entityId:z.string()}).optional(),
        expectedForegroundExecutionId:z.string().optional(),managedStopCommandVersion:z.literal(1).optional(),feedback:z.enum(['like','dislike']).nullable().optional(),
        targetCwd:z.unknown().optional(),text:z.string().optional(),displayText:z.string().optional(),interactionId:z.string().optional(),
        provider:z.string().optional(),model:z.string().optional(),thought:z.string().optional(),
        queueItemId:z.string().optional(),editorId:z.string().optional(),newText:z.string().optional(),
        beforeQueueItemId:z.string().nullable().optional(),autoDrain:z.boolean().optional(),mode:z.enum(['queue','guide']).optional(),
        workId:z.string().optional(),worktree:z.object({ref:z.string().optional()}).optional(),
        answer:z.object({optionId:z.string().optional(),freeText:z.string().optional(),
          action:z.enum(['accept','decline','cancel']).optional(),
          // 原生 elicitation 的答案在 content 里（answers/answer_N/answer），计划审批靠它。
          content:z.record(z.string(),z.unknown()).optional()}).optional()}).parse(envelope.payload);
      if(envelope.type==='switchModelConfig') {
        const choice=payload.model && modelChoicesById.get(payload.model);
        if(snapshot.revision!==envelope.baseRevision) return stale;
        if(payload.provider!==initialSelection.providerId || !choice || !payload.thought || !choice.levels.includes(payload.thought) || !modelVersion)
          return {...accepted,status:'rejected' as const};
        try {
          // H 回执与快照共用 modelSetting：版本必须轮换，choice 必须回显所提交的目录项。
          const receipt=modelSetting.parse(await request('workbench/model',{expectedVersion:modelVersion,
            choice:{provider:choice.provider,model:choice.modelId,level:payload.thought}},session));
          if(receipt.version===modelVersion || !receipt.choice || receipt.choice.provider!==choice.provider
            || receipt.choice.model!==choice.modelId || receipt.choice.level!==payload.thought)
            throw Error('model_selection_unconfirmed');
          return accepted;
        } catch(error) {
          const failure=error as Error & {status?:number;code?:string};
          // H 的真实 409：版本 CAS 过期按 stale 交给窗口刷新；目录已不含该选择是明确拒绝。
          if(failure.code==='model_selection_stale') return stale;
          if(failure.code==='model_unavailable') return {...accepted,status:'rejected' as const,reasonCode:failure.code};
          throw error;
        }
      }
      if(envelope.type==='resolveInteraction') {
        if(payload.interactionId?.startsWith(guardianResumePrefix)) {
          if(!managed || !z.uuid().safeParse(envelope.commandId).success ||
             !z.strictObject({optionId:z.literal(guardianResumeOption)}).safeParse(payload.answer).success)
            return {...accepted,status:'rejected' as const,reasonCode:'invalid_decision'};
          const [,requestId,generation,waitRunId]=payload.interactionId.split(':');
          const claimed=guardianResumeTargetSchema.safeParse({requestId,generation:Number(generation),waitRunId});
          if(!claimed.success || payload.interactionId!==guardianResumePrefix+
              [claimed.data.requestId,claimed.data.generation,claimed.data.waitRunId].join(':')) return stale;
          const commandId=envelope.commandId;
          const prior=await guardianCommandReceipt(commandId);
          if(prior) {
            if(prior.requestId!==claimed.data.requestId || prior.generation!==claimed.data.generation ||
               prior.waitRunId!==claimed.data.waitRunId) return {...stale,reasonCode:'guardian_command_conflict'};
            const ack=guardianAck(commandId,prior,snapshot.revision);
            if(ack) return ack;
            throw Error('guardian_resume_unconfirmed');
          }
          const target=resumeTargets.get(payload.interactionId);
          if(!target) return stale;
          try {
            const receipt=await guardianCommandReceipt(commandId,target);
            if(receipt) {
              const ack=guardianAck(commandId,receipt,snapshot.revision);
              if(ack) return ack;
            }
          } catch(error) {
            const {status,code}=error as {status?:number;code?:string};
            if(status===409 && ['guardian_wait_changed','stale_generation','guardian_command_conflict'].includes(code??''))
              return {...stale,reasonCode:code};
            if(status && status<500) return {...accepted,status:'rejected' as const,reasonCode:code??'guardian_resume_rejected'};
          }
          const confirmed=await guardianCommandReceipt(commandId);
          const ack=confirmed && guardianAck(commandId,confirmed,snapshot.revision);
          if(ack) return ack;
          // Keep the renderer's pending command for a read-only reconnect query.
          throw Error('guardian_resume_unconfirmed');
        }
        // Another invocation may have recorded the decision while this call was loading the snapshot.
        const previous=approvalAttempts.get(envelope.commandId);
        if(previous) return replayApprovalCommand(previous,envelope);
        if (!payload.answer || (!planTargets.has(payload.interactionId??'') && !snapshot.pendingInteractions.some(item=>item.interactionId===payload.interactionId))) return stale;
        if(payload.interactionId?.startsWith('plan:')) {
          // 原生计划审批走 elicitation：批准/退回都在 action=accept 的 content 里，
          // decline/cancel 只是关闭弹窗，不产生决定。
          const action=payload.answer.action;
          if(action==='decline'||action==='cancel') return accepted;
          const content=(payload.answer.content??{}) as {answer?:unknown;answer_0?:unknown;answers?:unknown};
          const target=planTargets.get(payload.interactionId);
          if(!target || action!=='accept') return stale;
          const option='approve';
          const values=[...(content.answers && typeof content.answers==='object' ? Object.values(content.answers) : []),
            content.answer_0,content.answer,payload.answer.freeText,payload.answer.optionId]
            .filter((value):value is string=>typeof value==='string' && !!value.trim());
          const legacy=Object.keys(content).length===1 && content.answer==='approve' && values.length===1;
          const explicit=payload.answer.optionId===option || payload.answer.content?.selectedOption===option;
          const approved=legacy || (explicit && values.length>0 && values.every(value=>value===option));
          const feedback=approved?'':[...new Set(values)].join('\n').trim();
          if(!approved && !feedback) return accepted;
          const decision=approved?'approve':'reject';
          try {
            const receipt=planDecisionReceiptSchema.parse(await request('/v1/turns/'+encodeURIComponent(target.turnId)+'/plan/decision',{
              requestId:planRequestId(envelope.commandId),decision,expectedStatus:'pending_review',
              ...(feedback?{feedback}:{})},session));
            // 只认 H 落库后的回执：同一计划被写成另一个决定或回执对不上，都不算成功。
            if(receipt.plan.turnId!==target.turnId || receipt.plan.activityId!==target.activityId || receipt.plan.decision!==decision)
              throw Error('plan_decision_unconfirmed');
            return accepted;
          } catch(error) {
            const failure=error as Error & {status?:number;code?:string};
            // 已决定/已不存在：退回 stale 让窗口按服务器权威状态刷新，不伪报 accepted。
            if(['plan_not_pending','plan_not_found'].includes(failure.code??'')) return stale;
            if(['plan_decision_conflict','invalid_plan_decision','session_archived'].includes(failure.code??''))
              return {...accepted,status:'rejected' as const,reasonCode:failure.code};
            throw error;
          }
        }
        const answer=approvalAnswerSchema.safeParse(payload);
        if(!answer.success) return {...accepted,status:'rejected' as const,reasonCode:'invalid_decision'};
        const {interactionId}=answer.data;
        const optionId=answer.data.answer.optionId;
        const target=approvalTargets.get(interactionId);
        if(!target) return stale;
        const displayed=snapshot.pendingInteractions.find(item=>item.interactionId===interactionId);
        if(displayed?.payload.kind!=='permission' || !displayed.payload.options.some(option=>option.optionId===optionId))
          return {...accepted,status:'rejected' as const,reasonCode:optionId==='allowOnce'?'approval_preview_unavailable':'invalid_decision'};
        const decision=optionId==='allowOnce'?'approve':'deny';
        const firstReply=submitApprovalDecision(target,decision);
        approvalAttempts.set(envelope.commandId,{target,interactionId,decision,revisionAtDecision:snapshot.revision,firstReply});
        const result=await firstReply;
        if(!result) throw Error('approval_decision_unconfirmed');
        return {...accepted,...result};
      }
      if(envelope.type==='stop') {
        const id=snapshot.control.activeWorks[0]?.foregroundExecutionId;
        const marked=payload.managedStopCommandVersion===1;
        const capable=managed && envelope.sessionId===sessionId && snapshot.control.managedStopCommandVersion===1;
        const notSubmitted=(reason:'targetChanged'|'unsupported')=>({...stale,reasonCode:'sonetto.stop.notSubmitted.'+reason,
          result:{type:'managedStopPreflight' as const,sessionId,foregroundExecutionId:payload.expectedForegroundExecutionId!,reason}});
        if(marked && !capable) return notSubmitted('unsupported');
        if(capable) {
          const commandId=envelope.commandId,target=payload.expectedForegroundExecutionId;
          if(!z.uuid().safeParse(commandId).success || !z.uuid().safeParse(target).success) return stale;
          const projectAck=(ack:NonNullable<Awaited<ReturnType<typeof readStop>>>)=>marked?ack:
            {commandId,status:ack.status,revisionAtDecision:ack.revisionAtDecision};
          const original=marked?null:await readStop(commandId,snapshot.revision,target);
          if(original) return projectAck(original);
          if(id!==target || (!snapshot.control.canStop && snapshot.control.queueCompaction?.active?.queueItemId===target) ||
            (!marked && snapshot.control.queueCompaction?.active?.queueItemId===target))
            return marked?notSubmitted('targetChanged'):stale;
          return projectAck(await submitStop(commandId,snapshot.revision,target));
        }
        if(!id || id!==payload.expectedForegroundExecutionId) return stale;
        // H 没有 workbench/stop；取消回合走 public 路由 turns/{id}/cancel（对已结束回合是 no-op）。
        const result=await request('/v1/turns/'+encodeURIComponent(id)+'/cancel',{},session);
        const receipt=z.object({id:z.literal(id),sessionId:z.literal(session),status:turnSchema.shape.status}).parse(result);
        if(receipt.status==='cancelled') return accepted;
        if(['completed','failed','interrupted'].includes(receipt.status)) return stale;
        throw Error('engine_stop_unconfirmed');
      }
      if(envelope.type==='compact') {
        if(snapshot.availability.compact.allowed!==true) return {...accepted,status:'rejected' as const};
        await request('workbench/compact',{},session);
        return accepted;
      }
      if(envelope.type==='sendGoalCommand') {
        if(!payload.text?.trim()) return {...accepted,status:'rejected' as const};
        await request('workbench/goal',{op:'set',text:payload.text,displayText:payload.displayText},session);
        return accepted;
      }
      if(envelope.type==='pauseGoal') {
        if(snapshot.revision!==envelope.baseRevision) return stale;
        if(snapshot.availability.pauseGoal.allowed!==true) return {...accepted,status:'rejected' as const};
        await request('workbench/goal',{op:'pause'},session);
        return accepted;
      }
      if(envelope.type==='resumeGoal') {
        if(snapshot.revision!==envelope.baseRevision) return stale;
        if(snapshot.availability.resumeGoal.allowed!==true) return {...accepted,status:'rejected' as const};
        await request('workbench/goal',{op:'resume'},session);
        return accepted;
      }
      if(envelope.type==='setFollowupMode') {
        if(!payload.mode || envelope.sessionId!==sessionId || (managed && taskSession && !ordinaryTask)) return {...accepted,status:'rejected' as const};
        if(managed && (snapshot.revision!==envelope.baseRevision || (envelope.baseLogEpoch!==undefined && snapshot.logEpoch!==envelope.baseLogEpoch))) return stale;
        followupMode=payload.mode;
        return accepted;
      }
      if(['lockQueueItemEdit','releaseQueueItemEdit','editQueueItem','deleteQueueItem','reorderQueueItem','setAutoDrain','sendQueuedNow'].includes(envelope.type)) {
        if(!payload.queueItemId && envelope.type!=='setAutoDrain') return {...accepted,status:'rejected' as const};
        if(envelope.type==='setAutoDrain' && payload.autoDrain===undefined) return {...accepted,status:'rejected' as const};
        if(['sendQueuedNow','setAutoDrain'].includes(envelope.type) && snapshot.revision!==envelope.baseRevision) return stale;
        if(envelope.type==='sendQueuedNow' && (snapshot.availability.sendQueuedNow.allowed!==true || !snapshot.queue.items.some(item=>item.queueItemId===payload.queueItemId))) return stale;
        if(envelope.type==='lockQueueItemEdit') await request('workbench/queue',{op:'lock',queueItemId:payload.queueItemId,editorId:payload.editorId},session);
        else if(envelope.type==='releaseQueueItemEdit') await request('workbench/queue',{op:'release',queueItemId:payload.queueItemId},session);
        else if(envelope.type==='editQueueItem') await request('workbench/queue',{op:'edit',queueItemId:payload.queueItemId,newText:payload.newText,editorId:payload.editorId},session);
        else if(envelope.type==='deleteQueueItem') await request('workbench/queue',{op:'delete',queueItemId:payload.queueItemId},session);
        else if(envelope.type==='reorderQueueItem') await request('workbench/queue',{op:'reorder',queueItemId:payload.queueItemId,beforeQueueItemId:payload.beforeQueueItemId??null},session);
        else if(envelope.type==='setAutoDrain') await request('workbench/queue',{op:'drain',autoDrain:payload.autoDrain},session);
        else await request('workbench/queue',{op:'send',queueItemId:payload.queueItemId},session);
        return accepted;
      }
      if(envelope.type==='cancelBackgroundWork') {
        if(!payload.workId) return {...accepted,status:'rejected' as const};
        await request('workbench/background-cancel',{workId:payload.workId},session);
        return accepted;
      }
      if(envelope.type==='applyFileRewind') {
        if(snapshot.revision!==envelope.baseRevision) return stale;
        const row=payload.target && snapshot.rows.window.find(candidate=>candidate.kind==='turnHeader' &&
          candidate.rowId===payload.target!.rowId && candidate.entityId===payload.target!.entityId);
        if(!row || row.kind!=='turnHeader' || row.actions?.canRewindFiles!==true || snapshot.availability.rewindFiles?.allowed!==true) return stale;
        await request('workbench/rewind',{turnId:payload.target!.entityId},session);
        return accepted;
      }
      if(snapshot.logEpoch!==envelope.baseLogEpoch || snapshot.revision!==envelope.baseRevision) return stale;
      const target=snapshot.rows.window.find(row=>payload.target && row.rowId===payload.target.rowId && row.entityId===payload.target.entityId);
      if(!target || target.kind!=='assistantText' || !target.actions?.canFork) return stale;
      if(envelope.type==='setAssistantFeedback') {
        await request('workbench/feedback',{turnId:target.entityId,feedback:payload.feedback},session);
        return accepted;
      }
      const fork=envelope.type==='forkAssistant';
      let targetCwd=payload.targetCwd;
      if(fork && payload.worktree) {
        const creation=await request('workbench/worktree',{ref:payload.worktree.ref},session);
        if(!creation || typeof creation.path!=='string' || typeof creation.sha!=='string') return {...accepted,status:'rejected' as const};
        targetCwd={cwd:creation.path,childSessionId:randomUUID(),worktreeCreation:creation};
      }
      const result=await request('workbench/'+(fork?'fork':'retry'),
        {turnId:target.entityId,requestId:envelope.commandId,...(fork&&targetCwd?{targetCwd}:{})},session);
      if(!fork) return accepted;
      const created='sess_'+z.uuid().parse(result.sessionId);
      branches.add(created);
      snapshots.set(created,conversation(created));
      return {...accepted,result:{type:'forkAssistant' as const,sessionId:created}};
    },
    childSnapshot(target:string) {
      const branch=snapshots.get(target);
      if(branch && target!==sessionId) return branch;
      const child=/^sess_([0-9a-f-]{36})$/.exec(target)?.[1];
      if (!child || target===sessionId) throw Error('Invalid project child session.');
      return conversation(target,child);
    },
    // W15 子代理详情专用读取器：只接受 sess_<uuid> child 主题，绝不回退到 fork/branch 快照；
    // 归属由 conversation() 内的 workbench?child= 父绑定读取裁决，陌生 child 在读时失败。
    childReader(target:string) {
      const child=/^sess_([0-9a-f-]{36})$/.exec(target)?.[1];
      if(!child || target===sessionId) throw Error('Invalid project child session.');
      return conversation(target,child);
    },
    async boundRewindPreview(params:{managedApplyVersion?:1;sessionId:string;baseRevision:number;baseLogEpoch:string;target:{rowId:number;entityId:string}}) {
      if(!managed || !ordinaryTask || !taskSession || params.sessionId!==sessionId) throw Error('preview_target_stale');
      const {snapshot:view,historyRows}=await snapshot();
      const {rowId,entityId}=params.target;
      const row=(historyRows??view.rows.window).find(item=>item.rowId===rowId);
      if(view.logEpoch!==params.baseLogEpoch || view.revision!==params.baseRevision || row?.entityId!==entityId ||
          row.kind!=='turnHeader' || row.actions?.canPreviewFileRewind!==true) throw Error('preview_target_stale');
      const negotiated=params.managedApplyVersion===1;
      if(negotiated && row.actions?.canConfirmFileRewind!==true) throw Error('preview_target_stale');
      const key=JSON.stringify([rowId,entityId,params.baseLogEpoch,params.baseRevision,negotiated]);
      const pending=previews.get(key);
      if(pending) return pending;
      const run=async()=>{
        const requestId=randomUUID();
        const query=new URLSearchParams({sessionId:id,requestId});
        const path='/v1/turns/'+encodeURIComponent(entityId)+'/rewind';
        const receipt=z.object({requestId:z.literal(requestId),previewId:z.literal(requestId),
          state:z.enum(['queued','running','completed','failed']),reason:z.string().optional(),preview:z.unknown().optional(),applied:z.never().optional()});
        // Only the initial explicit preview can enqueue work. All recovery reads are passive.
        const initial=await request(path+'/preview?'+query+'&waitMs=0').catch(()=>request(path+'?'+query));
        let value=receipt.parse(initial);
        const deadline=Date.now()+25_000;
        while(value.state==='queued' || value.state==='running') {
          if(Date.now()>=deadline) throw Error('preview_pending');
          await new Promise(resolve=>setTimeout(resolve,250));
          value=receipt.parse(await request(path+'?'+query));
        }
        if(value.state==='failed' && value.reason==='原 worker 未上线，暂不能预览文件撤销。') throw Error('preview_worker_offline');
        if(value.state!=='completed' || !value.preview) throw Error('preview_unavailable');
        if(negotiated && z.object({canApply:z.literal(true)}).safeParse(value.preview).success) {
          // An eviction or stdio restart requires a new preview for a new write. Existing commands use the H receipt.
          if(shownPreviews.size>=128) shownPreviews.delete(shownPreviews.keys().next().value!);
          shownPreviews.set(requestId,{source:entityId,rowId,epoch:params.baseLogEpoch});
          return {...value.preview as object,managedPreviewId:requestId};
        }
        return value.preview;
      };
      const result=run().finally(()=>previews.delete(key));
      previews.set(key,result);
      return result;
    },
    async boundFileChanges(params:{sessionId:string;baseRevision:number;baseLogEpoch:string;target:{rowId:number;entityId:string}}) {
      if(!managed || params.sessionId!==sessionId) throw Error('sonetto.workbench.file_details_unavailable');
      const loaded=await snapshot();
      const detail=loaded.fileDetails.get(params.target.entityId);
      if(!detail || detail.rowId!==params.target.rowId || loaded.snapshot.logEpoch!==params.baseLogEpoch ||
        loaded.snapshot.revision!==params.baseRevision) throw Error('sonetto.workbench.file_details_stale');
      return {...fileChangeTotals(detail.items),state:detail.state,items:detail.items};
    },
    // 旧 Host 明细的自有缓存保持兼容，不作为受管请求的读取授权。
    conversationFileChanges(params:{target?:{entityId?:string}}) {
      const items=(params?.target?.entityId && fileChangesByTurn.get(params.target.entityId)) || [];
      return {...fileChangeTotals(items),items};
    },
    async observe(release:boolean) {
      if (process.env.SONETTO_PROJECT_DEBUG === '1') console.log(JSON.stringify({ event: 'project.observe', release }));
      if(release) return {head:null,released:true};
      try {
        const data=await snapshot();
        const observed=data.frame.toSeq;
        return {released:null,head:{runId:id,sessionId,observerId:nonce,observationId:epoch,ordinal:observed,
          subscriptionId:nonce,logEpoch:epoch,seq:observed,inputAvailable:data.inputAvailable}};
      } catch (error) {
        if (process.env.SONETTO_PROJECT_DEBUG === '1') console.log(JSON.stringify({
          event: 'project.observe.error', message: String((error as Error)?.message ?? error).slice(0, 900),
        }));
        throw error;
      }
    },
    guideReceipt,queueReceipt,
    async compactionReceipt(commandId:string,sourceTurnId:string) {
      if(!managed || !ordinaryTask || !z.uuid().safeParse(commandId).success ||
        !z.uuid().safeParse(sourceTurnId).success || commandId===sourceTurnId) return null;
      const receipt=await readCompaction(commandId,sourceTurnId);
      if(!receipt) return null;
      uncertainCompactions.delete(commandId);
      return compactAck(receipt,lastRevision);
    },
    async queueDeleteReceipt(commandId:string,input:unknown) {
      const parsed=queueDeleteKey.safeParse(input);
      if(!parsed.success || !z.uuid().safeParse(commandId).success || commandId===parsed.data.queueItemId ||
        !await supportsQueueDelete()) return null;
      const ack=await readQueueDelete(commandId,parsed.data,lastRevision);
      if(ack) uncertainDeletes.delete(commandId);
      return ack;
    },
    async queueEditReceipt(commandId:string,input:unknown) {
      const parsed=managedQueueEditKeySchema.safeParse(input);
      if(!managed || !ordinaryTask || !parsed.success || !z.uuid().safeParse(commandId).success ||
        commandId===parsed.data.queueItemId) return null;
      if(queueEditSupport===undefined) await snapshot();
      if(queueEditSupport!==true) return null;
      const ack=await readQueueEdit(commandId,parsed.data,lastRevision);
      if(ack) uncertainEdits.delete(commandId);
      return ack;
    },
    async queueReorderReceipt(commandId:string,input:unknown) {
      const parsed=managedQueueReorderKeySchema.safeParse(input);
      if(!managed || !ordinaryTask || !parsed.success || !z.uuid().safeParse(commandId).success ||
        commandId===parsed.data.queueItemId || commandId===parsed.data.beforeQueueItemId) return null;
      if(queueReorderSupport===undefined) await snapshot();
      if(queueReorderSupport!==true) return null;
      const ack=await readQueueReorder(commandId,parsed.data,lastRevision);
      if(ack) uncertainReorders.delete(commandId);
      return ack;
    },
    async queueSendNowReceipt(commandId:string,input:unknown) {
      const parsed=queueSendNowKeySchema.safeParse(input);
      if(!managed || !ordinaryTask || !parsed.success || !z.uuid().safeParse(commandId).success ||
        commandId===parsed.data.queueItemId) return null;
      if(queueSendNowSupport===undefined) await snapshot();
      if(queueSendNowSupport!==true) return null;
      const ack=await readQueueSendNow(commandId,parsed.data,lastRevision);
      if(ack) uncertainSendNow.delete(commandId);
      return ack;
    },
    async queueCompactionReceipt(commandId:string,input:unknown) {
      const key=queueCompactKey.safeParse(input);
      if(!managed || !ordinaryTask || !key.success || !z.uuid().safeParse(commandId).success ||
        commandId===key.data.admissionTargetId || (key.data.operation==='promote' && commandId===key.data.queueItemId)) return null;
      if(queueCompactionSupport===undefined) await snapshot();
      if(queueCompactionSupport!==true) return null;
      const receipt=await readQueueCompact(commandId,key.data,lastRevision);
      if(receipt) uncertainQueueCompacts.delete(commandId);
      return receipt;
    },
    async queueResumeReceipt(commandId:string,expectedVersion:string) {
      if(!managed || !ordinaryTask || !z.uuid().safeParse(commandId).success || !z.uuid().safeParse(expectedVersion).success) return null;
      const ack=await readQueueResume(commandId,expectedVersion,lastRevision);
      if(ack) uncertainResumes.delete(commandId);
      return ack;
    },
    async stopReceipt(commandId:string,target:string) {
      if(!managed || !z.uuid().safeParse(commandId).success || !z.uuid().safeParse(target).success) return null;
      return readStop(commandId,lastRevision,target);
    },
    async command(commandId:string,submission?:{text:string;attachments?:z.infer<typeof attachmentRefSchema>[]}) {
      if(!submission) {
        const approval=approvalAttempts.get(commandId);
        if(approval) return approvalCommandReceipt(commandId,approval);
        const retry=retryAttempts.get(commandId);
        if(retry) return retryDecision(commandId,retry,true);
        if(managed) {
          if(z.uuid().safeParse(commandId).success) {
            const subagentStop=!assistantScope && await readSubagentStop(commandId,lastRevision);
            if (subagentStop) return subagentStop;
            const rewind=await rewindCommand(commandId,lastRevision);
            if(rewind) return rewind;
            const guardian=await guardianCommandReceipt(commandId);
            if(guardian) return guardianAck(commandId,guardian,lastRevision);
          }
          const fork=await forkReceipt(commandId);
          if(fork) return forkAck(commandId,fork.sessionId,lastRevision);
        }
        const receipt=await readMessageReceipt(id,commandId);
        if(!receipt) return null;
        if(managed && receipt.managedEdit) return editAck(commandId,sessionId,lastRevision);
        return {commandId,status:'accepted' as const,revisionAtDecision:(await snapshot()).snapshot.revision};
      }
      if(managed) throw Error('Managed submission requires the bound command envelope.');
      const images=await imagesFromAttachments(submission.attachments);
      await sendMessage(id,commandId,submission.text,images);
      // H 已确认 POST 后，展示快照失败不能让命令退回“未提交”；保留最近一次成功 revision。
      try { await snapshot(); } catch { /* keep lastRevision */ }
      return {commandId,status:'accepted' as const,revisionAtDecision:lastRevision};
    },
    async attachmentBegin(params:UploadOwner & {fileName:string;mime:string;totalBytes:number;totalChunks:number;checksum:string}) {
      assertAttachmentSession(params.sessionId);
      const existing=ownedUpload(params);
      if(managed) {
        const name=params.fileName.trim();
        if(!ATTACHMENT_IMAGE_MIMES.has(params.mime) || !name || name.length>160 || /[\x00-\x1f\x7f]/.test(name) ||
          !params.totalBytes || params.totalBytes<params.totalChunks || params.totalBytes>params.totalChunks*limits.attachmentChunkMaxBytes)
          throw Error('sonetto.workbench.attachment_invalid');
        if(existing && (existing.fileName!==params.fileName || existing.mime!==params.mime || existing.checksum!==params.checksum ||
          existing.totalBytes!==params.totalBytes || existing.totalChunks!==params.totalChunks)) throw Error('sonetto.workbench.attachment_upload_conflict');
        if(!existing && [...uploads.values()].filter(row=>!row.ref).length>=limits.attachmentUploadMaxConcurrent)
          throw Error('sonetto.workbench.attachment_limit');
        if(existing) existing.expires=Date.now()+limits.attachmentUploadTtlMs;
      }
      if(existing) {
        if(existing.sessionId!==params.sessionId) throw Error('sonetto.workbench.attachment_upload_conflict');
        if(existing.ref) return {uploadId:params.uploadId,state:'committed' as const,nextChunkIndex:existing.totalChunks,ref:existing.ref};
        return {uploadId:params.uploadId,state:'staging' as const,nextChunkIndex:existing.chunks.size};
      }
      uploads.set(uploadKey(params),{uploadId:params.uploadId,sessionId:params.sessionId,fileName:params.fileName,mime:params.mime,
        totalBytes:params.totalBytes,totalChunks:params.totalChunks,checksum:params.checksum,chunks:new Map(),
        received:0,expires:Date.now()+limits.attachmentUploadTtlMs});
      if(!managed) while(uploads.size>64) uploads.delete(uploads.keys().next().value!);
      return {uploadId:params.uploadId,state:'staging' as const,nextChunkIndex:0};
    },
    async attachmentChunk(params:UploadOwner & {chunkIndex:number;dataBase64:string}) {
      assertAttachmentSession(params.sessionId);
      const upload=ownedUpload(params);
      if(!upload||upload.sessionId!==params.sessionId) throw Error('sonetto.workbench.attachment_upload_unknown');
      if(params.chunkIndex>=upload.totalChunks || (!managed && upload.chunks.has(params.chunkIndex)))
        throw Error('sonetto.workbench.attachment_chunk_invalid');
      const bytes=Buffer.from(params.dataBase64,'base64');
      if(managed) {
        if(upload.ref || !bytes.length || bytes.toString('base64')!==params.dataBase64) throw Error('sonetto.workbench.attachment_chunk_invalid');
        if(upload.chunks.get(params.chunkIndex)?.equals(bytes)) return {uploadId:params.uploadId,nextChunkIndex:upload.chunks.size};
        const staged=[...uploads.values()].reduce((sum,row)=>sum+(row.ref?0:row.received),0);
        if(params.chunkIndex!==upload.chunks.size || upload.received+bytes.length>upload.totalBytes ||
          staged+bytes.length>limits.attachmentUploadMaxStagedBytes) throw Error('sonetto.workbench.attachment_chunk_invalid');
        upload.expires=Date.now()+limits.attachmentUploadTtlMs;
      }
      upload.received+=bytes.length;
      upload.chunks.set(params.chunkIndex,bytes);
      return {uploadId:params.uploadId,nextChunkIndex:params.chunkIndex+1};
    },
    async attachmentCommit(params:UploadOwner) {
      assertAttachmentSession(params.sessionId);
      const upload=ownedUpload(params);
      if(!upload||upload.sessionId!==params.sessionId) throw Error('sonetto.workbench.attachment_upload_unknown');
      if(upload.ref) return {ref:upload.ref};
      const parts:Buffer[]=[];
      for(let index=0;index<upload.totalChunks;index+=1) {
        const chunk=upload.chunks.get(index);
        if(!chunk) throw Error('sonetto.workbench.attachment_incomplete');
        parts.push(chunk);
      }
      const bytes=Buffer.concat(parts);
      if(bytes.length!==upload.totalBytes) throw Error('sonetto.workbench.attachment_incomplete');
      const hex=createHash('sha256').update(bytes).digest('hex');
      if(upload.checksum!=='sha256:'+hex) throw Error('sonetto.workbench.attachment_checksum');
      if(managed) {
        // Only raster signatures accepted here; H still checks the actual image, dimensions and message admission.
        const signature=bytes.subarray(0,12).toString('latin1');
        const mime=bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'image/png':
          bytes[0]===255 && bytes[1]===216?'image/jpeg':/^GIF8[79]a/.test(signature)?'image/gif':
          signature.startsWith('RIFF') && signature.slice(8)==='WEBP'?'image/webp':null;
        if(mime!==upload.mime) throw Error('sonetto.workbench.image_type_unsupported');
        const cached=[...uploads].filter(([,row])=>row.verified);
        let retained=bytes.length+cached.reduce((sum,[,row])=>sum+row.totalBytes,0);
        while(cached.length>=64 || retained>ATTACHMENT_MAX_BATCH_BYTES) {
          const [key,row]=cached.shift()!; uploads.delete(key); retained-=row.totalBytes;
        }
        upload.chunks.clear(); upload.verified=bytes; upload.ref='sonetto:staged:'+randomUUID();
        return {ref:upload.ref}; // no await: commit/retry/abort cannot interleave between verification and publication
      }
      await mkdir(attachmentsDir,{recursive:true});
      await writeFile(join(attachmentsDir,hex),bytes);
      upload.ref='sonetto:sha256:'+hex;
      return {ref:upload.ref};
    },
    attachmentAbort(params:UploadOwner) {
      const upload=ownedUpload(params);
      if(managed && !upload && [...uploads.values()].some(row=>row.uploadId===params.uploadId))
        throw Error('sonetto.workbench.attachment_upload_unknown'); // cannot abort a live transaction belonging to another connection
      if(upload && upload.sessionId===params.sessionId && !(managed && upload.ref)) uploads.delete(uploadKey(params));
      if(managed) return {};
    },
    async attachmentRead(params:{sessionId:string;ref:string;offset:number;limit:number;
        target?:unknown;attachmentIndex?:unknown}) {
      assertAttachmentSession(params.sessionId);
      if(managed) {
        // Native image thumbnails need only the immutable ref; do not ignore a managed row target.
        if(params.target!==undefined || params.attachmentIndex!==undefined)
          throw Error('sonetto.workbench.attachment_read_denied');
        const {bytes,mediaType}=await managedAttachmentRead(params);
        if(params.offset>bytes.length) throw Error('sonetto.workbench.attachment_read_denied');
        const end=Math.min(bytes.length,params.offset+params.limit);
        const slice=bytes.subarray(params.offset,end);
        return {dataBase64:slice.toString('base64'),mediaType,totalBytes:bytes.length,
          nextOffset:end<bytes.length?end:null};
      }
      const {bytes,mediaType}=await projectAttachment(params.sessionId.slice(5),params.ref).catch(error=>{
        if(process.env.SONETTO_PROJECT_DEBUG==='1') void (async()=>{ try { const fs=await import('node:fs');
          fs.appendFileSync('D:/Codex/Sonetto/_tmp/attach-read.log',JSON.stringify({event:'read.failed',
            session:params.sessionId,ref:params.ref,message:String(error)})+"\n"); } catch {} })();
        throw error;
      });
      const start=Math.min(params.offset,bytes.length);
      const end=Math.min(bytes.length,start+params.limit);
      const slice=bytes.subarray(start,end);
      return {dataBase64:slice.toString('base64'),mediaType,totalBytes:bytes.length,
        nextOffset:end<bytes.length?end:null};
    },
    async attachmentStat(params:{sessionId:string;ref:string}) {
      assertAttachmentSession(params.sessionId);
      const {bytes,mediaType}=await projectAttachment(params.sessionId.slice(5),params.ref);
      return {mediaType,totalBytes:bytes.length};
    },
    async team() {
      const roleSchema=z.array(z.object({name:z.string(),code:z.string(),purpose:z.string(),model:z.string()}));
      let roles=latestTeam?.roles??[];
      try { roles=roleSchema.parse((await request('workbench/team/roles')).roles); }
      catch { /* 角色接口不可用时沿用最近快照 */ }
      return {roles,tasks:latestTeam?.tasks??[]};
    },
    async createTeamRole(input:{requestId:string;name:string;code:string;purpose:string;instruction:string;
      model:string;toolTemplate:string}) {
      return request('workbench/team/roles',{requestId:input.requestId,project:config.project,
        name:input.name,code:input.code,purpose:input.purpose,instruction:input.instruction,
        model:input.model,toolTemplate:input.toolTemplate});
    }};
}

