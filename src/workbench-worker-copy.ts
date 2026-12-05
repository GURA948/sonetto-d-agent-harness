import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;

type Scope = { rootSessionId: string; project: string; affinity: string; generation: string | null; rootVersion: string };
type Enrollment = Scope & { enrollmentId: string; machineDigest: string; workspaceDigest: string; confirmedAt: number };

function descriptor(row: Enrollment) {
  return { version: 1 as const, enrollmentId: row.enrollmentId, rootSessionId: row.rootSessionId, project: row.project,
    executor: 'Vertin' as const, workspaceAffinity: row.affinity, machineDigest: row.machineDigest,
    workspaceDigest: row.workspaceDigest, generation: row.generation };
}

export function registerWorkerCopy(db: DatabaseSync, request: unknown, scope: Scope, now: number) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || (request as Record<string, unknown>).version !== 1) return {};
  const { rootSessionId, machineDigest, workspaceDigest } = request as Record<string, unknown>;
  const context = { version: 1 as const, rootSessionId: scope.rootSessionId, project: scope.project };
  if (rootSessionId !== scope.rootSessionId || typeof machineDigest !== 'string' || !sha256.test(machineDigest) ||
      typeof workspaceDigest !== 'string' || !sha256.test(workspaceDigest)) return { workerCopyContext: context };
  const old = db.prepare(`SELECT * FROM harness_worker_copy_enrollments WHERE rootSessionId=? AND machineDigest=?`)
    .get(scope.rootSessionId,machineDigest) as Enrollment | undefined;
  const unchanged = old && old.project === scope.project && old.affinity === scope.affinity &&
    old.workspaceDigest === workspaceDigest && old.generation === scope.generation && old.rootVersion === scope.rootVersion;
  const enrollmentId = unchanged ? old.enrollmentId : randomUUID();
  if (!unchanged) {
    db.prepare(`INSERT INTO harness_worker_copy_enrollments VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(rootSessionId,machineDigest) DO UPDATE SET project=excluded.project,enrollmentId=excluded.enrollmentId,
        affinity=excluded.affinity,workspaceDigest=excluded.workspaceDigest,generation=excluded.generation,confirmedAt=excluded.confirmedAt,rootVersion=excluded.rootVersion`)
      .run(scope.rootSessionId,machineDigest,scope.project,enrollmentId,scope.affinity,workspaceDigest,scope.generation,now,scope.rootVersion);
  }
  return { workerCopyDescriptor: descriptor({ ...scope,machineDigest,workspaceDigest,enrollmentId,confirmedAt:now }) };
}

export function confirmedWorkerCopy(db: DatabaseSync, rootSessionId: string, project: string, rootVersion: string, enrollmentId: unknown) {
  if (typeof enrollmentId !== 'string' || !uuid.test(enrollmentId)) return;
  const row = db.prepare(`SELECT * FROM harness_worker_copy_enrollments WHERE rootSessionId=? AND project=? AND enrollmentId=?`)
    .get(rootSessionId,project,enrollmentId) as Enrollment | undefined;
  const generation = db.prepare("SELECT generation FROM harness_worker_generations WHERE assistant='Vertin'").get()?.generation ?? null;
  if (!row || row.generation !== generation || row.rootVersion !== rootVersion) return;
  return descriptor(row);
}
