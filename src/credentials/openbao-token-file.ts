import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const SLOT_NAME = 'sonetto-openbao-token';
const MAX_BYTES = 1025;

function stamp(file: BigIntStats): string {
  return [file.dev, file.ino, file.size, file.mode, file.uid, file.ctimeNs, file.mtimeNs].join(':');
}

/** Only the ordinary controller opens the fixed administrator credential slot. */
export function openOpenBaoTokenFile(directory: string | undefined): { token: string; current(): boolean } {
  const uid = process.geteuid?.();
  if (process.platform !== 'linux' || uid === undefined || !directory || !isAbsolute(directory)) throw new Error();
  const owner = BigInt(uid);
  const privateFile = (file: BigIntStats) => (file.uid === owner || file.uid === 0n) && (file.mode & 0o077n) === 0n;
  const path = join(directory, SLOT_NAME);
  const inspect = () => {
    const dir = lstatSync(directory, { bigint: true });
    const file = lstatSync(path, { bigint: true });
    if (!dir.isDirectory() || !privateFile(dir) || realpathSync(directory) !== directory ||
        !file.isFile() || !privateFile(file) || file.nlink !== 1n || file.size < 1n || file.size > MAX_BYTES) throw new Error();
    return [dir.dev, dir.ino, dir.mode, dir.uid, stamp(file)].join(':');
  };
  const initial = inspect();
  const current = () => {
    try { return inspect() === initial; }
    catch { return false; }
  };
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const bytes = Buffer.alloc(MAX_BYTES + 1);
  try {
    const info = fstatSync(file, { bigint: true });
    const count = readSync(file, bytes, 0, bytes.length, 0);
    if (!initial.endsWith(':' + stamp(info)) || count !== Number(info.size) || !current()) throw new Error();
    const size = count - (bytes[count - 1] === 10 ? 1 : 0);
    const token = bytes.toString('latin1', 0, size);
    if (!/^[!-~]{1,1024}$/.test(token)) throw new Error();
    return { token, current };
  } finally {
    bytes.fill(0);
    closeSync(file);
  }
}
