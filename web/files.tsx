import * as React from 'react';
import type { TrialClient, ViewState } from './client.js';
import type { DeliveredFile } from '../src/files.js';
import { PdfPreview } from './pdf.js';

export function FileCards({ files, client }: { files: DeliveredFile[]; client: TrialClient }) {
  if (!files.length) return null;
  return <div className="file-grid">{files.map((file) => <article className="file-card" key={file.id} data-file-id={file.id}>
    <span className={`file-type file-${file.kind}`}>{file.kind === 'text' ? '文稿' : file.kind.toUpperCase()}</span><div><strong>{file.name}</strong><small>{(file.size / 1024).toFixed(1)} KB</small></div>
    <button type="button" className="text-button" aria-label={`预览 ${file.name}`} onClick={(event) => {
      const trigger = event.currentTarget;
      trigger.focus({ preventScroll: true });
      void client.previewFile(file, () => trigger.isConnected && !trigger.closest('[hidden]'));
    }}>打开预览 ›</button>
  </article>)}</div>;
}

export function FilePreview({ state, client }: { state: ViewState; client: TrialClient }) {
  const preview = state.preview;
  return preview ? <PreviewDialog key={preview.file.version + preview.file.id} preview={preview} onClose={client.closePreview} /> : null;
}

function PreviewDialog({ preview, onClose }: { preview: NonNullable<ViewState['preview']>; onClose: () => void }) {
  const { file, content } = preview;
  const dialog = React.useRef<HTMLDialogElement>(null);
  const close = React.useRef<HTMLButtonElement>(null);
  const [failed, setFailed] = React.useState(false);
  React.useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = dialog.current;
    if (typeof element?.showModal === 'function') element.showModal();
    else element?.setAttribute('open', '');
    close.current?.focus();
    return () => {
      if (typeof element?.close === 'function' && element.open) element.close();
      if (previous?.isConnected && !previous.closest('[hidden]')) previous.focus({ preventScroll: true });
    };
  }, []);

  return <dialog className="file-dialog" aria-modal="true" aria-labelledby="file-preview-title" ref={dialog}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
    }}
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      if (event.key !== 'Tab') return;
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], summary, [tabindex="0"]'))
        .filter((item) => item.getClientRects().length);
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }}>
    <header><div><span className="file-format">{file.kind.toUpperCase()}</span><h2 id="file-preview-title">{file.name}</h2></div>
      <button className="icon-button" aria-label="关闭文件预览" onClick={onClose} ref={close}>×</button>
    </header>
    <div className="file-preview-body">
      {content.mode === 'native' && file.kind === 'pdf'
        ? <PdfPreview url={preview.contentUrl} name={file.name} />
        : <p className="body-muted" role={failed || content.mode === 'unavailable' ? 'status' : undefined}>
          {failed ? '这份图片暂时无法预览。仍可以下载同版原件。' : content.message}
        </p>}
      {!failed && content.mode === 'native' && file.kind !== 'pdf' && <img src={preview.contentUrl} alt={`${file.name} 的预览`} onError={() => setFailed(true)} />}
      {content.mode === 'document' && <div className="document-preview">{content.paragraphs?.map((text, i) => <p key={i}>{text}</p>)}</div>}
      {content.mode === 'table' && content.sheets?.map((sheet, i) => <section key={i}><h3>{sheet.name}</h3><div className="sheet-scroll" tabIndex={0} aria-label={`${sheet.name}表格，可横向滚动`}><table><tbody>{sheet.rows.map((row, j) => <tr key={j}>{row.map((cell, k) => j === 0 ? <th key={k} scope="col">{cell}</th> : <td key={k}>{cell}</td>)}</tr>)}</tbody></table></div></section>)}
      {content.mode === 'slides' && <ol className="slides-preview">{content.slides?.map((slide, i) => <li key={i}><span>第 {i + 1} 页</span>{slide.map((text, j) => <p key={j}>{text}</p>)}</li>)}</ol>}
    </div>
    <footer><a className="button-primary" href={preview.downloadUrl} download>下载原件</a></footer>
  </dialog>;
}

export function FilesView({ state, client }: { state: ViewState; client: TrialClient }) {
  const session = state.session, temporary = session?.kind === 'temporary', busy = Boolean(state.mutating) || state.connection !== 'ready' || state.syncStatus !== 'current';
  const [range, setRange] = React.useState<'all' | 'selected'>('all'), [selected, setSelected] = React.useState<Set<string>>(new Set()), [restore, setRestore] = React.useState<File | null>(null);
  React.useEffect(() => { setSelected(new Set()); setRange('all'); }, [session?.id]);
  const backupIssue = state.backupIssue;
  const backupHelp = backupIssue?.code === 'archive_too_large' ? '备份超过大小上限。检查工作区中的大文件后可手动重试。'
    : backupIssue?.code === 'backup_unsafe_file' ? '工作区含不能备份的文件，例如符号链接。检查后可手动重试。'
    : backupIssue?.code === 'connector_backup_unavailable' ? '此数据目录含受保护的连接会话历史。整套备份和恢复已暂停，原有资料保留。'
    : '服务会继续重试，也可手动生成完整备份。'
  const selectedTurns = session?.turns.filter((turn) => selected.has(turn.id)).map((turn) => turn.id) ?? [];
  const toggle = (id: string) => setSelected((old) => { const next = new Set(old); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  return <div className="view-content files-view">
    {state.errors.files && <p className="section-error" role="alert">{state.errors.files}</p>}
    <section className="portability-card"><div className="section-heading"><h2>这段对话的文件</h2><span className="quiet">{session?.title || '请选择对话'}</span></div>
      <details className="file-samples"><summary>试用文件预览</summary><div className="inline-actions"><button className="button-secondary" disabled={busy || !session || temporary} onClick={() => { void client.createSampleFiles(); }}>{state.mutating === 'sample-files' ? '正在准备…' : '准备五类虚构样例'}</button><label className="file-upload-label">选择虚构样例文件<input type="file" accept=".pdf,.docx,.xlsx,.png,.jpg,.jpeg,.pptx,.doc,.xls,.ppt,.txt,.md" disabled={busy || !session || temporary} onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void client.uploadSample(file); event.currentTarget.value = ''; }} /></label></div></details>
      {temporary ? <p className="source-note">临时聊天的资料仅供本次使用，不加入普通文件、导出和备份。</p> : <FileCards files={state.files.filter((file) => file.sessionId === session?.id)} client={client} />}
    </section>
    <section className="portability-card"><h2>导出这段对话</h2><p className="body-muted">导出后打开包里的 chat.html 就能阅读，文件引用会对应到包内原件。已删除或遗忘的内容不会带出。</p>
      <fieldset disabled={busy || !session || temporary}><legend>选择聊天范围</legend><label><input type="radio" name="export-range" checked={range === 'all'} onChange={() => setRange('all')} />整个「{session?.title || '当前对话'}」与已交付原件</label><label><input type="radio" name="export-range" checked={range === 'selected'} onChange={() => setRange('selected')} />只选几段交流与它们附带的原件</label>
        {range === 'selected' && <div className="export-turns">{session?.turns.map((turn) => <label key={turn.id}><input type="checkbox" checked={selected.has(turn.id)} onChange={() => toggle(turn.id)} /><span>{turn.message}</span></label>)}{session?.historyBefore && <button type="button" className="text-button" onClick={() => { void client.loadOlder(); }}>查看更早的交流再选</button>}</div>}
      </fieldset>
      <p className="source-note">{range === 'all' ? '范围为当前整个普通对话及其已交付文件。' : `已选 ${selectedTurns.length} 段交流，导出时附上这些交流的原件。`}</p>
      <button className="button-primary" disabled={busy || !session || temporary || range === 'selected' && !selectedTurns.length} onClick={() => { if (session) void client.exportSelection({ kind: 'conversation', sessionId: session.id, ...(range === 'selected' ? { turnIds: selectedTurns } : {}) }); }}>{state.mutating === 'export' ? '正在整理…' : '生成所选导出'}</button>
    </section>
    <section className="portability-card"><h2>整套备份</h2><p className="body-muted">包括普通聊天、记忆版本、文件、待办、提醒和开发任务。每天保留一份工作区快照，也可以现在生成新的备份。</p>      {backupIssue && <div className="backup-issue" role="status"><strong>{backupIssue.date} 的自动快照未完成</strong><p>{backupHelp}</p></div>}
<button className="button-primary" disabled={busy} onClick={() => { void client.createBackup(); }}>{state.mutating === 'backup' ? '正在打包与校验…' : backupIssue ? '手动重试备份' : '生成完整备份'}</button>
      {state.archives.length > 0 && <div className="archive-list" aria-label="已准备的导出与备份">{state.archives.map((archive) => <article key={archive.id} data-archive-id={archive.id}><div><strong>{archive.kind === 'backup' ? archive.dailyDate ? '每日工作区快照' : '完整恢复备份' : '所选聊天与原件'}</strong><small>{new Date(archive.createdAt).toLocaleString('zh-CN')} · {String(archive.details.files ?? 0)} 份原件</small>{!archive.available && <small>资料或权限已有更新，请重新生成后下载。</small>}</div>{archive.available && <a className="text-button" href={archive.downloadUrl} download>下载 ZIP ↓</a>}</article>)}</div>}
      <p className="source-note">下载进度可在浏览器的下载列表查看。备份会排除临时聊天、登录凭据和已遗忘内容。</p>
    </section>
    <section className="portability-card"><h2>从备份恢复资料</h2><p className="body-muted">选择本项目生成的备份。先核对完整性，再恢复到独立测试目录；你正在使用的资料会完整保留。</p><label className="file-upload-label">选择恢复包<input type="file" accept=".zip,application/zip" disabled={busy} onChange={(event) => setRestore(event.currentTarget.files?.[0] ?? null)} /></label>{restore && <p className="source-note">已选：{restore.name} · {(restore.size / 1024).toFixed(1)} KB</p>}<button className="button-secondary" disabled={busy || !restore} onClick={() => { if (restore) void client.restoreBackup(restore); }}>{state.mutating === 'restore' ? '正在校验与恢复…' : '检查并恢复到测试副本'}</button>
      <div aria-live="polite">{state.restores.map((receipt) => <article className="restore-receipt" key={receipt.id} data-restore-id={receipt.id}><h3>资料副本已恢复</h3><p>{receipt.counts.conversations} 段对话 · {receipt.counts.memories} 条有效记忆 · {receipt.counts.files} 份原件 · {receipt.counts.tasks} 项开发任务</p><p>{receipt.message}</p>{receipt.needsLogin.map((message) => <p key={message} className="source-note">{message}</p>)}{receipt.withheldCount > 0 && <p className="source-note">{receipt.withheldCount} 项文件或资料按当前隐私记录保留在恢复范围之外。</p>}<details><summary>查看恢复副本位置</summary><p className="source-note">应用数据目录内：{receipt.directory}</p></details></article>)}</div>
    </section>
    <section className="portability-card"><h2>已允许的操作</h2><p className="body-muted">撤销后，正在处理的工作会在下一次工具调用或结果发布前停下。已发生的动作仍需核对；重新允许也不会复活旧审批。</p>{state.permissions.map((permission) => <div className="permission-row" key={permission.scope}><span><strong>{permission.label}</strong><small>{permission.granted ? '已允许' : '已撤销或未启用'}</small></span><button className="text-button" disabled={busy} onClick={() => { void client.changePermission(permission, !permission.granted); }}>{permission.granted ? '撤销权限' : '允许后续新动作'}</button></div>)}</section>
  </div>;
}
