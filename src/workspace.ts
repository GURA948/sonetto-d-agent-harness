import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/** Shared with startup checks so a runtime read grant can never expose control data. */
export async function runtimeReadRoots(): Promise<string[]> {
  const roots: string[] = [];
  for (const path of ['/usr/bin', '/usr/lib', '/usr/lib64', '/bin', '/lib', '/lib64', process.execPath, '/etc/ld.so.cache', '/etc/localtime', '/dev/urandom']) {
    try { roots.push(await realpath(path)); } catch { /* Optional runtime file/directory. */ }
  }
  return [...new Set(roots)];
}

export async function prepareDirectories(config: AppConfig): Promise<void> {
  const control = join(config.dataDir, 'control');
  for (const path of [config.dataDir, control, config.dshHome, config.workspaceDir, join(config.dataDir, 'runtime-home')]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const root = await realpath(config.workspaceDir);
  const runtimeRoots = await runtimeReadRoots();
  // The command tree must never contain the controller, credentials, or app code.
  for (const path of [control, config.dshHome, join(config.dataDir, 'runtime-home'), fileURLToPath(new URL('../', import.meta.url))]) {
    const canonical = await realpath(path);
    if (inside(root, canonical) || (path !== fileURLToPath(new URL('../', import.meta.url)) && inside(canonical, root))) {
      throw new AppError('workspace_overlaps_control_data');
    }
    if (runtimeRoots.some((runtime) => inside(runtime, canonical))) throw new AppError('control_data_overlaps_system_runtime');
  }
}

export class Workspace {
  private constructor(readonly configuredRoot: string, readonly root: string) {}

  static async open(path: string): Promise<Workspace> {
    return new Workspace(path, await realpath(path));
  }

  async cwd(path = '.'): Promise<string> {
    if (await realpath(this.configuredRoot) !== this.root) throw new AppError('workspace_changed');
    const candidate = resolve(this.root, path);
    if (!inside(this.root, candidate)) throw new AppError('outside_workspace');
    const canonical = await realpath(candidate).catch(() => { throw new AppError('invalid_workdir'); });
    if (!inside(this.root, canonical) || !(await lstat(canonical)).isDirectory()) throw new AppError('outside_workspace');
    return canonical;
  }

  /** Metadata only: detect changed approval targets, symlink escapes and hard-link aliases. */
  async snapshot(): Promise<string> {
    await this.cwd();
    const hash = createHash('sha256');
    let count = 0;
    const walk = async (path: string): Promise<void> => {
      if (++count > 20_000) throw new AppError('workspace_too_large_to_verify');
      const stat = await lstat(path, { bigint: true });
      hash.update(JSON.stringify([relative(this.root, path), ...[stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]));
      if (stat.isSymbolicLink()) {
        const target = await realpath(path).catch(() => { throw new AppError('invalid_workspace_link'); });
        if (!inside(this.root, target)) throw new AppError('outside_workspace_link');
        hash.update(target);
      } else if (stat.isFile() && stat.nlink > 1n) {
        throw new AppError('workspace_hardlink');
      } else if (stat.isDirectory()) {
        for (const name of (await readdir(path)).sort()) await walk(join(path, name));
      } else if (!stat.isFile()) {
        throw new AppError('workspace_special_file');
      }
    };
    await walk(this.root);
    return hash.digest('hex');
  }
}
