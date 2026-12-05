import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export type CodexProbeResult = { status: 'available'; version: string; runtimeTested: false } | { status: 'skipped'; reason: string };
type ProbeRun = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) => Promise<string>;
/** Version only: no login/auth status, API calls, thread creation or credential-home reads. */
export async function probeCodex(run: ProbeRun = (command, args, options) => new Promise((resolve, reject) => {
  execFile(command, args, options, (error, stdout) => error ? reject(error) : resolve(stdout));
})): Promise<CodexProbeResult> {
  try {
    const output = await run('codex', ['--version'], { env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 3000, maxBuffer: 4096 });
    const version = /^codex(?:-cli)?\s+(\d+\.\d+\.\d+(?:[-.][a-zA-Z0-9.-]+)?)\s*$/.exec(output.trim())?.[1];
    return version ? { status: 'available', version, runtimeTested: false } : { status: 'skipped', reason: output.trim() ? '本机版本输出无法安全识别；未运行执行器。' : '本机子进程输出不可用（可能是沙箱管道限制）；未运行执行器。' };
  } catch { return { status: 'skipped', reason: '本机未安装 CLI、调用受限或版本检查失败；未登录、未运行网络任务。' }; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void probeCodex().then((result) => process.stdout.write(`${JSON.stringify(result)}\n`));
