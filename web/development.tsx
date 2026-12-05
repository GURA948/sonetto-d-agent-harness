import * as React from 'react';
import type { TrialClient, ViewState, DevelopmentDetail, DevelopmentRun } from './client.js';
import type { DevelopmentStatus } from '../src/development.js';
import { FileCards } from './files.js';

export const DEVELOPMENT_STATUS: Record<DevelopmentStatus, string> = {
  working: '正在处理', waiting_user: '等你操作', checking: '正在检查', awaiting_acceptance: '等你确认结果',
  confirmed: '已确认', needs_redo: '需要重做', stopped: '已停止',
};
const INSTRUCTION_STATUS = { queued: '已记录 · 等待转达', dispatching: '正在转达 · 等待回执', delivered: '已接收', unknown: '接收结果待核对', cancelled: '已取消' };
const RUN_STATUS: Record<DevelopmentRun['status'], string> = {
  pending: '等待执行', dispatching: '正在转达', received: '执行器已接收', completed: '已完成',
  cancelled: '已取消', unknown: '执行结果待核对', held: '已暂停，待核对',
};
const initialRunLimit = 3;
const short = (version: string) => version.slice(0, 12);

function nextStep(task: DevelopmentDetail['task'], hasTrial: boolean) {
  if (task.status === 'awaiting_acceptance') return hasTrial ? '打开当前版本试用，再确认结果或要求修改。' : '先准备这一版试用。';
  if (task.status === 'confirmed') return hasTrial ? '可查看同版文件。' : '可准备同版文件。';
  return task.nextStep;
}

function GoalSummary({ detail }: { detail: DevelopmentDetail }) {
  const { task, trials } = detail;
  const trial = trials.some((item) => item.version === task.artifactVersion && item.targetRevision === task.targetRevision);
  return <>
    <p className="development-summary">{task.summary}</p>
    <p className="development-next"><span>下一步</span>{nextStep(task, trial)}</p>
  </>;
}

function GoalRunHistory({ client, taskId, timeZone }: { client: TrialClient; taskId: string; timeZone: string }) {
  const [result, setResult] = React.useState<DevelopmentRun[] | 'loading' | 'error'>('loading');
  const [attempt, setAttempt] = React.useState(0);
  const [expanded, setExpanded] = React.useState(false);
  const firstRevealed = React.useRef<HTMLLIElement>(null);

  React.useEffect(() => {
    let active = true;
    void client.developmentRunHistory(taskId).then((rows) => {
      if (active) setResult(rows.slice().reverse());
    }, () => { if (active) setResult('error'); });
    return () => { active = false; };
  }, [client, taskId, attempt]);
  React.useLayoutEffect(() => { if (expanded) firstRevealed.current?.focus(); }, [expanded]);

  const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone });
  return <section className="development-run-history" aria-label="定时与事件触发记录">
    <h3>定时与事件触发记录</h3>
    {result === 'loading' ? <p role="status">正在读取触发记录…</p>
      : result === 'error' ? <>
        <p role="alert">暂时无法读取触发记录。</p>
        <button type="button" className="text-button" onClick={() => { setResult('loading'); setAttempt((value) => value + 1); }}>重试读取触发记录</button>
      </> : result.length === 0 ? <p>尚无触发记录。</p> : <>
        <ol aria-label="触发记录" tabIndex={expanded ? 0 : undefined}>
          {(expanded ? result : result.slice(0, initialRunLimit)).map((run, index) => {
            const scheduled = run.key.startsWith('at:') ? Date.parse(run.key.slice(3)) : NaN;
            const at = Number.isFinite(scheduled) ? scheduled : run.createdAt;
            return <li key={run.id} ref={index === initialRunLimit ? firstRevealed : undefined} tabIndex={index === initialRunLimit ? -1 : undefined}>
              <time dateTime={new Date(at).toISOString()}>{dateTime.format(at)}</time>
              <span>{RUN_STATUS[run.status]}</span>
            </li>;
          })}
        </ol>
        {!expanded && result.length > initialRunLimit && <button type="button" className="text-button" onClick={() => setExpanded(true)}>查看更早的触发记录</button>}
      </>}
  </section>;
}

function GoalDetails({ detail, state, client, onChat, onFiles }: {
  detail: DevelopmentDetail; state: ViewState; client: TrialClient; onChat: (id: string, taskId: string) => void; onFiles: () => void;
}) {
  const { task, instructions, artifacts, events, decisions, trials } = detail;
  const [text, setText] = React.useState('');
  const [interrupt, setInterrupt] = React.useState(false);
  const [target, setTarget] = React.useState(task.target);
  const [evidenceOpen, setEvidenceOpen] = React.useState(false);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const zone = state.timetable?.timeZone || 'Asia/Shanghai';
  const formatTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: zone });
  const trialLink = React.useRef<HTMLAnchorElement>(null);
  const actionNotice = React.useRef<HTMLParagraphElement>(null);
  const instruction = React.useRef<HTMLTextAreaElement>(null);
  const [announcement, setAnnouncement] = React.useState('');
  const evidence = artifacts.find((item) => item.version === task.artifactVersion);
  const trial = trials.find((item) => item.version === task.artifactVersion && item.targetRevision === task.targetRevision);
  const originals = trial ? state.files.filter((file) => file.taskId === task.id && file.sourceVersion === trial.version) : [];
  const busy = Boolean(state.mutating) || state.connection !== 'ready';
  const canWrite = state.session?.kind !== 'temporary' && Boolean(state.session);
  const ready = Boolean(evidence?.passed && ['awaiting_acceptance', 'confirmed'].includes(task.status));
  const needsInput = ['waiting_user', 'needs_redo'].includes(task.status);

  React.useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);

  async function prepareTrial() {
    if (await client.decideDevelopment(task, 'deliver_trial')) {
      setAnnouncement('这一版已可试用。');
      if (trialLink.current) trialLink.current.focus({ preventScroll: true });
      else actionNotice.current?.focus({ preventScroll: true });
    }
  }
  async function decide(decision: 'accept' | 'redo') {
    if (await client.decideDevelopment(task, decision)) {
      setAnnouncement(decision === 'accept' ? '已确认当前版本。' : '已记录修改决定，可以补充要求。');
      heading.current?.focus({ preventScroll: true });
    }
  }

  return <article className={`development-card goal-detail status-${task.status}`} data-development-task={task.id}>
    <div className="development-card-heading">
      <h2 ref={heading} tabIndex={-1}>{task.title}</h2>
      <span className={`development-status ${task.status}`}>{DEVELOPMENT_STATUS[task.status]}</span>
    </div>
    <GoalSummary detail={detail} />
    {task.blocker && <p className="development-blocker" role="status">{task.blocker}</p>}

    {ready && <section className="development-delivery" aria-label="当前版本的试用与文件">
      <h3>{trial ? '当前版本可试用' : '试用与验收'}</h3>
      {trial ? <div className="inline-actions">
        <a ref={trialLink} className="button-primary" data-development-trial href={trial.trialUrl} target="_blank" rel="noreferrer">打开这一版试用</a>
        <a className="text-button" data-development-download href={trial.trialUrl.replace('/trial?', '/page-file?')} download>下载同版页面</a>
      </div> : <button className="button-primary" disabled={busy || !canWrite} onClick={() => { void prepareTrial(); }}>准备这一版试用</button>}
      {task.status === 'awaiting_acceptance' && <div className="development-acceptance">
        <p>确认只适用于当前版本。</p>
        <div className="inline-actions">
          <button className="button-primary" disabled={busy || !canWrite} onClick={() => { void decide('accept'); }}>我确认这一版结果</button>
          <button className="button-secondary" disabled={busy || !canWrite} onClick={() => { void decide('redo'); }}>还需要修改</button>
        </div>
      </div>}
    </section>}
    <p ref={actionNotice} className={announcement ? 'goal-feedback' : 'sr-only'} role="status" tabIndex={-1}>{announcement}</p>
    {!canWrite && task.status !== 'stopped' && <p className="source-note">回到普通对话后可操作此目标。</p>}

    {needsInput && <div className="goal-continue inline-actions">
      <button className="button-primary" disabled={busy || !canWrite} onClick={() => instruction.current?.focus()}>补充要求</button>
      {task.status === 'waiting_user' && <button className="button-secondary" disabled={busy || !canWrite} onClick={() => { void client.recoverDevelopment(task); }}>核对原会话与文件</button>}
    </div>}
    <button className="text-button goal-source" onClick={() => onChat(task.sessionId, task.id)}>回原对话追问 ›</button>

    {task.status !== 'stopped' && <form className="development-instruction" onSubmit={async (event) => {
      event.preventDefault();
      if (await client.instructDevelopment(task, text, interrupt)) { setText(''); setInterrupt(false); instruction.current?.focus(); }
    }}>
      <label htmlFor={`development-note-${task.id}`}>继续交代一点要求</label>
      <textarea ref={instruction} id={`development-note-${task.id}`} maxLength={1000} rows={2} value={text}
        placeholder="补充要做的事或修改要求" onChange={(event) => setText(event.currentTarget.value)} disabled={!canWrite} />
      <div className="inline-actions">
        <label className="development-interrupt"><input type="checkbox" checked={interrupt} onChange={(event) => setInterrupt(event.currentTarget.checked)} />先停下当前轮，再处理</label>
        <button className="button-secondary" disabled={busy || !canWrite || !text.trim()}>记录并转达</button>
      </div>
    </form>}

    <details className="development-evidence" onToggle={(event) => setEvidenceOpen(event.currentTarget.open)}>
      <summary>活动与送达记录</summary>
      <ol className="development-timeline">{events.map((event, index) => <li key={`${event.at}-${index}`}>
        <span /><time dateTime={new Date(event.at).toISOString()}>{formatTime.format(event.at)}</time>{event.message}
      </li>)}</ol>
      <ol className="development-instructions">{instructions.map((item) => <li key={item.id}>
        <strong>要求 {item.revision} · {INSTRUCTION_STATUS[item.status]}</strong><p>{item.text}</p>
        <small>{item.delivery === 'same_turn' ? '当前轮接收' : item.delivery === 'after_interrupt' ? '中断后沿原会话接收' : item.delivery === 'next_turn' ? '原会话下一轮接收' : '接收轮次尚未确认'}{item.deliveredTurnId && ` · 轮次 ${short(item.deliveredTurnId)}`}</small>
      </li>)}</ol>
      {evidenceOpen && <GoalRunHistory client={client} taskId={task.id} timeZone={zone} />}
    </details>
    {evidence && <details className="development-checks">
      <summary>实际检查 · {evidence.checks.filter((check) => check.passed).length} / {evidence.checks.length} 项通过</summary>
      <ul>{evidence.checks.map((check) => <li key={check.name} className={check.passed ? 'passed' : 'failed'}>
        <span aria-label={check.passed ? '通过' : '未通过'}>{check.passed ? '✓' : '!'}</span><div><strong>{check.name}</strong><p>{check.detail}</p></div>
      </li>)}</ul>
      <p className="source-note">检查读取了实际交付文件。</p>
    </details>}
    {trial && ready && <details className="task-originals">
      <summary>同版文件与导出</summary>
      <FileCards files={originals} client={client} />
      <div className="inline-actions">
        <a className="text-button" href={trial.downloadUrl} download>下载文件与检查记录</a>
        {originals.length > 0
          ? <button className="text-button" disabled={busy || !canWrite} onClick={() => { void client.exportSelection({ kind: 'project', taskId: task.id }); }}>导出这个项目 ›</button>
          : <button className="text-button" disabled={busy || !canWrite} onClick={() => { void prepareTrial(); }}>准备原件和导出</button>}
        <button className="text-button" onClick={onFiles}>查看已生成的下载</button>
      </div>
    </details>}
    <details className="development-footer">
      <summary>版本与目标管理</summary>
      <p className="development-meta">要求版本 {task.instructionVersion} · {task.target}{task.artifactVersion && ` · 产物 ${short(task.artifactVersion)}`}</p>
      <p className="source-note">原会话：{task.threadId || '等待启动'}<br />工作目录：{task.workspace}</p>
      {decisions.length > 0 && <div className="development-history"><h3>历史决定</h3>{decisions.map((decision) => <p key={decision.id}>
        {decision.decision === 'accept' ? '已确认' : '要求修改'} · 产物 {short(decision.artifactVersion)}{decision.artifactVersion === task.artifactVersion && decision.targetRevision === task.targetRevision ? ' · 当前版本' : ' · 旧版本或旧目标'}
      </p>)}</div>}
      {artifacts.map((artifact) => <p className="source-note" key={artifact.version}>
        产物 {short(artifact.version)} · {artifact.passed ? '检查通过' : '检查未通过'} · {artifact.files.map((file) => `${file.path} (${short(file.sha256)})`).join('、')}
      </p>)}
      {task.status !== 'stopped' && <><form onSubmit={(event) => { event.preventDefault(); void client.targetDevelopment(task, target); }}>
        <label htmlFor={`development-target-${task.id}`}>本地试用目标说明</label>
        <div className="inline-actions"><input id={`development-target-${task.id}`} value={target} maxLength={80} onChange={(event) => setTarget(event.currentTarget.value)} />
          <button className="button-secondary" disabled={busy || !canWrite || !target.trim() || target === task.target}>更新试用目标</button>
        </div>
        <p className="source-note">更新目标后，当前结果需重新检查和确认。</p>
      </form><div className="inline-actions">
        {!needsInput && <button className="text-button" disabled={busy || !canWrite} onClick={() => { void client.recoverDevelopment(task); }}>核对原会话与现有文件</button>}
        <button className="text-button" disabled={busy || !canWrite} onClick={() => { void client.stopDevelopment(task); }}>停止跟进这项任务</button>
      </div></>}
    </details>
  </article>;
}

export function DevelopmentView({ state, client, selected, onSelect, onBack, onChat, onFiles }: {
  state: ViewState; client: TrialClient; selected: string | null; onSelect: (id: string) => void; onBack: () => void;
  onChat: (id: string, taskId: string) => void; onFiles: () => void;
}) {
  const tasks = state.development?.tasks ?? [];
  const disabled = Boolean(state.mutating) || state.connection !== 'ready' || !state.session || state.session.kind === 'temporary';
  const detail = tasks.find(({ task }) => task.id === selected);
  const open = tasks.filter(({ task }) => !['confirmed', 'stopped'].includes(task.status));
  const archived = tasks.filter(({ task }) => ['confirmed', 'stopped'].includes(task.status));

  function renderGoal({ task, ...data }: DevelopmentDetail) {
    return <li key={task.id} className="goal-row" data-goal-id={task.id}>
      <div className="goal-row-title"><h3><button className="goal-open" onClick={() => onSelect(task.id)}>{task.title}</button></h3>
        <span className={`development-status ${task.status}`}>{DEVELOPMENT_STATUS[task.status]}</span></div>
      <GoalSummary detail={{ task, ...data }} />
      {tasks.filter((entry) => entry.task.title === task.title).length > 1 &&
        <p className="goal-context">{state.sessions.find((entry) => entry.id === task.sessionId)?.title || '原对话'} · {new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: state.timetable?.timeZone || 'Asia/Shanghai' }).format(task.createdAt)}</p>}
    </li>;
  }

  return <div className="view-content followup-view development-view">
    {state.errors.development && <div className="section-error" role="alert">{state.errors.development}</div>}
    {selected ? <>
      <button className="text-button goal-back" onClick={onBack}>‹ 全部目标</button>
      {detail ? <GoalDetails key={detail.task.id} detail={detail} state={state} client={client} onChat={onChat} onFiles={onFiles} />
        : !state.errors.development && <p role="status">{state.development ? '这项目标暂时不可用。' : '正在打开目标…'}</p>}
    </> : <>
      {open.length > 0 && <section className="goal-list" aria-label="正在跟进"><h2>正在跟进</h2><ul>{open.map(renderGoal)}</ul></section>}
      {archived.length > 0 && <details className="goal-list goal-archive"><summary>已结束 · {archived.length}</summary><ul>{archived.map(renderGoal)}</ul></details>}
      {!state.development && !state.errors.development && <p role="status">正在读取目标…</p>}
      {state.development && !tasks.length && <div className="goal-empty"><h2>还没有跟进中的目标</h2><p>在对话里交代要跟进的事，进展会显示在这里。</p></div>}
      <details className="development-start">
        <summary>试用示例</summary>
        {state.session?.kind === 'temporary' && <p className="missing-text">请回到普通对话，再交代需要长期跟进的任务。</p>}
        <div className="inline-actions">
          <button className="button-secondary" disabled={disabled} onClick={() => { void client.createDevelopment(); }}>交办一个虚构清单</button>
          <button className="text-button" disabled={disabled} onClick={() => { void client.createDevelopment(true); }}>演练产物返工</button>
          <button className="text-button" disabled={disabled} onClick={() => { void client.prepareExistingDevelopment(); }}>准备独立任务示例</button>
        </div>
      </details>
      {state.existingDevelopment && <section className="development-existing" aria-label="接手演练">
        <h2>接手已有任务</h2><p className="source-note">原会话：{state.existingDevelopment.threadId} · {state.existingDevelopment.workspace}</p>
        <button className="button-primary" disabled={disabled} onClick={() => { void client.adoptDevelopment(); }}>接手这个原会话</button>
      </section>}
    </>}
  </div>;
}
