import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { ApprovalNotifications } from './approval-notifications.js';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validToken = (token: unknown): token is string => typeof token === 'string' && /^[\x21-\x7e]{1,4096}$/.test(token);
type Installation = { id: string; sessionId: string };
type Registration = { version: string | null; fingerprint: string | null; enabled: number };
export const HMS_APPROVAL_REGISTRY_UNAVAILABLE = 'hms_approval_registry_unavailable';
const unavailable = () => new AppError(HMS_APPROVAL_REGISTRY_UNAVAILABLE, 503);
const validVersion = (value: unknown) => value === null || (typeof value === 'string' && uuid.test(value));
const stale = () => new AppError('hms_approval_registration_stale', 409);

/** Holds only per-installation transport destinations. Approval authorization stays with the original session. */
export class HmsApprovalRegistry {
  readonly #sealKey: Buffer;
  readonly #indexKey: Buffer;
  readonly #keyTag: string;

  constructor(private readonly store: StateStore, key: string, clientId: string) {
    if (!/^[a-f0-9]{64}$/i.test(key)) throw unavailable();
    const material = Buffer.from(key, 'hex');
    const derive = (purpose: string) => createHmac('sha256', material).update(`sonetto/hms-approval/v1/${purpose}/${clientId}`).digest();
    this.#sealKey = derive('token');
    this.#indexKey = derive('index');
    this.#keyTag = derive('key-id').toString('hex');
    if (store.db.prepare('SELECT 1 FROM approval_hms_registrations WHERE keyTag!=? LIMIT 1').get(this.#keyTag)) throw unavailable();
  }

  static open(store: StateStore, key: string, clientId: string): HmsApprovalRegistry | undefined {
    try {
      return new HmsApprovalRegistry(store, key, clientId);
    } catch (error) {
      // 旧登记属于原应用和密钥。保留登记，独立停用推送注册表。
      if (!(error instanceof AppError) || error.code !== HMS_APPROVAL_REGISTRY_UNAVAILABLE) throw error;
    }
  }

  state(installation: Installation) {
    return this.view(installation, this.row(installation.id));
  }

  register(installation: Installation, body: Record<string, unknown>) {
    const { expectedVersion, pushToken } = body;
    if (Object.keys(body).length !== 2 || !validToken(pushToken) || !validVersion(expectedVersion))
      throw new AppError('invalid_hms_approval_registration');
    return this.store.atomic(() => {
      if (this.store.session(installation.sessionId).archived)
        throw new AppError('approval_notification_session_archived', 409);
      const current = this.row(installation.id);
      const fingerprint = createHmac('sha256', this.#indexKey).update(pushToken).digest('hex');
      if (current.fingerprint === fingerprint) return this.view(installation, current);
      if (current.version !== expectedVersion) throw stale();
      if (this.store.db.prepare('SELECT 1 FROM approval_hms_registrations WHERE fingerprint=?').get(fingerprint))
        throw new AppError('hms_approval_token_in_use', 409);
      const version = randomUUID();
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce, { authTagLength: 16 });
      cipher.setAAD(this.binding(installation, version));
      const encrypted = Buffer.concat([cipher.update(pushToken, 'ascii'), cipher.final()]);
      const sealedToken = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
      this.store.db.prepare(`INSERT INTO approval_hms_registrations(deviceId,version,keyTag,fingerprint,sealedToken) VALUES(?,?,?,?,?)
        ON CONFLICT(deviceId) DO UPDATE SET version=excluded.version,keyTag=excluded.keyTag,
          fingerprint=excluded.fingerprint,sealedToken=excluded.sealedToken`)
        .run(installation.id, version, this.#keyTag, fingerprint, sealedToken);
      this.store.db.prepare('UPDATE approval_hms_preferences SET version=? WHERE deviceId=?').run(version, installation.id);
      return this.view(installation, { ...current, version, fingerprint });
    });
  }

  setEnabled(installation: Installation, body: Record<string, unknown>) {
    const { expectedVersion, enabled } = body;
    if (Object.keys(body).length !== 2 || typeof enabled !== 'boolean' || !validVersion(expectedVersion))
      throw new AppError('invalid_hms_approval_registration');
    return this.store.atomic(() => {
      if (enabled && this.store.session(installation.sessionId).archived)
        throw new AppError('approval_notification_session_archived', 409);
      const current = this.row(installation.id);
      if (Boolean(current.enabled) === enabled) return this.view(installation, current);
      if (current.version !== expectedVersion) throw stale();
      const version = randomUUID();
      this.store.db.prepare(`INSERT INTO approval_hms_preferences(deviceId,version,enabled) VALUES(?,?,?)
        ON CONFLICT(deviceId) DO UPDATE SET version=excluded.version,enabled=excluded.enabled`)
        .run(installation.id, version, Number(enabled));
      if (!enabled) new ApprovalNotifications(this.store).cancelOutstanding(installation.id);
      return this.view(installation, { ...current, version, enabled: Number(enabled) });
    });
  }

  tokenForRecipient(id: string): string | undefined {
    const row = this.store.db.prepare(`SELECT i.id,i.sessionId,r.version,r.sealedToken FROM approval_hms_registrations r
      JOIN approval_installations i ON i.id=r.deviceId JOIN sessions s ON s.id=i.sessionId
      LEFT JOIN approval_hms_preferences p ON p.deviceId=i.id
      WHERE i.id=? AND r.keyTag=? AND COALESCE(p.enabled,1)=1 AND s.archived=0 AND s.deletedAt IS NULL`).get(id, this.#keyTag) as
      (Installation & { version: string; sealedToken: Uint8Array }) | undefined;
    if (!row) return;
    try {
      const token = row.sealedToken;
      const decipher = createDecipheriv('aes-256-gcm', this.#sealKey, token.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(token.subarray(12, 28));
      decipher.setAAD(this.binding(row, row.version));
      const plaintext = Buffer.concat([decipher.update(token.subarray(28)), decipher.final()]).toString('utf8');
      if (validToken(plaintext)) return plaintext;
    } catch { /* Corrupt or mismatched ciphertext must never produce a provider request. */ }
    throw unavailable();
  }

  private binding(installation: Installation, version: string) {
    return Buffer.from(JSON.stringify([installation.id, installation.sessionId, version]));
  }
  private row(id: string) {
    const row = this.store.db.prepare(`SELECT COALESCE(p.version,r.version) AS version,r.fingerprint,COALESCE(p.enabled,1) AS enabled
      FROM approval_installations i LEFT JOIN approval_hms_registrations r ON r.deviceId=i.id
      LEFT JOIN approval_hms_preferences p ON p.deviceId=i.id WHERE i.id=?`).get(id) as Registration | undefined;
    if (!row) throw new AppError('approval_notification_credential_required', 401);
    return row;
  }
  private view(installation: Installation, row: Registration) {
    return { deviceId: installation.id, sessionId: installation.sessionId, registered: row.fingerprint !== null,
      version: row.version, enabled: Boolean(row.enabled) };
  }
}
