import { openAiBaseUrl, type AppConfig } from './config.js';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type Model = {
  id: string; object: 'model'; owned_by: string; provider: string;
  reasoning_levels: string[]; default_reasoning_level: string; fixed: boolean; default: boolean;
};

export const agentPresets = [{ id: 'standard', name: 'Standard' }, { id: 'minimal', name: 'Minimal' }] as const;
export type AgentPreset = typeof agentPresets[number]['id'];
export function agentPreset(value: unknown): AgentPreset {
  if (value === undefined) return 'standard';
  if (value === 'standard' || value === 'minimal') return value;
  throw new AppError('agent_preset_unavailable', 409);
}

export function workbenchSelection(store: StateStore, session: string) {
  const saved = store.session(session).archived ? undefined : store.modelSelection(session);
  return { version: saved?.version ?? '1', choice: saved
    ? { provider: saved.provider, model: saved.model, level: saved.level ?? 'default' } : null };
}

export class WorkbenchModels {
  private cached: { expires: number; result: Promise<Model[]> } | undefined;
  private readonly declared: Record<string, string[]>;

  constructor(private readonly config: AppConfig, raw = process.env.MUSE_LLM_REASONING_LEVELS) {
    try {
      const value: unknown = raw ? JSON.parse(raw) : {};
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
      const entries = Object.entries(value);
      for (const [id, selection] of entries) {
        if (!config.llm.models.includes(id) || !Array.isArray(selection) || !selection.length ||
            selection.some((level) => !levels.includes(level)) || new Set(selection).size !== selection.length) throw Error();
      }
      this.declared = Object.fromEntries(entries);
    } catch {
      throw Error('MUSE_LLM_REASONING_LEVELS must map configured model IDs to arrays of supported reasoning levels, default first.');
    }
  }

  catalog() {
    if (this.cached && Date.now() < this.cached.expires) return this.cached.result;
    const result = this.readCatalog();
    this.cached = { expires: Date.now() + 30_000, result };
    void result.catch(() => { if (this.cached?.result === result) this.cached = undefined; });
    return result;
  }

  private async readCatalog(): Promise<Model[]> {
    const { llm } = this.config;
    let upstream: Record<string, unknown>[] | undefined;
    if (llm.provider !== 'mock') {
      try {
        const response = await fetch(openAiBaseUrl(llm.baseUrl) + '/models', {
          headers: { authorization: 'Bearer ' + llm.apiKey }, redirect: 'error',
          signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 5000)),
        });
        const result = response.ok ? await response.json() as { data?: unknown } : undefined;
        if (!Array.isArray(result?.data)) throw Error();
        upstream = result.data.filter((row: unknown) => row && typeof row === 'object');
      } catch { throw new AppError('model_catalog_unavailable', 503); }
    }
    const modelIds = llm.models.filter(id => !upstream || upstream.some(row => row.id === id));
    return modelIds.map(id => {
      const remote = upstream?.find(row => row.id === id);
      const advertised: string[] = Array.isArray(remote?.reasoning_levels)
        ? levels.filter(level => (remote.reasoning_levels as unknown[]).includes(level)) : [];
      const configured = this.declared[id];
      const supported = configured ? (advertised.length ? configured.filter(level => advertised.includes(level)) : configured)
        : llm.provider === 'mock' ? ['medium', ...levels.filter(level => level !== 'medium')] : advertised;
      const reasoning = supported.length ? levels.filter(level => supported.includes(level)) : ['default'];
      const preferred = configured?.[0] ?? remote?.default_reasoning_level;
      return { id, object: 'model', owned_by: 'sonetto', provider: 'sonetto',
        reasoning_levels: reasoning,
        default_reasoning_level: typeof preferred === 'string' && (reasoning as readonly string[]).includes(preferred)
          ? preferred : llm.provider === 'mock' && !configured ? 'medium' : reasoning[0]!,
        fixed: modelIds.length === 1, default: id === llm.model };
    });
  }

  defaults(model: string) { return this.declared[model]?.[0]; }

  async select(store: StateStore, session: string, input: Record<string, unknown>, workbench: boolean, ordinaryEffortModel?: string) {
    const { expectedVersion, choice } = input;
    if ((expectedVersion !== null && typeof expectedVersion !== 'string') || !choice || typeof choice !== 'object' || Array.isArray(choice))
      throw new AppError('invalid_model_selection');
    const picked = choice as Record<string, unknown>;
    if (Object.keys(picked).some(key => !['provider', 'model', 'level'].includes(key)) ||
        picked.provider !== 'sonetto' || typeof picked.model !== 'string' || typeof picked.level !== 'string')
      throw new AppError('model_unavailable', 409);
    const available = workbench
      ? (await this.catalog()).some(row => row.id === picked.model && row.reasoning_levels.includes(picked.level as string))
      : this.config.llm.models.includes(picked.model) && (picked.level === 'default' ||
        (picked.model === ordinaryEffortModel && ['low', 'high'].includes(picked.level)));
    if (!available)
      throw new AppError('model_unavailable', 409);
    const row = store.setModelSelection(session, workbench && expectedVersion === '1' ? null : expectedVersion,
      'sonetto', picked.model, picked.level);
    const selection = { provider: row.provider, model: row.model, level: row.level };
    return workbench ? { version: row.version, choice: selection } : { version: row.version, selection };
  }
}
