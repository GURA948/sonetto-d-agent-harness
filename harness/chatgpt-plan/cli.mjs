import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { MessageId } from '@deepseek-ai/dsh-llm';
import { Accounts, PlanError, USAGE } from './auth.mjs';
import { ChatGPTPlan, PROVIDER, registerChatGPTPlan } from './provider.mjs';
import { localVault, powershell } from './store.mjs';

const [command, ...args] = process.argv.slice(2);
const help = `Sonetto · ChatGPT Plan
  login [account-id]           Continue with ChatGPT
  consent account-id           Grant Plan usage again
  accounts                     List saved registrations
  select account-id            Switch registration and refresh models
  models                       Refresh the current model list
  ask model-slug "message"     Run one user-initiated request
  retry model-slug "message"   Explicitly retry after checking the Plan limit
  logout [account-id]          Revoke the renewable session and sign out
  usage                        Open ChatGPT Usage settings`;

function openBrowser(url) {
  powershell('$uri=[Console]::In.ReadToEnd(); $p=[Diagnostics.ProcessStartInfo]::new($uri); '
    + '$p.UseShellExecute=$true; [void][Diagnostics.Process]::Start($p)', url);
}

async function run() {
  if (!command || command === 'help' || command === '--help') { console.log(help); return; }
  if (!process.stdin.isTTY) throw new PlanError('interactive_terminal_required');
  const accounts = new Accounts(localVault());
  const plan = new ChatGPTPlan(accounts);
  const [first, second] = args;
  switch (command) {
    case 'login':
      if (args.length <= 1) {
        console.log('Sonetto opens the official ChatGPT sign-in page and stores the chosen registration in your Windows profile.');
        return console.log(await accounts.signIn({ id: first, openBrowser }));
      }
      break;
    case 'consent':
      if (args.length === 1) return console.log(await accounts.signIn({ id: first, consent: true, openBrowser }));
      break;
    case 'accounts':
      if (!args.length) return console.log(await accounts.list());
      break;
    case 'select':
      if (args.length === 1) {
        console.log(await accounts.activate(first));
        return console.log(await plan.models(first));
      }
      break;
    case 'models':
      if (!args.length) return console.log(await plan.models());
      break;
    case 'logout':
      if (args.length <= 1) {
        const result = await accounts.signOut(first);
        console.log(result.revoked === false
          ? 'Signed out locally. Remote revocation was not confirmed. Disconnect Sonetto in ' + result.settings
          : 'Signed out.');
        return;
      }
      break;
    case 'usage':
      if (!args.length) return openBrowser(USAGE);
      break;
    case 'ask':
    case 'retry':
      if (args.length === 2 && first && second?.trim()) return inference(first, second, plan);
  }
  throw new PlanError('invalid_command');
}

async function inference(model, text, plan) {
  const ctx = new Context();
  const llm = new LlmRuntime(ctx);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  registerChatGPTPlan(llm, plan, { retry: command === 'retry' });
  let wrote = false, completed = false;
  try {
    for await (const chunk of llm.stream({ provider: PROVIDER, model, signal: controller.signal, tools: [],
      messages: [{ id: MessageId('chatgpt-plan-request'), role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text }] }],
    })) {
      if (chunk.type === 'text-delta') { process.stdout.write(chunk.text); wrote = true; }
      if (chunk.type === 'finish') {
        if (chunk.reason.kind !== 'stop') throw new PlanError('inference_failed', { display: chunk.reason.failure?.message });
        completed = true;
      }
    }
    if (!completed) throw new PlanError('inference_failed');
    process.stdout.write('\n');
  } catch (error) {
    if (wrote) process.stderr.write('\n[Incomplete output]\n');
    throw error;
  } finally {
    process.off('SIGINT', cancel);
    await ctx.fiber.dispose();
  }
}

try { await run(); }
catch (error) {
  const message = error instanceof PlanError ? [error.display ?? error.message, error.status, error.code, error.requestId].filter(Boolean).join(' ')
    : 'Sonetto could not complete the local ChatGPT Plan operation.';
  console.error(message);
  process.exitCode = 1;
}
