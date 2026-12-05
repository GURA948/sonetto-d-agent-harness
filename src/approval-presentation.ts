import type { OperationRecord } from './state.js';

export type ApprovalAttention = {
  origin: 'local_hitl' | 'server';
  attentionMode: 'foreground' | 'background';
  threadId: string | null;
};

export function classifyApprovalPresentation(approval: ApprovalAttention, currentThread: string | null): 'blocking' | 'nonblocking' {
  if (approval.origin === 'local_hitl') return 'blocking';
  if (approval.attentionMode === 'background') return 'nonblocking';
  const thread = approval.threadId?.trim(), current = currentThread?.trim();
  return !thread || !current || thread === current ? 'blocking' : 'nonblocking';
}

/** The request's enforced policy floor, plus real execution evidence. */
export function projectOperation(operation: OperationRecord, granted: boolean) {
  const { risk, status } = operation;
  const permissionMode = !granted || status === 'blocked' || risk === 'forbidden' || risk === 'outside_workspace' ? 'deny' as const
    : risk === 'read' || risk === 'local_create' ? 'allow' as const : 'ask' as const;
  const phase = status === 'checking' || status === 'waiting_approval' ? 'requested' as const
    : status === 'running' ? 'running' as const : 'finished' as const;
  return { ...operation, permissionMode, phase,
    success: phase !== 'finished' || status === 'unknown' ? null : status === 'succeeded' };
}
