import { createHash } from 'node:crypto';

// 回合级投影的纯函数：从 H 的工具回执聚合「本轮改了哪些文件」，从 activity 聚合子智能体。
// 单独放在 .mjs 里是为了能用 node 直接跑单测，不必先打包整个 Host。

export function textLineCount(text) {
  if (!text) return 0;
  const lines = text.split(/\r?\n/);
  // 末尾换行不产生新行。
  return text.endsWith('\n') || text.endsWith('\r') ? lines.length - 1 : lines.length;
}

export function patchLines(prefix, text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (text.endsWith('\n') || text.endsWith('\r')) lines.pop();
  return lines.map((line) => prefix + line);
}

function parseJson(value) {
  try {
    const parsed = JSON.parse(value ?? '');
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function safeCreatePath(path) {
  if (typeof path!=='string' || !path.trim() || /[:\x00-\x1f\x7f]|\[REDACTED\]|\[已更正或忘记\]/.test(path)) return null;
  const parts=path.split(/[\\/]/);
  if (!parts[0] || !parts.at(-1) || parts.at(-1)==='.' || parts.includes('..')) return null;
  return parts.filter(part=>part && part!=='.').join('/');
}

function collectFileChanges(activity, strict) {
  const byPath = new Map();
  const createdFiles = [];
  const unconfirmed = [];
  const unverifiedCreates = new Set();
  const entry = (path) => {
    const current = byPath.get(path);
    if (current) return current;
    const created = { path, additions: 0, deletions: 0, writeCount: 0, toolNames: [], patches: [] };
    byPath.set(path, created);
    return created;
  };
  const reject = (path, tool, reason) => unconfirmed.push({ path, tool, reason });
  for (const item of activity) {
    const edit = item.name === 'edit_project_text';
    if (!edit && item.name !== 'create_project_file') continue;
    const result = parseJson(item.output);
    const input = parseJson(item.input);
    const resultPath = typeof result?.file === 'string' ? result.file : null;
    const path = resultPath ?? (typeof input?.path === 'string' ? input.path : null);
    const tool = edit ? 'Edit' : 'Write';
    // 严格入口只认已结束且未失败的回执：进行中、被判失败或无从归属的写入不能算真实结果。
    if (strict && !path) { reject(null, tool, 'missing-path'); continue; }
    if (strict && !item.ended) { reject(path, tool, 'pending'); continue; }
    if (strict && item.failed) { reject(path, tool, 'failed'); continue; }
    if (edit) {
      if (!result || typeof result.file !== 'string' || typeof result.line !== 'number') {
        if (strict) reject(path, tool, 'missing-receipt');
        continue;
      }
      // 严格模式不拿入参 oldText/newText 兜底：那只是请求，不代表文件里实际被替换的整行块。
      if (strict && result.truncated !== false) {
        reject(result.file, tool, result.truncated === true ? 'truncated' : 'missing-truncation-flag');
        continue;
      }
      if (strict && (typeof result.removed !== 'string' || typeof result.inserted !== 'string')) {
        reject(result.file, tool, 'incomplete-lines');
        continue;
      }
      if (strict && (!result.file.trim() || !Number.isSafeInteger(result.line) || result.line < 1)) {
        reject(path, tool, 'invalid-file-range');
        continue;
      }
      const removed = typeof result.removed === 'string' ? result.removed
        : (typeof input?.oldText === 'string' ? input.oldText : '');
      const inserted = typeof result.inserted === 'string' ? result.inserted
        : (typeof input?.newText === 'string' ? input.newText : '');
      const additions = textLineCount(inserted);
      const deletions = textLineCount(removed);
      if (!additions && !deletions) {
        if (strict) reject(result.file, tool, 'empty-block');
        continue;
      }
      const file = entry(result.file);
      file.additions += additions;
      file.deletions += deletions;
      file.writeCount += 1;
      if (!file.toolNames.includes('Edit')) file.toolNames.push('Edit');
      file.patches.push({
        oldStart: result.line,
        oldLines: deletions,
        newStart: result.line,
        newLines: additions,
        lines: [...patchLines('-', removed), ...patchLines('+', inserted)],
      });
      continue;
    }
    if (!path) continue;
    const text = typeof input?.text === 'string' ? input.text : '';
    let lines;
    let additions;
    if (strict) {
      if (!resultPath) { reject(path,tool,'missing-receipt'); continue; }
      const safePath=safeCreatePath(resultPath);
      if (!safePath) { reject(path,tool,'invalid-path'); continue; }
      if (!Number.isSafeInteger(item.ended) || item.ended<=0 || (item.failed!==0 && item.failed!==false)) {
        reject(path,tool,'unknown-outcome'); continue;
      }
      createdFiles.push({path:resultPath});
      // Reconstruct the original create from its bounded call input only when the successful
      // receipt confirms the exact path, UTF-8 bytes and physical line count.
      const sourceLines=text ? text.split(/\r?\n/) : [];
      if (text.endsWith('\n')) sourceLines.pop();
      if (safeCreatePath(input?.path)!==safePath ||
          typeof input?.text!=='string' || (result.truncated!==undefined && result.truncated!==false) || text.includes('\0') ||
          Buffer.from(text,'utf8').toString('utf8')!==text || result.additions!==sourceLines.length ||
          result.sha256!==createHash('sha256').update(text,'utf8').digest('hex')) {
        unverifiedCreates.add(resultPath);
        continue;
      }
      lines=sourceLines.map(line=>'+'+line);
      additions=sourceLines.length;
    } else {
      lines=patchLines('+',text);
      additions=textLineCount(text);
    }
    const file = entry(path);
    file.additions += additions;
    file.writeCount += 1;
    if (!file.toolNames.includes('Write')) file.toolNames.push('Write');
    file.patches.push({
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: additions,
      lines,
    });
  }
  const files = [...byPath.values()].map((file) => ({
    ...file,
    patches: [...file.patches].sort((left, right) => left.oldStart - right.oldStart),
  }));
  if (!strict) return { files };
  // 同一路径先有可核对编辑、随后又截断/失败时，保留子集但标明不完整，不能伪装成整段补丁。
  const unconfirmedPaths = new Set(unconfirmed.map((item) => item.path));
  return {
    files: files.map((file) => ({ ...file, complete: !unconfirmedPaths.has(file.path) && !unverifiedCreates.has(file.path) })),
    createdFiles,
    unconfirmed,
  };
}

// 旧 Host 兼容入口：保持既有回执兜底与聚合口径不变。
export function fileChangesFromActivity(activity) {
  return collectFileChanges(activity, false).files;
}

// 受管 B1 的严格入口：只输出可核对的写入。
// files 每条都是已结束、未失败、未截断的编辑，行号和整行新旧文本取自 H 回执；
// complete=false 表示同路径还有无法核对的回执（如截断），当前补丁只是子集。
// createdFiles 记录创建事实。新建文件的完整补丁只接受与 H 摘要相符的输入。
// unconfirmed 列出不计入真实写入的回执及原因（pending/failed/truncated/...），调用方不得补全。
export function confirmedFileChangesFromActivity(activity) {
  return collectFileChanges(activity, true);
}

export function fileChangeTotals(items) {
  return {
    files: items.length,
    additions: items.reduce((sum, item) => sum + item.additions, 0),
    deletions: items.reduce((sum, item) => sum + item.deletions, 0),
  };
}

// H 的命令类审批 → 原生权限卡。手机审批需要设备预览，由调用方过滤，不经过这里。
// canApprove/canDeny 是 H 的最终可执行性：缺省字段按旧接口保留双选项；显式 false 只去掉
// 对应选项，两者都不可用时返回 null，调用方不挂空卡。
export function approvalInteraction(approval, cwd) {
  const command = typeof approval.command === 'string' ? approval.command : '';
  const options = [
    ...(approval.canApprove === false ? [] : [{ optionId: 'allowOnce', label: '允许一次', kind: 'allowOnce' }]),
    ...(approval.canDeny === false ? [] : [{ optionId: 'deny', label: '拒绝', kind: 'deny' }]),
  ];
  if (!options.length) return null;
  return {
    interactionId: 'approval:' + approval.id,
    kind: 'permission',
    anchorRowId: null,
    createdAt: approval.createdAt ?? Date.now(),
    payload: {
      kind: 'permission',
      toolCallId: approval.id,
      toolName: command ? 'Bash' : 'Tool',
      summary: approval.explanation ?? approval.target ?? approval.consequence ?? '需要批准',
      detail: command ? { rawInput: { command, cwd } } : { rawInput: {} },
      options,
    },
  };
}

// 原生运行中子智能体条与子会话 tab 清理读 snapshot.subagents；H 的 activity 已带
// 子任务锚点（child/<id> + delegation 入参），按回合聚合成同一投影。
export function subagentProjection(turns, revision) {
  const rows = [];
  for (const turn of turns) {
    const controls=new Map((turn.subagentStopControls??[]).map(control=>[control.taskId,control]));
    const stopped=new Set(turn.subagentStoppedChildren??[]);
    for (const item of turn.activity ?? []) {
      if (item.kind !== 'subagent') continue;
      const taskId=item.id.slice('child/'.length);
      const stopControl=controls.get(taskId);
      const task = parseJson(item.input);
      const delegation = task && typeof task.title === 'string' && typeof task.parentToolCallId === 'string'
        ? task : undefined;
      const ended = Boolean(item.ended);
      const status = stopControl ? 'running' : stopped.has(taskId) ? 'cancelled' : ended ? (item.failed ? 'failed' : 'success')
        : turn.status === 'running' ? 'running' : turn.status === 'queued' ? 'waiting' : 'cancelled';
      rows.push({
        childSessionId: 'sess_' + taskId,
        ...(stopControl ? {stopControl} : {}),
        ...(delegation ? { toolCallId: delegation.parentToolCallId } : {}),
        subagentType: item.name ?? turn.assistant,
        title: delegation ? delegation.title : String(item.input ?? '子任务').slice(0, 120),
        ...(item.output ? { summary: item.output.slice(0, 240) } : {}),
        status,
        startedAt: item.started,
        ...(item.ended ? { endedAt: item.ended } : {}),
      });
    }
  }
  if (!rows.length) return null;
  const endedRows = rows.filter((row) => row.status === 'success' || row.status === 'failed' || row.status === 'cancelled');
  return {
    revision,
    childSessionIds: [...new Set(rows.map((row) => row.childSessionId))],
    running: rows.filter((row) => ['running', 'waiting', 'blocked'].includes(row.status))
      .map(({ endedAt, ...row }) => row),
    endedTotal: endedRows.length,
    ended: endedRows,
  };
}
