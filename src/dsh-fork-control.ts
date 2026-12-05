import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, connect, type Socket } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { buildForkSeed, SessionLogOffset } from '@deepseek-ai/dsh-session';
import { dshForkCut, type DshForkMode, type DshTurnAnchor } from './dsh-fork-boundary.js';

const LOOPBACK = '127.0.0.1';
const FRAME_LIMIT = 8192;
type SessionId = Awaited<ReturnType<Context['agents']['create']>>['agent']['session']['id'];
type Request = { id: string; op: 'create' | 'inspect'; parent: string; child: string; anchor: DshTurnAnchor; mode?: DshForkMode; provider: string; model: string; cwd: string };
type Pending = { resolve(value: 'created' | 'present' | 'missing'): void; reject(error: Error): void; timer: NodeJS.Timeout };
type ReadHandle = { header: { cwd?: string; isSeeded: boolean }; inheritedEventCount: number;
  read(): Promise<{ events: readonly unknown[] }>; close(): Promise<void> };
type Persistence = { stat(id: SessionId): Promise<unknown>; open(id: SessionId, mode: 'read'): Promise<ReadHandle> };

/** Private bridge to the owned DSH subprocess; a lost receipt is never retried here. */
export class DshForkControl {
  private readonly token = randomBytes(32).toString('hex');
  private readonly server = createServer((socket) => this.accept(socket));
  private readonly sockets = new Set<Socket>();
  private worker: Socket | undefined;
  private pending = new Map<string, Pending>();
  private closed = false;

  start(): Promise<NodeJS.ProcessEnv> {
    return new Promise((resolve) => {
      this.server.once('error', () => resolve({}));
      this.server.listen(0, LOOPBACK, () => {
        const address = this.server.address();
        if (!address || typeof address === 'string') return resolve({});
        this.server.unref();
        resolve({ MUSE_FORK_CONTROL_PORT: String(address.port), MUSE_FORK_CONTROL_TOKEN: this.token });
      });
    });
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    let authenticated = false, buffer = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => { if (!authenticated) socket.destroy(); });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.sockets.delete(socket);
      if (this.worker !== socket) return;
      this.worker = undefined;
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('fork_result_unknown')); }
      this.pending.clear();
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > FRAME_LIMIT) return socket.destroy();
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let frame: { token?: unknown; id?: unknown; ok?: unknown; unknown?: unknown; result?: unknown };
        try { frame = JSON.parse(line); } catch { return socket.destroy(); }
        if (!authenticated) {
          if (frame?.token !== this.token || this.worker || this.closed) return socket.destroy();
          authenticated = true; this.worker = socket; socket.setTimeout(0); continue;
        }
        if (typeof frame?.id !== 'string' || typeof frame.ok !== 'boolean') return socket.destroy();
        const pending = this.pending.get(frame.id);
        if (!pending) return socket.destroy();
        this.pending.delete(frame.id); clearTimeout(pending.timer);
        if (frame.ok && ['created', 'present', 'missing'].includes(String(frame.result))) pending.resolve(frame.result as 'created' | 'present' | 'missing');
        else pending.reject(new Error(frame.unknown === true ? 'fork_result_unknown' : 'fork_unavailable'));
      }
    });
  }

  private async request(input: Omit<Request, 'id'>): Promise<'created' | 'present' | 'missing'> {
    if (this.closed) throw new Error('fork_control_unavailable');
    const deadline = Date.now() + 5000;
    while (!this.worker && !this.closed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    const socket = this.worker;
    if (!socket || socket.destroyed || this.pending.size) throw new Error('fork_control_unavailable');
    const id = randomUUID(), frame = JSON.stringify({ ...input, id });
    if (Buffer.byteLength(frame) > FRAME_LIMIT - 1) throw new Error('fork_invalid_request');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); socket.destroy(); reject(new Error('fork_result_unknown')); }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(frame + '\n');
    });
  }

  async fork(input: Omit<Request, 'id' | 'op'>): Promise<void> {
    if (await this.request({ ...input, op: 'create' }) !== 'created') throw new Error('fork_result_unknown');
  }

  async inspect(input: Omit<Request, 'id' | 'op'>): Promise<'present' | 'missing'> {
    const result = await this.request({ ...input, op: 'inspect' });
    if (result !== 'present' && result !== 'missing') throw new Error('fork_result_unknown');
    return result;
  }

  close(): void {
    this.closed = true;
    for (const socket of this.sockets) socket.destroy();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('fork_result_unknown')); }
    this.pending.clear();
    if (this.server.listening) this.server.close();
  }
}

/** Runs only inside the private DSH child; it creates and flushes a child without executing input. */
export function installDshForkWorker(ctx: Context): () => void {
  const port = Number(process.env.MUSE_FORK_CONTROL_PORT), token = process.env.MUSE_FORK_CONTROL_TOKEN;
  if (!token || !Number.isInteger(port) || port < 1 || port > 65535) return () => {};
  const socket = connect(port, LOOPBACK);
  let buffer = '', busy = false, closed = false;
  socket.setEncoding('utf8');
  socket.on('error', () => socket.destroy());
  socket.on('connect', () => socket.write(JSON.stringify({ token }) + '\n'));
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > FRAME_LIMIT) return socket.destroy();
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let request: Request;
      try { request = JSON.parse(line) as Request; } catch { return socket.destroy(); }
      if (busy || !request || typeof request !== 'object' || !['create', 'inspect'].includes(request.op) || typeof request.id !== 'string' || typeof request.parent !== 'string' || typeof request.child !== 'string' ||
        typeof request.provider !== 'string' || typeof request.model !== 'string' || typeof request.cwd !== 'string' || !request.anchor ||
        (request.mode !== undefined && request.mode !== 'before' && request.mode !== 'after' && request.mode !== 'user')) return socket.destroy();
      busy = true;
      void (async () => {
        let createStarted = false;
        try {
          const source = ctx.sessions.get(request.parent as SessionId);
          const persistence = ctx.get('sessionPersistence' as never) as unknown as Persistence | undefined;
          let events: readonly unknown[] | undefined = source?.snapshotEvents(), cwd = source?.header.cwd;
          if (!events && request.op === 'inspect' && persistence) {
            const read = await persistence.open(request.parent as SessionId, 'read');
            try { events = (await read.read()).events; cwd = read.header.cwd; } finally { await read.close(); }
          }
          const cut = events && dshForkCut(events, request.anchor, request.mode);
          if (!events || !cut || cwd !== request.cwd) throw new Error('fork_unavailable');
          const seed = cut.kind === 'prefix' ? buildForkSeed(events as Parameters<typeof buildForkSeed>[0], cut.endSeq as never) : undefined;
          if (request.op === 'inspect') {
            if (!persistence) throw new Error('fork_unavailable');
            if (!await persistence.stat(request.child as SessionId)) {
              if (!closed && !socket.destroyed) socket.write(JSON.stringify({ id: request.id, ok: true, result: 'missing' }) + '\n');
              return;
            }
            const read = await persistence.open(request.child as SessionId, 'read');
            try {
              const saved = (await read.read()).events;
              if (read.header.cwd !== request.cwd || read.header.isSeeded !== Boolean(seed) ||
                read.inheritedEventCount !== (cut.kind === 'prefix' ? cut.endSeq + 1 : 0) || !isDeepStrictEqual(saved, seed ?? [])) throw new Error('fork_mismatch');
            } finally { await read.close(); }
            if (!closed && !socket.destroyed) socket.write(JSON.stringify({ id: request.id, ok: true, result: 'present' }) + '\n');
            return;
          }
          if (!source) throw new Error('fork_unavailable');
          createStarted = true;
          const handle = await ctx.agents.create({ sessionId: request.child as SessionId,
            ...(seed ? { seed, inheritedEventCount: SessionLogOffset(cut.kind === 'prefix' ? cut.endSeq + 1 : 0) } : {}),
            meta: { cwd: request.cwd, ...(seed ? { isSeeded: true } : {}) },
            agentOptions: { provider: request.provider, model: request.model } });
          try { if (!await ctx.sessions.flush(handle.agent.session)) throw new Error('fork_flush_failed'); }
          finally { await handle.dispose(); }
          if (!closed && !socket.destroyed) socket.write(JSON.stringify({ id: request.id, ok: true, result: 'created' }) + '\n');
        } catch {
          if (!closed && !socket.destroyed) socket.write(JSON.stringify({ id: request.id, ok: false, unknown: createStarted }) + '\n');
        } finally { busy = false; }
      })();
    }
  });
  return () => { closed = true; socket.destroy(); };
}
