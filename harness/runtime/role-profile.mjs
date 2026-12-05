import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sdkPackage } from './sdk-packages.mjs';

export const DEFAULT_CONTEXT_WINDOW = 262144;
const GURA_COMPACTION_RATIO = 0.5;

export function roleContextWindow(setting) {
  if (!setting) return DEFAULT_CONTEXT_WINDOW;
  const capacity = Number(setting);
  if (!Number.isSafeInteger(capacity) || capacity < 16000)
    throw Error('MUSE_HARNESS_CONTEXT_WINDOW must be at least 16000 tokens.');
  return capacity;
}

function plugin(module) {
  return fileURLToPath(new URL('./plugins/' + module + '.mjs', import.meta.url));
}

export function roleProfile({ role, mode, stateDir, memoryDir, sessionId, contextWindow }) {
  if (mode === 'native') return { name: 'native', layers: [] };
  if (mode !== undefined && mode !== '' && mode !== 'product')
    throw Error('MUSE_HARNESS_PROFILE must be product or native.');
  const assistant = role !== 'gura';
  const compaction = assistant
    ? { id: 'pi-durable-context-compaction', name: plugin('pi-durable-compaction'), config: {
      contextWindow, triggerRatio: 0.2, retainTokens: 2000,
      ledger_file: join(stateDir, 'compaction.json'), maxTokens: 4096,
      compactionRetries: 1, maxOverflowRetries: 1,
    } }
    : { id: 'pi-coding-context-compaction', name: plugin('pi-coding-compaction'), config: {
      // Pi checks window minus reserve first. Use the same pressure target for its gate and DSH's.
      thresholdRatio: GURA_COMPACTION_RATIO,
      reserveTokens: contextWindow - Math.floor(contextWindow * GURA_COMPACTION_RATIO),
      retainTokens: Math.min(20000, Math.floor(contextWindow / 4)),
      headroomTokens: Math.min(8192, Math.floor(contextWindow / 4)), maxTokens: 8192,
      compactionRetries: 1, maxOverflowRetries: 1,
    } };
  const roleMemory = assistant;
  const layers = [
    { id: 'compaction-basic', disabled: true },
    { insert: [
      { id: 'tool-result-pruner', name: sdkPackage('dsh-compaction-tool-result-pruner'),
        config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
      compaction,
      ...(roleMemory ? [{ id: 'sonetto-role-memory', name: plugin('role-memory'),
        config: { memoryDir, sessionId } }] : []),
    ] },
  ];
  return { name: assistant ? 'assistant' : 'developer', layers, roleMemory };
}
