import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { AppError } from '../errors.js';
import { CredentialError, type CredentialRecord, type CredentialStore } from '../credentials/broker.js';

export const QQ_SECRET_REF = 'sonetto-qq-inbox';
const MAX_BYTES = 512;

export interface QqSecretSlot extends CredentialStore {
  /** Lightweight gate that exposes no credential material. */
  current(): boolean;
}

function stamp(file: BigIntStats): string {
  return [file.dev, file.ino, file.size, file.mode, file.uid, file.ctimeNs, file.mtimeNs].join(':');
}

/** One administrator-injected Linux credential. The service never rewrites the mounted slot. */
export function openQqSecretSlot(directory: string | undefined, accountId: string, revision: number): QqSecretSlot {
  const uid = process.geteuid?.();
  if (process.platform !== 'linux' || uid === undefined || !directory || !isAbsolute(directory)) {
    throw new AppError('connector_qq_local_credential_required', 503);
  }
  const owner = BigInt(uid);
  const name = join(directory, QQ_SECRET_REF);
  const privateFile = (file: BigIntStats): boolean =>
    (file.uid === owner || file.uid === 0n) && (file.mode & 0o077n) === 0n;
  const inspect = (): BigIntStats => {
    const dir = lstatSync(directory, { bigint: true });
    if (!dir.isDirectory() || !privateFile(dir) || realpathSync(directory) !== directory) throw new Error('qq_slot_invalid');
    const file = lstatSync(name, { bigint: true });
    if (!file.isFile() || !privateFile(file) || file.nlink !== 1n || file.size <= 0 || file.size > MAX_BYTES) throw new Error('qq_slot_invalid');
    return file;
  };
  let initial: string;
  try { initial = stamp(inspect()); } catch { throw new AppError('connector_qq_local_credential_required', 503); }
  let revoked = false;
  const current = (): boolean => {
    if (revoked) return false;
    try { return stamp(inspect()) === initial; } catch { return false; }
  };
  return {
    current,
    async read(secretRef, signal): Promise<CredentialRecord | null> {
      if (secretRef !== QQ_SECRET_REF || signal?.aborted || !current()) return null;
      const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      try {
        const file = fstatSync(fd, { bigint: true });
        if (stamp(file) !== initial || !file.isFile() || file.nlink !== 1n) return null;
        const count = readSync(fd, bytes, 0, bytes.length, 0);
        if (count !== Number(file.size) || !current() || signal?.aborted) return null;
        const record = JSON.parse(bytes.toString('utf8', 0, count)) as { revision?: unknown; authCode?: unknown } | null;
        if (!record || Object.keys(record).length !== 2 || record.revision !== revision ||
            typeof record.authCode !== 'string' || !/^[!-~]{1,128}$/.test(record.authCode)) return null;
        return { accountId, revision, kind: 'api_key', secret: record.authCode, accessExpiresAt: null, refreshToken: null };
      } catch {
        return null;
      } finally {
        bytes.fill(0);
        closeSync(fd);
      }
    },
    async replace() { return false; },
    async revoke() {
      revoked = true;
      // The service cannot remove the administrator mount or revoke the vendor grant.
      throw new CredentialError('credential_admin_revocation_required');
    },
  };
}
