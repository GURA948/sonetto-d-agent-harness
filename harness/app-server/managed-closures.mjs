// T2 managed-workbench closure policy.
//
// R15b marks 23 native shell surfaces as CLOSE. This module makes the decision
// explicit and enforceable at the gateway boundary:
// - DENY: local execution / local integration surfaces with no H contract.
// - LOCAL_ONLY: pure local UI that may stay, but must be labelled as local, not H.
//
// A gateway that serves the managed workbench must call assertManagedOperationAllowed()
// before dispatching a local operation, and must never translate a denied operation
// into a local execution fallback.

export const MANAGED_CLOSE_SURFACES = Object.freeze([
  {
    id: 'file-tree', label: '侧栏工作区文件树', decision: 'LOCAL_ONLY',
    reason: 'read-only local view; must be labelled local, not H fact',
    patterns: [],
  },
  {
    id: 'settings-general', label: '设置首页', decision: 'LOCAL_ONLY',
    reason: 'application settings, no H business write',
    patterns: [],
  },
  {
    id: 'appearance', label: '外观/主题/字号', decision: 'LOCAL_ONLY',
    reason: 'pure local preference',
    patterns: [],
  },
  {
    id: 'shortcuts', label: '快捷键', decision: 'LOCAL_ONLY',
    reason: 'pure local preference',
    patterns: [],
  },
  {
    id: 'personalization', label: '个性化/通用/智能体行为', decision: 'LOCAL_ONLY',
    reason: 'local UI preference; no H execution',
    patterns: [],
  },
  {
    id: 'plugins', label: '插件市场/已安装/开关/卸载', decision: 'DENY',
    reason: 'T4 waits for H plugin/skill contract; local install would be a second execution source',
    patterns: ['plugins/', 'plugin/', 'pluginManagement/', 'installPlugin', 'setPluginEnabled', 'uninstallPlugin'],
  },
  {
    id: 'mcp', label: 'MCP 服务器增删改/开关/同步', decision: 'DENY',
    reason: 'MCP is H-managed; no H directory/enable contract',
    patterns: ['mcp/', 'mcpServer/', 'installMcp', 'setMcpEnabled'],
  },
  {
    id: 'skills', label: '技能安装/导入/开关/删除', decision: 'DENY',
    reason: 'H-managed skills; no H list/enable/status contract',
    patterns: ['skills/', 'skill/', 'installSkill', 'setSkillEnabled', 'uninstallSkill'],
  },
  {
    id: 'automations', label: '自动化创建/编辑/启用/立即运行/删除', decision: 'DENY',
    reason: 'local scheduling would be local execution, forbidden by G-04',
    patterns: ['automations/', 'automation/', 'cron/', 'createAutomation', 'runAutomationNow', 'setAutomationEnabled'],
  },
  {
    id: 'hooks', label: '生命周期 Hooks', decision: 'DENY',
    reason: 'local script execution with no H contract',
    patterns: ['hooks/', 'hook/', 'installHook', 'runHook'],
  },
  {
    id: 'browser-settings', label: '浏览器设置/权限/站点/设计模式', decision: 'DENY',
    reason: 'local browser permission and site mutation; H browser contract is separate',
    patterns: ['browser/settings', 'browser/site', 'browser/permission', 'browser/design'],
  },
  {
    id: 'computer-use', label: 'Computer Use 本机屏幕控制', decision: 'DENY',
    reason: 'local execution authority, forbidden by G-04',
    patterns: ['computerUse/', 'computer-use/', 'cua/'],
  },
  {
    id: 'commands', label: '斜杠命令管理', decision: 'LOCAL_ONLY',
    reason: 'local prompt snippets; does not execute H',
    patterns: [],
  },
  {
    id: 'file-search-index', label: '工作区文件搜索索引', decision: 'LOCAL_ONLY',
    reason: 'local read-only index',
    patterns: [],
  },
  {
    id: 'data-sync', label: '设置/插件数据同步', decision: 'DENY',
    reason: 'depends on plugin/Host service; no H contract',
    patterns: ['dataSync/', 'data-sync/', 'syncSettings', 'syncPlugins'],
  },
  {
    id: 'migration', label: '迁移（已注释停用）', decision: 'LOCAL_ONLY',
    reason: 'already disabled in native UI',
    patterns: [],
  },
  {
    id: 'file-panel-write', label: '文件面板打开/预览/编辑保存', decision: 'DENY',
    reason: 'writing local files is local execution; only a labelled read-only preview may remain',
    patterns: ['files/write', 'file/write', 'writeFile', 'saveFile', 'editFile'],
  },
  {
    id: 'browser-panel', label: '浏览器面板内嵌浏览/人工操作', decision: 'LOCAL_ONLY',
    reason: 'read-only local view may remain; no H business write; must be labelled local',
    patterns: [],
  },
  {
    id: 'terminal', label: '终端 PTY 命令', decision: 'DENY',
    reason: 'local execution authority, G-04 says execution belongs to H',
    patterns: ['terminal/', 'pty/', 'runTerminal', 'createTerminal', 'sendTerminalInput'],
  },
  {
    id: 'review-git', label: '评审/Git 面板 status/diff/commit', decision: 'DENY',
    reason: 'commit is a local write; turn diff belongs to the conversation package',
    patterns: ['git/commit', 'git/push', 'git/reset', 'review/commit', 'review/apply'],
  },
  {
    id: 'sites', label: 'Sites 面板', decision: 'DENY',
    reason: 'depends on plugin market; no H site contract',
    patterns: ['sites/', 'site/'],
  },
  {
    id: 'side-panel-layout', label: '侧栏活动/多标签侧边面板布局', decision: 'LOCAL_ONLY',
    reason: 'pure local layout state',
    patterns: [],
  },
  {
    id: 'command-center', label: '命令中心/快速打开', decision: 'LOCAL_ONLY',
    reason: 'pure local navigation',
    patterns: [],
  },
]);

export const MANAGED_CLOSE_DENIED = Object.freeze(
  MANAGED_CLOSE_SURFACES.filter(item => item.decision === 'DENY'),
);
export const MANAGED_CLOSE_LOCAL_ONLY = Object.freeze(
  MANAGED_CLOSE_SURFACES.filter(item => item.decision === 'LOCAL_ONLY'),
);

const deniedPatterns = MANAGED_CLOSE_DENIED.flatMap(item =>
  item.patterns.map(pattern => ({ surface: item.id, pattern: pattern.toLowerCase() })));

export function normalizedOperation(operation) {
  if (typeof operation !== 'string' || !operation.trim()) throw Error('sonetto.workbench.operation_invalid');
  return operation.trim().toLowerCase();
}

export function findClosedSurface(operation) {
  const value = normalizedOperation(operation);
  const match = deniedPatterns.find(item =>
    value === item.pattern || value.startsWith(item.pattern) ||
    (item.pattern.endsWith('/') && value.startsWith(item.pattern.slice(0, -1) + '/')));
  return match?.surface ?? null;
}

export function isManagedOperationAllowed(operation) {
  return findClosedSurface(operation) === null;
}

export function assertManagedOperationAllowed(operation) {
  const surface = findClosedSurface(operation);
  if (surface) throw Error('sonetto.workbench.closed_no_h_contract:' + surface);
  return true;
}

export function auditManagedClosures() {
  const ids = new Set(MANAGED_CLOSE_SURFACES.map(item => item.id));
  if (ids.size !== MANAGED_CLOSE_SURFACES.length) throw Error('duplicate managed closure id');
  if (MANAGED_CLOSE_SURFACES.length !== 23) throw Error('managed closure list must cover R15b 23 rows');
  for (const item of MANAGED_CLOSE_DENIED) {
    if (!item.patterns.length) throw Error('denied closure without pattern: ' + item.id);
  }
  return {
    total: MANAGED_CLOSE_SURFACES.length,
    denied: MANAGED_CLOSE_DENIED.length,
    localOnly: MANAGED_CLOSE_LOCAL_ONLY.length,
    deniedSurfaces: MANAGED_CLOSE_DENIED.map(item => item.id),
  };
}
