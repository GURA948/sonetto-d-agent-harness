import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { Vault } from './store.mjs';

function ownerOnly(stat, directory = false) {
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0
    || !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error('Sonetto ChatGPT Plan storage must be owned by the service account and private.');
  }
}

/** A Linux host uses a separate, owner-only 32-byte key, delivered to this runtime. */
export function serverVault(path, keyFile) {
  if (process.platform !== 'linux' || !path || !keyFile || !isAbsolute(path) || !isAbsolute(keyFile)) {
    throw new Error('Configure absolute paths for the Linux ChatGPT Plan vault and encryption key.');
  }
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  ownerOnly(lstatSync(dir), true);
  const file = openSync(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  let key;
  try {
    ownerOnly(fstatSync(file));
    key = readFileSync(file);
  } finally {
    closeSync(file);
  }
  if (key.length !== 32) throw new Error('The ChatGPT Plan vault requires a 32-byte encryption key.');
  const db = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try { ownerOnly(fstatSync(db)); }
  finally { closeSync(db); }
  return new Vault(path, {
    seal(data) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(data), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    open(data) {
      const bytes = Buffer.from(data);
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
    },
  });
}
