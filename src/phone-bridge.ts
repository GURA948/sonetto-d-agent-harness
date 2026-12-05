import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { createLogger, type Logger } from './logger.js';
import { denyPhoneWrites, validPhoneInputText, type PhoneWriteAuthorizer, type PhoneWriteIntent } from './phone-authorization.js';
import { createdPhoneDisplay, opaqueDisplayKey, positiveDisplay } from './phone-display.js';
import type { PendingPhoneWrite, PhoneWriteJournal } from './phone-write-journal.js';
import type { PhoneDisplayRequest } from './phone-display.js';
import type { PhoneInstallationVerifier } from './phone-installations.js';
import { registerUpgradeRoute } from './service-lifecycle.js';

const MAX_MESSAGE_BYTES = 8_000_000;
const HEARTBEAT_MS = 30_000;
const DEAD_AFTER_MS = 100_000;
// Device commands not explicitly read-only must not proceed after an uncertain write.
const OBSERVATION_ACTIONS = new Set([
  'screen.read', 'screen.screenshot', 'screen.ocr', 'wait.for', 'app.list',
  'shell.probe', 'display.status',
]);
const PAUSED_ALLOWED = new Set([...OBSERVATION_ACTIONS, 'control.localResume']);
const GUARDED_CLICK = 'input.guarded_node_click';
const GUARDED_TEXT = 'input.guarded_node_text';
const PERSONAL_OBSERVATION = 'screen.virtual.observation.v2';
export type PhoneNodeOperation =
  | { kind: 'click' }
  | { kind: 'scroll'; direction: 'forward' | 'backward' }
  | { kind: 'text'; text: string };
const notDispatched = (code: string, message: string) => new PhoneError(code, message, 'not_dispatched');
const resultUnknown = (message: string) => new PhoneError('phone_result_unknown', message, 'result_unknown');

type DisplayScope = { taskId: string; connectionId: string; displayId: number; instanceId: string; sessionId: string; packageName?: string };
type DisplayStatus = { active: false } | { active: true; displayId: number; instanceId: string };
type DisplayPreview = { device: string; installationId: string; action: PhoneDisplayRequest['action']; details: PhoneDisplayRequest['params'] };
export type PhoneDisplayProposal = { request: PhoneDisplayRequest; intent: PhoneWriteIntent; preview: DisplayPreview };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export interface PhoneDeviceInfo {
  model?: string;
  manufacturer?: string;
  brand?: string;
  android?: number;
  release?: string;
  harmony?: string;
  deviceId?: string;
  appVersion?: string;
}

export interface PhoneStatus {
  online: boolean;
  device?: PhoneDeviceInfo;
  capabilities?: string[];
  connectedAt?: string;
  lastSeenAt?: string;
  pending: number;
  stateUnknown?: boolean;
  writeReconciliation?: PendingPhoneWrite;
  paused?: boolean;
  handoffRequired?: boolean;
  handoffReason?: string;
}

export class PhoneError extends Error {
  override name = 'PhoneError';
  constructor(readonly code: string, message?: string, readonly outcome?: 'not_dispatched' | 'result_unknown') {
    super(message ?? code);
  }
}

type ResultCheck = (value: unknown) => boolean;
interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  action: string;
  displayId: number;
  checkResult: ResultCheck | undefined;
}

/** One live reverse WebSocket from the phone bridge app. */
class PhoneConnection {
  device: PhoneDeviceInfo = {};
  capabilities: string[] = [];
  readonly connectedAt = new Date();
  readonly connectionId = randomUUID();
  unknownWriteId: string | undefined;
  unknownWriteDisplayId: number | undefined;
  stateUnknown = false;
  private awaitingLateWrite: { id: string; checkResult: ResultCheck | undefined } | undefined;
  onUnknownWrite: () => void = () => undefined;

  get canReconcileByReading(): boolean {
    return this.stateUnknown && this.awaitingLateWrite === undefined;
  }

  onText: (text: string) => void = () => undefined;
  onClose: () => void = () => undefined;

  private readonly pending = new Map<string, PendingCommand>();
  private alive = true;
  private lastPong = Date.now();
  private lastSeen = Date.now();
  private readonly heartbeat: NodeJS.Timeout;

  constructor(private readonly socket: WebSocket, readonly installationId: string | undefined) {
    // ws joins fragments and validates text. Keep binary messages out of the JSON protocol.
    socket.on('message', (data, isBinary) => {
      if (!this.alive) return;
      this.lastSeen = Date.now();
      if (!isBinary) this.onText((data as Buffer).toString('utf8'));
    });
    socket.on('ping', () => { if (this.alive) this.lastSeen = Date.now(); });
    socket.on('pong', () => {
      if (!this.alive) return;
      this.lastPong = this.lastSeen = Date.now();
    });
    socket.on('error', () => this.retire());
    socket.on('close', () => this.retire());
    this.heartbeat = setInterval(() => {
      if (!this.isOpen()) return;
      if (Date.now() - this.lastPong > DEAD_AFTER_MS) {
        this.destroy();
        return;
      }
      socket.ping(undefined, false, (error) => { if (error) this.destroy(); });
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  isOpen(): boolean {
    return this.alive && this.socket.readyState === WebSocket.OPEN;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get lastSeenAt(): Date {
    return new Date(this.lastSeen);
  }

  sendText(text: string): void {
    if (!this.isOpen()) throw new PhoneError('phone_offline', '连接已断开');
    this.socket.send(text, (error) => { if (error) this.destroy(); });
  }

  command(id: string, action: string, params: Record<string, unknown>, timeoutMs: number,
    beforeSend?: () => void, checkResult?: ResultCheck): Promise<unknown> {
    if (!this.isOpen()) return Promise.reject(notDispatched('phone_offline', '手机未连接，命令未下发'));
    let text: string;
    try {
      text = JSON.stringify({ type: 'command', id, action, params, timeoutMs });
    } catch {
      return Promise.reject(notDispatched('invalid_phone_request', '手机命令无法编码，未下发'));
    }
    beforeSend?.();
    const displayId = typeof params.displayId === 'number' ? params.displayId : 0;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.missingResult(id, action, displayId, '等待手机回执超时', checkResult));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, action, displayId, checkResult });
      try {
        this.sendText(text);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(this.missingResult(id, action, displayId, '发送中断', checkResult));
      }
    });
  }

  private missingResult(id: string, action: string, displayId: number, reason: string, checkResult?: ResultCheck): PhoneError {
    if (OBSERVATION_ACTIONS.has(action)) return resultUnknown(reason + '，未收到读操作结果');
    this.stateUnknown = true;
    this.unknownWriteId = id;
    this.awaitingLateWrite = { id, checkResult };
    this.unknownWriteDisplayId = displayId;
    this.onUnknownWrite();
    return resultUnknown(reason + '，手机可能已经执行；不要重试，等待核对');
  }

  resolveResult(id: string, ok: boolean, data: unknown, error: Record<string, unknown> | undefined): void {
    const entry = this.pending.get(id);
    if (!entry) {
      // A matching late success is evidence of completion, not of the current screen.
      // An error may have left partial effects; without a device contract do not unlock.
      const late = this.awaitingLateWrite;
      if (ok && id === late?.id && (!late.checkResult || late.checkResult(data))) this.awaitingLateWrite = undefined;
      return;
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (ok) {
      if (entry.checkResult && !entry.checkResult(data)) {
        entry.reject(this.missingResult(id, entry.action, entry.displayId, '无法核对手机回执', entry.checkResult));
      } else entry.resolve(data);
      return;
    }
    const code = typeof error?.code === 'string' ? error.code : 'command_failed';
    const message = typeof error?.message === 'string' ? error.message : code;
    if (!OBSERVATION_ACTIONS.has(entry.action)) {
      // No verified device contract guarantees that a failed write had no effects.
      this.missingResult(id, entry.action, entry.displayId, '手机返回操作失败，是否部分执行不明', entry.checkResult);
      entry.reject(resultUnknown('手机返回操作失败，是否部分执行不明；不要重试，等待人工核对'));
      return;
    }
    entry.reject(new PhoneError(code, message));
  }

  close(reason: string): void {
    if (!this.alive) return;
    // Retire pending commands before replacing the connection; the socket can
    // complete its standards-compliant closing handshake independently.
    this.retire();
    this.socket.close(1000, reason);
  }

  private destroy(): void {
    if (!this.alive) return;
    this.retire();
    this.socket.terminate();
  }

  private retire(): void {
    if (!this.alive) return;
    this.alive = false;
    clearInterval(this.heartbeat);
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(this.missingResult(id, entry.action, entry.displayId, '手机连接断开', entry.checkResult));
    }
    this.pending.clear();
    this.onClose();
  }
}

/**
 * 手机桥接服务端：接受手机主动发起的反向 WebSocket，把命令串行下发并收集结果。
 */
export class PhoneBridge {
  private connection: PhoneConnection | undefined;
  private generation = 0;
  private lastSeenAt: Date | undefined;
  private readonly queue = new Set<() => Promise<void>>();
  private dispatching = false;
  private stateUnknown = false;
  private paused = false;
  private pauseEpoch = 0;
  private writeEpoch = 0;
  private handoffRequired = false;
  private handoffReason = '';
  private displayScope: DisplayScope | undefined;
  private displaySeen: { id: string; connectionId: string; expiresAt: number; status: DisplayStatus } | undefined;
  private observation: { id: string; snapshotId: string; installationId: string; connectionId: string;
    expiresAt: number; displayId: number; packageName: string; nodes: Record<string, unknown>[]; model: string;
    snapshotVersion: 1 | 2; width: number; height: number } | undefined;
  private readonly logger: Logger = createLogger();
  private stopping: Promise<void> | undefined;
  private detachUpgrade: (() => void) | undefined;
  private readonly websocket = new WebSocketServer({
    noServer: true,
    clientTracking: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    handleProtocols: () => false,
  });

  constructor(
    private readonly token: string | undefined,
    _dataDir: string,
    private readonly options: { journal?: PhoneWriteJournal; authorizer?: PhoneWriteAuthorizer; installations?: PhoneInstallationVerifier } = {},
  ) {
    this.stateUnknown = Boolean(options.journal?.pending());
  }

  attach(server: Server): void {
    this.detachUpgrade = registerUpgradeRoute(server, '/phone/ws', (request, socket, head) => {
      if (this.stopping) socket.destroy();
      else this.handleUpgrade(request, socket, head);
    }, true);
  }

  close(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.detachUpgrade?.();
    this.stopping = new Promise<void>((resolve) => {
      const clients = this.websocket.clients;
      const deadline = setTimeout(() => {
        for (const client of clients) client.terminate();
      }, 500);
      this.websocket.close(() => {
        clearTimeout(deadline);
        resolve();
      });
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN) client.close(1001, 'server shutdown');
      }
    });
    return this.stopping;
  }

  status(): PhoneStatus {
    const connection = this.connection;
    const lastSeen = connection?.lastSeenAt ?? this.lastSeenAt;
    const writeReconciliation = this.options.journal?.pending();
    return {
      online: Boolean(connection?.isOpen()),
      ...(connection ? { device: connection.device, capabilities: connection.capabilities, connectedAt: connection.connectedAt.toISOString() } : {}),
      ...(lastSeen ? { lastSeenAt: lastSeen.toISOString() } : {}),
      pending: connection?.pendingCount ?? 0,
      stateUnknown: Boolean(this.stateUnknown || connection?.stateUnknown),
      ...(writeReconciliation ? { writeReconciliation } : {}),
      paused: this.paused,
      handoffRequired: this.handoffRequired,
      ...(this.handoffReason ? { handoffReason: this.handoffReason } : {}),
    };
  }

  /** 暂停后只允许读屏/截图/wait，所有会改变手机状态的动作都会被 phone_paused 挡住。 */
  pause(): { paused: boolean } {
    if (!this.paused) this.pauseEpoch++;
    this.observation = undefined;
    this.displaySeen = undefined;
    this.paused = true;
    this.logger.info('phone.paused');
    return { paused: true };
  }

  resume(): { paused: boolean } {
    this.paused = false;
    this.logger.info('phone.resumed');
    return { paused: false };
  }

  taskDisplay(taskId: string, displayId?: number, packageName?: string): number {
    const scope = this.displayScope;
    if (!scope || scope.taskId !== taskId || (displayId !== undefined && scope.displayId !== displayId) ||
        (packageName !== undefined && scope.packageName !== packageName) || !this.connection?.isOpen() ||
        this.connection.connectionId !== scope.connectionId || !this.connection.installationId ||
        !this.options.installations?.isActive(this.connection.installationId)) {
      throw notDispatched('phone_display_scope_mismatch', '此任务没有对应的虚拟屏或应用，请核对当前设备状态');
    }
    return scope.displayId;
  }

  prepareDisplay(request: PhoneDisplayRequest, taskId: string, id: string, expiresAt: number): PhoneDisplayProposal {
    this.assertWriteReady(request.action);
    const active = this.connection, seen = this.displaySeen;
    if (!active?.isOpen() || !active.installationId || !this.options.installations?.isActive(active.installationId) ||
        !active.capabilities.includes(request.action) || this.paused ||
        !seen || seen.connectionId !== active.connectionId || seen.expiresAt <= Date.now() || expiresAt <= Date.now()) {
      throw notDispatched('phone_display_stale', '虚拟屏状态已失效，请重新读取');
    }
    const { status } = seen;
    let instanceId: string | undefined;
    let params: Record<string, unknown> = request.params;
    if (request.action === 'display.create') {
      if (status.active || this.displayScope) throw notDispatched('virtual_display_already_created', '手机已有虚拟屏，请先核对或处理原任务');
    } else {
      this.taskDisplay(taskId, request.params.displayId);
      const scope = this.displayScope!;
      if (!status.active || status.displayId !== scope.displayId || status.instanceId !== scope.instanceId) {
        throw notDispatched('phone_display_stale', '该虚拟屏已被释放或替换');
      }
      instanceId = scope.instanceId;
      params = { ...params, sessionId: scope.sessionId };
    }
    const device = typeof active.device.model === 'string' ? active.device.model.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100) : '';
    return { request, intent: { action: request.action, params, timeoutMs: 20_000,
      target: { connectionId: active.connectionId, installationId: active.installationId,
        lifecycle: { id, taskId, statusId: seen.id, ...(instanceId ? { instanceId } : {}), expiresAt } } },
      preview: { device, installationId: active.installationId, action: request.action, details: request.params } };
  }

  private captureDisplayStatus(active: PhoneConnection, value: unknown): void {
    const prior = this.displaySeen;
    this.displaySeen = undefined;
    if (this.connection !== active || !active.isOpen() || !active.installationId ||
        !this.options.installations?.isActive(active.installationId)) return;
    const data = record(record(value)?.virtualDisplay);
    let status: DisplayStatus;
    if (data?.active === false && data.displayId === null) status = { active: false };
    else if (data?.active === true && positiveDisplay(data.displayId) && opaqueDisplayKey(data.displayInstanceId)) {
      status = { active: true, displayId: data.displayId, instanceId: data.displayInstanceId };
    } else return;
    const scope = this.displayScope;
    if (scope && (!status.active || scope.displayId !== status.displayId || scope.instanceId !== status.instanceId)) this.displayScope = undefined;
    const same = prior?.connectionId === active.connectionId && prior.expiresAt > Date.now() &&
      JSON.stringify(prior.status) === JSON.stringify(status);
    this.displaySeen = { id: same ? prior.id : randomUUID(), connectionId: active.connectionId, status, expiresAt: Date.now() + 120_000 };
  }

  private validateDisplayReceipt(active: PhoneConnection, proposal: PhoneDisplayProposal, value: unknown) {
    const data = record(value), request = proposal.request, scope = this.displayScope;
    if (this.connection === active && data && positiveDisplay(data.displayId)) {
      const created = request.action === 'display.create' ? createdPhoneDisplay(data) : undefined;
      if (created) {
        return { scope: { taskId: proposal.intent.target.lifecycle!.taskId, connectionId: active.connectionId,
          displayId: created.result.displayId, instanceId: created.result.displayInstanceId, sessionId: created.sessionId },
          result: created.result };
      }
      if (scope && request.action !== 'display.create' && data.displayId === scope.displayId) {
        if (request.action === 'display.launch' && data.ok === true && data.sessionId === scope.sessionId && data.packageName === request.params.packageName) {
          return { scope: { ...scope, packageName: request.params.packageName },
            result: { ok: true, displayId: data.displayId, packageName: data.packageName } };
        }
        if (request.action === 'display.release' && data.destroyed === true) {
          return { scope: undefined, result: { destroyed: true, displayId: data.displayId } };
        }
      }
    }
    this.stateUnknown = true;
    this.writeEpoch++;
    throw resultUnknown('虚拟屏回执无法核对，请保持停手并检查设备');
  }

  /** The proposal is derived entirely from the last authenticated phone read, never a caller-supplied label. */
  prepareGuardedClick(observationId: string, index: number): { intent: PhoneWriteIntent; preview: {
    device: string; installationId: string; displayId: number; packageName: string; label: string; bounds: number[];
  } } {
    return this.prepareGuardedAction(observationId, index, { kind: 'click' });
  }

  prepareGuardedAction(observationId: string, index: number, operation: PhoneNodeOperation): { intent: PhoneWriteIntent; preview: {
    device: string; installationId: string; displayId: number; packageName: string; label: string; bounds: number[];
    operation: PhoneNodeOperation; password: boolean;
  } } {
    const seen = this.observation, active = this.connection;
    if (!seen || !active?.isOpen() || !active.installationId || active.installationId !== seen.installationId ||
        active.connectionId !== seen.connectionId || this.paused || this.stateUnknown || active.stateUnknown ||
        !this.options.installations?.isActive(active.installationId) || seen.expiresAt <= Date.now() || seen.id !== observationId ||
        !Number.isSafeInteger(index) || index < 0) throw notDispatched('phone_observation_stale', '手机画面已失效，请重新读取');
    const node = seen.nodes[index];
    const password = node?.password === true;
    const passwordText = password && seen.snapshotVersion === 2 && operation.kind === 'text';
    const viewId = node?.id === 'null' ? undefined : node?.id;
    const labels = operation.kind === 'click' ? [node?.text, node?.desc] : [node?.text, node?.desc, node?.hint, viewId];
    const label = labels.find(value => typeof value === 'string' && value.trim()) as string | undefined;
    const bounds = node?.bounds;
    const targetLabel = passwordText ? '密码输入框' :
      label?.trim() || (operation.kind === 'scroll' ? '滚动区域' : operation.kind === 'text' ? '输入框' : '');
    const action = operation.kind === 'click' ? GUARDED_CLICK : operation.kind === 'scroll' ? 'input.guarded_node_scroll' : GUARDED_TEXT;
    const eligible = operation.kind === 'click' ? node?.guardedClick === true && node.clickable === true && node.editable === false :
      operation.kind === 'scroll' ? seen.displayId > 0 && node?.guardedScroll === true && node.scrollable === true &&
        node.editable === false && ['forward', 'backward'].includes(operation.direction) :
      operation.kind === 'text' && seen.displayId > 0 && node?.guardedText === true && node.editable === true &&
        validPhoneInputText(operation.text);
    if (!active.capabilities.includes(action) || !eligible || !node || node.i !== index || node.pkg !== seen.packageName || node.enabled !== true ||
        node.visible !== true || (node.password !== false && !passwordText) || !targetLabel || targetLabel.length > 160 ||
        /[\p{Cc}\p{Bidi_Control}\u200b-\u200d]/u.test(targetLabel) ||
        (seen.snapshotVersion === 1 && targetLabel.includes('[已脱敏]')) || !Array.isArray(bounds) || bounds.length !== 4 ||
        !bounds.every(Number.isSafeInteger) || bounds[0] < 0 || bounds[1] < 0 || bounds[2] <= bounds[0] || bounds[3] <= bounds[1] ||
        bounds[2] > seen.width || bounds[3] > seen.height) {
      throw notDispatched('phone_target_unsafe', '该节点不支持所请求的受控操作');
    }
    return {
      intent: { action, params: { snapshotId: seen.snapshotId, index, displayId: seen.displayId,
        ...(operation.kind === 'scroll' ? { direction: operation.direction } : operation.kind === 'text' ? { text: operation.text } : {}) }, timeoutMs: 20_000,
        target: { connectionId: seen.connectionId, installationId: seen.installationId,
          observation: { id: seen.id, displayId: seen.displayId, expiresAt: seen.expiresAt } } },
      preview: { device: seen.model, installationId: seen.installationId, displayId: seen.displayId,
        packageName: seen.packageName, label: targetLabel, bounds, operation, password },
    };
  }

  private captureObservation(active: PhoneConnection, value: unknown, displayId: number, taskId?: string): unknown {
    this.observation = undefined;
    const result = record(value), installationId = active.installationId;
    const mismatch = () => new PhoneError('phone_observation_contract_mismatch', '手机读屏回执与协商的格式不符，请核对桥接版本');
    const personal = taskId !== undefined;
    const snapshotVersion = personal ? 2 : 1;
    if (!personal && result && ((Object.hasOwn(result, 'snapshotVersion') && result.snapshotVersion !== 1) ||
        result.redactSensitive === false || result.sensitivity === 'unclassified')) throw mismatch();

    if (!result || this.connection !== active || !active.isOpen() || !installationId ||
        !this.options.installations?.isActive(installationId) || !active.capabilities.includes(GUARDED_CLICK) ||
        result.guardable !== true || result.displayId !== displayId || result.scope !== 'active' || result.windowCount !== 1 ||
        !Number.isSafeInteger(result.displayWidth) || !Number.isSafeInteger(result.displayHeight) ||
        Number(result.displayWidth) < 1 || Number(result.displayHeight) < 1 ||
        typeof result.snapshotId !== 'string' || !/^[a-f0-9]{12}$/.test(result.snapshotId) ||
        typeof result.package !== 'string' || !/^[A-Za-z0-9_.]{1,255}$/.test(result.package) ||
        !Array.isArray(result.nodes) || result.nodes.length > 3000 || result.nodes.some(node => !record(node))) {
      if (personal) throw mismatch();
      return value;
    }
    if (personal) {
      if (result.snapshotVersion !== 2 || result.redactSensitive !== false || result.sensitivity !== 'unclassified' ||
          Object.hasOwn(result, 'sensitive') || result.nodes.some(node => typeof node.password !== 'boolean')) throw mismatch();
      this.taskDisplay(taskId, displayId, result.package);
      if (result.nodes.some(node => node.pkg !== result.package))
        throw notDispatched('phone_display_scope_mismatch', '手机节点不属于此任务启动的应用');
    } else if (result.sensitive !== false || result.sensitivity !== 'none' || result.redactSensitive !== true) {
      return value;
    }
    const id = randomUUID();
    this.observation = { id, snapshotId: result.snapshotId, installationId, connectionId: active.connectionId,
      expiresAt: Date.now() + 120_000, displayId, packageName: result.package, snapshotVersion, nodes: result.nodes as Record<string, unknown>[],
      model: typeof active.device.model === 'string' ? active.device.model.replace(/[\p{Cc}\p{Bidi_Control}\u200b-\u200d]/gu, '').slice(0, 100) : '',
      width: Number(result.displayWidth), height: Number(result.displayHeight) };
    return { ...result, observationId: id, observationExpiresAt: this.observation.expiresAt };
  }

  async executeDisplay(proposal: PhoneDisplayProposal, approval: string, signal: AbortSignal, dispatchCheck: () => boolean): Promise<unknown> {
    const { action, params, timeoutMs } = proposal.intent;
    return this.dispatch(action, params, timeoutMs, approval, signal, dispatchCheck, proposal);
  }

  async execute(action: string, params: Record<string, unknown> = {}, timeoutMs = 20_000, approval?: string,
    signal?: AbortSignal, dispatchCheck?: () => boolean, screenTaskId?: string): Promise<unknown> {
    return this.dispatch(action, params, timeoutMs, approval, signal, dispatchCheck, undefined, screenTaskId);
  }

  private async dispatch(action: string, params: Record<string, unknown>, timeoutMs: number, approval?: string,
    signal?: AbortSignal, dispatchCheck?: () => boolean, display?: PhoneDisplayProposal, screenTaskId?: string): Promise<unknown> {
    const cancelled = () => notDispatched('phone_cancelled', '请求已取消，命令未下发');
    if (signal?.aborted) throw cancelled();
    if (action === 'status') return this.status();
    if (action === 'control.pause') return this.pause();
    if (action === 'control.resume') return this.resume();
    if (!this.connection?.isOpen()) throw notDispatched('phone_offline', '手机未连接，命令未下发');
    if (this.connection.installationId && !this.options.installations?.isActive(this.connection.installationId)) {
      this.connection.close('installation revoked');
      throw notDispatched('phone_installation_revoked', '手机安装凭据已撤销，命令未下发');
    }
    if (this.paused && !PAUSED_ALLOWED.has(action)) {
      throw notDispatched('phone_paused', '手机桥接已暂停，命令未下发；恢复后请按当前界面重新发起');
    }
    this.assertWriteReady(action);
    if (this.queue.size + Number(this.dispatching) >= 32) throw notDispatched('phone_busy', '手机命令队列已满，命令未下发');
    const generation = this.generation;
    const pauseEpoch = this.pauseEpoch;
    const writeEpoch = this.writeEpoch;
    const deadline = performance.now() + timeoutMs;
    const expired = () => notDispatched('phone_queue_timeout', '手机命令排队已超时，未下发');
    const run = async (): Promise<unknown> => {
      try {
        if (signal?.aborted) throw cancelled();
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw expired();
        if (!PAUSED_ALLOWED.has(action) && (this.paused || pauseEpoch !== this.pauseEpoch)) {
          throw notDispatched('phone_paused', '排队期间手机桥接曾暂停；此操作未下发，恢复后请按当前界面重新发起');
        }
        if (generation !== this.generation) {
          throw notDispatched('phone_reconnected', '手机已重连，排队中的旧命令未下发');
        }
        const active = this.connection;
        if (!active?.isOpen()) throw notDispatched('phone_offline', '手机未连接，命令未下发');
        if (active.installationId && !this.options.installations?.isActive(active.installationId)) {
          active.close('installation revoked');
          throw notDispatched('phone_installation_revoked', '手机安装凭据已撤销，命令未下发');
        }
        if (!OBSERVATION_ACTIONS.has(action) && writeEpoch !== this.writeEpoch) {
          throw notDispatched('phone_state_unknown', '排队期间发生结果未知的操作；旧命令未下发，请勿重放');
        }
        this.assertWriteReady(action);
        const requestedDisplay = Object.hasOwn(params, 'displayId') ? params.displayId : 0;
        const displayId = typeof requestedDisplay === 'number' ? requestedDisplay : -1;
        if (action === 'screen.screenshot' && (Object.keys(params).some((key) => key !== 'displayId') ||
          !Number.isSafeInteger(displayId) || displayId <= 0 || !active.installationId ||
          !active.capabilities.includes('screen.virtual') || !active.capabilities.includes('screen.screenshot'))) {
          throw notDispatched('unsupported_scope', '仅支持已配对手机授权的虚拟屏截图');
        }
        if ((action === 'screen.read' || action === 'screen.ocr' || action === 'wait.for') && (!Number.isSafeInteger(displayId) || displayId < 0 ||
            (displayId > 0 && (!active.installationId || !active.capabilities.includes('screen.virtual'))))) {
          throw notDispatched('unsupported_scope', '设备未授权读取该显示');
        }
        const isReconciliationRead = action === 'screen.read' && active.canReconcileByReading &&
          active.unknownWriteDisplayId === displayId;
        const id = randomUUID();
        const write = !OBSERVATION_ACTIONS.has(action);
        const journal = this.options.journal;
        const observedPackage = this.observation?.packageName;
        const { snapshotId, index } = params;
        const checkResult: ResultCheck | undefined = action === GUARDED_TEXT ? value => {
          const result = record(value);
          return Boolean(observedPackage && result && Object.keys(result).length === 5 &&
            result.method === 'guarded_node_text' && result.package === observedPackage &&
            result.snapshotId === snapshotId && result.index === index && result.displayId === displayId);
        } : undefined;
        if (signal?.aborted || (dispatchCheck && !dispatchCheck())) throw notDispatched('phone_approval_stale', '原确认已失效，命令未下发');
        let wireParams = params;
        const personalTask = action === 'screen.read' && active.capabilities.includes(PERSONAL_OBSERVATION) ? screenTaskId : undefined;
        if (action === 'screen.read') {
          if (Object.hasOwn(params, 'snapshotVersion'))
            throw notDispatched('unsupported_scope', '读屏回执格式由后端与已配对设备协商');
          if (personalTask !== undefined) {
            this.taskDisplay(personalTask, displayId);
            if (!this.displayScope?.packageName)
              throw notDispatched('phone_display_scope_mismatch', '此任务尚未在虚拟屏内启动应用');
            wireParams = { ...params, snapshotVersion: 2 };
          }
          this.observation = undefined;
        }
        const result = await active.command(id, action, wireParams, remaining, write ? () => {
          // Installation identity and trusted screen evidence are not available from legacy hello.
          const authority = this.options.authorizer ?? denyPhoneWrites;
          const seen = this.observation;
          const observation = [GUARDED_CLICK, 'input.guarded_node_scroll', GUARDED_TEXT].includes(action) && seen && seen.snapshotId === params.snapshotId &&
            seen.connectionId === active.connectionId && seen.expiresAt > Date.now()
            ? { id: seen.id, displayId: seen.displayId, expiresAt: seen.expiresAt } : undefined;
          const approvedDisplay = display?.intent.target.lifecycle;
          const currentDisplay = display && approvedDisplay && this.prepareDisplay(display.request, approvedDisplay.taskId,
            approvedDisplay.id, approvedDisplay.expiresAt).intent;
          const intent = currentDisplay ? { ...currentDisplay, action, params, timeoutMs } : { action, params, timeoutMs, target: { connectionId: active.connectionId,
            ...(active.installationId ? { installationId: active.installationId } : {}), ...(observation ? { observation } : {}) } };
          if (!authority.consume(intent, approval) || !journal) {
            throw notDispatched('phone_approval_required', '没有绑定当前设备、画面和操作的一次性授权，命令未下发');
          }
          this.observation = undefined;
          try { journal.begin(id); }
          catch { throw notDispatched('phone_journal_unavailable', '未能记录待核对事项，命令未下发'); }
        } : undefined, checkResult);
        if (!write && dispatchCheck && (signal?.aborted || !dispatchCheck()))
          throw notDispatched('phone_context_stale', '手机读回后原任务已经失效');
        const displayed = display ? this.validateDisplayReceipt(active, display, result) : undefined;
        if (write && journal) this.completeWrite(id, journal);
        if (displayed) {
          this.displayScope = displayed.scope;
          this.displaySeen = undefined;
          return displayed.result;
        }
        if (action === 'display.status') this.captureDisplayStatus(active, result);
        // A malformed or out-of-scope read cannot reconcile an uncertain write.
        const observed = action === 'screen.read' ? this.captureObservation(active, result, displayId, personalTask) : result;
        if (isReconciliationRead && this.connection === active && active.canReconcileByReading &&
            ((result as { displayId?: unknown } | undefined)?.displayId ?? 0) === displayId) {
          if (!active.unknownWriteId || !journal) throw resultUnknown('无法对账，请保持停手');
          this.completeWrite(active.unknownWriteId, journal);
          active.stateUnknown = false;
        }
        if (action === 'control.localResume') {
          this.handoffRequired = false;
          this.handoffReason = '';
        }
        if (action === 'screen.screenshot') {
          const frame = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : {};
          const data = typeof frame.data === 'string' ? frame.data : '';
          if (signal?.aborted || this.connection !== active || !active.isOpen() ||
            !this.options.installations?.isActive(active.installationId!) || frame.displayId !== displayId ||
            typeof frame.package !== 'string' || !/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+$/.test(frame.package) ||
            frame.mimeType !== 'image/jpeg' || data.length > 1_398_104 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
            throw new PhoneError('screenshot_invalid', '手机截图回执无效');
          const bytes = Buffer.from(data, 'base64');
          if (bytes.length < 4 || bytes.length > 1024 * 1024 || bytes.toString('base64') !== data ||
            bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)
            throw new PhoneError('screenshot_invalid', '手机截图格式无效');
          return { displayId, package: frame.package, mimeType: frame.mimeType, data };
        }
        return observed;
      } catch (error) {
        if (error instanceof PhoneError && error.code === 'human_handoff_required') {
          this.handoffRequired = true;
          this.handoffReason = error.message;
        }
        throw error;
      }
    };
    return new Promise((resolve, reject) => {
      const stopWaiting = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      };
      const dispatch = async () => {
        stopWaiting();
        try { resolve(await run()); } catch (error) { reject(error); }
      };
      const discard = (error: PhoneError) => {
        if (!this.queue.delete(dispatch)) return;
        stopWaiting();
        reject(error);
      };
      const cancel = () => discard(cancelled());
      const timer = setTimeout(() => discard(expired()), timeoutMs);
      this.queue.add(dispatch);
      signal?.addEventListener('abort', cancel, { once: true });
      this.drainQueue();
    });
  }

  private drainQueue(): void {
    if (this.dispatching) return;
    const next = this.queue.values().next().value;
    if (!next) return;
    this.queue.delete(next);
    this.dispatching = true;
    // Maintain one transport command at a time. Expired or cancelled waiters
    // are removed immediately without disturbing the current command.
    void Promise.resolve().then(next).finally(() => {
      this.dispatching = false;
      this.drainQueue();
    });
  }

  private completeWrite(id: string, journal: PhoneWriteJournal): void {
    try {
      if (!journal.finish(id, 'device_acknowledged')) throw new Error();
    } catch {
      this.stateUnknown = true;
      this.writeEpoch++;
      throw resultUnknown('收到设备回执，但对账未能保存；请保持停手并人工核对');
    }
  }

  private assertWriteReady(action: string): void {
    if (OBSERVATION_ACTIONS.has(action)) return;
    if (this.stateUnknown || this.options.journal?.nodeWritesPending?.()) {
      throw notDispatched('phone_state_unknown', '先前操作断线后没有可核对的回执，写操作仍锁定；需要人工对账');
    }
    if (this.connection?.stateUnknown) {
      throw notDispatched('phone_state_unknown', '先前操作结果未知，新写操作未下发；等到匹配回执后重新读屏，不要重试');
    }
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/phone')) {
        socket.destroy();
        return;
      }
      if (url.pathname !== '/phone/ws') {
        this.reject(socket, 404, 'Not Found');
        return;
      }
      const authentication = this.authorized(request, url);
      if (!authentication) {
        this.reject(socket, 401, 'Unauthorized');
        return;
      }
      if (request.headers['sec-websocket-version'] !== '13') {
        this.reject(socket, 400, 'Bad Request');
        return;
      }
      this.websocket.handleUpgrade(request, socket, head, (websocket) => {
        this.observation = undefined;
        this.displayScope = undefined;
        this.displaySeen = undefined;
        this.connection?.close('replaced');
        this.generation++;
        const connection = new PhoneConnection(websocket, authentication.installationId);
        connection.onUnknownWrite = () => { this.writeEpoch++; };
        connection.onText = (text) => this.handleMessage(connection, text);
        connection.onClose = () => {
          if (connection.stateUnknown) this.stateUnknown = true;
          if (this.connection === connection) {
            this.connection = undefined;
            this.lastSeenAt = connection.lastSeenAt;
            this.logger.info('phone.disconnected');
          }
        };
        this.connection = connection;
        this.logger.info('phone.connected');
      });
    } catch {
      socket.destroy();
    }
  }

  private authorized(request: IncomingMessage, url: URL): { installationId: string | undefined } | undefined {
    const header = request.headers.authorization;
    const bearer = typeof header === 'string' ? /^Bearer ([A-Za-z0-9._~+/=-]{8,256})$/.exec(header)?.[1] : undefined;
    // Installation credentials are accepted only in headers, never in a URL.
    if (bearer && !url.search && this.options.installations) {
      const installationId = this.options.installations.authenticate(bearer);
      if (installationId) return { installationId };
    }
    if (!this.token) return;
    const supplied = url.searchParams.get('token') ?? bearer;
    if (!supplied) return;
    const left = createHash('sha256').update(supplied).digest();
    const right = createHash('sha256').update(this.token).digest();
    return left.length === right.length && timingSafeEqual(left, right) ? { installationId: undefined } : undefined;
  }

  private reject(socket: Duplex, status: number, text: string): void {
    try {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
    } catch {
      socket.destroy();
    }
  }

  private handleMessage(connection: PhoneConnection, text: string): void {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (message.type === 'hello') {
      const device = message.device && typeof message.device === 'object' && !Array.isArray(message.device)
        ? message.device as PhoneDeviceInfo
        : {};
      connection.device = device;
      connection.capabilities = Array.isArray(message.capabilities)
        ? message.capabilities.filter((item): item is string => typeof item === 'string').slice(0, 40)
        : [];
      connection.sendText(JSON.stringify({ type: 'hello_ack', serverTime: new Date().toISOString() }));
      this.logger.info('phone.hello', {
        model: typeof device.model === 'string' ? device.model : 'unknown',
        android: typeof device.android === 'number' ? device.android : 0,
      });
      return;
    }
    if (message.type === 'result' && typeof message.id === 'string') {
      const error = message.error && typeof message.error === 'object' && !Array.isArray(message.error)
        ? message.error as Record<string, unknown>
        : undefined;
      connection.resolveResult(message.id, message.ok === true, message.data, error);
    }
  }

}
