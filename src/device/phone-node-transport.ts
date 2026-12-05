import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { acquireController } from '../controller-lease.js';
import { PhoneInstallations } from '../phone-installations.js';
import { SqlitePhoneWriteJournal } from '../phone-write-journal.js';
import { AppError } from '../errors.js';
import { PhoneError } from '../phone-bridge.js';
import { StateStore } from '../state.js';
import { registerUpgradeRoute } from '../service-lifecycle.js';
import { NodeRegistry, type NodeBindingStore, type NodeHello } from './node-registry.js';
import { SqliteNodeWriteJournal, type NodeWriteRecord } from './write-journal.js';

/** The only two synthetic capabilities this candidate ever dispatches; callers cannot name others. */
export const FIXTURE_READ_ACTION = 'fixture.state.read';
export const FIXTURE_WRITE_ACTION = 'fixture.state.set';
export const FIXTURE_REVISION = 'r1';
export type FixtureKind = 'read' | 'write';

const POLICY = [
  { id: FIXTURE_READ_ACTION, revision: FIXTURE_REVISION, write: false },
  { id: FIXTURE_WRITE_ACTION, revision: FIXTURE_REVISION, write: true },
];
const capabilityFor = (kind: FixtureKind) => (kind === 'read' ? POLICY[0]! : POLICY[1]!);

export type WriteOutcome = { requestKey: string; nodeId: string; epoch: string; state: 'confirmed' | 'unknown' };
export type DispatchWriteResult = { ok: true; requestKey: string } | { ok: false; reason: string };
export type TransportOptions = {
  dataDir: string;
  commandTimeoutMs?: number;
  onWriteOutcome?: (outcome: WriteOutcome) => void;
};

type Session = {
  ws: WebSocket; credential: string; installationId: string; nodeId: string; epoch: string; ready: boolean;
  lastPongAt: number;
  connectionId: string; scoped: boolean;
};
type FixtureResources = {
  store: StateStore; lease: { close(): Promise<void> }; legacy: SqlitePhoneWriteJournal; journal: SqliteNodeWriteJournal;
};
export interface PhoneNodeStatusTransport {
  attach(server: Server): void;
  status(installationId: string): 'online' | 'offline' | undefined;
  close(): Promise<void>;
}
const STATUS_HEARTBEAT_MS = 30_000;
const STATUS_DEAD_AFTER_MS = 100_000;
const missedStatusHeartbeat = (session: Session): boolean => Date.now() - session.lastPongAt > STATUS_DEAD_AFTER_MS;
export const SCOPED_DISPLAY_REVISION = 'display-fixture-v1';
const SCOPED_ACTIONS = ['display.status', 'display.create'] as const;
type ScopedAction = typeof SCOPED_ACTIONS[number];
export type ScopedPhoneTarget = Readonly<{
  installationId: string; nodeId: string; epoch: string; connectionId: string;
}>;
type ScopedCommand = {
  session: Session; succeed(value: unknown): void; fail(): void;
};

type Pending = {
  id: string; kind: FixtureKind; requestKey: string; nodeId: string; epoch: string; session: Session;
  timer?: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

/** Persistent installationId -> stable nodeId binding; reconnects and restarts keep the same node. */
class SqliteNodeBindingStore implements NodeBindingStore {
  #store: StateStore;
  constructor(store: StateStore) {
    this.#store = store;
    store.db.exec(`CREATE TABLE IF NOT EXISTS device_node_bindings (
      installationId TEXT PRIMARY KEY, nodeId TEXT NOT NULL UNIQUE, boundAt INTEGER NOT NULL)`);
  }
  get(installationId: string): string | undefined {
    return (this.#store.db.prepare('SELECT nodeId FROM device_node_bindings WHERE installationId=?')
      .get(installationId) as { nodeId: string } | undefined)?.nodeId;
  }
  set(installationId: string, nodeId: string): void {
    this.#store.atomic(() => {
      this.#store.db.prepare('INSERT INTO device_node_bindings(installationId,nodeId,boundAt) VALUES(?,?,?)')
        .run(installationId, nodeId, Date.now());
    });
  }
}

/**
 * Installation-authenticated WebSocket sessions with a separate epoch per node. The standalone
 * fixture owns its data root and dispatches two fixed actions with a SQLite journal. H's
 * attached pilot borrows the ordinary listener and projects connection status without dispatch.
 */
export class PhoneNodeTransport {
  readonly installations: PhoneInstallations;
  #fixture: FixtureResources | undefined;
  #scopedInstallations: ReadonlySet<string> | undefined;
  #scopedPending = new Map<string, ScopedCommand>();
  #registry: NodeRegistry;
  #server: Server | undefined;
  #wss: WebSocketServer;
  #detachUpgrade: (() => void) | undefined;
  #sessions = new Map<string, Session>();
  #pending = new Map<string, Pending>();
  #timeoutMs: number;
  #onWriteOutcome: ((outcome: WriteOutcome) => void) | undefined;
  #closing = false;
  #closed: Promise<void> | undefined;
  private constructor(registry: NodeRegistry, installations: PhoneInstallations, timeoutMs: number,
    fixture?: FixtureResources, onWriteOutcome?: (outcome: WriteOutcome) => void) {
    this.#fixture = fixture;
    this.#registry = registry;
    this.installations = installations;
    this.#timeoutMs = timeoutMs;
    this.#onWriteOutcome = onWriteOutcome;
    this.#wss = new WebSocketServer({ noServer: true, clientTracking: true, maxPayload: 8_192, perMessageDeflate: false });
  }

  /** Uses H's existing installation identity and borrowed HTTP lifecycle. */
  static readOnly(installations: PhoneInstallations): PhoneNodeStatusTransport {
    const registry = new NodeRegistry({
      verifier: installations,
      bindings: { get: installationId => installationId, set: () => undefined },
    });
    const transport = new PhoneNodeTransport(registry, installations, 0);
    return {
      attach: server => transport.#attach(server),
      status: installationId => transport.#status(installationId),
      close: () => transport.close(),
    };
  }

  /** Keep the same H installation-to-node identity used by the ordinary status service. */
  static scopedWrites(installations: PhoneInstallations, approved: readonly string[]): PhoneNodeTransport {
    const registry = new NodeRegistry({
      verifier: installations,
      bindings: { get: installationId => installationId, set: () => undefined },
    });
    const transport = new PhoneNodeTransport(registry, installations, 0);
    transport.#scopedInstallations = new Set(approved);
    return transport;
  }

  attach(server: Server): void { this.#attach(server); }
  status(installationId: string): 'online' | 'offline' | undefined { return this.#status(installationId); }

  scopedTarget(installationId: string): ScopedPhoneTarget {
    const session = this.#sessions.get(installationId);
    if (!session?.scoped || this.#status(installationId) !== 'online') throw new AppError('phone_target_unavailable', 409);
    return Object.freeze({ installationId, nodeId: session.nodeId, epoch: session.epoch, connectionId: session.connectionId });
  }

  scopedCurrent(target: ScopedPhoneTarget): boolean {
    const session = this.#sessions.get(target.nodeId);
    return this.#status(target.installationId) === 'online' && !!session?.scoped && session.installationId === target.installationId &&
      session.epoch === target.epoch && session.connectionId === target.connectionId;
  }

  executeScoped(target: ScopedPhoneTarget, action: ScopedAction, params: Record<string, unknown>,
    timeoutMs: number, signal: AbortSignal, write?: { id: string; beforeSend(): void; sent(): boolean }): Promise<unknown> {
    if (signal.aborted || !this.scopedCurrent(target)) throw new AppError('phone_target_unavailable', 409);
    if (!SCOPED_ACTIONS.includes(action)) throw new AppError('phone_action_unavailable', 409);
    if ((action === 'display.create') !== !!write) throw new AppError('phone_approval_required', 409);
    const session = this.#sessions.get(target.nodeId)!;
    const id = write?.id ?? randomUUID();
    if (this.#scopedPending.has(id)) throw new AppError('operation_replayed', 409);
    write?.beforeSend();
    return new Promise((resolve, reject) => {
      const finish = () => {
        if (this.#scopedPending.get(id) !== entry) return false;
        this.#scopedPending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener('abort', entry.fail);
        return true;
      };
      const entry = {
        session,
        succeed: (value: unknown) => { if (finish()) resolve(value); },
        fail: () => {
          if (finish()) reject(write ? new PhoneError('phone_result_unknown', '没有收到原设备的可信回执，请勿重试', 'result_unknown')
            : new AppError('phone_status_unavailable', 409));
        },
      };
      const timer = setTimeout(entry.fail, timeoutMs);
      this.#scopedPending.set(id, entry);
      signal.addEventListener('abort', entry.fail, { once: true });
      try {
        session.ws.send(JSON.stringify({ type: 'command', id, action, params, timeoutMs }),
          error => { if (error) entry.fail(); });
        if (write && !write.sent()) entry.fail();
      } catch { entry.fail(); }
    });
  }

  #attach(server: Server): void {
    this.#server = server;
    this.#detachUpgrade = registerUpgradeRoute(server, '/phone/ws', (request, socket, head) => this.#upgrade(request, socket, head), true);
  }

  #status(installationId: string): 'online' | 'offline' | undefined {
    if (!this.installations.isActive(installationId)) return undefined;
    const session = this.#sessions.get(installationId);
    return !this.#closing && session?.ws.readyState === WebSocket.OPEN && !missedStatusHeartbeat(session) ? 'online' : 'offline';
  }

  /** Acquire the kernel lease first; only then open storage, recover old unresolved work or listen. */
  static async open(options: TransportOptions): Promise<PhoneNodeTransport> {
    const timeoutMs = options.commandTimeoutMs ?? 1_500;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 25 || timeoutMs > 60_000) throw new Error('invalid_command_timeout');
    mkdirSync(join(options.dataDir, 'control'), { recursive: true, mode: 0o700 });
    const lease = await acquireController(options.dataDir);
    let store: StateStore | undefined;
    try {
      store = new StateStore(options.dataDir);
      const installations = new PhoneInstallations(store);
      const legacy = new SqlitePhoneWriteJournal(store);
      const journal = new SqliteNodeWriteJournal({
        store,
        legacy: () => {
          const row = legacy.pending();
          return { available: true, pendingRequestKey: row?.id ?? null };
        },
      });
      journal.takeoverRecovery('external-controller-lease');
      const registry = new NodeRegistry({
        verifier: installations,
        bindings: new SqliteNodeBindingStore(store),
        deploymentPolicy: POLICY,
      });
      const server = createServer((_request, response) => { response.writeHead(404); response.end(); });
      const transport = new PhoneNodeTransport(registry, installations, timeoutMs,
        { store, lease, legacy, journal }, options.onWriteOutcome);
      transport.#attach(server);
      await transport.#listen(server);
      return transport;
    } catch (error) {
      store?.close();
      await lease.close().catch(() => {});
      throw error;
    }
  }
  #listen(server: Server): Promise<void> {
    server.on('clientError', (_error, socket) => socket.destroy());
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
  }
  get port(): number {
    const address = this.#server?.address();
    return typeof address === 'object' && address ? address.port : 0;
  }
  /** Process-level fixture approval; nothing is approved or granted by default. */
  approveFixtureCapability(nodeId: string, kind: FixtureKind): boolean {
    return this.#registry.approveCapability(nodeId, capabilityFor(kind));
  }
  revokeFixtureCapability(nodeId: string, kind: FixtureKind): boolean {
    return this.#registry.revokeCapability(nodeId, capabilityFor(kind).id);
  }
  grantFixtureTask(taskId: string, nodeId: string, kind: FixtureKind): boolean {
    const capability = capabilityFor(kind);
    return this.#registry.grantTaskCapability({ taskId, nodeId, capabilityId: capability.id, revision: capability.revision });
  }
  dispatchRead(taskId: string, nodeId: string): Promise<unknown> {
    const target = this.#dispatchable(taskId, nodeId, 'read');
    if ('reason' in target) return Promise.reject(new Error(target.reason));
    return new Promise<unknown>((resolve, reject) => {
      const entry = this.#track('read', target, randomUUID(), randomUUID(), resolve, reject);
      this.#transmit(target, entry);
    });
  }
  /**
   * Server-side synthetic write. The request key is generated here, registered in the durable
   * journal, correlated, sent and marked sent without crossing an await, mirroring the legacy
   * phone-bridge order so an immediate device result can pair safely.
   */
  dispatchWrite(taskId: string, nodeId: string): DispatchWriteResult {
    const target = this.#dispatchable(taskId, nodeId, 'write');
    if ('reason' in target) return { ok: false, reason: target.reason };
    const requestKey = randomUUID();
    const journal = this.#fixture!.journal;
    const registered = journal.register({ requestKey, nodeId: target.nodeId, epoch: target.epoch });
    if (!registered.ok) return registered;
    const entry = this.#track('write', target, randomUUID(), requestKey, () => {}, () => {});
    try {
      this.#transmit(target, entry);
    } catch {
      this.#failEntry(entry, 'send_failed');
      return { ok: false, reason: 'send_failed' };
    }
    // ws.send enqueues locally; a crash before markSent leaves pending, which does not prove the
    // frame stayed local. markSent never waits for the send callback.
    if (!journal.markSent({ requestKey, nodeId: entry.nodeId, epoch: entry.epoch })) {
      this.#failEntry(entry, 'mark_sent_failed');
      return { ok: false, reason: 'mark_sent_failed' };
    }
    return { ok: true, requestKey };
  }
  records(): NodeWriteRecord[] { return this.#fixture?.journal.records() ?? []; }
  legacyPending(): { id: string; createdAt: number } | undefined { return this.#fixture?.legacy.pending(); }
  close(): Promise<void> {
    if (this.#closed) return this.#closed;
    this.#closing = true;
    this.#closed = this.#shutdown();
    return this.#closed;
  }
  async #shutdown(): Promise<void> {
    const server = this.#server;
    this.#detachUpgrade?.();
    for (const session of [...this.#sessions.values()]) {
      this.#failSession(session, 'server_shutdown');
      if (session.ws.readyState === WebSocket.OPEN) session.ws.close(1001, 'server shutdown');
    }
    this.#sessions.clear();
    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => { for (const client of this.#wss.clients) client.terminate(); }, 500);
      this.#wss.close(() => { clearTimeout(deadline); resolve(); });
      for (const client of this.#wss.clients) if (client.readyState === WebSocket.OPEN) client.close(1001, 'server shutdown');
    });
    if (!this.#fixture || !server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    try { this.#fixture.store.close(); } finally { await this.#fixture.lease.close(); }
  }
  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      if (this.#closing) { socket.destroy(); return; }
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/phone/ws' || url.search) { this.#reject(socket, url.pathname === '/phone/ws' ? 400 : 404); return; }
      const header = request.headers.authorization;
      const bearer = typeof header === 'string' ? /^Bearer ([A-Za-z0-9._~+/=-]{8,256})$/.exec(header)?.[1] : undefined;
      if (!bearer) { this.#reject(socket, 401); return; }
      const installationId = this.installations.authenticate(bearer);
      if (!installationId) { this.#reject(socket, 401); return; }
      if (request.headers['sec-websocket-version'] !== '13') { this.#reject(socket, 400); return; }
      this.#wss.handleUpgrade(request, socket, head, (ws) => this.#register(ws, bearer, installationId));
    } catch { socket.destroy(); }
  }
  #reject(socket: Duplex, status: number): void {
    try {
      socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Bad Request'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        () => socket.destroy());
    } catch { socket.destroy(); }
  }
  #register(ws: WebSocket, credential: string, installationId: string): void {
    const session: Session = { ws, credential, installationId, nodeId: '', epoch: '', ready: false, lastPongAt: Date.now(), connectionId: randomUUID(), scoped: false };
    ws.on('message', (data, isBinary) => { if (!isBinary && !this.#closing) this.#message(session, data.toString()); });
    ws.on('close', () => this.#closedSession(session));
    ws.on('error', () => ws.terminate());
    if (!this.#fixture) {
      ws.on('pong', () => { session.lastPongAt = Date.now(); });
      const heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!this.installations.isActive(installationId) || missedStatusHeartbeat(session)) {
          ws.terminate();
          return;
        }
        ws.ping(undefined, false, error => { if (error) ws.terminate(); });
      }, STATUS_HEARTBEAT_MS).unref();
      ws.once('close', () => clearInterval(heartbeat));
    }
  }
  #message(session: Session, text: string): void {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const frame = value as Record<string, unknown>;
    if (frame.type === 'hello') this.#hello(session, frame);
    else if (frame.type === 'result' && typeof frame.id === 'string') {
      if (this.#fixture) this.#result(session, frame);
      const pending = this.#scopedPending.get(frame.id);
      if (pending?.session !== session) return;
      if (!session.ready || this.#sessions.get(session.nodeId) !== session || this.#status(session.installationId) !== 'online' ||
          frame.ok !== true) pending.fail();
      else pending.succeed(frame.data);
    }
  }
  #hello(session: Session, frame: Record<string, unknown>): void {
    if (session.ready) return;
    const legacyHello = !this.#fixture && !Object.hasOwn(frame, 'proto');
    if (legacyHello && (!Array.isArray(frame.capabilities) || frame.capabilities.length > 40 ||
        frame.capabilities.some(capability => typeof capability !== 'string') ||
        Object.hasOwn(frame, 'manifestRevision'))) {
      session.ws.close(1008, 'invalid hello');
      return;
    }
    const hello: NodeHello = legacyHello
      ? { proto: 'sonetto-node/1', manifestRevision: 'android-bridge-v1', capabilities: [] }
      : frame as unknown as NodeHello;
    const opened = this.#registry.openConnection({ credential: session.credential, hello });
    if (!opened.ok) { session.ws.close(1008, 'unauthorized'); return; }
    session.nodeId = opened.ack.nodeId;
    session.epoch = opened.ack.connectionEpoch;
    session.ready = true;
    session.scoped = this.#scopedInstallations?.has(session.installationId) === true &&
      !legacyHello && hello.manifestRevision === SCOPED_DISPLAY_REVISION &&
      SCOPED_ACTIONS.every(action => hello.capabilities.some(cap => cap.id === action && cap.revision === SCOPED_DISPLAY_REVISION));
    const previous = this.#sessions.get(session.nodeId);
    if (previous && previous !== session) {
      this.#failSession(previous, 'replaced');
      previous.ws.close(1000, 'replaced');
    }
    this.#sessions.set(session.nodeId, session);
    session.ws.send(JSON.stringify({ type: 'hello_ack', serverTime: new Date().toISOString(),
      ...(legacyHello ? {} : { nodeId: session.nodeId, connectionEpoch: session.epoch,
        heartbeatMs: this.#fixture ? opened.ack.heartbeatMs : STATUS_HEARTBEAT_MS }) }));
  }
  /** Identity and epoch come from the authenticated connection, never from the result frame fields. */
  #result(session: Session, frame: Record<string, unknown>): void {
    const entry = this.#pending.get(frame.id as string);
    if (!entry || !session.ready || entry.session !== session) return;
    if (this.#sessions.get(entry.nodeId) !== session || !this.installations.isActive(session.installationId)) {
      this.#failEntry(entry, entry.kind === 'write' ? 'settlement_rejected' : 'session_revoked');
      return;
    }
    if (frame.ok !== true) { this.#failEntry(entry, 'device_reported_failure'); return; }
    this.#drop(entry);
    if (entry.kind === 'read') { entry.resolve(frame.data); return; }
    const settled = this.#fixture!.journal.settle({ requestKey: entry.requestKey, nodeId: entry.nodeId, epoch: entry.epoch,
      evidenceKey: entry.requestKey });
    this.#emit({ requestKey: entry.requestKey, nodeId: entry.nodeId, epoch: entry.epoch, state: settled ? 'confirmed' : 'unknown' });
  }
  #dispatchable(taskId: string, nodeId: string, kind: FixtureKind): Session | { reason: string } {
    if (this.#closing || !this.#fixture) return { reason: 'closed' };
    const session = this.#sessions.get(nodeId);
    if (!session?.ready || session.ws.readyState !== WebSocket.OPEN) return { reason: 'not_connected' };
    if (!this.installations.isActive(session.installationId)) return { reason: 'revoked' };
    const capability = capabilityFor(kind);
    const effective = this.#registry.effectiveCapabilities(nodeId, taskId)
      .some(entry => entry.id === capability.id && entry.revision === capability.revision);
    return effective ? session : { reason: 'capability_not_effective' };
  }
  #track(kind: FixtureKind, session: Session, id: string, requestKey: string,
    resolve: (value: unknown) => void, reject: (error: Error) => void): Pending {
    const entry: Pending = { id, kind, requestKey, nodeId: session.nodeId, epoch: session.epoch, session, resolve, reject };
    this.#pending.set(id, entry);
    entry.timer = setTimeout(() => this.#failEntry(entry, kind === 'read' ? 'read_timeout' : 'write_timeout'), this.#timeoutMs);
    return entry;
  }
  #transmit(session: Session, entry: Pending): void {
    const action = entry.kind === 'read' ? FIXTURE_READ_ACTION : FIXTURE_WRITE_ACTION;
    session.ws.send(JSON.stringify({ type: 'command', id: entry.id, action, params: {}, timeoutMs: this.#timeoutMs }),
      (error) => { if (error && this.#pending.get(entry.id) === entry) this.#failEntry(entry, 'send_error'); });
  }
  #drop(entry: Pending): void {
    this.#pending.delete(entry.id);
    if (entry.timer) clearTimeout(entry.timer);
  }
  #failEntry(entry: Pending, reason: string): void {
    if (this.#pending.get(entry.id) !== entry) return;
    this.#drop(entry);
    if (entry.kind === 'read') { entry.reject(new Error(reason)); return; }
    this.#fixture!.journal.markUnknown({ requestKey: entry.requestKey, nodeId: entry.nodeId, epoch: entry.epoch });
    this.#emit({ requestKey: entry.requestKey, nodeId: entry.nodeId, epoch: entry.epoch, state: 'unknown' });
  }
  #failSession(session: Session, reason: string): void {
    for (const entry of [...this.#pending.values()]) if (entry.session === session) this.#failEntry(entry, reason);
    for (const entry of [...this.#scopedPending.values()]) if (entry.session === session) entry.fail();
  }
  #closedSession(session: Session): void {
    this.#failSession(session, 'connection_closed');
    if (session.ready) this.#registry.closeConnection(session.nodeId, session.epoch);
    if (session.nodeId && this.#sessions.get(session.nodeId) === session) this.#sessions.delete(session.nodeId);
  }
  #emit(outcome: WriteOutcome): void {
    try { this.#onWriteOutcome?.(outcome); } catch { /* a fixture observer must not break transport */ }
  }
}

export async function openPhoneNodeTransport(options: TransportOptions): Promise<PhoneNodeTransport> {
  return PhoneNodeTransport.open(options);
}
