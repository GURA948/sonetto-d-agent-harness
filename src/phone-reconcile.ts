import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { acquireController } from './controller-lease.js';
import { SqlitePhoneWriteJournal } from './phone-write-journal.js';
import { StateStore } from './state.js';

async function run(args: string[]) {
  const [dir, action, id, outcome, confirmation, ...rest] = args;
  const status = args.length === 2 && action === 'status';
  const resolve = !!id && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) && action === 'resolve' && !rest.length &&
    (outcome === 'executed' || outcome === 'not-executed') && confirmation === '--verified-device';
  if (!dir || !isAbsolute(dir) || (!status && !resolve)) {
    throw new Error('用法: node dist/phone-reconcile.js <data-dir> status | <data-dir> resolve <id> <executed|not-executed> --verified-device');
  }
  const dataDir = await realpath(dir);
  // Follow the existing approval-installation admin's local data path boundary.
  const control = join(dataDir, 'control');
  const directory = await lstat(control);
  const uid = process.geteuid?.();
  if (!directory.isDirectory() || uid === undefined || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error('控制目录不属于当前本地操作者或权限不安全');
  }
  const database = await lstat(join(control, 'state.sqlite'));
  if (!database.isFile() || database.nlink !== 1 || database.size === 0 || database.uid !== uid || (database.mode & 0o077) !== 0) {
    throw new Error('现有状态数据库不可用或权限不安全');
  }
  // Only the same local operator who can acquire the stopped service's controller lease can resolve.
  const lease = await acquireController(dataDir);
  try {
    const store = new StateStore(dataDir);
    try {
      const journal = new SqlitePhoneWriteJournal(store);
      if (status) return console.info(JSON.stringify({ pending: journal.pending() ?? null }));
      if (!journal.finish(id!, outcome === 'executed' ? 'operator_executed' : 'operator_not_executed')) {
        throw new Error('没有对应的待核对记录，未修改状态');
      }
      console.info(JSON.stringify({ reconciled: id, outcome }));
    } finally {
      store.close();
    }
  } finally {
    await lease.close();
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : '对账未完成');
  process.exitCode = 1;
});
