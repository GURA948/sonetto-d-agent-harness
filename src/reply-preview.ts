import { randomBytes } from 'node:crypto';
import { createServer, connect, type Socket } from 'node:net';

// The preview is disposable. Keep it within the existing temporary reply limit.
export const MAX_REPLY_PREVIEW_LENGTH = 32_768;
const MAX_FRAME_LENGTH = MAX_REPLY_PREVIEW_LENGTH * 6 + 11;
const LOOPBACK = '127.0.0.1';

export interface ReplyPreviewObserver {
  turnId: string;
  update(text: string): void;
}

type Observation = ReplyPreviewObserver & { attempt: number; text: string };

/** The SDK transports committed events. This private bridge carries only live text for the current run. */
export class ReplyPreviewReceiver {
  private readonly token = randomBytes(32).toString('hex');
  private readonly observations = new Map<string, Observation>();
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer((socket) => this.receive(socket));

  start(): Promise<NodeJS.ProcessEnv> {
    return new Promise((resolve) => {
      this.server.once('error', () => resolve({}));
      this.server.once('close', () => resolve({}));
      this.server.listen(0, LOOPBACK, () => {
        this.server.unref();
        const address = this.server.address();
        resolve(address && typeof address !== 'string'
          ? { MUSE_REPLY_PREVIEW_PORT: String(address.port), MUSE_REPLY_PREVIEW_TOKEN: this.token }
          : {});
      });
    });
  }

  observe(runtimeId: string, observer: ReplyPreviewObserver): () => void {
    const observation = { ...observer, text: '', attempt: 0 };
    this.observations.set(runtimeId, observation);
    return () => {
      if (this.observations.get(runtimeId) === observation) this.observations.delete(runtimeId);
    };
  }

  private receive(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '', runtimeId = '', attempt = 0;
    let observation: Observation | undefined;
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        if (newline > (observation ? MAX_FRAME_LENGTH : 512)) return socket.destroy();
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          if (!observation) {
            const header = JSON.parse(line) as { token?: unknown; runtimeId?: unknown; turnId?: unknown; attempt?: unknown };
            if (header?.token !== this.token || typeof header.runtimeId !== 'string' || typeof header.attempt !== 'number' || !Number.isSafeInteger(header.attempt)) return socket.destroy();
            runtimeId = header.runtimeId;
            observation = this.observations.get(runtimeId);
            attempt = header.attempt;
            if (!observation || header.turnId !== observation.turnId || attempt <= observation.attempt) return socket.destroy();
            observation.attempt = attempt;
            observation.text = '';
            observation.update('');
            socket.setTimeout(0);
            continue;
          }
          if (this.observations.get(runtimeId) !== observation || observation.attempt !== attempt) return socket.destroy();
          const value: unknown = JSON.parse(line);
          if (value === null) {
            observation.text = '';
            observation.update('');
            return socket.destroy();
          }
          const next = typeof value === 'string' ? observation.text + value :
            value && typeof value === 'object' && 'text' in value && typeof value.text === 'string' ? value.text : undefined;
          if (next === undefined || next.length > MAX_REPLY_PREVIEW_LENGTH) return socket.destroy();
          if (next !== observation.text) {
            observation.text = next;
            observation.update(next);
          }
        } catch {
          return socket.destroy();
        }
      }
      if (buffer.length > (observation ? MAX_FRAME_LENGTH : 512)) socket.destroy();
    });
  }

  close(): void {
    this.observations.clear();
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
  }
}

export function openReplyPreview(runtimeId: string, turnId: string, attempt: number) {
  const token = process.env.MUSE_REPLY_PREVIEW_TOKEN;
  const port = Number(process.env.MUSE_REPLY_PREVIEW_PORT);
  if (!token || !Number.isInteger(port) || port < 1 || port > 65_535) return;
  const socket = connect(port, LOOPBACK);
  socket.on('error', () => socket.destroy());
  socket.setTimeout(5000, () => socket.destroy());
  let published = '', pending: string | undefined, ending = false, discard = false;
  const flush = () => {
    if (socket.connecting || socket.destroyed || socket.writableEnded || socket.writableNeedDrain) return;
    if (discard) {
      socket.end('null\n');
      return;
    }
    if (pending !== undefined && pending !== published) {
      // Most frames append; a closed or interleaved block can revise that prefix.
      const frame = pending.startsWith(published) ? pending.slice(published.length) : { text: pending };
      socket.write(`${JSON.stringify(frame)}\n`);
      published = pending;
    }
    pending = undefined;
    if (ending) socket.end();
  };
  socket.once('connect', () => {
    socket.setTimeout(0);
    socket.write(`${JSON.stringify({ token, runtimeId, turnId, attempt })}\n`);
    flush();
  });
  socket.on('drain', flush);
  return {
    publish(text: string) {
      if (ending || socket.destroyed) return;
      pending = text.slice(0, MAX_REPLY_PREVIEW_LENGTH);
      flush();
    },
    finish(keep: boolean) {
      ending = true;
      discard = !keep;
      flush();
    },
  };
}
