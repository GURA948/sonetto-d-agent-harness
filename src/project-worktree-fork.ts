import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid, directoryDigest } from './project-admission.js';

export const worktreeForkIntents='harness_worktree_fork_intents';
export const worktreeSessions='harness_worktree_sessions';

export function initializeWorktreeForks(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${worktreeSessions}(
      sessionId TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),
      rootSessionId TEXT NOT NULL REFERENCES sessions(id),
      executionScopeId TEXT NOT NULL,
      origin INTEGER NOT NULL CHECK(origin IN (0,1)));
    CREATE INDEX IF NOT EXISTS harness_worktree_session_scope ON ${worktreeSessions}(executionScopeId);
    CREATE UNIQUE INDEX IF NOT EXISTS harness_worktree_scope_origin ON ${worktreeSessions}(executionScopeId) WHERE origin=1;
    CREATE TABLE IF NOT EXISTS ${worktreeForkIntents}(
      sourceSessionId TEXT NOT NULL REFERENCES sessions(id),requestId TEXT NOT NULL,
      rootSessionId TEXT NOT NULL REFERENCES sessions(id),turnId TEXT NOT NULL REFERENCES turns(id),
      childSessionId TEXT UNIQUE NOT NULL,executionScopeId TEXT UNIQUE NOT NULL,
      hostId TEXT NOT NULL,sourceFingerprint TEXT NOT NULL,placementFingerprint TEXT,
      directoryKey TEXT,workspaceAffinity TEXT,workerProofDigest TEXT,
      PRIMARY KEY(sourceSessionId,requestId));
    CREATE UNIQUE INDEX IF NOT EXISTS harness_worktree_operation ON ${worktreeForkIntents}(requestId);
    CREATE UNIQUE INDEX IF NOT EXISTS harness_worktree_directory ON ${worktreeForkIntents}(hostId,directoryKey)
      WHERE directoryKey IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS harness_worktree_affinity ON ${worktreeForkIntents}(hostId,workspaceAffinity)
      WHERE workspaceAffinity IS NOT NULL; `);
}
export type WorktreeScope = { sessionId:string; rootSessionId:string; executionScopeId:string; origin:0|1 };
export function worktreeScope(db:DatabaseSync,sessionId:string) {
  return db.prepare(`SELECT * FROM ${worktreeSessions} WHERE sessionId=?`).get(sessionId) as WorktreeScope|undefined;
}
export type WorktreeIntent = {
  sourceSessionId:string; requestId:string; rootSessionId:string; turnId:string; childSessionId:string; executionScopeId:string;
  hostId:string; sourceFingerprint:string; placementFingerprint:string|null; directoryKey:string|null;
  workspaceAffinity:string|null; workerProofDigest:string|null;
};
export function worktreeIntent(db:DatabaseSync,source:string,requestId:string) {
  return db.prepare(`SELECT * FROM ${worktreeForkIntents} WHERE sourceSessionId=? AND requestId=?`)
    .get(source,requestId) as WorktreeIntent|undefined;
}
export const invalidWorktreeFork=()=>new AppError('invalid_worktree_fork');
export const worktreeForkConflict=()=>new AppError('message_request_conflict',409);

type Prepare={action:'prepare';turnId:string};
type Commit={action:'commit';turnId:string;childSessionId:string;executionScopeId:string;hostId:string;
  directoryKey:string;workspaceAffinity:string;repositoryDigest:string;head:string;workerProofDigest:string};
export type WorktreeForkInput=Prepare|Commit;

function exactObject(value:unknown,fields:readonly string[]) {
  if (typeof value!=='object' || !value || Array.isArray(value) || Object.keys(value).length!==fields.length ||
      fields.some(field=>!Object.hasOwn(value,field))) throw invalidWorktreeFork();
  return value as Record<string,unknown>;
}
export function parseWorkerWorktree(value:unknown) {
  if (value===undefined) return;
  let row;
  try { row=exactObject(value,['version','executionScopeId','proof']); }
  catch { throw new AppError('worker_binding',403); }
  const {version,executionScopeId,proof}=row;
  if (version!==1 || typeof executionScopeId!=='string' || !admissionUuid.test(executionScopeId) ||
      typeof proof!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) throw new AppError('worker_binding',403);
  const bytes=Buffer.from(proof,'base64url');
  if (bytes.toString('base64url')!==proof) throw new AppError('worker_binding',403);
  return {executionScopeId,proofDigest:createHash('sha256').update(bytes).digest('hex')};
}
export function worktreeForkInput(value:unknown):WorktreeForkInput {
  const action=(value as {action?:unknown}|null)?.action;
  if (action==='prepare') {
    const row=exactObject(value,['action','turnId']);
    if (typeof row.turnId!=='string' || !admissionUuid.test(row.turnId)) throw invalidWorktreeFork();
    return {action,turnId:row.turnId};
  }
  const ids=['turnId','childSessionId','executionScopeId','hostId'];
  const digests=['directoryKey','workspaceAffinity','repositoryDigest','workerProofDigest'];
  const row=exactObject(value,['action','head',...ids,...digests]);
  if (action!=='commit' || typeof row.head!=='string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.head) ||
      ids.some(key=>typeof row[key]!=='string' || !admissionUuid.test(row[key])) ||
      digests.some(key=>typeof row[key]!=='string' || !directoryDigest.test(row[key]))) throw invalidWorktreeFork();
  return row as Commit;
}
export function placementFingerprint(input:Commit) {
  return createHash('sha256').update(JSON.stringify([input.executionScopeId,input.hostId,input.directoryKey,input.workspaceAffinity,
    input.repositoryDigest,input.head,input.workerProofDigest])).digest('hex');
}
export type WorktreeForkReceipt = Pick<WorktreeIntent,'requestId'|'sourceSessionId'|'turnId'|'childSessionId'|'executionScopeId'> &
  {version:1;status:'prepared'|'committed'};
export function worktreeReceipt(intent:Pick<WorktreeIntent,'requestId'|'sourceSessionId'|'turnId'|'childSessionId'|'executionScopeId'>,
  status:WorktreeForkReceipt['status']):WorktreeForkReceipt {
  const {requestId,sourceSessionId,turnId,childSessionId,executionScopeId}=intent;
  return {version:1,requestId,sourceSessionId,turnId,childSessionId,executionScopeId,status};
}
