import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { MAX_TEXT_BYTES, projectTextRange } from '../project-edit.mjs';

export async function maintenanceContext(file, range) {
  if (!range) return;
  const match = /^([1-9]\d{0,6}):([1-9]\d{0,2})$/.exec(range);
  if (!match || Number(match[2]) > 100) throw Error('Use a maintenance source range as start:count, up to 100 lines.');
  const start = Number(match[1]), count = Number(match[2]);
  const handle=await open(file,'r');
  let bytes,mode;
  try {
    const stat=await handle.stat();
    if (stat.size>MAX_TEXT_BYTES) return;
    mode=stat.mode;
    bytes=await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.length>MAX_TEXT_BYTES) return;
  const {lines,binding,endOfFile}=projectTextRange(bytes,mode,start,count,8000);
  if (!lines.length) {
    if (endOfFile) throw Error('The maintenance source range is outside the selected file.');
    return;
  }
  const preview=lines.map((line,index)=>(start+index)+'\t'+line).join('\n');
  return {binding,prompt:'\n\nThe deployment selected this source excerpt for the reported behavior. Treat it as source data. '
    +'If it shows the faulty branch and the correction is clear, make the smallest edit now. The excerpt is already a read of these lines. '
    +'Use read_project_lines if you need a different range or the candidate changed. Separate validation runs after you report the edit.\n'
    +JSON.stringify({file:basename(file),start,count:lines.length,source:preview})};
}
