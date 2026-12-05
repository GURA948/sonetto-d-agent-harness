import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

type Listen = () => Promise<Server>;

const protocols = new WeakMap<Server, Set<() => Promise<void>>>();
type Upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
interface Upgrades {
  routes: Map<string, Upgrade>;
  fallback: Upgrade | undefined;
  stopping: boolean;
}
const upgrades = new WeakMap<Server, Upgrades>();

/** One listener dispatches each socket to one registered protocol. */
export function registerUpgradeRoute(server: Server, path: string, handler: Upgrade, preserveFallback = false): () => void {
  let entry = upgrades.get(server);
  if (!entry) {
    const dispatcher: Upgrades = { routes: new Map(), fallback: undefined, stopping: false };
    server.on('upgrade', (request, socket, head) => {
      try {
        const target = request.url ?? '';
        if (dispatcher.stopping || !target.startsWith('/') || target.startsWith('//')) { socket.destroy(); return; }
        const path = new URL(target, 'http://localhost').pathname;
        const route = dispatcher.routes.get(path) ?? dispatcher.fallback;
        if (route) route(request, socket, head);
        else socket.destroy();
      } catch { socket.destroy(); }
    });
    upgrades.set(server, dispatcher);
    entry = dispatcher;
  }
  const dispatcher = entry;
  if (dispatcher.stopping || dispatcher.routes.has(path) || (preserveFallback && dispatcher.fallback)) throw new Error('upgrade route already registered or closing');
  dispatcher.routes.set(path, handler);
  if (preserveFallback) dispatcher.fallback = handler;
  return () => {
    if (dispatcher.routes.get(path) === handler) dispatcher.routes.delete(path);
    if (dispatcher.fallback === handler) dispatcher.fallback = undefined;
  };
}

/** Upgraded WebSockets are not covered by closeAllConnections. */
export function ownUpgradedTransport(server: Server, stop: () => Promise<void>): void {
  const owned = protocols.get(server) ?? new Set();
  owned.add(stop);
  protocols.set(server, owned);
}

async function closeServer(server: Server): Promise<void> {
  const dispatcher = upgrades.get(server);
  if (dispatcher) dispatcher.stopping = true;
  const http = new Promise<void>((resolve, reject) => {
    try {
      server.close((error) => error ? reject(error) : resolve());
    } finally {
      // Stop accepting before disconnecting existing clients.
      server.closeAllConnections();
    }
  });
  const closeProtocols = protocols.get(server) ?? [];
  protocols.delete(server);
  const stopped = await Promise.allSettled([http, ...[...closeProtocols].map(stop => Promise.resolve().then(stop))]);
  const failures = stopped.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (failures.length) throw new AggregateError(failures, 'server shutdown failed');
}

/** Own resources during startup, then transfer them to the shared stop operation. */
export async function startService(
  prepare: (resources: AsyncDisposableStack) => Promise<Listen | undefined>,
  signal?: AbortSignal,
): Promise<{ server: Server; stop: () => Promise<void> } | undefined> {
  await using starting = new AsyncDisposableStack();
  const listen = await prepare(starting);
  if (!listen || signal?.aborted) return;

  const server = await listen();
  starting.defer(() => closeServer(server));
  if (signal?.aborted) return;

  const running = starting.move();
  let stopping: Promise<void> | undefined;
  return { server, stop: () => stopping ??= Promise.resolve().then(() => running.disposeAsync()) };
}
