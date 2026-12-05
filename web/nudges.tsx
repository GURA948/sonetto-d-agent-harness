import * as React from 'react';
import { ConversationNudgeCoordinator } from '../src/nudge.js';
import type { NudgeHistory, NudgeHistoryStore, NudgeRecord, NudgeState } from '../src/nudge.js';

const historyKey = 'muse-local:nudges:v1';
const phoneReminderId = 'phone_reminder_settings';
type StoredHistory = { lastShownDay: number | null; byId: Partial<Record<string, NudgeRecord>> };

class BrowserNudgeHistory implements NudgeHistoryStore {
  read(): StoredHistory {
    const history: StoredHistory = { lastShownDay: null, byId: Object.create(null) };
    try {
      const value = JSON.parse(window.localStorage.getItem(historyKey) ?? 'null') as NudgeHistory | null;
      if (!value || typeof value !== 'object') return history;
      if (Number.isSafeInteger(value.lastShownDay)) history.lastShownDay = value.lastShownDay;
      if (value.byId && typeof value.byId === 'object') {
        for (const [id, row] of Object.entries(value.byId)) {
          if (row && Number.isSafeInteger(row.count) && row.count >= 0) {
            history.byId[id] = {
              count: row.count,
              lastShownDay: Number.isSafeInteger(row.lastShownDay) ? row.lastShownDay : null,
              completed: row.completed === true,
            };
          }
        }
      }
    } catch { /* A rejected storage write will also reject the display claim. */ }
    return history;
  }

  shown(id: string, day: number): boolean {
    const history = this.read();
    if (history.lastShownDay === day) return false;
    const row = history.byId[id];
    history.lastShownDay = day;
    history.byId[id] = { count: (row?.count ?? 0) + 1, lastShownDay: day, completed: row?.completed ?? false };
    try { window.localStorage.setItem(historyKey, JSON.stringify(history)); }
    catch { return false; }
    return true;
  }

  complete(id: string): void {
    const history = this.read(), row = history.byId[id];
    if (row) {
      history.byId[id] = { ...row, completed: true };
      window.localStorage.setItem(historyKey, JSON.stringify(history));
    }
  }

  clear(): void { window.localStorage.removeItem(historyKey); }
}

type ChatNudgeInput = {
  mainChat: boolean;
  phoneReminderEligible: boolean;
  idle: boolean;
  pendingApprovals: boolean;
  requestedCardPending: boolean;
  inputBlocked: boolean;
};

export function useChatNudge({ mainChat, phoneReminderEligible, idle, pendingApprovals, requestedCardPending, inputBlocked }: ChatNudgeInput) {
  const eligible = React.useRef(phoneReminderEligible);
  eligible.current = phoneReminderEligible;
  const [request, requestEvaluation] = React.useReducer((count: number) => count + 1, 0);
  const [foreground, setForeground] = React.useState(() => !document.hidden);
  const [coordinator] = React.useState(() => new ConversationNudgeCoordinator({
    providers: [{ id: phoneReminderId, priority: 0, surfaces: ['PHONE'], isEligible: () => eligible.current }],
    history: new BrowserNudgeHistory(),
    onEvaluationRequested: requestEvaluation,
  }));
  React.useSyncExternalStore(coordinator.subscribe, coordinator.getState);
  const blocked = !mainChat || !phoneReminderEligible || inputBlocked || !foreground;

  React.useLayoutEffect(() => {
    function visibilityChanged() {
      if (document.hidden) coordinator.onBackground();
      setForeground(!document.hidden);
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged);
      coordinator.dispose();
    };
  }, [coordinator]);

  React.useLayoutEffect(() => {
    if (pendingApprovals) coordinator.withdraw('agent_approval');
    if (requestedCardPending) coordinator.withdraw('preempted');
    if (blocked) coordinator.withdraw('input_blocked');
    if (blocked || pendingApprovals || requestedCardPending || !idle) return;
    const evaluation = new AbortController();
    void coordinator.evaluate({ surface: 'PHONE', idle, pendingApprovals, requestedCardPending, inputBlocked }, evaluation.signal)
      .catch(() => {});
    return () => evaluation.abort();
  }, [coordinator, blocked, idle, pendingApprovals, requestedCardPending, inputBlocked, request]);

  const card = mainChat && foreground ? coordinator.project(blocked || pendingApprovals || requestedCardPending) : null;
  return { coordinator, card };
}

export function ChatNudgeCard({ card, coordinator, onOpen, onDismiss }: {
  card: Exclude<NudgeState, { kind: 'idle' }>;
  coordinator: ConversationNudgeCoordinator;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const node = React.useRef<HTMLElement>(null);
  const { kind, token } = card;
  React.useLayoutEffect(() => {
    const element = node.current;
    if (kind !== 'offered' || !element) return;
    let active = true;
    let intersecting = false;
    let claiming = false;
    function claim() {
      if (!intersecting || claiming || document.hidden) return;
      claiming = true;
      const shown = () => {
        if (active && intersecting && !document.hidden) coordinator.onShown(token);
      };
      const locks = window.navigator.locks;
      if (locks) {
        void locks.request(historyKey, shown).catch(() => {
          if (active) coordinator.withdraw('input_blocked');
        }).finally(() => { claiming = false; });
      } else {
        shown();
        claiming = false;
      }
    }
    if (typeof window.IntersectionObserver !== 'function') {
      intersecting = true;
      claim();
      return () => { active = false; };
    }
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry?.isIntersecting ?? false;
      claim();
    }, { root: element.closest('.transcript') });
    observer.observe(element);
    return () => { active = false; observer.disconnect(); };
  }, [coordinator, kind, token]);

  return <article className="chat-nudge suggested-todo" ref={node} data-nudge-id={card.id} data-nudge-state={kind}
    aria-hidden={kind === 'offered' ? true : undefined} aria-label="手机提醒建议">
    <p>在手机上接收 Sonetto 提醒。</p>
    <div className="chat-nudge-actions">
      <button className="button-secondary" type="button" disabled={kind !== 'visible'} onClick={() => {
        if (!coordinator.onActionTapped(token)) return;
        try { onOpen(); }
        catch { coordinator.onOutcome(token, 'failed'); return; }
        coordinator.onOutcome(token, 'completed');
      }}>查看手机提醒设置</button>
      <button className="text-button" type="button" disabled={kind !== 'visible'} onClick={() => {
        if (coordinator.dismiss(token)) onDismiss();
      }}>关闭建议</button>
    </div>
  </article>;
}
