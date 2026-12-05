import type { TimedReminder } from '../src/timed-reminders.js';
import type { ConversationService } from '../src/conversation.js';
import type { MorningBriefingService } from '../src/briefing.js';
import type { DaySchedule, WeekSchedule, TimetableResult } from '../src/timetable.js';
import type { CommandApproval, pendingItems } from '../src/pending.js';
import type { Todo, TodoProposal, LifeState, MemoryFact } from '../src/life-state.js';
import type { ImportPreview, ImportMetadata, TimetableImportService } from '../src/timetable-import.js';
import type { ReminderService, ReminderProposal } from '../src/reminders.js';
import type { DeliveryState, QuietSettings } from '../src/delivery.js';
import type { ClassroomReminder, RuleBundle } from '../src/reminder-rules.js';
import { SimulatedDevice } from '../src/simulated-device.js';
import type { MonitorProposal, MonitorPlan, Subscription, MonitorHit } from '../src/monitoring.js';
import type { BrowserTask, SyntheticFrame } from '../src/browser-takeover.js';
import type { MONITOR_SOURCES } from '../src/monitor-source.js';
import type { DevelopmentService, DevelopmentTask } from '../src/development.js';
import type { FileService, DeliveredFile } from '../src/files.js';
import type { PortabilityService, ExportSelection, RestoreReceipt } from '../src/portability.js';
import type { PermissionService } from '../src/permissions.js';
import type { SyncService } from '../src/sync.js';

export type Session = ReturnType<ConversationService['session']>;
function compareTurnPosition(a: Session['turns'][number], b: Session['turns'][number]): number {
  const left = BigInt(a.position), right = BigInt(b.position);
  return left < right ? -1 : left > right ? 1 : 0;
}
export type TodayBriefing = ReturnType<MorningBriefingService['today']>;
export type Pending = ReturnType<typeof pendingItems>;
type Section = 'chat' | 'timetable' | 'briefing' | 'pending' | 'connection' | 'sessions' | 'todos' | 'memory' | 'campus' | 'followup' | 'browser' | 'development' | 'files' | 'week';
export type DevelopmentDetail = ReturnType<DevelopmentService['detail']>;
export type DevelopmentRun = ReturnType<DevelopmentService['wakeDetail']>['occurrences'][number];
export interface ViewState {
  connection: 'connecting' | 'ready' | 'offline';
  provider: 'mock' | 'relay' | null;
  session: Session | null;
  timetable: TimetableResult | null;
  dayAgenda: DaySchedule | null;
  week: WeekSchedule | null;
  loadingWeek: boolean;
  timedReminders: TimedReminder[];
  reminderTimeZone: string;
  briefing: TodayBriefing | null;
  pending: Pending | null;
  errors: Partial<Record<Section, string>>;
  sending: boolean;
  deciding: string | null;
  checkingBriefing: boolean;
  notice: string;
  sessions: ReturnType<ConversationService['sessions']>;
  todos: Todo[];
  proposals: TodoProposal[];
  memory: ReturnType<LifeState['memoryView']> | null;
  deletion: ReturnType<LifeState['deletionPlan']> | null;
  mutating: string | null;
  imports: ReturnType<TimetableImportService['versions']> | null;
  importPreview: ImportPreview | null;
  reminders: ReturnType<ReminderService['reminders']>;
  reminderProposals: ReminderProposal[];
  deliveries: ReturnType<DeliveryState['records']>;
  quiet: QuietSettings | null;
  simulation: { online: boolean; bundle: RuleBundle | null; notifications: SimulatedDevice['state']['notifications']; pendingCount: number };
  monitors: { sources: typeof MONITOR_SOURCES; subscriptions: Subscription[]; proposals: MonitorProposal[]; hits: MonitorHit[] } | null;
  browserTasks: BrowserTask[];
  browserViewer: { taskId: string; expiresAt: number; frame: SyntheticFrame } | null;
  development: { capabilities: ReturnType<DevelopmentService['capabilities']>; tasks: DevelopmentDetail[] } | null;
  existingDevelopment: { engine: string; threadId: string; workspace: string } | null;
  files: DeliveredFile[];
  preview: ReturnType<FileService['preview']> | null;
  archives: ReturnType<PortabilityService['list']>;
  restores: RestoreReceipt[];
  backupIssue: ReturnType<PortabilityService['backupIssue']>;
  permissions: ReturnType<PermissionService['list']>;
  syncStatus: 'syncing' | 'current' | 'offline';
  syncedAt: number | null;
}

class ApiError extends Error {
  constructor(readonly code: string, readonly status: number) { super('Local request failed'); }
}
export function errorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return '暂时连不上本地服务。请确认服务正在运行，再刷新重试。';
  const messages: Record<string, string> = {
    session_busy: '这一轮还在处理。可以先查看待处理，再继续聊。',
    approval_stale: '这项确认已过期或已处理，列表会更新。请查看原对话里的结果。',
    approval_not_found: '这项确认已不再可用，请刷新待处理列表。',
    approval_preview_unavailable: '暂时无法核对命令内容，请等待或拒绝这项操作。',
    session_not_found: '找不到原来的对话。请刷新并核对本地数据目录。',
    queue_full: '正在处理的事情有点多，请稍等片刻再试。',
    invalid_message: '请写一点内容，长度不超过 16 KiB。',
    local_origin_required: '请从本机服务地址打开页面。',
    service_stopping: '服务正在关闭。重新启动后可继续查看。',
    memory_stale: '这条记忆刚刚有更新。请刷新查看新内容，再决定怎样修改。',
    todo_stale: '这项待办有更新，请查看最新状态。',
    session_stale: '会话状态已更新，请刷新后再操作。',
    deletion_stale_or_unconfirmed: '受影响的工作已有变化，请重新查看删除清单再确认。',
    main_session_protected: '主对话会一直保留。可以收纳或删除侧聊。',
    invalid_fork_source: '请带入原消息里的一段内容，再另开侧聊。',
    temporary_limit: '这段临时聊天已达到使用上限，请结束后开启新的一段。',
    csv_file_required: '请选择 CSV 文件，可从 Excel 另存为 UTF-8 CSV。',
    invalid_csv_size: 'CSV 文件最多 192 KiB，请分学期整理后再试。',
    invalid_import_dates: '请核对：学期从周一开始，有效期应在所填学期范围内。',
    synthetic_data_required: '当前演练只接受明确标注的虚构课程。',
    import_stale: '课表版本已有变化。请重新预览核对后再确认，原预览不会覆盖新版本。',
    import_unconfirmed_or_invalid: '请先修正课表错误行，再预览并确认。',
    reminder_stale: '这项提醒已修改。请重新查看当前安排，再提出变更。',
    reminder_unconfirmed_or_stale: '请重新查看具体提醒方案后确认。',
    quiet_stale_or_unconfirmed: '静默设置已更新，请查看当前时段后再确认。',
    invalid_quiet_hours: '请填写不同的开始与结束时间，跨午夜也可以。',
    rules_stale: '课表或提醒已有变化，这次旧规则事件没有新增投递。请同步最新规则后重新演练。',
    monitor_unconfirmed_or_stale: '监测方案有变化，请重新核对来源、条件和结束方式后确认。',
    subscription_stale: '这项监测已经更新或结束，请刷新后核对。',
    monitor_deadline_passed: '这个监测截止时间已过，请重新拟定方案。',
    browser_stale: '浏览器任务状态已变化，请核对当前状态后再操作。',
    browser_control_invalid: '接管已断开或过期，旧控制权已作废。请重新接管。',
    browser_frame_unavailable: '画面不可用，远程输入已停止。恢复模拟连接后重新接管。',
    browser_still_pausing: '还在等待旧动作退出，控制权尚未开放。请稍后重新接管。',
    development_artifact_stale: '文件、要求或试用目标已变化。旧确认仍保留，请重新检查并确认当前版本。',
    development_workspace_busy: '这个工作区已经有任务，请从原任务继续，或选择新的演练。',
    development_task_stale: '任务刚刚更新，请核对当前状态后再操作。',
    development_key_conflict: '前一次操作的结果需要先核对，请刷新查看，避免重复交办。',
    development_executor_unavailable: '这个执行器还没有启用。当前可用虚构任务完成离线演练。',
    development_trial_not_ready: '这一版的试用和原件还没有准备好。请从任务页准备后再导出。',
    development_session_not_unique: '没有找到唯一匹配的原任务，请核对会话和工作目录。',
    development_decision_already_recorded: '这一版的决定已记录。要继续修改，请追加新要求。',
    development_task_stopped_or_wrong_session: '任务已经停止或归属不匹配，请从原任务查看已有结果。',
    deployment_not_authorized: '本包只交付本地试用，正式部署需要另行确认版本和目标服务器。',
    permission_revoked: '这项权限已撤销。请先核对权限，再明确交代要继续的工作。',
    permission_or_memory_changed: '授权或记忆已更新，工作已暂停。核对后明确追加要求，旧确认不能恢复工作。',
    permission_stale: '权限刚刚更新，请先查看最新状态。',
    file_withheld: '这份原件含已更正或遗忘的内容，已停止预览和导出。可以请助手准备不含这些内容的新文件。',
    file_changed: '文件已变化，预览与下载已停止。请核对后重新交付。',
    file_version_stale: '文件版本不匹配，请重新打开当前文件。',
    file_type_mismatch: '文件内容与类型不符，暂时无法接收。请核对原件。',
    invalid_file: '请选择不超过 4 MiB 的虚构样例文件，并保留正确的文件扩展名。',
    archive_too_large: '备份已超过大小上限。请检查工作区中的大文件后重试。',
    backup_unsafe_file: '工作区包含不能备份的文件，例如符号链接。请检查后重试。',
    connector_backup_unavailable: '此数据目录含受保护的连接会话历史。整套备份和恢复已暂停，原有资料保留。',
    connector_export_unavailable: '受保护的连接会话不能导出。请在原会话中查看。',
    archive_stale: '资料范围、遗忘或权限记录已有变化。请重新生成导出或备份，旧包仍留在你的下载记录里。',
    archive_checksum_failed: '文件校验没有通过，未恢复资料。请重新选择完整的备份。',
    archive_invalid: '这份文件不是完整可用的备份，未恢复资料。',
    backup_data_invalid: '备份内容或版本不符合要求，当前数据完整保留。',
    restore_failed: '恢复副本未能通过检查，当前数据完整保留。',
    invalid_export_scope: '请重新选择本对话里的交流与交付文件，再生成导出。',
    message_stale: '这条消息已有变化，或仍在处理中，请刷新后再编辑。',
  };
  return messages[error.code] || '这次请求没有完成，请刷新后再试。';
}

export const isActive = (session: Session | null) => Boolean(session?.turns.some((turn) => ['queued', 'running', 'waiting_approval'].includes(turn.status)));

/** Same-origin UI client. Store only the session ID locally; never auto-retry a write. */
export class TrialClient {
  private state: ViewState = { connection: 'connecting', provider: null, session: null, timetable: null, dayAgenda: null, week: null, loadingWeek: false, timedReminders: [], reminderTimeZone: 'Asia/Shanghai',
    briefing: null, pending: null, errors: {}, sending: false, deciding: null, checkingBriefing: false, notice: '',
    sessions: [], todos: [], proposals: [], memory: null, deletion: null, mutating: null,
    imports: null, importPreview: null, reminders: [], reminderProposals: [], deliveries: [], quiet: null,
    monitors: null, browserTasks: [], browserViewer: null, development: null, existingDevelopment: null,
    files: [], preview: null, archives: [], restores: [], backupIssue: null, permissions: [], syncStatus: 'syncing', syncedAt: null,
    simulation: { online: true, bundle: null, notifications: [], pendingCount: 0 } };
  private readonly simulatedDevice = new SimulatedDevice();
  // A short-lived capability stays only in this client instance, outside UI state/storage/chat.
  private browserGrant: { taskId: string; token: string; grantId: string; deviceId: string; expiresAt: number; sequence: number } | null = null;
  private frameLoading = false;
  private listeners = new Set<() => void>();
  private sessionId: string | null = null;
  private savedSessionChecked = false;
  private refreshing: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private readonly storageKey = 'muse-local.main-session.v1';
  private readonly developmentRequests = new Map<string, string>();
  private readonly syncedSessions = new Map<string, {
    cursor: string; session: Session; memoryRevision: number; permissionRevision: number;
  }>();
  private selectionGeneration = 0;
  private previewGeneration = 0;
  private importGeneration = 0;
  private deliveryGeneration = 0;
  private phoneReminder: {sessionId: string; id: string} | null = null;
  private memoryRevision: number | undefined;
  private linkGeneration = 0;
  private temporaryId: string | null = null;
  constructor(private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis), private readonly storage?: Pick<Storage, 'getItem' | 'setItem'>) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(value: Partial<ViewState>) { this.state = { ...this.state, ...value }; for (const listener of this.listeners) listener(); }
  private sectionError(section: Section, message?: string) {
    const errors = { ...this.state.errors };
    if (message) errors[section] = message; else delete errors[section];
    this.set({ errors });
  }
  private async request<T>(path: string, value?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await this.fetcher(path, { method: value === undefined ? 'GET' : 'POST', cache: 'no-store',
        credentials: 'same-origin', signal: controller.signal,
        ...(value === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }) });
      const data = await response.json();
      if (!response.ok) throw new ApiError(typeof data.error === 'string' ? data.error : 'request_failed', response.status);
      return data as T;
    } finally { clearTimeout(timer); }
  }
  private remember(id: string, persistent = true) { this.sessionId = id; if (persistent) try { this.storage?.setItem(this.storageKey, id); } catch { /* Restricted storage still permits use. */ } }
  private selectSession(id: string | null) {
    this.clearImportPreview();
    this.selectionGeneration++;
    this.previewGeneration++;
    this.deliveryGeneration++; this.phoneReminder = null;
    this.sessionId = id;
    this.set({ session: null, proposals: [], deletion: null, preview: null, syncStatus: 'syncing', syncedAt: null });
    return this.selectionGeneration;
  }
  private async loadSession() {
    const generation = this.selectionGeneration;
    if (!this.sessionId) {
      let saved: string | null = null;
      if (!this.savedSessionChecked) {
        this.savedSessionChecked = true;
        try { saved = this.storage?.getItem(this.storageKey) || null; } catch { /* No storage available. */ }
      }
      if (saved && /^[0-9a-f-]{36}$/.test(saved)) this.sessionId = saved;
      else {
        const data = await this.request<{ sessions: { id: string; kind: string }[] }>('/v1/sessions');
        const id = data.sessions.find((row) => row.kind === 'main')?.id || (await this.request<{ id: string }>('/v1/sessions', { kind: 'main' })).id;
        if (generation !== this.selectionGeneration) return;
        this.remember(id);
      }
    }
    const id = this.sessionId;
    if (!id) return;
    const selected = () => id === this.sessionId && generation === this.selectionGeneration;
    if (this.temporaryId === id) {
      const session = await this.request<Session>(`/v1/sessions/${id}`);
      if (selected()) this.set({ session, proposals: [], syncStatus: 'current' });
      return;
    }
    const cursor = this.syncedSessions.get(id)?.cursor;
    const result = await this.request<ReturnType<SyncService['read']>>(`/v1/sync?sessionId=${id}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (!selected()) return;
    const session = result.session;
    const cached = this.syncedSessions.get(id);
    if (!result.reset && cached?.memoryRevision === result.memoryRevision && cached.permissionRevision === result.permissionRevision) {
      const { historyBefore, turns } = cached.session;
      const floor = historyBefore === null ? undefined : BigInt(historyBefore);
      const merged = new Map(turns.map((turn) => [turn.id, turn]));
      for (const change of result.changedTurns) {
        if (change.deleted) merged.delete(change.id);
        else if (change.turn && (floor === undefined || BigInt(change.turn.position) >= floor)) merged.set(change.id, change.turn);
      }
      for (const turn of session.turns) merged.set(turn.id, turn);
      session.turns = [...merged.values()].sort(compareTurnPosition);
      session.historyBefore = historyBefore;
    }
    this.syncedSessions.set(id, { session, cursor: result.cursor, memoryRevision: result.memoryRevision, permissionRevision: result.permissionRevision });
    const currentIds = new Set(result.sessions.map((row) => row.id));
    for (const key of this.syncedSessions.keys()) if (key !== id && !currentIds.has(key)) this.syncedSessions.delete(key);
    if (this.memoryRevision !== undefined && this.memoryRevision !== result.memoryRevision) this.closePreview();
    this.memoryRevision = result.memoryRevision;
    this.remember(id);
    this.set({ session, todos: result.todos, sessions: result.sessions, proposals: result.proposals, syncStatus: 'current', syncedAt: result.syncedAt });
  }
  refresh = (): Promise<void> => {
    if (this.refreshing) return this.refreshing;
    const link = this.linkGeneration;
    const load = async (section: Section, action: () => Promise<void>) => {
      try { await action(); this.sectionError(section); }
      catch (error) { this.sectionError(section, errorMessage(error)); if (section === 'connection') this.set({ connection: 'offline' }); if (section === 'chat') this.set({ syncStatus: 'offline' }); }
    };
    this.refreshing = Promise.all([
      load('connection', async () => { const health = await this.request<{ provider: 'mock' | 'relay' }>('/healthz'); if (link === this.linkGeneration) this.set({ connection: 'ready', provider: health.provider }); }),
      this.refreshSession(),
      load('sessions', async () => {
        if (this.state.session?.kind !== 'temporary') return;
        const { sessions } = await this.request<{ sessions: ViewState['sessions'] }>('/v1/sessions');
        if (this.state.session?.kind === 'temporary') this.set({ sessions });
      }),
      load('todos', async () => {
        if (this.state.session?.kind !== 'temporary') return;
        const { todos } = await this.request<{ todos: Todo[] }>('/v1/todos');
        if (this.state.session?.kind === 'temporary') this.set({ todos });
      }),
      load('timetable', async () => { const dayAgenda = await this.request<DaySchedule>('/v1/agenda/today'); this.set({ dayAgenda, timetable: dayAgenda.timetable }); }),
      load('briefing', async () => this.set({ briefing: await this.request('/v1/briefings/today') })),
      load('pending', async () => this.set({ pending: await this.request('/v1/pending') })),
      load('memory', async () => this.set({ memory: await this.request('/v1/memory') })),
      load('campus', async () => {
        const [imports, reminders, deliveries, quiet, timed] = await Promise.all([
          this.request<ViewState['imports']>('/v1/timetable/imports'),
          this.request<{ reminders: ClassroomReminder[]; proposals: ReminderProposal[] }>('/v1/reminders'),
          this.request<{ deliveries: ViewState['deliveries'] }>('/v1/deliveries'), this.request<QuietSettings>('/v1/quiet'), this.request<{reminders: TimedReminder[]; timeZone: string}>('/v1/timed-reminders'),
        ]);
        this.set({ imports, reminders: reminders.reminders, reminderProposals: reminders.proposals, deliveries: deliveries.deliveries, quiet, timedReminders: timed.reminders, reminderTimeZone: timed.timeZone });
        const pinned = this.phoneReminder;
        if (pinned && this.state.session?.id === pinned.sessionId) await this.loadPhoneReminderDelivery(pinned.sessionId, pinned.id);
      }),
      load('followup', async () => {
        const monitors = await this.request<NonNullable<ViewState['monitors']>>('/v1/monitors');
        this.set({monitors});
      }),
      load('browser', async () => {
        const browsers = await this.request<{tasks: BrowserTask[]}>('/v1/browser-tasks').catch(error=>{
          this.forgetBrowserControl(); this.set({browserTasks:[]}); throw error;
        });
        const grant = this.browserGrant;
        if (grant && !browsers.tasks.some((task) => task.id === grant.taskId && task.status === 'user_control' && task.lease?.grantId === grant.grantId && task.lease.expiresAt > Date.now())) this.forgetBrowserControl();
        this.set({ browserTasks: browsers.tasks });
      }),
      load('development', async () => this.set({ development: await this.request('/v1/development-tasks') })),
      load('files', async () => {
        const [files, portability, grants] = await Promise.all([this.request<{ files: DeliveredFile[] }>('/v1/files'), this.request<{ archives: ViewState['archives']; restores: RestoreReceipt[]; backupIssue?: ViewState['backupIssue'] }>('/v1/portability'), this.request<{ permissions: ViewState['permissions'] }>('/v1/permissions')]);
        const preview = this.state.preview;
        if (preview && !files.files.some((file) => file.id === preview.file.id && file.version === preview.file.version)) this.closePreview();
        this.set({ files: files.files, archives: portability.archives, restores: portability.restores, backupIssue: portability.backupIssue ?? null, permissions: grants.permissions });
      }),
    ]).then(() => {}).finally(() => {
      this.refreshing = undefined;
      if (!this.stopped) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { void this.refresh(); }, isActive(this.state.session) || this.state.pending?.items.some((item) => item.kind === 'command_approval') || this.state.development?.tasks.some(({ task }) => ['working', 'checking'].includes(task.status)) ? 800 : 15_000);
      }
    });
    return this.refreshing;
  };
  private async refreshSession() {
    const generation = this.selectionGeneration;
    const link = this.linkGeneration;
    if (this.state.syncStatus === 'offline') this.set({ syncStatus: 'syncing' });
    try {
      await this.loadSession();
      if (generation === this.selectionGeneration) this.sectionError('chat');
      if (link !== this.linkGeneration && this.state.connection === 'offline') this.set({ syncStatus: 'offline' });
    } catch (error) {
      if (generation !== this.selectionGeneration) return;
      this.sectionError('chat', errorMessage(error));
      if (error instanceof ApiError && error.code === 'session_not_found') {
        if (this.sessionId) this.syncedSessions.delete(this.sessionId);
        if (this.sessionId === this.temporaryId) this.temporaryId = null;
        this.closePreview();
        this.set({ session: null, proposals: [], syncStatus: 'offline', syncedAt: null });
      } else this.set({ syncStatus: 'offline' });
    }
    if (generation === this.selectionGeneration && !this.state.session) {
      try {
        const { sessions } = await this.request<{ sessions: ViewState['sessions'] }>('/v1/sessions');
        if (generation === this.selectionGeneration) this.set({ sessions });
      } catch { /* Existing navigation can still be used while offline. */ }
    }
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    globalThis.addEventListener?.('online', this.reconnect);
    globalThis.addEventListener?.('offline', this.disconnected);
    void this.refresh();
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    globalThis.removeEventListener?.('online', this.reconnect);
    globalThis.removeEventListener?.('offline', this.disconnected);
    this.forgetBrowserControl();
  }
  private disconnected = () => {
    this.linkGeneration++;
    this.set({ connection: 'offline', syncStatus: 'offline' });
    this.forgetBrowserControl();
  };
  private reconnect = async () => {
    await this.refreshing;
    if (!this.stopped) await this.refresh();
  };
  clearNotice = () => this.set({ notice: '' });
  async send(message: string): Promise<boolean> {
    if (this.state.sending || isActive(this.state.session) || !this.sessionId || this.state.session?.id !== this.sessionId) return false;
    if (!message.trim() || new TextEncoder().encode(message).byteLength > 16_384 || message.includes('\0')) {
      this.set({ notice: '请写一点内容，长度不超过 16 KiB。' }); return false;
    }
    const id = this.sessionId;
    this.set({ sending: true, notice: '' });
    try {
      await this.request(`/v1/sessions/${id}/messages`, { message });
      await this.refreshing;
      await this.refresh();
      return true;
    } catch (error) {
      this.set({ notice: error instanceof ApiError ? errorMessage(error) : '暂时无法确认消息是否送达。请先刷新对话，核对后再发送，避免重复操作。' });
      return false;
    } finally { this.set({ sending: false }); }
  }
  async decide(approval: CommandApproval, decision: 'approve' | 'deny') {
    if (this.state.deciding) return;
    this.set({ deciding: approval.id, notice: '' });
    try {
      await this.request(`/v1/approvals/${approval.id}`, { sessionId: approval.sessionId, version: approval.version, decision });
      this.set({ notice: decision === 'approve' ? '已提交本次确认，执行结果会回到原对话。' : '已拒绝这项操作。' });
    } catch (error) { this.set({ notice: error instanceof ApiError ? errorMessage(error) : '确认结果暂时未知。请刷新列表和原对话核对，不要重复确认。' }); }
    finally { await this.refreshing; await this.refresh(); this.set({ deciding: null }); }
  }
  async openSession(id: string) {
    if (id === this.state.session?.id) return true;
    const generation = this.selectSession(id);
    await this.refreshing;
    if (generation !== this.selectionGeneration) return false;
    await this.refresh();
    return generation === this.selectionGeneration && this.getSnapshot().session?.id === id;
  }

  /** Verify a source against the current ledger before bringing older history into view. */
  async locateTurn(sessionId: string, turnId: string, isCurrent: () => boolean): Promise<'found' | 'missing' | 'unavailable' | 'aborted'> {
    const selection = this.selectionGeneration;
    const link = this.linkGeneration;
    const current = () => isCurrent() && selection === this.selectionGeneration && this.state.session?.id === sessionId;
    const connected = () => link === this.linkGeneration && this.state.syncStatus === 'current';
    if (!current()) return 'aborted';
    if (!connected()) return 'unavailable';
    try {
      const source = await this.request<Session['turns'][number]>(`/v1/turns/${turnId}`);
      if (!current()) return 'aborted';
      if (source.sessionId !== sessionId || source.deletedAt !== null) return 'missing';
      while (current() && connected()) {
        const session = this.state.session!;
        if (session.turns.some((turn) => turn.id === turnId && turn.deletedAt === null)) return 'found';
        const before = session.historyBefore;
        if (!before || BigInt(source.position) >= BigInt(before)) return 'missing';
        const page = await this.loadHistoryPage(sessionId, selection, () => current() && connected());
        if (page === 'unavailable') return 'unavailable';
        if (page === 'end') return 'missing';
      }
      return current() ? 'unavailable' : 'aborted';
    } catch (error) {
      if (!current()) return 'aborted';
      return error instanceof ApiError && error.status === 404 ? 'missing' : 'unavailable';
    }
  }
  private async mutate(key: string, action: () => Promise<void>): Promise<boolean> {
    if (this.state.mutating) return false;
    this.set({ mutating: key, notice: '' });
    try { await action(); await this.refreshing; await this.refresh(); return true; }
    catch (error) {
      this.set({ notice: error instanceof ApiError ? errorMessage(error) : '暂时无法确认操作结果。请先刷新核对，避免重复操作。' });
      if (error instanceof ApiError && error.status === 409) { await this.refreshing; await this.refresh(); }
      return false;
    }
    finally { this.set({ mutating: null }); }
  }
  async newSession(kind: 'side' | 'temporary', title?: string, source?: { sourceSessionId: string; sourceTurnId: string; carriedContent: string }) {
    return this.mutate('new-session', async () => {
      const session = await this.request<Session>('/v1/sessions', { kind, ...(title ? { title } : {}), ...source });
      if (kind === 'temporary') this.temporaryId = session.id;
      this.selectSession(session.id);
      this.remember(session.id, kind !== 'temporary'); this.set({ session: { ...session, turns: [] }, proposals: [], deletion: null });
    });
  }
  async archive(session: ViewState['sessions'][number]) {
    return this.mutate(`archive:${session.id}`, async () => {
      await this.request(`/v1/sessions/${session.id}/archive`, { archived: !session.archived, version: session.version });
      this.set({ notice: session.archived ? '侧聊已回到列表。' : '侧聊已归档，里面的待办和进行中的工作仍会继续。' });
    });
  }
  async prepareDeletion(id: string) {
    try { this.set({ deletion: await this.request(`/v1/sessions/${id}/deletion`) }); }
    catch (error) { this.set({ notice: errorMessage(error) }); }
  }
  clearDeletion = () => this.set({ deletion: null });
  async confirmDeletion() {
    const plan = this.state.deletion;
    if (!plan) return false;
    return this.mutate('delete-session', async () => {
      await this.request(`/v1/sessions/${plan.sessionId}/delete`, { version: plan.version, decision: 'delete_and_cancel' });
      this.set({ deletion: null, notice: '侧聊已删除，列出的未完成工作已停止。长期记忆可另行查看和忘记。' });
      this.syncedSessions.delete(plan.sessionId);
      if (this.sessionId === plan.sessionId) { this.selectSession(null); try { this.storage?.setItem(this.storageKey, ''); } catch { /* Storage is optional. */ } }
    });
  }
  async endTemporary() {
    const session = this.state.session;
    if (session?.kind !== 'temporary') return false;
    return this.mutate('end-temporary', async () => {
      await this.request(`/v1/sessions/${session.id}/delete`, {});
      this.temporaryId = null;
      this.selectSession(null); this.savedSessionChecked = false;
    });
  }
  async addTodo(title: string, date: string) {
    const session = this.state.session;
    if (!session || session.kind === 'temporary') return false;
    return this.mutate('add-todo', async () => {
      await this.request('/v1/todos', { sessionId: session.id, title, dueDate: date || null,
        requestKey: globalThis.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random().toString(36).slice(2)}` });
    });
  }
  async setTodo(todo: Todo, action: 'complete' | 'cancel') {
    return this.mutate(`todo:${todo.id}`, async () => { await this.request(`/v1/todos/${todo.id}/${action}`, { version: todo.version }); });
  }
  async agree(proposal: TodoProposal) {
    return this.mutate(`agree:${proposal.id}`, async () => { await this.request(`/v1/todo-proposals/${proposal.id}/agree`, { sessionId: proposal.sessionId, version: proposal.version, decision: 'agree' }); });
  }
  async updateMemory(fact: MemoryFact, value: string) {
    const session = this.state.session;
    if (!session || session.kind === 'temporary') return false;
    return this.mutate(`memory:${fact.key}`, async () => { await this.request('/v1/memory', { sessionId: session.id, key: fact.key, value, expectedVersion: fact.version }); });
  }
  async forget(fact: MemoryFact) {
    const session = this.state.session;
    if (!session || session.kind === 'temporary') return false;
    return this.mutate(`memory:${fact.key}`, async () => {
      const result = await this.request<{ scope: string }>('/v1/memory/forget', { sessionId: session.id, key: fact.key, version: fact.version });
      this.set({ notice: result.scope });
    });
  }
  async cancelTurn(id: string) { return this.mutate(`cancel:${id}`, async () => { await this.request(`/v1/turns/${id}/cancel`, {}); }); }
  clearImportPreview = () => { ++this.importGeneration; this.set({ importPreview: null }); };
  async extractXls(filename: string, base64: string): Promise<{ sheets: { name: string; content: string }[] }> {
    return this.request('/v1/timetable/imports/xls', { filename, base64, synthetic: true });
  }
  async previewImport(filename: string, content: string, metadata: ImportMetadata) {
    if (this.state.session?.kind === 'temporary') { this.set({ notice: '请回到普通对话再导入要长期使用的课表。' }); return false; }
    if (this.state.mutating) return false;
    this.clearImportPreview();
    const generation = this.importGeneration;
    let accepted = false;
    const succeeded = await this.mutate('import-preview', async () => {
      try {
        const preview = await this.request<ImportPreview>('/v1/timetable/imports/preview', { filename, content, metadata });
        if (generation !== this.importGeneration) return;
        this.set({ importPreview: preview }); accepted = true;
      } catch (error) { if (generation === this.importGeneration) throw error; }
    });
    return succeeded && accepted;
  }
  async confirmImport() {
    const row = this.state.importPreview, session = this.state.session;
    if (!row || !session || session.kind === 'temporary') return false;
    const generation = this.importGeneration;
    return this.mutate('import-confirm', async () => {
      const confirmed = await this.request<ImportPreview>(`/v1/timetable/imports/${row.id}/confirm`, { sessionId: session.id, version: row.version, decision: 'confirm' });
      if (generation !== this.importGeneration) return;
      this.set({ importPreview: confirmed, notice: '课表已校对生效。今天的查询和新提醒会使用这一版本；已生成的早报保留原内容。' });
    });
  }
  async proposeReminder(building: string, condition: 'next_class' | 'all_today', target?: ClassroomReminder, cancel = false) {
    const session = this.state.session;
    if (!session || session.kind === 'temporary') return false;
    return this.mutate('reminder-propose', async () => {
      await this.request('/v1/reminder-proposals', { sessionId: session.id, building, condition, courseIds: target?.courseIds ?? [],
        requestKey: globalThis.crypto?.randomUUID?.() ?? `reminder-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        ...(target ? { targetId: target.id, targetVersion: target.version, action: cancel ? 'cancel' : 'update' } : {}) });
      this.set({ notice: '具体方案已列在下方，确认前不会改变提醒。' });
    });
  }
  async agreeReminder(proposal: ReminderProposal) {
    return this.mutate(`reminder-agree:${proposal.id}`, async () => { await this.request(`/v1/reminder-proposals/${proposal.id}/agree`, { sessionId: proposal.sessionId, version: proposal.version, decision: 'agree' }); });
  }
  async setQuiet(enabled: boolean, start: string, end: string) {
    const session = this.state.session, settings = this.state.quiet;
    if (!session || !settings || session.kind === 'temporary') return false;
    return this.mutate('quiet', async () => { await this.request('/v1/quiet', { sessionId: session.id, version: settings.version, decision: 'confirm', enabled, start, end }); });
  }
  private updateSimulation() {
    const data = this.simulatedDevice.snapshot();
    this.set({ simulation: { ...this.state.simulation, bundle: data.bundle, notifications: data.notifications, pendingCount: data.pending.length } });
  }
  simulationConnection = (online: boolean) => this.set({ simulation: { ...this.state.simulation, online } });
  async cacheRules() {
    if (!this.state.simulation.online) return false;
    return this.mutate('cache-rules', async () => { this.simulatedDevice.cache(await this.request('/v1/device/rules?deviceId=sim-classroom')); this.updateSimulation(); });
  }
  simulateArrival(building: string) {
    this.simulatedDevice.arrive(building); this.updateSimulation();
  }
  async syncSimulation() {
    if (!this.state.simulation.online) return false;
    return this.mutate('simulation-sync', async () => {
      try {
        await this.simulatedDevice.upload((event) => this.request('/v1/device/events', event));
        await this.request('/v1/deliveries/dispatch', {});
        const data = await this.request<{ inbox: Parameters<SimulatedDevice['receive']>[0] }>('/v1/device/inbox?deviceId=sim-classroom');
        for (const id of this.simulatedDevice.receive(data.inbox)) await this.request(`/v1/deliveries/${id}/ack`, { deviceId: 'sim-classroom', decision: 'device_confirmed' });
      } finally { this.updateSimulation(); }
    });
  }
  async resolvePhoneReminder(id: string): Promise<string | null> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
    const { inbox } = await this.request<{ inbox: Parameters<SimulatedDevice['receive']>[0] }>('/v1/device/inbox?deviceId=sim-classroom');
    const message = inbox.find((row) => row.id === id)?.message;
    if (!message || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(message.sessionId)) return null;
    if (!['arrival', 'briefing', 'monitor', 'development', 'reminder'].includes(message.kind)) return null;
    return message.sessionId;
  }
  async loadPhoneReminderDelivery(sessionId: string, id: string) {
    const generation = ++this.deliveryGeneration, selection = this.selectionGeneration, link = this.linkGeneration;
    const current = () => generation === this.deliveryGeneration && selection === this.selectionGeneration && link === this.linkGeneration && this.state.session?.id === sessionId;
    try {
      const exact = await this.request<ViewState['deliveries'][number]>(`/v1/deliveries/${encodeURIComponent(id)}?sessionId=${encodeURIComponent(sessionId)}`);
      if (!current()) throw new Error('superseded');
      if (!exact || exact.id !== id || exact.message.sessionId !== sessionId || exact.status === 'expired' || exact.status === 'cancelled') {
        this.phoneReminder = null; this.set({ deliveries: this.state.deliveries.filter(row => row.id !== id) }); return false;
      }
      this.phoneReminder = {sessionId, id};
      this.set({ deliveries: [...this.state.deliveries.filter(row => row.id !== id), exact] }); return true;
    } catch (error) {
      if (!current()) throw new Error('superseded');
      if (error instanceof ApiError && error.status === 404) { this.phoneReminder = null; this.set({ deliveries: this.state.deliveries.filter(row => row.id !== id) }); return false; }
      throw error;
    }
  }
  async loadWeek() {
    if (this.state.loadingWeek) return;
    this.set({ loadingWeek: true });
    try { this.set({ week: await this.request<WeekSchedule>('/v1/timetable/week') }); this.sectionError('week'); }
    catch { this.sectionError('week', '本周安排暂时无法读取。'); }
    finally { this.set({ loadingWeek: false }); }
  }
  async createTimedReminder(title: string, date: string, time: string, requestKey: string) {
    const session = this.state.session; if (!session || session.kind === 'temporary') return false;
    return this.mutate('timed-create', async () => { await this.request('/v1/timed-reminders', {sessionId: session.id, title, date, time, requestKey, decision: 'create_once'}); });
  }
  async changeTimedReminder(row: TimedReminder, decision: 'cancel' | 'confirm_update', title = '', date = '', time = '') {
    return this.mutate(`timed-change:${row.id}`, async () => { await this.request(`/v1/timed-reminders/${row.id}`, {version:row.version,decision,...(decision === 'confirm_update' ? {title,date,time} : {})}); });
  }
  async readDelivery(id: string, deviceId: string) { return this.mutate(`read:${id}`, async () => { await this.request(`/v1/deliveries/${id}/ack`, { deviceId, decision: 'read' }); }); }
  async proposeMonitor(plan: MonitorPlan) {
    const session = this.state.session;
    if (!session || session.kind === 'temporary') return false;
    return this.mutate('monitor-propose', async () => {
      await this.request('/v1/monitor-proposals', { sessionId: session.id, requestKey: globalThis.crypto?.randomUUID?.() ?? `monitor-${Date.now()}-${Math.random()}`, plan });
      this.set({ notice: '合成监测方案已列在下方，确认后才开始检查。' });
    });
  }
  async agreeMonitor(proposal: MonitorProposal) { return this.mutate(`monitor-agree:${proposal.id}`, async () => { await this.request(`/v1/monitor-proposals/${proposal.id}/agree`, { sessionId: proposal.sessionId, version: proposal.version, decision: 'agree' }); }); }
  async checkMonitor(row: Subscription) { return this.mutate(`monitor-check:${row.id}`, async () => { await this.request(`/v1/monitors/${row.id}/check`, {}); }); }
  async cancelMonitor(row: Subscription) { return this.mutate(`monitor-cancel:${row.id}`, async () => { await this.request(`/v1/monitors/${row.id}/cancel`, { sessionId: row.sessionId, version: row.version, decision: 'cancel' }); }); }
  async createBrowserDemo() {
    const session = this.state.session;
    if (!session || session.kind === 'temporary') return false;
    return this.mutate('browser-demo', async () => { await this.request('/v1/browser-tasks', { sessionId: session.id, decision: 'simulate' }); });
  }
  async acquireBrowser(task: BrowserTask) {
    if (this.browserGrant) return false;
    return this.mutate(`browser-acquire:${task.id}`, async () => {
      const result = await this.request<{ task: BrowserTask; control: { token: string; grantId: string; deviceId: string; expiresAt: number }; frame: SyntheticFrame }>(`/v1/browser-tasks/${task.id}/acquire`, { version: task.version, decision: 'takeover', deviceId: 'sim-browser', ttlSeconds: 60 });
      this.browserGrant = { taskId: task.id, ...result.control, sequence: 0 };
      this.set({ browserViewer: { taskId: task.id, expiresAt: result.control.expiresAt, frame: result.frame } });
    });
  }
  private controlBody(grant: NonNullable<TrialClient['browserGrant']>) { return { deviceId: grant.deviceId, grantId: grant.grantId, token: grant.token }; }
  private forgetBrowserControl() { this.browserGrant = null; this.set({ browserViewer: null }); }
  async updateBrowserFrame() {
    const grant = this.browserGrant;
    if (!grant || this.frameLoading || this.state.mutating) return;
    if (grant.expiresAt <= Date.now()) { this.forgetBrowserControl(); return; }
    this.frameLoading = true;
    try {
      const frame = await this.request<SyntheticFrame>(`/v1/browser-tasks/${grant.taskId}/frame`, this.controlBody(grant));
      if (this.browserGrant === grant) this.set({ browserViewer: { taskId: grant.taskId, expiresAt: grant.expiresAt, frame } });
    } catch (error) {
      if (this.browserGrant === grant) { this.forgetBrowserControl(); this.set({ notice: errorMessage(error) }); }
    } finally { this.frameLoading = false; }
  }
  async browserInput(action: 'private_demo' | 'complete_demo') {
    const grant = this.browserGrant;
    if (!grant || grant.expiresAt <= Date.now()) { this.forgetBrowserControl(); return false; }
    return this.mutate('browser-input', async () => {
      try {
        await this.request(`/v1/browser-tasks/${grant.taskId}/input`, { ...this.controlBody(grant), sequence: ++grant.sequence, action });
        await this.updateBrowserFrameAfterInput(grant);
        this.set({ notice: action === 'private_demo' ? '模拟私密输入已处理，只传演练动作，没有密码或验证码内容。' : '模拟验证已完成。请明确交回，让助手重新检查原页面。' });
      } catch (error) { this.forgetBrowserControl(); throw error; }
    });
  }
  private async updateBrowserFrameAfterInput(grant: NonNullable<TrialClient['browserGrant']>) {
    const frame = await this.request<SyntheticFrame>(`/v1/browser-tasks/${grant.taskId}/frame`, this.controlBody(grant));
    if (this.browserGrant === grant) this.set({ browserViewer: { taskId: grant.taskId, expiresAt: grant.expiresAt, frame } });
  }
  async releaseBrowserControl(handBack = false) {
    const grant = this.browserGrant;
    if (!grant) return false;
    this.forgetBrowserControl();
    return this.mutate('browser-release', async () => { await this.request(`/v1/browser-tasks/${grant.taskId}/${handBack ? 'hand-back' : 'disconnect'}`, { ...this.controlBody(grant), ...(handBack ? { decision: 'hand_back' } : {}) }); });
  }
  async simulateBrowser(task: BrowserTask, fault: 'freeze' | 'session_lost' | 'reconnect') {
    return this.mutate('browser-simulate', async () => { await this.request(`/v1/browser-tasks/${task.id}/simulate`, { version: task.version, decision: 'simulate', fault }); if (this.browserGrant?.taskId === task.id) this.forgetBrowserControl(); });
  }
  async cancelBrowser(task: BrowserTask) { return this.mutate('browser-cancel', async () => { await this.request(`/v1/browser-tasks/${task.id}/cancel`, { version: task.version, decision: 'cancel' }); if (this.browserGrant?.taskId === task.id) this.forgetBrowserControl(); }); }
  private developmentKey(key: string) {
    const old = this.developmentRequests.get(key); if (old) return old;
    const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.developmentRequests.set(key, id); return id;
  }
  async createDevelopment(broken = false) {
    const session = this.state.session; if (!session || session.kind === 'temporary') return false;
    const key = `create:${session.id}:${broken}`, requestKey = this.developmentKey(key);
    return this.mutate('development-create', async () => {
      await this.request('/v1/development-tasks', { sessionId: session.id, requestKey, workspace: `trial-${requestKey}`, title: '虚构纸星清单', instruction: broken ? '演练产物错误' : '完成虚构纸星清单并给我试用。', decision: 'start_synthetic' });
      this.developmentRequests.delete(key);
    });
  }
  async prepareExistingDevelopment() {
    const key = this.developmentKey('existing');
    return this.mutate('development-existing', async () => { this.set({ existingDevelopment: await this.request('/v1/development-tasks/existing-demo', { workspace: `existing-${key}`, decision: 'simulate' }) }); });
  }
  async adoptDevelopment() {
    const session = this.state.session, sample = this.state.existingDevelopment; if (!session || session.kind === 'temporary' || !sample) return false;
    return this.mutate('development-adopt', async () => {
      await this.request('/v1/development-tasks/adopt', { sessionId: session.id, requestKey: this.developmentKey(`adopt:${sample.threadId}`), workspace: sample.workspace, threadId: sample.threadId, decision: 'follow_synthetic' });
      this.set({ existingDevelopment: null }); this.developmentRequests.delete('existing');
    });
  }
  async developmentRunHistory(taskId: string): Promise<DevelopmentRun[]> {
    const { occurrences } = await this.request<ReturnType<DevelopmentService['wakeDetail']>>(`/v1/development-tasks/${taskId}/wake-rules`);
    return occurrences;
  }
  async instructDevelopment(task: DevelopmentTask, text: string, interrupt = false) {
    const key = `instruction:${task.id}:${text}:${interrupt}`;
    return this.mutate(`development-instruct:${task.id}`, async () => {
      await this.request(`/v1/development-tasks/${task.id}/instructions`, { sessionId: task.sessionId, text, requestKey: this.developmentKey(key), mode: interrupt ? 'interrupt' : 'auto' });
      this.developmentRequests.delete(key); this.set({ notice: '新要求已记录。任务里会显示实际接收的轮次，等待转达时不会声称已经送达。' });
    });
  }
  async decideDevelopment(task: DevelopmentTask, decision: 'accept' | 'redo' | 'deliver_trial') {
    return this.mutate(`development-decision:${task.id}`, async () => {
      await this.request(`/v1/development-tasks/${task.id}/${decision === 'deliver_trial' ? 'prepare-trial' : 'decision'}`, { sessionId: task.sessionId, artifactVersion: task.artifactVersion, targetRevision: task.targetRevision, decision });
    });
  }
  async stopDevelopment(task: DevelopmentTask) { return this.mutate(`development-stop:${task.id}`, async () => { await this.request(`/v1/development-tasks/${task.id}/stop`, { sessionId: task.sessionId, version: task.version, decision: 'stop' }); }); }
  async recoverDevelopment(task: DevelopmentTask) { return this.mutate(`development-recover:${task.id}`, async () => { await this.request(`/v1/development-tasks/${task.id}/recover`, {}); }); }
  async targetDevelopment(task: DevelopmentTask, target: string) { return this.mutate(`development-target:${task.id}`, async () => { await this.request(`/v1/development-tasks/${task.id}/target`, { sessionId: task.sessionId, version: task.version, target, decision: 'change_trial_target' }); }); }
  async recoverSession() {
    await this.refreshing;
    this.selectSession(null);
    try { this.storage?.setItem(this.storageKey, ''); } catch { /* Storage is optional. */ }
    await this.refresh();
  }
  private async loadHistoryPage(id: string, selection: number, isCurrent = () => true): Promise<'loaded' | 'end' | 'retry' | 'unavailable'> {
    await this.refreshing;
    const current = () => isCurrent() && selection === this.selectionGeneration && this.state.session?.id === id;
    if (!current()) return 'unavailable';
    const cached = this.syncedSessions.get(id);
    const before = cached?.session.historyBefore;
    if (!cached || !before) return 'end';
    const result = await this.request<ReturnType<SyncService['history']>>(`/v1/sessions/${id}/history?before=${before}`);
    if (!current()) return 'unavailable';
    const latest = this.syncedSessions.get(id);
    if (latest?.cursor !== cached.cursor || latest.session.historyBefore !== before ||
      latest.memoryRevision !== cached.memoryRevision || latest.permissionRevision !== cached.permissionRevision) return 'retry';
    const next = result.turns.length ? result.before : null;
    if (next && BigInt(next) >= BigInt(before)) return 'unavailable';
    const merged = new Map([...result.turns, ...latest.session.turns].map((turn) => [turn.id, turn]));
    const expanded = { ...latest.session, turns: [...merged.values()].sort(compareTurnPosition), historyBefore: next };
    this.syncedSessions.set(id, { ...latest, session: expanded });
    this.set({ session: expanded });
    return 'loaded';
  }

  async loadOlder() {
    const session = this.state.session;
    if (!session?.historyBefore || session.kind === 'temporary') return false;
    const selection = this.selectionGeneration;
    return this.mutate('older-history', async () => {
      await this.loadHistoryPage(session.id, selection);
    });
  }
  async editMessage(turn: Session['turns'][number], message: string) { return this.mutate('message-edit', async () => { await this.request(`/v1/turns/${turn.id}/edit`, { version: turn.messageVersion, message }); }); }
  async deleteMessage(turn: Session['turns'][number]) { return this.mutate('message-delete', async () => { await this.request(`/v1/turns/${turn.id}/delete`, { version: turn.messageVersion, decision: 'delete_message' }); }); }
  async editTodo(todo: Todo, title: string, date: string) { return this.mutate(`todo-edit:${todo.id}`, async () => { await this.request(`/v1/todos/${todo.id}/edit`, { version: todo.version, title, dueDate: date || null }); }); }
  async deleteTodo(todo: Todo) { return this.mutate(`todo-delete:${todo.id}`, async () => { await this.request(`/v1/todos/${todo.id}/delete`, { version: todo.version, decision: 'delete_todo' }); }); }
  async createSampleFiles() {
    const session = this.state.session; if (!session || session.kind === 'temporary') return false;
    return this.mutate('sample-files', async () => { await this.request('/v1/files/samples', { sessionId: session.id, decision: 'create_samples', ...(session.turns.at(-1) ? { turnId: session.turns.at(-1)!.id } : {}) }); });
  }
  async previewFile(file: DeliveredFile, isCurrent: () => boolean) {
    const generation = ++this.previewGeneration;
    try {
      const preview = await this.request<ReturnType<FileService['preview']>>(`/v1/files/${file.id}/preview?version=${file.version}`);
      if (generation === this.previewGeneration && isCurrent() && this.state.files.some((current) => current.id === file.id && current.version === file.version)) this.set({ preview });
    } catch (error) {
      if (generation === this.previewGeneration && isCurrent()) this.set({ notice: errorMessage(error) });
    }
  }
  closePreview = () => { this.previewGeneration++; this.set({ preview: null }); };
  async exportSelection(selection: ExportSelection) {
    return this.mutate('export', async () => {
      const archive = await this.request<ViewState['archives'][number]>('/v1/exports', { selection });
      const withheld = Number(archive.details.withheld ?? 0);
      this.set({ notice: withheld ? `导出已准备好。有 ${withheld} 份原件按当前隐私记录未放入包中。请在资料与备份中下载。` : '导出已准备好。请在资料与备份中下载。' });
    });
  }
  async createBackup() {
    return this.mutate('backup', async () => { await this.request('/v1/backups', {}); this.set({ notice: '整套备份已准备好。下载由浏览器保存，可在浏览器的下载列表查看进度。' }); });
  }
  private async fileBase64(file: File, limit: number) {
    if (file.size > limit) throw new ApiError('invalid_file', 400);
    const bytes = new Uint8Array(await file.arrayBuffer()); let text = '';
    for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return btoa(text);
  }
  async uploadSample(file: File) {
    const session = this.state.session; if (!session || session.kind === 'temporary') return false;
    return this.mutate('file-upload', async () => { await this.request('/v1/files', { sessionId: session.id, name: file.name, contentBase64: await this.fileBase64(file, 4 * 1024 * 1024), synthetic: true, ...(session.turns.at(-1) ? { turnId: session.turns.at(-1)!.id } : {}) }); });
  }
  async restoreBackup(file: File) {
    return this.mutate('restore', async () => { const result = await this.request<RestoreReceipt>('/v1/restores', { archiveBase64: await this.fileBase64(file, 32 * 1024 * 1024), decision: 'restore_isolated' }); this.set({ notice: result.message }); });
  }
  async changePermission(permission: ViewState['permissions'][number], grant = false) {
    return this.mutate('permission', async () => { await this.request(`/v1/permissions/${permission.scope}`, { version: permission.version, decision: grant ? 'grant' : 'revoke' }); this.set({ notice: grant ? '权限已更新。旧审批与旧任务不会自行继续，请在核对后明确交代下一步。' : '权限已撤销。后续工具调用和结果发布会停下，在途动作的实际影响仍需核对。' }); });
  }
  async checkBriefing() {
    if (this.state.checkingBriefing) return;
    this.set({ checkingBriefing: true });
    try {
      const result = await this.request<{ status: string }>('/v1/briefings/trigger', {});
      this.set({ notice: result.status === 'not_due' ? '还没到早报时间，今天的课程现在就可以查看。' : '今天的早报已准备好。' });
    } catch (error) { this.set({ notice: errorMessage(error) }); }
    finally { await this.refreshing; await this.refresh(); this.set({ checkingBriefing: false }); }
  }
}
