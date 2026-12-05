import assert from 'node:assert/strict';
import { attachmentCards, messageImages, teamRows, teamSummary } from './project-surface.mjs';

const cards = attachmentCards([{
  attachmentId: 'sha256:abc',
  name: 'one.png',
  mediaType: 'image/png',
  bytes: 12,
}]);
assert.deepEqual(cards, [{ ref: 'sha256:abc', fileName: 'one.png', mime: 'image/png', bytes: 12 }]);
assert.deepEqual(messageImages([]), undefined);
assert.deepEqual(messageImages([{ data: 'qq==', mimeType: 'image/png', name: 'one.png' }]),
  [{ data: 'qq==', mimeType: 'image/png', name: 'one.png' }]);
const summary = teamSummary({
  roles: [{ name: '测试分析员', code: 'analyst', purpose: '只读分析与协作', model: 'deepseek-v4.1-flash' }],
  tasks: [{ title: '小项目', employee: '测试分析员', review: '退回', artifact: 'sha256:def' }],
});
assert.match(summary, /测试分析员（analyst）/);
assert.match(summary, /退回/);
assert.match(summary, /sha256:def/);
// 任务挂到原任务回合，成果/审查/员工随任务行呈现；无锚点任务留在顶部。
const mapped = teamRows([
  { title: '实现 focus_summary', employee: '测试分析员', review: '已退回：引号未闭合', turnId: 'turn-a',
    sha: '0123456789abcdef0123456789abcdef01234567', artifact: 'focus_summary.py' },
  { title: '无锚点任务', employee: '测试分析员', review: '进行中' },
], [{ id: 'turn-a', position: 7, createdAt: 42 }]);
assert.equal(mapped.rows.length, 1);
assert.equal(mapped.rows[0].rowId, 7_800_001);
assert.equal(mapped.rows[0].kind, 'assistantText');
assert.match(mapped.rows[0].text, /测试分析员/);
assert.match(mapped.rows[0].text, /已退回/);
assert.match(mapped.rows[0].text, /0123456789ab/);
assert.match(mapped.rows[0].text, /focus_summary\.py/);
assert.deepEqual(mapped.remaining.map((task) => task.title), ['无锚点任务']);
// 交付失败必须保留在原任务行上：code 与可读原因都要能在重开后看到。
const failed = teamRows([
  { title: '交付冲突任务', employee: '测试分析员', review: '已审查', turnId: 'turn-b',
    deliveryError: { code: 'team_receipt_conflict', message: '交付被拒：回执不一致。', at: 1, retryable: false } },
], [{ id: 'turn-b', position: 8, createdAt: 43 }]);
assert.match(failed.rows[0].text, /交付失败/);
assert.match(failed.rows[0].text, /team_receipt_conflict/);
assert.match(failed.rows[0].text, /回执不一致/);
const waiting = { title: '原项目', employee: 'gura', review: 'blocked', turnId: 'turn-a',
  resourceWait: { stages: ['implement'] } };
const waitingRows = teamRows([waiting], [{ id: 'turn-a', position: 7, createdAt: 42 }]);
assert.equal(waitingRows.rows[0].text, '原项目 · gura · 等待资源');
assert.deepEqual(waitingRows.remaining, []);
assert.equal(teamSummary({ tasks: [{ ...waiting, review: 'in_progress', resourceWait: { stages: ['replan'] } }] }),
  '原项目 · gura · in_progress · 等待资源');
assert.equal(teamSummary({ tasks: [{ ...waiting, review: 'delivered' }] }), '原项目 · gura · delivered');
assert.equal(teamSummary({ tasks: [{ ...waiting, resourceWait: { stages: [] } }] }), '原项目 · gura · blocked');
assert.equal(teamSummary({ tasks: [{ ...waiting, resourceWait: undefined }] }), '原项目 · gura · blocked');
console.log('project-surface ok');
