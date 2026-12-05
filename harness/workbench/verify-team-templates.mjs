// 小组模板契约探针（2026-11-25 修正版）。
// 默认只读 GET /templates；写操作需要显式参数，且每步都会回读校验。
//
// 用法：
//   node verify-team-templates.mjs --workbench <workbench.json> [--session <id>] [--env backend.env]
//   node verify-team-templates.mjs ... --create-template "剪视频小组"
//   node verify-team-templates.mjs ... --create-role video --code video-editor --name 剪辑 --purpose "按分镜完成剪辑"
//   node verify-team-templates.mjs ... --save-role video --code video-editor --strategy fixed --model <id> --level high
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf('--' + name);
  return index === -1 ? fallback : args[index + 1];
};
const workbenchPath = option('workbench');
if (!workbenchPath) throw new Error('缺少 --workbench <workbench.json>');
const workbench = JSON.parse(await readFile(workbenchPath, 'utf8'));
const sessionId = option('session') ?? workbench.sessionId;
if (!sessionId) throw new Error('缺少 --session <sessionId>');
const envPath = option('env');
const token = option('token') ?? (envPath
  ? (await readFile(envPath, 'utf8')).split(/\r?\n/)
      .find((line) => line.startsWith('MUSE_PAIRING_TOKEN='))
      ?.slice('MUSE_PAIRING_TOKEN='.length).trim()
  : undefined);
const base = workbench.origin + '/v1/sessions/' + sessionId + '/workbench/team';
const headers = { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) };

async function call(path, method = 'GET', body) {
  const response = await fetch(base + path, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: response.status, data, text };
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readTemplates(result) {
  if (result.status === 404) return null;
  if (result.status !== 200 || !result.data) fail('templates: HTTP ' + result.status + ' ' + result.text.slice(0, 200));
  return Array.isArray(result.data.templates) ? result.data.templates : [];
}

function validateTemplates(templates) {
  const problems = [];
  if (templates.length === 0) problems.push('templates 为空');
  for (const template of templates) {
    if (!template.id || !template.name) problems.push('模板缺少 id/name');
    if (typeof template.version !== 'string' || !template.version) problems.push(template.id + ' 缺少 version');
    if (!Array.isArray(template.roles)) problems.push(template.id + ' 缺少 roles');
    for (const role of template.roles ?? []) {
      if (!role.key || !role.code) problems.push(template.id + ' 角色缺少 key/code');
      if (!['inherit', 'fixed', 'gura'].includes(role.modelStrategy)) problems.push(role.code + ' modelStrategy 非法');
      if (role.modelStrategy === 'fixed' && !role.model) problems.push(role.code + ' fixed 但缺 model');
      if (role.modelStrategy !== 'fixed' && (role.model || role.reasoningLevel)) problems.push(role.code + ' 非 fixed 却带 model/level');
    }
  }
  return problems;
}

const listed = await call('/templates');
const templates = readTemplates(listed);
if (templates === null) {
  console.log('templates: 404（后端尚未提供模板路由；前端会回退到项目组员视图）');
  process.exit(0);
}
const problems = validateTemplates(templates);
console.log(JSON.stringify({
  templates: templates.map((template) => ({
    id: template.id,
    name: template.name,
    version: template.version,
    roles: (template.roles ?? []).length,
  })),
  problems,
}, null, 2));
if (problems.length) process.exit(1);

const createTemplate = option('create-template');
if (createTemplate) {
  const created = await call('/templates', 'POST', {
    requestId: randomUUID(),
    name: createTemplate,
    description: option('description', ''),
  });
  console.log(JSON.stringify({ createTemplate: created.status, data: created.data }, null, 2));
  if (created.status !== 200 && created.status !== 201) process.exit(1);
}

const createRoleTemplateId = option('create-role');
if (createRoleTemplateId) {
  const code = option('code');
  if (!code) fail('--create-role 需要 --code');
  const created = await call('/templates/' + createRoleTemplateId + '/roles', 'POST', {
    requestId: randomUUID(),
    code,
    name: option('name', code),
    purpose: option('purpose', '探针创建'),
    instruction: option('instruction', '探针创建，请忽略。'),
    toolTemplate: option('tool', 'readonly'),
    model: option('model', 'gateway-default'),
  });
  console.log(JSON.stringify({ createRole: created.status, data: created.data }, null, 2));
  if (created.status !== 200 && created.status !== 201) process.exit(1);
}

const saveRoleTemplateId = option('save-role');
if (saveRoleTemplateId) {
  const code = option('code');
  if (!code) fail('--save-role 需要 --code');
  const current = (readTemplates(await call('/templates')) ?? []).find(
    (template) => template.id === saveRoleTemplateId,
  );
  if (!current) fail('模板不存在：' + saveRoleTemplateId);
  const role = (current.roles ?? []).find((item) => item.code === code);
  if (!role) fail('模板角色不存在：' + code);
  const strategy = option('strategy', role.modelStrategy);
  const saved = await call(
    '/templates/' + saveRoleTemplateId + '/roles/' + code,
    'PUT',
    {
      expectedVersion: current.version,
      instructions: option('instructions', role.instructions),
      modelStrategy: strategy,
      model: strategy === 'fixed' ? option('model', role.model ?? '') : null,
      reasoningLevel: strategy === 'fixed' ? (option('level') ?? null) : null,
    },
  );
  console.log(JSON.stringify({ saveRole: saved.status, data: saved.data }, null, 2));
  if (saved.status !== 200) process.exit(1);
}

const reread = readTemplates(await call('/templates'));
const rereadProblems = reread ? validateTemplates(reread) : ['回读 404'];
console.log(JSON.stringify({
  reread: reread?.map((template) => ({
    id: template.id,
    version: template.version,
    roles: (template.roles ?? []).map((role) => ({
      code: role.code,
      strategy: role.modelStrategy,
      model: role.model,
      level: role.reasoningLevel,
    })),
  })) ?? null,
  problems: rereadProblems,
}, null, 2));
if (rereadProblems.length) process.exit(1);
