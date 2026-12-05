import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppConfig } from './config.js';
import { classifyCommand, RISK_TEXT, type CommandPolicy } from './command-policy.js';
import type { CommandExecutor, ExecutionResult } from './executor.js';
import { AppError } from './errors.js';
import { textRedactor } from './logger.js';
import { StateStore, type ApprovalRecord, type OperationStatus } from './state.js';
import { Workspace } from './workspace.js';

export const callKey = (id: string): string => createHash('sha256').update(id).digest('hex');
export interface CommandArgs { command: string; workdir?: string; timeoutMs?: number }
export interface CommandResult extends ExecutionResult { operationId: string; message: string }
export type Authorizer = (approval: ApprovalRecord) => Promise<boolean>;

export function parseCommandArgs(value: unknown): CommandArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_command');
  const args = value as Record<string, unknown>;
  if (Object.keys(args).some((key) => !['command', 'workdir', 'timeoutMs'].includes(key))
    || typeof args.command !== 'string' || !args.command.trim() || args.command.length > 8192 || args.command.includes('\0')
    || (args.workdir !== undefined && (typeof args.workdir !== 'string' || args.workdir.length > 1024 || args.workdir.includes('\0')))
    || (args.timeoutMs !== undefined && (typeof args.timeoutMs !== 'number' || !Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 1))) {
    throw new AppError('invalid_command');
  }
  return { command: args.command, ...(args.workdir !== undefined ? { workdir: args.workdir as string } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs as number } : {}) };
}

/** One gate shared by model tools and future executor/plugin adapters. */
export class CommandService {
  private readonly redact: (value: string) => string;
  constructor(private readonly config: Pick<AppConfig, 'workspaceDir' | 'commandTimeoutMs' | 'approvalTimeoutMs'>, readonly store: StateStore, private readonly executor: CommandExecutor, secrets: readonly string[] = []) {
    this.redact = textRedactor(secrets);
  }

  async waitForDecision(id: string, signal: AbortSignal): Promise<boolean> {
    try {
      while (!signal.aborted) {
        const row = this.store.approval(id);
        if (row.status !== 'pending') return row.status === 'approved';
        if (!this.store.commandApprovalCurrent(this.store.operation(row.operationId))) {
          this.store.atomic(() => {
            this.store.cancelApproval(id);
            if (this.store.operation(row.operationId).status === 'waiting_approval') this.store.setOperation(row.operationId, 'invalidated');
          });
          return false;
        }
        await delay(30, undefined, { signal });
      }
    } catch { /* Cancellation, storage failure or shutdown is never a grant. */ }
    this.store.cancelApproval(id);
    return false;
  }

  async execute(raw: unknown, sessionId: string, callId: string, signal: AbortSignal, authorize: Authorizer, contextCurrent = () => true): Promise<CommandResult> {
    const args = parseCommandArgs(raw);
    const workspace = await Workspace.open(this.config.workspaceDir);
    let cwd: string;
    let policy: CommandPolicy;
    try {
      cwd = await workspace.cwd(args.workdir);
      policy = await classifyCommand(args.command, workspace, cwd);
    } catch {
      const op = this.store.createOperation(sessionId, callKey(callId), 'outside_workspace');
      this.store.setOperation(op.id, 'blocked');
      return this.stopped(op.id, 'blocked', '工作目录不在允许范围内，未执行。');
    }
    const op = this.store.createOperation(sessionId, callKey(callId), policy.risk);
    const stop = (status: OperationStatus, message: string): CommandResult => {
      if (['checking', 'waiting_approval', 'running'].includes(this.store.operation(op.id).status)) this.store.setOperation(op.id, status);
      return this.stopped(op.id, status === 'cancelled' ? 'cancelled' : status === 'unknown' ? 'unknown' : 'blocked', message);
    };
    if (signal.aborted) return stop('cancelled', '操作已取消，未执行。');
    if (policy.level === 'blocked') return stop('blocked', RISK_TEXT[policy.risk]);
    if (this.redact(args.command) !== args.command) return stop('blocked', '命令可能包含凭据，已拦截，未执行。');
    let approval: ApprovalRecord | undefined;
    let dispatched = false;
    const contextChanged = '聊天资料已更新，本次命令未执行。请按当前对话重新交代。';
    try {
      this.store.permissions.assertTurn(op.turnId);
      this.store.permissions.assertScope('command:workspace');
      if (!this.executor.available()) return stop('blocked', '命令隔离不可用，未执行。请由维护方检查 Linux Landlock 支持。');
      const before = await workspace.snapshot();
      if (!contextCurrent()) return stop('invalidated', contextChanged);
      if (policy.level === 'approval') {
        approval = this.store.ask(op.id, this.config.approvalTimeoutMs);
        const permitted = await authorize(approval);
        const current = this.store.approval(approval.id);
        if (!permitted || current.status !== 'approved' || signal.aborted) {
          this.store.cancelApproval(approval.id);
          if (this.store.operation(op.id).status === 'invalidated') return stop('invalidated', '原审批已失效，未执行。');
          return stop(current.status === 'expired' ? 'expired' : current.status === 'denied' ? 'denied' : 'cancelled',
            current.status === 'expired' ? '等待确认已超时，未执行。' : '没有获得本次操作的确认，未执行。');
        }
        if (before !== await workspace.snapshot() || cwd !== await workspace.cwd(args.workdir)) {
          this.store.cancelApproval(approval.id);
          return stop('invalidated', '确认期间文件或目录发生变化，原确认已失效，未执行。');
        }
      }
      if (signal.aborted) return stop('cancelled', '操作已取消，未执行。');
      await workspace.cwd(args.workdir);
      if (this.store.turn(op.turnId).status !== 'running') return stop('cancelled', '工作已停止，未执行后续命令。');
      try { this.store.life.assertCurrent(op.turnId); }
      catch {
        if (approval) this.store.cancelApproval(approval.id);
        return stop('invalidated', '记忆已更新，本次命令未执行。请先重新读取记忆，再按新内容继续。');
      }
      if (!contextCurrent()) {
        if (approval) this.store.cancelApproval(approval.id);
        return stop('invalidated', contextChanged);
      }
      this.store.permissions.assertTurn(op.turnId);
      this.store.permissions.assertScope('command:workspace');
      const started = this.store.atomic(() => {
        const current = this.store.operation(op.id);
        if (signal.aborted || this.store.turn(op.turnId).status !== 'running' ||
          current.status !== (approval ? 'waiting_approval' : 'checking') || !contextCurrent()) return false;
        this.store.permissions.assertTurn(op.turnId);
        this.store.permissions.assertScope('command:workspace');
        this.store.life.assertCurrent(op.turnId);
        if (approval && !this.store.consume(approval.id)) return false;
        this.store.setOperation(op.id, 'running');
        return true;
      });
      if (!started) {
        const expired = approval && this.store.approval(approval.id).status === 'expired';
        if (approval && !expired) this.store.cancelApproval(approval.id);
        return expired ? stop('expired', '确认已过期，未执行。') : stop('invalidated', '原审批或操作已失效，未执行。');
      }
      dispatched = true;
      const result = await this.executor.execute({ command: args.command, cwd, workspaceRoot: workspace.root,
        timeoutMs: Math.min(args.timeoutMs ?? this.config.commandTimeoutMs, this.config.commandTimeoutMs),
        allowOverwrite: policy.level === 'approval', signal });
      try {
        this.store.permissions.assertTurn(op.turnId);
        this.store.life.assertCurrent(op.turnId);
        if (!contextCurrent()) throw new AppError('conversation_changed', 409);
      }
      catch { return stop('unknown', '授权或记忆已更新，已停止后续操作与结果发布；本次在途影响仍需核对，不会自动重跑。'); }
      if (this.store.turn(op.turnId).status !== 'running') return this.stopped(op.id, 'cancelled', '工作已停止，迟到结果不改变取消状态；已有文件改动需核对。');
      this.store.setOperation(op.id, result.status);
      return { ...result, operationId: op.id, stdout: this.redact(result.stdout), stderr: this.redact(result.stderr),
        message: result.status === 'succeeded' ? '命令已执行完成，请根据输出核对结果。'
          : result.status === 'timed_out' ? '命令超时，已停止；已经发生的文件改动需要核对。'
          : result.status === 'cancelled' ? '命令已停止；已经发生的文件改动需要核对。'
          : result.status === 'blocked' ? '命令隔离失败，未执行。' : '命令未成功，请查看退出状态和输出。' };
    } catch {
      if (approval) this.store.cancelApproval(approval.id);
      return stop(dispatched ? 'unknown' : 'blocked', dispatched
        ? '执行连接中断，结果需要核对；不会自动重跑。'
        : '无法核对权限或工作目录，未执行后续命令。');
    }
  }

  private stopped(operationId: string, status: ExecutionResult['status'], message: string): CommandResult {
    return { operationId, status, message, stdout: '', stderr: '', exitCode: null, truncated: false };
  }
}
