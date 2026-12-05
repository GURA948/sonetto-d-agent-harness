import type { DevelopmentTask } from './development.js';
import { AppError } from './errors.js';
import { FileService } from './files.js';
import type { ApprovalRecord, OperationRecord, StateStore } from './state.js';
import { HOUYUTING } from './fixtures/houyuting.js';
import { classifyApprovalPresentation, projectOperation, type ApprovalAttention } from './approval-presentation.js';

export const HOUYUTING_RISK = 'houyuting_replace';
export const HOUYUTING_COMMAND = '/dev start houyuting';
export const HOUYUTING_UPDATE = '演练资料更新到第 04 版';
export const HOUYUTING_WORKSPACE = /^houyuting-[0-9a-f-]{36}$/;
export type HouyutingDraft = {
  displayVersion: '03' | '04'; fileId: string; version: string; name: string;
  artifactVersion: string; targetRevision: string;
};
export interface HouyutingReceipt {
  id: string; operationId: string; approvalId: string; taskId: string; fileId: string;
  version: string; previousDisplayVersion: '02'; currentDisplayVersion: '03'; executionCount: 1; at: number; message: string;
}
export interface HouyutingState {
  current: { displayVersion: '02'; fileId: null; version: null } | { displayVersion: '03'; fileId: string; version: string };
  draft: HouyutingDraft | null;
  approval: { id: string; draft: HouyutingDraft } | null;
  receipt: HouyutingReceipt | null;
}

export function houyutingDraft(revision: number) {
  if (revision === 1) return { displayVersion: '03' as const, name: HOUYUTING.artifact.fileName, original: HOUYUTING.artifact.original };
  return { displayVersion: '04' as const, name: '候雨亭资料包-04.txt',
    original: HOUYUTING.artifact.original.replace('第 03 版', '第 04 版') + '\n版次说明\n第 04 版复核了资料来源。现有摘录仍不足以填写原始登记编号。\n' };
}

export function houyutingOrigin(store: StateStore, task: DevelopmentTask): boolean {
  if (!task.sourceTurnId) return false;
  return Boolean(store.db.prepare(`
    SELECT 1 FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id
    WHERE t.id=? AND t.sessionId=? AND t.message IN (?,?) AND t.status!='cancelled' AND a.editedAt IS NULL AND a.deletedAt IS NULL
  `).get(task.sourceTurnId, task.sessionId, HOUYUTING_COMMAND, HOUYUTING.intent));
}

export function assertHouyutingDraft(store: StateStore, task: DevelopmentTask, draft: HouyutingDraft): void {
  if (draft.version !== HOUYUTING.artifact.version) throw new AppError('approval_stale', 409);
  const { row } = new FileService(store).get(draft.fileId, draft.version);
  if (row.taskId !== task.id || row.turnId !== task.sourceTurnId || row.sessionId !== task.sessionId
    || row.sourceVersion !== draft.artifactVersion || row.name !== draft.name) throw new AppError('approval_stale', 409);
}

const DRAFT_BLOCKERS = {
  file_changed: '第 03 版原件已损坏，当前保留第 02 版。',
  file_not_found: '第 03 版原件缺失，当前保留第 02 版。',
  file_withheld: '第 03 版原件不可读取，当前保留第 02 版。',
  file_path_unsafe: '无法安全读取第 03 版原件，当前保留第 02 版。',
  file_version_stale: '第 03 版原件版本不匹配，当前保留第 02 版。',
  approval_stale: '第 03 版原件与本次审批不匹配，当前保留第 02 版。',
} as const;

interface HouyutingSyncLookup {
  approval(id: string): ApprovalRecord;
  operations: ReadonlyMap<string, OperationRecord>;
}

export function houyutingApprovalState(store: StateStore, task: DevelopmentTask) {
  return readHouyutingApprovalState(store, task);
}

function readHouyutingApprovalState(store: StateStore, task: DevelopmentTask, snapshot?: HouyutingSyncLookup) {
  const saved = task.houyuting, offered = saved?.approval, draft = saved?.draft;
  const row = offered ? snapshot ? snapshot.approval(offered.id) : store.approval(offered.id) : null;
  const op = row ? snapshot?.operations.get(row.operationId) ?? store.operation(row.operationId) : null;
  const current = row?.status === 'pending' && row.sessionId === task.sessionId
    && op?.status === 'waiting_approval' && op.risk === HOUYUTING_RISK && op.callKey === task.id
    && op.sessionId === task.sessionId && op.turnId === task.sourceTurnId
    && saved?.current.displayVersion === '02' && !saved.receipt && task.status === 'awaiting_acceptance'
    && draft?.displayVersion === '03' && draft.fileId === offered?.draft.fileId && draft.version === offered.draft.version
    && draft.artifactVersion === offered.draft.artifactVersion && draft.artifactVersion === task.artifactVersion
    && draft.targetRevision === offered.draft.targetRevision && draft.targetRevision === task.targetRevision
    && store.permissions.check('development', task.id, 'development:local');
  const eligibility = !current ? 'cancelled' : store.session(task.sessionId).archived ? 'held' : 'eligible';
  let blockedReason: keyof typeof DRAFT_BLOCKERS | undefined;
  if (eligibility === 'eligible' && draft) {
    try { assertHouyutingDraft(store, task, draft); }
    catch (error) {
      if (!(error instanceof AppError) || !Object.hasOwn(DRAFT_BLOCKERS, error.code)) throw error;
      blockedReason = error.code as keyof typeof DRAFT_BLOCKERS;
    }
  }
  return { row, op, eligibility: blockedReason ? 'cancelled' : eligibility, blockedReason } as const;
}

export function houyutingProjection(store: StateStore, task: DevelopmentTask) {
  return projectHouyuting(store, task);
}

function projectHouyuting(store: StateStore, task: DevelopmentTask, snapshot?: HouyutingSyncLookup) {
  const saved = task.houyuting;
  if (!saved || !task.sourceTurnId || !houyutingOrigin(store, task)) return undefined;
  const { row, op, eligibility, blockedReason } = readHouyutingApprovalState(store, task, snapshot);
  const pending = eligibility === 'eligible';
  const attention = { origin: 'server', attentionMode: 'background', threadId: task.sessionId } as const satisfies ApprovalAttention;
  const granted = Boolean(store.permissions.get('development:local').granted);
  const approval = row && saved.approval && {
    ...row, ...HOUYUTING.approval, ...attention, presentation: classifyApprovalPresentation(attention, task.sessionId),
    turnId: task.sourceTurnId, canApprove: pending, fileId: saved.approval.draft.fileId,
    fileVersion: saved.approval.draft.version, artifactVersion: saved.approval.draft.artifactVersion,
    ...(blockedReason ? { canDeny: true as const, blockedReason } : {}),
  };
  const draft = saved.draft, receipt = saved.receipt;
  const phase = receipt ? 'completed' : pending ? 'waiting_for_decision'
    : task.status === 'checking' ? 'checking' : task.status === 'working' ? task.threadId ? 'working' : 'accepted' : 'held';
  const progress = HOUYUTING.work.find((entry) => entry.phase === phase);
  const outcome = (blockedReason ? DRAFT_BLOCKERS[blockedReason] : null) ?? receipt?.message ?? (row?.status === 'denied' ? HOUYUTING.branches.denied.message
    : row?.status === 'expired' ? HOUYUTING.branches.expired.message
    : draft?.displayVersion === '04' ? HOUYUTING.branches.outdated.message
    : !granted ? HOUYUTING.branches.permissionRevoked.message : null);
  return {
    taskId: task.id, sessionId: task.sessionId, sourceTurnId: task.sourceTurnId, phase,
    line: outcome ?? progress?.line ?? task.summary, detail: progress && 'detail' in progress ? progress.detail : task.blocker,
    notice: HOUYUTING.notice, ready: pending ? HOUYUTING.conversation.ready : null,
    artifact: draft && { ...draft, sources: HOUYUTING.artifact.sources,
      previewUrl: `/v1/files/${draft.fileId}/preview?version=${draft.version}`,
      downloadUrl: `/v1/files/${draft.fileId}/download?version=${draft.version}` },
    approval, operation: op ? projectOperation(op, granted) : null, current: saved.current, currentDisplayVersion: saved.current.displayVersion,
    latestDraftDisplayVersion: draft?.displayVersion ?? null, executionCount: receipt ? 1 : 0, receipt,
  };
}

export function houyutingForTurn(store: StateStore, sessionId: string, id: string) {
  const row = store.db.prepare(`
    SELECT payload,status,version FROM development_tasks WHERE sessionId=? AND requestKey=? AND json_extract(payload,'$.sourceTurnId')=?
  `).get(sessionId, id, id) as { payload: string; status: DevelopmentTask['status']; version: string } | undefined;
  return row ? houyutingProjection(store, { ...JSON.parse(row.payload) as DevelopmentTask, status: row.status, version: row.version }) : undefined;
}

/** Batch reads inside the sync transaction, after its single expiry sweep. */
export function houyutingForSyncTurns(store: StateStore, sessionId: string, ids: readonly string[], operations: ReadonlyMap<string, OperationRecord>) {
  const rows = store.db.prepare(`
    SELECT d.requestKey,d.payload,d.status,d.version FROM json_each(?) picked
    CROSS JOIN development_tasks d ON d.sessionId=? AND d.requestKey=picked.value
    WHERE json_extract(d.payload,'$.sourceTurnId')=picked.value
  `).all(JSON.stringify(ids), sessionId) as { requestKey: string; payload: string; status: DevelopmentTask['status']; version: string }[];
  const tasks = new Map(rows.map((row) => [row.requestKey, { ...JSON.parse(row.payload) as DevelopmentTask, status: row.status, version: row.version }]));
  const offered = [...tasks.values()].flatMap((task) => task.houyuting?.approval ? [task.houyuting.approval.id] : []);
  const approvals = offered.length
    ? store.db.prepare('SELECT * FROM approvals WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(offered)) as unknown as ApprovalRecord[]
    : [];
  const byId = new Map(approvals.map((row) => [row.id, row]));
  const snapshot: HouyutingSyncLookup = { operations, approval(id) {
    const row = byId.get(id);
    if (!row) throw new AppError('approval_not_found', 404);
    return row;
  } };
  return new Map(ids.flatMap((id) => {
    const task = tasks.get(id);
    const projection = task ? projectHouyuting(store, task, snapshot) : undefined;
    return projection ? [[id, projection] as const] : [];
  }));
}
