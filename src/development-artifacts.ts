import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError } from './errors.js';
import { Workspace } from './workspace.js';
import type { ExecutorInstruction } from './development-executor.js';
import { houyutingDraft } from './development-sample.js';
import { HOUYUTING } from './fixtures/houyuting.js';

export const ARTIFACT_PATHS = ['index.html', 'result.json'] as const;
export const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
export interface SyntheticResult {
  synthetic: true; title: string; tasks: { id: string; title: string; completed: boolean }[];
  instructions: { id: string; revision: number; text: string }[];
  original?: string;
}
export function renderSynthetic(result: SyntheticResult): string {
  if (result.original) return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(result.title)}</title><main><h1>${escapeHtml(result.title)}</h1><pre>${escapeHtml(result.original)}</pre></main></html>`;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(result.title)}</title><style>body{margin:0;background:#f3f4ef;color:#263d36;font:17px/1.8 system-ui,sans-serif}main{max-width:680px;margin:8vh auto;padding:32px}small{color:#667a70}h1{font-size:42px;letter-spacing:-1px}li{list-style:none;margin:14px 0;background:white;border-radius:18px;padding:18px 24px}ul{padding:0}.note{border-top:1px solid #d8dfd5;margin-top:32px;padding-top:20px}p{overflow-wrap:anywhere}@media(max-width:500px){main{padding:24px}h1{font-size:32px}}</style><main><small>MUSE LOCAL · 虚构任务试用</small><h1>${escapeHtml(result.title)}</h1><p>留一点空间，慢慢完成今天的小事。</p><ul>${result.tasks.map((task) => `<li data-task-id="${escapeHtml(task.id)}" data-completed="${task.completed}">${task.completed ? '✓' : '○'} ${escapeHtml(task.title)}</li>`).join('')}</ul><div class="note"><small>已收到的要求</small>${result.instructions.map((item) => `<p data-instruction-id="${item.id}">${escapeHtml(item.text)}</p>`).join('')}</div><small>全部内容为合成演练，不包含真实个人安排。</small></main></html>`;
}
export function sampleResult(instructions: ExecutorInstruction[], houyuting = false): SyntheticResult {
  if (houyuting) return { synthetic: true, title: HOUYUTING.artifact.title, tasks: [], instructions: instructions.map(({ id, revision, text }) => ({ id, revision, text })), original: houyutingDraft(instructions.length).original };
  const result: SyntheticResult = { synthetic: true, title: '纸星清单', tasks: [{ id: 'paper', title: '折一颗虚构纸星', completed: false }, { id: 'light', title: '给示例窗台留一盏灯', completed: true }], instructions: instructions.map((row) => ({ id: row.id, revision: row.revision, text: row.text })) };
  for (const instruction of instructions) {
    const text = instruction.text.trim();
    if (text.startsWith('把标题改为：')) result.title = text.slice(6).trim();
    if (text.startsWith('增加一项：')) result.tasks.push({ id: `extra-${instruction.revision}`, title: text.slice(5).trim(), completed: false });
    if (text === '把第一项标为完成') result.tasks[0]!.completed = true;
  }
  return result;
}
/** Only fixed sample files are materialized. No shell, credentials, arbitrary filenames or executable code. */
export async function writeSynthetic(workspace: string, result: SyntheticResult): Promise<void> {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const ws = await Workspace.open(workspace); await ws.snapshot();
  if (ws.root !== workspace) throw new AppError('artifact_unsafe');
  for (const [name, content] of [['result.json', JSON.stringify(result, null, 2)], ['index.html', renderSynthetic(result)]]) {
    const file = await open(join(ws.root, name!), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try { const stat = await file.stat(); if (!stat.isFile() || stat.nlink !== 1) throw new AppError('artifact_unsafe'); await file.truncate(0); await file.writeFile(content!); }
    finally { await file.close(); }
  }
}
export interface ArtifactFile { path: string; sha256: string; content: string }
export interface ArtifactEvidence {
  version: string; instructionVersion: number; targetRevision: string; checkedAt: number;
  sourceDigest: string; files: ArtifactFile[];
  checks: { name: string; passed: boolean; detail: string }[]; passed: boolean;
}
/** Supervisor-owned checks read bytes independently; executor completion and reports are not inputs. */
export async function readArtifactFiles(workspace: string): Promise<ArtifactFile[]> {
  const ws = await Workspace.open(workspace), before = await ws.snapshot();
  if (ws.root !== workspace) throw new AppError('artifact_unsafe');
  const files: ArtifactFile[] = [];
  for (const path of ARTIFACT_PATHS) {
    if (await realpath(workspace) !== ws.root) throw new AppError('artifact_changed', 409);
    const file = await open(join(ws.root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 131072) throw new AppError('artifact_unsafe');
      const buffer = Buffer.alloc(131073); let size = 0;
      while (size < buffer.length) { const result = await file.read(buffer, size, buffer.length - size, size); if (!result.bytesRead) break; size += result.bytesRead; }
      if (size > 131072) throw new AppError('artifact_too_large');
      const bytes = buffer.subarray(0, size), content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      files.push({ path, content, sha256: digest(bytes) });
    } finally { await file.close(); }
  }
  if (before !== await ws.snapshot()) throw new AppError('artifact_changed', 409);
  return files;
}
export const filesDigest = (files: ArtifactFile[]) => digest(JSON.stringify(files.map(({ path, sha256 }) => ({ path, sha256 }))));
export function checkArtifacts(files: ArtifactFile[], instructions: ExecutorInstruction[], houyuting = false): ArtifactEvidence['checks'] {
  const checks: ArtifactEvidence['checks'] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  let value: Partial<SyntheticResult> = {};
  try { const parsed: unknown = JSON.parse(files.find((file) => file.path === 'result.json')?.content || ''); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed as SyntheticResult; } catch { /* Report a real parse failure. */ }
  if (houyuting) {
    const draft = houyutingDraft(instructions.length);
    check('核对候雨亭原件与版次', value.synthetic === true && value.title === HOUYUTING.artifact.title && value.original === draft.original
      && (draft.displayVersion !== '03' || digest(value.original) === HOUYUTING.artifact.version), '独立读取原件正文并校验版次与固定字节。');
    check('核对两份来源及待核项', typeof value.original === 'string' && HOUYUTING.artifact.sources.every(({ excerpt }) => value.original!.includes(excerpt))
      && value.original.includes('\n待核\n'), '两条虚构原文和待核项均在同一文件。');
    check('核对执行要求及离线试用页', JSON.stringify(value.instructions) === JSON.stringify(instructions.map(({ id, revision, text }) => ({ id, revision, text })))
      && value.original === draft.original && files.find(({ path }) => path === 'index.html')?.content === renderSynthetic(value as SyntheticResult), '独立比对要求和无外部请求的固定静态页面。');
    return checks;
  }
  const tasks = value.tasks;
  const validTasks = Array.isArray(tasks) && tasks.length >= 2 && tasks.length <= 20 && tasks.every((task) => task && typeof task.id === 'string' && /^[a-z0-9_-]{1,50}$/.test(task.id) && typeof task.title === 'string' && task.title.trim().length > 0 && task.title.length <= 200 && typeof task.completed === 'boolean') && new Set(tasks.map((task) => task.id)).size === tasks.length;
  check('虚构清单的数据可读取', value.synthetic === true && typeof value.title === 'string' && value.title.trim().length > 0 && value.title.length <= 100 && validTasks, '直接读取 result.json；至少两项、唯一标识、明确的完成状态。');
  check('最新要求全部进入结果', Array.isArray(value.instructions) && value.instructions.length === instructions.length && instructions.every((expected) => value.instructions!.some((actual) => actual && actual.id === expected.id && actual.revision === expected.revision && actual.text === expected.text)), `核对 ${instructions.length} 条已交办要求的标识、版本和正文。`);
  const requestedTitle = instructions.filter((item) => /^把标题改为：/.test(item.text)).at(-1)?.text.replace(/^把标题改为：/, '').trim();
  const requestedItems = instructions.filter((item) => /^增加一项：/.test(item.text)).map((item) => item.text.replace(/^增加一项：/, '').trim());
  check('具体修改已经生效', (!requestedTitle || value.title === requestedTitle) && requestedItems.every((title) => Array.isArray(tasks) && tasks.some((task) => task?.title === title)) && (!instructions.some((item) => item.text === '把第一项标为完成') || tasks?.[0]?.completed === true), '直接核对要求的标题、新增条目和第一项完成状态，不能只把要求列在回执中。');
  const html = files.find((file) => file.path === 'index.html')?.content || '';
  check('试用页面与清单一致', validTasks && html.includes('<html lang="zh-CN">') && html.includes('<meta name="viewport"') && html.includes(`<title>${escapeHtml(String(value.title))}</title>`) && tasks!.every((task) => html.includes(`data-task-id="${task.id}" data-completed="${task.completed}"`) && html.includes(escapeHtml(task.title))) && instructions.every((instruction) => html.includes(`data-instruction-id="${instruction.id}"`) && html.includes(escapeHtml(instruction.text))), '核对页面标题、每项状态、追加要求及手机视口。');
  check('试用页面可在离线安全打开', !/<(?:script|iframe|object|embed|form|base|link)\b|\bon[a-z]+\s*=|(?:src|href)\s*=|http-equiv\s*=/i.test(html), '固定静态试用页，不执行脚本、不请求外部资源、不提交表单。');
  return checks;
}
