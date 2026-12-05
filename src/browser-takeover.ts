import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
import { shortText } from './life-state.js';
import { simulatedDeviceId } from './delivery.js';
import {
  BROWSER_FIXTURE_ORIGIN, BROWSER_OPERATION_REPORT_BYTES, BROWSER_OPERATION_TIMEOUT_MS,
  browserNavigationUrl, parseBrowserCatalogCommand, parseBrowserDeviceCommand, remainingBrowserBudget,
} from './browser-operation-catalog.js';
import type { BrowserCatalogCommand } from './browser-operation-catalog.js';
import { BrowserFixtureOperations } from './browser-fixture-operations.js';
import type { BrowserFixtureReport, BrowserOperationResult } from './browser-fixture-operations.js';
import { validateBrowserFields } from './browser-operation-schema.js';
import { OrdinaryBrowser, type FramedPoint, type RealBrowserFrame, type RealBrowserJpegFrame } from './browser/ordinary-browser.js';

export type BrowserStatus = 'running' | 'waiting_user' | 'pausing' | 'user_control' | 'rechecking' | 'session_lost' | 'cancelled';
export interface BrowserTask {
  id: string; sessionId: string; version: string; status: BrowserStatus; synthetic: boolean;
  browserSessionId: string; pageId: string; url: string; title: string;
  reason: string; verified: boolean; frameAvailable: boolean; sessionValid: boolean;
  lastRecheckedAt: number | null; createdAt: number;
  sourceTurnId: string | null;
  verifiedDocumentId?: string;
  lease: { deviceId: string; grantId: string; expiresAt: number } | null;
  catalogSession?: true;
  catalogCloseId?: string;
}
export interface BrowserObservation { browserSessionId: string; pageId: string; sessionValid: boolean; verified: boolean }
export interface SyntheticFrame { synthetic: true; pageId: string; title: string; verified: boolean }
export interface BrowserAdapter {
  /** No arbitrary text entry, screenshot, cookie or secret in this P2-D adapter contract. */
  automate(task: BrowserTask, kind: 'read' | 'input', signal: AbortSignal): Promise<BrowserObservation>;
  inspectAfterReturn(task: BrowserTask, signal: AbortSignal): Promise<BrowserObservation>;
  frame(task: BrowserTask): SyntheticFrame;
  userAction(task: BrowserTask, action: 'complete_demo' | 'private_demo'): { verified: boolean };
  operate?(task: BrowserTask, command: BrowserCatalogCommand, operationId: string, signal: AbortSignal): Promise<BrowserOperationResult | null>;
  forget?(browserSessionId: string): void;
}
export class SimulatedBrowser implements BrowserAdapter {
  private readonly operations = new BrowserFixtureOperations();
  operate(task: BrowserTask, command: BrowserCatalogCommand, operationId: string, signal: AbortSignal) {
    return this.operations.execute(task, command, operationId, signal);
  }
  forget(browserSessionId: string) { this.operations.forget(browserSessionId); }
  async automate(task: BrowserTask, _kind: 'read' | 'input', signal: AbortSignal): Promise<BrowserObservation> {
    signal.throwIfAborted(); return this.observation(task);
  }
  async inspectAfterReturn(task: BrowserTask, signal: AbortSignal) { signal.throwIfAborted(); return this.observation(task); }
  private observation(task: BrowserTask): BrowserObservation {
    return { browserSessionId: task.browserSessionId, pageId: task.pageId, sessionValid: task.sessionValid, verified: task.verified };
  }
  frame(task: BrowserTask): SyntheticFrame {
    if (!task.frameAvailable || !task.sessionValid) throw new AppError('browser_frame_unavailable', 409);
    return { synthetic: true, pageId: task.pageId, title: '虚构网站验证演练', verified: task.verified };
  }
  userAction(task: BrowserTask, action: 'complete_demo' | 'private_demo') { return { verified: action === 'complete_demo' || task.verified }; }
}
interface ControlGrant { digest: Buffer; deviceId: string; grantId: string; expiresAt: number; frameAt: number; sequence: number; channel?: symbol }
interface BrowserChannel { key: symbol; version: string | undefined }
interface RealControl { token: string; grantId: string; deviceId: string; pageId: string; expiresAt: number }
interface RealAcquisition { task: BrowserTask; control: RealControl; frame: RealBrowserFrame; firstJpeg?: RealBrowserJpegFrame }
interface RealInputResult { handled: true; frame: RealBrowserFrame }
type RealBrowserResult = BrowserTask | RealAcquisition | RealBrowserFrame | RealInputResult;
export interface BrowserStreamRequest {
  taskId: string; sessionId: string; sourceTurnId: string; pageId: string; version: string; ttlSeconds: number;
}
export interface OrdinaryBrowserStream {
  ready: Promise<{ task: BrowserTask; frame: RealBrowserJpegFrame; expiresAt: number }>;
  check(): void;
  acknowledge(): void;
  capture(): Promise<RealBrowserJpegFrame>;
  click(point: FramedPoint & { sequence: number }): Promise<RealInputResult>;
  handBack(): Promise<BrowserTask>;
  detach(): void;
}
export interface BrowserScope { owner: string | undefined; hidden: ReadonlySet<string> }
interface BrowserHandoff {
  version: 1;
  pending: { sourceTurnId: string; taskId: string; version: string } | null;
}
export type BrowserOwnerAction = 'acquire' | 'frame' | 'input' | 'disconnect' | 'hand-back' | 'simulate' | 'cancel';
const digest = (value: string) => createHash('sha256').update(value).digest();
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
// LocalBrowserNodeHandler.java:339 reserves the last second for the reply.
const BROWSER_EXECUTION_MS = BROWSER_OPERATION_TIMEOUT_MS - 1000;

/** H alone owns grants. DSH gets a safe task projection, never a control capability. */
export class BrowserTakeoverService {
  private readonly grants = new Map<string, ControlGrant>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly inflight = new Map<string, Set<{ controller: AbortController; done: Promise<unknown> }>>();
  private readonly lifetime = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private ordinary: OrdinaryBrowser | undefined;
  private ordinaryClosing: Promise<void> | undefined;
  private ordinaryStreamAttached = false;
  constructor(readonly store: StateStore, private readonly adapter: BrowserAdapter = new SimulatedBrowser(), private readonly now = Date.now,
    private readonly settleTimeoutMs = 2000, private readonly operationClock = process.hrtime.bigint, private readonly chromiumPath?: string) {}
  get ownerStreamVersion(): 1 | undefined { return this.chromiumPath && this.ordinaryStreamAttached ? 1 : undefined; }
  setOwnerStreamAttached(attached: boolean) { this.ordinaryStreamAttached = attached; }

  ownerHandoff(sessionId: string, scope: BrowserScope): BrowserHandoff | undefined {
    if (!scope.owner || scope.hidden.has(sessionId) || !this.ownerStreamVersion) return;
    const empty: BrowserHandoff = { version: 1, pending: null };
    const browser = this.ordinary;
    if (!browser || browser.sessionId !== sessionId || this.ordinaryClosing || this.lifetime.signal.aborted) return empty;
    const [task] = this.list(scope, browser.taskId);
    if (!task || task.sessionId !== sessionId || task.synthetic || task.status !== 'waiting_user' || task.lease !== null ||
        !task.frameAvailable || !task.sessionValid || !task.browserSessionId || !task.pageId || task.url !== browser.url ||
        !task.sourceTurnId || ![task.sourceTurnId, task.id, task.version].every(id => UUID.test(id))) return empty;
    if (this.store.db.prepare('SELECT 1 FROM workspace_rewind_requests WHERE job=?').get(task.sourceTurnId)) return empty;
    // A discovery read must not let assertWork authorize a legacy task by creating its missing binding.
    if (!this.store.db.prepare("SELECT 1 FROM work_authorizations WHERE ownerType='browser' AND ownerId=? AND scope='site:browser-demo'").get(task.id)) return empty;
    try {
      if (browser.lost) return empty;
      browser.authorize();
    } catch {
      return empty;
    }
    return { version: 1, pending: { sourceTurnId: task.sourceTurnId, taskId: task.id, version: task.version } };
  }

  list(scope?: BrowserScope, id?: string, includeReal = Boolean(scope || this.chromiumPath)): BrowserTask[] {
    const query = `SELECT b.id,b.sessionId,b.version,b.status,json_remove(b.payload,'$.ownerActor') AS payload
      FROM browser_tasks b JOIN sessions s ON s.id=b.sessionId WHERE s.deletedAt IS NULL`;
    const filters = scope ? ` AND s.archived=0 AND json_extract(b.payload,'$.ownerActor') IS ?
      AND (json_extract(b.payload,'$.sourceTurnId') IS NULL OR EXISTS (
        SELECT 1 FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id
        WHERE t.id=json_extract(b.payload,'$.sourceTurnId') AND t.sessionId=s.id AND a.deletedAt IS NULL AND a.editedAt IS NULL
        AND NOT EXISTS (SELECT 1 FROM turn_supersessions x WHERE x.source=t.id)))` : '';
    const synthetic = includeReal ? '' : ` AND json_extract(b.payload,'$.synthetic') IS NOT 0`;
    const rows=this.store.db.prepare(query+filters+synthetic+(id ? ' AND b.id=?' : '')+' ORDER BY b.rowid')
      .all(...(scope ? [scope.owner ?? null] : []),...(id ? [id] : [])) as unknown as
      {payload:string;id:string;sessionId:string;version:string;status:BrowserStatus}[];
    return rows.filter(row=>!scope?.hidden.has(row.sessionId)).map(({payload,...row})=>({...JSON.parse(payload) as BrowserTask,...row}));
  }
  get(id: string): BrowserTask { const row = this.list().find((task) => task.id === id); if (!row) throw new AppError('browser_task_not_found', 404); return row; }
  private save(task: BrowserTask, status = task.status, ownerActor?: string): BrowserTask {
    const row = { ...task, status, version: randomUUID() };
    this.store.db.prepare(`INSERT INTO browser_tasks VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      version=excluded.version,status=excluded.status,payload=json_patch(excluded.payload,
        json_object('ownerActor',json_extract(browser_tasks.payload,'$.ownerActor')))`)
      .run(row.id, row.sessionId, row.version, status, JSON.stringify({...row,ownerActor}));
    if (row.status !== task.status || !this.store.db.prepare('SELECT seq FROM browser_transitions WHERE taskId=?').get(row.id)) {
      this.store.db.prepare('INSERT INTO browser_transitions(taskId,status,at) VALUES(?,?,?)').run(row.id, status, this.now());
    }
    return row;
  }
  create(raw: unknown, sourceTurnId: string | null = null, ownerActor?: string): BrowserTask {
    const value = strictFields(raw, ['sessionId', 'decision']);
    const sessionId = shortText(value.sessionId); this.store.session(sessionId);
    if (sourceTurnId && this.store.turn(sourceTurnId).sessionId !== sessionId) throw new AppError('invalid_browser_source');
    if (value.decision !== 'simulate') throw new AppError('simulated_browser_required', 409);
    return this.createTask(sessionId, sourceTurnId, `${BROWSER_FIXTURE_ORIGIN}/verification-demo`, undefined, ownerActor);
  }
  private createTask(sessionId: string, sourceTurnId: string | null, url: string, catalogSession?: true, ownerActor?: string): BrowserTask {
    return this.store.atomic(() => { const task = this.save({ id: randomUUID(), sessionId, version: '', status: 'running', synthetic: true,
      browserSessionId: randomUUID(), pageId: randomUUID(), url, title: '虚构网站验证演练',
      ...(catalogSession ? { catalogSession } : {}),
      reason: '模拟任务已准备。', verified: false, frameAvailable: true, sessionValid: true, lease: null, lastRecheckedAt: null, createdAt: this.now(), sourceTurnId }, undefined, ownerActor);
      this.store.permissions.bind('browser', task.id, 'site:browser-demo'); return task; });
  }
  private pause(task: BrowserTask, reason: string, status: BrowserStatus = 'waiting_user'): BrowserTask {
    this.stopOperations(task.id);
    return this.save({ ...task, lease: null, reason }, status);
  }
  private stopOperations(id: string): void {
    this.grants.delete(id);
    for (const operation of this.inflight.get(id) ?? []) operation.controller.abort();
  }
  needUser(id: string, version: string): BrowserTask {
    return this.store.atomic(() => {
      const task = this.get(id);
      if (task.version !== version || task.status !== 'running') throw new AppError('browser_stale', 409);
      return this.pause(task, '等你接管：请在原模拟页面完成验证，再明确交回。');
    });
  }
  private async automation<T>(
    id: string, operate: (task: BrowserTask, signal: AbortSignal) => Promise<T>, requestSignal?: AbortSignal,
  ): Promise<T> {
    this.store.permissions.assertWork('browser', id, 'site:browser-demo');
    const task = this.get(id);
    if (!task.synthetic) throw new AppError('browser_invalid_mode', 409);
    if (task.status !== 'running' || this.lifetime.signal.aborted) throw new AppError('browser_automation_paused', 409);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal, ...(requestSignal ? [requestSignal] : [])]);
    const entries = this.inflight.get(id) ?? new Set(); this.inflight.set(id, entries);
    const operation = { controller, done: Promise.resolve() as Promise<unknown> };
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted();
      this.store.permissions.assertWork('browser', id, 'site:browser-demo');
      const current = this.get(id);
      if (current.status !== 'running' || current.version !== task.version) throw new AppError('browser_automation_paused', 409);
      return operate(task, signal);
    }).then((observation) => {
      this.store.permissions.assertWork('browser', id, 'site:browser-demo');
      if (signal.aborted) throw new AppError('browser_automation_paused', 409);
      const current = this.get(id);
      if (current.status !== 'running' || current.version !== task.version || signal.aborted) throw new AppError('browser_automation_paused', 409);
      return observation;
    }).catch((error: unknown) => {
      if (signal.aborted) {
        this.store.permissions.assertWork('browser', id, 'site:browser-demo');
        throw new AppError('browser_automation_paused', 409);
      }
      throw error;
    }).finally(() => { entries.delete(operation); if (!entries.size) this.inflight.delete(id); });
    operation.done = result; entries.add(operation); return result;
  }
  automationRead(id: string) { return this.automation(id, (task, signal) => this.adapter.automate(task, 'read', signal)); }
  automationInput(id: string) { return this.automation(id, (task, signal) => this.adapter.automate(task, 'input', signal)); }

  async catalog(conversationId: string, input: unknown, requestSignal?: AbortSignal): Promise<unknown> {
    const started = this.operationClock();
    const value = validateBrowserFields(input, { name: 'string', args: 'object' }, { invocation_id: 'string' });
    if (!value) throw new AppError('invalid_arguments');
    const command = parseBrowserDeviceCommand(value.name as string, value.args);
    const invocationId = value.invocation_id as string | undefined;
    if (!command || (invocationId !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(invocationId))
      || (command.kind === 'close' && !invocationId)) throw new AppError('invalid_arguments');
    this.store.session(conversationId);
    requestSignal?.throwIfAborted();
    if (this.lifetime.signal.aborted) throw new AppError('session_closed', 409);

    if (command.kind === 'open') {
      const url = this.fixtureUrl(command.url);
      const task = this.store.atomic(() => {
        if (this.catalogSessions(conversationId).some((row) => this.openSession(row))) throw new AppError('session_in_use', 409);
        return this.createTask(conversationId, null, url, true);
      });
      try {
        const navigate = parseBrowserCatalogCommand('browser.navigate', { url })!;
        return await this.runCatalog(task, navigate, invocationId ?? randomUUID(), started, requestSignal);
      } catch (error) {
        const current = this.catalogSessions(conversationId).find(({ id }) => id === task.id);
        if (current?.version === task.version) this.retireCatalog(current, '浏览器会话未能打开。', 'session_lost');
        throw error;
      }
    }

    const sessions = this.catalogSessions(conversationId);
    const task = command.sessionId === null
      ? sessions.find((row) => this.openSession(row))
      : sessions.find((row) => row.browserSessionId === command.sessionId);
    if (!task) throw new AppError(command.sessionId === null ? 'no_session' : 'stale_session', 404);
    if (command.kind === 'status') {
      const active = this.openSession(task) && this.store.permissions.check('browser', task.id, 'site:browser-demo');
      return {
        session_id: task.browserSessionId, available: active && task.frameAvailable && task.sessionValid,
        control: active && task.status === 'running' ? 'agent'
          : active && task.status === 'user_control' ? 'user' : 'stopped',
        ...(active ? { site: new URL(BROWSER_FIXTURE_ORIGIN).hostname } : {}),
        ...(active && task.status === 'waiting_user' ? { user_action_required: task.reason } : {}),
      };
    }
    if (command.kind === 'close') return this.closeCatalog(task, invocationId!);
    this.assertCatalogControl(task);
    if (command.command.name === 'browser.capture_challenge'
      || (command.command.name === 'browser.pointer_path' && Object.hasOwn(command.command.params, 'challenge_proof'))) {
      this.needUser(task.id, task.version);
      throw new AppError('user_action_required', 409);
    }
    if (command.command.name === 'browser.navigate') {
      command.command.params.url = this.fixtureUrl(command.command.params.url as string);
    }
    return this.runCatalog(task, command.command, invocationId ?? randomUUID(), started, requestSignal);
  }

  private catalogSessions(conversationId: string): BrowserTask[] {
    return this.list().filter((row) => row.catalogSession && row.sessionId === conversationId);
  }
  private openSession(task: BrowserTask): boolean {
    return task.status !== 'cancelled' && task.status !== 'session_lost';
  }
  private fixtureUrl(value: string): string {
    const url = browserNavigationUrl(value);
    if (!url) throw new AppError('url_unsupported');
    if (url.origin !== BROWSER_FIXTURE_ORIGIN) throw new AppError('browser_fixture_only', 403);
    return url.href;
  }
  private assertCatalogControl(task: BrowserTask): void {
    if (!this.openSession(task) || !task.sessionValid) throw new AppError('session_closed', 409);
    this.store.permissions.assertWork('browser', task.id, 'site:browser-demo');
    if (task.status === 'user_control') throw new AppError('user_in_control', 409);
    if (task.status === 'waiting_user') throw new AppError('user_action_required', 409);
    if (task.status !== 'running') throw new AppError('browser_automation_paused', 409);
  }

  private async runCatalog(
    task: BrowserTask, command: BrowserCatalogCommand, operationId: string, started: bigint, requestSignal?: AbortSignal,
  ) {
    if (!this.adapter.operate) throw new AppError('host_unavailable', 503);
    const remaining = () => remainingBrowserBudget(BROWSER_EXECUTION_MS, started, this.operationClock());
    const milliseconds = remaining();
    if (!milliseconds) throw new AppError('browser_operation_timeout', 504);
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new AppError('browser_operation_timeout', 504)), milliseconds);
    const signal = AbortSignal.any([budget.signal, this.lifetime.signal, ...(requestSignal ? [requestSignal] : [])]);
    let onAbort: (() => void) | undefined;
    try {
      const running = this.automation(task.id, (current, active) => {
        if (!remaining()) throw new AppError('browser_operation_timeout', 504);
        if (current.version !== task.version) throw new AppError('browser_automation_paused', 409);
        return this.adapter.operate!(current, command, operationId, active);
      }, signal);
      const stopped = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(budget.signal.aborted ? budget.signal.reason : new AppError('browser_automation_paused', 409));
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      const result = await Promise.race([running, stopped]);
      if (result === null) throw new AppError('host_unavailable', 503);
      if (result.kind === 'refused') throw new AppError('unavailable', 409);
      if (signal.aborted || !remaining()) throw new AppError('browser_operation_timeout', 504);
      if (result.report.operationId !== operationId || result.report.page.browserSessionId !== task.browserSessionId
        || result.report.page.pageId !== task.pageId || result.report.task.taskId !== task.id
        || result.report.task.bindingId !== task.browserSessionId) throw new AppError('stale_browser_report', 409);
      const report = this.limitCatalogReport(result.report);
      const current = this.get(task.id);
      this.assertCatalogControl(current);
      if (current.version !== task.version) throw new AppError('browser_automation_paused', 409);
      if (!remaining()) throw new AppError('browser_operation_timeout', 504);
      return { session_id: task.browserSessionId, report };
    } catch (error) {
      if (budget.signal.aborted) throw budget.signal.reason;
      if (error instanceof AppError) throw error;
      throw new AppError('browser_operation_failed', 502);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private limitCatalogReport(report: BrowserFixtureReport): BrowserFixtureReport {
    if (Buffer.byteLength(JSON.stringify(report)) <= BROWSER_OPERATION_REPORT_BYTES) return report;
    const facts: BrowserFixtureReport = {
      ...report,
      receipt: report.receipt.kind === 'available' ? { kind: 'withheld', reason: 'TOO_LARGE' } : report.receipt,
      observation: report.observation.kind === 'available' ? { kind: 'unavailable', reason: 'TOO_LARGE' } : report.observation,
      capture: report.capture?.kind === 'available' ? { kind: 'withheld', reason: 'TOO_LARGE' } : report.capture,
    };
    if (Buffer.byteLength(JSON.stringify(facts)) > BROWSER_OPERATION_REPORT_BYTES) throw new AppError('browser_report_too_large', 502);
    return facts;
  }

  private retireCatalog(task: BrowserTask, reason: string, status: 'cancelled' | 'session_lost') {
    const retired = this.pause(task, reason, status);
    this.releaseCatalogPage(task);
    return retired;
  }

  private releaseCatalogPage(task: BrowserTask): void {
    if (task.catalogSession && this.adapter.forget) {
      const pending = [...(this.inflight.get(task.id) ?? [])];
      void Promise.allSettled(pending.map(({ done }) => done))
        .then(() => this.adapter.forget!(task.browserSessionId)).catch(() => {});
    }
  }

  closeDeletedConversation(conversationId: string): void {
    const rows = this.store.db.prepare('SELECT b.payload FROM browser_tasks b JOIN sessions s ON b.sessionId=s.id WHERE s.id=? AND s.deletedAt IS NOT NULL')
      .all(conversationId) as unknown as { payload: string }[];
    for (const row of rows) {
      const task = JSON.parse(row.payload) as BrowserTask;
      this.stopOperations(task.id);
      this.releaseCatalogPage(task);
    }
    if (this.ordinary?.sessionId === conversationId) this.closeOrdinary(this.ordinary);
  }

  private closeCatalog(task: BrowserTask, invocationId: string) {
    return this.store.atomic(() => {
      const current = this.get(task.id);
      if (current.catalogCloseId !== invocationId) {
        if (!this.openSession(current)) throw new AppError('session_closed', 409);
        this.store.permissions.assertWork('browser', task.id, 'site:browser-demo');
        if (current.status === 'user_control') throw new AppError('user_in_control', 409);
        if (current.status === 'pausing' || current.status === 'rechecking') throw new AppError('browser_automation_paused', 409);
        this.retireCatalog({ ...current, catalogCloseId: invocationId }, '浏览器会话已关闭。', 'cancelled');
      }
      return { closed: true, receipt: { operationId: invocationId, sessionId: current.browserSessionId,
        settlement: this.inflight.get(task.id)?.size ? 'PENDING' : 'SETTLED' } };
    });
  }
  private track<T>(task: Promise<T>): Promise<T> {
    const pending = task.finally(() => this.pending.delete(pending)); this.pending.add(pending); return pending;
  }

  openOrdinary(raw: unknown, scope: () => BrowserScope, signal: AbortSignal) {
    return this.track(this.openRealBrowser(raw, scope, signal));
  }

  ordinaryModelVerification(sessionId: string, sourceTurnId: string, scope: () => BrowserScope, signal: AbortSignal, authorizeTurn: () => void) {
    return this.track(this.verifyOrdinaryPage(sessionId, sourceTurnId, scope, AbortSignal.any([signal, this.lifetime.signal]), authorizeTurn));
  }

  private async verifyOrdinaryPage(sessionId: string, sourceTurnId: string, scope: () => BrowserScope, signal: AbortSignal, authorizeTurn: () => void) {
    let verified = false;
    const authorizePendingTurn = () => {
      if (verified) return;
      signal.throwIfAborted();
      authorizeTurn();
    };
    authorizePendingTurn();
    const task = await this.openRealBrowser({ sessionId, sourceTurnId, decision: 'open_real' }, scope, signal, authorizePendingTurn);
    const browser = this.ordinary;
    if (browser?.taskId !== task.id) throw new AppError('session_lost', 409);
    try {
      const authorize = browser.authorize;
      for (;;) {
        authorize();
        const current = this.get(task.id);
        if (current.status === 'cancelled') throw new AppError('browser_verification_cancelled', 409);
        if (current.status === 'session_lost' || this.ordinary !== browser || this.ordinaryClosing || browser.lost) throw new AppError('session_lost', 409);
        if (current.status === 'running' && current.verified && current.verifiedDocumentId &&
            current.browserSessionId === task.browserSessionId && current.pageId === task.pageId) {
          // Only a committed owner return can admit the fresh Agent observation.
          const check = this.ordinaryGuard(current, authorize, signal, browser);
          const result = await browser.observeReturned(current.verifiedDocumentId, check);
          check();
          verified = true;
          return result;
        }
        await delay(100, undefined, { signal });
      }
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      if (!verified && this.ordinary === browser) {
        const [current] = this.list(undefined, task.id);
        const serviceStopped = signal.reason instanceof AppError && signal.reason.code === 'session_lost';
        const lost = serviceStopped || (!this.ordinaryClosing && browser.lost);
        this.closeOrdinary(browser);
        if (current && this.openSession(current)) this.pause({ ...current, frameAvailable: false, sessionValid: false },
          '原模型回合未能继续，浏览器任务已停止。', lost ? 'session_lost' : 'cancelled');
      }
    }
  }

  private async openRealBrowser(raw: unknown, scope: () => BrowserScope, signal: AbortSignal, authorizePendingTurn?: () => void) {
    if (!this.chromiumPath) throw new AppError('browser_real_disabled', 409);
    const value = strictFields(raw, ['sessionId', 'sourceTurnId', 'decision']);
    const sessionId = shortText(value.sessionId), sourceTurnId = shortText(value.sourceTurnId);
    const owner = scope().owner;
    if (!owner) throw new AppError('pairing_required', 401);
    if (value.decision !== 'open_real') throw new AppError('invalid_browser_action');
    if (this.ordinary) throw new AppError('browser_session_in_use', 409);
    const taskId = randomUUID();
    const authorize = () => {
      authorizePendingTurn?.();
      const current = scope();
      if (current.owner !== owner || !this.list(current, taskId).length) throw new AppError('browser_task_not_found', 404);
      this.store.permissions.assertWork('browser', taskId, 'site:browser-demo');
    };
    const task = this.store.atomic(() => {
      if (this.store.turn(sourceTurnId).sessionId !== sessionId) throw new AppError('invalid_browser_source', 404);
      const saved = this.save({ id: taskId, sessionId, version: '', status: 'pausing', synthetic: false,
        browserSessionId: '', pageId: '', url: '', title: '受限浏览器验证', reason: '正在打开受控浏览器页面。',
        verified: false, frameAvailable: false, sessionValid: false, lease: null, lastRecheckedAt: null,
        createdAt: this.now(), sourceTurnId }, undefined, owner);
      this.store.permissions.bind('browser', taskId, 'site:browser-demo');
      authorize();
      return saved;
    });
    const browser = this.ordinary = new OrdinaryBrowser(taskId, sessionId, this.chromiumPath, authorize, this.now, this.operationClock);
    const check = this.ordinaryGuard(task, authorize, signal);
    try {
      const binding = await browser.open(check);
      check();
      return this.save({ ...task, ...binding, url: browser.url, reason: '等你接管原浏览器页面。', frameAvailable: true, sessionValid: true }, 'waiting_user');
    } catch (error) {
      this.failOrdinary(browser, task, error);
      throw error instanceof AppError ? error : new AppError('browser_open_failed', 503);
    }
  }

  ordinaryAction(id: string, action: BrowserOwnerAction, raw: unknown, authorize: () => void, signal: AbortSignal) {
    return this.track(this.controlRealBrowser(id, action, raw, authorize, signal));
  }

  /** Trusted transport seam. Pixels stay out of the existing JSON frame route. */
  ordinaryJpegFrame(id: string, raw: unknown, authorize: () => void, signal: AbortSignal): Promise<RealBrowserJpegFrame> {
    return this.track(this.controlRealBrowser(id, 'jpeg', raw, authorize, signal));
  }

  openOrdinaryStream(request: BrowserStreamRequest, scope: () => BrowserScope, signal: AbortSignal): OrdinaryBrowserStream {
    const { taskId, sessionId, sourceTurnId, pageId, version, ttlSeconds } = request;
    const owner = scope().owner;
    if (!owner) throw new AppError('pairing_required', 401);
    const authorize = () => {
      const current = scope();
      const [task] = this.list(current, taskId);
      if (current.owner !== owner || !task || task.synthetic || task.sessionId !== sessionId || task.sourceTurnId !== sourceTurnId || task.pageId !== pageId) {
        throw new AppError('browser_task_not_found', 404);
      }
    };
    authorize();
    const channel: BrowserChannel = { key: Symbol(), version: undefined };
    let control: RealControl | undefined;
    const credentials = () => {
      if (!control) throw new AppError('browser_control_invalid', 403);
      const { token, grantId, deviceId, pageId } = control;
      return { token, grantId, deviceId, pageId };
    };
    const check = () => {
      if (signal.aborted || this.lifetime.signal.aborted) throw new AppError('browser_connection_lost', 409);
      authorize();
      const task = this.get(taskId);
      const browser = this.ordinary;
      if (task.version !== channel.version || browser?.taskId !== taskId || this.ordinaryClosing || browser.lost) {
        throw new AppError('browser_control_invalid', 403);
      }
      browser.authorize();
      return this.ordinaryControl(taskId, task, credentials(), channel);
    };
    const ready = this.track(this.controlRealBrowser(taskId, 'acquire', { version, decision: 'takeover', ttlSeconds }, authorize, signal, channel)
      .then(result => {
        if (!result.firstJpeg) throw new AppError('browser_frame_unavailable', 409);
        control = result.control;
        check();
        return { task: result.task, frame: result.firstJpeg, expiresAt: control.expiresAt };
      }));
    return { ready, check,
      acknowledge: () => { check().frameAt = this.now(); },
      capture: () => this.track(this.controlRealBrowser(taskId, 'jpeg', credentials(), authorize, signal, channel)),
      click: point => this.track(this.controlRealBrowser(taskId, 'input', { ...credentials(), ...point, action: 'confirm_point' }, authorize, signal, channel)),
      handBack: () => this.track(this.controlRealBrowser(taskId, 'hand-back', { ...credentials(), decision: 'hand_back' }, authorize, signal, channel)),
      detach: () => {
        const task = this.list(undefined, taskId)[0];
        const browser = this.ordinary;
        const grant = this.grants.get(taskId);
        if (task && browser?.taskId === taskId && task.version === channel.version &&
          (task.status === 'pausing' || task.status === 'rechecking' || (task.status === 'user_control' && grant?.channel === channel.key))) {
          browser.revoke();
          this.pause(task, '连接已断开，旧控制权已作废。');
        }
        channel.version = undefined;
      },
    };
  }

  private ordinaryControl(id: string, task: BrowserTask, value: Record<string, unknown>, channel?: BrowserChannel) {
    const { grant } = this.control(id, value);
    if (grant.channel !== channel?.key || value.pageId !== task.pageId || grant.expiresAt <= this.now() || grant.frameAt + 10000 <= this.now()) {
      throw new AppError('browser_control_invalid', 403);
    }
    return grant;
  }

  private controlRealBrowser(id: string, action: 'jpeg', raw: unknown, authorize: () => void, signal: AbortSignal, channel?: BrowserChannel): Promise<RealBrowserJpegFrame>;
  private controlRealBrowser(id: string, action: 'acquire', raw: unknown, authorize: () => void, signal: AbortSignal, channel?: BrowserChannel): Promise<RealAcquisition>;
  private controlRealBrowser(id: string, action: 'input', raw: unknown, authorize: () => void, signal: AbortSignal, channel?: BrowserChannel): Promise<RealInputResult>;
  private controlRealBrowser(id: string, action: 'hand-back', raw: unknown, authorize: () => void, signal: AbortSignal, channel?: BrowserChannel): Promise<BrowserTask>;
  private controlRealBrowser(id: string, action: BrowserOwnerAction, raw: unknown, authorize: () => void, signal: AbortSignal): Promise<RealBrowserResult>;
  private async controlRealBrowser(id: string, action: BrowserOwnerAction | 'jpeg', raw: unknown, authorize: () => void,
    signal: AbortSignal, channel?: BrowserChannel): Promise<RealBrowserResult> {
    if (!this.chromiumPath) throw new AppError('browser_real_disabled', 409);
    if (signal.aborted || this.lifetime.signal.aborted) throw new AppError('browser_connection_lost', 409);
    authorize();
    const task = this.get(id);
    const browser = this.ordinary?.taskId === id ? this.ordinary : undefined;
    if (task.synthetic || action === 'simulate') throw new AppError('browser_invalid_mode', 409);
    if (action === 'cancel') {
      const value = strictFields(raw, ['version', 'decision']);
      if (value.version !== task.version || value.decision !== 'cancel') throw new AppError('browser_stale', 409);
      if (browser) this.closeOrdinary(browser);
      return this.pause({ ...task, frameAvailable: false, sessionValid: false }, '浏览器任务已停止。', 'cancelled');
    }
    if (!browser || this.ordinaryClosing || browser.lost) throw new AppError('session_lost', 409);

    if (action === 'acquire') {
      const value = strictFields(raw, ['version', 'decision', 'ttlSeconds']);
      const ttl = value.ttlSeconds ?? 60;
      if (value.version !== task.version || task.status !== 'waiting_user') throw new AppError('browser_stale', 409);
      if (value.decision !== 'takeover' || !Number.isSafeInteger(ttl) || (ttl as number) < 15 || (ttl as number) > 120) throw new AppError('invalid_browser_grant');
      if (browser.busy) throw new AppError('browser_busy', 409);
      const pausing = this.pause(task, '正在核对原浏览器页面。', 'pausing');
      if (channel) channel.version = pausing.version;
      const check = this.ordinaryGuard(pausing, authorize, signal, browser);
      browser.busy = true;
      try {
        const deviceId = 'paired-owner', token = randomBytes(32).toString('base64url'), grantId = randomUUID();
        const { frame, expiresAt } = await browser.acquire(deviceId, (ttl as number) * 1000, check);
        const firstJpeg = channel ? await browser.jpegFrame(check) : undefined;
        check();
        this.grants.set(id, { digest: digest(token), deviceId, grantId, expiresAt, frameAt: this.now(), sequence: 0, ...(channel ? { channel: channel.key } : {}) });
        const controlled = this.save({ ...pausing, lease: { deviceId, grantId, expiresAt }, reason: '现在只有你能操作原浏览器页面。' }, 'user_control');
        if (channel) channel.version = controlled.version;
        return { task: controlled, control: { token, grantId, deviceId, expiresAt, pageId: task.pageId }, frame, ...(firstJpeg ? { firstJpeg } : {}) };
      } catch (error) {
        this.failOrdinary(browser, pausing, error);
        throw error instanceof AppError ? error : new AppError('browser_frame_unavailable', 409);
      } finally { browser.busy = false; }
    }

    const fields = ['deviceId', 'grantId', 'token', 'pageId'];
    if (action === 'input') fields.push('sequence', 'action', 'x', 'y', 'frameSequence', 'viewportGeneration');
    if (action === 'hand-back') fields.push('decision');
    const value = strictFields(raw, fields);
    const checkControl = () => this.ordinaryControl(id, task, value, channel);
    const grant = checkControl();
    if (action === 'disconnect') {
      browser.revoke();
      return this.pause(task, '连接已断开，旧控制权已作废。');
    }
    if (browser.busy) throw new AppError('browser_busy', 409);
    let point: FramedPoint | undefined;
    if (action === 'input') {
      if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) <= grant.sequence) throw new AppError('invalid_browser_input');
      if (value.action === 'confirm_point') point = browser.framedPoint(value);
      else if (value.action !== 'confirm_verification' || ['x', 'y', 'frameSequence', 'viewportGeneration'].some(field => Object.hasOwn(value, field))) {
        throw new AppError('invalid_browser_input');
      }
    }
    if (action === 'hand-back' && value.decision !== 'hand_back') throw new AppError('explicit_handback_required', 409);
    const current = action === 'hand-back' ? this.pause(task, '正在复查原会话与原页面。', 'rechecking') : task;
    if (channel) channel.version = current.version;
    const check = this.ordinaryGuard(current, authorize, signal, browser, action === 'hand-back' ? undefined : checkControl);
    browser.busy = true;
    try {
      check();
      if (action === 'hand-back') {
        const returned = await browser.handBack(check);
        check();
        return this.save({ ...current, verified: true, verifiedDocumentId: returned.documentId, lastRecheckedAt: returned.observedAt,
          reason: '同一浏览器页面复查通过。' }, 'running');
      }
      if (action === 'jpeg') {
        const frame = await browser.jpegFrame(check);
        check();
        if (!channel) grant.frameAt = this.now();
        return frame;
      }
      if (action === 'input') grant.sequence = value.sequence as number;
      const frame = await (point ? browser.clickAt(point, check) : action === 'input' ? browser.click(check) : browser.frame(check));
      check();
      if (!channel) grant.frameAt = this.now();
      return action === 'input' ? { handled: true, frame } : frame;
    } catch (error) {
      if (error instanceof AppError && error.code === 'browser_verification_required') {
        check();
        return this.pause(current, '原页面仍需要验证。');
      }
      if (!(error instanceof AppError && error.code === 'browser_verification_complete')) this.failOrdinary(browser, current, error);
      throw error instanceof AppError ? error : new AppError('browser_control_interrupted', 409);
    } finally { browser.busy = false; }
  }

  private ordinaryGuard(task: BrowserTask, authorize: () => void, signal: AbortSignal, browser = this.ordinary, checkControl?: () => void) {
    return () => {
      if (signal.aborted || this.lifetime.signal.aborted) throw new AppError('browser_connection_lost', 409);
      authorize();
      browser?.authorize();
      if (this.ordinary !== browser || this.ordinaryClosing || this.get(task.id).version !== task.version) throw new AppError('browser_stale', 409);
      checkControl?.();
    };
  }

  private failOrdinary(browser: OrdinaryBrowser, task: BrowserTask, error?: unknown) {
    const current = this.list(undefined, task.id)[0];
    if (current?.version !== task.version) return;
    this.closeOrdinary(browser);
    // A lease sweep can see the original model deadline before its pending read wakes up.
    const modelEnded = error instanceof AppError && ['browser_wait_expired', 'browser_verification_interrupted'].includes(error.code);
    const reason = modelEnded ? '原模型回合未能继续，浏览器任务已停止。'
      : error instanceof AppError && error.code === 'browser_connection_lost' ? '控制连接已中断，原页面已停止。'
      : '原浏览器页面已失效，需要重新核对。';
    this.pause({ ...current, frameAvailable: false, sessionValid: false }, reason, modelEnded ? 'cancelled' : 'session_lost');
  }

  private closeOrdinary(browser: OrdinaryBrowser) {
    if (this.ordinary !== browser || this.ordinaryClosing) return;
    browser.revoke();
    this.ordinaryClosing = browser.close().then(() => {
      this.ordinary = undefined;
      this.ordinaryClosing = undefined;
    });
    void this.ordinaryClosing.catch(() => undefined);
  }

  private sweepOrdinary(task: BrowserTask) {
    const browser = this.ordinary;
    if (!browser || browser.taskId !== task.id || this.ordinaryClosing) return;
    try { browser.authorize(); }
    catch (error) { this.failOrdinary(browser, task, error); return; }
    if (browser.lost) { this.failOrdinary(browser, task); return; }
    if (task.status === 'user_control') {
      const grant = this.grants.get(task.id);
      if (!grant || grant.expiresAt <= this.now() || grant.frameAt + 10000 <= this.now()) {
        browser.revoke();
        this.pause(task, '接管授权或页面观察已过期，请重新接管。');
      }
    }
  }

  acquire(id: string, raw: unknown, authorize?: () => void) { return this.track(this.acquireGrant(id, raw, authorize)); }
  private async acquireGrant(id: string, raw: unknown, authorize?: () => void) {
    this.store.permissions.assertWork('browser', id, 'site:browser-demo');
    const value = strictFields(raw, ['version', 'decision', 'deviceId', 'ttlSeconds']);
    const deviceId = simulatedDeviceId(value.deviceId), ttl = value.ttlSeconds ?? 60;
    if (!Number.isSafeInteger(ttl) || (ttl as number) < 15 || (ttl as number) > 120 || value.decision !== 'takeover') throw new AppError('invalid_browser_grant');
    this.sweep();
    const pausing = this.store.atomic(() => {
      const task = this.get(id);
      if (task.status !== 'waiting_user' || task.version !== value.version) throw new AppError('browser_stale', 409);
      return this.pause(task, '正在暂停页面读取和自动输入，等在途动作退出。', 'pausing');
    });
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      Promise.allSettled([...(this.inflight.get(id) ?? [])].map((operation) => operation.done)).then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), this.settleTimeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    this.recheckAuthority(pausing,authorize);
    const result = this.store.atomic(() => {
      this.store.permissions.assertWork('browser', id, 'site:browser-demo');
      const task = this.get(id);
      if (task.version !== pausing.version || task.status !== 'pausing' || this.lifetime.signal.aborted) throw new AppError('browser_stale', 409);
      if (!settled || this.inflight.get(id)?.size) { this.pause(task, '在途动作尚未退出，控制权没有开放。请稍后重新接管。'); return { error: 'browser_still_pausing' } as const; }
      // Validate a frame before issuing control. No automation read is used for this viewer.
      let frame: SyntheticFrame;
      try { frame = this.adapter.frame(task); } catch { this.pause(task, '模拟画面不可用，远程输入已停止。'); return { error: 'browser_frame_unavailable' } as const; }
      const token = randomBytes(32).toString('base64url'), grantId = randomUUID(), expiresAt = this.now() + (ttl as number) * 1000;
      this.grants.set(id, { digest: digest(token), deviceId, grantId, expiresAt, frameAt: this.now(), sequence: 0 });
      const controlled = this.save({ ...task, reason: '现在只有你能操作；助手已暂停读取和输入。', lease: { deviceId, grantId, expiresAt } }, 'user_control');
      return { task: controlled, control: { token, grantId, deviceId, expiresAt }, frame };
    });
    if ('error' in result) throw new AppError(result.error, 409);
    return result;
  }
  private recheckAuthority(task: BrowserTask, authorize?: () => void) {
    try { authorize?.(); } catch (error) {
      const current=this.list(undefined,task.id)[0];
      if (current?.version===task.version) this.pause(current,'任务授权已变化，控制继续暂停。');
      throw error;
    }
  }
  private control(id: string, value: Record<string, unknown>): { task: BrowserTask; grant: ControlGrant } {
    this.store.permissions.assertWork('browser', id, 'site:browser-demo');
    const task = this.get(id), grant = this.grants.get(id);
    if (task.status !== 'user_control' || !grant || task.lease?.grantId !== grant.grantId || task.lease.deviceId !== grant.deviceId || task.lease.expiresAt !== grant.expiresAt
      || grant.deviceId !== value.deviceId || grant.grantId !== value.grantId
      || typeof value.token !== 'string' || value.token.length > 100 || !timingSafeEqual(grant.digest, digest(value.token))) throw new AppError('browser_control_invalid', 403);
    return { task, grant };
  }
  frame(id: string, raw: unknown): SyntheticFrame {
    const value = strictFields(raw, ['deviceId', 'grantId', 'token']);
    this.sweep();
    const result = this.store.atomic(() => {
      const { task, grant } = this.control(id, value);
      try { const frame = this.adapter.frame(task); grant.frameAt = this.now(); return frame; }
      catch { this.pause(task, '画面已失效，远程输入已停止。'); return null; }
    });
    if (!result) throw new AppError('browser_frame_unavailable', 409);
    return result;
  }
  input(id: string, raw: unknown) {
    // No raw password/code/text fields exist. Reject unknown fields before any adapter call.
    const value = strictFields(raw, ['deviceId', 'grantId', 'token', 'sequence', 'action']);
    this.sweep();
    const result = this.store.atomic(() => {
      const { task, grant } = this.control(id, value);
      if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) <= grant.sequence || !['complete_demo', 'private_demo'].includes(String(value.action))) throw new AppError('invalid_browser_input');
      grant.sequence = value.sequence as number;
      try {
        this.adapter.frame(task);
        const result = this.adapter.userAction(task, value.action as 'complete_demo' | 'private_demo');
        this.save({ ...task, verified: result.verified });
        return { handled: true, message: '模拟操作已处理。交回后助手会重新检查页面。' };
      } catch { this.pause(task, '画面不可用，远程输入已停止。'); return null; }
    });
    if (!result) throw new AppError('browser_frame_unavailable', 409);
    return result;
  }
  disconnect(id: string, raw: unknown): BrowserTask {
    const value = strictFields(raw, ['deviceId', 'grantId', 'token']);
    this.sweep();
    return this.store.atomic(() => this.pause(this.control(id, value).task, '连接已断开，旧控制权已作废。请重新接管或继续等待。'));
  }
  handBack(id: string, raw: unknown, authorize?: () => void): Promise<BrowserTask> { return this.track(this.returnControl(id, raw, authorize)); }
  private async returnControl(id: string, raw: unknown, authorize?: () => void): Promise<BrowserTask> {
    const value = strictFields(raw, ['deviceId', 'grantId', 'token', 'decision']);
    if (value.decision !== 'hand_back') throw new AppError('explicit_handback_required', 409);
    this.sweep();
    const task = this.store.atomic(() => this.pause(this.control(id, value).task, '正在重新检查同一个浏览器会话与页面。', 'rechecking'));
    let observation: BrowserObservation | null = null;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.settleTimeoutMs)]);
    try {
      observation = await new Promise<BrowserObservation>((resolve, reject) => {
        const abort = () => reject(new AppError('browser_recheck_failed'));
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => { signal.throwIfAborted(); authorize?.(); return this.adapter.inspectAfterReturn(task, signal); })
          .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });
    } catch { /* Never serialize a page, an adapter error or private input. */ }
    this.recheckAuthority(task,authorize);
    return this.store.atomic(() => {
      const current = this.get(id);
      if (current.status !== 'rechecking' || current.version !== task.version) return current;
      if (!this.store.permissions.check('browser', id, 'site:browser-demo')) return this.pause(current, '站点授权或记忆已更新，任务继续暂停。');
      if (!observation) return this.pause(current, '页面复查未完成，助手继续暂停。请重新接管后再交回。');
      if (!observation.sessionValid || observation.browserSessionId !== task.browserSessionId || observation.pageId !== task.pageId) return this.retireCatalog(current, '原会话或页面已失效。已完成步骤保留，重新开始前需核对。', 'session_lost');
      return this.save({ ...current, verified: observation.verified, lastRecheckedAt: this.now(),
        reason: observation.verified ? '同一页面复查通过，助手可以继续获准的操作；发送或提交仍需另行确认。' : '页面仍需要验证，助手继续暂停。' }, observation.verified ? 'running' : 'waiting_user');
    });
  }
  simulate(id: string, raw: unknown): BrowserTask {
    const value = strictFields(raw, ['version', 'decision', 'fault']);
    return this.store.atomic(() => {
      const task = this.get(id);
      if (task.version !== value.version || value.decision !== 'simulate' || !['freeze', 'session_lost', 'reconnect'].includes(String(value.fault)) || ['cancelled', 'session_lost', 'pausing', 'rechecking'].includes(task.status)) throw new AppError('browser_stale', 409);
      if (value.fault === 'reconnect') return this.pause({ ...task, frameAvailable: true }, '模拟连接已恢复，仍等你重新接管。');
      if (value.fault === 'session_lost') return this.retireCatalog({ ...task, frameAvailable: false, sessionValid: false },
        '原模拟会话已失效，重新开始前需核对已完成步骤。', 'session_lost');
      return this.pause({ ...task, frameAvailable: false }, '模拟画面冻结，旧输入立即失效。');
    });
  }
  cancel(id: string, raw: unknown): BrowserTask {
    const value = strictFields(raw, ['version', 'decision']);
    return this.store.atomic(() => {
      const task = this.get(id);
      if (task.version !== value.version || value.decision !== 'cancel') throw new AppError('browser_stale', 409);
      return this.retireCatalog(task, '模拟浏览器任务已停止，不会自动重启。', 'cancelled');
    });
  }
  sweep(): void {
    this.store.atomic(() => {
      for (const task of this.list()) {
        if (!this.openSession(task)) continue;
        if (!task.synthetic) { this.sweepOrdinary(task); continue; }
        if (!this.store.permissions.check('browser', task.id, 'site:browser-demo')) {
          if (task.status !== 'waiting_user' || task.lease || !task.reason.includes('授权或记忆')) this.pause(task, '站点授权或记忆已更新，后续读取和输入已暂停。');
          continue;
        }
        if (task.status === 'user_control') {
          const grant = this.grants.get(task.id);
          if (!grant || grant.expiresAt <= this.now() || grant.frameAt + 10000 <= this.now()) this.pause(task, '接管授权或画面已过期，旧输入已停止。请重新接管。');
        }
      }
    });
  }
  recover(): void {
    this.grants.clear();
    this.store.atomic(() => {
      for (const task of this.list(undefined, undefined, true)) {
        if (!task.synthetic && this.openSession(task)) this.pause({ ...task, frameAvailable: false, sessionValid: false }, '服务重启后原浏览器页面不可用。', 'session_lost');
        else if (task.catalogSession && this.openSession(task)) this.retireCatalog(task, '服务重启后原演练页面不可用。', 'session_lost');
        else if (['user_control', 'pausing', 'rechecking'].includes(task.status)) this.pause(task, '服务重启后旧控制权已作废，助手保持暂停。请重新接管。');
      }
    });
  }
  start() { this.recover(); this.timer = setInterval(() => this.sweep(), 1000); this.timer.unref(); }
  async close() {
    clearInterval(this.timer); this.lifetime.abort();
    if (this.ordinary) this.closeOrdinary(this.ordinary);
    this.store.atomic(() => {
      for (const task of this.list()) {
        if (!task.synthetic && this.openSession(task)) this.pause({ ...task, frameAvailable: false, sessionValid: false }, '控制服务已关闭，原浏览器页面不可用。', 'session_lost');
        else if (task.catalogSession && this.openSession(task)) this.retireCatalog(task, '控制服务已关闭，原演练页面不可用。', 'session_lost');
        else if (['user_control', 'pausing', 'rechecking'].includes(task.status)) this.pause(task, '控制服务已关闭，旧控制权作废，助手保持暂停。');
      }
    });
    this.grants.clear();
    await Promise.allSettled([...this.pending]);
    await this.ordinaryClosing;
  }
}
