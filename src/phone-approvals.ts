import { setTimeout as delay } from 'node:timers/promises';
import { callKey } from './command-service.js';
import { ApprovalNotifications } from './approval-notifications.js';
import type { ScopedPhoneWrites } from './device/scoped-phone-writes.js';
import { AppError } from './errors.js';
import { PhoneBridge, PhoneError, type PhoneNodeOperation } from './phone-bridge.js';
import { createPhoneWriteApprovalAuthority, PHONE_SCREEN_OBSERVATION_MAX_AGE_MS, validPhoneInputText } from './phone-authorization.js';
import { isPhoneDisplayAction, parsePhoneDisplayRequest, type PhoneDisplayCreate, type PhoneDisplayRequest } from './phone-display.js';
import { PHONE_TOOL_READ_ACTIONS } from './phone-tools.js';
import type { StateStore, OperationStatus } from './state.js';

export const PHONE_APPROVAL_RISK = 'phone_guarded_click';
type Prepared = ReturnType<PhoneBridge['prepareGuardedAction']> | ReturnType<PhoneBridge['prepareDisplay']>;
type Pending = { prepare: () => Prepared; prepared: Prepared };
type Owner = { sessionId: string; turnId: string };
type ResolveOwner = () => Owner;
type ScopedExecute = Awaited<ReturnType<ScopedPhoneWrites['prepare']>>['execute'];

export function describePhoneApproval(preview: Prepared['preview']): { target: string; consequence: string } {
  const device = `${preview.device || '已连接手机'}（设备 ${preview.installationId}）`;
  if ('details' in preview) {
    const target = 'width' in preview.details
      ? `在 ${device} 创建 ${preview.details.width}×${preview.details.height}、${preview.details.densityDpi} DPI 的虚拟屏`
      : 'packageName' in preview.details
        ? `在 ${device} 的虚拟屏 ${preview.details.displayId} 启动 ${preview.details.packageName}`
        : `释放 ${device} 的虚拟屏 ${preview.details.displayId}`;
    return { target, consequence: '只执行这一次虚拟屏操作。设备、任务或显示实例变化后需要重新确认。' };
  }
  const location = `在 ${device} 的虚拟屏 ${preview.displayId} 上的 ${preview.packageName} 中`;
  if (preview.operation.kind === 'text' && preview.password) return {
    target: `${location}，替换密码输入框内容（${preview.operation.text.length} 个 UTF-16 单元），位置 ${preview.bounds.join(', ')}`,
    consequence: '会替换密码输入框的全部内容，只执行一次。设备、任务或画面变化后需要重新确认。',
  };
  if (preview.operation.kind === 'text') return {
    target: `${location}，将“${preview.label}”的内容替换为 ${JSON.stringify(preview.operation.text)}，位置 ${preview.bounds.join(', ')}`,
    consequence: '会替换这个输入框的全部内容，只执行一次。设备、任务或画面变化后需要重新确认。',
  };
  const action = preview.operation.kind === 'scroll'
    ? (preview.operation.direction === 'forward' ? '向前滚动' : '向后滚动')
    : '点按';
  return { target: `${location}，对“${preview.label}”${action}，位置 ${preview.bounds.join(', ')}`,
    consequence: '只执行这一次操作；设备或画面变化后需要重新确认。' };
}

/** An owner decision is the only path from a proposed phone write to an internal proof. */
export class PhoneApprovals {
  private readonly pending = new Map<string, Pending>();
  private readonly scopedCalls = new Set<string>();
  private readonly stopping = new AbortController();
  constructor(private readonly store: StateStore, private readonly bridge: PhoneBridge | undefined,
    private readonly authority: ReturnType<typeof createPhoneWriteApprovalAuthority>, private readonly timeZone: string,
    private readonly scoped?: ScopedPhoneWrites) {}

  preview(operationId: string): Prepared['preview'] | undefined {
    const entry = this.pending.get(operationId);
    if (!entry || this.stopping.signal.aborted) return;
    try {
      const current = entry.prepare();
      if (JSON.stringify(current) !== JSON.stringify(entry.prepared)) return;
      return current.preview;
    } catch { return; }
  }

  close(): void { this.stopping.abort(); }

  private legacyBridge(): PhoneBridge {
    if (!this.bridge) throw new AppError('phone_action_unavailable', 409);
    return this.bridge;
  }

  async requestSelectedDisplay(runtimeId: string, callId: string, installationId: string, request: PhoneDisplayCreate, signal: AbortSignal) {
    if (!this.scoped) throw new AppError('phone_action_unavailable', 409);
    const resolve = () => this.owner(runtimeId);
    const owner = resolve();
    const lifetime = AbortSignal.any([signal, this.stopping.signal]);
    this.assertOwner(resolve, owner);
    const call = callKey(callId);
    const key = JSON.stringify([owner.turnId, call]);
    if (this.scopedCalls.has(key) || this.store.db.prepare('SELECT 1 FROM operations WHERE turnId=? AND callKey=?').get(owner.turnId, call)) {
      throw new AppError('operation_replayed', 409);
    }
    this.scopedCalls.add(key);
    try {
      const plan = await this.scoped.prepare(installationId, owner, request, lifetime);
      this.assertOwner(resolve, owner);
      return await this.propose(owner, callId, lifetime, operationId => {
        this.assertOwner(resolve, owner);
        return plan.prepare(operationId);
      }, plan.execute);
    } finally { this.scopedCalls.delete(key); }
  }

  async request(runtimeId: string, callId: string, observationId: string, index: number, signal: AbortSignal,
    operation: PhoneNodeOperation = { kind: 'click' }, expectedDisplayId?: number): Promise<unknown> {
    return this.requestNode(() => this.owner(runtimeId), callId, observationId, index, signal, operation, expectedDisplayId);
  }

  private requestNode(resolve: ResolveOwner, callId: string, observationId: string, index: number, signal: AbortSignal,
    operation: PhoneNodeOperation, expectedDisplayId?: number): Promise<unknown> {
    const owner = resolve();
    const bridge = this.legacyBridge();
    return this.propose(owner, callId, signal, () => {
      this.assertOwner(resolve, owner);
      const prepared = bridge.prepareGuardedAction(observationId, index, operation);
      if (expectedDisplayId !== undefined && prepared.preview.displayId !== expectedDisplayId) throw new AppError('phone_observation_stale', 409);
      bridge.taskDisplay(owner.turnId, prepared.preview.displayId, prepared.preview.packageName);
      return prepared;
    });
  }

  async requestDisplay(runtimeId: string, callId: string, request: PhoneDisplayRequest, signal: AbortSignal): Promise<unknown> {
    return this.requestScopedDisplay(() => this.owner(runtimeId), callId, request, signal);
  }

  private async requestScopedDisplay(resolve: ResolveOwner, callId: string, request: PhoneDisplayRequest, signal: AbortSignal): Promise<unknown> {
    const owner = resolve();
    if (signal.aborted || this.stopping.signal.aborted) throw new AppError('phone_cancelled', 409);
    const bridge = this.legacyBridge();
    await bridge.execute('display.status', {}, 5_000, undefined, AbortSignal.any([signal, this.stopping.signal]),
      () => this.assertOwner(resolve, owner));
    this.assertOwner(resolve, owner);
    const expiry = Date.now() + PHONE_SCREEN_OBSERVATION_MAX_AGE_MS;
    return this.propose(owner, callId, signal, id => {
      this.assertOwner(resolve, owner);
      return bridge.prepareDisplay(request, owner.turnId, id, expiry);
    });
  }

  project(resolve: ResolveOwner, value: Record<string, unknown>, signal: AbortSignal) {
    const { id, action, timeoutMs, params: raw } = value;
    if (Object.keys(value).some(key => !['worker', 'id', 'action', 'params', 'timeoutMs'].includes(key)) ||
        typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
        typeof action !== 'string' || (timeoutMs !== undefined && !Number.isSafeInteger(timeoutMs)) ||
        (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw)))) throw new AppError('invalid_phone_request');
    const params = (raw ?? {}) as Record<string, unknown>;
    if (isPhoneDisplayAction(action)) return this.requestScopedDisplay(resolve, id, parsePhoneDisplayRequest(action, params), signal);
    if (action === 'input.guarded_node_click' || action === 'input.guarded_node_scroll' || action === 'input.guarded_node_text') {
      const { observationId, index, displayId, direction, text } = params;
      const expectedFields = action === 'input.guarded_node_click' ? 3 : 4;
      if (Object.keys(params).length !== expectedFields ||
          typeof observationId !== 'string' || !/^[0-9a-f-]{36}$/.test(observationId) ||
          typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 ||
          typeof displayId !== 'number' || !Number.isSafeInteger(displayId) || displayId <= 0) throw new AppError('invalid_phone_request');
      let operation: PhoneNodeOperation;
      if (action === 'input.guarded_node_click') operation = { kind: 'click' };
      else if (action === 'input.guarded_node_scroll' && (direction === 'forward' || direction === 'backward'))
        operation = { kind: 'scroll', direction };
      else if (action === 'input.guarded_node_text' && validPhoneInputText(text)) operation = { kind: 'text', text };
      else throw new AppError('invalid_phone_request');
      return this.requestNode(resolve, id, observationId, index, signal, operation, displayId);
    }
    if (action === 'screen.screenshot' || !(PHONE_TOOL_READ_ACTIONS as readonly string[]).includes(action))
      throw new AppError('invalid_phone_request');
    return this.readScoped(resolve, action, params, typeof timeoutMs === 'number' ? Math.min(60_000, Math.max(500, timeoutMs)) : 20_000, signal);
  }

  read(runtimeId: string, action: string, params: Record<string, unknown>, timeoutMs: number, signal: AbortSignal) {
    return this.readScoped(() => this.owner(runtimeId), action, params, timeoutMs, signal);
  }

  private readScoped(resolve: ResolveOwner, action: string, params: Record<string, unknown>, timeoutMs: number, signal: AbortSignal) {
    const bridge = this.legacyBridge();
    const owner = resolve();
    this.assertOwner(resolve, owner);
    const bounded = ['screen.read', 'screen.ocr', 'screen.screenshot', 'wait.for'].includes(action);
    let input = params;
    if (bounded) {
      if (params.displayId !== undefined && (typeof params.displayId !== 'number' || !Number.isSafeInteger(params.displayId)))
        throw new AppError('invalid_phone_request');
      input = { ...params, displayId: bridge.taskDisplay(owner.turnId, params.displayId as number | undefined) };
    }
    return bridge.execute(action, input, timeoutMs, undefined, AbortSignal.any([signal, this.stopping.signal]), () => {
      this.assertOwner(resolve, owner);
      if (bounded) bridge.taskDisplay(owner.turnId, Number(input.displayId));
      return true;
    }, action === 'screen.read' ? owner.turnId : undefined);
  }

  private assertOwner(resolve: ResolveOwner, owner: Owner): true {
    const current = resolve();
    if (current.sessionId !== owner.sessionId || current.turnId !== owner.turnId) throw new AppError('phone_context_stale', 409);
    this.store.permissions.assertTurn(owner.turnId);
    this.store.life.assertCurrent(owner.turnId);
    return true;
  }

  private owner(runtimeId: string) {
    const bound = this.store.runtimeConversation(runtimeId);
    const turn = bound && this.store.activeTurn(bound.sessionId);
    if (!bound || !turn || turn.status !== 'running' || bound.contextVersion !== this.store.life.contextVersion()) {
      throw new AppError('phone_context_stale', 409);
    }
    return { sessionId: bound.sessionId, turnId: turn.id };
  }

  private async propose(owner: Owner, callId: string, signal: AbortSignal,
    prepareFor: (operationId: string) => Prepared, executeScoped?: ScopedExecute): Promise<unknown> {
    if (signal.aborted || this.stopping.signal.aborted) throw new AppError('phone_cancelled', 409);
    const op = this.store.createOperation(owner.sessionId, callKey(callId), PHONE_APPROVAL_RISK);
    const stop = (status: OperationStatus) => {
      const current = this.store.operation(op.id);
      if (['checking', 'waiting_approval', 'running'].includes(current.status)) this.store.setOperation(op.id, status);
    };
    let approvalId: string | undefined;
    try {
      if (op.turnId !== owner.turnId || !this.store.phoneApprovalCurrent({ ...op, status: 'waiting_approval' })) throw new AppError('phone_context_stale', 409);
      const prepare = () => prepareFor(op.id);
      const prepared = prepare();
      this.pending.set(op.id, { prepare, prepared });
      const expiry = (prepared.intent.target.observation ?? prepared.intent.target.lifecycle)!.expiresAt;
      const approval = this.store.atomic(() => {
        const approval = this.store.ask(op.id, Math.max(1, expiry - Date.now()));
        new ApprovalNotifications(this.store).enqueuePhone(approval, op.turnId, this.timeZone);
        return approval;
      });
      approvalId = approval.id;
      const waitSignal = AbortSignal.any([signal, this.stopping.signal]);
      while (true) {
        if (waitSignal.aborted) throw new AppError('phone_cancelled', 409);
        const row = this.store.approval(approval.id);
        if (row.status === 'denied') throw new AppError('phone_approval_denied', 409);
        if (row.status !== 'pending' && row.status !== 'approved') throw new AppError('phone_approval_stale', 409);
        if (!this.store.phoneApprovalCurrent(this.store.operation(op.id)) || !this.preview(op.id)) throw new AppError('phone_approval_stale', 409);
        if (row.status === 'approved') break;
        await delay(30, undefined, { signal: waitSignal });
      }
      const { intent } = prepared;
      const proof = this.authority.approveConfirmed(intent);
      if (!proof) throw new AppError('phone_approval_stale', 409);
      const start = (enlist?: () => void) => {
        const started = this.store.atomic(() => {
          if (waitSignal.aborted || !this.preview(op.id) || !this.store.consume(approval.id)) return false;
          enlist?.();
          this.store.setOperation(op.id, 'running');
          return true;
        });
        if (!started) throw new AppError('phone_approval_stale', 409);
      };
      if (executeScoped && 'request' in prepared) {
        const result = await executeScoped(prepared, proof, waitSignal, start);
        return { operationId: op.id, result, message: '已收到该合成安装的虚拟屏创建回执。' };
      }
      start();
      const bridge = this.legacyBridge();
      const current = () => this.store.phoneDispatchCurrent(this.store.operation(op.id)) && this.preview(op.id) !== undefined;
      const result = 'request' in prepared ? await bridge.executeDisplay(prepared, proof, waitSignal, current)
        : await bridge.execute(intent.action, intent.params, intent.timeoutMs, proof, waitSignal,
          () => {
            if (!current()) return false;
            bridge.taskDisplay(owner.turnId, Number(intent.params.displayId), prepared.preview.packageName);
            return true;
          });
      stop('succeeded');
      return { operationId: op.id, result, message: '手机系统已接受操作请求；应用内结果需重新读屏核对。' };
    } catch (error) {
      if (approvalId) this.store.cancelApproval(approvalId);
      stop(error instanceof PhoneError && error.outcome === 'result_unknown' ? 'unknown' :
        error instanceof AppError && error.code === 'phone_approval_denied' ? 'denied' :
        signal.aborted || this.stopping.signal.aborted ? 'cancelled' : 'invalidated');
      throw error;
    } finally {
      this.pending.delete(op.id);
    }
  }
}
