import { DailySchedule, AgendaSwitch, TimedReminders } from './agenda.js';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { TrialClient, isActive, type ViewState, type Session } from './client.js';
import type { CommandApproval } from '../src/pending.js';
import type { MemoryFact } from '../src/life-state.js';
import { CampusView, DELIVERY_LABELS } from './campus.js';
import { MonitorView, BrowserView, BROWSER_LABELS } from './followup.js';
import { DevelopmentView, DEVELOPMENT_STATUS } from './development.js';
import { FilesView, FileCards, FilePreview } from './files.js';
import { ChatNudgeCard, useChatNudge } from './nudges.js';

type View = 'chat' | 'today' | 'pending' | 'todos' | 'sessions' | 'memory' | 'campus' | 'monitors' | 'browser' | 'development' | 'files' | 'phone-reminders';
type IconName = 'chat' | 'calendar' | 'inbox' | 'arrow' | 'refresh' | 'check' | 'clock' | 'pin' | 'sun' | 'chevron' | 'close' | 'shield' | 'target' | 'more' | 'stop' | 'bell';
const PATHS: Record<IconName, string> = {
  chat: 'M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l-3 3V11.5A7.5 7.5 0 0 1 9.5 4h3a7.5 7.5 0 0 1 7.5 7.5Z',
  calendar: 'M7 3v4m10-4v4M4 10h16M5 5h14a1 1 0 0 1 1 1v14H4V6a1 1 0 0 1 1-1Zm3 9h2m4 0h2m-8 3h2',
  inbox: 'M4 4h16v16H4V4Zm0 10h5l1 3h4l1-3h5',
  arrow: 'm6 12 6-6 6 6M12 6v14',
  refresh: 'M20 8a8 8 0 1 0 0 8m0-13v6h-6',
  check: 'm5 12 4 4L19 6',
  clock: 'M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  pin: 'M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Zm-4 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z',
  chevron: 'm9 5 7 7-7 7',
  close: 'm6 6 12 12M6 18 18 6',
  target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-4a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0-4v-2',
  more: 'M4 12h.01M12 12h.01M20 12h.01',
  stop: 'M6 6h12v12H6z',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-2 7-2 9h16c0-2-2-2-2-9Zm-8 12a2 2 0 0 0 4 0',
  shield: 'm12 3 8 3v6c0 5-8 9-8 9S4 17 4 12V6l8-3Zm-4 9 3 3 5-5',
};
function Icon({ name, className = '' }: { name: IconName; className?: string }) {
  return <svg className={`icon ${className}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}
function Mark({ large = false }: { large?: boolean }) { return <img className={`mark ${large ? 'mark-large' : ''}`} src="/assets/mark.svg" alt="" />; }
function SectionError({ text }: { text?: string | undefined }) { return text ? <p className="section-error" role="alert">{text}</p> : null; }
function Loading({ text }: { text: string }) { return <p className="loading" role="status"><span className="loading-dot" />{text}</p>; }
function dateLabel(date: string | undefined, long = false) {
  if (!date) return '正在读取今天';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', month: 'long', day: 'numeric', weekday: long ? 'long' : 'short' }).format(new Date(`${date}T12:00:00Z`));
}

function Schedule({ state }: { state: ViewState }) {
  const table = state.timetable;
  return <section className="schedule-section" aria-labelledby="schedule-title">
    <div className="section-heading"><h2 id="schedule-title">今天的课程</h2><span className="quiet">{table?.status === 'available' && `${table.lessons.length} 门课程`}</span></div>
    <SectionError text={state.errors.timetable} />
    {!table ? !state.errors.timetable && <Loading text="正在查看课表" /> : table.status === 'missing' ? <div className="soft-empty"><Icon name="calendar" /><p>{table.message}</p></div>
      : table.lessons.length === 0 ? <div className="soft-empty"><Icon name="sun" /><h3>今天没有课程</h3><p>{table.termStatus === 'in_term' ? '留一点时间，做自己喜欢的事。' : '今天在合成测试学期之外。'}</p></div>
        : <ol className="lesson-list">{table.lessons.map((lesson) => <li className="lesson" key={lesson.id}>
          <div className="lesson-time"><span>{lesson.start}</span><span>{lesson.end}</span></div>
          <div className="lesson-body"><span className="lesson-dot" /><h3>{lesson.name}</h3><p className={lesson.classroom ? '' : 'missing-text'}><Icon name="pin" />{lesson.building && <>{lesson.building} · </>}{lesson.classroom || '教室待补充'}</p><span className="lesson-period">第 {lesson.periods.join('、')} 节</span></div>
        </li>)}</ol>}
    {table?.status === 'available' && <p className="source-note">{table.version ? '已校对合成课表' : '合成测试课表'}{table.week ? ` · 第 ${table.week} 周` : ''}{table.version && <><br />版本 {table.version}</>}</p>}
  </section>;
}

function Briefing({ state, client, onPending }: { state: ViewState; client: TrialClient; onPending: () => void }) {
  const today = state.briefing;
  const briefing = today?.briefing;
  const weather = briefing?.sources.weather;
  return <section className="briefing-card" aria-labelledby="briefing-title">
    <div className="section-heading"><h2 id="briefing-title"><Icon name="sun" />早报</h2><span className="quiet">{today?.scheduledTime || '—'}</span></div>
    <SectionError text={state.errors.briefing} />
    {!today ? !state.errors.briefing && <Loading text="正在查看早报" /> : !briefing ? <>
      <h3>一份早报，开启今天</h3><p className="body-muted">每天 {today.scheduledTime} 准备课程、天气和已有提醒。<br />今天的早报还在等候时间。</p>
      <button className="text-button" onClick={() => { void client.checkBriefing(); }} disabled={state.checkingBriefing || state.connection !== 'ready'}>{state.checkingBriefing ? '正在检查…' : '检查早报'}<Icon name="refresh" /></button>
    </> : <>
      <h3>今天的早报已准备好</h3>
      {weather?.status === 'available' ? <div className="weather"><Icon name="sun" /><div><strong>{weather.temperatureMinC}–{weather.temperatureMaxC}<span>°C</span></strong><p>{weather.location}，{weather.summary}</p></div></div> : <p className="missing-text">天气暂时缺项，其余内容已保留。</p>}
      {weather?.status === 'available' && <p className="source-note">{weather.synthetic ? '合成天气，并非实际天气' : weather.attribution ? <>
        <a href={weather.attribution.url} target="_blank" rel="noreferrer">{weather.attribution.text}</a> · <a href={weather.attribution.licenseUrl} target="_blank" rel="noreferrer">{weather.attribution.license}</a><br />{weather.attribution.changes}
      </> : '天气来源已更新'}</p>}
      {briefing.missingSources.length > 0 && <button className="missing-link" onClick={onPending}>{briefing.missingSources.length} 项来源待补充<Icon name="chevron" /></button>}
      <details className="briefing-details"><summary>查看完整早报<Icon name="chevron" /></summary><p className="briefing-message">{briefing.message}</p><p className="source-note">{briefing.date} · {briefing.timeZone}<br />已保存在本页。当天内容保持原样。</p></details>
    </>}
    <p className="source-note">{today?.timeZone || '按配置时区'} · {briefing?.delivery === 'simulated_outbox' ? '已进入模拟投递队列，回执见课程提醒' : '仅本页查看'}</p>
  </section>;
}

function ApprovalCard({ row, state, client, onChat }: { row: CommandApproval; state: ViewState; client: TrialClient; onChat?: (() => void) | undefined }) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const expired = row.expiresAt <= now;
  const busy = state.deciding === row.id;
  const cannotDecide = Boolean(state.deciding) || expired || state.connection !== 'ready' || Boolean(state.errors.pending);
  return <article className="approval-card" data-approval-id={row.id} tabIndex={-1} aria-label="待确认操作">
    <div className="approval-top"><span className="approval-symbol"><Icon name="shield" /></span><div><span className="item-caption">需要你确认</span><h3>允许执行这项操作吗？</h3></div></div>
    <p className="approval-impact">{row.explanation}</p>
    <div className="command-preview"><span>将执行的完整命令</span><pre><code>{row.command ?? '暂时无法取得命令预览'}</code></pre><p>工作目录：<code>{row.workdir}</code></p></div>
    <div className="approval-context">{onChat && <button className="text-button" onClick={onChat}>查看原消息<Icon name="chevron" /></button>}<span><Icon name="clock" />{expired ? '已过期，正在更新' : `${Math.max(1, Math.ceil((row.expiresAt - now) / 1000))} 秒内有效`}</span></div>
    {!row.canApprove && <p className="missing-text">命令预览暂不可用，可拒绝或等待更新。</p>}
    <div className="approval-actions"><button className="button-secondary" data-decision="deny" disabled={cannotDecide} onClick={() => { void client.decide(row, 'deny'); }}>拒绝</button><button className="button-primary" data-decision="approve" disabled={cannotDecide || !row.canApprove} onClick={() => { void client.decide(row, 'approve'); }}>{busy ? '正在提交…' : '确认执行一次'}<Icon name="check" /></button></div>
    <p className="source-note">只确认眼前这项操作。没有回应时不会执行。</p>
  </article>;
}

function PendingView({ state, client, onChat, onToday, onBrowser, onMonitors, onDevelopment, onApproval }: {
  state: ViewState; client: TrialClient; onChat: () => void; onToday: () => void; onBrowser: (id: string) => void;
  onMonitors: (id: string) => void; onDevelopment: (id: string) => void; onApproval: (row: CommandApproval) => void;
}) {
  const items = state.pending?.items ?? [];
  // AgentPermissionApprovalsViewModel$uiState$1.java:25–48, ordinary pending newest first.
  const approvals = items.filter((item) => item.kind === 'command_approval')
    .sort((a, b) => b.approval.createdAt - a.approval.createdAt);
  const ordered = [...approvals, ...items.filter((item) => item.kind !== 'command_approval')];
  return <div className="view-content pending-view"><div className="view-intro"><p>需要你决定或接手的事项。</p></div>
    <SectionError text={state.errors.pending} />
    {!state.pending ? !state.errors.pending && <Loading text="正在查看待处理事项" /> : state.pending.count === 0 ? <div className="pending-empty"><span className="empty-symbol"><Icon name="check" /></span><h2>暂时没有等你处理的事</h2><p>有操作需要确认，或早报来源缺项时，<br />我会把它们放在这里。</p><button className="button-secondary" onClick={onChat}>回去聊聊</button></div>
      : <div className="pending-list">{ordered.map((item, index) => item.kind === 'command_approval' ? <details className="pending-approval-row" key={item.id} open={index === 0}>
        <summary>待确认操作 · {item.approval.explanation}</summary>
        <ApprovalCard row={item.approval} state={state} client={client} onChat={() => onApproval(item.approval)} />
      </details>
        : item.kind === 'browser_takeover' ? <article className="source-card" key={item.id}><span className="source-symbol"><Icon name="shield" /></span><div><span className="item-caption">{BROWSER_LABELS[item.task.status]}</span><h3>{item.title}</h3><p>{item.task.reason}</p><p className="source-note">原浏览器会话保留。接管期间助手暂停读取与输入。</p><button className="button-secondary" onClick={() => onBrowser(item.task.id)}>去原模拟页面</button></div></article>
        : item.kind === 'monitor_failure' ? <article className="source-card" key={item.id}><span className="source-symbol"><Icon name="refresh" /></span><div><span className="item-caption">订阅来源</span><h3>{item.title}</h3><p>已有结果保留。{item.subscription.status === 'active' ? '恢复后会继续检查，也可重试。' : '已达到停止条件，可重新拟方案。'}</p><button className="text-button" onClick={() => onMonitors(item.subscription.id)}>查看监测与故障<Icon name="chevron" /></button></div></article>
        : item.kind === 'development' ? <article className="source-card" key={item.id}><span className="source-symbol"><Icon name="check" /></span><div><span className="item-caption">{DEVELOPMENT_STATUS[item.task.status]}</span><h3>{item.task.title}</h3><p>{item.task.summary}</p><button className="text-button" onClick={() => onDevelopment(item.task.id)}>查看任务与当前版本<Icon name="chevron" /></button></div></article>
        : <article className="source-card" key={item.id}><span className="source-symbol"><Icon name={item.source === 'weather' ? 'sun' : 'calendar'} /></span><div><span className="item-caption">{dateLabel(item.date)}的早报</span><h3>{item.title}</h3><p>{item.message}</p><p className="source-note">其余内容照常保留。当天早报不会因来源恢复而重写。</p><button className="text-button" onClick={onToday}>查看早报<Icon name="chevron" /></button></div></article>)}</div>}
  </div>;
}

const OPERATION_TEXT: Record<string, string> = { checking: '正在核对', waiting_approval: '等你确认', running: '正在执行', succeeded: '操作已完成', failed: '操作失败', timed_out: '操作超时，请核对已有改动', denied: '已拒绝，未执行', expired: '确认已过期，未执行', cancelled: '已取消', invalidated: '内容有变化，原确认已失效', blocked: '操作已拦截', unknown: '执行结果未知，请先核对' };
type ChatTurn = Session['turns'][number];
type MessageSelection = {
  turnId: string; part: 'message' | 'reply'; bubble: HTMLDivElement; trigger: HTMLButtonElement; pressY?: number;
};

function MessageBubble({ turn, part, selected, onActions, children }: {
  turn: ChatTurn; part: MessageSelection['part']; selected: boolean;
  onActions: ((selection: MessageSelection) => void) | undefined; children: React.ReactNode;
}) {
  const trigger = React.useRef<HTMLButtonElement>(null);
  const press = React.useRef<{ x: number; y: number; timer: number; bubble: HTMLDivElement } | null>(null);

  function releasePress() {
    if (!press.current) return;
    window.clearTimeout(press.current.timer);
    press.current.bubble.removeAttribute('data-pressing');
    press.current = null;
  }
  React.useEffect(() => releasePress, []);

  function open(bubble: HTMLDivElement, pressY?: number) {
    if (trigger.current && bubble.isConnected) onActions?.({
      turnId: turn.id, part, bubble, trigger: trigger.current, ...(pressY === undefined ? {} : { pressY }),
    });
  }
  function textIsSelected(bubble: HTMLElement) {
    const selection = window.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && bubble.contains(selection.anchorNode));
  }

  return <div className={`message message-${part === 'message' ? 'user' : 'assistant'}`} data-actions-open={selected || undefined}
    onPointerDown={onActions && ((event) => {
      const bubble = event.currentTarget;
      const interactive = (event.target as Element).closest('button, a, input, textarea, summary');
      releasePress();
      if (!event.isPrimary || event.button !== 0 || !['touch', 'pen'].includes(event.pointerType) || interactive || textIsSelected(bubble)) return;
      bubble.setAttribute('data-pressing', '');
      const { clientX: x, clientY: y } = event;
      const timer = window.setTimeout(() => open(bubble, y), 470);
      press.current = { x, y, timer, bubble };
    })}
    onPointerMove={onActions && ((event) => {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 9) releasePress();
    })}
    onPointerUp={onActions && releasePress} onPointerCancel={onActions && releasePress} onPointerLeave={onActions && releasePress}
    onContextMenu={onActions && ((event) => {
      if (textIsSelected(event.currentTarget)) return;
      event.preventDefault();
      releasePress();
      open(event.currentTarget, event.clientY || undefined);
    })}>
    {children}
    {onActions && <button type="button" className="message-options-trigger" ref={trigger}
      aria-label={part === 'message' ? '这条消息的操作' : '这条回复的操作'} aria-haspopup="menu" aria-expanded={selected}
      aria-controls={selected ? 'chat-message-menu' : undefined}
      onClick={(event) => open(event.currentTarget.parentElement as HTMLDivElement)}
      onKeyDown={(event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          open(event.currentTarget.parentElement as HTMLDivElement);
        }
      }}><Icon name="more" /></button>}
  </div>;
}

function MessageMenu({ selection, canChange, busy, onClose, onCopy, onFork, onChange }: {
  selection: MessageSelection; canChange: boolean; busy: boolean; onClose: (restore: boolean) => void;
  onCopy: () => void; onFork: () => void; onChange: (kind: 'edit' | 'delete') => void;
}) {
  const menu = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const anchor = selection.bubble.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    const view = window.visualViewport;
    const left = view?.offsetLeft ?? 0;
    const top = view?.offsetTop ?? 0;
    const right = left + (view?.width ?? window.innerWidth);
    const bottom = top + (view?.height ?? window.innerHeight);
    const rtl = window.getComputedStyle(selection.bubble).direction === 'rtl';
    const x = (selection.part === 'message') !== rtl ? anchor.right - width : anchor.left;
    const nearPress = selection.pressY ?? anchor.bottom;
    const y = anchor.bottom + height + 16 <= bottom ? anchor.bottom + 6
      : anchor.top - height - 14 >= top ? anchor.top - height - 6 : nearPress - height / 2;
    element.style.left = `${Math.max(left + 8, Math.min(x, right - width - 8))}px`;
    element.style.top = `${Math.max(top + 8, Math.min(y, bottom - height - 8))}px`;
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [selection]);
  React.useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) onClose(false);
    };
    const closeOnResize = () => onClose(false);
    document.addEventListener('pointerdown', closeOutside);
    window.addEventListener('resize', closeOnResize);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      window.removeEventListener('resize', closeOnResize);
    };
  }, [onClose]);

  function selectText() {
    const body = selection.bubble.querySelector('[data-message-body]');
    onClose(true);
    if (body) window.getSelection?.()?.selectAllChildren(body);
  }

  return <div id="chat-message-menu" className="message-menu" ref={menu} role="menu" aria-label={selection.part === 'message' ? '消息操作' : '回复操作'}
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(true); return; }
      if (event.key === 'Tab') { onClose(true); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      const index = items.findIndex((item) => item === document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }}>
    <button type="button" role="menuitem" tabIndex={-1} onClick={onFork}>{selection.part === 'message' ? '从这条另开侧聊' : '从回复另开侧聊'}</button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={onCopy}>复制文字</button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={selectText}>选择文字</button>
    {canChange && <>
      <button type="button" role="menuitem" tabIndex={-1} disabled={busy} onClick={() => onChange('edit')}>编辑消息</button>
      <button type="button" role="menuitem" tabIndex={-1} className="message-menu-delete" disabled={busy} onClick={() => onChange('delete')}>删除消息…</button>
    </>}
  </div>;
}

type MessageChange = { selection: MessageSelection; kind: 'edit' | 'delete'; base: ChatTurn };

function MessageChangePanel({ change, turn, client, busy, onClose }: {
  change: MessageChange; turn: ChatTurn; client: TrialClient; busy: boolean; onClose: (deleted?: boolean) => void;
}) {
  const [draft, setDraft] = React.useState(change.base.message);
  const [base, setBase] = React.useState(change.base);
  const focus = React.useRef<HTMLDivElement>(null);
  const editing = change.kind === 'edit';
  const conflict = base.messageVersion !== turn.messageVersion;
  const turnBusy = ['queued', 'running', 'waiting_approval'].includes(turn.status);

  React.useLayoutEffect(() => {
    focus.current?.querySelector<HTMLElement>('textarea, button[type="button"]')?.focus();
  }, []);
  return <div className="message-edit message-change" ref={focus}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); onClose(); }
    }}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      if (busy || turnBusy || conflict || (editing && !draft.trim())) return;
      const saved = editing ? await client.editMessage(base, draft) : await client.deleteMessage(base);
      if (saved) onClose(!editing);
    }}>
      {editing && <>
        <label htmlFor={`message-edit-${turn.id}`}>编辑这条消息</label>
        <textarea id={`message-edit-${turn.id}`} value={draft} rows={3} maxLength={16384} onChange={(event) => setDraft(event.currentTarget.value)} />
      </>}
      <p className="source-note">{editing ? '编辑会收起旧回复，已执行的操作会保留。' : '删除这条消息及其附件入口？长期记忆可单独管理。'}</p>
      {conflict && <p role="status">消息已有更新。{editing ? '你的编辑草稿已保留。' : ''}<button type="button" className="text-button" onClick={() => setBase(turn)}>按上方最新消息继续</button></p>}
      <div className="inline-actions">
        <button type="button" className="text-button" onClick={() => onClose()}>{editing ? '取消' : '保留消息'}</button>
        <button className={editing ? 'button-primary' : 'button-danger'} disabled={busy || turnBusy || conflict || (editing && !draft.trim())}>{editing ? '保存这条消息' : '确认删除消息'}</button>
      </div>
    </form>
  </div>;
}

type UserBubbleGroup = 'standalone' | 'first' | 'middle' | 'last';

function userBubbleGroup(turns: readonly ChatTurn[], index: number): UserBubbleGroup {
  // HatchConversationListMapperKt.java:37–56. The trial payload has one reply per turn.
  const joins = (left: ChatTurn | undefined, right: ChatTurn | undefined) =>
    Boolean(left && right && !left.reply && !left.operations.length
      && (left.createdAt <= 0 || right.createdAt - left.createdAt <= 120_000));
  const previous = joins(turns[index - 1], turns[index]), next = joins(turns[index], turns[index + 1]);
  return previous ? next ? 'middle' : 'last' : next ? 'first' : 'standalone';
}

function Turn({ turn, userGroup, timeZone, onActions, menu, changePanel, client, state, highlighted, approvals }: {
  turn: ChatTurn; timeZone: string; client: TrialClient; state: ViewState; highlighted: boolean; approvals: CommandApproval[];
  userGroup: UserBubbleGroup; menu: MessageSelection | null; onActions: ((selection: MessageSelection) => void) | undefined; changePanel: React.ReactNode;
}) {
  const time = new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(turn.createdAt);
  const inProgress = ['queued', 'running', 'waiting_approval'].includes(turn.status);
  return <div className={`turn${highlighted ? ' source-highlight' : ''}`} data-turn-id={turn.id} data-user-group={userGroup}
    tabIndex={-1} aria-label={highlighted ? '已定位到原消息' : undefined}>
    <MessageBubble turn={turn} part="message" selected={menu?.part === 'message'} onActions={onActions}>
      <div className="message-meta"><span className="sr-only">你</span><time dateTime={new Date(turn.createdAt).toISOString()}>{time}</time>{turn.editedAt !== null && <span>已编辑</span>}</div>
      <p data-message-body>{turn.message}</p>
    </MessageBubble>
    {changePanel}
    {(turn.reply || turn.operations.length > 0) && <MessageBubble turn={turn} part="reply" selected={menu?.part === 'reply'} onActions={turn.reply ? onActions : undefined}>
      <span className="sr-only">MUSE</span>
      {turn.reply && <p data-message-body>{turn.reply}</p>}
      {turn.editedAt === null && ['failed', 'interrupted'].includes(turn.status) && <span className="turn-warning">{turn.status === 'interrupted' ? '本轮已中断，请核对已有操作。' : '本轮未能完成。'}</span>}
      {turn.operations.length > 0 && <ul className="operation-list" aria-label="实际操作结果">{turn.operations.map((op) => <li key={op.id} className={op.status === 'succeeded' ? 'operation-success' : ''}><Icon name={op.status === 'succeeded' ? 'check' : 'clock'} />{OPERATION_TEXT[op.status] || '请核对操作记录'}</li>)}</ul>}
    </MessageBubble>}
    {!turn.reply && !turn.operations.length && !inProgress && <p className="turn-no-reply source-note">
      {turn.editedAt !== null ? '消息已更正，旧回复已收起，工作没有自动重跑。'
        : turn.status === 'interrupted' ? '本轮已中断，请核对已有操作。'
        : turn.status === 'failed' ? '本轮未能完成。可以重新发送。' : '这轮没有保留回复。'}</p>}
    {approvals.map((row) => <ApprovalCard key={row.id} row={row} state={state} client={client} />)}
  </div>;
}

type ChatTarget = { sessionId: string; turnId: string; approvalId?: string; returnSessionId?: string }
  | { sessionId: string; goalId: string } | { sessionId: string; deliveryId: string };
type ChatPosition = { top: number; nearBottom: boolean; turnId?: string; offset?: number };
type ChatMemory = { drafts: Map<string, string>; positions: Map<string, ChatPosition> };
// HatchConversationScrollingKt.java:718–725,973–997 and ScrollToBottomPill$1$1.java.
const CHAT_BOTTOM_TOLERANCE = 1;
const CHAT_LATEST_THRESHOLD = 16;
const CHAT_LATEST_DELAY = 250;
const remainingScroll = (element: HTMLDivElement) => Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop);

function ChatStatus({ state, approvals, onApproval, onGoal }: {
  state: ViewState; approvals: CommandApproval[]; onApproval: (row: CommandApproval) => void; onGoal: (id: string) => void;
}) {
  const session = state.session;
  const turn = session?.turns.find(({ status }) => ['queued', 'running', 'waiting_approval'].includes(status));
  const last = session?.turns.at(-1);
  const tasks = (state.development?.tasks ?? []).filter(({ task }) => task.sessionId === session?.id && task.status !== 'confirmed');
  const waiting = tasks.find(({ task }) => ['waiting_user', 'awaiting_acceptance', 'needs_redo'].includes(task.status))?.task;
  const running = tasks.find(({ task }) => ['working', 'checking'].includes(task.status))?.task;
  const currentTask = waiting || running;
  const offline = state.connection === 'offline';
  const unsynced = state.syncStatus === 'offline';
  const connecting = state.connection === 'connecting' || state.syncStatus === 'syncing';
  const needsApproval = (!state.errors.pending && approvals.length > 0) || turn?.status === 'waiting_approval';
  const update = offline ? '连接已断开' : connecting ? '正在同步' : !session ? '对话暂不可用' : unsynced ? '暂未同步'
    : needsApproval ? '等你确认' : turn?.status === 'queued' ? '正在排队' : turn?.status === 'running' ? '正在处理'
    : currentTask ? DEVELOPMENT_STATUS[currentTask.status] : last?.editedAt != null ? '空闲' : last?.status === 'cancelled' ? '本轮已停止'
    : last?.status === 'interrupted' ? '本轮已中断' : last?.status === 'failed' ? '本轮未完成' : '空闲';
  const tone = offline || unsynced ? 'offline' : connecting || !session ? 'idle'
    : needsApproval || waiting ? 'waiting' : turn || running ? 'active' : 'idle';
  const label = <span className="chat-status-label" data-tone={tone} role="status"><span className="activity-dot" />{update}</span>;
  const hasDetails = offline || unsynced || turn || currentTask || approvals.length || tasks.some(({ task }) => task.status === 'stopped');
  if (!hasDetails) return label;
  return <details className="chat-status" key={session?.id} onKeyDown={(event) => {
    if (event.key !== 'Escape' || !event.currentTarget.open) return;
    event.preventDefault();
    event.currentTarget.open = false;
    event.currentTarget.querySelector('summary')?.focus({ preventScroll: true });
  }}>
    <summary aria-label={`${update}，查看对话状态详情`}>{label}<Icon name="chevron" /></summary>
    <div className="activity-content">
      {(offline || unsynced) && <p>已保留上次内容和当前草稿。可以手动刷新，核对最新对话。</p>}
      {turn && <p className="activity-message">{turn.message}</p>}
      {approvals.map((row) => <button className="text-button" key={row.id} onClick={() => onApproval(row)}>查看原消息的确认操作<Icon name="chevron" /></button>)}
      {tasks.map(({ task }) => <div className="activity-item" key={task.id}>
        <button className="text-button" onClick={() => onGoal(task.id)}>{task.title}<Icon name="chevron" /></button>
        <p>{DEVELOPMENT_STATUS[task.status]} · {task.summary}</p>
      </div>)}
    </div>
  </details>;
}

function Chat({ state, client, memory, target, onTarget, onReminderShown, returnSessionId, onReturn, onOpened, onDevelopment, onFiles, visible,
  phoneReminderEligible, nudgeInputBusy, onPhoneReminders }: {
  state: ViewState; client: TrialClient; memory: ChatMemory; target: ChatTarget | null;
  onTarget: (target: ChatTarget) => void; onReminderShown: (id: string) => void; returnSessionId: string | null; onReturn: (sessionId: string) => void;
  onOpened: () => void; onDevelopment: (id: string) => void; onFiles: () => void; visible: boolean;
  phoneReminderEligible: boolean; nudgeInputBusy: boolean; onPhoneReminders: () => void;
}) {
  const session = state.session;
  const id = session?.id;
  const persistent = Boolean(id && session?.kind !== 'temporary');
  const [draft, setDraft] = React.useState(() => id ? memory.drafts.get(id) || '' : '');
  const [fork, setFork] = React.useState<{ turnId: string; content: string } | null>(null);
  const [highlight, setHighlight] = React.useState<string | null>(null);
  const [menu, setMenu] = React.useState<MessageSelection | null>(null);
  const [change, setChange] = React.useState<MessageChange | null>(null);
  const [copyStatus, setCopyStatus] = React.useState('');
  const [awayFromLatest, setAwayFromLatest] = React.useState(false);
  const [showLatest, setShowLatest] = React.useState(false);
  const composing = React.useRef(false);
  const [composingInput, setComposingInput] = React.useState(false);
  const textarea = React.useRef<HTMLTextAreaElement>(null);
  const forkInput = React.useRef<HTMLTextAreaElement>(null);
  const forkOrigin = React.useRef<HTMLElement | null>(null);
  const transcript = React.useRef<HTMLDivElement>(null);
  const olderAnchor = React.useRef<{ key: string; offset: number } | null>(null);
  const positionedTarget = React.useRef<ChatTarget | null>(null);
  const ready = React.useRef(false);
  const mounted = React.useRef(true);
  const nearBottom = React.useRef(id ? memory.positions.get(id)?.nearBottom ?? true : true);
  const turns = session?.turns || [];
  const active = isActive(session);
  const timeZone = state.timetable?.timeZone || state.briefing?.timeZone || 'Asia/Shanghai';
  const last = turns.at(-1);
  const activeTurn = turns.find((turn) => ['queued', 'running', 'waiting_approval'].includes(turn.status));
  const pendingApprovals = (visible ? state.pending?.items ?? [] : []).flatMap((item) => item.kind === 'command_approval'
    && item.approval.sessionId === id && item.approval.active && item.approval.presentation === 'blocking' ? [item.approval] : []);
  const inlineApprovals = pendingApprovals.filter((row) => !turns.some((turn) => turn.id === row.turnId));
  const goals = (state.development?.tasks ?? []).filter(({ task }) => task.sessionId === id);
  const sourceUnavailable = Boolean(session?.sourceTurnId && !session.carriedContent);
  const menuTurn = menu && turns.find((turn) => turn.id === menu.turnId && (menu.part === 'message' || turn.reply));
  const messageBusy = Boolean(state.mutating) || state.connection !== 'ready';
  const proposals = state.proposals.filter((row) => row.sessionId === id && !row.acceptedTodoId);
  const canShowLatest = visible && turns.length > 0 && !change && !fork && !state.preview;
  const nudge = useChatNudge({
    mainChat: visible && session?.kind === 'main' && id === state.sessions.find((row) => row.kind === 'main')?.id,
    phoneReminderEligible,
    idle: !active && !state.sending && state.pending !== null && !state.errors.pending,
    pendingApprovals: Boolean(state.pending?.items.some((item) =>
      item.kind === 'command_approval' || (item.kind === 'development' && item.approval))),
    requestedCardPending: proposals.length > 0,
    inputBlocked: nudgeInputBusy || messageBusy || state.syncStatus !== 'current' || Boolean(state.errors.pending || state.errors.chat
      || state.preview || menu || fork || change || draft.trim() || composingInput),
  });

  React.useLayoutEffect(() => {
    const element = textarea.current;
    if (!visible || !element) return;
    if (!globalThis.CSS?.supports?.('field-sizing', 'content')) {
      const resize = () => { element.style.height = 'auto'; element.style.height = `${element.scrollHeight}px`; };
      resize();
      window.addEventListener('resize', resize);
      return () => window.removeEventListener('resize', resize);
    }
  }, [draft, visible]);
  React.useLayoutEffect(() => {
    const element = transcript.current;
    if (visible && element && nearBottom.current && positionedTarget.current === target) element.scrollTop = element.scrollHeight;
    if (visible && element) setAwayFromLatest(remainingScroll(element) > CHAT_LATEST_THRESHOLD);
  }, [draft, visible, target, nudge.card?.token]);
  React.useLayoutEffect(() => {
    const element = transcript.current;
    if (!element || !visible || typeof ResizeObserver !== 'function') return;
    const resize = new ResizeObserver(() => {
      if (nearBottom.current && positionedTarget.current === target) element.scrollTop = element.scrollHeight;
      setAwayFromLatest(remainingScroll(element) > CHAT_LATEST_THRESHOLD);
    });
    resize.observe(element);
    return () => resize.disconnect();
  }, [visible, target]);
  React.useEffect(() => {
    if (!visible || !awayFromLatest) { setShowLatest(false); return; }
    const timer = window.setTimeout(() => setShowLatest(true), CHAT_LATEST_DELAY);
    return () => window.clearTimeout(timer);
  }, [visible, awayFromLatest]);
  React.useEffect(() => {
    if (menu && (!visible || !menuTurn)) setMenu(null);
    if (!visible) {
      composing.current = false;
      setComposingInput(false);
    }
  }, [visible, menu, menuTurn]);

  React.useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  React.useLayoutEffect(() => {
    const element = transcript.current;
    if (!element) return;
    if (!visible) { ready.current = false; return; }
    const saved = id ? memory.positions.get(id) : undefined;
    if (!ready.current) {
      ready.current = true;
      if (saved && !saved.nearBottom) {
        const anchor = saved.turnId && element.querySelector<HTMLElement>(`[data-turn-id="${saved.turnId}"]`);
        element.scrollTop = anchor && saved.offset !== undefined
          ? element.scrollTop + anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset
          : saved.top;
        setAwayFromLatest(remainingScroll(element) > CHAT_LATEST_THRESHOLD);
        return;
      }
    }
    if (nearBottom.current && positionedTarget.current === target) element.scrollTop = element.scrollHeight;
    setAwayFromLatest(remainingScroll(element) > CHAT_LATEST_THRESHOLD);
  }, [id, memory, turns.length, last?.reply, last?.status, visible, target]);
  React.useLayoutEffect(() => {
    const element = transcript.current, anchor = olderAnchor.current;
    if (!element || !anchor || state.mutating === 'older-history') return;
    olderAnchor.current = null;
    if (!visible || positionedTarget.current !== target) return;
    const row = Array.from(element.querySelectorAll<HTMLElement>('[data-turn-id]')).find(({ dataset }) => dataset.turnId === anchor.key);
    if (row) {
      element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset;
      setAwayFromLatest(remainingScroll(element) > CHAT_LATEST_THRESHOLD);
    }
  }, [state.mutating, visible, target]);
  React.useLayoutEffect(() => {
    const element = transcript.current;
    if (!target) { positionedTarget.current = null; return; }
    if (!visible || target.sessionId !== id || !element || positionedTarget.current === target) return;
    const turnId = 'turnId' in target ? target.turnId : null;
    const turn = turnId ? element.querySelector<HTMLElement>(`[data-turn-id="${turnId}"]`) : null;
    const approval = 'approvalId' in target && target.approvalId
      ? element.querySelector<HTMLElement>(`[data-approval-id="${target.approvalId}"]`) : null;
    const goal = 'goalId' in target ? element.querySelector<HTMLElement>(`[data-chat-development="${target.goalId}"]`) : null;
    const delivery = 'deliveryId' in target ? element.querySelector<HTMLElement>(`[data-chat-delivery="${target.deliveryId}"]`) : null;
    const anchor = approval || turn || goal || delivery;
    if (!anchor) return;
    positionedTarget.current = target;
    nearBottom.current = false;
    setHighlight(turnId);
    element.scrollTop += anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - 12;
    anchor.focus({ preventScroll: true });
    if (delivery && 'deliveryId' in target && document.activeElement === delivery) onReminderShown(target.deliveryId);
  }, [id, target, visible, turns.length, onReminderShown]);
  React.useLayoutEffect(() => {
    if (fork) forkInput.current?.focus();
  }, [fork?.turnId]);
  function rememberPosition(element: HTMLDivElement) {
    const remaining = remainingScroll(element);
    nearBottom.current = remaining <= CHAT_BOTTOM_TOLERANCE;
    setAwayFromLatest(remaining > CHAT_LATEST_THRESHOLD);
    if (!id || !persistent) return;
    const top = element.getBoundingClientRect().top;
    const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-turn-id]')).find((turn) => turn.getBoundingClientRect().bottom > top);
    memory.positions.set(id, { top: element.scrollTop, nearBottom: nearBottom.current,
      ...(anchor?.dataset.turnId ? { turnId: anchor.dataset.turnId, offset: anchor.getBoundingClientRect().top - top } : {}) });
  }
  function loadOlder() {
    const element = transcript.current;
    if (element) {
      const top = element.getBoundingClientRect().top;
      const first = Array.from(element.querySelectorAll<HTMLElement>('[data-turn-id]')).find((row) => row.getBoundingClientRect().bottom > top);
      if (first?.dataset.turnId) olderAnchor.current = { key: first.dataset.turnId, offset: first.getBoundingClientRect().top - top };
      nearBottom.current = false;
    }
    void client.loadOlder();
  }
  function updateDraft(value: string) {
    setDraft(value);
    if (!id || !persistent) return;
    if (value) memory.drafts.set(id, value); else memory.drafts.delete(id);
  }
  function canSend(message: string) {
    return Boolean(message.trim() && !active && !pendingApprovals.length && !state.sending
      && session && state.connection === 'ready' && state.syncStatus === 'current' && !state.errors.chat);
  }
  async function send(message = draft) {
    if (!canSend(message) || composing.current) return;
    nudge.coordinator.withdraw('message_sent');
    if (!await client.send(message)) return;
    if (id && persistent && memory.drafts.get(id) === message) memory.drafts.delete(id);
    if (!mounted.current) return;
    setDraft((current) => current === message ? '' : current);
    const element = transcript.current;
    if (element) { nearBottom.current = true; element.scrollTop = element.scrollHeight; }
    if (textarea.current && !textarea.current.closest('[hidden]')) textarea.current.focus();
  }
  function openMessageMenu(selection: MessageSelection) {
    setMenu((current) => current?.bubble === selection.bubble ? current : selection);
  }
  const closeMessageMenu = React.useCallback((restore: boolean) => {
    setMenu(null);
    if (restore) {
      if (menu?.trigger.isConnected) menu.trigger.focus({ preventScroll: true });
      else transcript.current?.focus({ preventScroll: true });
    }
  }, [menu]);
  async function copyMessage(selection: MessageSelection, text: string) {
    closeMessageMenu(true);
    let notice: string;
    try {
      await navigator.clipboard.writeText(text.trim() || text);
      notice = '已复制文字。';
    } catch {
      notice = '暂时无法复制，请选中文字后手动复制。';
      const body = selection.bubble.querySelector('[data-message-body]');
      if (selection.bubble.isConnected && mounted.current && !selection.bubble.closest('[hidden]') && body) {
        window.getSelection?.()?.selectAllChildren(body);
      }
    }
    if (mounted.current) setCopyStatus(notice);
  }
  function beginFork(selection: MessageSelection, content: string) {
    forkOrigin.current = selection.trigger;
    closeMessageMenu(false);
    setFork({ turnId: selection.turnId, content });
  }
  function closeMessageChange(deleted = false) {
    setChange(null);
    if (!deleted && change?.selection.trigger.isConnected) change.selection.trigger.focus({ preventScroll: true });
    else if (transcript.current && !transcript.current.closest('[hidden]')) transcript.current.focus({ preventScroll: true });
  }
  function cancelFork() {
    setFork(null);
    if (forkOrigin.current?.isConnected) forkOrigin.current.focus();
    else textarea.current?.focus();
  }
  function renderGoal({ task }: NonNullable<ViewState['development']>['tasks'][number]) {
    return <article className="chat-development-result" key={task.id} data-chat-development={task.id} tabIndex={-1}>
      <span className="item-caption">{DEVELOPMENT_STATUS[task.status]}</span><strong>{task.title}</strong>
      <p>{task.summary}</p>
      <button className="text-button" onClick={() => onDevelopment(task.id)}>查看目标<Icon name="chevron" /></button>
    </article>;
  }
  function renderProposal(proposal: ViewState['proposals'][number]) {
    return <article className="suggested-todo" key={proposal.id}><span className="item-caption">建议待办 · 尚未建立</span>
      <p>{proposal.title}</p><button className="button-secondary" disabled={Boolean(state.mutating) || state.connection !== 'ready'} onClick={() => { void client.agree(proposal); }}>同意记到待办<Icon name="check" /></button>
    </article>;
  }
  return <div className="chat-view">
    {session?.kind === 'temporary' && <div className="privacy-banner"><Icon name="shield" /><p>仅供这次对话使用，不加入记忆，结束后清除。</p><button className="text-button" disabled={Boolean(state.mutating)} onClick={() => { void client.endTemporary(); }}>结束</button></div>}
    {session?.sourceSessionId && session.sourceTurnId && <div className="chat-source">
      <button className="text-button" data-chat-source disabled={sourceUnavailable} onClick={() => onTarget({ sessionId: session.sourceSessionId!, turnId: session.sourceTurnId!, returnSessionId: session.id })}>查看来源消息<Icon name="chevron" /></button>
      {sourceUnavailable ? <span>来源已更改或不可用</span> : <details><summary>带入的内容</summary><p>{session.carriedContent}</p></details>}
    </div>}
    {returnSessionId && <div className="chat-source"><button className="text-button" onClick={() => onReturn(returnSessionId)}>返回侧聊<Icon name="chevron" /></button></div>}
    <div className="chat-scroll-region">
      <div ref={transcript} className="transcript" tabIndex={-1} role="log" aria-label="对话记录" aria-live="polite" aria-relevant="additions text" onScroll={(event) => { if (visible) rememberPosition(event.currentTarget); if (menu) closeMessageMenu(false); }}>
      <SectionError text={state.errors.chat} />
      {state.errors.chat && !session && <button className="button-secondary" onClick={() => { void client.recoverSession(); }}>打开当前主对话</button>}
      {!session && !state.errors.chat ? <Loading text="正在打开对话" /> : turns.length === 0 && session?.kind !== 'side' && <div className="welcome">
        <h2>{session?.kind === 'temporary' ? '从一段临时对话开始' : '今天想聊点什么？'}</h2>
        {session?.kind === 'main' && <div className="suggestions"><button disabled={state.connection !== 'ready'} onClick={() => { void send('今天有什么课，在哪个教室？'); }}><Icon name="calendar" /><span>今天有什么课？</span><Icon name="chevron" /></button></div>}
      </div>}
      {session?.historyBefore && <button className="text-button older-history" disabled={Boolean(state.mutating)} onClick={loadOlder}>
        {state.mutating === 'older-history' ? '正在读取更早的交流…' : '查看更早的交流'}</button>}
      {inlineApprovals.map((row) => <ApprovalCard key={row.id} row={row} state={state} client={client} />)}
      {goals.map(renderGoal)}
      {turns.map((turn, index) => <React.Fragment key={turn.id}>
        <Turn turn={turn} userGroup={userBubbleGroup(turns, index)} timeZone={timeZone} state={state} client={client} highlighted={highlight === turn.id}
          approvals={pendingApprovals.filter((row) => row.turnId === turn.id)} menu={menu?.turnId === turn.id ? menu : null}
          onActions={persistent ? openMessageMenu : undefined}
          changePanel={change?.selection.turnId === turn.id && <MessageChangePanel key={change.kind} change={change} turn={turn} client={client} busy={messageBusy} onClose={closeMessageChange} />} />
        {proposals.filter((proposal) => proposal.sourceTurnId === turn.id).map(renderProposal)}
        <FileCards files={state.files.filter((file) => file.turnId === turn.id && file.sessionId === id)} client={client} />
      </React.Fragment>)}
      {persistent && <><FileCards files={state.files.filter((file) => file.sessionId === id && !file.turnId && !file.taskId)} client={client} /><button className="text-button chat-files-entry" onClick={onFiles}>文件预览与导出这段对话<Icon name="chevron" /></button></>}
      {state.deliveries.some((row) => row.message.sessionId === id && row.message.kind === 'development') && <details className="chat-delivery-history" open={target && 'deliveryId' in target && state.deliveries.some((row) => row.id === target.deliveryId && row.message.kind === 'development') || undefined}><summary>目标投递记录</summary>
        {state.deliveries.filter((row) => row.message.sessionId === id && row.message.kind === 'development').map((row) => <article key={row.id} data-chat-delivery={row.id} tabIndex={-1}><strong>{row.message.title} · {DELIVERY_LABELS[row.status]}</strong><p>{row.message.text}</p>{goals.some(({ task }) => task.id === row.message.taskId) && <button className="text-button" onClick={() => onDevelopment(row.message.taskId!)}>查看目标</button>}</article>)}
      </details>}
      {state.deliveries.filter((row) => row.message.sessionId === id && (['arrival', 'monitor', 'reminder'].includes(row.message.kind) || (row.message.kind === 'briefing' && target && 'deliveryId' in target && target.deliveryId === row.id))).map((row) => <article className="chat-reminder-result" key={row.id} data-chat-delivery={row.id} tabIndex={-1}><span className="item-caption">{row.message.kind === 'arrival' ? '教室提醒' : row.message.title} · {DELIVERY_LABELS[row.status]}</span><p>{row.message.text}</p>{row.message.kind === 'monitor' && state.monitors?.hits.filter((hit) => hit.id === row.message.hitId).map((hit) => <a key={hit.id} href={hit.evidence.url} target="_blank" rel="noreferrer">原始出处（虚构链接）</a>)}</article>)}
      {proposals.filter((proposal) => !turns.some((turn) => turn.id === proposal.sourceTurnId)).map(renderProposal)}
      {nudge.card && <ChatNudgeCard card={nudge.card} coordinator={nudge.coordinator} onOpen={onPhoneReminders}
        onDismiss={() => transcript.current?.focus({ preventScroll: true })} />}
      </div>
      {canShowLatest && awayFromLatest && showLatest && <button className="back-to-latest" type="button" onClick={() => {
        const element = transcript.current;
        if (!element) return;
        element.scrollTop = element.scrollHeight;
        rememberPosition(element);
        element.focus({ preventScroll: true });
      }}><Icon name="arrow" />回到最新消息</button>}
    </div>
    {fork && session && <form className="fork-panel" onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); cancelFork(); } }}
      onSubmit={async (event) => {
        event.preventDefault();
        if (await client.newSession('side', '从消息继续', { sourceSessionId: session.id, sourceTurnId: fork.turnId, carriedContent: fork.content })) onOpened();
      }}>
      <label htmlFor="fork-content">选择要带入侧聊的内容</label>
      <textarea id="fork-content" ref={forkInput} rows={3} value={fork.content} onChange={(event) => setFork({ ...fork, content: event.currentTarget.value })} />
      <p className="source-note">可删减为原消息中的一段。</p>
      <div className="inline-actions"><button type="button" className="text-button" onClick={cancelFork}>取消</button><button className="button-primary" disabled={!fork.content.trim() || Boolean(state.mutating)}>从这段另开</button></div>
    </form>}
    <div className="composer-wrap">
      <div className="chat-copy-status" role="status" aria-live="polite">{copyStatus}</div>
      {pendingApprovals.length > 0 && <p className="composer-waiting">请先处理本对话中待确认的操作。</p>}
      <form className="composer" onSubmit={(event) => { event.preventDefault(); if (canSend(draft)) void send(); }}>
        <label className="sr-only" htmlFor="chat-message">给 MUSE 的消息</label>
        <textarea id="chat-message" ref={textarea} rows={1} maxLength={16384} value={draft}
          placeholder={state.connection === 'offline' ? '离线 · 仍可编辑草稿' : '发消息给 MUSE…'}
          onChange={(event) => updateDraft(event.currentTarget.value)}
          onCompositionStart={() => { composing.current = true; setComposingInput(true); }}
          onCompositionEnd={() => { composing.current = false; setComposingInput(false); }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (window.matchMedia?.('(max-width: 620px) and (pointer: coarse)').matches) return;
            event.preventDefault();
            if (canSend(draft)) void send();
          }} />
        {activeTurn ? <button className="send-button stop-button" type="button" aria-label="停止这轮工作" title="停止这轮工作"
          disabled={Boolean(state.mutating) || state.connection !== 'ready'} onClick={() => { void client.cancelTurn(activeTurn.id); }}><Icon name="stop" /></button>
          : <button className="send-button" type="submit" aria-label="发送消息" disabled={!canSend(draft)}><Icon name="arrow" /></button>}
      </form>
      <p className="composer-hint">Enter 发送 · Shift + Enter 换行</p>
    </div>
    {menu && menuTurn && <MessageMenu selection={menu} busy={messageBusy}
      canChange={menu.part === 'message' && !['queued', 'running', 'waiting_approval'].includes(menuTurn.status)} onClose={closeMessageMenu}
      onCopy={() => { void copyMessage(menu, menu.part === 'message' ? menuTurn.message : menuTurn.reply ?? ''); }}
      onFork={() => { const content = menu.part === 'message' ? menuTurn.message : menuTurn.reply; if (content) beginFork(menu, content); }}
      onChange={(kind) => { setChange({ selection: menu, kind, base: menuTurn }); closeMessageMenu(false); }} />}
  </div>;
}

function TodosView({ state, client, onChat }: { state: ViewState; client: TrialClient; onChat: () => void }) {
  const [title, setTitle] = React.useState(''), [date, setDate] = React.useState('');
  const open = state.todos.filter((row) => row.status === 'open'), closed = state.todos.filter((row) => row.status !== 'open');
  return <div className="view-content life-view"><div className="view-intro"><span className="section-kicker">小事有着落，心里有余地</span><h1>待办<span className="heading-count">{open.length}</span></h1><p>随手记下，可以先不安排时间。</p></div><SectionError text={state.errors.todos} />
    {state.session?.kind === 'temporary' ? <p className="privacy-banner">请回到普通对话，再交代要保留的待办。</p> : <form className="life-form todo-form" onSubmit={async (event) => { event.preventDefault(); if (await client.addTodo(title, date)) { setTitle(''); setDate(''); } }}><label htmlFor="todo-title">记一件小事</label><input id="todo-title" value={title} maxLength={200} placeholder="例如：给虚构小花浇水" onChange={(event) => setTitle(event.currentTarget.value)} /><div className="inline-actions"><label className="optional-date">时间可空<input aria-label="待办日期，可留空" type="date" value={date} onChange={(event) => setDate(event.currentTarget.value)} /></label><button className="button-primary" disabled={!title.trim() || Boolean(state.mutating) || state.connection !== 'ready' || !state.session}>记下<Icon name="check" /></button></div></form>}
    {open.length === 0 && <div className="soft-empty"><Icon name="check" /><h3>暂时没有挂心的小事</h3><p>也可以在聊天里发送「/todo 要拿样品包裹」。</p></div>}
    <div className="todo-list">{open.map((todo) => <article className="todo-row" key={todo.id} data-todo-id={todo.id}><button className="todo-check" aria-label={`完成待办：${todo.title}`} disabled={Boolean(state.mutating) || state.syncStatus !== 'current'} onClick={() => { void client.setTodo(todo, 'complete'); }}><Icon name="check" /></button><div><h3>{todo.title}</h3><p>{todo.dueDate || '没有设定时间'}</p><button className="text-button" onClick={async () => { await client.openSession(todo.sessionId); onChat(); }}>查看来源对话<Icon name="chevron" /></button><TodoActions key={todo.version} todo={todo} client={client} busy={Boolean(state.mutating) || state.syncStatus !== 'current'} /></div><button className="quiet text-button" disabled={Boolean(state.mutating) || state.syncStatus !== 'current'} onClick={() => { void client.setTodo(todo, 'cancel'); }}>取消</button></article>)}</div>
    <TimedReminders state={state} client={client} />
    {closed.length > 0 && <details className="closed-todos"><summary>已完成与已取消 · {closed.length}</summary>{closed.map((todo) => <p key={todo.id}>{todo.title}<span>{todo.status === 'completed' ? '已完成' : '已取消'}</span></p>)}</details>}
  </div>;
}

function TodoActions({ todo, client, busy }: { todo: ViewState['todos'][number]; client: TrialClient; busy: boolean }) {
  const [title, setTitle] = React.useState(todo.title);
  const [date, setDate] = React.useState(todo.dueDate || '');
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  return <details className="message-edit" onToggle={(event) => { if (!event.currentTarget.open) setConfirmDelete(false); }}><summary>修改或删除待办</summary>
    <form onSubmit={(event) => { event.preventDefault(); void client.editTodo(todo, title, date); }}>
      <label>待办内容<input value={title} maxLength={200} onChange={(event) => setTitle(event.currentTarget.value)} /></label>
      <label>时间可空<input type="date" value={date} onChange={(event) => setDate(event.currentTarget.value)} /></label>
      <div className="inline-actions"><button className="text-button" disabled={busy || !title.trim()}>保存修改</button>{confirmDelete ? <><button type="button" className="text-button" disabled={busy} onClick={() => { void client.deleteTodo(todo); }}>确认删除待办</button><button type="button" className="text-button" onClick={() => setConfirmDelete(false)}>保留待办</button></> : <button type="button" className="text-button" disabled={busy} onClick={() => setConfirmDelete(true)}>删除这项待办…</button>}</div>
    </form>
  </details>;
}

function SessionsView({ state, client, scrollPositions, onChat, onSession }: {
  state: ViewState; client: TrialClient; scrollPositions: { active: number; archived: number };
  onChat: () => void; onSession: (id: string) => void;
}) {
  const [title, setTitle] = React.useState('');
  const [group, setGroup] = React.useState<'active' | 'archived'>('active');
  const content = React.useRef<HTMLDivElement>(null);
  const sessions = state.sessions.filter((row) => Boolean(row.archived) === (group === 'archived'));
  const plan = state.deletion;
  React.useLayoutEffect(() => {
    const viewport = content.current?.closest<HTMLElement>('.main-view');
    if (!viewport) return;
    viewport.scrollTop = scrollPositions[group];
    const remember = () => { scrollPositions[group] = viewport.scrollTop; };
    viewport.addEventListener('scroll', remember);
    return () => viewport.removeEventListener('scroll', remember);
  }, [group, scrollPositions]);
  return <div ref={content} className="view-content life-view"><SectionError text={state.errors.sessions} />
    <div className="session-view-switch" role="group" aria-label="会话列表">
      <button className="button-secondary" type="button" aria-pressed={group === 'active'} onClick={() => setGroup('active')}>常用对话</button>
      <button className="button-secondary" type="button" aria-pressed={group === 'archived'} onClick={() => setGroup('archived')}>已归档</button>
    </div>
    {group === 'active' && <>
      <form className="life-form" onSubmit={async (event) => { event.preventDefault(); if (await client.newSession('side', title || '新侧聊')) { setTitle(''); onChat(); } }}><label htmlFor="side-title">开启一个话题</label><div className="inline-actions"><input id="side-title" maxLength={80} value={title} onChange={(event) => setTitle(event.currentTarget.value)} placeholder="例如：虚构纸桥方案" /><button className="button-primary" disabled={Boolean(state.mutating) || state.connection !== 'ready'}>新建侧聊<Icon name="chevron" /></button></div></form>
      <button className="temporary-entry" disabled={Boolean(state.mutating)} onClick={async () => { if (await client.newSession('temporary')) onChat(); }}><Icon name="shield" /><span><strong>聊一段临时的</strong><small>只在这次对话里使用，不加入记忆</small></span><Icon name="chevron" /></button>
    </>}
    <section className="session-group" aria-label={group === 'archived' ? '已归档对话' : '常用对话'}>
      {group === 'archived' && !sessions.length && !state.errors.sessions && <p>没有已归档的侧聊。</p>}
      {sessions.map((row) => <article className={`session-row ${state.session?.id === row.id ? 'current' : ''}`} key={row.id} data-session-id={row.id}><button className="session-open" onClick={() => onSession(row.id)}><Icon name="chat" /><span><strong>{row.title}</strong><small>{row.kind === 'main' ? '一直连续的主对话' : row.sourceTurnId ? '从旧消息继续 · 来源已保留' : '独立的对话记录'}{row.activeTurnId ? ' · 工作仍在进行' : ''}</small></span><Icon name="chevron" /></button>{row.kind !== 'main' && <div className="session-actions"><button disabled={Boolean(state.mutating)} className="text-button" onClick={() => { void client.archive(row); }}>{row.archived ? '移回列表' : '归档'}</button><button disabled={Boolean(state.mutating)} className="text-button" onClick={() => { void client.prepareDeletion(row.id); }}>删除…</button>{row.activeTurnId && <button className="text-button" disabled={Boolean(state.mutating)} onClick={() => { void client.cancelTurn(row.activeTurnId!); }}>停止工作</button>}</div>}</article>)}
    </section>
    {plan && <section className="deletion-panel" role="region" aria-label="删除侧聊前的工作清单"><h2>先核对这些工作</h2><p>{plan.consequence}</p><ul>{plan.todos.map((todo) => <li key={todo.id}>待办：{todo.title}</li>)}{plan.turns.map((turn) => <li key={turn.id}>对话工作：{turn.message}</li>)}{plan.reminders?.map((row) => <li key={row.id}>到{row.building}的教室提醒</li>)}{plan.deliveries?.map((row) => <li key={row.id}>尚未完成的消息投递</li>)}{plan.monitors?.map((row) => <li key={row.id}>订阅监测（检查与未完成投递会停止）</li>)}{plan.browsers?.map((row) => <li key={row.id}>模拟浏览器任务（旧控制权会失效）</li>)}{plan.development?.map((row) => <li key={row.id}>开发任务（停止跟进，保留已有产物并核对在途动作）</li>)}{plan.operations.map((op) => <li key={op.id}>命令操作：{OPERATION_TEXT[op.status] || op.status}</li>)}</ul>{plan.todos.length + plan.turns.length + plan.operations.length + (plan.reminders?.length || 0) + (plan.deliveries?.length || 0) + (plan.monitors?.length || 0) + (plan.browsers?.length || 0) + (plan.development?.length || 0) === 0 && <p>没有未完成工作。聊天会从列表和检索中移除。</p>}<div className="inline-actions"><button className="button-secondary" onClick={client.clearDeletion}>保留侧聊</button><button className="button-danger" disabled={Boolean(state.mutating)} onClick={() => { void client.confirmDeletion(); }}>删除并停止这些工作</button></div></section>}
  </div>;
}

function MemoryCard({ fact, state, client, onChat }: { fact: MemoryFact; state: ViewState; client: TrialClient; onChat: () => void }) {
  const [editing, setEditing] = React.useState(false), [value, setValue] = React.useState(fact.value || '');
  const [base, setBase] = React.useState(fact);
  const conflict = base.version !== fact.version;
  return <article className="memory-card" data-memory-key={fact.key}>
    <span className="item-caption">可复用的事实 · 适用于普通对话</span><h2>{fact.key}</h2>
    {editing ? <form className="life-form" onSubmit={async (event) => { event.preventDefault(); if (!conflict && await client.updateMemory(base, value)) setEditing(false); }}>
      <label className="sr-only" htmlFor={`memory-${fact.version}`}>更正后的内容</label><input id={`memory-${fact.version}`} aria-label="更正后的内容" value={value} maxLength={500} onChange={(event) => setValue(event.currentTarget.value)} />
      {conflict && <div className="memory-conflict" role="alert"><p>这条记忆在你编辑时有了更新。</p><p>你打开时：{base.value}<br />当前内容：{fact.value}</p><p>你的修改仍在上方。</p><button type="button" className="text-button" onClick={() => setBase(fact)}>保留我的修改，按新版本继续</button></div>}
      <div className="inline-actions"><button type="button" className="text-button" onClick={() => setEditing(false)}>取消</button><button className="button-primary" disabled={conflict || !value.trim() || Boolean(state.mutating)}>保存更正</button></div>
    </form> : <p className="memory-value">{fact.value}</p>}
    <p className="source-note">更新于 {new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: state.timetable?.timeZone || 'Asia/Shanghai' }).format(fact.updatedAt)}</p>
    <div className="inline-actions"><button className="text-button" onClick={async () => { await client.openSession(fact.sourceSessionId); onChat(); }}>查看来源<Icon name="chevron" /></button><button className="text-button" disabled={Boolean(state.mutating) || state.session?.kind === 'temporary' || editing} onClick={() => { setBase(fact); setValue(fact.value || ''); setEditing(true); }}>更正</button><button className="text-button" disabled={Boolean(state.mutating) || state.session?.kind === 'temporary'} onClick={() => { void client.forget(fact); }}>忘记这条</button></div>
  </article>;
}
function MemoryView({ state, client, onChat }: { state: ViewState; client: TrialClient; onChat: () => void }) {
  return <div className="view-content life-view"><div className="view-intro"><span className="section-kicker">记得清楚，也听你更正</span><h1>记忆</h1><p>更正后，下次读取就使用新内容。忘记后，旧来源不会自动补回。</p></div><SectionError text={state.errors.memory} /><p className="memory-scope"><Icon name="shield" />这里管理长期记忆。忘记不会删除聊天原文或已经下载的历史备份。</p>{state.memory?.facts.length === 0 && <div className="soft-empty"><Icon name="chat" /><h3>从了解你的一点点开始</h3><p>可以在普通对话里发送「/remember 喜欢的颜色：苔绿色」。</p></div>}<div className="memory-list">{state.memory?.facts.map((fact) => <MemoryCard key={fact.key} fact={fact} state={state} client={client} onChat={onChat} />)}</div></div>;
}

type PhoneAccess = 'enabled' | 'request_permission' | 'app_settings' | 'channel_settings';
type PhoneStatus = { access: PhoneAccess; wanted: boolean; connected: boolean; settingsUnavailable: boolean; deviceSources: boolean;
  remindersConfigured: boolean | null };
type PhoneBridge = { postMessage: (data: string) => void; onmessage: ((event: MessageEvent) => void) | null };

function phoneBridge() {
  return (window as Window & { MuseAndroidReminders?: PhoneBridge }).MuseAndroidReminders;
}
function postPhone(action: 'status' | 'enable' | 'disable' | 'opened' | 'unavailable' | 'dismissed' | 'openDeviceSources', id?: string) {
  phoneBridge()?.postMessage(JSON.stringify(id ? { action, id } : { action }));
}
function PhoneReminders({ status, available, onChange }: {
  status: PhoneStatus | null; available: boolean; onChange: (action: 'enable' | 'disable') => void;
}) {
  const enabled = status?.access === 'enabled' && status.wanted;
  const needsSettings = status?.access === 'app_settings' || status?.access === 'channel_settings';
  const label = !available ? '系统提醒暂不可用' : !status ? '正在检查系统通知' : enabled ? '系统提醒已开启'
    : status.access === 'channel_settings' ? '系统提醒渠道已关闭'
    : status.access === 'app_settings' ? '应用通知已关闭' : '系统提醒未开启';
  return <div className="view-content phone-reminders">
    <p className="phone-reminders-intro">在手机上收到 MUSE 提醒。点通知可回到对应的对话。提醒也会保留在站内。</p>
    <section aria-label="系统通知">
      <div className="phone-reminders-row">
        <div><h2>系统通知</h2><p role="status">{label}</p></div>
        {status && <button className={enabled ? 'button-secondary' : 'button-primary'} onClick={() => onChange(enabled ? 'disable' : 'enable')}>
          {enabled ? '关闭' : needsSettings ? '前往系统设置' : '开启提醒'}
        </button>}
      </div>
      {status?.settingsUnavailable && <p className="phone-reminders-note">请在系统设置中找到 MUSE LOCAL，打开通知和 MUSE 提醒渠道，再回到这里。</p>}
      {!available && <p className="phone-reminders-note">当前 Android WebView 无法连接提醒功能。你仍可继续聊天，在站内查看提醒。</p>}
    </section>
    {status && <p className="phone-reminders-note">{status.connected ? '试用期间，打开 App 时补收提醒。' : '暂未连到本机提醒服务，恢复后会补收。'} 静默提醒留在站内，系统通知只显示通用提示。</p>}
    {status?.deviceSources && <button className="button-secondary" onClick={() => postPhone('openDeviceSources')}>查看设备资料</button>}
  </div>;
}

const PRIMARY_NAV = [['chat', 'chat', '聊天'], ['today', 'calendar', '日程']] as const;
const PHONE_NAV = ['phone-reminders', 'bell', '手机提醒'] as const;
const SECONDARY_NAV = [
  { label: '日常', items: [['todos', 'check', '待办'], ['campus', 'pin', '课程提醒']] },
  { label: '跟进', items: [['pending', 'inbox', '待处理'], ['development', 'target', '目标'], ['monitors', 'refresh', '信息监测'], ['browser', 'shield', '浏览器接管']] },
  { label: '资料', items: [['memory', 'chat', '记忆'], ['files', 'inbox', '资料与备份']] },
] as const;

export function App({ client }: { client: TrialClient }) {
  const state = React.useSyncExternalStore(client.subscribe, client.getSnapshot);
  const [view, setView] = React.useState<View>('chat');
  const [goalId, setGoalId] = React.useState<string | null>(null);
  const [chatTarget, setChatTarget] = React.useState<ChatTarget | null>(null);
  const [returnSessionId, setReturnSessionId] = React.useState<string | null>(null);
  const [destination, setDestination] = React.useState<{ id: string; kind: 'browser' | 'monitor' } | null>(null);
  const [navigationNotice, setNavigationNotice] = React.useState('');
  const [locating, setLocating] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [more, setMore] = React.useState(false);
  const [phoneStatus, setPhoneStatus] = React.useState<PhoneStatus | null>(null);
  const phone = phoneBridge();
  const phoneShell = Boolean(phone || /\bMuseLocalAndroid\/1\b/.test(window.navigator?.userAgent ?? ''));
  const reminderOpen = React.useRef<{ id: string; navigation: number; pending: boolean } | null>(null);
  const main = React.useRef<HTMLElement>(null);
  const moreButton = React.useRef<HTMLButtonElement>(null);
  const morePanel = React.useRef<HTMLElement>(null);
  const navigation = React.useRef(0);

  const openReminder = React.useRef(openChat);
  openReminder.current = openChat;
  const focusRequest = React.useRef<'heading' | 'source' | null>(null);
  const memory = React.useRef<ChatMemory>({ drafts: new Map(), positions: new Map() }).current;
  const sessionScroll = React.useRef({ active: 0, archived: 0 }).current;
  const session = state.session;
  const viewTitle = { chat: session?.title || '主对话', today: '日程', pending: '待处理', todos: '待办', sessions: '侧聊', memory: '记忆', campus: '课程与提醒', monitors: '信息监测', browser: '浏览器接管', development: '目标', files: '资料与备份', 'phone-reminders': '手机提醒' }[view];
  const date = state.timetable?.date || state.briefing?.date;
  const approvals = (state.pending?.items ?? []).flatMap((item) => item.kind === 'command_approval' && item.approval.sessionId === session?.id ? [item.approval] : []);
  const pendingCount = state.pending?.count ?? 0;

  React.useEffect(() => { client.start(); return () => client.stop(); }, [client]);
  React.useEffect(() => {
    if (!session || session.kind === 'temporary' || state.syncStatus !== 'current') return;
    const known = new Set(state.sessions.map((row) => row.id));
    for (const id of memory.drafts.keys()) if (!known.has(id)) memory.drafts.delete(id);
    for (const id of memory.positions.keys()) if (!known.has(id)) memory.positions.delete(id);
  }, [memory, session?.id, session?.kind, state.sessions, state.syncStatus]);
  React.useLayoutEffect(() => {
    if (!focusRequest.current || locating || chatTarget) return;
    const focus = focusRequest.current;
    focusRequest.current = null;
    const pane = main.current;
    const selector = destination?.kind === 'browser' ? '[data-browser-task]' : '[data-subscription]';
    const selected = destination && Array.from(pane?.querySelectorAll<HTMLElement>(selector) ?? []).find((el) =>
      el.getAttribute(destination.kind === 'browser' ? 'data-browser-task' : 'data-subscription') === destination.id);
    const sourceButton = focus === 'source' ? pane?.querySelector<HTMLElement>('[data-chat-source]:not([disabled])') : null;
    const anchor = selected?.querySelector<HTMLElement>('h3, h2') || sourceButton || pane?.querySelector<HTMLElement>('.topbar h1');
    if (anchor) { if (anchor.tagName !== 'BUTTON') anchor.setAttribute('tabindex', '-1'); anchor.focus({ preventScroll: true }); }
    if (selected && typeof selected.scrollIntoView === 'function') selected.scrollIntoView({ block: 'start' });
  }, [view, goalId, session?.id, locating, destination, chatTarget]);
  React.useLayoutEffect(() => {
    if (more) morePanel.current?.querySelector<HTMLElement>('button')?.focus();
  }, [more]);
  React.useEffect(() => {
    if (!more) return;
    function closeOutside(event: PointerEvent) {
      const target = event.target as Node;
      if (!morePanel.current?.contains(target) && !moreButton.current?.contains(target)) setMore(false);
    }
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [more]);

  const reminderShown = React.useCallback((id: string) => {
    if (reminderOpen.current?.id === id && reminderOpen.current.navigation === navigation.current) {
      reminderOpen.current = null;
      postPhone('opened', id);
    }
  }, []);

  React.useEffect(() => {
    if (!phone) return;
    let stopped = false;
    phone.onmessage = (event) => {
      if (typeof event.data !== 'string' || event.data.length > 400) return;
      let data: Record<string, unknown>;
      try { data = JSON.parse(event.data); } catch { return; }
      if (!data || typeof data !== 'object') return;
      if (data.type === 'status' && ['enabled', 'request_permission', 'app_settings', 'channel_settings'].includes(String(data.access))
        && typeof data.wanted === 'boolean' && typeof data.connected === 'boolean' && typeof data.settingsUnavailable === 'boolean') {
        setPhoneStatus({ access: data.access as PhoneAccess, wanted: data.wanted, connected: data.connected, settingsUnavailable: data.settingsUnavailable,
          deviceSources: data.deviceSources === true, remindersConfigured: typeof data.remindersConfigured === 'boolean' ? data.remindersConfigured : null });
      }
      if (data.type === 'open' && typeof data.id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(data.id)) {
        const id = data.id;
        const previous = reminderOpen.current;
        if (previous?.id === id && previous.pending) return;
        const request = { id, navigation: navigation.current, pending: true };
        reminderOpen.current = request;
        const current = () => !stopped && reminderOpen.current === request && navigation.current === request.navigation;
        void (async () => {
          try {
            const sourceSessionId = await client.resolvePhoneReminder(id);
            if (!current()) return;
            if (!sourceSessionId) {
              postPhone('unavailable', id);
              setNavigationNotice('这条提醒已过期或来源不可用。');
              reminderOpen.current = null;
              return;
            }
            request.navigation = navigation.current + 1;
            await openReminder.current(sourceSessionId, { sessionId: sourceSessionId, deliveryId: id });

          } catch {
            if (current()) setNavigationNotice('暂时无法打开提醒，恢复连接后会重试。');
          } finally {
            request.pending = false;
          }
        })();
      }
    };
    postPhone('status');
    return () => { stopped = true; phone.onmessage = null; };
  }, [client, phone]);

  function navigate(next: View, item?: { id: string; kind: 'browser' | 'monitor' }) {
    dismissReminderOpen();
    navigation.current++;
    setNavigationNotice('');
    setLocating(false);
    setChatTarget(null);
    setReturnSessionId(null);
    setGoalId(null);
    setDestination(item ?? null);
    setMore(false);
    if (view !== next || item || more) focusRequest.current = 'heading';
    if (view === next && !item && more) {
      focusRequest.current = null;
      main.current?.querySelector<HTMLElement>('.topbar h1')?.focus({ preventScroll: true });
    }
    setView(next);
  }
  function openGoal(id: string) {
    navigate('development');
    focusRequest.current = null;
    setGoalId(id);
  }
  function returnToGoals() {
    navigate('development');
    focusRequest.current = 'heading';
  }
  function dismissReminderOpen() {
    if (!reminderOpen.current) return;
    postPhone('dismissed', reminderOpen.current.id);
    reminderOpen.current = null;
  }
  async function openChat(id: string, target?: ChatTarget, focus: 'heading' | 'source' = 'heading') {
    if (!target || !('deliveryId' in target)) dismissReminderOpen();
    if (!id) return false;
    const request = ++navigation.current;
    const current = () => request === navigation.current;
    focusRequest.current = null;
    setMore(false);
    setChatTarget(null);
    setReturnSessionId(null);
    setDestination(null);
    setNavigationNotice('');
    setLocating(true);
    const opened = await client.openSession(id);
    if (!current()) return false;
    if (!opened) {
      setLocating(false);
      setNavigationNotice('暂时打不开这段对话。可刷新后重试，或从侧聊列表返回。');
      return false;
    }
    setView('chat');
    setReturnSessionId(target && 'returnSessionId' in target ? target.returnSessionId ?? null : null);
    if (target && 'turnId' in target) {
      const result = await client.locateTurn(id, target.turnId, current);
      if (!current()) return;
      if (result === 'found') setChatTarget(target);
      else if (result === 'missing' && target.approvalId) setChatTarget(target);
      else {
        focusRequest.current = 'heading';
        setNavigationNotice(result === 'missing' ? '来源消息已删除或不可用。' : '暂时无法定位原消息，请同步后重试。');
      }
    } else if (target && 'deliveryId' in target) {
      try {
        const available = await client.loadPhoneReminderDelivery(id, target.deliveryId);
        if (!current()) return false;
        if (available) setChatTarget(target);
        else {
          focusRequest.current = 'heading';
          setNavigationNotice('已打开原对话，这条提醒已过期或不可用。');
          postPhone('unavailable', target.deliveryId);
          reminderOpen.current = null;
        }
      } catch {
        if (!current()) return false;
        focusRequest.current = 'heading';
        setNavigationNotice('已打开原对话，暂时无法读取这条提醒，恢复连接后会重试。');
        setLocating(false);
        return false;
      }
    } else if (target) setChatTarget(target);
    else focusRequest.current = focus;
    setLocating(false);
    return true;
  }
  function openApproval(row: CommandApproval) {
    void openChat(row.sessionId, { sessionId: row.sessionId, turnId: row.turnId, approvalId: row.id });
  }
  const openedChatNavigation = navigation.current;
  function openedChat() {
    if (navigation.current !== openedChatNavigation) return;
    const id = client.getSnapshot().session?.id;
    if (id) void openChat(id);
  }
  function renderNav([id, icon, label]: readonly [View, IconName, string]) {
    const selected = view === id || (id === 'chat' && view === 'sessions');
    return <button key={id} className={`nav-item ${selected ? 'selected' : ''}`} aria-current={selected ? 'page' : undefined}
      onClick={() => {
        const primary = id === 'chat' && selected ? state.sessions.find((row) => row.kind === 'main') : undefined;
        if (primary && primary.id !== session?.id) void openChat(primary.id);
        else navigate(id);
      }} data-nav={id}><Icon name={icon} /><span>{label}</span>
      {id === 'pending' && <span className={`nav-count ${pendingCount ? 'has-items' : ''}`} hidden={!pendingCount}>{pendingCount}</span>}
    </button>;
  }
  function closeMore() {
    setMore(false);
    moreButton.current?.focus();
  }

  return <div className="app-shell" data-view={view}>
    <aside className="rail"><button className="brand" onClick={() => navigate('chat')} aria-label="MUSE LOCAL · 对话"><Mark /><span>MUSE<small>LOCAL</small></span></button>
      <nav aria-label="主要导航">{PRIMARY_NAV.map(renderNav)}</nav>
    </aside>
    <main id="main" className="main-pane" tabIndex={-1} ref={main}>
      <header className="topbar">
        {view === 'chat' ? <div className="topbar-title chat-identity">
          <Mark />
          <div className="chat-identity-text">
            <h1 tabIndex={-1}>MUSE<span className="sr-only"> · {viewTitle}</span></h1>
            <div className="chat-identity-meta">
              <span className="chat-session-name" title={viewTitle}>{session?.kind === 'side' && viewTitle !== '侧聊' ? `侧聊 · ${viewTitle}` : viewTitle}</span>
              <ChatStatus state={state} approvals={approvals} onApproval={openApproval} onGoal={openGoal} />
            </div>
          </div>
        </div> : <div className="topbar-title"><span className="mobile-brand"><Mark /></span><h1 tabIndex={-1}>{viewTitle}</h1>
          {state.connection !== 'ready' && <span className={`connection-pill ${state.connection}`}><span className="small-dot" />{state.connection === 'connecting' ? '正在连接' : '连接已断开'}</span>}
        </div>}
        <div className="topbar-actions">
          {view === 'chat' && <button className="header-button" onClick={() => navigate('sessions')} data-nav="sessions"><Icon name="chat" />侧聊</button>}
          {view === 'sessions' && <button className="header-button" onClick={() => navigate('chat')}>返回对话</button>}
          <button className="header-button more-button" aria-expanded={more} aria-controls="workspace-more" ref={moreButton} onClick={() => more ? closeMore() : setMore(true)}><Icon name="more" />更多
            {pendingCount > 0 && <span className="more-pending-count" aria-label={`${pendingCount} 项待处理`}>{pendingCount}</span>}</button>
          <button className={`icon-button ${refreshing ? 'refreshing' : ''}`} aria-label="刷新页面数据" title="刷新页面数据" disabled={refreshing} onClick={async () => { setRefreshing(true); try { await client.refresh(); } finally { setRefreshing(false); } }}><Icon name="refresh" /></button>
        </div>
        <nav id="workspace-more" className="workspace-more" aria-label="更多功能" hidden={!more} ref={morePanel}
          onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); closeMore(); } }}>
          {SECONDARY_NAV.map((group) => <section aria-label={group.label} key={group.label}><h2>{group.label}</h2>{group.items.map(renderNav)}
            {group.label === '日常' && phoneShell && renderNav(PHONE_NAV)}</section>)}
        </nav>
      </header>
      {view !== 'chat' && state.errors.connection && <div className="connection-banner" role="alert">{state.errors.connection} 上次内容仍保留。</div>}
      <div className={`sync-caption ${state.syncStatus}`} role="status" hidden={view === 'chat' || state.syncStatus === 'current'}>
        {state.syncStatus === 'offline' ? '暂未同步，恢复连接后会更新对话和待办。' : state.syncStatus === 'syncing' ? '正在同步…' : '已同步'}
        {state.syncedAt !== null && <time dateTime={new Date(state.syncedAt).toISOString()}>{state.syncStatus === 'offline' && '上次同步 '}{new Date(state.syncedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time>}
      </div>
      {state.notice && <div className="notice" role="status"><span>{state.notice}</span><button className="icon-button" aria-label="关闭提示" onClick={client.clearNotice}><Icon name="close" /></button></div>}
      {navigationNotice && <div className="notice" role="status"><span>{navigationNotice}</span><button className="icon-button" aria-label="关闭导航提示" onClick={() => setNavigationNotice('')}><Icon name="close" /></button></div>}
      {locating && <div className="navigation-status" role="status">正在定位对话…</div>}
      <section className="main-view chat-section" hidden={view !== 'chat'} aria-label="对话">
        <Chat key={session?.id || 'loading'} state={state} client={client} memory={memory} target={chatTarget} visible={view === 'chat'}
          phoneReminderEligible={Boolean(phone && phoneStatus?.connected && !phoneStatus.wanted
            && !phoneStatus.settingsUnavailable && phoneStatus.remindersConfigured === false)}
          nudgeInputBusy={more || locating} onPhoneReminders={() => navigate('phone-reminders')}
          onTarget={(target) => { void openChat(target.sessionId, target); }} returnSessionId={returnSessionId} onReturn={(id) => { void openChat(id, undefined, 'source'); }}
          onOpened={openedChat} onDevelopment={openGoal} onFiles={() => navigate('files')} onReminderShown={reminderShown} />
      </section>
      {view === 'phone-reminders' && <section className="main-view">
        <PhoneReminders status={phoneStatus} available={Boolean(phone)} onChange={(action) => postPhone(action)} />
      </section>}
      {view === 'todos' && <section className="main-view"><TodosView state={state} client={client} onChat={() => navigate('chat')} /></section>}
      {view === 'sessions' && <section className="main-view"><SessionsView state={state} client={client} scrollPositions={sessionScroll}
        onChat={openedChat} onSession={(id) => { void openChat(id); }} /></section>}
      {view === 'memory' && <section className="main-view"><MemoryView state={state} client={client} onChat={() => navigate('chat')} /></section>}
      {view === 'campus' && <section className="main-view"><CampusView state={state} client={client} onChat={() => navigate('chat')} /></section>}
      {view === 'monitors' && <section className="main-view"><MonitorView state={state} client={client} onChat={() => navigate('chat')} /></section>}
      {view === 'browser' && <section className="main-view"><BrowserView state={state} client={client} onChat={() => navigate('chat')} /></section>}
      {view === 'development' && <section className="main-view"><DevelopmentView state={state} client={client} selected={goalId}
        onSelect={openGoal} onBack={returnToGoals} onChat={(id, taskId) => { void openChat(id, { sessionId: id, goalId: taskId }); }} onFiles={() => navigate('files')} /></section>}
      {view === 'files' && <section className="main-view"><FilesView state={state} client={client} /></section>}
      {view === 'pending' && <section className="main-view"><PendingView state={state} client={client} onChat={() => navigate('chat')} onApproval={openApproval}
        onToday={() => navigate('today')} onBrowser={(id) => navigate('browser', { id, kind: 'browser' })} onMonitors={(id) => navigate('monitors', { id, kind: 'monitor' })} onDevelopment={openGoal} /></section>}
      {view === 'today' && <section className="main-view"><div className="view-content today-view"><div className="view-intro"><h2>{dateLabel(date, true)}</h2></div>
        {pendingCount > 0 && <button className="text-button schedule-pending" onClick={() => navigate('pending')}>查看 {pendingCount} 项待处理事项<Icon name="chevron" /></button>}
        <AgendaSwitch state={state} client={client}/><Briefing state={state} client={client} onPending={() => navigate('pending')} /></div></section>}
    </main>
    {view === 'chat' && <aside className="day-side" aria-label="今天概览"><div className="day-heading"><h2>{dateLabel(date)}</h2></div><DailySchedule state={state} onRetry={client.refresh} /><Briefing state={state} client={client} onPending={() => navigate('pending')} /></aside>}
    <FilePreview state={state} client={client} />
  </div>;
}

let storage: Storage | undefined;
try { storage = window.localStorage; } catch { /* Private/restricted browsers can still use the page. */ }
const root = document.getElementById('root');
if (root) createRoot(root).render(<App client={new TrialClient(undefined, storage)} />);
