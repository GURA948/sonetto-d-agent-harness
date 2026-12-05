import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

type ReceiptRow = {
  id: string; host: string; onlineAt: number; receivedAt: number; requestId: string | null;
};
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function hostName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.includes('\0') ||
      Buffer.byteLength(value) > 200 || /[\x00-\x1f\x7f]/.test(value)) throw new AppError('invalid_host_online');
  return value;
}
function onlineTime(value: unknown, now: number): number {
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isSafeInteger(at) || at <= 0 || at > now + 300_000) throw new AppError('invalid_host_online');
  return at;
}
function view(row: ReceiptRow) {
  return { id: row.id, host: row.host, onlineAt: new Date(row.onlineAt).toISOString(),
    receivedAt: new Date(row.receivedAt).toISOString(), requestId: row.requestId };
}

/** Durable login-screen host receipt used by later reconciliation. */
export class HostOnline {
  constructor(private readonly store: StateStore, private readonly now: () => number = Date.now) {}

  private ensure() {
    this.store.db.exec(`CREATE TABLE IF NOT EXISTS host_online_receipts(
      id TEXT PRIMARY KEY, host TEXT NOT NULL, onlineAt INTEGER NOT NULL, receivedAt INTEGER NOT NULL,
      requestId TEXT UNIQUE);
      CREATE UNIQUE INDEX IF NOT EXISTS host_online_once ON host_online_receipts(host,onlineAt);
      CREATE INDEX IF NOT EXISTS host_online_host ON host_online_receipts(host,onlineAt DESC);`);
  }

  record(raw: Record<string, unknown>) {
    const unknown = Object.keys(raw).filter(key => !['host', 'onlineAt', 'requestId'].includes(key));
    if (unknown.length) throw new AppError('invalid_host_online');
    const now = this.now(), host = hostName(raw.host), at = onlineTime(raw.onlineAt, now);
    const requestId = raw.requestId === undefined ? null
      : typeof raw.requestId === 'string' && uuid.test(raw.requestId) ? raw.requestId.toLowerCase()
        : (() => { throw new AppError('invalid_host_online'); })();
    this.ensure();
    return this.store.atomic(() => {
      const byRequest = requestId
        ? this.store.db.prepare('SELECT * FROM host_online_receipts WHERE requestId=?').get(requestId) as ReceiptRow | undefined
        : undefined;
      const paired = this.store.db.prepare('SELECT * FROM host_online_receipts WHERE host=? AND onlineAt=?')
        .get(host, at) as ReceiptRow | undefined;
      if (byRequest) {
        if (byRequest.host !== host || byRequest.onlineAt !== at) throw new AppError('host_online_conflict', 409);
        return { ...view(byRequest), replayed: true };
      }
      if (paired) {
        if (requestId !== null && paired.requestId !== null && paired.requestId !== requestId)
          throw new AppError('host_online_conflict', 409);
        return { ...view(paired), replayed: true };
      }
      const row: ReceiptRow = { id: randomUUID(), host, onlineAt: at, receivedAt: now, requestId };
      this.store.db.prepare('INSERT INTO host_online_receipts VALUES(?,?,?,?,?)')
        .run(row.id, row.host, row.onlineAt, row.receivedAt, row.requestId);
      return { ...view(row), replayed: false };
    });
  }

  read(id: string) {
    this.ensure();
    const row = this.store.db.prepare('SELECT * FROM host_online_receipts WHERE id=?').get(id) as ReceiptRow | undefined;
    if (!row) throw new AppError('host_online_receipt_not_found', 404);
    return view(row);
  }

  lookup(host: string, onlineAt: string | null = null) {
    this.ensure();
    const name = hostName(host);
    const row = (onlineAt === null
      ? this.store.db.prepare('SELECT * FROM host_online_receipts WHERE host=? ORDER BY onlineAt DESC,receivedAt DESC LIMIT 1').get(name)
      : this.store.db.prepare('SELECT * FROM host_online_receipts WHERE host=? AND onlineAt=?')
        .get(name,onlineTime(/^\d+$/.test(onlineAt) ? Number(onlineAt) : onlineAt,this.now()))) as ReceiptRow | undefined;
    if (!row) throw new AppError('host_online_receipt_not_found', 404);
    return view(row);
  }
}
