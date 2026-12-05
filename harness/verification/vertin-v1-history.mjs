import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../../dist/config.js';
import { ConversationService } from '../../dist/conversation.js';
import { createLogger } from '../../dist/logger.js';
import { startServer } from '../../dist/server.js';
import { StateStore } from '../../dist/state.js';

const [settingsFile, copyDir] = process.argv.slice(2);
if (!settingsFile || !copyDir) throw Error('Use vertin-v1-history.mjs <workbench.json> <isolated history copy>');
const { origin, project } = JSON.parse(await readFile(settingsFile, 'utf8'));
const url = new URL(origin);
if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.origin !== origin || !url.port)
  throw Error('Workbench history fixture requires an explicit loopback port.');

const dataDir = await realpath(copyDir);
await access(join(dataDir, 'control', 'state.sqlite'));
const config = loadConfig({ MUSE_HOST: url.hostname, MUSE_PORT: url.port, MUSE_DATA_DIR: dataDir, MUSE_LLM_PROVIDER: 'mock' });
Object.assign(process.env, {
  MUSE_HARNESS_PROJECT: project, MUSE_HARNESS_SECRETARIES: '1',
  MUSE_HARNESS_SONETTO_TOKEN: randomUUID(), MUSE_HARNESS_VERTIN_TOKEN: randomUUID(),
});

const store = new StateStore(dataDir);
const conversation = new ConversationService(store, { close: async () => {} }, createLogger([], () => {}));
try {
  // Reopen the copied history through the normal H routes without starting an executor.
  store.recover();
  const server = await startServer(config, conversation);
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(JSON.stringify({ origin, project }));
  await once(server, 'close');
} finally {
  try { await conversation.close(); }
  finally { store.close(); }
}
