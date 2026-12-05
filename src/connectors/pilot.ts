import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { StateStore } from '../state.js';
import { DshCandidateHost } from '../dsh-candidate-host.js';
import { ensurePilotProfile, PILOT_PROFILE, PREVIEW_ROUTE, QQ_PILOT_PROFILE } from '../hubs/preview-profile.js';
import { connectorBinding, connectorConsent, matchesConnectorOffer, type ConnectorBinding } from './session-binding.js';
import { QQ_PILOT_CAPABILITY, QQ_PILOT_COMMAND, SYNTHETIC_OFFER, type ConnectorOffer } from './connector-offer.js';
import { openQqPilot, type QqPilotDependencies } from './qq-pilot.js';
import { OPENBAO_PILOT_COMMAND, openOpenBaoPilot } from './openbao-pilot.js';
import { DIDA365_LOCAL_CAPABILITY, DIDA365_LOCAL_COMMAND } from './dida365-local.js';

interface Lease {
  id: string;
  binding: ConnectorBinding;
  runtimeId: string;
  turnId: string;
  contextVersion: string;
  sessionVersion: string;
  abort: AbortController;
  calls: Set<string>;
}

export interface ConnectorRun {
  current(): boolean;
  finish(): void;
}

export interface PilotProvider {
  read(signal: AbortSignal, binding: ConnectorBinding, turnId: string, current: () => boolean): Promise<string>;
  /** Synchronous local gate that does not open credentials or contact the provider. */
  current?(): boolean;
  revoke?(): void;
  approve?(): Promise<string>;
  available?(binding: ConnectorBinding): Promise<boolean>;
  start?(): void;
  reconcile?(): void;
  close?(): Promise<void>;
  modelTrace?: string;
  modelControlDir?: string;
}

function reply(response: ServerResponse, status: number, text = ''): void {
  if (!response.destroyed) {
    response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(text);
  }
}

function closeBridge(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

export class ConnectorPilot {
  private readonly leases = new Map<string, Lease>();

  constructor(readonly host: DshCandidateHost, private readonly store: StateStore, private readonly bridge: Server,
    private readonly auth: Buffer, private readonly provider: PilotProvider, private readonly offer: ConnectorOffer) {}

  supports(binding: ConnectorBinding): boolean { return matchesConnectorOffer(binding, this.offer); }

  async consent(id: string, owner: string, decision?: Record<string, unknown>) {
    const prior = connectorBinding(this.store, id);
    const approving = decision?.action === 'approve';
    const approvalCurrent = approving ? this.provider.current?.() : undefined;
    if (approvalCurrent === false) throw new AppError('connector_credential_unavailable', 409);
    let credentialOperation: string | undefined;
    if (approving && this.provider.approve && !prior) {
      const preview = connectorConsent(this.store, id, owner, undefined, this.offer);
      if (Object.keys(decision).length !== 2 || typeof decision.version !== 'string') throw new AppError('invalid_connector_decision');
      if (decision.version !== preview.version) throw new AppError('connector_decision_stale', 409);
      if (preview.allowedActions.includes('approve')) credentialOperation = await this.provider.approve();
    }
    const result = connectorConsent(this.store, id, owner, decision, this.offer, credentialOperation);
    if (prior && prior.version !== result.version) {
      for (const lease of this.leases.values()) {
        if (lease.binding.sessionId === id) lease.abort.abort();
      }
      if (result.state === 'revoked') {
        if (this.supports(prior)) this.provider.revoke?.();
        this.provider.reconcile?.();
      }
    }
    if (result.allowedActions.includes('approve') && this.provider.current) {
      try {
        if (this.provider.current() === true) return result;
      } catch { /* Local readiness could not be determined. */ }
      return { ...result, allowedActions: [] };
    }
    if (result.availability === 'unknown') {
      if (this.provider.available) {
        const binding = connectorBinding(this.store, id);
        if (!binding) return result;
        const checked = credentialOperation !== undefined ? this.provider.current?.() === true : await this.provider.available(binding);
        const latest = connectorConsent(this.store, id, owner, undefined, this.offer);
        return latest.version === result.version && latest.availability === 'unknown'
          ? { ...latest, availability: checked ? 'locally_available' as const : 'unavailable' as const }
          : latest;
      }
      try {
        const current = approving ? approvalCurrent : this.provider.current?.();
        if (current === true) return { ...result, availability: 'locally_available' as const };
        if (current === false) return { ...result, availability: 'unavailable' as const };
      } catch { /* No current local status could be determined. */ }
    }
    return result;
  }

  begin(binding: ConnectorBinding, runtimeId: string, turnId: string, contextVersion: string): ConnectorRun {
    const lease: Lease = { id: randomUUID(), binding, runtimeId, turnId, contextVersion,
      sessionVersion: this.store.session(binding.sessionId).version, abort: new AbortController(), calls: new Set() };
    if (this.leases.has(runtimeId)) throw new AppError('connector_runtime_busy', 409);
    this.leases.set(runtimeId, lease);
    const finish = () => {
      lease.abort.abort();
      this.leases.delete(runtimeId);
    };
    if (!this.current(lease)) {
      finish();
      throw new AppError('connector_decision_stale', 409);
    }
    return { current: () => this.current(lease), finish };
  }

  cancel(turnId: string): void {
    for (const lease of this.leases.values()) if (lease.turnId === turnId) lease.abort.abort();
  }

  private current(lease: Lease): boolean {
    const { binding, runtimeId, turnId, contextVersion } = lease;
    if (lease.abort.signal.aborted || this.leases.get(runtimeId) !== lease || !this.supports(binding) ||
        (binding.state === 'approved' && this.provider.current?.() === false)) return false;
    try {
      const current = connectorBinding(this.store, binding.sessionId);
      const session = this.store.session(binding.sessionId);
      const turn = this.store.turn(turnId);
      const runtime = this.store.runtimeConversation(runtimeId);
      this.store.permissions.assertTurn(turnId);
      this.store.life.assertCurrent(turnId);
      return current?.version === binding.version && current.owner === binding.owner && !session.archived && session.version === lease.sessionVersion &&
        turn.sessionId === session.id && turn.status === 'running' && runtime?.sessionId === session.id &&
        runtime.contextVersion === contextVersion && this.store.life.contextVersion() === contextVersion;
    } catch {
      return false;
    }
  }

  async invoke(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (supplied.length !== this.auth.length || !timingSafeEqual(this.auth, supplied)) return reply(response, 401);
    if (request.url !== '/' || (request.method !== 'GET' && request.method !== 'POST')) return reply(response, 404);
    const id = request.headers['x-sonetto-runtime'];
    const lease = typeof id === 'string' ? this.leases.get(id) : undefined;
    if (!lease || lease.binding.state !== 'approved' || !this.current(lease)) return reply(response, 403);
    const command = this.offer.openBao ? OPENBAO_PILOT_COMMAND : this.offer.capability === QQ_PILOT_CAPABILITY ? QQ_PILOT_COMMAND :
      this.offer.capability === DIDA365_LOCAL_CAPABILITY ? DIDA365_LOCAL_COMMAND : undefined;
    if (command && (lease.calls.size || this.store.turn(lease.turnId).message.trim() !== command)) return reply(response, 403);
    if (request.method === 'GET') return reply(response, 200, lease.id);

    const call = request.headers['x-sonetto-call'];
    if (request.headers['x-sonetto-lease'] !== lease.id || typeof call !== 'string' ||
        !call || call.length > 256 || lease.calls.has(call)) return reply(response, 403);
    lease.calls.add(call);
    const disconnected = new AbortController();
    response.once('close', () => disconnected.abort());
    const signal = AbortSignal.any([lease.abort.signal, disconnected.signal, AbortSignal.timeout(4500)]);
    try {
      const text = await this.provider.read(signal, lease.binding, lease.turnId, () => this.current(lease));
      if (signal.aborted || !this.current(lease)) return reply(response, 403);
      return reply(response, 200, text.slice(0, 4000));
    } catch {
      return reply(response, 503);
    }
  }

  async close(): Promise<void> {
    for (const lease of this.leases.values()) lease.abort.abort();
    try { await this.provider.close?.(); }
    finally {
      try { await this.host.close(); }
      finally { await closeBridge(this.bridge); }
    }
  }
}

export async function openConnectorPilot(config: AppConfig, store: StateStore,
  env: NodeJS.ProcessEnv = process.env,
  synthetic: PilotProvider = { read: async () => '合成笔记 · 周五整理测试资料' },
  qqDependencies?: QqPilotDependencies,
): Promise<ConnectorPilot | undefined> {
  const syntheticMode = env.MUSE_CONNECTOR_SYNTHETIC ?? '0', qqMode = env.MUSE_CONNECTOR_QQ_PILOT ?? '0';
  const legacyOff = syntheticMode === '0' && qqMode === '0';
  const openBao = legacyOff && env.MUSE_CONNECTOR_OPENBAO_PILOT === '1';
  if (legacyOff && !openBao) return;
  const qq = qqMode === '1' && syntheticMode === '0';
  const allowed = config.llm.provider === 'mock' && config.pairingToken && config.wake.fileName === null;
  if (openBao && (process.argv.includes('--check') || !allowed || !config.ownerId)) return;
  if (!openBao && ((!qq && !(qqMode === '0' && syntheticMode === '1')) || !allowed || (qq && !config.ownerId))) {
    throw new AppError(qqMode !== '0' ? 'connector_qq_config_required' : 'connector_synthetic_config_required');
  }
  const assembly = env.SONETTO_DSH_INSTALL;
  if (!assembly || !isAbsolute(assembly)) {
    if (openBao) return;
    throw new AppError('connector_rc5_assembly_required');
  }
  const selected = openBao ? openOpenBaoPilot(config, store, env) :
    qq ? openQqPilot(env, qqDependencies) : { offer: SYNTHETIC_OFFER, provider: synthetic };
  if (!selected) return;
  const { offer, provider }: { offer: ConnectorOffer; provider: PilotProvider } = selected;
  const root = join(config.dataDir, 'control', openBao ? 'connector-openbao-pilot' : qq ? 'connector-qq-pilot' : 'connector-pilot');
  const profile = await ensurePilotProfile({
    dshHome: join(root, 'dsh-home'), assembly,
    connectorDir: fileURLToPath(new URL('./', import.meta.url)),
    modelFixture: fileURLToPath(new URL(qq ? './qq-pilot-model.mjs' : '../../test/fixtures/hub-preview-model.mjs', import.meta.url)),
  }, qq).catch((error: unknown) => {
    if (!openBao) throw error;
  });
  if (!profile) return;
  const token = randomBytes(32).toString('base64url');
  let pilot: ConnectorPilot | undefined;
  const bridge = createServer((request, response) => {
    if (!pilot) return reply(response, 503);
    void pilot.invoke(request, response).catch(() => reply(response, 503));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      bridge.once('error', reject);
      bridge.listen(0, '127.0.0.1', () => { bridge.off('error', reject); resolve(); });
    });
    const address = bridge.address();
    if (!address || typeof address === 'string') throw new AppError('connector_bridge_unavailable');
    const host = new DshCandidateHost({
      root, initialise: true, profile: qq ? QQ_PILOT_PROFILE : PILOT_PROFILE, profileFiles: profile.profileFiles,
      dshBin: join(assembly, 'apps/cli/lib/bin.js'), sdkModule: join(assembly, 'packages/sdk/client/lib/index.js'),
      ...PREVIEW_ROUTE,
      extraEnvironment: { SONETTO_CONNECTOR_BRIDGE: `http://127.0.0.1:${address.port}/`, SONETTO_CONNECTOR_BRIDGE_TOKEN: token,
        ...(provider.modelTrace === undefined ? {} : { HUB_MODEL_TRACE: provider.modelTrace }),
        ...(provider.modelControlDir === undefined ? {} : { HUB_RUNTIME_CONTROL: provider.modelControlDir }) },
    });
    pilot = new ConnectorPilot(host, store, bridge, Buffer.from(`Bearer ${token}`), provider, offer);
    provider.start?.();
    return pilot;
  } catch (error) {
    if (bridge.listening) await closeBridge(bridge);
    if (openBao) return;
    throw error;
  }
}
