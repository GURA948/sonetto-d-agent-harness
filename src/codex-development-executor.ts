import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { ExecutorFault, type BeforeDispatch, type DevelopmentExecutor, type ExecutorHandle, type ExecutorInstruction, type ExecutorLaunch, type ExecutorLookup, type ExecutorSnapshot, type InstructionReceipt } from './development-executor.js';
import { ARTIFACT_PATHS, writeSynthetic, type SyntheticResult } from './development-artifacts.js';
import { textRedactor } from './logger.js';
import { inside } from './workspace.js';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface CodexRpc {
  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  notify(method: string, params: Record<string, unknown>): void;
  close(): Promise<void>;
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const identifier = (value: unknown): string => { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new ExecutorFault('unknown'); return value; };

/** Explicit opt-in transport, never constructed by the app's P3-A mock runtime or default tests. */
export class StdioCodexRpc implements CodexRpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private seq = 0;
  private buffer = '';
  private closed = false;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  constructor(options: { binary?: string; credentialHome: string; cwd: string; projectRoot: string }) {
    // Authentication remains owned by the official CLI outside the project. Never create/copy credentials here.
    const credentialHome = realpathSync(options.credentialHome), project = realpathSync(options.projectRoot), cwd = realpathSync(options.cwd);
    if (inside(project, credentialHome) || inside(cwd, credentialHome) || inside(credentialHome, cwd)) throw new ExecutorFault('unavailable');
    this.child = spawn(options.binary || 'codex', ['-c', 'model="gpt-6.1-sol"', '-c', 'model_reasoning_effort="max"', 'app-server', '--listen', 'stdio://'], {
      cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: credentialHome, CODEX_HOME: credentialHome, LANG: 'C.UTF-8' },
    });
    // Raw stderr and deltas may contain credentials or private source text. They are never logged or exposed.
    this.child.stderr.resume(); this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.receive(chunk));
    this.child.once('error', () => this.fail()); this.child.once('close', () => this.fail());
    this.child.stdin.on('error', () => this.fail());
  }
  private fail() { this.closed = true; for (const item of this.pending.values()) item.reject(new ExecutorFault('unknown')); this.pending.clear(); }
  private receive(chunk: string) {
    this.buffer += chunk;
    if (this.buffer.length > 1_048_576) { void this.close(); return; }
    let end: number;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
      try {
        const value = object(JSON.parse(line));
        if (typeof value.id === 'number' && this.pending.has(value.id) && !value.method) {
          const pending = this.pending.get(value.id)!; this.pending.delete(value.id);
          if (value.error) {
            // Only classify known protocol failures. Never return native errors/messages to callers.
            const message = String(object(value.error).message ?? '');
            pending.reject(new ExecutorFault(/active writer/i.test(message) ? 'busy' : /no active turn|turn.*(?:not active|mismatch|completed)/i.test(message) ? 'ended' : 'unknown'));
          } else pending.resolve(value.result);
        } else if ((typeof value.id === 'number' || typeof value.id === 'string') && typeof value.method === 'string') {
          // This synthetic read-only adapter has no authority to grant CLI actions or ask for credentials.
          this.child.stdin.write(`${JSON.stringify({ id: value.id, error: { code: -32000, message: 'P3-A action not authorized' } })}\n`);
        }
      } catch { void this.close(); }
    }
  }
  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (this.closed || signal.aborted) return Promise.reject(new ExecutorFault('unavailable'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); signal.removeEventListener('abort', abort); reject(new ExecutorFault('unknown')); }, 5000);
      const abort = () => { this.pending.delete(id); clearTimeout(timer); reject(new ExecutorFault('unknown')); };
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve: (value) => { clearTimeout(timer); signal.removeEventListener('abort', abort); resolve(value); }, reject: (error) => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(error); } });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }
  notify(method: string, params: Record<string, unknown>) { if (!this.closed) this.child.stdin.write(`${JSON.stringify({ method, params })}\n`); }
  async close() { if (this.child.pid) { try { process.kill(-this.child.pid, 'SIGKILL'); } catch { /* Exited. */ } } this.fail(); }
}

/** Official App Server lifecycle, restricted to invented static artifact proposals in this package. */
export class CodexDevelopmentExecutor implements DevelopmentExecutor {
  readonly kind = 'codex' as const;
  readonly capabilities = { steer: true, interrupt: true, offline: false };
  private initialized: Promise<void> | undefined;
  private readonly owned = new Set<string>();
  private readonly received = new Map<string, InstructionReceipt[]>();
  private readonly materialized = new Set<string>();
  private readonly clean: (value: string) => string;
  constructor(private readonly rpc: CodexRpc, private readonly workspaceRoot: string, secrets: readonly string[] = []) { this.clean = textRedactor(secrets); }
  private async init(signal: AbortSignal) {
    this.initialized ??= (async () => { await this.rpc.request('initialize', { clientInfo: { name: 'muse_local', title: 'MUSE LOCAL', version: '0.1.0' } }, signal); this.rpc.notify('initialized', {}); })().catch((error: unknown) => { this.initialized = undefined; throw error; });
    await this.initialized;
  }
  private location(path: string): string { const canonical = realpathSync(path); if (!inside(realpathSync(this.workspaceRoot), canonical) || canonical !== resolve(path)) throw new ExecutorFault('unavailable'); return canonical; }
  private async request(method: string, params: Record<string, unknown>, signal: AbortSignal, beforeDispatch?: BeforeDispatch) {
    await this.init(signal); signal.throwIfAborted(); beforeDispatch?.();
    return object(await this.rpc.request(method, params, signal));
  }
  private input(instruction: ExecutorInstruction) {
    if (this.clean(instruction.text) !== instruction.text) throw new ExecutorFault('unavailable');
    return [{ type: 'text', text: `[MUSE-INSTRUCTION:${instruction.id}:${instruction.revision}] ${instruction.text}\n仅处理虚构纸星清单。不要调用工具、命令、网络、账号或部署。输出且只输出 JSON：synthetic=true，title，至少两项 tasks（id、title、completed），instructions（保留本会话全部 MUSE-INSTRUCTION 的 id、revision、text；text 仅取标记后的用户要求，不含本说明）。不要声称已经写文件；控制器仅将合规结果写入固定演练文件。` }];
  }
  private defaults(workspace: string) { return { cwd: this.location(workspace), model: 'gpt-6.1-sol', approvalPolicy: 'never', sandbox: 'read-only', config: { model_reasoning_effort: 'max' } }; }
  private async snapshot(thread: Record<string, unknown>, workspace: string, signal: AbortSignal, { cancellation, beforeMaterialize }: ExecutorLookup): Promise<ExecutorSnapshot> {
    const threadId = identifier(thread.id);
    if (typeof thread.cwd !== 'string' || this.location(thread.cwd) !== this.location(workspace)) throw new ExecutorFault('unavailable');
    const turns = Array.isArray(thread.turns) ? thread.turns.map(object) : [], last = turns.at(-1);
    const receipts = [...(this.received.get(threadId) ?? [])];
    const submitted = cancellation && new Map(cancellation.instructions.map((instruction) => [this.input(instruction)[0]!.text, instruction.id]));
    for (const turn of turns) for (const item of Array.isArray(turn.items) ? turn.items.map(object) : []) {
      if (item.type !== 'userMessage') continue;
      for (const content of Array.isArray(item.content) ? item.content.map(object) : []) {
        if (typeof content.text !== 'string') continue;
        if (submitted) {
          const instructionId = submitted.get(content.text);
          if (content.type !== 'text' || !instructionId) continue;
          const turnId = identifier(turn.id);
          if (!receipts.some((receipt) => receipt.instructionId === instructionId && receipt.turnId === turnId)) receipts.push({ instructionId, turnId });
          continue;
        }
        for (const match of content.text.matchAll(/\[MUSE-INSTRUCTION:([0-9a-f-]{36}):(\d+)\]/g)) {
          if (!receipts.some((receipt) => receipt.instructionId === match[1])) receipts.push({ instructionId: match[1]!, turnId: identifier(turn.id) });
        }
      }
    }
    const active = object(thread.status).type === 'active' || last?.status === 'inProgress';
    const phase = active ? 'running' : last?.status === 'completed' ? 'completed' : last?.status === 'interrupted' ? 'interrupted' : last?.status === 'failed' ? 'blocked' : 'unknown';
    if (!cancellation && phase === 'completed' && last && this.owned.has(threadId) && !this.materialized.has(identifier(last.id))) {
      const messages = (Array.isArray(last.items) ? last.items.map(object) : []).filter((item) => item.type === 'agentMessage');
      const text = messages.at(-1)?.text;
      // A bounded structured proposal is rendered through our own static template, never served as arbitrary CLI HTML.
      try {
        if (typeof text !== 'string' || text.length > 65536 || this.clean(text) !== text) throw new Error();
        const result = object(JSON.parse(text)) as unknown as SyntheticResult;
        if (result.synthetic !== true || typeof result.title !== 'string' || result.title.length > 100 || !Array.isArray(result.tasks) || result.tasks.length > 20 || !Array.isArray(result.instructions) || result.instructions.length > 100
          || result.tasks.some((task) => !task || !/^[a-z0-9_-]{1,50}$/.test(task.id) || typeof task.title !== 'string' || task.title.length > 200 || typeof task.completed !== 'boolean')
          || result.instructions.some((item) => !item || !/^[0-9a-f-]{36}$/.test(item.id) || typeof item.text !== 'string' || item.text.length > 1000 || !Number.isSafeInteger(item.revision))) throw new Error();
        const safe: SyntheticResult = { synthetic: true, title: result.title,
          tasks: result.tasks.map(({ id, title, completed }) => ({ id, title, completed })),
          instructions: result.instructions.map(({ id, revision, text }) => ({ id, revision, text })) };
        signal.throwIfAborted(); beforeMaterialize?.(); await writeSynthetic(workspace, safe); this.materialized.add(identifier(last.id));
      } catch { /* Completion remains a claim; the supervisor will reject missing/incorrect actual files. */ }
    }
    return { threadId, workspace, turnId: last ? identifier(last.id) : null, phase, owned: this.owned.has(threadId), sequence: `${last?.id ?? 'unknown'}:${last?.status ?? object(thread.status).type}`, receipts,
      ...(cancellation && phase === 'blocked' && last?.status === 'failed' ? { terminal: true as const } : {}) };
  }
  async discover(query: ExecutorLookup, signal: AbortSignal): Promise<ExecutorSnapshot[]> {
    if (query.threadId) {
      const result = await this.request('thread/read', { threadId: identifier(query.threadId), includeTurns: true }, signal), thread = object(result.thread);
      if (thread.id !== query.threadId) throw new ExecutorFault('unknown');
      return [await this.snapshot(thread, query.workspace ?? String(thread.cwd), signal, query)];
    }
    if (!query.workspace) return [];
    const result = await this.request('thread/list', { cwd: this.location(query.workspace), limit: 100 }, signal);
    if (query.cancellation && result.nextCursor) return [];
    const threads = Array.isArray(result.data) ? result.data.map(object) : [];
    return await Promise.all(threads.filter((thread) => thread.cwd === query.workspace).map(async (thread) => (await this.discover({ ...query, threadId: identifier(thread.id) }, signal))[0]!));
  }
  async start(request: ExecutorLaunch, signal: AbortSignal, beforeDispatch?: BeforeDispatch) {
    const result = await this.request('thread/start', this.defaults(request.workspace), signal, beforeDispatch), threadId = identifier(object(result.thread).id);
    this.owned.add(threadId); return this.begin({ threadId, workspace: request.workspace }, request.instruction, signal, beforeDispatch);
  }
  private async begin(handle: ExecutorHandle, instruction: ExecutorInstruction, signal: AbortSignal, beforeDispatch?: BeforeDispatch): Promise<ExecutorSnapshot> {
    const result = await this.request('turn/start', { threadId: handle.threadId, input: this.input(instruction), model: 'gpt-6.1-sol', effort: 'max', approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } }, signal, beforeDispatch);
    const turnId = identifier(object(result.turn).id), receipts = this.received.get(handle.threadId) ?? [];
    if (!receipts.some((receipt) => receipt.instructionId === instruction.id)) receipts.push({ instructionId: instruction.id, turnId }); this.received.set(handle.threadId, receipts);
    return { ...handle, turnId, phase: 'running', owned: true, sequence: `${turnId}:inProgress`, receipts };
  }
  async inspect(handle: ExecutorHandle, signal: AbortSignal, beforeMaterialize?: BeforeDispatch) {
    return (await this.discover({ ...handle, ...(beforeMaterialize ? { beforeMaterialize } : {}) }, signal))[0]!;
  }
  async continue(handle: ExecutorHandle, instruction: ExecutorInstruction, signal: AbortSignal, beforeDispatch?: BeforeDispatch) {
    // Resume is the authoritative writer check, including notLoaded external threads. Never fork as fallback.
    await this.request('thread/resume', { threadId: handle.threadId, ...this.defaults(handle.workspace), excludeTurns: true }, signal, beforeDispatch);
    this.owned.add(handle.threadId); return this.begin(handle, instruction, signal, beforeDispatch);
  }
  async steer(handle: ExecutorHandle, turnId: string, instruction: ExecutorInstruction, signal: AbortSignal, beforeDispatch?: BeforeDispatch) {
    if (!this.owned.has(handle.threadId)) throw new ExecutorFault('busy');
    const result = await this.request('turn/steer', { threadId: handle.threadId, expectedTurnId: turnId, input: this.input(instruction) }, signal, beforeDispatch);
    const receipt = { instructionId: instruction.id, turnId: identifier(result.turnId) };
    if (receipt.turnId !== turnId) throw new ExecutorFault('unknown');
    const receipts = this.received.get(handle.threadId) ?? []; if (!receipts.some((item) => item.instructionId === instruction.id)) receipts.push(receipt); this.received.set(handle.threadId, receipts); return receipt;
  }
  async interrupt(handle: ExecutorHandle, turnId: string, signal: AbortSignal) {
    if (!this.owned.has(handle.threadId)) return 'unknown' as const;
    try { await this.request('turn/interrupt', { threadId: handle.threadId, turnId }, signal); }
    catch (error) { if (error instanceof ExecutorFault && error.reason === 'ended') return 'ended' as const; throw error; }
    const settled = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
    // RPC acknowledgement is not proof that the old writer has exited its turn yet.
    try {
      while (!settled.aborted) {
        const [snapshot] = await this.discover({ ...handle, cancellation: { instructions: [] } }, settled);
        if (!snapshot || snapshot.turnId !== turnId) return 'unknown' as const;
        if (snapshot.phase === 'interrupted') return 'interrupted' as const;
        if (snapshot.phase === 'completed') return 'ended' as const;
        if (snapshot.phase !== 'running') return 'unknown' as const;
        await delay(25, undefined, { signal: settled });
      }
    } catch { /* The caller must inspect again, never assume cancellation completed. */ }
    return 'unknown' as const;
  }
  async collect(_handle: ExecutorHandle, signal: AbortSignal) { signal.throwIfAborted(); return ARTIFACT_PATHS; }
  async recover(handle: ExecutorHandle, signal: AbortSignal) { return this.inspect(handle, signal); }
  async stop(handle: ExecutorHandle, signal: AbortSignal) {
    const snapshot = await this.inspect(handle, signal); if (snapshot.phase !== 'running') return snapshot.phase === 'unknown' ? 'unknown' as const : 'stopped' as const;
    if (!this.owned.has(handle.threadId)) return 'external' as const;
    return await this.interrupt(handle, snapshot.turnId!, signal) === 'unknown' ? 'unknown' as const : 'stopped' as const;
  }
  async close() { await this.rpc.close(); this.owned.clear(); }
}
