import { createHash, randomUUID } from 'node:crypto';

/**
 * Trusted identity seam: reuse H PhoneInstallations.authenticate(credential), which returns the
 * server-issued installationId. A hello declaration is never the source of identity.
 */
export interface NodeCredentialVerifier {
  authenticate(credential: string): string | undefined;
  isActive(installationId: string): boolean;
}

export interface NodeBindingStore {
  get(installationId: string): string | undefined;
  set(installationId: string, nodeId: string): void;
}

/** Process-local bindings only; P1-20b replaces this with the persisted registration binding. */
export class MemoryNodeBindingStore implements NodeBindingStore {
  #entries = new Map<string, string>();
  get(installationId: string) { return this.#entries.get(installationId); }
  set(installationId: string, nodeId: string) { this.#entries.set(installationId, nodeId); }
}

export type CapabilityPolicyEntry = { id: string; revision: string; write: boolean };
export type NodeHello = {
  proto: string;
  nodeInfo?: { name?: string };
  capabilities: { id: string; revision: string }[];
  manifestRevision: string;
};
export type OpenConnectionInput = { credential: string; hello: NodeHello };
export type ConnectionAck = { nodeId: string; connectionEpoch: string; heartbeatMs: number; approvedRevision: string };
export type OpenResult = { ok: true; ack: ConnectionAck } | { ok: false; reason: string };
export type InvokeInput = {
  nodeId: string; epoch: string; taskId: string; capabilityId: string; revision: string; requestKey?: string;
};
export type InvokeResult = { ok: true; mode: 'read' | 'write'; requestKey?: string } | { ok: false; reason: string };
export type WriteState = 'pending' | 'outcome_unknown' | 'acknowledged';
/** Only the synthetic request key, connection generation and state; never params or screenshots. */
export type WriteSnapshot = { requestKey: string; nodeId: string; epoch: string; state: WriteState };
export type EffectiveCapability = { id: string; revision: string; write: boolean };

const capabilityId = /^[a-z][a-zA-Z0-9_.]{0,63}$/;
const revision = /^[A-Za-z0-9._:-]{1,64}$/;
const taskIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const requestKeyPattern = /^[A-Za-z0-9_-]{1,128}$/;
const HEARTBEAT_MS = 15_000;
const taskKey = (taskId: string, nodeId: string) => `${taskId}\u0000${nodeId}`;

function parseCapabilities(hello: NodeHello): Map<string, string> | undefined {
  if (!hello || hello.proto !== 'sonetto-node/1' ||
      typeof hello.manifestRevision !== 'string' || !revision.test(hello.manifestRevision) ||
      !Array.isArray(hello.capabilities)) return;
  const caps = new Map<string, string>();
  for (const cap of hello.capabilities) {
    if (!cap || typeof cap.id !== 'string' || !capabilityId.test(cap.id) ||
        typeof cap.revision !== 'string' || !revision.test(cap.revision) || caps.has(cap.id)) return;
    caps.set(cap.id, cap.revision);
  }
  return caps;
}

/**
 * Private state core for Device Hub. It owns verified identity, per-node connection generations,
 * the four-way capability intersection and an in-memory write ledger. No WS, no real dispatch.
 * There is deliberately no configurable instance nonce: every construction (a process start) draws
 * a fresh random generation namespace, so a restarted process cannot accept a previous epoch.
 */
export class NodeRegistry {
  #verifier: NodeCredentialVerifier;
  #nonce: string;
  #bindings: NodeBindingStore;
  #policy = new Map<string, CapabilityPolicyEntry>();
  #approved = new Map<string, Map<string, string>>();
  #grants = new Map<string, Map<string, string>>();
  #connections = new Map<string, { installationId: string; epoch: string }>();
  #advertised = new Map<string, Map<string, string>>();
  #known = new Set<string>();
  #revoked = new Set<string>();
  #ledger = new Map<string, { nodeId: string; epoch: string; state: WriteState }>();
  #legacyPending = true;
  #counter = 0;

  constructor(options: {
    verifier: NodeCredentialVerifier;
    bindings?: NodeBindingStore;
    deploymentPolicy?: CapabilityPolicyEntry[];
  }) {
    this.#verifier = options.verifier;
    this.#nonce = randomUUID();
    this.#bindings = options.bindings ?? new MemoryNodeBindingStore();
    for (const entry of options.deploymentPolicy ?? []) {
      if (!capabilityId.test(entry.id) || !revision.test(entry.revision)) throw new Error('invalid_deployment_policy');
      this.#policy.set(entry.id, { id: entry.id, revision: entry.revision, write: entry.write === true });
    }
  }

  /** Authenticate the credential first; only the verified installationId selects the stable nodeId. */
  openConnection(input: OpenConnectionInput): OpenResult {
    const installationId = this.#verifier.authenticate(input.credential);
    if (!installationId || !this.#verifier.isActive(installationId)) return { ok: false, reason: 'unauthenticated' };
    let nodeId = this.#bindings.get(installationId);
    if (!nodeId) {
      nodeId = randomUUID();
      this.#bindings.set(installationId, nodeId);
    }
    if (this.#revoked.has(nodeId)) return { ok: false, reason: 'revoked' };
    const caps = parseCapabilities(input.hello);
    if (!caps) return { ok: false, reason: 'invalid_hello' };
    const previous = this.#connections.get(nodeId);
    if (previous) this.#expire(previous.epoch);
    const epoch = `${this.#nonce}:${++this.#counter}`;
    this.#connections.set(nodeId, { installationId, epoch });
    this.#advertised.set(nodeId, caps);
    this.#known.add(nodeId);
    return { ok: true, ack: { nodeId, connectionEpoch: epoch, heartbeatMs: HEARTBEAT_MS, approvedRevision: this.#fingerprint(nodeId) } };
  }

  /** A reconnect replaces only this nodeId's connection; any pending write stays with its old epoch. */
  closeConnection(nodeId: string, epoch: string): boolean {
    const current = this.#connections.get(nodeId);
    if (!current || current.epoch !== epoch) return false;
    this.#connections.delete(nodeId);
    this.#expire(epoch);
    return true;
  }

  approveCapability(nodeId: string, capability: { id: string; revision: string }): boolean {
    if (!this.#known.has(nodeId) || this.#revoked.has(nodeId)) return false;
    if (!capabilityId.test(capability.id) || !revision.test(capability.revision)) return false;
    let approved = this.#approved.get(nodeId);
    if (!approved) this.#approved.set(nodeId, approved = new Map());
    approved.set(capability.id, capability.revision);
    return true;
  }

  revokeCapability(nodeId: string, capabilityIdToRevoke: string): boolean {
    return this.#approved.get(nodeId)?.delete(capabilityIdToRevoke) === true;
  }

  grantTaskCapability(input: { taskId: string; nodeId: string; capabilityId: string; revision: string }): boolean {
    if (!this.#known.has(input.nodeId) || this.#revoked.has(input.nodeId)) return false;
    if (!taskIdPattern.test(input.taskId) || !capabilityId.test(input.capabilityId) || !revision.test(input.revision)) return false;
    const key = taskKey(input.taskId, input.nodeId);
    let granted = this.#grants.get(key);
    if (!granted) this.#grants.set(key, granted = new Map());
    granted.set(input.capabilityId, input.revision);
    return true;
  }

  revokeNode(nodeId: string): void {
    this.#revoked.add(nodeId);
    const current = this.#connections.get(nodeId);
    if (current) {
      this.#connections.delete(nodeId);
      this.#expire(current.epoch);
    }
  }

  /**
   * Currently dispatchable capabilities only: advertised ∩ approved ∩ deployment policy ∩ task grant,
   * pinned to one revision, and only while this node has a live, active installation connection.
   * An offline or deactivated node projects nothing rather than looking sendable.
   */
  effectiveCapabilities(nodeId: string, taskId: string): EffectiveCapability[] {
    if (this.#revoked.has(nodeId)) return [];
    const connection = this.#connections.get(nodeId);
    if (!connection || !this.#verifier.isActive(connection.installationId)) return [];
    const advertised = this.#advertised.get(nodeId);
    const approved = this.#approved.get(nodeId);
    const granted = this.#grants.get(taskKey(taskId, nodeId));
    if (!advertised || !approved || !granted) return [];
    const effective: EffectiveCapability[] = [];
    for (const [id, entry] of this.#policy) {
      if (advertised.get(id) === entry.revision && approved.get(id) === entry.revision && granted.get(id) === entry.revision) {
        effective.push({ id, revision: entry.revision, write: entry.write });
      }
    }
    return effective;
  }

  /** Gate a trusted dispatch. Writes are journaled in memory before anything would be sent. */
  invoke(input: InvokeInput): InvokeResult {
    if (this.#revoked.has(input.nodeId)) return { ok: false, reason: 'revoked' };
    const connection = this.#connections.get(input.nodeId);
    if (!connection) return { ok: false, reason: 'not_connected' };
    if (connection.epoch !== input.epoch) return { ok: false, reason: 'stale_epoch' };
    if (!this.#verifier.isActive(connection.installationId)) return { ok: false, reason: 'revoked' };
    const entry = this.#policy.get(input.capabilityId);
    if (!entry || this.#advertised.get(input.nodeId)?.get(input.capabilityId) !== entry.revision ||
        this.#approved.get(input.nodeId)?.get(input.capabilityId) !== entry.revision) {
      return { ok: false, reason: 'capability_not_effective' };
    }
    if (input.revision !== entry.revision) return { ok: false, reason: 'capability_version_mismatch' };
    if (this.#grants.get(taskKey(input.taskId, input.nodeId))?.get(input.capabilityId) !== entry.revision) {
      return { ok: false, reason: 'task_not_granted' };
    }
    if (!entry.write) return { ok: true, mode: 'read' };
    if (this.#legacyPending) return { ok: false, reason: 'legacy_write_pending' };
    if (!input.requestKey || !requestKeyPattern.test(input.requestKey)) return { ok: false, reason: 'request_key_required' };
    if (this.#ledger.has(input.requestKey)) return { ok: false, reason: 'duplicate_request' };
    for (const write of this.#ledger.values()) {
      if (write.nodeId === input.nodeId && write.state !== 'acknowledged') return { ok: false, reason: 'node_write_unresolved' };
    }
    this.#ledger.set(input.requestKey, { nodeId: input.nodeId, epoch: input.epoch, state: 'pending' });
    return { ok: true, mode: 'write', requestKey: input.requestKey };
  }

  /**
   * Trusted reconciliation entry only: a human/operator record or an adapter that has already
   * authenticated and matched the original frame. evidenceKey is a matching request reference,
   * NOT a credential and not a signature; a raw WS self-report must not be passed through here.
   * Another node, another generation or a fake receipt cannot settle the entry, and a completed
   * request cannot be confirmed a second time.
   */
  reconcileWrite(input: { nodeId: string; epoch: string; requestKey: string; evidenceKey: string }): boolean {
    const entry = this.#ledger.get(input.requestKey);
    if (!entry || entry.nodeId !== input.nodeId || entry.epoch !== input.epoch) return false;
    if (input.evidenceKey !== input.requestKey || entry.state === 'acknowledged') return false;
    entry.state = 'acknowledged';
    return true;
  }

  /**
   * Unknown legacy journal state fails closed: while the trusted upstream has not explicitly said
   * `false`, no new write is accepted. The unresolved legacy slot is never attributed to a node.
   */
  setLegacyWritePending(pending: boolean): void { this.#legacyPending = pending !== false; }

  writeLog(): WriteSnapshot[] {
    return [...this.#ledger.entries()].map(([requestKey, entry]) =>
      ({ requestKey, nodeId: entry.nodeId, epoch: entry.epoch, state: entry.state }));
  }

  /** Pending writes of a closed or superseded generation become outcome_unknown; never resent. */
  #expire(epoch: string): void {
    for (const entry of this.#ledger.values()) {
      if (entry.epoch === epoch && entry.state === 'pending') entry.state = 'outcome_unknown';
    }
  }

  #fingerprint(nodeId: string): string {
    const approved = this.#approved.get(nodeId);
    const entries = approved ? [...approved.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) : [];
    return createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 16);
  }
}
