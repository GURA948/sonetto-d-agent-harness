import * as React from 'react';
import type { TrialClient, ViewState } from './client.js';
import type { ImportMetadata } from '../src/timetable-import.js';
import type { ClassroomReminder } from '../src/reminder-rules.js';

export const DELIVERY_LABELS: Record<string, string> = { pending: '待发送', attempting: '正在尝试', accepted: '模拟通道已受理，等设备确认', device_confirmed: '模拟设备已确认', read: '用户已读', expired: '已过时，保留记录', cancelled: '已取消后续投递' };
const conditionLabel = (value: string) => value === 'next_class' ? '该楼下一节未结束课程' : '该楼当天未结束课程';
function initialMeta(date: string): ImportMetadata {
  const start = new Date(`${date}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() || 7) - 1));
  const termStart = start.toISOString().slice(0, 10);
  start.setUTCDate(start.getUTCDate() + 27);
  return { synthetic: true, label: '虚构校园课表', termStart, weekCount: 4, validFrom: termStart, validUntil: start.toISOString().slice(0, 10) };
}

function ImportPanel({ state, client }: { state: ViewState; client: TrialClient }) {
  const [metadata, setMetadata] = React.useState(() => initialMeta(state.timetable?.date || new Date().toISOString().slice(0, 10)));
  const [content, setContent] = React.useState(''), [filename, setFilename] = React.useState('合成课程.csv');
  const [fileError, setFileError] = React.useState('');
  const fileRead = React.useRef(0);
  const [sheets, setSheets] = React.useState<{ name: string; content: string }[]>([]);
  const [sheet, setSheet] = React.useState('');
  React.useEffect(() => () => { ++fileRead.current; client.clearImportPreview(); }, [client]);
  const preview = state.importPreview, busy = Boolean(state.mutating), temporary = state.session?.kind === 'temporary';
  const change = (patch: Partial<ImportMetadata>) => { setMetadata((old) => ({ ...old, ...patch })); client.clearImportPreview(); };
  const sample = () => {
    ++fileRead.current; setSheets([]); setSheet('');
    const day = new Date(`${state.timetable?.date || new Date().toISOString().slice(0, 10)}T12:00:00Z`).getUTCDay() || 7;
    setContent(`课程编号,课程,星期,周次,节次,开始,结束,教学楼,教室\nfiction-a,虚构纸桥设计,${day},1-4,1-2,08:00,09:40,虚构星河楼,A-103\nfiction-b,虚构色彩实验,${day},1-4,3-4,10:00,11:40,虚构星河楼,\n`);
    setFilename('合成课程.csv'); setFileError(''); client.clearImportPreview();
  };
  return <section className="campus-section"><div className="section-heading"><h2>把课表校对好</h2><span className="quiet">预览 → 校对 → 生效</span></div><p className="body-muted">支持 UTF-8 CSV 或旧版 XLS 九列明细表，只用虚构课程。XLS 需手动选择工作表；不支持网格课表、截图 OCR 或 XLSX。公式只读取缓存值，不计算，请逐项校对。</p>
    <form className="life-form import-form" onSubmit={(event) => { event.preventDefault(); void client.previewImport(filename, content, metadata); }}>
      <div className="inline-actions"><label className="file-picker">选择 CSV / XLS 文件<input aria-label="选择合成课表 CSV" type="file" accept=".csv,.xls,text/csv,application/vnd.ms-excel" onChange={async (event) => {
        const serial = ++fileRead.current, file = event.currentTarget.files?.[0];
        client.clearImportPreview(); setContent(''); setSheets([]); setSheet(''); setFileError(''); if (!file) return;
        if (/\.xls$/i.test(file.name)) {
          if (file.size > 524288) { setFileError('XLS 不得超过 512 KiB。'); return; }
          setFileError('正在读取 XLS…');
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            if (serial !== fileRead.current) return;
            let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
            const result = await client.extractXls(file.name, btoa(binary));
            if (serial !== fileRead.current) return;
            setFilename(file.name + '.csv'); setSheets(result.sheets); setFileError('');
          } catch { if (serial === fileRead.current) setFileError('XLS 无法读取：请使用未加密的九列明细表，最多 16 个工作表、每表 200 门课；也可另存 CSV。'); }
          return;
        }
        if (!/\.csv$/i.test(file.name) || file.size > 196608) { setFileError('请选择不超过 192 KiB 的 UTF-8 CSV 文件。'); setContent(''); return; }
        try { const text = await file.text(); if (serial !== fileRead.current) return; setFilename(file.name); setContent(text); setFileError(''); }
        catch { if (serial === fileRead.current) setFileError('这份文件暂时读不开，请重新选择。'); }
      }} /></label><button type="button" className="text-button" onClick={sample} disabled={busy}>使用虚构示例</button></div>
      {sheets.length > 0 && <label>选择要校对的工作表<select aria-label="选择 XLS 工作表" value={sheet} onChange={(event) => { setSheet(event.currentTarget.value); setContent(sheets[Number(event.currentTarget.value)]?.content ?? ''); client.clearImportPreview(); }}><option value="" disabled>请明确选择一个工作表</option>{sheets.map((row, i) => <option key={i} value={i}>{row.name}</option>)}</select></label>}
      {fileError && <p className="section-error" role="alert">{fileError}</p>}
      {content && <><p className="source-note">{filename} · 可以在下面校对原表，修改后须重新预览。</p><label htmlFor="csv-content">CSV 明细</label><textarea id="csv-content" rows={5} value={content} maxLength={196608} onChange={(event) => { setContent(event.currentTarget.value); client.clearImportPreview(); }} /></>}
      <div className="campus-fields"><label>课表名称<input value={metadata.label} maxLength={120} onChange={(event) => change({ label: event.currentTarget.value })} /></label><label>学期第一周的周一<input type="date" value={metadata.termStart} onChange={(event) => change({ termStart: event.currentTarget.value })} /></label><label>教学周数<input type="number" min="1" max="53" value={metadata.weekCount} onChange={(event) => change({ weekCount: Number(event.currentTarget.value) })} /></label><label>生效日期<input type="date" value={metadata.validFrom} onChange={(event) => change({ validFrom: event.currentTarget.value })} /></label><label>有效至<input type="date" value={metadata.validUntil} onChange={(event) => change({ validUntil: event.currentTarget.value })} /></label></div>
      <button className="button-secondary preview-import" disabled={!content.trim() || busy || temporary || state.connection !== 'ready'}>{busy && state.mutating === 'import-preview' ? '正在整理…' : '预览并校对'}</button>
      {temporary && <p className="source-note">请回到普通对话，再导入要长期使用的课表。</p>}
    </form>
    {preview && <article className="import-preview" aria-label="课表导入预览"><span className="item-caption">{preview.confirmedAt !== null ? '已校对生效' : '尚未生效'}</span><h3>{preview.metadata.label}</h3><p className="source-note">{preview.metadata.validFrom} 至 {preview.metadata.validUntil} · 第 1 周始于 {preview.metadata.termStart}</p>
      {preview.errors.length > 0 && <ul className="import-errors" role="alert">{preview.errors.map((error, index) => <li key={index}>第 {error.row} 行 · {error.column}：{error.message}</li>)}</ul>}
      {preview.rows.map((row) => <div className="import-course" key={row.id}><span className="item-caption">第 {row.row} 行 · 星期{row.weekday} · 第 {row.weeks.join('、')} 周</span><h4>{row.name}</h4><p>{row.start}–{row.end} · 第 {row.periods.join('、')} 节</p><p>{row.building} · {row.classroom || '教室缺项，提醒时会说明'}</p></div>)}
      {preview.warnings.map((warning) => <p className="missing-text" key={warning.row}>第 {warning.row} 行：{warning.message}</p>)}
      <p className="source-note">确认后，今天的查询与新提醒使用这份课表；已有早报仍保留当时版本。</p>
      <button className="button-primary confirm-import" disabled={!preview.canConfirm || preview.confirmedAt !== null || busy || temporary || !state.session || state.connection !== 'ready'} onClick={() => { void client.confirmImport(); }}>{preview.confirmedAt !== null ? '这一版已生效' : '已校对，确认生效'}</button>
      {temporary && <p className="source-note">请回到普通对话再确认长期使用的课表。</p>}
    </article>}
    <details className="campus-history"><summary>已确认版本 · {state.imports?.versions.length ?? 0}</summary>{state.imports?.versions.map((row) => <p key={row.id}><strong>{row.metadata.label}{state.imports?.currentVersion === row.version ? ' · 当前使用' : ' · 历史版本'}</strong><br />{row.metadata.validFrom} 至 {row.metadata.validUntil} · {row.courseCount} 门课<br /><span className="source-note">版本 {row.version} · {row.confirmedAt === null ? '' : new Date(row.confirmedAt).toLocaleString('zh-CN', { timeZone: state.timetable?.timeZone || 'Asia/Shanghai' })}</span></p>)}</details>
  </section>;
}

function ReminderPanel({ state, client, onChat }: { state: ViewState; client: TrialClient; onChat: () => void }) {
  const [building, setBuilding] = React.useState('虚构星河楼'), [condition, setCondition] = React.useState<'next_class' | 'all_today'>('next_class');
  const [target, setTarget] = React.useState<ClassroomReminder | undefined>();
  const busy = Boolean(state.mutating) || state.connection !== 'ready', temporary = state.session?.kind === 'temporary';
  const proposals = state.reminderProposals.filter((row) => !row.acceptedId);
  return <section className="campus-section"><div className="section-heading"><h2>到楼时，知道去哪里</h2><span className="quiet">只在你同意后启用</span></div><p className="body-muted">也可以在对话里发送「/remind 虚构星河楼」，核对方案后发送「/remind agree」。</p>
    {temporary ? <p className="privacy-banner">请回到普通对话再安排长期提醒。</p> : <form className="life-form reminder-form" onSubmit={async (event) => { event.preventDefault(); if (await client.proposeReminder(building, condition, target)) setTarget(undefined); }}><label htmlFor="reminder-building">{target ? `修改已有提醒（原来：${target.building}，${conditionLabel(target.condition)}）` : '要提醒的教学楼'}</label><input id="reminder-building" value={building} maxLength={80} onChange={(event) => setBuilding(event.currentTarget.value)} /><label htmlFor="reminder-condition">适用课程</label><select id="reminder-condition" value={condition} onChange={(event) => setCondition(event.currentTarget.value as typeof condition)}><option value="next_class">该楼下一节未结束课程</option><option value="all_today">该楼当天未结束课程</option></select><div className="inline-actions">{target && <button type="button" className="text-button" onClick={() => setTarget(undefined)}>不修改了</button>}<button className="button-secondary" disabled={busy || !building.trim() || !state.session}>{target ? '预览修改方案' : '拟好提醒方案'}</button></div></form>}
    {proposals.map((proposal) => { const old = state.reminders.find((row) => row.id === proposal.targetId); return <article className="reminder-proposal" key={proposal.id} data-reminder-proposal={proposal.id}><span className="item-caption">等你确认 · {proposal.action === 'create' ? '新提醒尚未启用' : proposal.action === 'cancel' ? '停用方案尚未生效' : '原安排尚未改变'}</span>{old && <p className="body-muted">原安排：{old.building} · {conditionLabel(old.condition)}</p>}<h3>{proposal.action === 'cancel' ? '停用' : '到'}{proposal.conditions.building}{proposal.action === 'cancel' ? '的提醒' : '，提醒教室'}</h3><p>{conditionLabel(proposal.conditions.condition)} · 以已校对的当天课表为准</p><div className="inline-actions"><button className="button-primary" disabled={busy || temporary} onClick={() => { void client.agreeReminder(proposal); }}>{proposal.action === 'cancel' ? '确认停用' : proposal.action === 'update' ? '同意这次修改' : '同意启用提醒'}</button><button className="text-button" onClick={async () => { await client.openSession(proposal.sessionId); onChat(); }}>查看来源对话</button></div></article>; })}
    {state.reminders.map((row) => <article className="reminder-row" key={row.id} data-reminder-id={row.id}><div className="section-heading"><h3>{row.building}</h3><span className={`status-tag ${row.enabled ? '' : 'muted'}`}>{row.enabled ? '已启用' : '已停用'}</span></div><p>{conditionLabel(row.condition)}{row.courseIds.length ? ` · 仅 ${row.courseIds.join('、')}` : ''}</p><div className="inline-actions"><button className="text-button" disabled={busy || temporary} onClick={() => { setTarget(row); setBuilding(row.building); setCondition(row.condition); }}>修改条件…</button>{row.enabled && <button className="text-button" disabled={busy || temporary} onClick={() => { void client.proposeReminder(row.building, row.condition, row, true); }}>停用…</button>}<button className="text-button" onClick={async () => { await client.openSession(row.sessionId); onChat(); }}>来源对话</button></div></article>)}
    {!state.reminders.length && !proposals.length && <p className="soft-empty">还没有启用提醒。确认后，再为模拟设备同步今日规则。</p>}
  </section>;
}

function SimulationPanel({ state, client }: { state: ViewState; client: TrialClient }) {
  const simulation = state.simulation;
  const [building, setBuilding] = React.useState('虚构星河楼');
  return <section className="campus-section simulation-panel"><div className="section-heading"><h2>模拟设备</h2><span className="status-tag">{simulation.online ? '连接可用' : '已模拟断网'}</span></div><p className="body-muted">先同步今天的规则，再模拟断网与到楼。这里在当前页面本地计算，不调用真实定位、通知或手机服务。</p><div className="inline-actions"><button className="button-secondary cache-rules" disabled={!simulation.online || Boolean(state.mutating)} onClick={() => { void client.cacheRules(); }}>同步今日规则</button><button className="text-button simulation-toggle" aria-pressed={!simulation.online} onClick={() => client.simulationConnection(!simulation.online)}>{simulation.online ? '模拟断网' : '恢复连接'}</button></div>
    {simulation.bundle && <p className={`source-note ${simulation.bundle.status === 'missing' ? 'missing-text' : ''}`}>{simulation.bundle.date} · {simulation.bundle.message}<br />{simulation.bundle.reminders.filter((row) => row.enabled).length} 项提醒 · {simulation.bundle.lessons.length} 门课程 · {simulation.bundle.timeZone}</p>}
    <div className="life-form simulated-arrival"><label htmlFor="sim-building">模拟到达的教学楼</label><div className="inline-actions"><input id="sim-building" value={building} onChange={(event) => setBuilding(event.currentTarget.value)} maxLength={80} /><button className="button-secondary simulate-arrive" disabled={!simulation.bundle || !building.trim()} onClick={() => client.simulateArrival(building)}>模拟到楼</button></div></div>
    <p className="source-note">待同步到楼事件：{simulation.pendingCount}。相同规则下，同一天同一节课只留一条；跨日或课程已结束时不触发。</p><button className="button-primary simulation-sync" disabled={!simulation.online || Boolean(state.mutating)} onClick={() => { void client.syncSimulation(); }}>同步事件与设备回执</button>
    <div className="simulated-notifications" aria-live="polite">{simulation.notifications.map((row) => <article key={row.stableKey}><span className="item-caption">{row.mode === 'in_app' ? '静默 · 仅留在页面' : '模拟设备提醒'}</span><p>{row.text}</p></article>)}</div>
  </section>;
}

function DeliveryPanel({ state, client }: { state: ViewState; client: TrialClient }) {
  const [start, setStart] = React.useState('22:00'), [end, setEnd] = React.useState('07:00');
  return <section className="campus-section"><div className="section-heading"><h2>消息走到哪一步</h2><span className="quiet">仅模拟通道</span></div><p className="body-muted">每一步按实际回执显示。通道受理后仍需设备确认，已读由你单独标记。</p>
    <details className="quiet-editor"><summary>{state.quiet?.enabled ? `已设置静默 ${state.quiet.start}–${state.quiet.end}` : '静默默认关闭 · 按需设置'}</summary><form className="life-form" onSubmit={(event) => { event.preventDefault(); void client.setQuiet(true, start, end); }}><div className="inline-actions"><label>开始<input aria-label="静默开始时间" type="time" value={start} onChange={(event) => setStart(event.currentTarget.value)} /></label><label>结束<input aria-label="静默结束时间" type="time" value={end} onChange={(event) => setEnd(event.currentTarget.value)} /></label><button className="button-secondary" disabled={Boolean(state.mutating) || state.session?.kind === 'temporary'}>确认设置</button>{state.quiet?.enabled && <button type="button" className="text-button" disabled={Boolean(state.mutating)} onClick={() => { void client.setQuiet(false, '', ''); }}>取消静默</button>}</div></form><p className="source-note">普通教室提醒静默时只留在页面，早报照常。模拟设备须重新同步规则后使用新时段。</p></details>
    <div className="delivery-list">{state.deliveries.map((row) => <article className="delivery-card" key={row.id} data-delivery-id={row.id}><div className="section-heading"><h3>{row.message.title}</h3><span className="status-tag">{DELIVERY_LABELS[row.status]}</span></div><p className="source-note">{row.message.date} · {row.deviceId} · 尝试 {row.attempts} 次{row.mode === 'in_app' ? ' · 静默留在页面' : ''}</p><details><summary>查看消息与经过</summary><p className="delivery-message">{row.message.text}</p><p className="source-note">{row.acceptedAt !== null ? '已有通道受理记录' : '暂无通道受理记录'} · {row.confirmedAt !== null ? '设备已确认' : '设备尚未确认'} · {row.readAt !== null ? '已读' : '尚未标记已读'}</p>{row.history.map((attempt) => <p className="source-note" key={String(attempt.id)}>第 {row.history.indexOf(attempt) + 1} 次：{({ started: '已开始', failed: '失败，等待重试', accepted: '通道受理', interrupted: '中断后恢复' } as Record<string, string>)[String(attempt.status)] || '待核对'}</p>)}</details>{['accepted', 'device_confirmed'].includes(row.status) && <button className="text-button mark-delivery-read" disabled={Boolean(state.mutating)} onClick={() => { void client.readDelivery(row.id, row.deviceId); }}>我已阅读这条消息</button>}</article>)}</div>
    {!state.deliveries.length && <p className="soft-empty">提醒产生后，会在这里留下消息和每次投递的状态。</p>}
  </section>;
}

export function CampusView({ state, client, onChat }: { state: ViewState; client: TrialClient; onChat: () => void }) {
  const [tab, setTab] = React.useState<'import' | 'reminders' | 'delivery'>('import');
  const tabs = [{ id: 'import', label: '课表导入' }, { id: 'reminders', label: '到楼提醒' }, { id: 'delivery', label: '投递状态' }] as const;
  return <div className="view-content campus-view">
    <div className="view-intro"><span className="section-kicker">安排妥当，走得从容</span><h1>课程与提醒</h1><p>课表先校对，提醒经你同意，再为模拟设备准备。</p></div>
    <div className="campus-tabs" role="tablist" aria-label="课程与提醒" onKeyDown={(event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const current = tabs.findIndex((item) => item.id === tab);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      setTab(tabs[next]!.id); event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    }}>{tabs.map((item) => <button key={item.id} id={`campus-tab-${item.id}`} role="tab" tabIndex={tab === item.id ? 0 : -1} aria-selected={tab === item.id} aria-controls="campus-panel" onClick={() => setTab(item.id)}>{item.label}</button>)}</div>
    {state.errors.campus && <p className="section-error" role="alert">{state.errors.campus}</p>}
    <div id="campus-panel" role="tabpanel" aria-labelledby={`campus-tab-${tab}`} key={tab}>{tab === 'import' ? <ImportPanel state={state} client={client} /> : tab === 'reminders' ? <><ReminderPanel state={state} client={client} onChat={onChat} /><SimulationPanel state={state} client={client} /></> : <DeliveryPanel state={state} client={client} />}</div>
  </div>;
}
