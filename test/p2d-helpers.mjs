import { MonitoringService } from '../dist/monitoring.js';
import { BrowserTakeoverService } from '../dist/browser-takeover.js';
import { apiHandler } from '../dist/server.js';
import { campusFixture, CAMPUS_NOW } from './p2c-helpers.mjs';

export const PRICE_PLAN = { sourceId: 'fixture-price', condition: { kind: 'price', belowCents: 10000 },
  intervalSeconds: 60, stop: { afterFirstMatch: false, maxChecks: null, until: null } };
export const POST_PLAN = { ...PRICE_PLAN, sourceId: 'fixture-codex', condition: { kind: 'keywords', all: ['Codex', '额度重置'] } };
export function priceEvidence(patch = {}) {
  return { synthetic: true, kind: 'price', url: 'https://shop.example.invalid/lamps/paper-star', title: '虚构纸星台灯', author: '虚构灯具商店',
    text: '标价 99 元；合成演练样品。', publishedAt: CAMPUS_NOW - 1000, priceCents: 9900, currency: 'CNY', specification: '虚构演练款 · 暖白',
    terms: '券与到手价待核实', finalPriceVerified: false, validUntil: null, ...patch };
}
export function postEvidence(patch = {}) {
  return { synthetic: true, kind: 'statement', url: 'https://posts.example.invalid/demo-author/codex-reset-demo', title: '虚构 Codex 发言', author: '虚构发布者',
    text: '这是 Codex 额度重置的合成发言示例，并非真实官方公告。', publishedAt: CAMPUS_NOW - 1000, ...patch };
}
export function enableMonitor(service, sessionId, plan = PRICE_PLAN, requestKey = 'test-monitor') {
  const proposal = service.propose({ sessionId, requestKey, plan });
  return service.agree(proposal.id, { sessionId, version: proposal.version, decision: 'agree' });
}
export function waitingBrowser(service, sessionId) {
  const task = service.create({ sessionId, decision: 'simulate' });
  return service.needUser(task.id, task.version);
}
export function controlBody(result) { const { token, grantId, deviceId } = result.control; return { token, grantId, deviceId }; }
export function takeControl(service, task, deviceId = 'sim-browser', ttlSeconds = 60) {
  return service.acquire(task.id, { version: task.version, decision: 'takeover', deviceId, ttlSeconds });
}
export function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
export async function followupFixture(t, options = {}) {
  const f = await campusFixture(t);
  const monitors = new MonitoringService(f.store, 'Asia/Shanghai', options.adapter, [], f.now, options.timeoutMs ?? 100);
  const browsers = new BrowserTakeoverService(f.store, options.browserAdapter, f.now, options.settleTimeoutMs ?? 100);
  f.cleanup(() => monitors.close()); f.cleanup(() => browsers.close());
  return { ...f, monitors, browsers, api: apiHandler(f.config, f.chat, f.briefings, f.timetable, undefined, f.reminders, f.worker, monitors, browsers) };
}
