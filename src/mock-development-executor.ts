import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { StateStore } from './state.js';
import { sampleResult, writeSynthetic, ARTIFACT_PATHS } from './development-artifacts.js';
import { HOUYUTING_WORKSPACE } from './development-sample.js';
import { HOUYUTING } from './fixtures/houyuting.js';
import { ExecutorFault, type BeforeDispatch, type DevelopmentExecutor, type ExecutorHandle, type ExecutorInstruction, type ExecutorLaunch, type ExecutorSnapshot, type InstructionReceipt } from './development-executor.js';

interface MockRun extends ExecutorSnapshot { finishAt: number; instructions: ExecutorInstruction[] }
/** Durable invented tasks. Advancing this adapter never starts a process or sends a network request. */
export class MockDevelopmentExecutor implements DevelopmentExecutor {
  readonly kind = 'mock' as const;
  readonly capabilities = { steer: true, interrupt: true, offline: true };
  constructor(readonly store: StateStore, private readonly now = Date.now, readonly roundMs = 1200) {}
  private runs(): MockRun[] { return (this.store.db.prepare('SELECT payload FROM development_mock_runs ORDER BY rowid').all() as { payload: string }[]).map((row) => JSON.parse(row.payload) as MockRun); }
  private get(handle: ExecutorHandle): MockRun {
    const row = this.runs().find((run) => run.threadId === handle.threadId && run.workspace === handle.workspace);
    if (!row) throw new ExecutorFault('unavailable'); return row;
  }
  private save(row: MockRun): void { this.store.db.prepare('INSERT INTO development_mock_runs VALUES(?,?,?) ON CONFLICT(threadId) DO UPDATE SET payload=excluded.payload').run(row.threadId, row.workspace, JSON.stringify(row)); }
  private snapshot(row: MockRun): ExecutorSnapshot { const { finishAt: _, instructions: __, ...snapshot } = row; return structuredClone(snapshot); }
  async seedExternal(workspace: string, running = true): Promise<ExecutorSnapshot> {
    const old = this.runs().find((row) => row.workspace === workspace); if (old) return this.snapshot(old);
    const row: MockRun = { threadId: `mock-existing-${randomUUID()}`, workspace, turnId: randomUUID(), phase: running ? 'running' : 'completed',
      owned: false, sequence: '1', receipts: [], instructions: [], finishAt: this.now() + this.roundMs * 3 };
    await writeSynthetic(workspace, sampleResult([])); this.save(row); return this.snapshot(row);
  }
  async discover(query: { threadId?: string; workspace?: string }, signal: AbortSignal): Promise<ExecutorSnapshot[]> {
    signal.throwIfAborted();
    return this.runs().filter((row) => (!query.threadId || row.threadId === query.threadId) && (!query.workspace || row.workspace === query.workspace)).map((row) => this.snapshot(row));
  }
  async start(request: ExecutorLaunch, signal: AbortSignal, beforeDispatch?: BeforeDispatch): Promise<ExecutorSnapshot> {
    signal.throwIfAborted(); beforeDispatch?.();
    const old = this.runs().find((row) => row.workspace === request.workspace);
    if (old) {
      if (old.receipts.some((receipt) => receipt.instructionId === request.instruction.id)) return this.snapshot(old);
      throw new ExecutorFault('busy');
    }
    const turnId = randomUUID();
    const row: MockRun = { threadId: `mock-${randomUUID()}`, workspace: request.workspace, turnId, phase: 'running', owned: true,
      sequence: '1', receipts: [{ instructionId: request.instruction.id, turnId }], instructions: [request.instruction], finishAt: this.now() + this.roundMs };
    this.save(row); return this.snapshot(row);
  }
  async inspect(handle: ExecutorHandle, signal: AbortSignal, beforeMaterialize?: BeforeDispatch): Promise<ExecutorSnapshot> {
    signal.throwIfAborted(); let row = this.get(handle);
    if (row.phase === 'running' && this.now() >= row.finishAt) {
      // Check again after IO: an interrupt/cancel or steering request wins over a late completion.
      const revision = row.sequence;
      const result = sampleResult(row.instructions, HOUYUTING_WORKSPACE.test(basename(row.workspace)) && row.instructions[0]?.text === HOUYUTING.intent);
      if (row.instructions[0]?.text.includes('演练产物错误') && !row.instructions.at(-1)?.text.includes('修复')) result.tasks = [];
      beforeMaterialize?.(); await writeSynthetic(row.workspace, result);
      signal.throwIfAborted(); row = this.get(handle);
      if (row.sequence === revision && row.phase === 'running') { row.phase = 'completed'; row.sequence = String(Number(row.sequence) + 1); this.save(row); }
    }
    return this.snapshot(row);
  }
  async continue(handle: ExecutorHandle, instruction: ExecutorInstruction, signal: AbortSignal, beforeDispatch?: BeforeDispatch): Promise<ExecutorSnapshot> {
    signal.throwIfAborted(); beforeDispatch?.(); const row = this.get(handle);
    if (row.receipts.some((receipt) => receipt.instructionId === instruction.id)) return this.snapshot(row);
    if (row.phase === 'running') throw new ExecutorFault('busy');
    if (!['completed', 'interrupted'].includes(row.phase)) throw new ExecutorFault('unknown');
    const turnId = randomUUID(); row.turnId = turnId; row.owned = true; row.phase = 'running'; row.sequence = String(Number(row.sequence) + 1);
    row.finishAt = this.now() + this.roundMs; row.instructions.push(instruction); row.receipts.push({ instructionId: instruction.id, turnId });
    this.save(row); return this.snapshot(row);
  }
  async steer(handle: ExecutorHandle, turnId: string, instruction: ExecutorInstruction, signal: AbortSignal, beforeDispatch?: BeforeDispatch): Promise<InstructionReceipt> {
    signal.throwIfAborted(); beforeDispatch?.(); const row = this.get(handle);
    const old = row.receipts.find((receipt) => receipt.instructionId === instruction.id); if (old) return old;
    if (!row.owned) throw new ExecutorFault('busy');
    if (row.phase !== 'running' || this.now() >= row.finishAt || row.turnId !== turnId) throw new ExecutorFault('ended');
    const receipt = { instructionId: instruction.id, turnId }; row.instructions.push(instruction); row.receipts.push(receipt);
    row.sequence = String(Number(row.sequence) + 1); this.save(row); return receipt;
  }
  async interrupt(handle: ExecutorHandle, turnId: string, signal: AbortSignal) {
    signal.throwIfAborted(); const row = this.get(handle);
    if (!row.owned) return 'unknown' as const;
    if (row.phase !== 'running' || row.turnId !== turnId) return 'ended' as const;
    row.phase = 'interrupted'; row.sequence = String(Number(row.sequence) + 1); this.save(row); return 'interrupted' as const;
  }
  async collect(_handle: ExecutorHandle, signal: AbortSignal) { signal.throwIfAborted(); return ARTIFACT_PATHS; }
  async recover(handle: ExecutorHandle, signal: AbortSignal) { return this.inspect(handle, signal); }
  finishExternalStop(handle: ExecutorHandle, turnId: string, signal: AbortSignal): void {
    signal.throwIfAborted(); const row = this.get(handle);
    if (row.turnId !== turnId || row.owned || row.phase !== 'running' || this.now() < row.finishAt) return;
    // The external simulation already wrote its files when seeded.
    row.phase = 'completed'; row.sequence = String(Number(row.sequence) + 1); this.save(row);
  }
  async stop(handle: ExecutorHandle, signal: AbortSignal) {
    signal.throwIfAborted(); const row = this.get(handle);
    if (row.phase !== 'running') return 'stopped' as const;
    if (!row.owned) {
      if (this.now() < row.finishAt) return 'external' as const;
      const snapshot = await this.inspect(handle, signal); return snapshot.phase === 'completed' ? 'stopped' as const : 'unknown' as const;
    }
    await this.interrupt(handle, row.turnId!, signal); return 'stopped' as const;
  }
  async close() { /* Durable synthetic runs survive a closed client or service. */ }
}
