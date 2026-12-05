import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { approvalInteraction, confirmedFileChangesFromActivity, fileChangeTotals, fileChangesFromActivity, subagentProjection } from './project-projection.mjs';

// 创建：行数按内容行计，末尾换行不多算一行；补丁从第 1 行开始。
const created = fileChangesFromActivity([
  { name: 'create_project_file', input: JSON.stringify({ path: 'note.txt', text: 'hello\nworld\n' }),
    output: JSON.stringify({ file: 'note.txt' }) },
]);
assert.equal(created.length, 1);
assert.equal(created[0].path, 'note.txt');
assert.equal(created[0].additions, 2);
assert.equal(created[0].deletions, 0);
assert.equal(created[0].writeCount, 1);
assert.deepEqual(created[0].toolNames, ['Write']);
assert.deepEqual(created[0].patches, [{
  oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+hello', '+world'],
}]);

// 编辑：行号/整行块取工具回执（H 的 removed/inserted），同文件两次编辑聚合。
const edited = fileChangesFromActivity([
  { name: 'edit_project_text', input: JSON.stringify({ oldText: 'a', newText: 'b' }),
    output: JSON.stringify({ file: 'src/app.py', line: 4, removed: 'a', inserted: 'b' }) },
  { name: 'edit_project_text', input: JSON.stringify({ oldText: 'c\nd', newText: 'c' }),
    output: JSON.stringify({ file: 'src/app.py', line: 9, removed: 'c\nd', inserted: 'c' }) },
  { name: 'read_project_lines', input: JSON.stringify({ path: 'src/app.py' }), output: '{}' },
]);
assert.equal(edited.length, 1);
assert.equal(edited[0].additions, 2); // b + c
assert.equal(edited[0].deletions, 3); // a + c,d
assert.equal(edited[0].writeCount, 2);
assert.deepEqual(edited[0].toolNames, ['Edit']);
assert.deepEqual(edited[0].patches.map((patch) => patch.oldStart), [4, 9]);
assert.deepEqual(edited[0].patches[0].lines, ['-a', '+b']);
assert.deepEqual(edited[0].patches[1].lines, ['-c', '-d', '+c']);
assert.deepEqual(fileChangeTotals(edited), { files: 1, additions: 2, deletions: 3 });

// 旧回执没有 removed/inserted 时回落到入参的 oldText/newText，仍能给出补丁。
const fallback = fileChangesFromActivity([
  { name: 'edit_project_text', input: JSON.stringify({ oldText: 'x', newText: 'y' }),
    output: JSON.stringify({ file: 'b.txt', line: 2 }) },
]);
assert.deepEqual(fallback[0].patches, [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-x', '+y'] }]);
const halfLegacy = fileChangesFromActivity([
  { name: 'edit_project_text', input: JSON.stringify({ oldText: 'request-old', newText: 'request-new' }),
    output: JSON.stringify({ file: 'b.txt', line: 2, removed: 'receipt-old' }) },
]);
assert.deepEqual(halfLegacy[0].patches[0].lines, ['-receipt-old', '+request-new']);

// 严格入口：只认已结束且未失败的回执；未截断编辑按回执整行块出补丁，
// 同路径先成功后截断时保留子集但标不完整；创建只有 {file}，不猜内容。
const strict = confirmedFileChangesFromActivity([
  { name: 'edit_project_text', ended: 100, failed: 0,
    input: JSON.stringify({ oldText: 'a\nb', newText: 'a' }),
    output: JSON.stringify({ file: 'src/app.py', line: 4, removed: 'a\nb', inserted: 'a', truncated: false }) },
  { name: 'edit_project_text', ended: 105, failed: 0,
    input: JSON.stringify({ path: 'clean.txt', oldText: 'p', newText: 'p\nq' }),
    output: JSON.stringify({ file: 'clean.txt', line: 1, removed: 'p', inserted: 'p\nq', truncated: false }) },
  { name: 'edit_project_text', ended: 110, failed: 0,
    input: JSON.stringify({ oldText: 'x', newText: 'y' }),
    output: JSON.stringify({ file: 'src/app.py', line: 9, removed: 'x', inserted: 'y', truncated: true }) },
  { name: 'edit_project_text', ended: 120, failed: 1,
    input: JSON.stringify({ path: 'failed.txt', oldText: 'c', newText: 'd' }),
    output: JSON.stringify({ file: 'failed.txt', line: 2, removed: 'c', inserted: 'd', truncated: false }) },
  { name: 'edit_project_text', input: JSON.stringify({ path: 'in-progress.txt', oldText: 'e', newText: 'f' }),
    output: null },
  { name: 'create_project_file', ended: 140, failed: 0,
    input: JSON.stringify({ path: 'new.txt', text: 'hello\nworld' }),
    output: JSON.stringify({ file: 'new.txt' }) },
  { name: 'create_project_file', ended: 150, failed: 1,
    input: JSON.stringify({ path: 'bad.txt', text: 'x' }),
    output: JSON.stringify({ file: 'bad.txt' }) },
]);
assert.deepEqual(strict.files, [{
  path: 'src/app.py', additions: 1, deletions: 2, writeCount: 1, toolNames: ['Edit'], complete: false,
  patches: [{ oldStart: 4, oldLines: 2, newStart: 4, newLines: 1, lines: ['-a', '-b', '+a'] }],
}, {
  path: 'clean.txt', additions: 2, deletions: 1, writeCount: 1, toolNames: ['Edit'], complete: true,
  patches: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-p', '+p', '+q'] }],
}]);
assert.deepEqual(strict.createdFiles, [{ path: 'new.txt' }]);
assert.deepEqual(strict.unconfirmed, [
  { path: 'src/app.py', tool: 'Edit', reason: 'truncated' },
  { path: 'failed.txt', tool: 'Edit', reason: 'failed' },
  { path: 'in-progress.txt', tool: 'Edit', reason: 'pending' },
  { path: 'bad.txt', tool: 'Write', reason: 'failed' },
]);

// 严格入口不拿入参兜底补丁；缺 removed/inserted 或截断标记的回执只进不可确认集合。
const noFallback = confirmedFileChangesFromActivity([
  { name: 'edit_project_text', ended: 1, failed: 0,
    input: JSON.stringify({ path: 'legacy.txt', oldText: 'x', newText: 'y' }),
    output: JSON.stringify({ file: 'legacy.txt', line: 2, truncated: false }) },
  { name: 'edit_project_text', ended: 2, failed: 0,
    input: JSON.stringify({ path: 'flagless.txt', oldText: 'x', newText: 'y' }),
    output: JSON.stringify({ file: 'flagless.txt', line: 3, removed: 'x', inserted: 'y' }) },
]);
assert.deepEqual(noFallback.files, []);
assert.deepEqual(noFallback.createdFiles, []);
assert.deepEqual(noFallback.unconfirmed, [
  { path: 'legacy.txt', tool: 'Edit', reason: 'incomplete-lines' },
  { path: 'flagless.txt', tool: 'Edit', reason: 'missing-truncation-flag' },
]);

// 非编辑工具与非 JSON 回执不产生文件变更。
assert.deepEqual(fileChangesFromActivity([
  { name: 'run_project_test', input: '{}', output: 'not json' },
  { name: 'edit_project_text', input: null, output: null },
]), []);

// 子智能体：运行中进 running，结束进 ended 且带 endedAt；没有子任务时返回 null。
const turns = [
  { assistant: 'Vertin', status: 'running', activity: [
    { id: 'child/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', kind: 'subagent', name: '分析员',
      input: JSON.stringify({ title: '读取规格', instruction: '读 README', parentToolCallId: 'call-1/call-1' }),
      output: null, failed: 0, started: 100, ended: null },
  ] },
  { assistant: 'Vertin', status: 'completed', activity: [
    { id: 'child/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', kind: 'subagent', name: '分析员',
      input: JSON.stringify({ title: '汇总', instruction: '汇总', parentToolCallId: 'call-2/call-2' }),
      output: '完成', failed: 0, started: 50, ended: 60 },
    { id: 'child/cccccccc-cccc-cccc-cccc-cccccccccccc', kind: 'subagent', name: '分析员',
      input: JSON.stringify({ title: '失败任务', instruction: '失败', parentToolCallId: 'call-3/call-3' }),
      output: '失败', failed: 1, started: 70, ended: 80 },
  ] },
];
const projection = subagentProjection(turns, 5);
assert.equal(projection.revision, 5);
assert.deepEqual(projection.childSessionIds, [
  'sess_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'sess_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  'sess_cccccccc-cccc-cccc-cccc-cccccccccccc',
]);
assert.deepEqual(projection.running.map((row) => [row.title, row.status, row.toolCallId]),
  [['读取规格', 'running', 'call-1/call-1']]);
assert.equal(projection.endedTotal, 2);
assert.deepEqual(projection.ended.map((row) => [row.title, row.status]),
  [['汇总', 'success'], ['失败任务', 'failed']]);
assert.equal(subagentProjection([{ assistant: 'Vertin', status: 'completed', activity: [] }], 2), null);

// 审批 → 原生权限卡：命令预览用绝对 cwd，单选项只有允许一次/拒绝；无命令时仍给出可拒绝的卡。
const approval = approvalInteraction({
  id: '11111111-1111-1111-1111-111111111111', version: 'v1', createdAt: 9,
  command: 'npm test', workdir: '.', explanation: '将运行测试命令',
}, 'D:/work');
assert.equal(approval.interactionId, 'approval:11111111-1111-1111-1111-111111111111');
assert.equal(approval.payload.toolName, 'Bash');
assert.deepEqual(approval.payload.detail.rawInput, { command: 'npm test', cwd: 'D:/work' });
assert.deepEqual(approval.payload.options.map((option) => option.optionId), ['allowOnce', 'deny']);
const noCommand = approvalInteraction({ id: '22222222-2222-2222-2222-222222222222', version: 'v2',
  target: '读取剪贴板', consequence: '只执行一次' }, 'D:/work');
assert.equal(noCommand.payload.toolName, 'Tool');
assert.deepEqual(noCommand.payload.detail.rawInput, {});
assert.equal(noCommand.payload.summary, '读取剪贴板');

console.log('project-projection ok');

const newPath='docs/报告.md', newText='第一行\r\n第二行\n';
const checksum=text=>createHash('sha256').update(text,'utf8').digest('hex');
const writeReceipt={file:newPath,additions:2,sha256:checksum(newText)};
const createActivity=(input={path:newPath,text:newText},receipt=writeReceipt,flags={})=>({
  name:'create_project_file',ended:200,failed:0,input:JSON.stringify(input),output:JSON.stringify(receipt),...flags});
const editActivity={name:'edit_project_text',ended:220,failed:0,output:JSON.stringify({
  file:'existing.md',line:2,removed:'old',inserted:'new',truncated:false})};
const verified=confirmedFileChangesFromActivity([createActivity(),editActivity]);
assert.deepEqual(fileChangeTotals(verified.files),{files:2,additions:3,deletions:1});
assert.deepEqual(verified.files[0].patches,[{oldStart:0,oldLines:0,newStart:1,newLines:2,lines:['+第一行','+第二行']}]);
assert(verified.files.every(file=>file.complete));
for(const malformed of [
  createActivity(undefined,{file:newPath,additions:2}),createActivity(undefined,{...writeReceipt,sha256:'0'.repeat(64)}),
  createActivity(undefined,{...writeReceipt,additions:1}),createActivity(undefined,{...writeReceipt,truncated:true}),
  createActivity({path:newPath,text:'[REDACTED]'}),createActivity({path:'elsewhere.md',text:newText}),
  createActivity(undefined,undefined,{input:'{"text":'}),createActivity(undefined,undefined,{failed:1}),
  createActivity(undefined,undefined,{failed:null}),createActivity(undefined,undefined,{ended:null}),
  ...['../bad','/bad','C:\\bad','a/[REDACTED]','a/../b'].map(path=>createActivity({path,text:newText},{...writeReceipt,file:path})),
]) assert.deepEqual(confirmedFileChangesFromActivity([malformed]).files,[]);
assert.equal(confirmedFileChangesFromActivity([createActivity(),createActivity({path:newPath,text:'partial'})]).files[0].complete,false);
for (const [text,lines] of [['',[]],['one\r',['+one\r']],['\n',['+']]]) {
  const [file]=confirmedFileChangesFromActivity([createActivity({path:newPath,text},
    {file:newPath,additions:lines.length,sha256:checksum(text)})]).files;
  assert.deepEqual(file.patches[0].lines,lines);
}

assert.equal(confirmedFileChangesFromActivity([createActivity({path:'./'+newPath,text:newText})]).files[0].path,newPath);

for(const status of ['completed','cancelled','failed','interrupted']) {
  const directory=subagentProjection([{...turns[0],status}],6);
  assert.deepEqual(directory.running,[]);
  assert.equal(directory.endedTotal,1);
  assert.equal(directory.ended[0].status,'cancelled');
  assert.equal('endedAt' in directory.ended[0],false);
}
assert.equal(subagentProjection([{...turns[0],status:'queued'}],6).running[0].status,'waiting');
