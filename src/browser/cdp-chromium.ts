import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket, { type RawData } from 'ws';
import { validateImages } from '../image-input.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

export class CdpError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'CdpError'; }
}

export interface NavigationPolicy { readonly origins: readonly string[]; readonly paths: readonly string[]; }

/** Only loopback origins bound to the synthetic test site and a fixed path set may be navigated to. */
export function isAllowedNavigation(raw: string, policy: NavigationPolicy): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === 'http:' && url.hostname === '127.0.0.1'
    && policy.origins.includes(url.origin) && policy.paths.includes(url.pathname);
}

export function defaultChromiumPath(): string {
  if (process.platform !== 'linux') return 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  return ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(path => existsSync(path)) ?? '/usr/bin/chromium';
}

export interface LaunchOptions { executablePath: string; launchTimeoutMs?: number; profileDir?: string; isolated?: boolean; }

interface PendingCommand { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; method: string; }

export interface CdpPageOptions {
  wsEndpoint: string;
  navigation: NavigationPolicy;
  markerSelector?: string;
  commandTimeoutMs?: number;
  loadTimeoutMs?: number;
  maxPayload?: number;
}

export interface CssPoint { x: number; y: number }
export interface CssBounds { left: number; top: number; right: number; bottom: number }
export interface FixtureViewport {
  marker: string; href: string; width: number; height: number; button: CssBounds | null;
}

const JPEG_BYTES = 128 * 1024;
export const FIXTURE_CDP_MAX_PAYLOAD = Math.ceil(JPEG_BYTES / 3) * 4 + 4096;
const JPEG_DIMENSION = 1280;
const JPEG_PIXELS = 800_000;

export function containsFixtureButton(viewport: FixtureViewport, {x, y}: CssPoint): boolean {
  const button = viewport.button;
  return button !== null && x >= 0 && y >= 0 && x < viewport.width && y < viewport.height
    && x >= button.left && y >= button.top && x < button.right && y < button.bottom;
}

export function sameFixtureViewport(first: FixtureViewport, second: FixtureViewport): boolean {
  const a = first.button, b = second.button;
  return first.marker === second.marker && first.href === second.href && first.width === second.width && first.height === second.height
    && (a === null || b === null ? a === b : a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom);
}

/** A single attached page target. Every public operation is one typed CDP command; there is no raw tunnel. */
export class CdpPage {
  targetId!: string;
  sessionId!: string;
  commandCount = 0;
  onSessionLost: ((reason: string) => void) | null = null;
  readonly #navigation: NavigationPolicy;
  readonly #markerSelector: string;
  readonly #commandTimeoutMs: number;
  readonly #loadTimeoutMs: number;
  readonly #maxPayload: number | undefined;
  #ws: WebSocket | null = null;
  #nextId = 0;
  #pending = new Map<number, PendingCommand>();
  #lost = false;
  #intentionalClose = false;

  private constructor(options: CdpPageOptions) {
    this.#navigation = options.navigation;
    this.#markerSelector = options.markerSelector ?? '#sonetto-marker';
    this.#commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
    this.#loadTimeoutMs = options.loadTimeoutMs ?? 8_000;
    this.#maxPayload = options.maxPayload;
  }

  static async open(options: CdpPageOptions): Promise<CdpPage> {
    const page = new CdpPage(options);
    await page.#connect(options.wsEndpoint);
    const created = await page.#send('Target.createTarget', { url: 'about:blank' }) as { targetId: string };
    page.targetId = created.targetId;
    const attached = await page.#send('Target.attachToTarget', { targetId: created.targetId, flatten: true }) as { sessionId: string };
    page.sessionId = attached.sessionId;
    return page;
  }

  get alive(): boolean { return !this.#lost && this.#ws !== null && this.#ws.readyState === WebSocket.OPEN; }

  async navigate(url: string): Promise<{ url: string }> {
    if (!isAllowedNavigation(url, this.#navigation)) throw new CdpError('navigation_blocked', 'navigation target is outside the bound loopback site');
    await this.#send('Page.navigate', { url }, this.sessionId);
    const href = await this.#waitForLoad();
    if (!isAllowedNavigation(href, this.#navigation)) throw new CdpError('navigation_escaped', 'loaded page left the allowed loopback set');
    return { url: href };
  }

  async readTitle(): Promise<string> { return String(await this.evaluate('document.title')); }

  async readText(selector: string): Promise<string> {
    const value = await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent : null; })()`);
    if (value === null || value === undefined) throw new CdpError('element_not_found', `missing element ${selector}`);
    return String(value);
  }

  async readMarker(): Promise<{ marker: string | null; href: string; pageTime: number }> {
    const raw = await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(this.#markerSelector)}); return { marker: el ? el.textContent : null, href: location.href, pageTime: Date.now() }; })()`);
    const record = raw as Record<string, unknown> | null;
    if (!record || typeof record['href'] !== 'string' || typeof record['pageTime'] !== 'number') {
      throw new CdpError('marker_unavailable', 'marker observation returned an unexpected shape');
    }
    return { marker: typeof record['marker'] === 'string' ? record['marker'] : null, href: record['href'], pageTime: record['pageTime'] };
  }

  async fixtureViewport(selector: string, point?: CssPoint): Promise<FixtureViewport> {
    const raw = await this.evaluate(`(() => {
      const vp = window.visualViewport;
      if (!vp || vp.scale !== 1 || devicePixelRatio !== 1 || vp.pageLeft !== 0 || vp.pageTop !== 0) return null;
      const el = document.querySelector(${JSON.stringify(selector)});
      const point = ${JSON.stringify(point ?? null)};
      const hit = point ? document.elementFromPoint(point.x, point.y) : el;
      const rect = el instanceof HTMLButtonElement && !el.disabled && el.contains(hit) ? el.getBoundingClientRect() : null;
      const button = rect && rect.width > 0 && rect.height > 0
        ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null;
      const marker = document.querySelector(${JSON.stringify(this.#markerSelector)})?.textContent;
      return { marker, href: location.href, width: vp.width, height: vp.height, button };
    })()`) as FixtureViewport | null;
    if (!raw || typeof raw.marker !== 'string' || typeof raw.href !== 'string' || !isAllowedNavigation(raw.href, this.#navigation)
      || !Number.isSafeInteger(raw.width) || !Number.isSafeInteger(raw.height) || raw.width < 1 || raw.height < 1
      || raw.width > JPEG_DIMENSION || raw.height > JPEG_DIMENSION || raw.width * raw.height > JPEG_PIXELS
      || (raw.button !== null && (!raw.button || ![raw.button.left, raw.button.top, raw.button.right, raw.button.bottom].every(Number.isFinite)))) {
      throw new CdpError('viewport_unavailable', 'browser fixture viewport is outside the supported bounds');
    }
    return raw;
  }

  async viewportJpeg(viewport: FixtureViewport, authorize: () => void): Promise<Buffer> {
    const { width, height } = viewport;
    authorize();
    const result = await this.#send('Page.captureScreenshot', { format: 'jpeg', quality: 60, fromSurface: true,
      captureBeyondViewport: false, clip: { x: 0, y: 0, width, height, scale: 1 } }, this.sessionId) as { data?: unknown } | undefined;
    authorize();
    if (typeof result?.data !== 'string') throw new CdpError('jpeg_unavailable', 'browser returned no JPEG');
    const [image] = validateImages([{ mimeType: 'image/jpeg', data: result.data }], { maxImagesPerMessage: 1,
      maxImageBytes: JPEG_BYTES, maxMessageImageBytes: JPEG_BYTES, maxImagePixels: JPEG_PIXELS, maxImageDimension: JPEG_DIMENSION });
    if (!image || image.width !== width || image.height !== height) throw new CdpError('jpeg_unavailable', 'browser JPEG dimensions did not match the CSS viewport');
    return Buffer.from(image.data, 'base64');
  }

  /** Real CDP mouse input at the element's CSS-viewport coordinates; never synthesized via HTMLElement.click(). */
  async click(selector: string, authorize?: () => void): Promise<{ x: number; y: number }> {
    const raw = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, vw: window.innerWidth, vh: window.innerHeight };
    })()`);
    const rect = raw as { x: number; y: number; vw: number; vh: number } | null;
    if (!rect) throw new CdpError('element_not_found', `missing or zero-sized element ${selector}`);
    if (!(rect.x >= 0 && rect.y >= 0 && rect.x < rect.vw && rect.y < rect.vh)) {
      throw new CdpError('element_out_of_viewport', `element ${selector} did not map into the CSS viewport`);
    }
    await this.#dispatchClick(rect, authorize);
    return { x: rect.x, y: rect.y };
  }

  async clickFixtureAt(selector: string, point: CssPoint, expected: FixtureViewport, authorize: () => void): Promise<void> {
    authorize();
    const current = await this.fixtureViewport(selector, point);
    authorize();
    if (!sameFixtureViewport(current, expected) || !containsFixtureButton(current, point)) {
      throw new CdpError('frame_changed', 'browser fixture viewport or button changed before input');
    }
    await this.#dispatchClick(point, authorize);
  }

  async #dispatchClick({x, y}: CssPoint, authorize?: () => void): Promise<void> {
    authorize?.();
    await this.#send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, this.sessionId);
    authorize?.();
    await this.#send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 }, this.sessionId);
    authorize?.();
    await this.#send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 }, this.sessionId);
  }

  async insertText(text: string): Promise<void> {
    if (typeof text !== 'string' || text.length === 0 || text.length > 1_000) throw new CdpError('invalid_input', 'insertText accepts a bounded non-empty string');
    await this.#send('Input.insertText', { text }, this.sessionId);
  }

  async evaluate(expression: string): Promise<unknown> {
    const reply = await this.#send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, this.sessionId) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string };
    };
    if (reply.exceptionDetails) throw new CdpError('evaluate_failed', reply.exceptionDetails.text ?? 'page evaluation threw');
    return reply.result ? reply.result.value : undefined;
  }

  async close(): Promise<void> {
    this.#intentionalClose = true;
    this.#failPending('session_lost', 'CDP page closed by owner');
    this.#lost = true;
    const ws = this.#ws;
    this.#ws = null;
    if (!ws) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      ws.once('close', () => { clearTimeout(timer); resolve(); });
      try { ws.close(); } catch { clearTimeout(timer); resolve(); }
    });
  }

  async #waitForLoad(): Promise<string> {
    const stop = Date.now() + this.#loadTimeoutMs;
    let lastError: unknown = null;
    for (;;) {
      try {
        const state = await this.evaluate('({ readyState: document.readyState, href: location.href })') as { readyState?: unknown; href?: unknown } | null;
        const href = state && typeof state.href === 'string' ? state.href : '';
        if (state && state.readyState === 'complete' && isAllowedNavigation(href, this.#navigation)) return href;
        lastError = null;
      } catch (error) { lastError = error; }
      if (Date.now() > stop) throw new CdpError('load_timeout', `page did not finish loading a bound loopback document (${String(lastError)})`);
      await sleep(50);
    }
  }

  async #connect(endpoint: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(endpoint, this.#maxPayload === undefined ? undefined : { maxPayload: this.#maxPayload });
      const timer = setTimeout(() => { ws.terminate(); reject(new CdpError('cdp_connect_timeout', 'browser CDP websocket did not open')); }, this.#commandTimeoutMs);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', (error) => { clearTimeout(timer); reject(new CdpError('cdp_connect_failed', error.message)); });
      ws.on('message', (data) => { this.#onMessage(data); });
      ws.on('close', () => { this.#markLost('cdp_connection_closed'); });
      this.#ws = ws;
    });
  }

  #onMessage(data: RawData): void {
    let message: Record<string, unknown>;
    try { message = JSON.parse(typeof data === 'string' ? data : data.toString()) as Record<string, unknown>; } catch { return; }
    const id = typeof message['id'] === 'number' ? message['id'] : null;
    if (id !== null) {
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      const error = message['error'] as { message?: string } | undefined;
      if (error) pending.reject(new CdpError('cdp_error', `${pending.method}: ${error.message ?? 'CDP error'}`));
      else pending.resolve(message['result']);
      return;
    }
    if (message['method'] === 'Target.detachedFromTarget') {
      const params = message['params'] as { sessionId?: string } | undefined;
      if (params && params.sessionId === this.sessionId) this.#markLost('target_detached');
    }
  }

  #markLost(reason: string): void {
    if (this.#lost || this.#intentionalClose) return;
    this.#lost = true;
    this.#failPending('session_lost', `CDP session lost: ${reason}`);
    this.onSessionLost?.(reason);
  }

  #failPending(code: string, message: string): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CdpError(code, message));
    }
    this.#pending.clear();
  }

  #send(method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    const ws = this.#ws;
    if (this.#lost || !ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new CdpError('session_lost', `cannot send ${method}: CDP session is not open`));
    const id = ++this.#nextId;
    this.commandCount += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpError('cdp_timeout', `${method} timed out after ${this.#commandTimeoutMs}ms`));
      }, this.#commandTimeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method });
      const payload = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId };
      ws.send(JSON.stringify(payload), (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new CdpError('cdp_send_failed', `${method}: ${error.message}`));
      });
    });
  }
}

async function requestBrowserClose(wsUrl: string, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { ws.terminate(); reject(new CdpError('browser_close_timeout', 'Browser.close handshake timed out')); }, timeoutMs);
    ws.once('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Browser.close', params: {} }), () => { clearTimeout(timer); resolve(); });
    });
    ws.once('error', (error) => { clearTimeout(timer); reject(new CdpError('browser_close_failed', error.message)); });
  });
}

const linuxLaunchGroups = new WeakMap<ChildProcess, number>();

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const stop = Date.now() + timeoutMs;
  while (running(child)) {
    if (Date.now() > stop) return false;
    await sleep(25);
  }
  return true;
}

async function terminateLaunch(child: ChildProcess, reason: string): Promise<void> {
  const pid = child.pid;
  if (!running(child) || pid === undefined) return;
  if (process.platform === 'linux') {
    // A detached spawn creates its own session/group. Never reuse this number after reaping the child.
    if (pid <= 1 || linuxLaunchGroups.get(child) !== pid) throw new CdpError('kill_identity_mismatch', 'unowned Chromium process group');
    try { process.kill(-pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  } else {
    const listing = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' });
    const output = String(listing.stdout ?? '');
    if (listing.status === 0 && !output.toLowerCase().includes('chrome.exe')) {
      throw new CdpError('kill_identity_mismatch', `pid ${pid} is not a chrome.exe process (${reason})`);
    }
    if (listing.status !== 0) {
      if (await waitForExit(child, 2_000)) return;
      throw new CdpError('kill_identity_mismatch', `pid ${pid} is not observable for ${reason}`);
    }
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
  }
  if (!(await waitForExit(child, 5_000))) throw new CdpError('kill_timeout', `Chromium pid ${pid} survived forced shutdown (${reason})`);
}

export class ChromiumProcess {
  readonly pid: number;
  readonly port: number;
  readonly browserWsUrl: string;
  readonly userDataDir: string;
  readonly #child: ChildProcess;
  readonly #ownsProfile: boolean;
  #stderr = '';

  constructor(child: ChildProcess, port: number, browserPath: string, userDataDir: string, ownsProfile = true) {
    this.#child = child;
    this.#ownsProfile = ownsProfile;
    this.pid = child.pid ?? 0;
    this.port = port;
    this.browserWsUrl = `ws://127.0.0.1:${port}${browserPath}`;
    this.userDataDir = userDataDir;
  }

  get exitCode(): number | null { return this.#child.exitCode; }
  get alive(): boolean { return running(this.#child); }
  stderrTail(): string { return this.#stderr; }
  appendStderr(chunk: string): void { this.#stderr = (this.#stderr + chunk).slice(-4_000); }

  async waitExit(timeoutMs: number): Promise<boolean> {
    return waitForExit(this.#child, timeoutMs);
  }

  async killTree(reason: string): Promise<void> {
    if (!this.alive) return;
    if (this.#child.pid !== this.pid || this.pid <= 0) throw new CdpError('kill_identity_mismatch', 'child pid no longer matches the launched process');
    await terminateLaunch(this.#child, reason);
  }

  async close(): Promise<void> {
    if (!this.alive) return;
    try { await requestBrowserClose(this.browserWsUrl, 2_000); } catch { /* fall through to owned-process termination */ }
    if (await this.waitExit(5_000)) return;
    await this.killTree('close_fallback');
  }

  cleanup(): void {
    if (this.#ownsProfile && !this.alive) rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function launchChromium(options: LaunchOptions): Promise<ChromiumProcess> {
  if (!options.executablePath || options.executablePath.includes('\0')) throw new CdpError('chrome_spawn_failed', 'invalid Chromium executable path');
  const ownsProfile = options.profileDir === undefined;
  const userDataDir = options.profileDir ?? mkdtempSync(join(tmpdir(), 'sonetto-browser-'));
  if (!ownsProfile) {
    mkdirSync(userDataDir, { recursive: true });
    rmSync(join(userDataDir, 'DevToolsActivePort'), { force: true });
  }
  const env: NodeJS.ProcessEnv | undefined = options.isolated ? {
    HOME: userDataDir, USERPROFILE: userDataDir,
    XDG_CONFIG_HOME: userDataDir, XDG_CACHE_HOME: userDataDir,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR,
  } : undefined;
  const child = spawn(options.executablePath, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    ...(options.isolated ? ['--no-startup-window', '--no-proxy-server'] : []),
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform === 'linux' });
  if (process.platform === 'linux' && child.pid !== undefined) {
    linuxLaunchGroups.set(child, child.pid);
    child.once('exit', () => { linuxLaunchGroups.delete(child); });
  }
  let spawnError: Error | null = null;
  let stderrTail = '';
  child.once('error', (error) => { spawnError = error; });
  const spawnFailure = (): Error | null => spawnError;
  child.stderr?.on('data', (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString()).slice(-4_000); });
  child.stdout?.resume();
  const timeoutMs = options.launchTimeoutMs ?? 10_000;
  const stop = Date.now() + timeoutMs;
  try {
    const portFile = join(userDataDir, 'DevToolsActivePort');
    for (;;) {
      if (spawnFailure()) throw new CdpError('chrome_spawn_failed', `could not start chrome: ${spawnFailure()?.message ?? 'unknown spawn error'}`);
      if (!running(child)) throw new CdpError('chrome_exited_early', `chrome exited (${child.signalCode ?? child.exitCode}) before opening DevToolsActivePort: ${stderrTail}`);
      if (Date.now() > stop) throw new CdpError('chrome_launch_timeout', `DevToolsActivePort not found within ${timeoutMs}ms: ${stderrTail}`);
      let contents = '';
      try { contents = readFileSync(portFile, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const [portText, browserPath] = contents.trim().split(/\r?\n/);
      // Chromium creates the final pathname before the two-line record is ready.
      if (browserPath !== undefined) {
        const port = Number(portText);
        if (!Number.isInteger(port) || port <= 0 || port > 65_535 || !browserPath.startsWith('/devtools/browser/')) {
          throw new CdpError('devtools_port_invalid', 'DevToolsActivePort did not contain a usable browser endpoint');
        }
        const launched = new ChromiumProcess(child, port, browserPath, userDataDir, ownsProfile);
        launched.appendStderr(stderrTail);
        return launched;
      }
      await sleep(50);
    }
  } catch (error) {
    await terminateLaunch(child, 'launch_failed');
    if (ownsProfile) rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    throw error;
  }
}
