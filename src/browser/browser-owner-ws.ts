import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import type { BrowserTakeoverService, BrowserStreamRequest, OrdinaryBrowserStream } from '../browser-takeover.js';
import { hiddenConnectorSessions } from '../connectors/session-binding.js';
import { AppError } from '../errors.js';
import { ownUpgradedTransport, registerUpgradeRoute } from '../service-lifecycle.js';
import { strictFields } from '../timetable-import.js';
import type { RealBrowserJpegFrame } from './ordinary-browser.js';

const PATH = '/v1/browser-control/ws';
const FRAME_INTERVAL_MS = 250;
const BIND_TIMEOUT_MS = 4000;
const SOCKET_BUFFER_LIMIT = 4096;
const HEADER_LIMIT = 768;
const MAX_PEERS = 4;
const UUID = /^[a-f0-9-]{36}$/;
const PAGE_ID = /^[a-f0-9]{32}$/i;
const RECOVERABLE = new Set(['browser_busy', 'browser_frame_stale', 'browser_point_outside_fixture', 'invalid_browser_input']);

interface FrameReference {
  frameSequence: number; viewportGeneration: string; pageId: string; expiresAt: number;
}

interface Peer {
  ws: WebSocket; id: string; controller: AbortController;
  scope: () => { owner: string; hidden: ReadonlySet<string> };
  lease?: OrdinaryBrowserStream; job?: Promise<void>; next?: NodeJS.Timeout;
  pending?: FrameReference; painted?: FrameReference;
  checkTimer?: NodeJS.Timeout; bindTimer?: NodeJS.Timeout;
  finishing: boolean; stopped: boolean;
}

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function validOrigin(request: IncomingMessage) {
  const { host, origin } = request.headers;
  if (!host || /[\/#?@\s]/.test(host) || request.headersDistinct.host?.length !== 1 || (request.headersDistinct.origin?.length ?? 0) > 1) return false;
  try {
    const url = new URL(`http://${host}`);
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password && url.pathname === '/'
      && !url.search && !url.hash && (!origin || origin === url.origin);
  } catch { return false; }
}

function requestBinding(value: unknown): BrowserStreamRequest {
  const raw = strictFields(value, ['type', 'taskId', 'sessionId', 'sourceTurnId', 'pageId', 'version', 'ttlSeconds']);
  const { taskId, sessionId, sourceTurnId, pageId, version, ttlSeconds = 60 } = raw;
  if (raw.type !== 'takeover' || typeof taskId !== 'string' || !UUID.test(taskId) || typeof sessionId !== 'string' || !UUID.test(sessionId)
    || typeof sourceTurnId !== 'string' || !UUID.test(sourceTurnId) || typeof pageId !== 'string' || !PAGE_ID.test(pageId)
    || typeof version !== 'string' || !UUID.test(version) || typeof ttlSeconds !== 'number' || !Number.isSafeInteger(ttlSeconds)
    || ttlSeconds < 15 || ttlSeconds > 120) throw new AppError('invalid_browser_grant');
  return { taskId, sessionId, sourceTurnId, pageId, version, ttlSeconds };
}

function matches(frame: FrameReference | undefined, value: Record<string, unknown>): frame is FrameReference {
  return Boolean(frame && frame.frameSequence === value.frameSequence && frame.viewportGeneration === value.viewportGeneration && frame.pageId === value.pageId);
}

export class BrowserOwnerTransport {
  #wss = new WebSocketServer({ noServer: true, clientTracking: true, perMessageDeflate: false, maxPayload: 1024, handleProtocols: () => false });
  #peers = new Set<Peer>();
  #jobs = new Set<Promise<void>>();
  #detach?: () => void;
  #closing?: Promise<void>;

  constructor(private readonly browsers: BrowserTakeoverService, private readonly actor: (header: string | undefined) => string | undefined) {}

  attach(server: Server) {
    this.#detach = registerUpgradeRoute(server, PATH, (request, socket, head) => this.#upgrade(request, socket, head));
    ownUpgradedTransport(server, () => this.close());
    this.browsers.setOwnerStreamAttached(true);
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (this.#closing) return rejectUpgrade(socket, 503, 'Service Unavailable');
    if (request.url !== PATH || request.method !== 'GET' || request.headers['sec-websocket-version'] !== '13') {
      return rejectUpgrade(socket, 400, 'Bad Request');
    }
    if (!validOrigin(request)) return rejectUpgrade(socket, 403, 'Forbidden');
    const header = request.headers.authorization;
    const owner = request.headersDistinct.authorization?.length === 1 ? this.actor(header) : undefined;
    if (!owner) return rejectUpgrade(socket, 401, 'Unauthorized');
    if (this.#wss.clients.size >= MAX_PEERS) return rejectUpgrade(socket, 503, 'Service Unavailable');
    const scope = () => {
      if (this.actor(header) !== owner) throw new AppError('pairing_required', 401);
      return { owner, hidden: hiddenConnectorSessions(this.browsers.store, owner) };
    };
    this.#wss.handleUpgrade(request, socket, head, ws => {
      const peer: Peer = { id: randomUUID(), scope, ws, controller: new AbortController(), finishing: false, stopped: false };
      this.#peers.add(peer);
      peer.bindTimer = setTimeout(() => this.#stop(peer, 1008, 'browser_bind_timeout'), BIND_TIMEOUT_MS).unref();
      ws.on('message', (data, binary) => this.#message(peer, data, binary));
      ws.once('close', () => this.#stop(peer));
      ws.once('error', () => this.#stop(peer));
    });
  }

  #message(peer: Peer, data: RawData, binary: boolean) {
    if (peer.stopped || peer.finishing) return;
    try {
      if (binary) throw new AppError('invalid_browser_message');
      let value: Record<string, unknown>;
      try { value = JSON.parse(data.toString()) as Record<string, unknown>; }
      catch { throw new AppError('invalid_browser_message'); }
      if (!peer.lease) {
        clearTimeout(peer.bindTimer);
        const lease = peer.lease = this.browsers.openOrdinaryStream(requestBinding(value), peer.scope, peer.controller.signal);
        this.#run(peer, async () => {
          const ready = await lease.ready;
          if (peer.stopped) return;
          this.#send(peer, { type: 'ready', streamId: peer.id, taskId: ready.task.id, pageId: ready.task.pageId, version: ready.task.version, expiresAt: ready.expiresAt });
          this.#publish(peer, ready.frame);
          if (!peer.stopped) peer.checkTimer = setInterval(() => this.#check(peer), FRAME_INTERVAL_MS).unref();
        });
        return;
      }
      const raw = strictFields(value, value?.type === 'input'
        ? ['type', 'streamId', 'pageId', 'frameSequence', 'viewportGeneration', 'sequence', 'x', 'y']
        : value?.type === 'ack' ? ['type', 'streamId', 'pageId', 'frameSequence', 'viewportGeneration'] : ['type', 'streamId']);
      if (raw.streamId !== peer.id) throw new AppError('browser_control_invalid', 403);
      if (raw.type === 'hand-back') {
        this.#handover(peer);
        return;
      }
      if (raw.type === 'ack') {
        const frame = peer.pending;
        if (!matches(frame, raw) || Date.now() >= frame.expiresAt) throw new AppError('browser_frame_stale', 409);
        peer.lease.acknowledge();
        peer.painted = frame;
        delete peer.pending;
        this.#schedule(peer);
        return;
      }
      if (raw.type !== 'input') throw new AppError('invalid_browser_message');
      if (peer.job) throw new AppError('browser_busy', 409);
      const { x, y, sequence } = raw;
      if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)
        || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) throw new AppError('invalid_browser_input');
      const frame = peer.painted;
      if (peer.pending || !matches(frame, raw) || Date.now() >= frame.expiresAt) throw new AppError('browser_frame_stale', 409);
      clearTimeout(peer.next);
      const lease = peer.lease;
      this.#run(peer, async () => {
        const result = await lease.click({ x, y, sequence, frameSequence: frame.frameSequence, viewportGeneration: frame.viewportGeneration });
        if (peer.stopped || peer.finishing) return;
        this.#send(peer, { type: 'input', streamId: peer.id, sequence, verified: result.frame.verified });
      }, () => this.#schedule(peer, 0));
    } catch (error) { this.#error(peer, error); }
  }

  #run(peer: Peer, action: () => Promise<void>, after?: () => void) {
    const job = Promise.resolve().then(() => { if (!peer.stopped) return action(); }).catch(error => this.#error(peer, error)).finally(() => {
      this.#jobs.delete(job);
      if (peer.job === job) delete peer.job;
      if (!peer.stopped && !peer.finishing) after?.();
    });
    peer.job = job;
    this.#jobs.add(job);
  }

  #schedule(peer: Peer, delay = FRAME_INTERVAL_MS) {
    if (peer.stopped || peer.finishing) return;
    clearTimeout(peer.next);
    peer.next = setTimeout(() => {
      if (peer.stopped || peer.finishing || peer.pending || peer.job) return;
      if (peer.ws.bufferedAmount > SOCKET_BUFFER_LIMIT) { this.#stop(peer, 1008, 'browser_backpressure'); return; }
      this.#run(peer, async () => {
        if (peer.finishing) return;
        const frame = await peer.lease!.capture();
        if (!peer.stopped && !peer.finishing) this.#publish(peer, frame);
      });
    }, delay).unref();
  }

  #check(peer: Peer) {
    if (peer.stopped || peer.finishing) return;
    try {
      peer.lease?.check();
      if (peer.pending && Date.now() >= peer.pending.expiresAt) this.#stop(peer, 1008, 'browser_frame_ack_timeout');
    } catch (error) { this.#error(peer, error); }
  }

  #publish(peer: Peer, frame: RealBrowserJpegFrame) {
    if (peer.pending || peer.ws.bufferedAmount > SOCKET_BUFFER_LIMIT || peer.ws.readyState !== WebSocket.OPEN) {
      this.#stop(peer, 1008, 'browser_backpressure');
      return;
    }
    const { frameSequence, viewportGeneration, pageId, expiresAt, capturedAt, width, height, documentId, verified, button, jpeg } = frame;
    const reference = { frameSequence, viewportGeneration, pageId, expiresAt };
    const header = Buffer.from(JSON.stringify({ ...reference, streamId: peer.id, capturedAt, width, height, documentId, verified, button }));
    if (header.length > HEADER_LIMIT || jpeg.length > 128 * 1024) throw new AppError('browser_frame_unavailable', 409);
    const prefix = Buffer.alloc(3);
    prefix[0] = 1;
    prefix.writeUInt16BE(header.length, 1);
    peer.lease!.check();
    peer.pending = reference;
    peer.ws.send(Buffer.concat([prefix, header, jpeg]), { binary: true, compress: false }, error => { if (error) this.#stop(peer); });
  }

  #handover(peer: Peer) {
    peer.finishing = true;
    clearTimeout(peer.next);
    const pending = peer.job;
    this.#run(peer, async () => {
      await pending;
      if (peer.stopped) return;
      const task = await peer.lease!.handBack();
      if (peer.stopped) return;
      this.#send(peer, { type: 'hand_back', streamId: peer.id, task });
      this.#stop(peer, 1000, 'browser_hand_back');
    });
  }

  #send(peer: Peer, value: unknown) {
    if (peer.ws.readyState !== WebSocket.OPEN || peer.ws.bufferedAmount > SOCKET_BUFFER_LIMIT) {
      this.#stop(peer, 1008, 'browser_backpressure');
      return;
    }
    peer.ws.send(JSON.stringify(value), error => { if (error) this.#stop(peer); });
  }

  #error(peer: Peer, error: unknown) {
    if (peer.stopped) return;
    const code = error instanceof AppError ? error.code : 'browser_control_interrupted';
    this.#send(peer, { type: 'error', streamId: peer.id, code });
    if (peer.finishing || !peer.checkTimer || !RECOVERABLE.has(code)) this.#stop(peer, 1008, code);
  }

  #stop(peer: Peer, code = 1001, reason = 'browser_connection_lost') {
    if (peer.stopped) return;
    peer.stopped = true;
    this.#peers.delete(peer);
    clearTimeout(peer.bindTimer);
    clearTimeout(peer.next);
    clearInterval(peer.checkTimer);
    delete peer.pending;
    delete peer.painted;
    try { peer.lease?.detach(); }
    finally {
      peer.controller.abort();
      if (peer.ws.readyState === WebSocket.OPEN) peer.ws.close(code, reason);
      if (peer.ws.readyState !== WebSocket.CLOSED) {
        const deadline = setTimeout(() => peer.ws.terminate(), 500).unref();
        peer.ws.once('close', () => clearTimeout(deadline));
      }
    }
  }

  close(): Promise<void> {
    return this.#closing ??= (async () => {
      this.browsers.setOwnerStreamAttached(false);
      this.#detach?.();
      for (const peer of this.#peers) this.#stop(peer, 1001, 'server_shutdown');
      await Promise.allSettled([...this.#jobs]);
      await new Promise<void>(resolve => this.#wss.close(() => resolve()));
    })();
  }
}
