// Controllable loopback Paperclip adapter used by the Windows acceptance run.
// Mirrors the routes exercised by test/paperclip-team-integration.test.mjs and
// test/team-template-http.test.mjs so the real backend can be driven into
// template CRUD, delete tombstones, slow finalize and receipt conflicts.
// Project state (binding, roles, tasks) is isolated per project so several
// acceptance projects can coexist in one adapter.
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const port = Number(process.env.PAPERCLIP_STUB_PORT ?? 47603);
const token = process.env.PAPERCLIP_STUB_TOKEN ?? '';
const stateFile = process.env.PAPERCLIP_STUB_STATE ?? '';
const content = 'export const verified = true;\n';
const artifact = {
  name: 'result.mjs',
  bytes: Buffer.byteLength(content),
  sha256: createHash('sha256').update(content).digest('hex'),
};
const editor = randomUUID();
const reviewer = randomUUID();

const persisted = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
const templates = persisted.templates ?? [
  {
    id: 'dev', name: '开发小组', description: '实现、审查与交付', version: 'dev-v1', builtin: true,
    roles: [{
      key: 'reviewer', code: 'dev-reviewer', name: '审查员', purpose: '独立检查候选 SHA',
      instructions: '独立验收候选 SHA，只给出证据结论。', toolTemplate: 'review',
      modelStrategy: 'inherit', model: null, reasoningLevel: null,
    }],
  },
  { id: 'video', name: '视频小组', description: '策划与剪辑', version: 'video-v1', builtin: true, roles: [] },
];

/** project -> { binding, roles, tasks: {requestId: task}, currentRequestId } */
const projects = new Map(Object.entries(persisted.projects ?? {}));
let config = { conflict: Boolean(process.env.PAPERCLIP_STUB_CONFLICT), failBindFirst: false,
  failFinalizeFirst: false, finalizeDelayMs: 0, artifactDelayMs: 0, alreadyFinalized: false };
let finalizes = 0;
let artifactReads = 0;

function projectState(name) {
  if (!projects.has(name)) projects.set(name, { binding: null, roles: [], tasks: {}, currentRequestId: null });
  return projects.get(name);
}

function save() {
  if (!stateFile) return;
  writeFileSync(stateFile, JSON.stringify({ templates, projects: Object.fromEntries(projects) }, null, 2), 'utf8');
}

function snapshot(project, task) {
  const { brief: _brief, ...ids } = task.dispatch;
  // candidate.owner 与 turns[].agentId 必须一致，H 才能把员工解析成项目角色名。
  const approved = config.conflict ? task.agentId : reviewer;
  return {
    sonetto: { ...(projectState(project).binding ?? {}), ...ids },
    status: task.released ? 'delivered' : 'approved',
    paperclip: { issueId: task.issueId, planIssueId: task.planIssueId, decisionId: task.decisionId },
    candidate: { sha: task.candidateSha, owner: task.agentId },
    turns: [{ issue: task.issueId, agentId: task.agentId, actor: 'developer' }],
    reviews: { returns: [], approval: { sha: task.candidateSha, runId: task.runId, reviewer: approved, passed: true } },
    delivery: task.released ? {
      receiptId: task.receiptId, sha: task.candidateSha, runId: task.runId, issueId: task.issueId,
      decisionId: task.decisionId, employeeSessionId: task.employeeSessionId, artifact,
    } : null,
  };
}

function createTask(project, dispatch) {
  // 模板角色实际派工：优先让 implement 角色作为该任务的员工；
  // H 用 turns[].agentId 与项目角色 employeeId 对齐后显示角色名。
  const state = projectState(project);
  const role = state.roles.find((item) => item.mode === 'implement') ?? state.roles[0];
  return {
    dispatch, released: false, invalidated: false, agentId: role?.agentId ?? editor,
    issueId: randomUUID(), planIssueId: randomUUID(), decisionId: randomUUID(), runId: randomUUID(),
    employeeSessionId: 'session-' + randomUUID(), receiptId: randomUUID(),
    candidateSha: createHash('sha1').update(dispatch.requestId).digest('hex'),
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const body = raw ? JSON.parse(raw) : undefined;
  const reply = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  };
  if (req.headers.authorization !== 'Bearer ' + token) return reply(401, { error: 'unauthorized' });

  if (req.url === '/__control' && req.method === 'POST') {
    config = { ...config, ...body };
    return reply(200, { config });
  }
  if (req.url === '/__state' && req.method === 'GET') {
    return reply(200, { templates, projects: Object.fromEntries(projects), finalizes, artifactReads, config });
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  const parts = decodeURIComponent(url.pathname).split('/').filter(Boolean);

  if (parts[0] === 'v1' && parts[1] === 'team' && parts[2] === 'templates') {
    const id = parts[3];
    const suffix = parts.slice(4);
    if (!id && req.method === 'GET') return reply(200, { templates });
    if (!id && req.method === 'POST') {
      const created = {
        id: 'custom-' + Date.now().toString(36), name: body.name, description: body.description ?? '',
        version: 'custom-v1', builtin: false, roles: [],
      };
      templates.push(created);
      save();
      return reply(201, created);
    }
    const template = templates.find((item) => item.id === id);
    if (!template) return reply(404, { error: 'not_found' });
    if (!suffix.length && req.method === 'GET') return reply(200, template);
    if (!suffix.length && req.method === 'DELETE') {
      if (process.env.PAPERCLIP_STUB_PHYSICAL_DELETE === '1') {
        templates.splice(templates.indexOf(template), 1);
        save();
        return reply(200, { deleted: true });
      }
      return reply(404, { error: 'not_found' });
    }
    if (suffix[0] === 'roles' && suffix.length === 2 && req.method === 'PUT') {
      const role = (template.roles ?? []).find((item) => item.code === suffix[1]);
      if (!role) return reply(404, { error: 'not_found' });
      if (body.expectedVersion !== template.version) return reply(409, { error: 'team_template_version_conflict' });
      Object.assign(role, {
        instructions: body.instructions ?? role.instructions,
        modelStrategy: body.modelStrategy ?? role.modelStrategy,
        model: body.model ?? role.model,
        reasoningLevel: body.reasoningLevel ?? role.reasoningLevel,
      });
      template.version = 'v-' + Date.now().toString(36);
      save();
      return reply(200, template);
    }
    if (suffix[0] === 'roles' && suffix.length === 2 && req.method === 'DELETE') {
      if (process.env.PAPERCLIP_STUB_PHYSICAL_DELETE === '1') {
        template.roles = (template.roles ?? []).filter((item) => item.code !== suffix[1]);
        save();
        return reply(200, { deleted: true });
      }
      return reply(404, { error: 'not_found' });
    }
    if (suffix[0] === 'roles' && suffix.length === 1 && req.method === 'POST') {
      if ((template.roles ?? []).some((item) => item.code === body.code)) return reply(409, { error: 'role_code_conflict' });
      template.roles = [...(template.roles ?? []), {
        key: body.code, code: body.code, name: body.name, purpose: body.purpose,
        instructions: body.instruction, toolTemplate: body.toolTemplate, modelStrategy: 'inherit',
        model: null, reasoningLevel: null,
      }];
      template.version = 'v-' + Date.now().toString(36);
      save();
      return reply(201, { code: body.code });
    }
    return reply(404, { error: 'not_found' });
  }

  if (parts[0] === 'v1' && parts[1] === 'projects' && parts.length >= 3) {
    const project = parts[2];
    const state = projectState(project);
    const rest = parts.slice(3);
    if (!rest.length && req.method === 'PUT') {
      if (config.failBindFirst) {
        config.failBindFirst = false;
        return reply(503, { error: 'operation_incomplete' });
      }
      const { templateRoles, ...values } = { projectId: project, ...body };
      state.binding = values;
      if (Array.isArray(templateRoles)) {
        const modes = { readonly: 'advise', implement: 'implement', review: 'review' };
        state.roles = templateRoles.map((role) => ({
          slug: role.code, name: role.name, description: role.purpose, model: role.model ?? '',
          mode: modes[role.toolTemplate] ?? 'advise', version: role.version ?? '1', agentId: randomUUID(),
          instructions: role.instructions ?? '',
        }));
      }
      save();
      return reply(200, { sonetto: state.binding });
    }
    if (rest[0] === 'roles' && rest.length === 1 && req.method === 'GET') {
      return reply(200, { roles: state.roles });
    }
    if (rest[0] === 'roles' && rest.length === 1 && req.method === 'POST') {
      state.roles.push({ slug: body.slug, name: body.name, description: body.description,
        model: body.model ?? '', mode: body.mode ?? 'advise', version: '1', agentId: randomUUID(),
        instructions: body.instructions ?? '' });
      save();
      return reply(201, state.roles.at(-1));
    }
    if (rest[0] === 'role-settings' && rest.length === 1 && req.method === 'GET') {
      return reply(200, { roles: state.roles, projection: { roles: state.roles } });
    }
    if (rest[0] === 'role-settings' && rest.length === 2 && req.method === 'PUT') {
      const role = state.roles.find((item) => item.slug === rest[1]);
      if (!role) return reply(404, { error: 'not_found' });
      Object.assign(role, { instructions: body.instructions ?? role.instructions,
        model: body.model ?? role.model });
      save();
      return reply(200, role);
    }
    if (rest[0] === 'tasks') {
      if (rest.length === 1 && req.method === 'POST') {
        const current = state.currentRequestId ? state.tasks[state.currentRequestId] : undefined;
        if (current && current.dispatch.requestId !== body.requestId) {
          if (!current.invalidated || body.generation !== current.dispatch.generation + 1)
            return reply(409, { error: 'task_request_conflict' });
        }
        if (!current && body.generation !== 1) return reply(409, { error: 'task_request_conflict' });
        if (!state.tasks[body.requestId]) {
          state.tasks[body.requestId] = createTask(project, body);
          state.currentRequestId = body.requestId;
          save();
        }
        return reply(200, snapshot(project, state.tasks[body.requestId]));
      }
      const requestId = rest[1];
      const action = rest[2];
      const task = requestId ? state.tasks[requestId] : undefined;
      if (requestId && !task) return reply(404, { error: 'task_not_found' });
      if (action === 'invalidate') {
        task.invalidated = true;
        return reply(200, { status: 'invalidated', generation: task.dispatch.generation });
      }
      if (action === 'finalize') {
        finalizes += 1;
        if (config.finalizeDelayMs) await delay(config.finalizeDelayMs);
        if (config.failFinalizeFirst && finalizes === 1) return reply(503, { error: 'operation_incomplete' });
        task.released = true;
        if (config.alreadyFinalized) return reply(409, { error: 'already_finalized' });
        return reply(200, snapshot(project, task));
      }
      if (action === 'artifact') {
        artifactReads += 1;
        if (config.artifactDelayMs) await delay(config.artifactDelayMs);
        return reply(200, { ...artifact, sha: task.candidateSha, content });
      }
      if (rest.length === 2 && req.method === 'GET') return reply(200, snapshot(project, task));
    }
  }
  return reply(404, { error: 'not_found' });
});

server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ ready: true, port, token: token ? '<set>' : '<missing>', templates: templates.length }));
});
