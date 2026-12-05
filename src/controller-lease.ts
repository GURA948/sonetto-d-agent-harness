import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock';
import { AppError } from './errors.js';

type LeaseErrorCode =
  | 'data_directory_in_use'
  | 'controller_lock_open_failed'
  | 'controller_lock_unavailable'
  | 'controller_lock_failed';

export class ControllerLeaseError extends AppError {
  constructor(code: LeaseErrorCode) {
    super(code, 503);
  }
}

async function lockWindows(handle: FileHandle): Promise<Pick<FileHandle, 'close'>> {
  const { Lock, tryLock } = await import('@lickle/lock').catch(() => {
    throw new ControllerLeaseError('controller_lock_unavailable');
  });
  const guard = await tryLock(handle, Lock.Exclusive);
  if (!guard) throw new ControllerLeaseError('data_directory_in_use');
  return {
    async close() {
      try {
        await guard.drop();
      } finally {
        await handle.close();
      }
    },
  };
}

/** Kernel lease disappears on crash. A second controller must not recover a live owner's work. */
export async function acquireController(dataDir: string): Promise<Pick<FileHandle, 'close'>> {
  const windows = process.platform === 'win32';
  const handle = await open(join(dataDir, 'control', 'controller.lock'), windows ? 'a+' : 'a', 0o600)
    .catch(() => { throw new ControllerLeaseError('controller_lock_open_failed'); });
  try {
    if (windows) return await lockWindows(handle);
    await tryLockExclusive(handle.fd);
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    if (error instanceof ControllerLeaseError) throw error;
    const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
    if (!windows && syscall === 'flock' && (code === 'EAGAIN' || code === 'EWOULDBLOCK')) {
      throw new ControllerLeaseError('data_directory_in_use');
    }
    if (code === 'ERR_FLOCK_UNSUPPORTED_PLATFORM' || code === 'MODULE_NOT_FOUND' || code === 'ERR_DLOPEN_FAILED') {
      throw new ControllerLeaseError('controller_lock_unavailable');
    }
    throw new ControllerLeaseError('controller_lock_failed');
  }
}
