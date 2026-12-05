import type { ConversationService } from './conversation.js';
import type { MorningBriefingService } from './briefing.js';
import type { BrowserTakeoverService, BrowserTask } from './browser-takeover.js';
import type { MonitoringService, Subscription } from './monitoring.js';
import type { DevelopmentService, DevelopmentTask } from './development.js';
import { houyutingProjection } from './development-sample.js';

type Sample = NonNullable<ReturnType<typeof houyutingProjection>>;

export type CommandApproval = ReturnType<ConversationService['approvals']>[number];
export type PendingItem =
  | { id: string; kind: 'command_approval'; title: string; approval: CommandApproval }
  | { id: string; kind: 'browser_takeover'; title: string; task: BrowserTask }
  | { id: string; kind: 'monitor_failure'; title: string; subscription: Subscription }
  | { id: string; kind: 'development'; title: string; task: Omit<DevelopmentTask, 'houyuting'>; sample?: Sample; approval?: NonNullable<Sample['approval']> }
  | { id: string; kind: 'briefing_source'; title: string; message: string; source: 'timetable' | 'weather' | 'classroom' | 'reminders'; date: string; briefingId: string };

const SOURCE_TITLES = { timetable: '早报的课表缺项', weather: '早报的天气缺项', classroom: '有一间教室待补充', reminders: '早报的提醒缺项' };

/** A live projection, not a second approval queue or a new source of authority. */
export function pendingItems(chat: ConversationService, briefings?: MorningBriefingService, monitors?: MonitoringService, browsers?: Pick<BrowserTakeoverService, 'list'>, development?: DevelopmentService, includePhone = true) {
  const today = briefings?.today();
  const items: PendingItem[] = chat.approvals(undefined, includePhone).map((approval) => ({
    id: `approval:${approval.id}`, kind: 'command_approval', title: '有一项操作等你确认', approval,
  }));
  if (today?.briefing) today.briefing.missingSources.forEach((source, index) => items.push({
    id: `briefing:${today.briefing!.id}:${index}`, kind: 'briefing_source', title: SOURCE_TITLES[source.source],
    source: source.source, message: source.message, date: today.date, briefingId: today.briefing!.id,
  }));
  browsers?.list().filter((task) => !['running', 'cancelled'].includes(task.status)).forEach((task) => items.push({ id: `browser:${task.id}`, kind: 'browser_takeover', title: task.status === 'session_lost' ? '浏览器原会话需要核对' : '浏览器任务等你接管', task }));
  monitors?.list().filter((row) => row.lastError && row.status !== 'cancelled').forEach((subscription) => items.push({ id: `monitor:${subscription.id}`, kind: 'monitor_failure', title: '有一项监测检查失败', subscription }));
  development?.list().filter((task) => ['waiting_user', 'awaiting_acceptance', 'needs_redo'].includes(task.status)).forEach((task) => {
    if (task.houyuting) {
      const sample = houyutingProjection(chat.store, task);
      if (!sample?.approval || (!sample.approval.canApprove && !sample.approval.canDeny)) return;
      const { houyuting: _, ...publicTask } = task;
      items.push({ id: `development:${task.id}`, kind: 'development', title: sample.approval.blockedReason ? sample.line : '候雨亭清单等你确认替换', task: publicTask, sample, approval: sample.approval });
      return;
    }
    items.push({ id: `development:${task.id}`, kind: 'development', title: task.status === 'awaiting_acceptance' ? '有一版结果等你试用确认' : task.status === 'needs_redo' ? '有一项开发结果需要重做' : '开发任务需要核对', task });
  });
  return { items, count: items.length };
}
