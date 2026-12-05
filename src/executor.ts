import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { grantArgs, launcherPath, probe, LAUNCHER_FAILURE_EXIT } from '@deepseek-ai/node-addon-system/landlock-run';
import type { AppConfig } from './config.js';
import { textRedactor } from './logger.js';
import { runtimeReadRoots } from './workspace.js';

export interface ExecutionRequest {
  readonly command: string; readonly cwd: string; readonly workspaceRoot: string;
  readonly timeoutMs: number; readonly allowOverwrite: boolean; readonly signal: AbortSignal;
}
export interface ExecutionResult {
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'blocked' | 'unknown';
  stdout: string; stderr: string; exitCode: number | null; truncated: boolean;
}

/** Future executors must keep the same cancellation, bounds and isolation contract. */
export interface CommandExecutor {
  available(): boolean;
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
  close(): Promise<void>;
}

export class LocalExecutor implements CommandExecutor {
  private enforcement: boolean | undefined;
  private readonly active = new Map<AbortController, Promise<ExecutionResult>>();
  private closing = false;
  private readonly redact: (value: string) => string;
  private readonly captureBytes: number;
  constructor(private readonly config: Pick<AppConfig, 'outputMaxBytes'>, secrets: readonly string[] = []) {
    this.redact = textRedactor(secrets);
    this.captureBytes = config.outputMaxBytes + Math.max(256, ...secrets.map((value) => Buffer.byteLength(value)));
  }

  available(): boolean {
    return this.enforcement ??= process.platform === 'linux' && probe(launcherPath(), { timeoutMs: 2000 }) === 'full';
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    if (this.closing || request.signal.aborted) return this.empty('cancelled');
    if (!this.available()) return this.empty('blocked');
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal]);
    const task = this.run({ ...request, signal });
    this.active.set(controller, task);
    try { return await task; } finally { this.active.delete(controller); }
  }

  private empty(status: ExecutionResult['status']): ExecutionResult {
    return { status, stdout: '', stderr: '', exitCode: null, truncated: false };
  }

  private async run(request: ExecutionRequest): Promise<ExecutionResult> {
    const roots = await runtimeReadRoots();
    if (request.signal.aborted) return this.empty('cancelled');
    const args = [
      ...grantArgs({ readOnly: [...new Set(roots)], readWrite: [request.workspaceRoot, '/dev/null'] }),
      '--', '/bin/bash', '--noprofile', '--norc', ...(request.allowOverwrite ? [] : ['-C']), '-c', request.command,
    ];
    return await new Promise<ExecutionResult>((resolve) => {
      let kept = 0, seen = 0;
      const out: Buffer[] = [], err: Buffer[] = [];
      let timedOut = false, cancelled = false;
      const child = spawn(launcherPath(), args, {
        cwd: request.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        // No credentials, .env loading, shell startup files or inherited execution overrides.
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: request.workspaceRoot, TMPDIR: request.workspaceRoot, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      });
      const collect = (parts: Buffer[], data: Buffer) => {
        seen += data.length;
        const slice = data.subarray(0, Math.max(0, this.captureBytes - kept));
        if (slice.length) { parts.push(slice); kept += slice.length; }
      };
      child.stdout.on('data', (data: Buffer) => collect(out, data));
      child.stderr.on('data', (data: Buffer) => collect(err, data));
      const kill = () => {
        if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } }
      };
      const onAbort = () => { cancelled = true; kill(); };
      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) onAbort();
      const timer = setTimeout(() => { timedOut = true; kill(); }, request.timeoutMs);
      // A shell cannot leave an ordinary background descendant behind after it exits.
      child.once('exit', kill);
      child.once('error', () => { /* The close event settles with an opaque failure. */ });
      child.once('close', (code) => {
        clearTimeout(timer);
        request.signal.removeEventListener('abort', onAbort);
        const stdout = Buffer.from(this.redact(Buffer.concat(out).toString('utf8')));
        const stderr = Buffer.from(this.redact(Buffer.concat(err).toString('utf8')));
        const rawErr = Buffer.concat(err).toString('utf8');
        const blocked = code === LAUNCHER_FAILURE_EXIT && /^landlock-run: (?:landlock is not enforced|landlock ruleset error|exec failed|out of memory)\b/m.test(rawErr);
        const status = cancelled ? 'cancelled' : timedOut ? 'timed_out' : blocked ? 'blocked' : code === 0 ? 'succeeded' : 'failed';
        const limit = this.config.outputMaxBytes;
        const prefix = (value: Buffer, max: number) => new TextDecoder().decode(value.subarray(0, max), { stream: true });
        const outText = prefix(stdout, limit);
        resolve({ status, stdout: outText,
          stderr: prefix(stderr, Math.max(0, limit - Buffer.byteLength(outText))), exitCode: code,
          truncated: seen > limit || stdout.length + stderr.length > limit });
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    const tasks = [...this.active.entries()];
    for (const [controller] of tasks) controller.abort();
    await Promise.allSettled(tasks.map(([, task]) => task));
  }
}
