import { createHash, randomUUID } from 'node:crypto';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { StateStore } from './state.js';
import { TimetableImportService, importedLessons, strictFields } from './timetable-import.js';
import { AppError } from './errors.js';
import { shortText } from './life-state.js';
import { localCalendar } from './calendar.js';
import { slashCommand } from './slash-command.js';
import { simulatedDeviceId } from './delivery.js';
import { evaluateArrivals, type ClassroomReminder, type ReminderConditions, type RuleBundle, type ArrivalEvent } from './reminder-rules.js';
import { textRedactor } from './logger.js';

export interface ReminderProposal {
  id: string; sessionId: string; sourceTurnId: string | null; requestKey: string; version: string;
  action: 'create' | 'update' | 'cancel'; conditions: ReminderConditions; targetId: string | null; targetVersion: string | null;
  acceptedId: string | null; createdAt: number;
}
export type ReminderArgs = { action: 'propose' | 'agree' | 'list' | 'quiet_set' | 'quiet_cancel'; id?: string; building?: string; condition?: 'next_class' | 'all_today' };
export function parseReminderArgs(raw: unknown): ReminderArgs {
  const value = strictFields(raw, ['action', 'id', 'building', 'condition']);
  if (!['propose', 'agree', 'list', 'quiet_set', 'quiet_cancel'].includes(String(value.action))) throw new AppError('invalid_reminder_input');
  for (const key of ['id', 'building']) if (value[key] !== undefined) shortText(value[key], 100);
  if (value.condition !== undefined && !['next_class', 'all_today'].includes(String(value.condition))) throw new AppError('invalid_reminder_input');
  return value as unknown as ReminderArgs;
}

export function classroomRequest(text: string): { conditions: ReminderConditions; targetId: string | null } | undefined {
  const command = slashCommand(text);
  if (!command || command.name !== 'remind') return;
  const named = /^([0-9a-f-]{36})\s+(.+)$/i.exec(command.rest);
  const body = (named ? named[2]! : command.rest).trim();
  if (!body || body === 'list' || body.startsWith('agree')) return;
  const today = /\s+today$/.test(body);
  const building = body.replace(/\s+today$/, '').trim();
  if (!building) return;
  return { targetId: named?.[1] ?? null, conditions: { building: shortText(building, 80), condition: today ? 'all_today' : 'next_class', courseIds: [] } };
}

export class ReminderService {
  readonly imports: TimetableImportService;
  private readonly redact: (value: string) => string;
  constructor(readonly store: StateStore, readonly timeZone = 'Asia/Shanghai', secrets: readonly string[] = [], private readonly now = Date.now) {
    this.imports = new TimetableImportService(store, secrets, now); this.redact = (value) => store.life.protectedText(textRedactor(secrets)(value));
  }
  reminders(): ClassroomReminder[] {
    return (this.store.db.prepare(`SELECT r.* FROM classroom_reminders r JOIN sessions s ON s.id=r.sessionId WHERE s.deletedAt IS NULL ORDER BY r.rowid`).all() as unknown as { id: string; sessionId: string; version: string; payload: string; enabled: number; confirmedAt: number; consentTurnId: string | null; proposalId: string }[])
      .map((row) => { const { payload, ...rest } = row; return { ...JSON.parse(payload) as ReminderConditions, ...rest, enabled: Boolean(row.enabled) }; });
  }
  proposals(sessionId?: string): ReminderProposal[] {
    if (sessionId) this.store.session(sessionId);
    return (this.store.db.prepare(`SELECT p.payload,p.acceptedId FROM reminder_proposals p JOIN sessions s ON s.id=p.sessionId
      WHERE s.deletedAt IS NULL ${sessionId ? 'AND p.sessionId=?' : ''} ORDER BY p.rowid`).all(...(sessionId ? [sessionId] : [])) as { payload: string; acceptedId: string | null }[])
      .map((row) => ({ ...JSON.parse(row.payload) as ReminderProposal, acceptedId: row.acceptedId }));
  }
  propose(raw: unknown): ReminderProposal {
    const input = strictFields(raw, ['sessionId', 'sourceTurnId', 'requestKey', 'building', 'condition', 'courseIds', 'targetId', 'targetVersion', 'action']);
    const sessionId = shortText(input.sessionId), session = this.store.session(sessionId), requestKey = this.redact(shortText(input.requestKey, 200));
    const building = this.redact(shortText(input.building, 80));
    if (!['next_class', 'all_today'].includes(String(input.condition)) || !Array.isArray(input.courseIds ?? []) || ((input.courseIds as unknown[] | undefined)?.length ?? 0) > 200) throw new AppError('invalid_reminder_input');
    const courseIds = (input.courseIds as unknown[] | undefined ?? []).map((value) => this.redact(shortText(value, 64)));
    if (courseIds.some((id) => !/^[a-zA-Z0-9_-]+$/.test(id)) || new Set(courseIds).size !== courseIds.length) throw new AppError('invalid_reminder_input');
    const sourceTurnId = input.sourceTurnId === undefined ? null : shortText(input.sourceTurnId);
    if (sourceTurnId && this.store.turn(sourceTurnId).sessionId !== sessionId) throw new AppError('invalid_reminder_source');
    const targetId = input.targetId === undefined || input.targetId === null ? null : shortText(input.targetId);
    const target = targetId ? this.reminders().find((row) => row.id === targetId) : undefined;
    if (targetId && (!target || (session.kind !== 'main' && target.sessionId !== sessionId))) throw new AppError('reminder_not_found', 404);
    if (target && target.version !== input.targetVersion) throw new AppError('reminder_stale', 409);
    const action = input.action ?? (target ? 'update' : 'create');
    if (!['create', 'update', 'cancel'].includes(String(action)) || (action === 'create') !== !target) throw new AppError('invalid_reminder_input');
    const proposal: ReminderProposal = { id: randomUUID(), sessionId, sourceTurnId, requestKey, version: randomUUID(), action: action as ReminderProposal['action'],
      conditions: { building, condition: input.condition as ReminderConditions['condition'], courseIds }, targetId, targetVersion: target?.version ?? null, acceptedId: null, createdAt: this.now() };
    return this.store.atomic(() => {
      const old = this.proposals(sessionId).find((row) => row.requestKey === requestKey);
      if (old) {
        if (JSON.stringify(old.conditions) !== JSON.stringify(proposal.conditions) || old.targetId !== targetId || old.action !== action || old.targetVersion !== proposal.targetVersion) throw new AppError('reminder_key_conflict', 409);
        return old;
      }
      this.store.db.prepare('INSERT INTO reminder_proposals VALUES(?,?,?,?,?,?,?,?)').run(proposal.id, sessionId, sourceTurnId, requestKey, proposal.version, JSON.stringify(proposal), null, proposal.createdAt);
      return proposal;
    });
  }
  agree(id: string, raw: unknown, consentTurnId: string | null = null): ClassroomReminder {
    const input = strictFields(raw, ['sessionId', 'version', 'decision']);
    return this.store.atomic(() => {
      const sessionId = shortText(input.sessionId); this.store.session(sessionId);
      const proposal = this.proposals(sessionId).find((row) => row.id === id);
      if (!proposal) throw new AppError('reminder_proposal_not_found', 404);
      if (input.decision !== 'agree' || input.version !== proposal.version) throw new AppError('reminder_unconfirmed_or_stale', 409);
      if (proposal.acceptedId) {
        const existing = this.reminders().find((row) => row.id === proposal.acceptedId);
        if (!existing) throw new AppError('reminder_not_found', 404);
        return existing;
      }
      let reminderId: string = randomUUID(), originSession = sessionId;
      if (proposal.targetId) {
        const current = this.reminders().find((row) => row.id === proposal.targetId);
        if (!current || current.version !== proposal.targetVersion) throw new AppError('reminder_stale', 409);
        reminderId = current.id; originSession = current.sessionId;
      }
      if (consentTurnId && this.store.turn(consentTurnId).sessionId !== sessionId) throw new AppError('invalid_reminder_source');
      const version = randomUUID();
      this.store.db.prepare(`INSERT INTO classroom_reminders VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        version=excluded.version,payload=excluded.payload,enabled=excluded.enabled,confirmedAt=excluded.confirmedAt,consentTurnId=excluded.consentTurnId,proposalId=excluded.proposalId`)
        .run(reminderId, originSession, version, JSON.stringify(proposal.conditions), proposal.action === 'cancel' ? 0 : 1, this.now(), consentTurnId, proposal.id);
      this.store.db.prepare('UPDATE reminder_proposals SET acceptedId=? WHERE id=?').run(reminderId, proposal.id);
      if (proposal.targetId) this.cancelQueued(proposal.targetId);
      return this.reminders().find((row) => row.id === reminderId)!;
    });
  }
  private cancelQueued(reminderId: string): void {
    this.store.db.prepare(`UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE status IN ('pending','attempting','accepted')
      AND messageId IN (SELECT id FROM delivery_messages WHERE json_extract(payload,'$.reminderId')=?)`).run(reminderId);
  }
  rules(device: unknown): RuleBundle {
    const deviceId = simulatedDeviceId(device), at = this.now(), date = localCalendar(at, this.timeZone).date, table = this.imports.current();
    const ready = table && date >= table.metadata.validFrom && date <= table.metadata.validUntil;
    const bundle: RuleBundle = { id: randomUUID(), synthetic: true, deviceId, date, timeZone: this.timeZone, downloadedAt: at,
      status: ready ? 'ready' : 'missing', message: ready ? '今日已校对合成课表与规则可在模拟设备断网时使用；跨日需重新同步。' : '没有适用于今天的已校对课表；请先导入并确认，不能用旧课表猜教室。',
      timetable: ready ? { version: table.version, label: table.metadata.label, validFrom: table.metadata.validFrom, validUntil: table.metadata.validUntil } : null,
      lessons: ready ? importedLessons(table, date).lessons : [], reminders: this.reminders().filter((row) => row.enabled), quiet: this.store.delivery.quiet() };
    this.store.db.prepare('INSERT INTO device_rule_bundles VALUES(?,?,?)').run(bundle.id, deviceId, JSON.stringify(bundle));
    return bundle;
  }
  report(raw: unknown) {
    const input = strictFields(raw, ['id', 'bundleId', 'deviceId', 'reminderId', 'lessonId', 'occurredAt']);
    const event: ArrivalEvent = { id: shortText(input.id, 400), bundleId: shortText(input.bundleId), deviceId: simulatedDeviceId(input.deviceId),
      reminderId: shortText(input.reminderId), lessonId: shortText(input.lessonId, 64), occurredAt: input.occurredAt as number };
    if (!Number.isSafeInteger(event.occurredAt) || event.occurredAt < 0 || event.occurredAt > this.now() + 60_000) throw new AppError('invalid_arrival_time');
    const fingerprint = createHash('sha256').update(JSON.stringify([event.id, event.deviceId, event.reminderId, event.lessonId])).digest('hex');
    return this.store.atomic(() => {
      const old = this.store.db.prepare('SELECT payload,fingerprint FROM arrival_events WHERE id=?').get(event.id) as { payload: string; fingerprint: string } | undefined;
      if (old) {
        if (fingerprint !== old.fingerprint) throw new AppError('arrival_id_conflict', 409);
        return { ...JSON.parse(old.payload) as object, duplicate: true };
      }
      const snapshot = this.store.db.prepare('SELECT payload FROM device_rule_bundles WHERE id=? AND deviceId=?').get(event.bundleId, event.deviceId) as { payload: string } | undefined;
      if (!snapshot) throw new AppError('rules_not_found', 404);
      const bundle = JSON.parse(snapshot.payload) as RuleBundle;
      const rule = bundle.reminders.find((row) => row.id === event.reminderId);
      const current = this.reminders().find((row) => row.id === event.reminderId);
      if (!rule || !current?.enabled || rule.version !== current.version || bundle.timetable?.version !== this.imports.currentVersion()) throw new AppError('rules_stale', 409);
      const arrival = evaluateArrivals(bundle, rule.building, event.occurredAt).find((row) => row.event.id === event.id && row.event.lessonId === event.lessonId);
      if (!arrival) throw new AppError('arrival_does_not_match_rule', 409);
      const message = this.store.delivery.enqueue({ stableKey: event.id, sessionId: rule.sessionId, kind: 'arrival', title: '到楼后的教室提醒', text: arrival.text,
        date: bundle.date, timeZone: bundle.timeZone, expiryTime: arrival.expiryTime, reminderId: rule.id }, event.deviceId);
      const result = { event, messageId: message.id, receivedAt: this.now(), localDisplay: 'simulated', duplicate: false };
      this.store.db.prepare('INSERT INTO arrival_events VALUES(?,?,?,?,?,?,?,?)').run(event.id, event.deviceId, event.bundleId, event.reminderId, event.occurredAt, result.receivedAt, fingerprint, JSON.stringify(result));
      return result;
    });
  }
  execute(raw: unknown, sessionId: string) {
    const args = parseReminderArgs(raw), turn = this.store.activeTurn(sessionId);
    if (!turn || turn.status !== 'running') throw new AppError('no_active_turn', 409);
    this.store.life.assertCurrent(turn.id);
    if (args.action === 'list') return { reminders: this.reminders(), proposals: this.proposals(sessionId), message: this.reminders().filter((row) => row.enabled).map((row) => `到${row.building}提醒教室 · ${row.condition === 'next_class' ? '该楼下一节未结束课程' : '该楼当天未结束课程'} · 提醒 ${row.id}`).join('\n') || '还没有启用到教学楼的教室提醒。' };
    if (args.action === 'propose') {
      const request = classroomRequest(turn.message);
      if (!request || (args.building && args.building !== request.conditions.building) || (args.condition && args.condition !== request.conditions.condition)) throw new AppError('explicit_reminder_request_required', 409);
      const target = request.targetId ? this.reminders().find((row) => row.id === request.targetId) : undefined;
      const proposal = this.propose({ sessionId, sourceTurnId: turn.id, requestKey: `turn:${turn.id}`, ...request.conditions,
        ...(request.targetId ? { targetId: request.targetId, targetVersion: target?.version } : {}) });
      return { proposal, message: `已拟好${proposal.action === 'update' ? '修改' : ''}教室提醒，尚未生效：到${proposal.conditions.building}，按已校对课表提醒${proposal.conditions.condition === 'next_class' ? '该楼下一节未结束课程' : '该楼当天未结束课程'}的教室。请发送 /remind agree 或点击对应确认；修改原安排也须确认。` };
    }
    if (args.action === 'agree') {
      const command = slashCommand(turn.message);
      if (!command || command.name !== 'remind' || !command.rest.startsWith('agree')) throw new AppError('explicit_agreement_required', 409);
      const pending = this.proposals(sessionId).filter((row) => !row.acceptedId);
      const all = this.proposals(sessionId);
      let choices = all.filter((row) => args.id ? row.id === args.id : !row.acceptedId || (!pending.length && all.length === 1));
      const mentioned = choices.filter((row) => turn.message.includes(row.id));
      if (mentioned.length) choices = mentioned;
      if (choices.length !== 1 || (pending.length > 1 && !turn.message.includes(choices[0]!.id))) throw new AppError('choose_reminder_proposal', 409);
      const proposal = choices[0]!;
      const reminder = this.agree(proposal.id, { sessionId, version: proposal.version, decision: 'agree' }, turn.id);
      return { reminder, message: `教室提醒已启用：到${reminder.building}时按已校对课表提醒。当前仅模拟设备；需先同步今日规则。` };
    }
    const command = slashCommand(turn.message);
    const quietTimes = command?.name === 'quiet' ? /^(\d{2}:\d{2})\s+(\d{2}:\d{2})$/.exec(command.rest) : null;
    if (args.action === 'quiet_set' ? !quietTimes : !(command?.name === 'quiet' && command.rest === 'off')) throw new AppError('explicit_quiet_request_required', 409);
    const quiet = this.store.delivery.setQuiet({ sessionId, version: this.store.delivery.quiet().version, decision: 'confirm', enabled: args.action === 'quiet_set', start: quietTimes?.[1], end: quietTimes?.[2] });
    return { quiet, message: quiet.enabled ? `已设置 ${quiet.start}–${quiet.end} 静默。普通教室提醒只留在页面，早报照常；模拟设备下次同步后使用新规则。` : '静默已关闭。' };
  }
}

export function reminderTool(service: ReminderService, conversationId: (runtimeId: string) => string | undefined = (id) => id): ToolDefinition {
  return { name: 'muse_reminder', description: '到教学楼提醒教室与按需静默。propose 在用户发送 /remind 楼名 后生成待确认方案，默认该楼下一节未结束课程；/remind 楼名 today 指当天课程。修改用 /remind ID 楼名。agree 须用户发送 /remind agree。方案在同意前不是提醒。list 查看，/quiet HH:mm HH:mm 设置静默，/quiet off 取消。只用合成课表与模拟设备，不能声称真实推送。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['propose', 'agree', 'list', 'quiet_set', 'quiet_cancel'] }, id: { type: 'string' }, building: { type: 'string' }, condition: { type: 'string', enum: ['next_class', 'all_today'] },
    } }, output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      if (!exec.agent) throw new AppError('no_active_session');
      const sessionId = conversationId(exec.agent.session.id);
      if (!sessionId) throw new AppError('no_active_session');
      try { return service.execute(args, sessionId); }
      catch (error) { return { error: error instanceof AppError ? error.code : 'reminder_request_failed', message: '这次没有改动。请明确指定教学楼、课程条件或要同意的提醒；也可在「课程与提醒」中核对具体方案后确认。' }; }
    },
  };
}
