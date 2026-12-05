import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { installedBindingRevision } from './installed-gateway.mjs';

const maxFileBytes = 2 * 1024 * 1024; // H's create_project_file UTF-8 bound.
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const artifactRef = 'urn:sonetto:project-file-artifact:';
const relativePath = z.string().refine(path => Buffer.byteLength(path) <= 512 &&
  !/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..'));

export const projectFileArtifact = z.strictObject({
  id: z.uuid(), ref: z.string(), activityId: z.string().min(1).max(512), sourceTurnId: z.uuid(),
  name: z.string().min(1).max(512), relativePath, type: z.literal('file'), mime: z.literal('text/plain'),
  size: z.number().int().min(0).max(maxFileBytes), sha: sha256, created: z.number().int().nonnegative(),
  source: z.strictObject({ executor: z.enum(['Vertin', 'Sonetto']), workspaceAffinity: z.string().min(1).max(1024) }),
}).refine(value => value.ref === artifactRef + value.id && value.name === value.relativePath.split('/').at(-1));
export type ProjectFileArtifact = z.infer<typeof projectFileArtifact>;

export const projectArtifactTarget = z.strictObject({
  rowId: z.number().int().positive(), artifactVersionId: z.uuid(), sourceTurnId: z.uuid(),
  activityId: z.string().min(1).max(512), ref: z.string(),
}).refine(value => value.ref === artifactRef + value.artifactVersionId);
export type ProjectArtifactTarget = z.infer<typeof projectArtifactTarget>;

const copySchema = z.strictObject({
  version: z.literal(1), enrollmentId: z.uuid(), rootSessionId: z.uuid(), project: z.string().min(1),
  executor: z.literal('Vertin'), workspaceAffinity: z.string().min(1).max(1024), machineDigest: sha256,
  workspaceDigest: sha256, generation: z.uuid().nullable(),
});
type Copy = z.infer<typeof copySchema>;
const copyResponse = z.strictObject({ workerCopyDescriptor: copySchema });

export function protectedProjectCopy(file: string, workspace: string, binding: {origin: string; session: string; project: string}) {
  // The installed launcher forwards this only from trusted Main's live-verified DPAPI attachment.
  const env = process.env;
  if (!env.SONETTO_INSTALLED_WORKER_COPY || !sha256.safeParse(env.SONETTO_INSTALLED_BINDING_SHA256).success) return;
  try {
    const selected = installedBindingRevision(file, env);
    const copy = copySchema.parse(JSON.parse(env.SONETTO_INSTALLED_WORKER_COPY));
    if (selected.origin !== binding.origin || selected.session !== binding.session || selected.project !== binding.project ||
        copy.rootSessionId !== selected.session || copy.project !== selected.project ||
        copy.workspaceDigest !== hash(JSON.stringify(['sonetto-worker-copy-v1', selected.session, selected.project, 'workspace', workspace]))) return;
    const stillBound = () => installedBindingRevision(file, env).revision === selected.revision;
    return { copy, stillBound };
  } catch { return; }
}

export function matchesProjectCopy(copy: Copy, response: unknown) {
  const current = copyResponse.safeParse(response);
  return current.success && JSON.stringify(current.data.workerCopyDescriptor) === JSON.stringify(copy);
}

export async function readVerifiedProjectArtifact(workspace: string, artifact: ProjectFileArtifact): Promise<string> {
  const parts = artifact.relativePath.split('/');
  const path = join(workspace, ...parts);
  const inspect = async () => {
    if (await realpath(workspace) !== workspace || relative(workspace, await realpath(path)).split(sep).join('/') !== artifact.relativePath)
      throw Error('project_artifact_unavailable');
    let current = workspace;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (!(await lstat(current)).isDirectory()) throw Error('project_artifact_unavailable');
    }
    const file = await lstat(path, { bigint: true });
    if (!file.isFile() || file.ino === 0n || file.size !== BigInt(artifact.size)) throw Error('project_artifact_unavailable');
    return file;
  };

  const before = await inspect();
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const initial = await fd.stat({ bigint: true });
    const unchanged = (current: typeof initial) => current.isFile() && current.dev === initial.dev && current.ino === initial.ino &&
      current.size === BigInt(artifact.size) && current.mtimeNs === initial.mtimeNs && current.ctimeNs === initial.ctimeNs;
    if (!unchanged(before) || !unchanged(await inspect())) throw Error('project_artifact_unavailable');
    const buffer = Buffer.alloc(artifact.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await fd.read(buffer, count, buffer.length - count, count);
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    const bytes = buffer.subarray(0, count);
    if (count !== artifact.size || !unchanged(await fd.stat({ bigint: true })) || !unchanged(await inspect()) || hash(bytes) !== artifact.sha)
      throw Error('project_artifact_unavailable');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { await fd.close(); }
}
