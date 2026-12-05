type ChangeEvent = {name: string | null; input: unknown; output: unknown};
type Patch = {oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[]};
type FileChange = {path: string; additions: number; deletions: number; writeCount: number;
  toolNames: string[]; patches: Patch[]; previewComplete: boolean};

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* 旧回执可能被截断。 */ }
}

function lines(text: string) {
  return text ? text.split(/\r?\n/).slice(0, text.endsWith('\n') ? -1 : undefined) : [];
}

export function projectFileChanges(events: readonly ChangeEvent[], limit: number) {
  const files = new Map<string, FileChange>();
  let complete=events.length<=limit;
  for (const event of events.slice(0,limit)) {
    const result=object(event.output);
    if (typeof result?.file!=='string' || !result.file) { complete=false; continue; }
    const create=event.name==='create_project_file';
    const input=create ? object(event.input) : undefined;
    const before=create ? '' : result.removed;
    const after=create ? input?.text : result.inserted;
    const known=typeof before==='string' && typeof after==='string';
    const removed=typeof before==='string' ? lines(before) : [];
    const inserted=typeof after==='string' ? lines(after) : [];
    const additions=typeof result.additions==='number' && Number.isSafeInteger(result.additions) && result.additions>=0
      ? result.additions : inserted.length;
    const deletions=typeof result.deletions==='number' && Number.isSafeInteger(result.deletions) && result.deletions>=0
      ? result.deletions : removed.length;
    const line=create ? 0 : result.line;
    const patchComplete=known && result.truncated!==true && additions===inserted.length && deletions===removed.length &&
      typeof line==='number' && Number.isSafeInteger(line) && line>=0;
    const current=files.get(result.file) ?? {
      path:result.file,additions:0,deletions:0,writeCount:0,toolNames:[],patches:[],previewComplete:true,
    };
    current.additions+=additions;
    current.deletions+=deletions;
    current.writeCount++;
    const tool=create ? 'Write' : 'Edit';
    if (!current.toolNames.includes(tool)) current.toolNames.push(tool);
    if (patchComplete && typeof line==='number') current.patches.push({
      oldStart:line,oldLines:deletions,newStart:create?1:line,newLines:additions,
      lines:[...removed.map(part=>'-'+part),...inserted.map(part=>'+'+part)],
    });
    current.previewComplete &&= patchComplete;
    complete &&= patchComplete;
    files.set(current.path,current);
  }
  const items=[...files.values()];
  return {files:items.length,additions:items.reduce((sum,item)=>sum+item.additions,0),
    deletions:items.reduce((sum,item)=>sum+item.deletions,0),complete,items};
}
