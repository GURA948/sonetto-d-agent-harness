import type { StateStore } from './state.js';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import { PERMISSION_SCOPES } from './portability-schema.js';
import { strictFields } from './timetable-import.js';
import { HOUYUTING_RISK } from './development-sample.js';

export interface Permission { scope: string; version: string; granted: number; updatedAt: number }
export class PermissionService {
  constructor(readonly store: StateStore, private readonly now = Date.now) {}
  list() { return (this.store.db.prepare('SELECT * FROM permissions ORDER BY scope').all() as unknown as Permission[]).map((row) => ({ ...row, label: PERMISSION_SCOPES[row.scope as keyof typeof PERMISSION_SCOPES] })); }
  get(scope: string): Permission {
    const row = this.store.db.prepare('SELECT * FROM permissions WHERE scope=?').get(scope) as unknown as Permission | undefined;
    if (!row) throw new AppError('permission_not_found', 404); return row;
  }
  revision(): number { return Number((this.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM permission_audit').get() as { n: number }).n); }
  rememberTurn(turnId: string) { this.store.db.prepare('INSERT OR IGNORE INTO turn_authorizations VALUES(?,?)').run(turnId, this.revision()); }
  assertTurn(turnId: string): void {
    const row = this.store.db.prepare('SELECT revision FROM turn_authorizations WHERE turnId=?').get(turnId) as { revision: number } | undefined;
    if (!row || row.revision !== this.revision()) throw new AppError('permission_changed', 409);
  }
  bind(ownerType: string, ownerId: string, scope: string): void {
    const grant = this.get(scope); if (!grant.granted) throw new AppError('permission_revoked', 409);
    this.store.db.prepare('INSERT OR REPLACE INTO work_authorizations VALUES(?,?,?,?,?)').run(ownerType, ownerId, scope, grant.version, this.store.life.revision());
  }
  assertScope(scope: string): void { if (!this.get(scope).granted) throw new AppError('permission_revoked', 409); }
  check(ownerType: string, ownerId: string, scope: string): boolean {
    const grant = this.get(scope);
    const row = this.store.db.prepare('SELECT version,memoryRevision FROM work_authorizations WHERE ownerType=? AND ownerId=? AND scope=?').get(ownerType, ownerId, scope) as { version: string; memoryRevision: number } | undefined;
    // Old pre-P4 records can enter only while the original scope is still unmodified.
    if (!row && !this.store.db.prepare('SELECT 1 FROM permission_audit WHERE scope=?').get(scope) && grant.granted) { this.bind(ownerType, ownerId, scope); return true; }
    return Boolean(grant.granted && row?.version === grant.version && row.memoryRevision === this.store.life.revision());
  }
  assertWork(ownerType: string, ownerId: string, scope: string): void { if (!this.check(ownerType, ownerId, scope)) throw new AppError('permission_or_memory_changed', 409); }
  change(scope: string, raw: unknown): Permission {
    const value = strictFields(raw, ['version', 'decision']);
    const decision = value.decision;
    if (decision !== 'grant' && decision !== 'revoke') throw new AppError('explicit_permission_decision_required', 409);
    return this.store.atomic(() => {
      const old = this.get(scope); if (old.version !== value.version) throw new AppError('permission_stale', 409);
      const row = { scope, version: randomUUID(), granted: decision === 'grant' ? 1 : 0, updatedAt: this.now() };
      this.store.db.prepare('UPDATE permissions SET version=?,granted=?,updatedAt=? WHERE scope=?').run(row.version, row.granted, row.updatedAt, scope);
      this.store.db.prepare('INSERT INTO permission_audit(scope,version,action,at) VALUES(?,?,?,?)').run(scope, row.version, decision, row.updatedAt);
      // Replacement uses its task's bound development grant. Ordinary approvals use the global turn revision.
      const affectsReplacement = scope === 'development:local';
      if (affectsReplacement) {
        const pending = this.store.db.prepare(`SELECT a.id,a.operationId FROM approvals a JOIN operations o ON a.operationId=o.id
          WHERE o.risk=? AND a.status='pending'`).all(HOUYUTING_RISK) as { id: string; operationId: string }[];
        for (const approval of pending) {
          const operation = this.store.operation(approval.operationId);
          this.store.cancelApproval(approval.id);
          if (operation.status === 'waiting_approval') this.store.setOperation(operation.id, 'cancelled');
        }
      }
      this.store.db.prepare(`UPDATE approvals SET status='cancelled' WHERE status IN ('pending','approved')
        AND (?=1 OR NOT EXISTS(SELECT 1 FROM operations WHERE id=approvals.operationId AND risk=?))`)
        .run(Number(affectsReplacement), HOUYUTING_RISK);
      return row;
    });
  }
  audit() { return this.store.db.prepare('SELECT * FROM permission_audit ORDER BY seq DESC LIMIT 200').all(); }
}
