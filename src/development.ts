import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { StateStore } from './state.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import { shortText } from './life-state.js';
import { strictFields } from './timetable-import.js';
import { textRedactor } from './logger.js';
import { localCalendar } from './calendar.js';
import { inside } from './workspace.js';
import { digest, filesDigest, readArtifactFiles, checkArtifacts, type ArtifactEvidence } from './development-artifacts.js';
import { ExecutorFault, type BeforeDispatch, type DevelopmentExecutor, type ExecutorHandle, type ExecutorInstruction, type ExecutorSnapshot } from './development-executor.js';
import { MockDevelopmentExecutor } from './mock-development-executor.js';
import { WakeBook } from './wake.js';
import { FileService } from './files.js';
import { ApprovalNotifications } from './approval-notifications.js';
import { HOUYUTING } from './fixtures/houyuting.js';
import { HOUYUTING_COMMAND, HOUYUTING_RISK, HOUYUTING_UPDATE, HOUYUTING_WORKSPACE, assertHouyutingDraft, houyutingDraft, houyutingOrigin, houyutingProjection, type HouyutingState } from './development-sample.js';

export const DEVELOPMENT_LABELS = { working: '正在处理', waiting_user: '等你操作', checking: '正在检查', awaiting_acceptance: '等你确认结果', confirmed: '已确认', needs_redo: '需要重做', stopped: '已停止' } as const;
export type DevelopmentStatus = keyof typeof DEVELOPMENT_LABELS;
export interface DevelopmentTask {
  id: string; sessionId: string; title: string; workspace: string; engine: DevelopmentExecutor['kind'];
  version: string; status: DevelopmentStatus; requestKey: string; threadId: string | null; turnId: string | null;
  owned: boolean; instructionVersion: number; target: string; targetRevision: string;
  artifactVersion: string | null; summary: string; blocker: string | null; nextStep: string;
  createdAt: number; updatedAt: number;
  sourceTurnId?: string; houyuting?: HouyutingState;
}
export interface DevelopmentInstruction extends ExecutorInstruction {
  taskId: string; requestKey: string; mode: 'auto' | 'interrupt'; status: 'queued' | 'dispatching' | 'delivered' | 'unknown' | 'cancelled';
  receivedTurnId: string | null; deliveredTurnId: string | null; delivery: 'same_turn' | 'next_turn' | 'after_interrupt' | null;
  createdAt: number; deliveredAt: number | null;
  wakeOccurrenceId?: string;
}
export interface DevelopmentEvent { at: number; kind: string; message: string; instructionId?: string; turnId?: string }
export interface TrialDelivery { id: string; taskId: string; version: string; targetRevision: string; createdAt: number; trialUrl: string; downloadUrl: string }
interface Decision { id: string; taskId: string; artifactVersion: string; targetRevision: string; decision: 'accept' | 'redo'; at: number }
type DevelopmentConfig = Pick<AppConfig, 'workspaceDir'>;
type DevelopmentTaskRow = Pick<DevelopmentTask, 'status' | 'version'> & { payload: string };
interface StoppedWriter { task: DevelopmentTask; workspace: string; deleted: boolean }

function taskFromRow({ payload, status, version }: DevelopmentTaskRow): DevelopmentTask {
  return { ...JSON.parse(payload) as DevelopmentTask, status, version };
}

/** Durable task authority; workers and DSH tools read/write the same ledger. */
export class DevelopmentService {
  private readonly adapters: Map<string, DevelopmentExecutor>;
  private readonly clean: (text: string) => string;
  private readonly owner = randomUUID();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly lateAdmissions = new Map<string, ExecutorSnapshot>();
  private readonly lifetime = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  readonly wake: WakeBook;
  constructor(readonly store: StateStore, private readonly config: DevelopmentConfig,
    adapters: DevelopmentExecutor[] = [new MockDevelopmentExecutor(store)], secrets: readonly string[] = [], private readonly now = Date.now, readonly timeZone = 'Asia/Shanghai') {
    this.adapters = new Map(adapters.map((adapter) => [adapter.kind, adapter]));
    this.clean = (text) => store.life.sanitize(store.life.protectedText(textRedactor(secrets)(text)));
    this.wake = new WakeBook(store, now);
  }
  capabilities() { return { engines: [...this.adapters.values()].map(({ kind, capabilities }) => ({ kind, ...capabilities })), reserved: ['dsh', 'zcode'], deployment: false, syntheticOnly: true }; }
  private safeText(value: unknown, max = 200): string {
    const text = shortText(value, max); if (this.clean(text) !== text) throw new AppError('development_sensitive_input'); return text;
  }
  /** Only a dedicated sample subtree is eligible; callers cannot name system/project/control paths. */
  workspace(slug: unknown): string {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,59}$/.test(slug)) throw new AppError('invalid_development_workspace');
    const root = realpathSync(this.config.workspaceDir);
    let path = root;
    for (const part of ['development', slug]) {
      path = join(path, part); mkdirSync(path, { recursive: true, mode: 0o700 });
      if (lstatSync(path).isSymbolicLink() || !inside(root, realpathSync(path))) throw new AppError('invalid_development_workspace');
    }
    return realpathSync(path);
  }
  private location(row: DevelopmentTask): string {
    const path = this.workspace(row.workspace);
    const saved = this.store.db.prepare('SELECT workspace FROM development_tasks WHERE id=?').get(row.id) as { workspace: string };
    if (saved.workspace !== path) throw new AppError('development_workspace_changed', 409);
    return path;
  }
  list(sessionId?: string): DevelopmentTask[] {
    if (sessionId) this.store.session(sessionId);
    return (this.store.db.prepare(`SELECT t.payload,t.status,t.version FROM development_tasks t JOIN sessions s ON s.id=t.sessionId WHERE s.deletedAt IS NULL ${sessionId ? 'AND t.sessionId=?' : ''} ORDER BY t.rowid`).all(...(sessionId ? [sessionId] : [])) as DevelopmentTaskRow[])
      .map(taskFromRow);
  }
  private findTask(id: string): DevelopmentTask | undefined {
    const row = this.store.db.prepare(`SELECT t.payload,t.status,t.version FROM development_tasks t
      JOIN sessions s ON s.id=t.sessionId WHERE t.id=? AND s.deletedAt IS NULL`).get(id) as DevelopmentTaskRow | undefined;
    if (row) return taskFromRow(row);
  }
  get(id: string): DevelopmentTask { const row = this.findTask(id); if (!row) throw new AppError('development_task_not_found', 404); return row; }
  private save(row: DevelopmentTask): DevelopmentTask {
    const old = this.get(row.id), { version: _oldVersion, updatedAt: _oldAt, ...oldFields } = old, { version: _version, updatedAt: _at, ...fields } = row;
    if (JSON.stringify(oldFields) === JSON.stringify(fields)) return old;
    row.updatedAt = this.now(); row.version = randomUUID();
    this.store.db.prepare('UPDATE development_tasks SET status=?,version=?,payload=? WHERE id=?').run(row.status, row.version, JSON.stringify(row), row.id);
    if (row.sourceTurnId) this.store.touchTurn(row.sourceTurnId);
    return row;
  }
  instructions(id: string): DevelopmentInstruction[] {
    this.get(id);
    return this.readInstructions(id);
  }
  private readInstructions(id: string): DevelopmentInstruction[] {
    return (this.store.db.prepare('SELECT payload,status FROM development_instructions WHERE taskId=? ORDER BY revision').all(id) as { payload: string; status: DevelopmentInstruction['status'] }[]).map(({ payload, status }) => ({ ...JSON.parse(payload) as DevelopmentInstruction, status }));
  }
  private saveInstruction(row: DevelopmentInstruction): void { this.store.db.prepare('UPDATE development_instructions SET status=?,payload=? WHERE id=?').run(row.status, JSON.stringify(row), row.id); }
  private effectiveInstructions(id: string): DevelopmentInstruction[] {
    return this.instructions(id).filter((item) => !item.wakeOccurrenceId || ['delivered', 'unknown', 'dispatching'].includes(item.status));
  }
  events(id: string): DevelopmentEvent[] { this.get(id); return (this.store.db.prepare('SELECT payload FROM development_events WHERE taskId=? ORDER BY seq').all(id) as { payload: string }[]).map(({ payload }) => JSON.parse(payload) as DevelopmentEvent); }
  private event(row: DevelopmentTask, key: string, kind: string, message: string, extra: Pick<DevelopmentEvent, 'instructionId' | 'turnId'> = {}): void {
    this.store.db.prepare('INSERT OR IGNORE INTO development_events(taskId,eventKey,payload) VALUES(?,?,?)').run(row.id, key, JSON.stringify({ at: this.now(), kind, message, ...extra }));
  }
  private reserve(row: DevelopmentTask): void {
    const path = this.location(row), writer = this.store.db.prepare('SELECT taskId FROM development_writers WHERE workspace=?').get(path) as { taskId: string } | undefined;
    if (writer && writer.taskId !== row.id) throw new AppError('development_workspace_busy', 409);
    this.store.db.prepare('INSERT OR IGNORE INTO development_writers VALUES(?,?)').run(path, row.id);
  }
  private release(id: string): void { this.store.db.prepare('DELETE FROM development_writers WHERE taskId=?').run(id); }
  private adapter(row: DevelopmentTask) { const adapter = this.adapters.get(row.engine); if (!adapter) throw new AppError('development_executor_unavailable', 503); return adapter; }
  private handle(row: DevelopmentTask): ExecutorHandle { if (!row.threadId) throw new AppError('development_session_unknown', 409); return { threadId: row.threadId, workspace: this.location(row) }; }
  create(raw: unknown): DevelopmentTask {
    return this.createTask(raw);
  }
  createHouyuting(sessionId: string, sourceTurnId: string): DevelopmentTask {
    return this.store.atomic(() => {
      const turn = this.store.activeTurn(sessionId);
      if (!turn || turn.status !== 'running' || turn.id !== sourceTurnId || turn.message !== HOUYUTING_COMMAND
        || this.store.session(sessionId).archived || !(this.adapters.get('mock') instanceof MockDevelopmentExecutor)) {
        throw new AppError('explicit_development_request_required', 409);
      }
      this.store.permissions.assertTurn(turn.id);
      return this.createTask({ sessionId, requestKey: turn.id, workspace: `houyuting-${turn.id}`, title: HOUYUTING.conversation.title,
        instruction: HOUYUTING.intent, engine: 'mock', decision: 'start_synthetic' }, turn.id);
    });
  }
  private createTask(raw: unknown, sourceTurnId?: string): DevelopmentTask {
    if (this.stopping) throw new AppError('service_stopping', 503);
    const value = strictFields(raw, ['sessionId', 'requestKey', 'workspace', 'title', 'instruction', 'engine', 'decision']);
    if (value.decision !== 'start_synthetic') throw new AppError('explicit_development_request_required', 409);
    const sessionId = shortText(value.sessionId); this.store.session(sessionId);
    const requestKey = this.requestKey(value.requestKey), workspace = this.safeText(value.workspace, 60);
    if (!sourceTurnId && HOUYUTING_WORKSPACE.test(workspace)) throw new AppError('invalid_development_workspace');
    const path = this.workspace(workspace);
    const title = this.safeText(value.title, 100), text = this.safeText(value.instruction, 1000);
    const engine = value.engine ?? 'mock'; if (!this.adapters.has(String(engine))) throw new AppError('development_executor_unavailable', 503);
    return this.store.atomic(() => {
      const old = this.list(sessionId).find((task) => task.requestKey === requestKey);
      if (old) {
        if (old.workspace !== workspace || old.title !== title || old.engine !== engine || old.sourceTurnId !== sourceTurnId || this.instructions(old.id)[0]?.text !== text) throw new AppError('development_key_conflict', 409);
        return old;
      }
      if (this.store.db.prepare('SELECT 1 FROM development_tasks WHERE workspace=?').get(path)) throw new AppError('development_workspace_busy', 409);
      const row: DevelopmentTask = { id: randomUUID(), sessionId, requestKey, title, workspace, engine: engine as DevelopmentTask['engine'], version: randomUUID(), status: 'working',
        threadId: null, turnId: null, owned: false, instructionVersion: 0, target: '本机试用', targetRevision: randomUUID(), artifactVersion: null,
        summary: '任务已记录，准备交给执行器。', blocker: null, nextStep: '生成虚构清单并按验收项检查。', createdAt: this.now(), updatedAt: this.now(),
        ...(sourceTurnId ? { sourceTurnId, houyuting: { current: { displayVersion: '02' as const, fileId: null, version: null }, draft: null, approval: null, receipt: null } } : {}) };
      this.store.db.prepare('INSERT INTO development_tasks VALUES(?,?,?,?,?,?,?,?)').run(row.id, sessionId, path, row.engine, row.status, row.version, requestKey, JSON.stringify(row));
      this.store.permissions.bind('development', row.id, 'development:local');
      this.reserve(row); this.addInstruction(row, requestKey, text, 'auto'); this.event(row, 'created', 'created', '已交办虚构清单，客户端关闭后服务端仍会继续。');
      return this.get(row.id);
    });
  }
  private requestKey(value: unknown): string {
    const key = this.safeText(value);
    if (key.startsWith('wake:')) throw new AppError('invalid_development_request_key');
    return key;
  }
  private addInstruction(row: DevelopmentTask, requestKey: string, text: string, mode: DevelopmentInstruction['mode'], wakeOccurrenceId?: string): DevelopmentInstruction {
    const latest = this.store.db.prepare('SELECT COALESCE(MAX(revision),0) AS n FROM development_instructions WHERE taskId=?').get(row.id) as { n: number };
    const instruction: DevelopmentInstruction = { id: randomUUID(), taskId: row.id, requestKey, revision: latest.n + 1, text, mode, status: wakeOccurrenceId ? 'dispatching' : 'queued',
      receivedTurnId: row.turnId, deliveredTurnId: null, delivery: null, createdAt: this.now(), deliveredAt: null, ...(wakeOccurrenceId ? { wakeOccurrenceId } : {}) };
    this.store.db.prepare('INSERT INTO development_instructions VALUES(?,?,?,?,?,?)').run(instruction.id, row.id, requestKey, instruction.revision, instruction.status, JSON.stringify(instruction));
    if (wakeOccurrenceId) return instruction;
    row.instructionVersion = instruction.revision; row.artifactVersion = null; row.status = 'working'; row.summary = '新要求已记录，正在核对送达方式。'; row.blocker = null; row.nextStep = mode === 'interrupt' ? '先停下当前操作，再沿原会话继续。' : '把要求交给当前轮；外部任务等本轮结束后转达。';
    this.save(row); this.event(row, `received:${instruction.id}`, 'instruction_received', '新要求已在服务端记录。', { instructionId: instruction.id, ...(row.turnId ? { turnId: row.turnId } : {}) }); return instruction;
  }
  instruct(id: string, raw: unknown): DevelopmentInstruction {
    const value = strictFields(raw, ['sessionId', 'requestKey', 'text', 'mode']);
    const text = this.safeText(value.text, 1000), requestKey = this.requestKey(value.requestKey);
    if (value.mode !== undefined && !['auto', 'interrupt'].includes(String(value.mode))) throw new AppError('invalid_development_instruction');
    const mode = value.mode === 'interrupt' ? 'interrupt' : 'auto';
    return this.store.atomic(() => {
      const row = this.get(id);
      if (row.sessionId !== value.sessionId || row.status === 'stopped') throw new AppError('development_task_stopped_or_wrong_session', 409);
      const old = this.instructions(id).find((item) => item.requestKey === requestKey);
      if (old) { if (old.text !== text || old.mode !== mode) throw new AppError('development_key_conflict', 409); return old; }
      if (row.houyuting && (text !== HOUYUTING_UPDATE || row.houyuting.draft?.displayVersion !== '03'
        || row.instructionVersion !== 1 || row.houyuting.receipt || this.store.session(row.sessionId).archived || !houyutingOrigin(this.store, row))) throw new AppError('houyuting_update_unavailable', 409);
      if (this.instructions(id).length >= 100) throw new AppError('development_instruction_limit', 429);
      this.store.permissions.bind('development', row.id, 'development:local');
      this.invalidateHouyuting(row);
      this.reserve(row); return this.addInstruction(row, requestKey, text, mode);
    });
  }
  artifacts(id: string): ArtifactEvidence[] {
    this.get(id); return (this.store.db.prepare('SELECT payload FROM development_artifacts WHERE taskId=? ORDER BY rowid').all(id) as { payload: string }[]).map(({ payload }) => JSON.parse(payload) as ArtifactEvidence);
  }
  decisions(id: string): Decision[] { this.get(id); return this.store.db.prepare('SELECT * FROM development_decisions WHERE taskId=? ORDER BY rowid').all(id) as unknown as Decision[]; }
  trials(id: string): TrialDelivery[] { this.get(id); return (this.store.db.prepare('SELECT payload FROM development_trials WHERE taskId=? ORDER BY rowid').all(id) as { payload: string }[]).map(({ payload }) => JSON.parse(payload) as TrialDelivery); }
  detail(id: string) {
    const task = this.get(id);
    const { houyuting: _, ...publicTask } = task;
    return { task: publicTask, ...(task.houyuting ? { sample: houyutingProjection(this.store, task) } : {}), instructions: this.instructions(id), events: this.events(id),
      artifacts: this.artifacts(id).map(({ files, ...artifact }) => ({ ...artifact, files: files.map(({ content: _, ...file }) => file) })), decisions: this.decisions(id), trials: this.trials(id) };
  }
  wakeDetail(id: string) { this.get(id); return this.wake.detail(id); }
  createWake(id: string, raw: unknown) {
    return this.store.atomic(() => {
      const row = this.get(id);
      if (row.houyuting || !(this.adapter(row) instanceof MockDevelopmentExecutor)) throw new AppError('wake_task_unavailable', 409);
      return this.wake.create(row, raw, (text) => { this.safeText(text, 200); });
    });
  }
  changeWake(id: string, ruleId: string, raw: unknown) {
    return this.store.atomic(() => this.wake.change(this.get(id), ruleId, raw, (title) => { this.safeText(title, 200); }));
  }
  private blockedWakeResult(row: DevelopmentTask): boolean {
    const items = this.effectiveInstructions(row.id);
    return items.some((item) => {
      if (!item.wakeOccurrenceId || item.status !== 'delivered') return false;
      const occurrence = this.wake.get(item.wakeOccurrenceId);
      if (!occurrence || occurrence.status === 'held') return true;
      if (occurrence.status === 'completed') return false;
      const verdict = this.wake.check(occurrence, row);
      if (!('reason' in verdict)) return false;
      this.wake.set(occurrence.id, 'held', verdict.reason);
      return true;
    });
  }
  private holdWakeResult(row: DevelopmentTask): DevelopmentTask {
    row.status = 'waiting_user';
    row.summary = '自动续办的结果暂未发布。';
    row.blocker = '执行器已接收，原规则或授权已失效；请核对在途结果。';
    row.nextStep = '已发布的成果仍按原版本记录。';
    return this.save(row);
  }
  async verify(id: string): Promise<DevelopmentTask> {
    const initial = this.get(id);
    if (initial.status === 'stopped') return initial;
    this.store.permissions.assertWork('development', id, 'development:local');
    const inputs = this.effectiveInstructions(id);
    if (inputs.some((item) => item.status !== 'delivered')) throw new AppError('development_instructions_pending', 409);
    if (this.blockedWakeResult(initial)) return this.holdWakeResult(initial);
    if (!initial.artifactVersion) this.save({ ...initial, status: 'checking', summary: '执行器已回报，正在直接读取文件并逐项检查。', blocker: null, nextStep: '核对清单数据、页面内容和最新要求。' });
    let files: ArtifactEvidence['files'] = [], checks: ArtifactEvidence['checks'];
    try {
      if (initial.threadId) await this.call((signal) => {
        if (this.get(id).status === 'stopped') throw new ExecutorFault('not_dispatched');
        return this.adapter(initial).collect(this.handle(initial), signal);
      });
      if (this.get(id).status === 'stopped') throw new ExecutorFault('not_dispatched');
      files = await readArtifactFiles(this.location(initial));
      if (files.some((file) => this.clean(file.content) !== file.content)) { files = []; throw new AppError('artifact_sensitive'); }
      checks = checkArtifacts(files, inputs, Boolean(initial.houyuting));
    } catch { checks = [{ name: '实际文件可安全读取', passed: false, detail: '文件缺失、内容不安全或正在改变。未采用执行器的自报结果。' }]; }
    const sourceDigest = filesDigest(files), version = digest(JSON.stringify([sourceDigest, initial.instructionVersion, initial.targetRevision]));
    const evidence: ArtifactEvidence = { version, instructionVersion: initial.instructionVersion, targetRevision: initial.targetRevision, checkedAt: this.now(), sourceDigest, files, checks, passed: checks.every((check) => check.passed) };
    return this.store.atomic(() => {
      const current = this.get(id);
      this.store.permissions.assertWork('development', id, 'development:local');
      if (current.status === 'stopped' || this.stopping || current.instructionVersion !== initial.instructionVersion || current.targetRevision !== initial.targetRevision) return current;
      if (this.blockedWakeResult(current)) return this.holdWakeResult(current);
      this.store.db.prepare('INSERT OR IGNORE INTO development_artifacts VALUES(?,?,?)').run(id, version, JSON.stringify(evidence));
      current.artifactVersion = version; current.blocker = evidence.passed ? null : '实际产物没有通过全部验收项，已要求返工。';
      const accepted = this.decisions(id).some((decision) => decision.artifactVersion === version && decision.targetRevision === current.targetRevision && decision.decision === 'accept');
      const redo = this.decisions(id).some((decision) => decision.artifactVersion === version && decision.targetRevision === current.targetRevision && decision.decision === 'redo');
      current.status = evidence.passed ? redo ? 'needs_redo' : accepted ? 'confirmed' : 'awaiting_acceptance' : 'needs_redo';
      current.summary = evidence.passed ? redo ? '你已要求这一版继续修改。' : accepted ? '你已确认这一版结果。' : '独立检查通过，等你试用并决定是否满意。' : '执行器声称完成，但实际检查没有通过。';
      current.nextStep = current.status === 'needs_redo' ? '沿原会话追加修复要求，完成后重新检查。' : current.status === 'confirmed' ? '保留同版文件；正式部署仍需另行授权。' : '准备这一版试用，打开页面、下载文件，再确认结果。';
      if (current.houyuting && evidence.passed && houyutingOrigin(this.store, current)) this.publishHouyuting(current, evidence);
      this.save(current); this.release(id);
      const key = `checked:${version}:${evidence.passed}`;
      const old = this.store.db.prepare('SELECT 1 FROM development_events WHERE taskId=? AND eventKey=?').get(id, key);
      this.event(current, key, evidence.passed ? 'verification_passed' : 'rework_required', current.summary);
      if (evidence.passed) for (const input of inputs) {
        if (!input.wakeOccurrenceId) continue;
        const occurrence = this.wake.get(input.wakeOccurrenceId);
        if (occurrence?.status === 'received') this.wake.set(occurrence.id, 'completed');
      }
      if (!old) {
        const calendar = localCalendar(this.now(), this.timeZone);
        this.store.delivery.enqueue({ stableKey: `development:${id}:${version}`, sessionId: current.sessionId, kind: 'development', title: current.title,
          text: `${current.summary}\n${current.nextStep}\n产物版本：${version.slice(0, 12)}。`, date: calendar.date, timeZone: this.timeZone, expiryTime: '23:59', taskId: id, artifactVersion: version });
      }
      return current;
    });
  }
  private publishHouyuting(task: DevelopmentTask, evidence: ArtifactEvidence): void {
    const state = task.houyuting!;
    if (state.draft?.artifactVersion !== evidence.version) {
      const fixture = houyutingDraft(task.instructionVersion);
      const raw = evidence.files.find(({ path }) => path === 'result.json')!;
      const file = new FileService(this.store, this, this.now).add({ sessionId: task.sessionId, taskId: task.id, turnId: task.sourceTurnId!,
        sourceVersion: evidence.version, name: fixture.name, bytes: Buffer.from(JSON.parse(raw.content).original) });
      state.draft = { displayVersion: fixture.displayVersion, fileId: file.id, version: file.version, name: file.name,
        artifactVersion: evidence.version, targetRevision: task.targetRevision };
    }
    this.offerHouyutingApproval(task, evidence);
    const approval = state.approval && this.store.approval(state.approval.id);
    if (state.receipt || approval?.status === 'denied' || approval?.status === 'expired' || approval?.status === 'cancelled' || state.draft?.displayVersion === '04') {
      task.status = state.receipt ? 'confirmed' : 'waiting_user';
      task.summary = houyutingProjection(this.store, task)?.line ?? task.summary;
      task.nextStep = state.receipt ? '可查阅同版原件和替换回执。' : '可以查阅当前演练清单和已经交付的原件。';
    } else {
      task.summary = HOUYUTING.conversation.ready;
      task.nextStep = HOUYUTING.work[3].detail;
    }
  }
  private offerHouyutingApproval(task: DevelopmentTask, evidence?: ArtifactEvidence): boolean {
    const state = task.houyuting, draft = state?.draft, origin = task.sourceTurnId;
    if (!state || state.approval || state.receipt || state.current.displayVersion !== '02' || !origin
      || draft?.displayVersion !== '03' || draft.version !== HOUYUTING.artifact.version
      || draft.artifactVersion !== task.artifactVersion || draft.targetRevision !== task.targetRevision
      || task.status !== 'awaiting_acceptance' || this.stopping || this.store.session(task.sessionId).archived
      || !this.store.permissions.check('development', task.id, 'development:local') || !houyutingOrigin(this.store, task)) return false;
    if (!evidence) {
      const saved = this.store.db.prepare('SELECT payload FROM development_artifacts WHERE taskId=? AND version=?')
        .get(task.id, draft.artifactVersion) as { payload: string } | undefined;
      if (saved) evidence = JSON.parse(saved.payload) as ArtifactEvidence;
    }
    if (!evidence?.passed || evidence.version !== draft.artifactVersion || evidence.targetRevision !== task.targetRevision
      || evidence.instructionVersion !== task.instructionVersion) return false;
    // A prior decision or invalidation is never replaced by reconciliation.
    if (this.store.operations(origin).some((op) => op.risk === HOUYUTING_RISK && op.callKey === task.id)) return false;
    try {
      assertHouyutingDraft(this.store, task, draft);
    } catch (error) {
      if (error instanceof AppError || (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    const op = this.store.createHouyutingOperation(origin, task.id);
    const approval = this.store.ask(op.id, HOUYUTING.approval.expiresAfterSimulatedSeconds * 1000);
    state.approval = { id: approval.id, draft };
    new ApprovalNotifications(this.store, this.now).enqueue(task, approval, this.timeZone);
    return true;
  }
  archiveSession(id: string, archived: boolean, version: string) {
    return this.store.atomic(() => {
      const session = this.store.archiveSession(id, archived, version);
      if (!archived) for (const task of this.list(id)) {
        if (this.offerHouyutingApproval(task)) this.save(task);
      }
      return session;
    });
  }
  private invalidateHouyuting(task: DevelopmentTask): void {
    const saved = task.houyuting?.approval;
    if (!saved) return;
    const row = this.store.approval(saved.id), op = this.store.operation(row.operationId);
    if (row.status !== 'pending' || op.status !== 'waiting_approval') return;
    this.store.cancelApproval(row.id);
    this.store.setOperation(op.id, 'invalidated');
  }
  decideHouyuting(id: string, raw: unknown) {
    const value = strictFields(raw, ['sessionId', 'version', 'decision']);
    if (typeof value.sessionId !== 'string' || typeof value.version !== 'string' || !['approve', 'deny'].includes(String(value.decision))) throw new AppError('invalid_decision');
    const approval = this.store.approval(id), op = this.store.operation(approval.operationId);
    if (approval.sessionId !== value.sessionId || op.risk !== HOUYUTING_RISK) throw new AppError('approval_not_found', 404);
    return this.store.atomic(() => {
      const task = this.get(op.callKey), state = task.houyuting!, saved = state.approval, draft = state.draft;
      this.store.permissions.assertScope('development:local');
      this.store.permissions.assertWork('development', task.id, 'development:local');
      if (!saved || saved.id !== id || task.sourceTurnId !== op.turnId || task.sessionId !== op.sessionId
        || !houyutingOrigin(this.store, task) || this.store.session(task.sessionId).archived
        || task.status !== 'awaiting_acceptance' || task.targetRevision !== saved.draft.targetRevision
        || task.artifactVersion !== saved.draft.artifactVersion || draft?.fileId !== saved.draft.fileId
        || draft.version !== saved.draft.version || draft.displayVersion !== '03' || state.current.displayVersion !== '02'
        || op.status !== 'waiting_approval') throw new AppError('approval_stale', 409);
      if (value.decision === 'approve') assertHouyutingDraft(this.store, task, draft);
      this.store.decide(id, approval.sessionId, String(value.version), value.decision as 'approve' | 'deny');
      if (value.decision === 'approve') {
        this.store.setOperation(op.id, 'running');
        if (!this.store.consume(id)) throw new AppError('approval_stale', 409);
        state.current = { displayVersion: '03', fileId: draft.fileId, version: draft.version };
        state.receipt = { id: randomUUID(), operationId: op.id, approvalId: id, taskId: task.id, fileId: draft.fileId,
          version: draft.version, previousDisplayVersion: '02', currentDisplayVersion: '03', executionCount: 1, at: this.now(), message: HOUYUTING.branches.approved.message };
        this.store.setOperation(op.id, 'succeeded');
        task.status = 'confirmed';
        task.summary = state.receipt.message;
      } else {
        this.store.setOperation(op.id, 'denied');
        task.status = 'waiting_user';
        task.summary = HOUYUTING.branches.denied.message;
      }
      task.nextStep = '可查阅当前演练清单与同版原件。';
      this.event(task, `replacement:${op.id}`, 'user_decision', task.summary);
      this.save(task);
      return houyutingProjection(this.store, task)!;
    });
  }
  private async currentArtifact(id: string, version: unknown, targetRevision: unknown): Promise<ArtifactEvidence> {
    this.store.permissions.assertWork('development', id, 'development:local');
    const row = this.get(id), artifact = this.artifacts(id).find((item) => item.version === version);
    if (!artifact || row.status === 'stopped' || row.artifactVersion !== version || row.targetRevision !== targetRevision || artifact.targetRevision !== targetRevision || artifact.instructionVersion !== row.instructionVersion || !artifact.passed || this.effectiveInstructions(id).some((item) => item.status !== 'delivered')) throw new AppError('development_artifact_stale', 409);
    let unchanged = false;
    try { const files = await readArtifactFiles(this.location(row)); unchanged = filesDigest(files) === artifact.sourceDigest && files.every((file) => this.clean(file.content) === file.content); } catch { /* No fallback to a stale snapshot. */ }
    this.store.permissions.assertWork('development', id, 'development:local');
    const latest = this.get(id);
    if (!unchanged) {
      if (latest.status !== 'stopped') { latest.artifactVersion = null; latest.status = 'checking'; latest.summary = '文件已变化，需要重新检查这一版。'; latest.nextStep = '重新验证后再准备试用或确认结果。'; this.save(latest); }
      throw new AppError('development_artifact_stale', 409);
    }
    if (latest.artifactVersion !== version || latest.targetRevision !== targetRevision || latest.instructionVersion !== artifact.instructionVersion || latest.status === 'stopped') throw new AppError('development_artifact_stale', 409);
    return artifact;
  }
  async decide(id: string, raw: unknown): Promise<DevelopmentTask> {
    if (this.get(id).houyuting) throw new AppError('houyuting_approval_required', 409);
    const value = strictFields(raw, ['sessionId', 'artifactVersion', 'targetRevision', 'decision']);
    if (!['accept', 'redo'].includes(String(value.decision))) throw new AppError('explicit_development_decision_required', 409);
    if (this.get(id).sessionId !== value.sessionId) throw new AppError('development_wrong_session', 409);
    const evidence = await this.currentArtifact(id, value.artifactVersion, value.targetRevision);
    return this.store.atomic(() => {
      this.store.permissions.assertWork('development', id, 'development:local');
      const row = this.get(id);
      if (row.artifactVersion !== evidence.version || row.targetRevision !== value.targetRevision || row.status === 'stopped') throw new AppError('development_artifact_stale', 409);
      const prior = this.decisions(id).find((item) => item.artifactVersion === evidence.version && item.targetRevision === value.targetRevision);
      if (prior && prior.decision !== value.decision) throw new AppError('development_decision_already_recorded', 409);
      this.store.db.prepare('INSERT OR IGNORE INTO development_decisions VALUES(?,?,?,?,?,?)').run(randomUUID(), id, evidence.version, row.targetRevision, value.decision as string, this.now());
      row.status = value.decision === 'accept' ? 'confirmed' : 'needs_redo'; row.summary = value.decision === 'accept' ? '你已确认这一版结果。' : '你已要求这一版继续修改。';
      row.nextStep = value.decision === 'accept' ? '同版试用文件可查看；本包不提供正式部署。' : '追加具体修改要求，沿原会话继续。';
      this.event(row, `decision:${evidence.version}:${value.decision}`, 'user_decision', row.summary); return this.save(row);
    });
  }
  async prepareTrial(id: string, raw: unknown): Promise<TrialDelivery> {
    const value = strictFields(raw, ['sessionId', 'artifactVersion', 'targetRevision', 'decision']);
    if (value.decision !== 'deliver_trial' || this.get(id).sessionId !== value.sessionId) throw new AppError('explicit_development_decision_required', 409);
    const artifact = await this.currentArtifact(id, value.artifactVersion, value.targetRevision);
    return this.store.atomic(() => {
      this.store.permissions.assertWork('development', id, 'development:local');
      const row = this.get(id);
      if (row.artifactVersion !== artifact.version || row.targetRevision !== value.targetRevision || !['awaiting_acceptance', 'confirmed'].includes(row.status)) throw new AppError('development_artifact_stale', 409);
      const old = this.trials(id).find((trial) => trial.version === artifact.version && trial.targetRevision === row.targetRevision); if (old) return old;
      const suffix = `?version=${artifact.version}&targetRevision=${row.targetRevision}`;
      const trial: TrialDelivery = { id: randomUUID(), taskId: id, version: artifact.version, targetRevision: row.targetRevision, createdAt: this.now(), trialUrl: `/v1/development-tasks/${id}/trial${suffix}`, downloadUrl: `/v1/development-tasks/${id}/download${suffix}` };
      this.store.db.prepare('INSERT INTO development_trials VALUES(?,?,?,?,?)').run(trial.id, id, artifact.version, row.targetRevision, JSON.stringify(trial));
      this.event(row, `trial:${artifact.version}`, 'trial_ready', '同一版本的试用入口和下载文件已准备好。'); return trial;
    });
  }
  async deliveredFile(id: string, version: unknown, targetRevision: unknown, download: boolean) {
    const evidence = await this.currentArtifact(id, version, targetRevision);
    this.store.permissions.assertWork('development', id, 'development:local');
    const row = this.get(id);
    if (!this.trials(id).some((trial) => trial.version === version && trial.targetRevision === targetRevision) || !['awaiting_acceptance', 'confirmed'].includes(row.status)) throw new AppError('development_trial_not_ready', 409);
    return download ? { mime: 'application/json; charset=utf-8', name: `muse-trial-${evidence.version.slice(0, 12)}.json`, content: JSON.stringify({ schemaVersion: 1, synthetic: true, taskId: id, version: evidence.version, target: row.target, targetRevision, checks: evidence.checks, files: evidence.files }, null, 2) }
      : { mime: 'text/html; charset=utf-8', name: 'index.html', content: evidence.files.find((file) => file.path === 'index.html')!.content };
  }
  changeTarget(id: string, raw: unknown): DevelopmentTask {
    const value = strictFields(raw, ['sessionId', 'version', 'target', 'decision']);
    const target = this.safeText(value.target, 80);
    return this.store.atomic(() => {
      const row = this.get(id);
      if (row.sessionId !== value.sessionId || row.version !== value.version || value.decision !== 'change_trial_target' || row.status === 'stopped') throw new AppError('development_task_stale', 409);
      if (row.houyuting) throw new AppError('houyuting_target_fixed', 409);
      if (target === row.target) return row;
      row.target = target; row.targetRevision = randomUUID(); row.artifactVersion = null; row.status = 'checking'; row.summary = '试用目标已变化，旧确认保留为历史。'; row.nextStep = '为当前目标重新检查，再准备同版试用文件。';
      this.event(row, `target:${row.targetRevision}`, 'target_changed', row.summary); return this.save(row);
    });
  }
  async stop(id: string, raw: unknown): Promise<DevelopmentTask> {
    const value = strictFields(raw, ['sessionId', 'version', 'decision']);
    this.store.atomic(() => {
      const row = this.get(id);
      if (row.sessionId !== value.sessionId || value.decision !== 'stop' || (row.status !== 'stopped' && row.version !== value.version)) throw new AppError('development_task_stale', 409);
      if (row.status === 'stopped') return row;
      this.invalidateHouyuting(row);
      row.status = 'stopped'; row.summary = '任务已停止跟进，已有结果保留。'; row.nextStep = '在途动作的实际结果仍需核对，不自动重跑。'; row.blocker = null;
      this.wake.stopTask(id);
      for (const instruction of this.instructions(id)) if (instruction.status === 'queued' || instruction.status === 'dispatching') {
        instruction.status = instruction.status === 'queued' ? 'cancelled' : 'unknown'; this.saveInstruction(instruction);
      }
      this.store.db.prepare(`UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE status IN ('pending','attempting','accepted') AND messageId IN (SELECT id FROM delivery_messages WHERE json_extract(payload,'$.taskId')=?)`).run(id);
      this.event(row, 'stopped', 'stopped', row.summary); return this.save(row);
    });
    await this.inflight.get(id);
    await this.sync(id);
    return this.get(id);
  }
  async recover(id: string): Promise<DevelopmentTask> { if (this.get(id).status === 'stopped') throw new AppError('development_task_stopped_or_wrong_session', 409); await this.sync(id); return this.get(id); }
  async deploy(_request: { taskId: string; version: string; targetRevision: string }): Promise<never> { throw new AppError('deployment_not_authorized', 403); }
  async seedExisting(raw: unknown) {
    const value = strictFields(raw, ['workspace', 'decision']);
    if (value.decision !== 'simulate') throw new AppError('explicit_development_request_required', 409);
    const adapter = this.adapters.get('mock');
    if (!(adapter instanceof MockDevelopmentExecutor)) throw new AppError('development_executor_unavailable', 503);
    const workspace = this.safeText(value.workspace, 60);
    if (HOUYUTING_WORKSPACE.test(workspace)) throw new AppError('invalid_development_workspace');
    const path = this.workspace(workspace);
    if (this.list().some((row) => row.workspace === workspace)) throw new AppError('development_workspace_busy', 409);
    const snapshot = await adapter.seedExternal(path);
    return { engine: 'mock', threadId: snapshot.threadId, workspace, phase: snapshot.phase, message: '已准备独立运行的虚构任务，可接手跟进。' };
  }
  async adopt(raw: unknown): Promise<DevelopmentTask> {
    const value = strictFields(raw, ['sessionId', 'requestKey', 'workspace', 'threadId', 'engine', 'decision']);
    if (value.decision !== 'follow_synthetic' || (!value.workspace && !value.threadId)) throw new AppError('explicit_development_request_required', 409);
    const sessionId = shortText(value.sessionId); this.store.session(sessionId);
    const engine = String(value.engine ?? 'mock'), adapter = this.adapters.get(engine);
    if (!adapter) throw new AppError('development_executor_unavailable', 503);
    const query = { ...(value.threadId ? { threadId: this.safeText(value.threadId, 128) } : {}), ...(value.workspace ? { workspace: this.workspace(value.workspace) } : {}) };
    const found = await this.call((signal) => adapter.discover(query, signal));
    if (found.length !== 1) throw new AppError('development_session_not_unique', 409);
    const snapshot = found[0]!, workspace = relative(join(realpathSync(this.config.workspaceDir), 'development'), snapshot.workspace);
    if (this.workspace(workspace) !== snapshot.workspace) throw new AppError('invalid_development_workspace');
    const existing = this.list().find((row) => row.workspace === workspace);
    if (existing) {
      if (existing.threadId === snapshot.threadId && existing.sessionId === sessionId && existing.status !== 'stopped') return existing;
      throw new AppError('development_workspace_busy', 409);
    }
    const task = this.create({ sessionId, requestKey: value.requestKey, workspace, title: '接手的虚构纸星清单', instruction: '沿原会话继续虚构纸星清单，保留原进展并核对试用页面。', engine, decision: 'start_synthetic' });
    return this.store.atomic(() => {
      const row = this.get(task.id); this.applySnapshot(row, snapshot);
      row.blocker = snapshot.phase === 'running' && !snapshot.owned ? '原任务这一轮还在运行，本进程不能向它注入指令。' : null;
      row.summary = row.blocker ? '已找到原会话，正在跟进现有进度。' : '已找到原会话，可安全续接。';
      row.nextStep = row.blocker ? '等当前轮结束，再把要求交给原会话；不会另开写入者。' : '沿原会话继续，随后独立核对产物。';
      this.event(row, 'adopted', 'adopted', row.summary); return this.save(row);
    });
  }
  private async call<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeout = AbortSignal.timeout(5000), signal = AbortSignal.any([timeout, this.lifetime.signal]);
    signal.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const abort = () => reject(new ExecutorFault('unknown'));
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve().then(() => action(signal)).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }
  private applySnapshot(row: DevelopmentTask, snapshot: ExecutorSnapshot): void {
    if (snapshot.workspace !== this.location(row) || (row.threadId && row.threadId !== snapshot.threadId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(snapshot.threadId)
      || (snapshot.turnId !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(snapshot.turnId)) || this.clean(snapshot.threadId) !== snapshot.threadId) throw new ExecutorFault('unknown');
    if (snapshot.phase === 'running' && row.turnId !== snapshot.turnId) row.artifactVersion = null;
    row.threadId = snapshot.threadId; row.turnId = snapshot.turnId; row.owned = snapshot.owned;
    for (const item of this.instructions(row.id)) {
      const receipt = snapshot.receipts.find((received) => received.instructionId === item.id);
      if (receipt && item.status !== 'cancelled' && item.status !== 'delivered') this.received(row, item, receipt.turnId);
    }
  }
  private received(row: DevelopmentTask, item: DevelopmentInstruction, turnId: string): void {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(turnId) || this.clean(turnId) !== turnId) throw new ExecutorFault('unknown');
    item.status = 'delivered'; item.deliveredTurnId = turnId; item.deliveredAt = this.now();
    item.delivery ??= item.receivedTurnId === turnId ? 'same_turn' : 'next_turn';
    if (item.wakeOccurrenceId) {
      const occurrence = this.wake.get(item.wakeOccurrenceId);
      if (occurrence && !['completed', 'held'].includes(occurrence.status)) this.wake.set(occurrence.id, 'received');
      row.instructionVersion = Math.max(row.instructionVersion, item.revision);
      row.artifactVersion = null;
    }
    this.saveInstruction(item); this.event(row, `delivered:${item.id}`, 'instruction_delivered', item.delivery === 'same_turn' ? '要求已被当前轮接收。' : item.delivery === 'after_interrupt' ? '原轮已中断，要求已沿原会话续接。' : '要求已沿原会话交给下一轮。', { instructionId: item.id, turnId });
  }

  private stoppedWriter(id: string): StoppedWriter | undefined {
    const saved = this.store.db.prepare(`
      SELECT t.payload,t.version,t.workspace,s.deletedAt FROM development_tasks t
      JOIN sessions s ON s.id=t.sessionId JOIN development_writers w ON w.taskId=t.id AND w.workspace=t.workspace
      JOIN development_leases l ON l.taskId=t.id
      WHERE t.id=? AND t.status='stopped' AND l.owner=? AND l.untilAt>?
    `).get(id, this.owner, this.now()) as { payload: string; version: string; workspace: string; deletedAt: number | null } | undefined;
    if (saved) return { task: { ...JSON.parse(saved.payload) as DevelopmentTask, status: 'stopped', version: saved.version },
      workspace: saved.workspace, deleted: saved.deletedAt !== null };
  }
  private existingStoppedWorkspace({ task, workspace }: StoppedWriter): string {
    if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(task.workspace)) throw new ExecutorFault('unknown');
    const root = realpathSync(this.config.workspaceDir), parent = join(root, 'development'), path = join(parent, task.workspace);
    if (!lstatSync(parent).isDirectory() || !lstatSync(path).isDirectory() || realpathSync(path) !== workspace || !inside(root, workspace))
      throw new ExecutorFault('unknown');
    return workspace;
  }
  private dispatchGuard(id: string): BeforeDispatch {
    return () => {
      const active = this.store.db.prepare(`
        SELECT 1 FROM development_tasks t JOIN sessions s ON s.id=t.sessionId
        JOIN development_leases l ON l.taskId=t.id
        WHERE t.id=? AND t.status!='stopped' AND s.deletedAt IS NULL AND l.owner=? AND l.untilAt>?
      `).get(id, this.owner, this.now());
      if (this.stopping || !active) throw new ExecutorFault('not_dispatched');
    };
  }
  private async captureAdmission(id: string, action: () => Promise<ExecutorSnapshot>): Promise<ExecutorSnapshot> {
    const snapshot = await action();
    // A transport can still provide the original response after call() has timed out.
    // The next lease holder validates this hint before using it as evidence.
    if (!this.stopping && this.store.db.prepare("SELECT 1 FROM development_tasks t JOIN development_writers w ON w.taskId=t.id WHERE t.id=? AND t.status='stopped'").get(id))
      this.lateAdmissions.set(id, snapshot);
    return snapshot;
  }
  private cancelUndispatched(id: string, item: DevelopmentInstruction): void {
    if (!this.stoppedWriter(id)) return;
    this.store.db.prepare("UPDATE development_instructions SET status='cancelled' WHERE id=? AND taskId=? AND status IN ('dispatching','unknown')").run(item.id, id);
  }
  private matchesStoppedTurn(snapshot: ExecutorSnapshot, target: StoppedWriter, pending: DevelopmentInstruction[]): boolean {
    const { task, workspace } = target;
    const turn = snapshot.turnId;
    if (snapshot.workspace !== workspace || !/^[a-zA-Z0-9_-]{1,128}$/.test(snapshot.threadId) || this.clean(snapshot.threadId) !== snapshot.threadId
      || (task.threadId && snapshot.threadId !== task.threadId) || !turn || !/^[a-zA-Z0-9_-]{1,128}$/.test(turn) || this.clean(turn) !== turn) return false;
    if (!pending.length) return turn === task.turnId;
    return pending.every((item) => {
      const receipts = snapshot.receipts.filter((receipt) => receipt.instructionId === item.id);
      return receipts.length === 1 && receipts[0]!.turnId === turn;
    });
  }
  private bindStoppedTurn(id: string, target: StoppedWriter, snapshot: ExecutorSnapshot, pending: DevelopmentInstruction[]): boolean {
    const current = this.stoppedWriter(id);
    if (!current || this.existingStoppedWorkspace(current) !== target.workspace || !this.matchesStoppedTurn(snapshot, current, pending)) return false;
    if (!pending.length) return true;
    const task = { ...current.task, threadId: snapshot.threadId, turnId: snapshot.turnId, owned: snapshot.owned };
    this.store.atomic(() => {
      // Keep the tombstoned task invisible. This records acceptance only, without normal events, wake transitions, or publishing.
      this.store.db.prepare('UPDATE development_tasks SET payload=? WHERE id=?').run(JSON.stringify(task), id);
      for (const item of pending) {
        item.status = 'delivered'; item.deliveredTurnId = snapshot.turnId; item.deliveredAt = this.now(); this.saveInstruction(item);
      }
    });
    return true;
  }
  private async reconcileStopped(id: string, target: StoppedWriter): Promise<'stopped' | 'external' | 'unknown'> {
    const instructions = this.readInstructions(id);
    let pending = instructions.filter((item) => item.status === 'dispatching' || item.status === 'unknown');
    if (!target.task.threadId && !pending.length && !instructions.some((item) => item.deliveredTurnId)) {
      this.lateAdmissions.delete(id); this.release(id); return 'stopped';
    }
    const workspace = this.existingStoppedWorkspace(target), adapter = this.adapter(target.task);
    const late = this.lateAdmissions.get(id);
    this.lateAdmissions.delete(id);
    if (late && pending.length && this.bindStoppedTurn(id, target, late, pending)) {
      const bound = this.stoppedWriter(id);
      if (!bound) return 'unknown';
      target = bound; pending = [];
    }
    const discover = (threadId: string | null, submitted: DevelopmentInstruction[]) => this.call((signal) =>
      adapter.discover({ workspace, ...(threadId ? { threadId } : {}), cancellation: { instructions: submitted } }, signal));
    const found = (await discover(target.task.threadId, pending)).filter((snapshot) => this.matchesStoppedTurn(snapshot, target, pending));
    if (found.length !== 1) return 'unknown';
    const snapshot = found[0]!;
    if (!this.bindStoppedTurn(id, target, snapshot, pending)) return 'unknown';
    const handle = { workspace, threadId: snapshot.threadId }, turnId = snapshot.turnId!;
    const terminal = (value: ExecutorSnapshot) => value.phase === 'completed' || value.phase === 'interrupted' || (value.phase === 'blocked' && value.terminal === true);
    if (!terminal(snapshot)) {
      if (snapshot.phase !== 'running') return 'unknown';
      const current = this.stoppedWriter(id);
      if (!current) return 'unknown';
      if (!snapshot.owned && (current.deleted || !(adapter instanceof MockDevelopmentExecutor))) return 'external';
      if (snapshot.owned && !adapter.capabilities.interrupt) return 'unknown';
      await this.call(async (signal) => {
        const current = this.stoppedWriter(id);
        if (!current || this.existingStoppedWorkspace(current) !== workspace || current.task.threadId !== handle.threadId || current.task.turnId !== turnId)
          throw new ExecutorFault('unknown');
        if (snapshot.owned) await adapter.interrupt(handle, turnId, signal);
        else if (!current.deleted && adapter instanceof MockDevelopmentExecutor) adapter.finishExternalStop(handle, turnId, signal);
      });
      const ended = await discover(handle.threadId, []);
      if (ended.length !== 1 || !this.matchesStoppedTurn(ended[0]!, { ...target, task: { ...target.task, threadId: handle.threadId, turnId } }, []) || !terminal(ended[0]!))
        return snapshot.owned ? 'unknown' : 'external';
    }
    const current = this.stoppedWriter(id);
    if (!current || this.existingStoppedWorkspace(current) !== workspace || current.task.threadId !== handle.threadId || current.task.turnId !== turnId)
      return 'unknown';
    this.release(id); return 'stopped';
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    this.wake.tick();
    // A stopped task still needs reconciliation while it holds a writer, even after deletion.
    const tasks = this.store.db.prepare(`SELECT t.id FROM development_tasks t JOIN sessions s ON s.id=t.sessionId
      WHERE (s.deletedAt IS NULL AND t.status!='stopped') OR (t.status='stopped'
        AND EXISTS(SELECT 1 FROM development_writers w WHERE w.taskId=t.id))
      ORDER BY s.deletedAt IS NULL,t.rowid`).all() as { id: string }[];
    await Promise.all(tasks.map(({ id }) => this.sync(id)));
  }
  sync(id: string): Promise<void> {
    const old = this.inflight.get(id); if (old) return old;
    if (this.stopping) return Promise.resolve();
    const claimed = this.store.atomic(() => {
      const lease = this.store.db.prepare('SELECT * FROM development_leases WHERE taskId=?').get(id) as { owner: string; untilAt: number } | undefined;
      if (lease && lease.untilAt > this.now()) return false;
      this.store.db.prepare('INSERT INTO development_leases VALUES(?,?,?) ON CONFLICT(taskId) DO UPDATE SET owner=excluded.owner,untilAt=excluded.untilAt').run(id, this.owner, this.now() + 60000); return true;
    });
    if (!claimed) return Promise.resolve();
    const task = this.performSync(id).catch(() => {
      if (!this.stopping) this.store.atomic(() => {
        const row = this.findTask(id); if (!row || row.status === 'stopped') return;
        row.status = 'waiting_user'; row.summary = '执行连接暂时无法核对，已有记录保留。'; row.blocker = '送达或运行结果待核对，不会自动重放。'; row.nextStep = '恢复连接后先查原会话和已有产物。';
        this.save(row); this.event(row, `connection:${row.instructionVersion}`, 'connection_uncertain', row.summary);
      });
    }).finally(() => { this.store.db.prepare('DELETE FROM development_leases WHERE taskId=? AND owner=?').run(id, this.owner); this.inflight.delete(id); });
    this.inflight.set(id, task); return task;
  }

  private async dispatchWake(id: string, snapshot: ExecutorSnapshot, adapter: DevelopmentExecutor): Promise<boolean> {
    if (snapshot.phase !== 'completed' || !(adapter instanceof MockDevelopmentExecutor) || !this.wake.next(id)) return false;
    let sent: DevelopmentInstruction | undefined;
    try {
      const next = await this.call((signal) => {
        const prepared = this.store.atomic(() => {
          const row = this.get(id), occurrence = this.wake.next(id);
          if (!occurrence || this.stopping || row.status !== 'confirmed' || row.threadId !== snapshot.threadId ||
            this.instructions(id).some((item) => ['queued', 'dispatching', 'unknown'].includes(item.status))) return;
          const grant = this.wake.check(occurrence, row);
          if ('reason' in grant) { this.wake.set(occurrence.id, 'cancelled', grant.reason); return; }
          const previous = this.instructions(id).find((item) => item.id === occurrence.instructionId);
          if (!previous && this.instructions(id).length >= 100) {
            this.wake.set(occurrence.id, 'cancelled', 'instruction_limit'); return;
          }
          const instruction = previous ?? this.addInstruction(row, `wake:${occurrence.id}`, this.safeText(`增加一项：${grant.title}`, 1000), 'auto', occurrence.id);
          instruction.status = 'dispatching';
          this.saveInstruction(instruction);
          this.wake.set(occurrence.id, 'dispatching', null, instruction.id);
          return { row, instruction };
        });
        if (!prepared) return Promise.resolve(undefined);
        sent = prepared.instruction;
        return this.captureAdmission(id, () => adapter.continue(this.handle(prepared.row), prepared.instruction, signal, this.dispatchGuard(id)));
      });
      if (!next || this.stopping) return false;
      this.store.atomic(() => {
        const row = this.get(id);
        if (row.status === 'stopped') return;
        this.applySnapshot(row, next);
        if (this.instructions(id).some((item) => item.id === sent?.id && item.status === 'delivered')) {
          row.status = 'working'; row.summary = '已按你确认的规则沿原任务继续。'; row.blocker = null;
          row.nextStep = '等待产物，再独立读取并核对。';
        }
        this.save(row);
      });
      return true;
    } catch (error) {
      const instruction = sent;
      if (!instruction?.wakeOccurrenceId) throw error;
      if (error instanceof ExecutorFault && error.reason === 'not_dispatched') this.cancelUndispatched(id, instruction);
      this.store.atomic(() => {
        const row = this.findTask(id);
        if (!row || row.status === 'stopped') return;
        const retry = error instanceof ExecutorFault && ['ended', 'busy'].includes(error.reason);
        instruction.status = retry ? 'cancelled' : 'unknown';
        this.saveInstruction(instruction);
        const occurrence = this.wake.get(instruction.wakeOccurrenceId!);
        if (!occurrence) return;
        const grant = this.wake.check(occurrence, row);
        if (!retry) this.wake.set(occurrence.id, 'unknown', 'receipt_unknown');
        else if ('reason' in grant) this.wake.set(occurrence.id, 'cancelled', grant.reason);
        else this.wake.set(occurrence.id, 'pending', 'executor_busy');
      });
      if (!(error instanceof ExecutorFault) || !['ended', 'busy'].includes(error.reason)) throw error;
      return true;
    }
  }
  private async performSync(id: string): Promise<void> {
    try {
      if (!this.stoppedWriter(id)) await this.progress(id);
    } finally {
      const target = this.stoppedWriter(id);
      if (!this.stopping && target) {
        const result = await this.reconcileStopped(id, target).catch(() => 'unknown' as const);
        const current = !target.deleted && this.findTask(id);
        if (current && current.status === 'stopped') {
          current.blocker = result === 'external' ? '已停止跟进；外部轮次仍可能继续，写入锁保留到安全退出。'
            : result === 'unknown' ? '在途结果未知，写入锁保留。' : null;
          this.save(current);
        }
      }
    }
  }
  private async progress(id: string): Promise<void> {
    let row = this.get(id);
    if (row.status === 'stopped') return;
    const authorized = () => this.store.permissions.check('development', id, 'development:local');
    if (this.blockedWakeResult(row)) { this.holdWakeResult(row); return; }
    if (!authorized()) {
      row.status = 'waiting_user'; row.summary = '授权或记忆已更新，任务已暂停。'; row.blocker = '后续工具调用及结果发布已停止；在途动作的结果仍需核对。'; row.nextStep = '核对权限后明确追加继续要求，旧确认不会恢复工作。'; this.save(row); return;
    }
    const draft = row.houyuting?.draft, offered = row.houyuting?.approval;
    if (row.status === 'awaiting_acceptance' && draft?.displayVersion === '03' && draft.artifactVersion === row.artifactVersion
      && draft.targetRevision === row.targetRevision && (!offered || this.store.approval(offered.id).status === 'pending')) {
      // The verified original is already stored. A held or pending decision can survive without the executor.
      if (!offered) this.store.atomic(() => { if (this.offerHouyutingApproval(row)) this.save(row); });
      return;
    }
    const adapter = this.adapter(row);
    this.store.atomic(() => this.reserve(this.get(id)));
    const guard = this.dispatchGuard(id);
    let snapshot: ExecutorSnapshot | undefined;
    if (row.threadId) snapshot = await this.call((signal) => { guard(); return adapter.inspect(this.handle(row), signal, guard); });
    else {
      const found = await this.call((signal) => { guard(); return adapter.discover({ workspace: this.location(row), beforeMaterialize: guard }, signal); });
      if (found.length > 1) throw new ExecutorFault('unknown'); snapshot = found[0];
    }
    row = this.get(id); if (row.status === 'stopped' || this.stopping) return;
    if (!authorized()) return;
    if (snapshot) this.store.atomic(() => { row = this.get(id); this.applySnapshot(row, snapshot!); this.save(row); });
    const uncertain = this.instructions(id).filter((item) => ['dispatching', 'unknown'].includes(item.status));
    if (uncertain.length) {
      this.store.atomic(() => {
        for (const item of uncertain) {
          item.status = 'unknown'; this.saveInstruction(item);
          if (item.wakeOccurrenceId) this.wake.set(item.wakeOccurrenceId, 'unknown', 'receipt_unknown');
        }
        row = this.get(id); row.status = 'waiting_user'; row.blocker = '一条指令的实际接收结果待核对，暂不重复发送。'; row.summary = '正在保留原会话和已有结果。'; row.nextStep = '恢复后检查原会话的指令回执。'; this.save(row);
      }); return;
    }
    row = this.get(id);
    if (this.blockedWakeResult(row)) {
      this.holdWakeResult(row);
      return;
    }
    if (snapshot && ['blocked', 'unknown'].includes(snapshot.phase)) {
      row = this.get(id); row.status = 'waiting_user'; row.summary = '原执行器需要核对后才能继续。'; row.blocker = '当前状态不支持安全续接。'; row.nextStep = '恢复连接后查看原会话，不创建替代会话。'; this.save(row); return;
    }
    const item = this.instructions(id).find((instruction) => instruction.status === 'queued');
    if (item) {
      if (snapshot?.phase === 'running' && (!snapshot.owned || !adapter.capabilities.steer)) {
        row = this.get(id); row.status = 'working'; row.summary = '正在跟进原任务，新要求已记录。'; row.blocker = '原任务这一轮还在运行，本进程不能向它注入指令。'; row.nextStep = '等当前轮结束，再沿原会话送达一次。'; this.save(row); return;
      }
      if (snapshot?.phase === 'running' && item.mode === 'interrupt') {
        if (!adapter.capabilities.interrupt || !snapshot.turnId) throw new ExecutorFault('unknown');
        const stopped = await this.call((signal) => adapter.interrupt(this.handle(row), snapshot!.turnId!, signal));
        if (stopped === 'unknown') throw new ExecutorFault('unknown');
        snapshot = await this.call((signal) => { guard(); return adapter.inspect(this.handle(row), signal, guard); });
        if (snapshot.phase === 'running' || ['unknown', 'blocked'].includes(snapshot.phase)) throw new ExecutorFault('unknown');
        row = this.get(id); if (row.status === 'stopped' || this.stopping) return;
        this.event(row, `interrupt:${item.id}`, 'interrupted', '原轮已安全停止，先核对已有动作，再沿原会话继续。', { instructionId: item.id });
        item.delivery = 'after_interrupt';
      }
      this.store.atomic(() => { row = this.get(id); if (row.status === 'stopped') return; item.status = 'dispatching'; this.saveInstruction(item); });
      if (this.get(id).status === 'stopped' || this.stopping) return;
      if (!authorized()) return;
      try {
        if (snapshot?.phase === 'running') {
          const receipt = await this.call((signal) => { guard(); return adapter.steer(this.handle(row), snapshot!.turnId!, item, signal, guard); });
          this.store.atomic(() => { row = this.get(id); if (row.status !== 'stopped' && !this.stopping) { this.received(row, item, receipt.turnId); this.save(row); } });
        } else {
          const next = await this.call((signal) => {
            guard();
            return this.captureAdmission(id, () => row.threadId
              ? adapter.continue(this.handle(row), item, signal, guard)
              : adapter.start({ workspace: this.location(row), instruction: item }, signal, guard));
          });
          this.store.atomic(() => { row = this.get(id); if (!this.stopping && row.status !== 'stopped') { this.applySnapshot(row, next); this.save(row); } });
        }
      } catch (error) {
        if (this.stoppedWriter(id)) {
          if (error instanceof ExecutorFault && error.reason === 'not_dispatched') this.cancelUndispatched(id, item);
          return;
        }
        this.store.atomic(() => {
          if (this.get(id).status === 'stopped') return;
          item.status = error instanceof ExecutorFault && ['ended', 'busy'].includes(error.reason) ? 'queued' : 'unknown';
          this.saveInstruction(item);
        });
        if (!(error instanceof ExecutorFault) || !['ended', 'busy'].includes(error.reason)) throw error;
        // A definite no-active-turn response proves this attempt was not accepted. The next poll inspects before resending.
        return;
      }
      row = this.get(id); if (row.status !== 'stopped') { row.status = 'working'; row.summary = '执行器正在处理已收到的要求。'; row.blocker = null; row.nextStep = '等待产物，再由监督器直接读取并运行检查。'; this.save(row); }
      return;
    }
    if (snapshot?.phase === 'completed') {
      if (await this.dispatchWake(id, snapshot, adapter)) return;
      await this.verify(id);
    }
    else if (snapshot?.phase === 'interrupted') { row = this.get(id); row.status = 'waiting_user'; row.summary = '这一轮已中断，已有文件保留。'; row.blocker = '等待新的继续要求。'; row.nextStep = '追加要求后沿原会话继续。'; this.save(row); this.release(id); }
    else if (snapshot?.phase === 'running') { row = this.get(id); row.status = 'working'; row.summary = '执行器正在处理已收到的要求。'; row.blocker = null; row.nextStep = '等待产物，再由监督器直接读取并运行检查。'; this.save(row); }
  }
  async start(): Promise<void> { await this.tick(); this.timer = setInterval(() => { void this.tick(); }, 600); this.timer.unref(); }
  async close(): Promise<void> {
    this.stopping = true; clearInterval(this.timer); this.lifetime.abort();
    await Promise.allSettled([...this.inflight.values()]);
    await Promise.allSettled([...this.adapters.values()].map((adapter) => adapter.close()));
  }
}
