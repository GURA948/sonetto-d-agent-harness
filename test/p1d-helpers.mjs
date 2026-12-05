import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInContext, createContext } from 'node:vm';
import domino from '@mixmark-io/domino';
import ts from 'typescript';
import { CommandService } from '../dist/command-service.js';
import { ConversationService } from '../dist/conversation.js';
import { MorningBriefingService } from '../dist/briefing.js';
import { TimetableService } from '../dist/timetable.js';
import { WeatherService } from '../dist/weather.js';
import { apiHandler } from '../dist/server.js';
import { createLogger } from '../dist/logger.js';
import { fixture, fakeExecutor, rawRequest, syntheticDshRun, until } from './helpers.mjs';

export const FIXED_NOW = Date.parse('2026-11-13T00:00:00Z');

export async function loadTrialClient() {
  const source = await readFile(new URL('../web/client.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  const moduleUrl = new URL('../dist/simulated-device.js', import.meta.url).href;
  const code = outputText.replace("'../src/simulated-device.js'", JSON.stringify(moduleUrl));
  return (await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)).TrialClient;
}

/** Real control store, execution gate and HTTP handler. Host and process execution are test adapters. */
export async function trialFixture(t, extra = {}, now = () => FIXED_NOW, secrets = []) {
  const base = await fixture(t, extra, now);
  const { config, store, cleanup } = base;
  const logger = createLogger(secrets, () => {});
  const executor = fakeExecutor();
  const commands = new CommandService(config, store, executor, secrets);
  const table = new TimetableService(config.timetableFile, config.briefing.timeZone, secrets);
  const timetable = { query: (day) => table.query(day, now()), forDate: (date) => table.forDate(date) };
  const briefing = new MorningBriefingService(config, store, table, new WeatherService(config.weather), logger, secrets, now);
  const controllers = new Set();
  const host = { async close() { for (const controller of controllers) controller.abort(); },
    async run(sessionId, text, _resume, observe) {
      let reply;
      if (text.includes('课')) reply = (await timetable.query('today')).message;
      else {
        const controller = new AbortController(); controllers.add(controller);
        try {
          const callId = randomUUID();
          const args = { command: text.includes('删除') ? 'rm -- synthetic.txt' : 'pwd' };
          observe({ method: 'session.event', params: { sessionId, event: { type: 'turn/start', seq: 0, data: { turn: 1 } } } });
          observe({ method: 'session.event', params: { sessionId, event: { type: 'tool/call', seq: 1, data: {
            turn: 1, name: 'muse_command', callId, arguments: JSON.stringify(args),
          } } } });
          const result = await commands.execute(args, sessionId, callId, controller.signal, (row) => commands.waitForDecision(row.id, controller.signal));
          reply = result.message;
        } finally { controllers.delete(controller); }
      }
      return syntheticDshRun(sessionId, reply);
    },
  };
  const chat = new ConversationService(store, host, logger, secrets);
  cleanup(() => chat.close()); cleanup(() => briefing.close());
  return { ...base, chat, commands, executor, timetable, briefing, api: apiHandler(config, chat, briefing, timetable) };
}

/** Open a secondary destination through the visible navigation. */
export async function openSecondary({ document, click }, id) {
  click(document.querySelector('.more-button'));
  const panel = await until(() => { const menu = document.querySelector('#workspace-more'); return menu && !menu.hidden && menu; });
  click(panel.querySelector(`[data-nav="${id}"]`));
}

/** Execute the exact shipped React bundle. This DOM has no layout, drawing, HTTP or child processes. */
export async function openTrialDom(t, api, now = Date.now, configureWindow) {
  const html = (await rawRequest(api, 'GET', '/')).text;
  const script = (await rawRequest(api, 'GET', '/assets/app.js')).text;
  const window = domino.createWindow(html, 'http://127.0.0.1:3000/');
  // Match a fixture's control clock without changing the process or system clock.
  window.Date = class extends Date {
    constructor(...args) { if (args.length) super(...args); else super(now()); }
    static now() { return now(); }
  };
  const timers = new Set();
  const intervals = new Set();
  const calls = [];
  const storage = new Map();
  window.setTimeout = (fn, ms, ...args) => { const timer = setTimeout(() => { timers.delete(timer); fn(...args); }, ms); timers.add(timer); return timer; };
  window.clearTimeout = (timer) => { timers.delete(timer); clearTimeout(timer); };
  window.setInterval = (fn, ms) => { const timer = setInterval(fn, ms); intervals.add(timer); return timer; };
  window.clearInterval = (timer) => { intervals.delete(timer); clearInterval(timer); };
  window.AbortController = AbortController;
  window.TextEncoder = TextEncoder;
  window.btoa = btoa;
  window.structuredClone = structuredClone;
  Object.defineProperty(window, 'console', { value: { ...console, error(...args) { throw new Error(`React emitted a console error: ${args.map(String).join(' ')}`); } } });
  window.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  window.fetch = async function (path, init = {}) {
    if (this !== globalThis && this !== window && this?.document !== window.document) throw new TypeError('Invalid fetch receiver');
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Unexpected external request');
    calls.push({ path, method: init.method || 'GET', value: init.body ? JSON.parse(init.body) : undefined });
    const response = await rawRequest(api, init.method || 'GET', path, init.body, { origin: 'http://127.0.0.1:3000' });
    return { ok: response.status >= 200 && response.status < 300, status: response.status, json: async () => JSON.parse(response.text) };
  };
  // Domino has no layout or native canvas. Browser verification covers actual geometry and rendering.
  const rect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  window.HTMLElement.prototype.getBoundingClientRect = () => rect;
  const createElement = window.document.createElement.bind(window.document);
  window.document.createElement = (name, options) => {
    const element = createElement(name, options);
    if (name === 'dialog') Object.defineProperties(element, {
      showModal: { value() { element.setAttribute('open', ''); } },
      close: { value() { element.removeAttribute('open'); } },
    });
    if (name === 'canvas') Object.defineProperty(element, 'getContext', { value: () => null });
    return element;
  };
  window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [rect]; };
  configureWindow?.(window);
  const context = createContext(window);
  t.after(() => { for (const timer of timers) clearTimeout(timer); for (const timer of intervals) clearInterval(timer); });
  runInContext(script, context, { timeout: 5000 });
  const click = (element) => {
    if (!element) throw new Error('Missing page control');
    const event = window.document.createEvent('MouseEvent'); event.initEvent('click', true, true); element.dispatchEvent(event);
  };
  return { window, document: window.document, click, calls, storage };
}
