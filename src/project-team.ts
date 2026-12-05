import { initializeProjectTeamSchema } from './project-harness-schema.js';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import type { ProjectDelivery } from './project-delivery.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';

/** Product SDK pinned by this backend. The project-management experiment uses the rc.3 CLI. */
export const PRODUCT_DSH_SDK = '0.2.2-rc.1';
export const EXPERIMENT_DSH_CLI = '0.2.2-rc.3';

const codePattern = /^[a-z][a-z0-9-]{1,32}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const templates = new Set(['readonly', 'implement', 'review']);

export function dshSessionBoundary(sdk: string, cli: string): { mode: 'resume' | 'handoff'; reason: string } {
  if (sdk === cli) return { mode: 'resume', reason: '同一 DSH 世代，原员工会话可以续跑。' };
  if (sdk === PRODUCT_DSH_SDK && cli === EXPERIMENT_DSH_CLI) {
    return {
      mode: 'handoff',
      reason: '产品 SDK 与实验 CLI 各自持有原生会话和运行配置。跨宿主按原任务和回执交接，员工续作留在原 rc.3 CLI。',
    };
  }
  return { mode: 'handoff', reason: 'DSH 世代不同，原员工会话不能自动续跑。' };
}

type RoleRow = {
  project: string; code: string; version: string; name: string; instruction: string;
  toolTemplate: string; model: string; employeeId: string; requestId: string; fingerprint: string;
};
type TaskRow = {
  requestId: string; issue: string; run: string; employeeId: string; employeeSessionId: string;
  guraSessionId: string; turnId: string; workspaceId: string | null; mode: string; previousSessionId: string | null;
};

/**
 * Product ledger for one project's roles, employee attempts and SHA reviews.
 * Paperclip remains the experimental group ledger. This table is the product
 * mapping back to the original project, gura session and ProjectDelivery.
 */
export class ProjectTeam {
  constructor(private readonly store: StateStore) {
    initializeProjectTeamSchema(store.db);
  }

  createRole(project: string, requestId: string, input: Record<string, unknown>) {
    this.assertSameProject(project, input.project);
    const role = this.roleInput(input);
    const fingerprint = hashBytes(JSON.stringify([project, role]));
    return this.store.atomic(() => {
      const byRequest = this.store.db.prepare('SELECT * FROM project_team_roles WHERE project=? AND requestId=?').get(project, requestId) as RoleRow | undefined;
      if (byRequest) {
        if (byRequest.fingerprint !== fingerprint) throw new AppError('team_role_conflict', 409);
        return this.publicRole(byRequest);
      }
      const existing = this.store.db.prepare('SELECT * FROM project_team_roles WHERE project=? AND code=?').get(project, role.code) as RoleRow | undefined;
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new AppError('team_role_conflict', 409);
        return this.publicRole(existing);
      }
      const row: RoleRow = {
        project, ...role, version: randomUUID(), employeeId: randomUUID(), requestId, fingerprint,
      };
      this.store.db.prepare(`INSERT INTO project_team_roles
        (project,code,version,name,instruction,toolTemplate,model,employeeId,requestId,fingerprint,createdAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
        row.project, row.code, row.version, row.name, row.instruction, row.toolTemplate, row.model,
        row.employeeId, row.requestId, row.fingerprint, Date.now());
      return this.publicRole(row);
    });
  }

  listRoles(project: string) {
    const rows = this.store.db.prepare('SELECT * FROM project_team_roles WHERE project=? ORDER BY createdAt, code').all(project) as RoleRow[];
    return { roles: rows.map((row) => this.publicRole(row)) };
  }

  assign(project: string, turnId: string, requestId: string, guraSessionId: string, input: Record<string, unknown>) {
    this.assertSameProject(project, input.project);
    this.assertOpen(project);
    const roleCode = input.roleCode;
    const instruction = input.instruction;
    if (typeof roleCode !== 'string' || typeof instruction !== 'string' || !instruction.trim() || instruction.includes('\0') || instruction.length > 4000) {
      throw new AppError('invalid_team_task');
    }
    const workspaceId = input.workspaceId === undefined ? null : input.workspaceId;
    if (workspaceId !== null && (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 80)) throw new AppError('invalid_team_task');
    const hostSdk = typeof input.hostSdk === 'string' ? input.hostSdk : PRODUCT_DSH_SDK;
    const hostCli = typeof input.hostCli === 'string' ? input.hostCli : PRODUCT_DSH_SDK;
    const boundary = dshSessionBoundary(hostSdk, hostCli);
    const sessionReadable = input.sessionReadable !== false && boundary.mode === 'resume';
    const fingerprint = hashBytes(JSON.stringify([project, roleCode, instruction, workspaceId, hostSdk, hostCli, sessionReadable]));
    return this.store.atomic(() => {
      const prior = this.store.db.prepare('SELECT * FROM project_team_tasks WHERE requestId=?').get(requestId) as (TaskRow & { project: string; fingerprint: string }) | undefined;
      if (prior) {
        if (prior.project !== project || prior.fingerprint !== fingerprint) throw new AppError('team_task_conflict', 409);
        return this.publicTask(prior);
      }
      const role = this.store.db.prepare('SELECT * FROM project_team_roles WHERE project=? AND code=?').get(project, roleCode) as RoleRow | undefined;
      if (!role) throw new AppError('team_role_not_found', 404);
      const previous = this.store.db.prepare(`SELECT employeeSessionId FROM project_team_tasks
        WHERE project=? AND roleCode=? ORDER BY createdAt DESC LIMIT 1`).get(project, role.code) as { employeeSessionId: string } | undefined;
      const resume = Boolean(previous && sessionReadable);
      const row = {
        requestId, project, roleCode: role.code, issue: randomUUID(), run: randomUUID(), employeeId: role.employeeId,
        employeeSessionId: resume ? previous!.employeeSessionId : randomUUID(),
        previousSessionId: resume ? null : previous?.employeeSessionId ?? null,
        guraSessionId, turnId, workspaceId, fingerprint, mode: resume ? 'resume' : 'handoff',
      };
      this.store.db.prepare(`INSERT INTO project_team_tasks
        (requestId,project,roleCode,issue,run,employeeId,employeeSessionId,previousSessionId,guraSessionId,turnId,workspaceId,fingerprint,mode,createdAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        row.requestId, row.project, row.roleCode, row.issue, row.run, row.employeeId, row.employeeSessionId,
        row.previousSessionId, row.guraSessionId, row.turnId, row.workspaceId, row.fingerprint, row.mode, Date.now());
      return { ...this.publicTask(row), boundary };
    });
  }

  review(project: string, requestId: string, input: Record<string, unknown>) {
    this.assertSameProject(project, input.project);
    const issue = input.issue;
    const sha = input.sha;
    const decision = input.decision;
    const reason = input.reason;
    const reviewerCode = input.reviewerCode;
    if (typeof issue !== 'string' || typeof sha !== 'string' || !shaPattern.test(sha) ||
        (decision !== 'pass' && decision !== 'changes_requested') ||
        typeof reason !== 'string' || !reason.trim() || reason.length > 800 ||
        typeof reviewerCode !== 'string' || !codePattern.test(reviewerCode)) throw new AppError('invalid_team_review');
    const reviewer = this.store.db.prepare('SELECT toolTemplate FROM project_team_roles WHERE project=? AND code=?').get(project, reviewerCode) as { toolTemplate: string } | undefined;
    if (!reviewer || reviewer.toolTemplate !== 'review') throw new AppError('team_reviewer_required', 409);
    const task = this.store.db.prepare('SELECT issue FROM project_team_tasks WHERE project=? AND issue=?').get(project, issue);
    if (!task) throw new AppError('team_task_not_found', 404);
    const abandoned = input.abandoned === true ? 1 : 0;
    return this.store.atomic(() => {
      const prior = this.store.db.prepare('SELECT decision, reason, attemptId, abandoned FROM project_team_reviews WHERE project=? AND issue=? AND sha=? AND decision=?')
        .get(project, issue, sha, decision) as { decision: string; reason: string; attemptId: string; abandoned: number } | undefined;
      if (prior) {
        if (prior.reason !== reason || prior.abandoned !== abandoned) throw new AppError('team_review_conflict', 409);
        return { issue, sha, decision: prior.decision, attemptId: prior.attemptId, target: this.target(project) };
      }
      this.store.db.prepare(`INSERT INTO project_team_reviews
        (project,issue,sha,decision,reason,reviewerCode,attemptId,abandoned,createdAt) VALUES(?,?,?,?,?,?,?,?,?)`).run(
        project, issue, sha, decision, reason, reviewerCode, requestId, abandoned, Date.now());
      return { issue, sha, decision, attemptId: requestId, target: this.target(project) };
    });
  }

  deliver(project: string, source: string, input: Record<string, unknown>, delivery: ProjectDelivery, clean: (text: string) => string) {
    this.assertSameProject(project, input.project);
    this.assertOpen(project);
    const issue = input.issue;
    const sha = input.sha;
    const attemptId = input.attemptId;
    if (typeof issue !== 'string' || typeof sha !== 'string' || !shaPattern.test(sha) || typeof attemptId !== 'string') {
      throw new AppError('invalid_team_delivery');
    }
    return this.store.atomic(() => {
      const review = this.store.db.prepare(`SELECT decision, abandoned FROM project_team_reviews
        WHERE project=? AND issue=? AND sha=? AND attemptId=?`).get(project, issue, sha, attemptId) as { decision: string; abandoned: number } | undefined;
      if (!review || review.decision !== 'pass') throw new AppError('team_sha_not_accepted', 409);
      if (review.abandoned) throw new AppError('team_attempt_abandoned', 409);
      const current = this.target(project);
      if (current && current !== sha) throw new AppError('team_sha_not_current', 409);
      const existing = this.store.db.prepare('SELECT source, receipt FROM project_team_deliveries WHERE project=? AND sha=?').get(project, sha) as { source: string; receipt: string } | undefined;
      if (existing) {
        if (existing.source !== source) throw new AppError('team_delivery_conflict', 409);
        return { sha, source, receipt: existing.receipt, delivered: true };
      }
      if (!current) this.store.db.prepare('INSERT INTO project_team_targets VALUES(?,?)').run(project, sha);
      const receipt = delivery.plan(project, {
        source, jobs: [source], summary: typeof input.summary === 'string' ? input.summary : `已验收 ${sha}`,
      }, clean);
      const encoded = JSON.stringify(receipt);
      this.store.db.prepare('INSERT INTO project_team_deliveries VALUES(?,?,?,?)').run(project, sha, source, encoded);
      return { sha, source, receipt: encoded, delivered: true };
    });
  }

  private target(project: string): string | null {
    return (this.store.db.prepare('SELECT sha FROM project_team_targets WHERE project=?').get(project) as { sha: string } | undefined)?.sha ?? null;
  }

  private assertOpen(project: string) {
    if (this.store.db.prepare('SELECT 1 FROM harness_paused_projects WHERE project=?').get(project)) throw new AppError('project_paused', 409);
  }

  private assertSameProject(project: string, requested: unknown) {
    if (requested !== undefined && requested !== project) throw new AppError('project_scope_mismatch', 403);
  }

  private roleInput(input: Record<string, unknown>) {
    const model = input.model === undefined ? 'gateway-default' : input.model;
    if (typeof input.code !== 'string' || !codePattern.test(input.code) || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80 ||
        typeof input.instruction !== 'string' || !input.instruction.trim() || input.instruction.length > 4000 ||
        typeof input.toolTemplate !== 'string' || !templates.has(input.toolTemplate) ||
        typeof model !== 'string' || !/^(gateway-default|[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/.test(model)) {
      throw new AppError('invalid_team_role');
    }
    return { code: input.code, name: input.name.trim(), instruction: input.instruction.trim(), toolTemplate: input.toolTemplate, model };
  }

  private publicRole(row: RoleRow) {
    return {
      project: row.project, code: row.code, version: row.version, name: row.name, instruction: row.instruction,
      toolTemplate: row.toolTemplate, model: row.model, employeeId: row.employeeId,
    };
  }

  private publicTask(row: { requestId: string; issue: string; run: string; employeeId: string; employeeSessionId: string; previousSessionId: string | null; guraSessionId: string; turnId: string; workspaceId: string | null; mode: string }) {
    return {
      requestId: row.requestId, issue: row.issue, run: row.run, employeeId: row.employeeId,
      employeeSessionId: row.employeeSessionId, previousSessionId: row.previousSessionId,
      guraSessionId: row.guraSessionId, turnId: row.turnId, workspaceId: row.workspaceId, mode: row.mode,
    };
  }
}
