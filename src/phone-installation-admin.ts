import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireController } from './controller-lease.js';
import { AppError } from './errors.js';
import { privateDirectory, writePrivate } from './local-files.js';
import { PhoneInstallations } from './phone-installations.js';
import { StateStore } from './state.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function checkWindowsAcl(dataDir: string, handoff?: string, credential?: string): void {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./windows-phone-acl.ps1', import.meta.url));
  const control = join(dataDir, 'control');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-DataDir', dataDir, '-ControlDir', control, '-Database', join(control, 'state.sqlite')];
  if (handoff) args.push('-HandoffDir', handoff);
  if (credential) args.push('-CredentialFile', credential);
  const result = spawnSync(powershell, args, { windowsHide: true, timeout: 15_000, stdio: 'pipe' });
  if (result.status !== 0 || result.error) throw new AppError('phone_installation_directory_unsafe');
}

/** Local owner only; stop the controller before issuing or revoking a device credential. */
async function main(args: string[]): Promise<void> {
  const [dir, action, option, ...rest] = args;
  if (!dir || !isAbsolute(dir) || rest.length ||
      !((action === 'provision' && option === '--opt-in') || (action === 'revoke' && option && uuid.test(option)))) {
    throw new AppError('invalid_phone_installation_arguments');
  }
  const uid = process.geteuid?.();
  if (uid === undefined && process.platform !== 'win32') throw new AppError('phone_installation_requires_posix');
  if (lstatSync(dir).isSymbolicLink()) throw new AppError('phone_installation_directory_unsafe');
  const dataDir = realpathSync(dir), control = join(dataDir, 'control');
  const directory = lstatSync(control), database = lstatSync(join(control, 'state.sqlite'));
  if (!directory.isDirectory() || directory.isSymbolicLink() || !database.isFile() || database.isSymbolicLink() || database.nlink !== 1 || database.size === 0 ||
      (uid !== undefined && (directory.uid !== uid || (directory.mode & 0o077) !== 0 || database.uid !== uid || (database.mode & 0o077) !== 0))) {
    throw new AppError('phone_installation_directory_unsafe');
  }
  if (process.platform === 'win32') checkWindowsAcl(dataDir);
  const lease = await acquireController(dataDir);
  try {
    if (process.platform === 'win32') checkWindowsAcl(dataDir);
    const store = new StateStore(dataDir);
    try {
      const devices = new PhoneInstallations(store);
      if (action === 'revoke') {
        if (!devices.revoke(option!)) throw new AppError('phone_installation_not_found', 404);
        console.log(JSON.stringify({ revoked: option }));
        return;
      }
      const result = store.atomic(() => {
        const handoff = privateDirectory(control, ['phone-handoff']);
        const entry = lstatSync(handoff);
        if (uid !== undefined && (entry.uid !== uid || (entry.mode & 0o077) !== 0)) throw new AppError('phone_installation_directory_unsafe');
        if (process.platform === 'win32') checkWindowsAcl(dataDir, handoff);
        const device = devices.provision();
        const path = join(handoff, device.id + '.credential');
        writePrivate(path, Buffer.from(device.credential, 'ascii'));
        if (process.platform === 'win32') {
          try { checkWindowsAcl(dataDir, handoff, path); }
          catch (error) { unlinkSync(path); throw error; }
        }
        return { installationId: device.id, credentialFile: path };
      });
      console.log(JSON.stringify(result));
    } finally { store.close(); }
  } finally { await lease.close(); }
}

if (import.meta.main) main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof AppError ? error.code : 'phone_installation_failed');
  process.exitCode = 1;
});
