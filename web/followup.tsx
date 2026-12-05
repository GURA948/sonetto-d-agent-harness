import * as React from 'react';
import type { TrialClient, ViewState } from './client.js';
import type { MonitorPlan } from '../src/monitoring.js';
import type { BrowserStatus } from '../src/browser-takeover.js';

function time(value: number | null, timeZone = 'Asia/Shanghai') { return value === null ? '尚未检查' : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone }).format(value); }
function conditions(plan: MonitorPlan) {
  return `${plan.condition.kind === 'price' ? `标价低于 ¥${(plan.condition.belowCents / 100).toFixed(2)}` : `同时出现「${plan.condition.all.join('」「')}」`} · 每 ${plan.intervalSeconds} 秒检查`;
}
function stopLabel(plan: MonitorPlan, timeZone: string) {
  const parts = [plan.stop.afterFirstMatch ? '首个命中后结束（含待核实候选）' : '', plan.stop.maxChecks ? `最多检查 ${plan.stop.maxChecks} 次（含失败）` : '', plan.stop.until ? `${time(plan.stop.until, timeZone)} 截止` : ''].filter(Boolean);
  return parts.join('；') || '持续到你取消';
}
export function MonitorView({ state, client, onChat }: { state: ViewState; client: TrialClient; onChat: () => void }) {
  const [sourceId, setSource] = React.useState<'fixture-price' | 'fixture-codex'>('fixture-price');
  const [price, setPrice] = React.useState('100');
  const [keywords, setKeywords] = React.useState('Codex,额度重置');
  const [ending, setEnding] = React.useState('first');
  const ordinary = Boolean(state.session && state.session.kind !== 'temporary'), disabled = Boolean(state.mutating) || state.connection !== 'ready' || Boolean(state.errors.followup);
  const data = state.monitors;
  const zone = state.timetable?.timeZone || state.briefing?.timeZone || 'Asia/Shanghai';
  return <div className="view-content followup-view"><div className="view-intro"><span className="section-kicker">值得留意的变化</span><h1>信息监测</h1><p>把关注的条件交代清楚，有新结果时回到原对话。</p></div>
    <div className="simulation-note"><span className="small-dot" /><p>合成来源演练 · 使用虚构商品和发布者，出处链接仅作核对样本。实际订阅与账号接入等待授权。</p></div>
    {state.errors.followup && <p className="section-error" role="alert">{state.errors.followup}</p>}
    <form className="followup-form panel-card" onSubmit={(event) => {
      event.preventDefault();
      const amount = Number(price), all = keywords.split(/[,，]/).map((word) => word.trim()).filter(Boolean);
      if (sourceId === 'fixture-price' ? !Number.isFinite(amount) || amount <= 0 : !all.length || all.length > 5) return;
      void client.proposeMonitor({ sourceId, condition: sourceId === 'fixture-price' ? { kind: 'price', belowCents: Math.round(amount * 100) } : { kind: 'keywords', all },
        intervalSeconds: 60, stop: { afterFirstMatch: ending === 'first', maxChecks: ending === 'three' ? 3 : null, until: null } });
    }}><div className="section-heading"><h2>拟一项监测</h2><span className="item-caption">确认后才启用</span></div>
      <label>来源<select aria-label="监测来源" value={sourceId} onChange={(event) => setSource(event.currentTarget.value as typeof sourceId)}><option value="fixture-price">虚构灯具商店 · 商品价格</option><option value="fixture-codex">虚构发布者 · Codex 发言</option></select></label>
      {sourceId === 'fixture-price' ? <label>标价低于（元）<input aria-label="价格阈值" type="number" min="0.01" max="1000000" step="0.01" required value={price} onChange={(event) => setPrice(event.currentTarget.value)} /></label>
        : <label>同时包含的关键词<input aria-label="监测关键词" value={keywords} maxLength={400} required onChange={(event) => setKeywords(event.currentTarget.value)} /><small>用逗号隔开，最多 5 个。</small></label>}
      <label>什么时候结束<select aria-label="监测停止条件" value={ending} onChange={(event) => setEnding(event.currentTarget.value)}><option value="first">首个命中后结束（含待核实候选）</option><option value="three">检查 3 次后结束（含失败）</option><option value="ongoing">持续到我取消</option></select></label>
      <p className="source-note">每 60 秒检查。结果发回「{state.session?.title || '当前对话'}」。来源失败会保留故障，恢复后续查。</p>
      {!ordinary && <p className="missing-text">请先回普通对话，明确交代需要保留的监测。</p>}<button className="button-primary" disabled={disabled || !ordinary}>预览具体方案</button>
    </form>
    {data?.proposals.filter((row) => !row.acceptedId).map((proposal) => <article className="approval-card monitor-proposal" key={proposal.id} data-monitor-proposal={proposal.id}><span className="item-caption">建议方案 · 尚未启用</span><h2>{data.sources.find((source) => source.id === proposal.plan.sourceId)?.title}</h2><p>{conditions(proposal.plan)}</p><p>{stopLabel(proposal.plan, zone)}</p><p className="source-note">投递回原会话；低价条件不足时标记待核实。当前仅模拟通道。</p><div className="inline-actions"><button className="text-button" onClick={async () => { await client.openSession(proposal.sessionId); onChat(); }}>查看原对话</button><button className="button-primary" disabled={disabled} onClick={() => { void client.agreeMonitor(proposal); }}>同意并启用这项监测</button></div></article>)}
    <div className="section-heading"><h2>正在关注与已结束</h2><span className="quiet">{data?.subscriptions.length ?? 0} 项</span></div>
    {!data?.subscriptions.length && <div className="soft-empty"><h3>还没有启用监测</h3><p>可先核对上面的方案，也可以在对话里发送「/monitor price 100」。</p></div>}
    <div className="monitor-list">{data?.subscriptions.map((row) => <article className={`panel-card monitor-card ${row.lastError ? 'has-failure' : ''}`} key={row.id} data-subscription={row.id}>
      <div className="section-heading"><h3>{data.sources.find((source) => source.id === row.plan.sourceId)?.title}</h3><span className={`state-tag ${row.lastError ? 'warning' : ''}`}>{row.status === 'cancelled' ? '已取消' : row.status === 'completed' ? '已结束' : row.lastError ? '检查失败' : '监测中'}</span></div>
      <p>{conditions(row.plan)}</p><p className="body-muted">{stopLabel(row.plan, zone)}</p><p className="source-note">上次检查 {time(row.lastCheckedAt, zone)} · 最近成功 {time(row.lastSuccessAt, zone)}<br />已检查 {row.checks} 次 · 新命中 {row.matches} 项</p>
      {row.lastError && <p className="missing-text" role="status">来源暂时无法检查，已有结果保留。{row.status === 'active' ? '会在下一次检查续查，也可现在重试。' : '已达到停止条件；如需继续，请重新拟方案。'}</p>}
      {row.status === 'completed' && <p className="source-note">结束原因：{row.stopReason === 'first_match' ? '首个命中已收回' : row.stopReason === 'deadline' ? '已到截止时间' : '检查次数已用完'}。停止后不再检查。</p>}
      <div className="inline-actions"><button className="text-button" onClick={async () => { await client.openSession(row.sessionId); onChat(); }}>回原对话</button>{row.status === 'active' && <><button className="button-secondary" disabled={disabled} onClick={() => { void client.checkMonitor(row); }}>{row.lastError ? '重试检查' : '现在检查'}</button><button className="text-button danger-text" disabled={disabled} onClick={() => { void client.cancelMonitor(row); }}>取消这项监测</button></>}</div>
    </article>)}</div>
    <div className="section-heading"><h2>新结果与出处</h2><span className="quiet">重复结果合并</span></div>
    {!data?.hits.length && <p className="source-note">命中后会在这里留下判断依据和原始链接。</p>}
    <div className="monitor-hits">{data?.hits.map((hit) => <article className="panel-card evidence-card" key={hit.id} data-monitor-hit={hit.id}><span className={`state-tag ${hit.verdict === 'needs_verification' ? 'warning' : ''}`}>{hit.verdict === 'needs_verification' ? '低价候选 · 待核实' : '条件命中 · 合成演练'}</span><h3>{hit.evidence.title}</h3><p>{hit.basis}</p><blockquote>{hit.evidence.text}</blockquote><p className="source-note">{hit.evidence.author} · 原发布时间 {time(hit.evidence.publishedAt, zone)}{hit.evidence.specification && <><br />{hit.evidence.specification} · {hit.evidence.terms}<br />有效期：{hit.evidence.validUntil ? time(hit.evidence.validUntil, zone) : '待核实'}</>}</p><a className="evidence-link" href={hit.evidence.url} target="_blank" rel="noreferrer">原始出处（虚构链接）<span>{hit.evidence.url}</span></a><button className="text-button" onClick={async () => { await client.openSession(hit.sessionId); onChat(); }}>查看原对话中的投递结果</button></article>)}</div>
  </div>;
}

export const BROWSER_LABELS: Record<BrowserStatus, string> = { running: '助手可继续', waiting_user: '等你接管', pausing: '正在暂停', user_control: '由你操作', rechecking: '正在复查', session_lost: '原会话已失效', cancelled: '已停止' };
export function BrowserView({ state, client, onChat }: { state: ViewState; client: TrialClient; onChat: () => void }) {
  const [now, setNow] = React.useState(Date.now);
  const viewer = state.browserViewer;
  const zone = state.timetable?.timeZone || state.briefing?.timeZone || 'Asia/Shanghai';
  React.useEffect(() => {
    if (!viewer) return;
    const clock = setInterval(() => setNow(Date.now()), 1000), frames = setInterval(() => { void client.updateBrowserFrame(); }, 3000);
    const hide = () => { if (document.hidden) void client.releaseBrowserControl(); };
    document.addEventListener('visibilitychange', hide);
    return () => { clearInterval(clock); clearInterval(frames); document.removeEventListener('visibilitychange', hide); void client.releaseBrowserControl(); };
  }, [viewer?.taskId, client]);
  const disabled = Boolean(state.mutating) || state.connection !== 'ready' || Boolean(state.errors.browser), expired = Boolean(viewer && viewer.expiresAt <= now);
  return <div className="view-content followup-view browser-view"><div className="view-intro"><span className="section-kicker">需要你时，接回原页面</span><h1>浏览器接管</h1><p>接管时由你操作。交回后，助手先检查同一页面，再继续。</p></div><div className="simulation-note"><span className="small-dot" /><p>仅模拟浏览器与设备，没有登录网站。请使用下方演练按钮，不要输入真实密码或验证码。</p></div>
    {state.errors.browser && <p className="section-error" role="alert">{state.errors.browser}</p>}
    <button className="button-secondary" disabled={disabled || !state.session || state.session.kind === 'temporary'} onClick={() => { void client.createBrowserDemo(); }}>开始一次模拟接管</button>
    {!state.browserTasks.length && <div className="soft-empty"><h3>需要你时，会在这里等候</h3><p>可开始模拟任务，或在对话里发送「/browser demo」。</p></div>}
    <div className="browser-task-list">{state.browserTasks.map((task) => {
      const controlling = viewer?.taskId === task.id;
      return <article className={`panel-card browser-task ${controlling ? 'is-controlled' : ''}`} key={task.id} data-browser-task={task.id}>
        <div className="section-heading"><h2>{task.title}</h2><span className={`state-tag ${task.status === 'waiting_user' || task.status === 'session_lost' ? 'warning' : ''}`}>{BROWSER_LABELS[task.status]}</span></div><p>{task.reason}</p><p className="browser-address">{task.url}</p>
        {controlling && viewer && <section className="synthetic-screen" aria-label="原模拟浏览器页面"><div className="screen-toolbar"><span className="small-dot" />{expired ? '授权已过期，输入已停用' : `仅你可操作 · ${Math.max(0, Math.ceil((viewer.expiresAt - now) / 1000))} 秒后到期`}</div><div className="screen-content"><span className="screen-symbol">✳</span><h3>{viewer.frame.verified ? '模拟验证已完成' : '请完成一次模拟验证'}</h3><p>这是原任务的模拟页面。<br />助手的页面读取和输入已暂停。</p><div className="inline-actions"><button className="button-secondary" disabled={disabled || expired} onClick={() => { void client.browserInput('private_demo'); }}>演练私密输入</button><button className="button-primary" disabled={disabled || expired || viewer.frame.verified} onClick={() => { void client.browserInput('complete_demo'); }}>完成模拟验证</button></div><small>演练只传动作名称，没有输入框或私密内容。</small></div><div className="screen-footer"><button className="text-button" disabled={disabled} onClick={() => { void client.releaseBrowserControl(); }}>断开模拟连接</button><button className="button-primary" disabled={disabled || expired} onClick={() => { void client.releaseBrowserControl(true); }}>交回并检查原页面</button></div></section>}
        <div className="inline-actions browser-actions">
          {task.status === 'waiting_user' && task.frameAvailable && <button className="button-primary" disabled={disabled || Boolean(viewer)} onClick={() => { void client.acquireBrowser(task); }}>接管原模拟页面（60 秒）</button>}
          {task.status === 'waiting_user' && !task.frameAvailable && <button className="button-secondary" disabled={disabled} onClick={() => { void client.simulateBrowser(task, 'reconnect'); }}>恢复模拟连接</button>}
          {controlling && <button className="text-button" disabled={disabled} onClick={() => { void client.simulateBrowser(task, 'freeze'); }}>模拟画面冻结</button>}
          <button className="text-button" onClick={async () => { await client.openSession(task.sessionId); onChat(); }}>查看原任务对话</button>
          {task.status !== 'cancelled' && <button className="text-button danger-text" disabled={disabled} onClick={() => { void client.cancelBrowser(task); }}>停止这项模拟任务</button>}
        </div><details className="browser-evidence"><summary>会话与复查依据</summary><p>任务 {task.id}<br />原浏览器会话 {task.browserSessionId}<br />原页面 {task.pageId}<br />上次交回复查 {time(task.lastRecheckedAt, zone)}</p><p>控制授权最长 120 秒；本页演练为 60 秒。画面超过 10 秒未更新、断线或服务重启后，旧输入作废。发送或提交仍需对应动作的独立确认。</p></details>
      </article>;
    })}</div>
  </div>;
}
