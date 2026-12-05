import { AppError } from './errors.js';

const hash = /^[0-9a-f]{64}$/;
const safePath = (value: unknown): value is string => typeof value==='string' && value.length<=1024 &&
  !value.includes('\\') && value.split('/').every(part=>part && part!=='.' && part!=='..' && !/[:\u0000-\u001f]/.test(part));
const reasons = new Set(['checkpoint_missing','checkpoint_unreadable','external_modified','file_read_failed','unsupported_checkpoint']);

export type RewindTarget = {path:string; writeCount:number; toolNames:string[]};
export type RewindRow = {job:string; sessionId:string; requestId:string; source:string; phase:'preview'|'apply';
  previewId:string; targets:string; fingerprint:string|null; receipt:string|null; status:string};

export function rewindTargets(items: readonly RewindTarget[]): RewindTarget[] {
  const targets=items.map(({path,writeCount,toolNames})=>({path:path.replaceAll('\\','/'),writeCount,toolNames}));
  if (!targets.length || targets.some(target=>!safePath(target.path)) || Buffer.byteLength(JSON.stringify(targets))>10_000)
    throw new AppError('workspace_rewind_history_unavailable',409);
  return targets;
}

export function rewindReceipt(value: unknown, phase: RewindRow['phase']) {
  const invalid=()=>new AppError('invalid_worker_event');
  if (!value || typeof value!=='object' || Array.isArray(value)) throw invalid();
  const {preview,applied,fingerprint,response,unresolved}=value as Record<string,unknown>;
  if (!preview || typeof preview!=='object' || Array.isArray(preview) ||
      typeof response!=='string' || response.length>3500 ||
      (phase==='apply' ? typeof applied!=='boolean' : applied!==undefined) ||
      (phase==='apply' && fingerprint!==undefined) ||
      (unresolved!==undefined && (phase!=='apply' || applied===true || typeof unresolved!=='boolean')))
    throw invalid();
  const {canApply,safeFiles,unsafeFiles,ignoredFiles}=preview as Record<string,unknown>;
  if (typeof canApply!=='boolean' || !Array.isArray(safeFiles) || !Array.isArray(unsafeFiles) ||
      !Array.isArray(ignoredFiles) || ignoredFiles.length!==0 ||
      safeFiles.length+unsafeFiles.length>500 || (canApply && (!safeFiles.length || unsafeFiles.length!==0)) ||
      (fingerprint!==undefined && (typeof fingerprint!=='string' || !hash.test(fingerprint))) ||
      (phase==='preview' && (canApply ? typeof fingerprint!=='string' : fingerprint!==undefined)) || (applied===true && !canApply))
    throw invalid();
  const files=(items: unknown[], safe: boolean)=>items.map(item=>{
    if (!item || typeof item!=='object' || Array.isArray(item)) throw invalid();
    const {path,operationCount,toolNames,action,reason}=item as Record<string,unknown>;
    if (!safePath(path) || typeof operationCount!=='number' || !Number.isSafeInteger(operationCount) || operationCount<0 ||
        !Array.isArray(toolNames) || toolNames.some(tool=>!['Write','Edit'].includes(tool as string)) ||
        (safe ? action!=='restore' && action!=='delete' : typeof reason!=='string' || !reasons.has(reason)))
      throw invalid();
    return {path,operationCount,toolNames,...(safe ? {action} : {reason})};
  });
  return {fingerprint:typeof fingerprint==='string' ? fingerprint : null, result:{
    preview:{canApply,safeFiles:files(safeFiles,true),unsafeFiles:files(unsafeFiles,false),ignoredFiles:[]},
    ...(phase==='apply' ? {applied,unresolved:unresolved===true} : {}),response,
  }};
}

/** Revalidate old persisted previews too: early receipts could retain an unsafe fingerprint. */
export function isApplicablePreview(row: RewindRow) {
  if (row.phase!=='preview' || row.previewId!==row.requestId || row.status!=='completed' ||
      !row.fingerprint || !hash.test(row.fingerprint) || !row.receipt) return false;
  try {
    const {result}=rewindReceipt({...JSON.parse(row.receipt),fingerprint:row.fingerprint},'preview');
    const targets:RewindTarget[]=JSON.parse(row.targets);
    const safe=result.preview.safeFiles;
    if (!result.preview.canApply || !Array.isArray(targets) || safe.length!==targets.length ||
        new Set(safe.map(file=>file.path)).size!==safe.length) return false;
    return targets.every((target,index)=>{
      const file=safe[index]!;
      return target.path===file.path && file.operationCount>0 && file.operationCount===target.writeCount &&
        file.toolNames.length>0 && JSON.stringify(file.toolNames)===JSON.stringify(target.toolNames);
    });
  } catch { return false; }
}

export function rewindCommandReceipt(row: RewindRow) {
  const identity={version:1,sessionId:row.sessionId,source:row.source,commandId:row.requestId,previewId:row.previewId};
  if (!row.receipt && (row.status==='queued' || row.status==='running')) return {...identity,disposition:'pending'};
  if (row.receipt && (row.status==='completed' || row.status==='failed')) {
    try {
      const stored=JSON.parse(row.receipt);
      // Persisted apply receipts normalize the optional wire flag to false even on success.
      if (typeof stored.unresolved!=='boolean') return {...identity,disposition:'needsReview'};
      const {result}=rewindReceipt(stored.applied===true && stored.unresolved===false
        ? {...stored,unresolved:undefined} : stored,'apply');
      if ((row.status==='completed')===(result.applied===true)) {
        const disposition=result.applied?'applied':result.unresolved?'needsReview':'notApplied';
        return {...identity,disposition,preview:result.preview,response:result.response};
      }
    } catch { /* An unconfirmed terminal record cannot authorize success or another write. */ }
  }
  return {...identity,disposition:'needsReview'};
}

export function rewindView(row: RewindRow) {
  const state=row.status==='queued'||row.status==='running'||row.status==='completed' ? row.status : 'failed';
  const result=row.receipt ? JSON.parse(row.receipt) as {preview:unknown;applied?:boolean;response:string} : undefined;
  return {requestId:row.requestId,state,previewId:row.previewId,...(result ? {
    preview:result.preview, ...(row.phase==='apply' ? {applied:result.applied===true} : {}),response:result.response,
  } : state==='failed' ? {response:row.phase==='apply'
    ? '应用工单未收到终态，文件可能已发生变化，请核对实际工作区。'
    : '预览工单未完成，请确认原 worker 已在线。'} : {})};
}

type PreviewFile = {path:string;operationCount:number;toolNames:string[];action?:'restore'|'delete';reason?:string};
type PreviewShape = {canApply:boolean;safeFiles:PreviewFile[];unsafeFiles:PreviewFile[];ignoredFiles:unknown[]};

function previewShape(view: ReturnType<typeof rewindView>): PreviewShape | undefined {
  return ('preview' in view ? view.preview : undefined) as PreviewShape | undefined;
}

/** V-compatible preview shape: safe file actions plus explicit unsafe reasons. */
export function rewindPreviewContract(view: ReturnType<typeof rewindView>) {
  const preview=previewShape(view);
  const safe=preview?.safeFiles ?? [], unsafe=preview?.unsafeFiles ?? [];
  const reason=preview && !preview.canApply ? (unsafe[0]?.reason ?? 'workspace_rewind_unavailable')
    : view.state==='failed' ? ('response' in view ? view.response : 'workspace_rewind_preview_failed') : undefined;
  return {requestId:view.requestId,state:view.state,previewId:view.previewId,
    canApply:preview?.canApply===true,
    files:safe.map(({path,action})=>({path,action})),
    safeFiles:safe,
    unsafeFiles:unsafe,
    ...(preview ? {preview} : {}),
    ...(reason ? {reason} : {})};
}
