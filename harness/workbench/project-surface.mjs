// Maps the shared backend's message images and project team onto rows the
// existing ZCode transcript already renders. Bytes stay on the backend.
export function attachmentCards(items) {
  return (items ?? []).map((item) => ({
    ref: item.attachmentId,
    fileName: item.name,
    mime: item.mediaType,
    bytes: item.bytes,
  }));
}

export function messageImages(images) {
  if (!images?.length) return undefined;
  return images.map((image) => ({
    data: image.data,
    mimeType: image.mimeType,
    ...(image.name ? { name: image.name } : {}),
  }));
}

const replanReviews = new Set([
  'planning', 'blocked', 'todo', 'in_progress', 'in_review', 'changes_requested', 'awaiting_evidence', 'approved',
]);

function taskReview(task) {
  const stages = task.resourceWait?.stages;
  if (!stages?.length || task.artifact) return task.review;
  const blocked = task.review === 'blocked';
  const waiting = stages.includes('plan') || stages.includes('implement') ? blocked
    : stages[0] === 'replan' && replanReviews.has(task.review);
  if (!waiting) return task.review;
  return blocked ? '等待资源' : `${task.review} · 等待资源`;
}

export function teamSummary(team) {
  if (!team) return '';
  const roles = (team.roles ?? []).map((role) =>
    `${role.name}（${role.code}）· ${role.purpose} · ${role.model}`);
  const tasks = (team.tasks ?? []).map((task) =>
    `${task.title} · ${task.employee} · ${taskReview(task)}${task.artifact ? ' · ' + task.artifact : ''}`);
  return [...roles, ...tasks].join('\n');
}

export function taskLine(task) {
  const parts = [task.employee, taskReview(task)];
  if (task.sha) parts.push(task.sha.slice(0, 12));
  if (task.artifact) parts.push(task.artifact);
  // 交付失败必须留在原任务行上：用户重开窗口后仍能定位是哪一次派工、为什么没交付。
  const failure = task.deliveryError;
  if (failure) parts.push('交付失败' + (failure.code ? '（' + failure.code + '）' : '') +
    (failure.message ? '：' + failure.message : ''));
  return [task.title, ...parts].filter(Boolean).join(' · ');
}

// 任务带 turnId 时挂到原任务回合上；没有锚点的任务留给顶部汇总。
export function teamRows(tasks, turns) {
  const anchored = new Set();
  const rows = [];
  let index = 0;
  for (const task of tasks ?? []) {
    if (!task.turnId) continue;
    const turn = (turns ?? []).find((candidate) => candidate.id === task.turnId);
    if (!turn) continue;
    anchored.add(task.turnId + '|' + task.title);
    index += 1;
    rows.push({
      turnId: turn.id, productTurnId: turn.id, createdAt: turn.createdAt, createdAtSeq: turn.position,
      rowId: turn.position * 1_000_000 + 800_000 + index, kind: 'assistantText',
      text: taskLine(task), state: 'complete',
    });
  }
  return {
    rows,
    remaining: (tasks ?? []).filter((task) => !task.turnId || !anchored.has(task.turnId + '|' + task.title)),
  };
}
