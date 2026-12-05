import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { app, dialog, type BrowserWindow } from 'electron';
import { promisify } from 'node:util';

const execute = promisify(execFile);
let opening = false;

// 原生「子智能体」页的 gura 分组通过这个桥请求主进程；配对凭据留在主进程。
// 渲染器只拿到当前窗口绑定的项目标识与一个 Promise 请求入口。
const nativeTeamBridgeScript = String.raw`
(() => {
  if (window.__sonettoTeamBridgeInstalled) return;
  window.__sonettoTeamBridgeInstalled = true;
  const pending = new Map();
  const stash = new Map();
  window.__sonettoTeamResolve = (id, result) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    stash.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(result && typeof result === 'object' ? result : { ok: false, error: '项目请求失败。' });
  };
  window.__sonettoTeamTakePayload = (id) => {
    const payload = stash.get(id);
    stash.delete(id);
    return payload === undefined ? null : payload;
  };
  window.__sonettoTeamRequest = (request) => new Promise((resolve) => {
    if (!request || typeof request.op !== 'string') {
      resolve({ ok: false, error: '项目请求格式无效。' });
      return;
    }
    const id = 'gu-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    const timer = setTimeout(() => {
      pending.delete(id);
      stash.delete(id);
      resolve({ ok: false, error: '项目请求超时，请检查项目连接后重试。' });
    }, 45000);
    pending.set(id, { resolve, timer });
    if (request.payload) stash.set(id, request.payload);
    try {
      console.log('SONETTO_TEAM_REQUEST ' + JSON.stringify({ id, op: request.op }));
    } catch {
      pending.delete(id);
      stash.delete(id);
      clearTimeout(timer);
      resolve({ ok: false, error: '项目请求无法发送。' });
    }
  });
})();
`;

// 计划审批由原生 ElicitationDialog 消费快照里的 userInput 交互，窗口层不再注入审批条。

function projectBridgeScript(project: { sessionId: string; name: string; title?: string }): string {
  return 'window.__sonettoTeamProject = ' + JSON.stringify(project) +
    '; window.dispatchEvent(new Event("sonetto-team-project"));';
}

const presetChipScript = String.raw`
(() => {
  if (!document.body) return;
  const presets = [
    { id: 'standard', name: 'Standard' },
    { id: 'minimal', name: 'Minimal' },
  ];
  const storageKey = 'sonetto.agentPreset.next';
  const read = () => {
    const stored = localStorage.getItem(storageKey);
    return presets.some((item) => item.id === stored) ? stored : 'standard';
  };
  const started = () => Boolean(document.querySelector('[data-v4-user-input-bubble="true"]'));
  const anchor = () => {
    const input = document.querySelector('[contenteditable=true]');
    if (!input) return null;
    const top = input.getBoundingClientRect().top;
    return [...document.querySelectorAll('button')].find((button) => {
      const label = button.getAttribute('aria-label') || '';
      const box = button.getBoundingClientRect();
      return box.width > 0 && box.top > top - 90 && box.top < top + 90
        && (label.includes('/') || label.includes('选择模型') || label.includes('deepseek'));
    });
  };
  let painting = false;
  let watch = null;
  const ensure = () => {
    if (painting) return;
    painting = true;
    watch?.disconnect();
    try { place(); } finally {
      painting = false;
      watch?.observe(document.body, { childList: true, subtree: true });
    }
  };
  const paint = (chip) => {
    const current = read();
    const name = presets.find((item) => item.id === current).name;
    const locked = started();
    const label = '预设 ' + name;
    const title = locked
      ? '会话已经开始，预设不能再换。当前为 ' + name + '。'
      : '选择下一轮会话的 Agent 预设。后端尚未接收这个选择。';
    if (chip.dataset.sonettoAgentPreset !== current) chip.dataset.sonettoAgentPreset = current;
    if (chip.dataset.locked !== (locked ? 'true' : 'false')) chip.dataset.locked = locked ? 'true' : 'false';
    if (chip.textContent !== label) chip.textContent = label;
    chip.disabled = false;
    chip.style.opacity = locked ? '0.7' : '1';
    chip.style.cursor = locked ? 'default' : 'pointer';
    if (chip.title !== title) chip.title = title;
  };
  const place = () => {
    const target = anchor();
    let chip = document.querySelector('[data-sonetto-agent-preset]');
    if (!target || !target.parentElement) {
      if (chip) paint(chip);
      return;
    }
    if (!chip) {
      chip = document.createElement('button');
      chip.type = 'button';
      chip.dataset.sonettoAgentPreset = read();
      chip.style.cssText = 'height:28px;display:inline-flex;align-items:center;gap:4px;border:0;border-radius:8px;padding:0 8px;background:transparent;color:inherit;font:inherit;font-size:13px;cursor:pointer;';
      target.parentElement.insertBefore(chip, target);
      chip.addEventListener('click', (event) => {
        event.stopPropagation();
        if (started()) return;
        const existing = document.querySelector('[data-sonetto-agent-preset-menu]');
        if (existing) { existing.remove(); return; }
        const menu = document.createElement('div');
        menu.dataset.sonettoAgentPresetMenu = 'true';
        menu.setAttribute('role', 'listbox');
        menu.style.cssText = 'position:fixed;z-index:80;min-width:180px;padding:4px;border-radius:10px;background:#2b2b2b;border:1px solid rgba(255,255,255,.1);box-shadow:0 8px 24px rgba(0,0,0,.35);';
        const box = chip.getBoundingClientRect();
        menu.style.left = box.left + 'px';
        menu.style.bottom = (window.innerHeight - box.top + 6) + 'px';
        for (const preset of presets) {
          const option = document.createElement('button');
          option.type = 'button';
          option.setAttribute('role', 'option');
          option.dataset.presetId = preset.id;
          option.textContent = preset.name + (preset.id === read() ? '  ✓' : '');
          option.style.cssText = 'display:block;width:100%;text-align:left;border:0;border-radius:8px;padding:6px 8px;background:transparent;color:inherit;font:inherit;cursor:pointer;';
          option.addEventListener('click', (pick) => {
            pick.stopPropagation();
            localStorage.setItem(storageKey, preset.id);
            console.log('SONETTO_TEAM_REQUEST ' + JSON.stringify({ id: 'preset-' + Date.now().toString(36), op: 'preset', payload: { preset: preset.id } }));
            menu.remove();
            ensure();
          });
          menu.appendChild(option);
        }
        document.body.appendChild(menu);
      });
      document.addEventListener('click', () => document.querySelector('[data-sonetto-agent-preset-menu]')?.remove());
    } else if (chip.parentElement !== target.parentElement) {
      target.parentElement.insertBefore(chip, target);
    }
    paint(chip);
  };
  watch = new MutationObserver(() => ensure());
  if (!window.__sonettoPresetTimer) window.__sonettoPresetTimer = setInterval(ensure, 800);
  ensure();
})();
`;

async function projectBinding(): Promise<{ origin: string; session: string; project?: string; token: string }> {
  const endpoint = process.env.SONETTO_FUSED_PROJECT;
  if (!endpoint) throw new Error('没有绑定到项目会话。');
  const parsed = JSON.parse(await readFile(endpoint, 'utf8')) as { origin?: string; session?: string; project?: string };
  if (!parsed.origin || !parsed.session) throw new Error('项目绑定缺少 origin 或会话。');
  return { origin: parsed.origin, session: parsed.session, project: parsed.project,
    token: process.env.SONETTO_WORKBENCH_PAIRING_TOKEN ?? '' };
}

async function projectRequest(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: object, timeoutMs = 20_000): Promise<unknown> {
  const binding = await projectBinding();
  // 计划决策接口挂在 /v1/turns/{id} 下，不在项目会话前缀里；其余团队/消息接口仍按会话拼。
  const url = path.startsWith('/v1/')
    ? new URL(path, binding.origin)
    : new URL('/v1/sessions/' + binding.session + '/' + path, binding.origin);
  const response = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { 'content-type': 'application/json', ...(binding.token ? { authorization: 'Bearer ' + binding.token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) {
    let code: string | undefined;
    let detail = '';
    try {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed?.error === 'string') code = parsed.error;
      } catch { /* 非 JSON 错误体 */ }
      if (!code) detail = text.slice(0, 160);
    } catch { /* 非文本响应 */ }
    const error = new Error('项目服务 HTTP ' + response.status +
      (code || detail ? '：' + (code ?? detail) : '')) as Error & { status?: number; code?: string };
    error.status = response.status;
    if (code) error.code = code;
    throw error;
  }
  return response.json();
}

export function installAgentPresetChip() {
  app.on('browser-window-created', (_event, window) => {
    const paint = () => {
      if (window.isDestroyed()) return;
      void window.webContents.executeJavaScript(presetChipScript).catch(() => undefined);
      if (!process.env.SONETTO_FUSED_PROJECT) return;
      void (async () => {
        const binding = await projectBinding();
        if (window.isDestroyed()) return;
        await window.webContents.executeJavaScript(nativeTeamBridgeScript).catch(() => undefined);
        if (window.isDestroyed()) return;
        await window.webContents.executeJavaScript(projectBridgeScript({
          sessionId: binding.session,
          name: binding.project || '当前项目',
        })).catch(() => undefined);
      })().catch((error) => {
        // 桥注入失败时不要静默：渲染器会表现为“设置页没有 gura 分组”，极难定位。
        console.error('SONETTO_TEAM_BRIDGE_FAILED', error);
      });
    };
    window.webContents.on('dom-ready', paint);
    window.webContents.on('did-finish-load', paint);
    window.webContents.on('did-navigate-in-page', paint);
    window.webContents.on('console-message', (...args: unknown[]) => {
      const message = typeof args[2] === 'string' ? args[2]
        : (args[1] as { message?: string } | undefined)?.message;
      if (typeof message !== 'string' || !message.startsWith('SONETTO_TEAM_REQUEST ')) return;
      let request: { id: string; op: string; payload?: Record<string, unknown> };
      try { request = JSON.parse(message.slice('SONETTO_TEAM_REQUEST '.length)); } catch { return; }
      void handleTeamRequest(window, request);
    });
  });
}

type TeamReply = (result: { ok: boolean; data?: unknown; error?: string }) => void;

type TemplateFixture = {
  mode?: "normal" | "conflict" | "in_progress" | "retained";
  templates: Array<{
    id: string;
    name: string;
    description?: string;
    version?: string;
    builtin?: boolean;
    roles?: Array<{ code?: string; name?: string }>;
  }>;
  selection: {
    templateId: string | null;
    templateVersion?: string | null;
    version?: string;
    appliedAt?: number | null;
    pendingRequestId?: string | null;
  };
};

let fixtureTemplateState: TemplateFixture | null = null;
const fixtureTemplateRequests = new Map<string, unknown>();

async function readTemplateFixture(): Promise<TemplateFixture | null> {
  if (fixtureTemplateState) return fixtureTemplateState;
  const fixturePath = process.env.SONETTO_TEAM_TEMPLATE_FIXTURE;
  if (!fixturePath) return null;
  const parsed = JSON.parse(await readFile(fixturePath, 'utf8')) as TemplateFixture;
  if (!Array.isArray(parsed.templates)) throw new Error('模板 fixture 缺少 templates。');
  fixtureTemplateState = parsed;
  return fixtureTemplateState;
}

function fixtureError(code: string): Error & { status: number; code: string } {
  const error = new Error(code) as Error & { status: number; code: string };
  error.status = 409;
  error.code = code;
  return error;
}

function fixtureTemplate(input: TemplateFixture, templateId: string) {
  const template = input.templates.find((item) => item.id === templateId);
  if (!template) {
    const error = new Error('团队模板不存在：' + templateId) as Error & { status: number; code: string };
    error.status = 404;
    error.code = 'team_template_not_found';
    throw error;
  }
  return template;
}

function fixtureBump(template: { version?: string }) {
  template.version = 'fixture-' + Date.now().toString(36);
}

function fixtureCreateTemplate(input: TemplateFixture, name: string, description: string) {
  if (input.mode === "conflict") throw fixtureError('team_template_version_conflict');
  const id = 'custom-' + Date.now().toString(36);
  const template = {
    id,
    name,
    description,
    version: 'fixture-1',
    builtin: false,
    roles: [] as Array<{ code?: string; name?: string; purpose?: string; instructions?: string; toolTemplate?: string; modelStrategy?: string; model?: string | null; reasoningLevel?: string | null }>,
  };
  input.templates.push(template);
  return { template };
}

function fixtureSaveTemplateRole(input: TemplateFixture, payload: Record<string, unknown>) {
  if (input.mode === "conflict") throw fixtureError('team_template_version_conflict');
  const templateId = String(payload.templateId ?? '');
  const code = String(payload.code ?? '');
  const template = fixtureTemplate(input, templateId);
  const role = (template.roles ?? []).find((item) => item.code === code);
  if (!role) {
    const error = new Error('模板角色不存在：' + code) as Error & { status: number; code: string };
    error.status = 404;
    error.code = 'team_template_role_not_found';
    throw error;
  }
  role.instructions = typeof payload.instructions === 'string' ? payload.instructions : role.instructions;
  role.modelStrategy = typeof payload.modelStrategy === 'string' ? payload.modelStrategy : role.modelStrategy;
  role.model = payload.model === null || typeof payload.model === 'string' ? payload.model as string | null : role.model;
  role.reasoningLevel = payload.reasoningLevel === null || typeof payload.reasoningLevel === 'string'
    ? payload.reasoningLevel as string | null
    : role.reasoningLevel;
  fixtureBump(template);
  return { role };
}

function fixtureCreateTemplateRole(input: TemplateFixture, payload: Record<string, unknown>) {
  if (input.mode === "conflict") throw fixtureError('team_template_version_conflict');
  const templateId = String(payload.templateId ?? '');
  const code = String(payload.code ?? '');
  const template = fixtureTemplate(input, templateId);
  if ((template.roles ?? []).some((item) => item.code === code)) {
    const error = new Error('模板角色已存在：' + code) as Error & { status: number; code: string };
    error.status = 409;
    error.code = 'team_template_role_exists';
    throw error;
  }
  const role = {
    key: code,
    code,
    name: String(payload.name ?? code),
    purpose: String(payload.purpose ?? ''),
    instructions: String(payload.instruction ?? ''),
    toolTemplate: String(payload.toolTemplate ?? 'readonly'),
    modelStrategy: 'inherit',
    model: null,
    reasoningLevel: null,
  };
  template.roles = [...(template.roles ?? []), role];
  fixtureBump(template);
  return { role };
}

function fixtureDeleteTemplate(input: TemplateFixture, templateId: string) {
  if (input.mode === "conflict") throw fixtureError('team_template_version_conflict');
  const index = input.templates.findIndex((item) => item.id === templateId);
  if (index < 0) {
    const error = new Error('团队模板不存在：' + templateId) as Error & { status: number; code: string };
    error.status = 404;
    error.code = 'team_template_not_found';
    throw error;
  }
  input.templates.splice(index, 1);
  return { deleted: true, templateId };
}

function fixtureDeleteTemplateRole(input: TemplateFixture, templateId: string, code: string) {
  if (input.mode === "conflict") throw fixtureError('team_template_version_conflict');
  const template = fixtureTemplate(input, templateId);
  const before = template.roles?.length ?? 0;
  template.roles = (template.roles ?? []).filter((item) => item.code !== code);
  if ((template.roles?.length ?? 0) === before) {
    const error = new Error('团队模板角色不存在：' + code) as Error & { status: number; code: string };
    error.status = 404;
    error.code = 'team_template_not_found';
    throw error;
  }
  return { deleted: true, templateId, code };
}


function roleInput(payload: Record<string, unknown> | undefined) {
  const text = (value: unknown, limit: number) => {
    if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0'))
      throw new Error('角色字段不完整。');
    return value.trim();
  };
  const model = text(payload?.model, 120);
  const toolTemplate = payload?.toolTemplate;
  if (toolTemplate !== 'readonly' && toolTemplate !== 'implement' && toolTemplate !== 'review')
    throw new Error('工具模板不认识。');
  const requestId = text(payload?.requestId, 80);
  return { requestId, name: text(payload?.name, 80), code: text(payload?.code, 33),
    purpose: text(payload?.purpose, 400), instruction: text(payload?.instruction, 4000),
    model, toolTemplate };
}

async function handleTeamRequest(window: BrowserWindow, request: { id: string; op: string; payload?: Record<string, unknown> }) {
  if (window.isDestroyed() || typeof request.id !== 'string' || request.id.length > 120) return;
  const reply: TeamReply = (result) => {
    if (window.isDestroyed()) return;
    void window.webContents.executeJavaScript(
      'window.__sonettoTeamResolve && window.__sonettoTeamResolve(' +
      JSON.stringify(request.id) + ',' + JSON.stringify(result) + ')').catch(() => undefined);
  };
  try {
    if (request.op === 'guraTeam') {
      const [settings, roles] = await Promise.all([
        projectRequest('workbench/team/role-settings', 'GET', undefined, 12_000),
        projectRequest('workbench/team/roles', 'GET', undefined, 12_000).catch(() => null),
      ]);
      const list = roles && Array.isArray((roles as { roles?: unknown }).roles)
        ? (roles as { roles: unknown[] }).roles
        : [];
      reply({ ok: true, data: { settings, roles: { roles: list } } });
      return;
    }
    if (request.op === 'guraTemplates') {
      const fixture = await readTemplateFixture();
      if (fixture) {
        reply({ ok: true, data: { available: true, templates: fixture.templates } });
        return;
      }
      try {
        const data = await projectRequest('workbench/team/templates', 'GET', undefined, 12_000);
        reply({ ok: true, data: { available: true, ...(data as object) } });
      } catch (error) {
        // 后端尚未提供模板路由时保持项目团队视图，不把 404 当作界面错误。
        if ((error as { status?: number }).status === 404) {
          reply({ ok: true, data: { available: false, templates: [] } });
          return;
        }
        throw error;
      }
      return;
    }
    if (
      request.op === 'createTemplate' ||
      request.op === 'createTemplateRole' ||
      request.op === 'saveTemplateRole'
    ) {
      const payload = await window.webContents.executeJavaScript(
        'window.__sonettoTeamTakePayload && window.__sonettoTeamTakePayload(' + JSON.stringify(request.id) + ')');
      const input = (payload ?? {}) as Record<string, unknown>;
      const fixture = await readTemplateFixture();
      if (request.op === 'createTemplate') {
        const requestId = typeof input.requestId === 'string' ? input.requestId : '';
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        const description = typeof input.description === 'string' ? input.description.trim() : '';
        if (!requestId || !name) throw new Error('模板创建参数无效。');
        if (fixture) {
          reply({ ok: true, data: fixtureCreateTemplate(fixture, name, description) });
          return;
        }
        reply({
          ok: true,
          data: await projectRequest('workbench/team/templates', 'POST', {
            requestId,
            name,
            description,
          }, 38_000),
        });
        return;
      }
      const templateId = typeof input.templateId === 'string' ? input.templateId : '';
      if (!/^[a-z0-9-]{1,40}$/.test(templateId)) throw new Error('模板标识无效。');
      if (request.op === 'createTemplateRole') {
        const role = roleInput(input);
        if (fixture) {
          reply({ ok: true, data: fixtureCreateTemplateRole(fixture, { ...input, ...role, templateId }) });
          return;
        }
        reply({
          ok: true,
          data: await projectRequest('workbench/team/templates/' + templateId + '/roles', 'POST', role, 38_000),
        });
        return;
      }
      const code = typeof input.code === 'string' ? input.code : '';
      if (!/^[a-z][a-z0-9-]{1,30}$/.test(code)) throw new Error('模板角色代号无效。');
      if (fixture) {
        reply({ ok: true, data: fixtureSaveTemplateRole(fixture, { ...input, templateId, code }) });
        return;
      }
      reply({
        ok: true,
        data: await projectRequest('workbench/team/templates/' + templateId + '/roles/' + code, 'PUT', {
          expectedVersion: input.expectedVersion,
          instructions: input.instructions,
          modelStrategy: input.modelStrategy,
          model: input.model,
          reasoningLevel: input.reasoningLevel,
        }, 38_000),
      });
      return;
    }
    if (request.op === 'deleteTemplate' || request.op === 'deleteTemplateRole') {
      // 删除按候选后端的 DELETE 契约一对一接线；适配器返回 404 时由后端记录墓碑并过滤目录。
      const payload = await window.webContents.executeJavaScript(
        'window.__sonettoTeamTakePayload && window.__sonettoTeamTakePayload(' + JSON.stringify(request.id) + ')');
      const input = (payload ?? {}) as Record<string, unknown>;
      const templateId = typeof input.templateId === 'string' ? input.templateId : '';
      if (!/^[a-z0-9-]{1,40}$/.test(templateId)) throw new Error('模板标识无效。');
      const fixture = await readTemplateFixture();
      if (request.op === 'deleteTemplate') {
        if (fixture) {
          reply({ ok: true, data: fixtureDeleteTemplate(fixture, templateId) });
          return;
        }
        reply({ ok: true,
          data: await projectRequest('workbench/team/templates/' + templateId, 'DELETE', undefined, 38_000) });
        return;
      }
      const code = typeof input.code === 'string' ? input.code : '';
      if (!/^[a-z][a-z0-9-]{1,30}$/.test(code)) throw new Error('模板角色代号无效。');
      if (fixture) {
        reply({ ok: true, data: fixtureDeleteTemplateRole(fixture, templateId, code) });
        return;
      }
      reply({ ok: true,
        data: await projectRequest('workbench/team/templates/' + templateId + '/roles/' + code,
          'DELETE', undefined, 38_000) });
      return;
    }
    if (request.op === 'roleSettings') {
      reply({ok:true,data:await projectRequest('workbench/team/role-settings','GET',undefined,10_000)});
      return;
    }
    if (request.op === 'saveRoleSettings' || request.op === 'createRole') {
      request.payload = await window.webContents.executeJavaScript(
        'window.__sonettoTeamTakePayload && window.__sonettoTeamTakePayload('+JSON.stringify(request.id)+')');
    }
    if (request.op === 'saveRoleSettings') {
      const {code,...input} = request.payload ?? {};
      if (typeof code !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(code)) throw new Error('角色代号无效。');
      reply({ok:true,data:await projectRequest('workbench/team/role-settings/'+code,'PUT',input,38_000)});
      return;
    }
    if (request.op === 'createRole') {
      reply({ ok: true, data: await projectRequest('workbench/team/roles', 'POST', roleInput(request.payload),38_000) });
      return;
    }
    if (request.op === 'preset') {
      const preset = request.payload?.preset;
      if (preset !== 'standard' && preset !== 'minimal') throw new Error('预设不认识。');
      const binding = process.env.SONETTO_FUSED_PROJECT;
      if (!binding) throw new Error('没有绑定到项目会话。');
      await writeFile(join(dirname(binding), 'agent-preset.json'),
        JSON.stringify({ preset, updatedAt: Date.now() }), 'utf8');
      reply({ ok: true, data: { preset } });
      return;
    }
    reply({ ok: false, error: '不支持的团队操作。' });
  } catch (error) {
    const detail = error as Error & { status?: number; code?: string };
    reply({
      ok: false,
      error: error instanceof Error ? error.message : '团队请求失败。',
      ...(detail.status ? { status: detail.status } : {}),
      ...(detail.code ? { code: detail.code } : {}),
    });
  }
}

export function installFusedWorkspaceShortcut() {
  if (!process.env.SONETTO_FUSED_PICKER) return;
  app.on('browser-window-created',(_event,window)=>{
    window.webContents.on('before-input-event',(event,input)=>{
      if (input.type==='keyDown' && input.control && !input.alt && !input.shift && input.key.toLowerCase()==='o') {
        event.preventDefault();
        void openFusedWorkspace(window);
      }
    });
  });
}

export async function openFusedWorkspace(window?: BrowserWindow | null) {
  if (!window || opening) return;
  const config = process.env.SONETTO_FUSED_PICKER;
  const node = process.env.SONETTO_FUSED_NODE;
  const provision = process.env.SONETTO_FUSED_PROVISION;
  if (!config || !node || !provision) return;
  opening = true;
  try {
    const selection = await dialog.showOpenDialog(window,{
      properties:['openDirectory'],defaultPath:process.env.SONETTO_FUSED_WORKSPACE,
    });
    if (selection.canceled || !selection.filePaths.length) return;
    if (selection.filePaths[0] === process.env.SONETTO_FUSED_WORKSPACE) return;
    const env = {...process.env};
    const directories = JSON.parse(env.SONETTO_FUSED_USER_DIRS ?? '{}') as Record<string,string|null>;
    for (const name of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP']) {
      if (directories[name]) env[name]=directories[name];
      else delete env[name];
    }
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.SONETTO_INSPECT_PORT;
    await execute(node,[provision,config,selection.filePaths[0]],{
      windowsHide:true, timeout:600000, maxBuffer:256*1024,env,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n').slice(-3).join('\n') : '';
    dialog.showErrorBox('无法打开双端项目',detail || '请检查项目目录和香港连接。');
  } finally { opening = false; }
}
