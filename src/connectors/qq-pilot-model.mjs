import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm';
import { randomUUID } from 'node:crypto';
import { QQ_PILOT_CAPABILITY, QQ_PILOT_COMMAND } from './connector-offer.js';

const provider = 'deepseek-official', model = 'deepseek-v4-pro';
const unavailable = '未读取 QQ 邮箱。请核对连接、批准状态和有效期限。';

function envelopeText(result) {
  try {
    const { messages: entries, selection } = JSON.parse(result);
    if (!Array.isArray(entries) || entries.length > 1) return unavailable;
    if (!entries.length) return '专用 QQ 邮箱的收件箱目前为空。';
    const { from, subject, date, messageId, size } = entries[0];
    if (![from, subject, date, messageId].every(value => typeof value === 'string') || !Number.isSafeInteger(size)) return unavailable;
    const heading = selection === 'test_message' ? 'QQ 邮箱指定测试邮件' : 'QQ 邮箱最新一封邮件';
    return [heading, `发件人：${from}`, `主题：${subject}`, `日期：${date}`, `消息 ID：${messageId}`, `大小：${size} 字节`].join('\n');
  } catch {
    return unavailable;
  }
}

// This provider runs locally inside the isolated candidate. It never logs prompts or opens a model endpoint.
class QqPilotModel extends LlmAdapter {
  listModels() { return Promise.resolve([{ provider, id: model, name: 'Local QQ pilot renderer' }]); }
  async *stream(options) {
    const messages = options.messages ?? [];
    const user = messages.findLastIndex(message => message.role === 'user' && message.source?.kind === 'user');
    const text = blocks => (blocks ?? []).filter(block => block.type === 'text').map(block => block.text).join('');
    const command = user >= 0 && text(messages[user].content).trim() === QQ_PILOT_COMMAND;
    const result = messages.slice(user + 1).find(message => message.role === 'tool');
    if (command && !result && (options.tools ?? []).some(tool => tool.name === QQ_PILOT_CAPABILITY)) {
      const id = ToolCallId(`qq-inbox-${randomUUID()}`);
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id, name: QQ_PILOT_CAPABILITY, argumentsDelta: '{}' };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: QQ_PILOT_CAPABILITY, arguments: '{}' } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    const reply = command ? (result ? envelopeText(text(result.content)) : unavailable)
      : `发送 ${QQ_PILOT_COMMAND} 可以读取专用 QQ 邮箱最新一封邮件的信封信息。`;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export const name = 'sonetto-qq-pilot-model';
export const inject = ['llm'];
export function apply(ctx) { ctx.llm.registerAdapter([provider], new QqPilotModel()); }
