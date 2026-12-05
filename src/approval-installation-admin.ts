import { lstatSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ApprovalNotifications } from './approval-notifications.js';
import { acquireController } from './controller-lease.js';
import { AppError } from './errors.js';
import { privateDirectory, writePrivate } from './local-files.js';
import type { StateStore } from './state.js';

const usage = [
  'Stop the service before managing a device in its existing data directory.',
  'node dist/approval-installation-admin.js provision --data-dir <absolute path> --session <UUID> --opt-in',
  'node dist/approval-installation-admin.js rotate --data-dir <absolute path> --device <UUID>',
  'node dist/approval-installation-admin.js revoke --data-dir <absolute path> --device <UUID>',
].join('\n');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type Action = { kind: 'provision'; sessionId: string } | { kind: 'revoke' | 'rotate'; deviceId: string };

function parseCommand(args: string[]): { dataDir: string; action: Action } {
  const invalid = () => new AppError('invalid_approval_installation_arguments');
  const [command, ...options] = args;
  if (command !== 'provision' && command !== 'revoke' && command !== 'rotate') throw invalid();
  const { values, tokens } = parseArgs({
    args: options,
    tokens: true,
    options: {
      'data-dir': { type: 'string' },
      'session': { type: 'string' },
      'device': { type: 'string' },
      'opt-in': { type: 'boolean' },
    },
  });
  const dataDir = values['data-dir'];
  const names = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (!dataDir || !isAbsolute(dataDir) || names.length !== tokens.length || new Set(names).size !== names.length) throw invalid();

  if (command === 'provision' && values.session && uuid.test(values.session) && values.device === undefined) {
    if (values['opt-in'] !== true) throw new AppError('approval_notification_opt_in_required');
    return { dataDir, action: { kind: command, sessionId: values.session } };
  }
  if (command !== 'provision' && values.device && uuid.test(values.device) && values.session === undefined && values['opt-in'] === undefined) {
    return { dataDir, action: { kind: command, deviceId: values.device } };
  }
  throw invalid();
}

function assertPrivateDirectory(path: string): void {
  const entry = lstatSync(path), owner = process.geteuid?.();
  if (!entry.isDirectory() || (owner !== undefined && (entry.uid !== owner || (entry.mode & 0o077) !== 0))) {
    throw new AppError('approval_installation_directory_unsafe');
  }
}

function existingDataDirectory(path: string): string {
  try {
    const dataDir = realpathSync(path), control = join(dataDir, 'control');
    assertPrivateDirectory(control);
    const state = lstatSync(join(control, 'state.sqlite'));
    if (!state.isFile() || state.nlink !== 1 || state.size === 0) throw new AppError('approval_installation_state_unavailable');
    return dataDir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AppError('approval_installation_state_unavailable');
    throw error;
  }
}

/** The caller holds the controller lease for this store. */
export function changeApprovalInstallation(store: StateStore, action: Action) {
  const notifications = new ApprovalNotifications(store);
  if (action.kind === 'revoke') {
    notifications.optOut(action.deviceId);
    return { deviceId: action.deviceId, revoked: true };
  }

  return store.atomic(() => {
    const { deviceId, bearer } = action.kind === 'provision'
      ? notifications.provision(action.sessionId, 'opt_in') : notifications.rotateCredential(action.deviceId);
    const control = join(store.dataDir, 'control');
    assertPrivateDirectory(control);
    const fileStem = action.kind === 'provision' ? deviceId : `${deviceId}.${randomUUID()}`;
    const bearerFile = join(privateDirectory(control, ['approval-handoff']), fileStem + '.bearer');
    assertPrivateDirectory(dirname(bearerFile));
    writePrivate(bearerFile, Buffer.from(bearer + '\n', 'ascii'));
    return { deviceId, bearerFile };
  });
}

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  let command;
  try {
    command = parseCommand(args);
  } catch (error) {
    console.error(error instanceof AppError ? error.code : 'invalid_approval_installation_arguments');
    process.exitCode = 1;
    return;
  }
  try {
    const dataDir = existingDataDirectory(command.dataDir);
    if (process.platform === 'win32') throw new AppError('approval_installation_requires_posix');
    const lease = await acquireController(dataDir);
    let result;
    try {
      const { StateStore } = await import('./state.js');
      const store = new StateStore(dataDir);
      try { result = changeApprovalInstallation(store, command.action); }
      finally { store.close(); }
    } finally {
      await lease.close();
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof AppError ? error.code : 'approval_installation_failed');
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
