import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

// Match create_project_file's UTF-8 limit. The receipt never contains the file bytes.
const maxFileBytes = 2 * 1024 * 1024;
const maxPathBytes = 512;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

interface FileArtifactReceipt { relativePath: string; size: number; sha256: string }
interface FileArtifactRow extends FileArtifactReceipt {
  id: string; activityId: string; executor: 'Vertin' | 'Sonetto'; affinity: string; created: number; outputHash: string;
}

function createdFile(output: string): FileArtifactReceipt | undefined {
  try {
    const { file, sha256, artifact } = JSON.parse(output);
    const path: unknown = artifact?.relativePath;
    const size: unknown = artifact?.sizeBytes;
    if (typeof path !== 'string' || typeof file !== 'string' || file.replaceAll('\\', '/') !== path ||
        Buffer.byteLength(path) > maxPathBytes || /[\\:\x00-\x1f\x7f]/.test(path) ||
        path.split('/').some(part => !part || part === '.' || part === '..') ||
        typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > maxFileBytes ||
        typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return;
    return { relativePath: path, size, sha256 };
  } catch { /* A legacy, malformed or clipped tool result cannot produce an artifact. */ }
}

export function rememberCreatedFile(db: DatabaseSync, job: string, activityId: string, output: string,
  scope: { executor: 'Vertin' | 'Sonetto'; affinity: string }, created: number, protect: (value: string) => string) {
  const artifact = createdFile(output);
  if (!artifact || protect(artifact.relativePath) !== artifact.relativePath) return;
  db.prepare(`INSERT OR IGNORE INTO harness_workbench_file_artifacts
    (job,activityId,id,relativePath,size,sha256,executor,affinity,created,outputHash) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(job, activityId, randomUUID(), artifact.relativePath, artifact.size, artifact.sha256,
      scope.executor, scope.affinity, created, digest(output));
}

export function workbenchFileArtifacts(db: DatabaseSync, job: string, events: readonly Record<string, SQLOutputValue>[], protect: (value: string) => string) {
  const completed = new Map<string, string>();
  for (const { id, name, output, failed, ended } of events) {
    if (name === 'create_project_file' && failed === 0 && typeof ended === 'number' && typeof id === 'string' && typeof output === 'string')
      completed.set(id, output);
  }
  if (!completed.size) return {};
  const rows = db.prepare(`SELECT id,activityId,relativePath,size,sha256,executor,affinity,created,outputHash
    FROM harness_workbench_file_artifacts WHERE job=? AND activityId IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
    .all(job, JSON.stringify([...completed.keys()])) as unknown as FileArtifactRow[];
  const artifacts = rows.flatMap(row => {
    const output = completed.get(row.activityId);
    if (!output || row.outputHash !== digest(output) || protect(row.relativePath) !== row.relativePath) return [];
    return [{ id: row.id, ref: `urn:sonetto:project-file-artifact:${row.id}`, activityId: row.activityId, sourceTurnId: job,
      name: row.relativePath.split('/').at(-1)!, relativePath: row.relativePath, type: 'file' as const,
      mime: 'text/plain' as const, size: row.size, sha: row.sha256, created: row.created,
      source: { executor: row.executor, workspaceAffinity: row.affinity } }];
  });
  return artifacts.length ? { projectFileArtifacts: artifacts } : {};
}
