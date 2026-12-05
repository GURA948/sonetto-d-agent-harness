import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRequire } from 'node:module';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { PRODUCT_DSH_SDK, EXPERIMENT_DSH_CLI, dshSessionBoundary } from '../dist/project-team.js';
import { fixture } from './helpers.mjs';

const require = createRequire(import.meta.url);
const analyst = { code: 'analyst', name: '测试分析员', instruction: '只读检查合成输入', toolTemplate: 'readonly', model: 'gateway-default' };
const reviewer = { code: 'reviewer', name: '独立验收', instruction: '只按冻结 SHA 决定', toolTemplate: 'review', model: 'gateway-default' };

function context(store) {
  const project = 'Focus summary';
  const env = {
    MUSE_HARNESS_PROJECT: project, MUSE_HARNESS_SECRETARIES: '1',
    MUSE_HARNESS_SONETTO_TOKEN: randomUUID(), MUSE_HARNESS_VERTIN_TOKEN: randomUUID(),
  };
  const chat = ProjectHarnessChat.configured(store, env);
  const work = chat.ensureProject(project).sessions;
  const task = chat.send(work.Sonetto, '做一个只含合成输入的汇总');
  const worker = randomUUID();
  assert.equal(chat.claim('Sonetto', project, worker).job.id, task.id);
  const action = (operation, payload, id = randomUUID()) => chat.projectAction('Sonetto', task.id, { worker, id, operation, payload });
  return { chat, project, task, worker, action };
}

test('a project owner can register a role once, assign it, review by SHA and deliver once', async (t) => {
  const { store } = await fixture(t);
  const { chat, project, task, action } = context(store);
  const roleRequest = randomUUID();
  const created = action('createTeamRole', analyst, roleRequest);
  assert.equal(action('createTeamRole', analyst, roleRequest).employeeId, created.employeeId);
  assert.equal(action('listTeamRoles', {}).roles.length, 1);
  assert.throws(() => action('createTeamRole', { ...analyst, name: '另一名' }, roleRequest), /team_role_conflict/);
  assert.throws(() => action('createTeamRole', { ...analyst, project: 'other-project' }), /project_scope_mismatch/);
  action('createTeamRole', reviewer);

  const assignment = action('assignTeamTask', { roleCode: 'analyst', instruction: '汇总第一列', workspaceId: 'workspace-1' });
  assert.equal(assignment.guraSessionId, chat.ensureProject(project).sessions.Sonetto);
  assert.equal(assignment.turnId, task.id);
  assert.equal(assignment.mode, 'handoff');
  const again = action('assignTeamTask', { roleCode: 'analyst', instruction: '汇总第二列' });
  assert.equal(again.employeeSessionId, assignment.employeeSessionId);
  assert.equal(again.mode, 'resume');
  assert.equal(again.previousSessionId, null);

  const crossed = action('assignTeamTask', {
    roleCode: 'analyst', instruction: '实验 CLI 不能续原会话', hostSdk: PRODUCT_DSH_SDK, hostCli: EXPERIMENT_DSH_CLI,
  });
  assert.equal(crossed.mode, 'handoff');
  assert.notEqual(crossed.employeeSessionId, assignment.employeeSessionId);
  assert.equal(crossed.previousSessionId, again.employeeSessionId);
  assert.equal(crossed.boundary.mode, 'handoff');

  const oldSha = 'a'.repeat(40);
  const newSha = 'b'.repeat(40);
  const rejected = action('reviewTeamSha', {
    issue: assignment.issue, sha: oldSha, decision: 'changes_requested', reason: '引号未闭合', reviewerCode: 'reviewer',
  });
  assert.equal(rejected.target, null);
  assert.throws(() => action('deliverTeamResult', { issue: assignment.issue, sha: oldSha, attemptId: rejected.attemptId, summary: '不应交付' }), /team_sha_not_accepted/);
  const passed = action('reviewTeamSha', {
    issue: assignment.issue, sha: newSha, decision: 'pass', reason: '新 SHA 通过同一检查', reviewerCode: 'reviewer',
  });
  const delivered = action('deliverTeamResult', { issue: assignment.issue, sha: newSha, attemptId: passed.attemptId, summary: '汇总已验收' });
  const repeated = action('deliverTeamResult', { issue: assignment.issue, sha: newSha, attemptId: passed.attemptId, summary: '汇总已验收' });
  assert.equal(repeated.receipt, delivered.receipt);
  assert.equal(store.db.prepare('SELECT sha FROM project_team_targets WHERE project=?').get(project).sha, newSha);
  const abandoned = action('reviewTeamSha', {
    issue: assignment.issue, sha: 'c'.repeat(40), decision: 'pass', reason: '废弃尝试', reviewerCode: 'reviewer', abandoned: true,
  });
  assert.throws(() => action('deliverTeamResult', { issue: assignment.issue, sha: 'c'.repeat(40), attemptId: abandoned.attemptId, summary: '晚到结果' }), /team_attempt_abandoned/);
  store.db.prepare('INSERT INTO harness_paused_projects VALUES(?)').run(project);
  assert.throws(() => action('assignTeamTask', { roleCode: 'analyst', instruction: '暂停后不得再派' }), /project_paused/);
});

test('product SDK rc.1 does not resume an rc.3 CLI session file', () => {
  const installed = require('@deepseek-ai/dsh/package.json').version;
  assert.equal(installed, PRODUCT_DSH_SDK);
  assert.equal(dshSessionBoundary(installed, installed).mode, 'resume');
  assert.equal(dshSessionBoundary(installed, EXPERIMENT_DSH_CLI).mode, 'handoff');
});
