import { createHash } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { prepareUndo } from './runtime/workspace-rollback.mjs';

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const revision = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function fileChangeLineCount(text) {
  return text ? text.split('\n').length - Number(text.endsWith('\n')) : 0;
}

export function projectTextRange(bytes, mode, start, count, displayLimit=Infinity) {
  const allLines=bytes.toString('utf8').split('\n');
  const rawLines=allLines.slice(start-1,start-1+count);
  const lines=[];
  let displayed=0;
  for (const raw of rawLines) {
    const line=raw.endsWith('\r') ? raw.slice(0,-1) : raw;
    const width=String(start+lines.length).length+1+line.length+(lines.length?1:0);
    if (displayed+width>displayLimit) break;
    displayed+=width;
    lines.push(line);
  }
  const result={lines,endOfFile:start-1+lines.length>=allLines.length};
  if (mode===undefined) return result;
  const offset=allLines.slice(0,start-1).reduce((sum,line)=>sum+line.length+1,0);
  return {...result,binding:{revision:revision(bytes),mode,start:offset,end:offset+rawLines.slice(0,lines.length).join('\n').length}};
}

function staleRead() {
  return Object.assign(new Error('File changed since your read. Read it again.'), { code: 'STALE_FILE' });
}

// Based on ZCode Edit's read-state and unique-match contract; see the upstream ledger.
export async function editProjectText(path, prior, oldText, newText, signal) {
  if (!prior) throw Error('Read the lines to change in this session before editing.');
  const lockPath = path + '.sonetto-edit.lock';
  const lock = await open(lockPath, 'wx', 0o600);
  let published = false;
  try {
    const original = await readFile(path, { signal });
    if (revision(original) !== prior.revision) throw staleRead();
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original);
    if (text.includes('\0')) throw Error('Editing requires a UTF-8 text file.');
    const crlf = text.includes('\r\n') && !/(?<!\r)\n/.test(text);
    const lineEndings = (value) => crlf ? value.replace(/\r?\n/g, '\r\n') : value;
    const before = lineEndings(oldText), after = lineEndings(newText);
    const offset = text.indexOf(before);
    if (!before || before === after || offset < 0 || text.indexOf(before, offset + 1) !== -1)
      throw Error('Specify a unique, nonempty oldText and a different replacement.');
    if (!(prior.ranges ?? [prior]).some(range=>offset>=range.start && offset+before.length<=range.end))
      throw Error('Read the range containing the replacement before editing.');
    const updated = text.slice(0, offset) + after + text.slice(offset + before.length);
    if (Buffer.byteLength(updated) > MAX_TEXT_BYTES) throw Error('Edited document exceeds the text reader limit.');
    await lock.writeFile(updated, { encoding: 'utf8', signal });
    await lock.chmod(prior.mode & 0o777);
    await lock.close();
    const journal = process.env.MUSE_HARNESS_EDIT_JOURNAL;
    const recordUndo = journal ? await prepareUndo(journal,path,original,updated) : undefined;
    if (revision(await readFile(path, { signal })) !== prior.revision) throw staleRead();
    signal.throwIfAborted();
    await rename(lockPath, path);
    published = true;
    await recordUndo?.();
    const start = offset ? text.lastIndexOf('\n',offset-1)+1 : 0;
    const boundary = text.indexOf('\n',offset+before.length);
    const end = boundary === -1 ? text.length : boundary;
    const removed = text.slice(start,end);
    const inserted = text.slice(start,offset)+after+text.slice(offset+before.length,end);
    return {before:prior.revision,after:revision(updated),line:text.slice(0,start).split('\n').length,
      additions:fileChangeLineCount(inserted),deletions:fileChangeLineCount(removed),
      removed:removed.slice(0,320),inserted:inserted.slice(0,320),truncated:removed.length>320 || inserted.length>320};
  } finally {
    await lock.close();
    if (!published) await unlink(lockPath);
  }
}
