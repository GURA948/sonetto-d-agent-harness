import { Accounts } from './auth.mjs';
import { ChatGPTPlan, registerChatGPTPlan } from './provider.mjs';
import { serverVault } from './server-vault.mjs';

/** Register only on an owner-specific runtime. No HTTP endpoint or credential forwarding. */
export function registerServerChatGPTPlan(llm, { vaultPath, keyFile, account, fetcher = fetch } = {}) {
  if (!account) throw new Error('Select one ChatGPT registration explicitly for this server runtime.');
  const plan = new ChatGPTPlan(new Accounts(serverVault(vaultPath, keyFile), fetcher));
  registerChatGPTPlan(llm, plan, { account });
  return plan;
}
