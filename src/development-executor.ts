/** Only structured metadata crosses this seam. No account tokens, raw CLI logs or shell requests. */
export type ExecutorKind = 'mock' | 'codex' | 'dsh' | 'zcode';
export interface ExecutorInstruction { id: string; revision: number; text: string }
export interface ExecutorHandle { threadId: string; workspace: string }
export interface InstructionReceipt { instructionId: string; turnId: string }
export interface ExecutorSnapshot extends ExecutorHandle {
  turnId: string | null;
  phase: 'running' | 'completed' | 'interrupted' | 'blocked' | 'unknown';
  owned: boolean;
  sequence: string;
  receipts: InstructionReceipt[];
  /** A blocked snapshot can also contain an authoritative failed turn. */
  terminal?: true;
}
export interface ExecutorLaunch { workspace: string; instruction: ExecutorInstruction }
export interface ExecutorLookup {
  threadId?: string;
  workspace?: string;
  /** Inspect only metadata and the exact submitted instructions during cancellation. */
  cancellation?: { instructions: readonly ExecutorInstruction[] };
  beforeMaterialize?: BeforeDispatch;
}
export type BeforeDispatch = () => void;
export class ExecutorFault extends Error {
  constructor(readonly reason: 'busy' | 'ended' | 'unavailable' | 'unknown' | 'not_dispatched') { super(reason); }
}
export interface DevelopmentExecutor {
  readonly kind: ExecutorKind;
  readonly capabilities: { steer: boolean; interrupt: boolean; offline: boolean };
  discover(query: ExecutorLookup, signal: AbortSignal): Promise<ExecutorSnapshot[]>;
  start(request: ExecutorLaunch, signal: AbortSignal, beforeDispatch?: BeforeDispatch): Promise<ExecutorSnapshot>;
  inspect(handle: ExecutorHandle, signal: AbortSignal, beforeMaterialize?: BeforeDispatch): Promise<ExecutorSnapshot>;
  continue(handle: ExecutorHandle, instruction: ExecutorInstruction, signal: AbortSignal, beforeDispatch?: BeforeDispatch): Promise<ExecutorSnapshot>;
  steer(handle: ExecutorHandle, turnId: string, instruction: ExecutorInstruction, signal: AbortSignal, beforeDispatch?: BeforeDispatch): Promise<InstructionReceipt>;
  interrupt(handle: ExecutorHandle, turnId: string, signal: AbortSignal): Promise<'interrupted' | 'ended' | 'unknown'>;
  collect(handle: ExecutorHandle, signal: AbortSignal): Promise<readonly string[]>;
  recover(handle: ExecutorHandle, signal: AbortSignal): Promise<ExecutorSnapshot>;
  stop(handle: ExecutorHandle, signal: AbortSignal): Promise<'stopped' | 'external' | 'unknown'>;
  close(): Promise<void>;
}

/** Future runtime implementations must satisfy this same contract; none are silently substituted. */
export const RESERVED_EXECUTORS = ['dsh', 'zcode'] as const;
export interface FormalDeployment {
  deploy(request: { taskId: string; version: string; targetRevision: string }): Promise<never>;
}
