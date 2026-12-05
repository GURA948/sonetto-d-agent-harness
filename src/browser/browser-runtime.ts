import { existsSync } from 'node:fs';
import { AuthorityError, BrowserAuthority, type BrowserMarker } from './browser-authority.js';
import { CdpError, CdpPage, ChromiumProcess, FIXTURE_CDP_MAX_PAYLOAD, defaultChromiumPath, launchChromium, isAllowedNavigation,
  sameFixtureViewport, type CssPoint, type FixtureViewport, type NavigationPolicy } from './cdp-chromium.js';
import type { BrowserStatus, ClickArgs, HandBack, OwnerGrant, Point, ReadArgs, TakeoverArgs, TypeArgs } from './browser-bridge.js';

export interface BrowserRuntimeOptions {
  allowlist: NavigationPolicy;
  ownerTaskId: string;
  chromePath?: string;
  profileDir?: string;
  now?: () => number;
  commandTimeoutMs?: number;
  launchTimeoutMs?: number;
  drainTimeoutMs?: number;
  ownerTtlMs?: number;
  observationTimeoutMs?: number;
  isolated?: boolean;
}

export interface BrowserCloseReport {
  taskId: string | null;
  chromePid: number | null;
  chromeAlive: boolean;
  profileDir: string | null;
  profileRemoved: boolean;
}

interface TaskState { taskId: string; page: CdpPage; authority: BrowserAuthority; }

function bounded(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) {
    throw new AuthorityError('invalid_request', `${field} must be a bounded non-empty string`);
  }
  return value;
}

function boundedSelector(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new AuthorityError('invalid_selector', 'selector must be a non-empty CSS selector of at most 200 characters');
  }
  return value;
}

/**
 * Parent-process browser runtime: it lazily launches the fixed headless Chromium, owns the only CDP
 * page for a single task, and routes every agent action through that task's BrowserAuthority.
 * It never accepts raw CDP, arbitrary URLs or a second task.
 */
export class BrowserRuntime {
  readonly #navigation: NavigationPolicy;
  readonly #ownerTaskId: string;
  readonly #chromePath: string;
  readonly #profileDirOption: string | null;
  readonly #now: () => number;
  readonly #commandTimeoutMs: number;
  readonly #launchTimeoutMs: number;
  readonly #drainTimeoutMs: number;
  readonly #ownerTtlMs: number;
  readonly #observationTimeoutMs: number;
  readonly #isolated: boolean;
  #task: TaskState | null = null;
  #opening: { url: string; result: Promise<BrowserStatus> } | null = null;
  #chromium: ChromiumProcess | null = null;
  #profileDir: string | null = null;
  #ownsProfile = false;
  #closing: Promise<BrowserCloseReport> | null = null;

  private constructor(options: BrowserRuntimeOptions) {
    if (options === null || typeof options !== 'object' || options.allowlist === undefined) {
      throw new AuthorityError('invalid_request', 'runtime options with an allowlist are required');
    }
    this.#navigation = { origins: [...options.allowlist.origins], paths: [...options.allowlist.paths] };
    this.#ownerTaskId = bounded(options.ownerTaskId, 'ownerTaskId');
    this.#chromePath = options.chromePath ?? defaultChromiumPath();
    this.#profileDirOption = options.profileDir ?? null;
    this.#now = options.now ?? Date.now;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
    this.#launchTimeoutMs = options.launchTimeoutMs ?? 10_000;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? 2_000;
    this.#ownerTtlMs = options.ownerTtlMs ?? 30_000;
    this.#observationTimeoutMs = options.observationTimeoutMs ?? 2_500;
    this.#isolated = options.isolated ?? false;
  }

  /** Records configuration only; Chromium is not started until the first task is opened. */
  static async open(options: BrowserRuntimeOptions): Promise<BrowserRuntime> {
    return new BrowserRuntime(options);
  }

  get started(): boolean { return this.#chromium !== null; }
  get chromePid(): number | null { return this.#chromium?.pid ?? null; }
  get chromeAlive(): boolean { return this.#chromium?.alive ?? false; }
  get ownerTaskId(): string { return this.#ownerTaskId; }

  /** Diagnostics only: number of typed CDP commands this task's page has ever sent. */
  commandCount(taskId: string): number {
    const task = this.#task;
    return task !== null && task.taskId === taskId ? task.page.commandCount : 0;
  }

  status(taskId: string): BrowserStatus {
    const task = this.#taskOrThrow(taskId);
    return { taskId: task.taskId, ...task.authority.snapshot() };
  }

  async openTask(input: { taskId: string; url: string; authorize?: () => void }): Promise<BrowserStatus> {
    const taskId = bounded(input?.taskId, 'taskId');
    const url = bounded(input?.url, 'url');
    if (this.#closing !== null) throw new AuthorityError('authority_closed', 'browser runtime is closed', {});
    const existing = this.#task;
    if (existing !== null) throw new AuthorityError('single_task_only', 'v1 hosts exactly one task per runtime', { taskId: existing.taskId });
    if (taskId !== this.#ownerTaskId) throw new AuthorityError('task_mismatch', 'task id does not match the owner task bound at open', {});
    if (!isAllowedNavigation(url, this.#navigation)) throw new AuthorityError('navigation_blocked', 'url is outside the bound loopback allowlist', {});
    if (this.#opening !== null) {
      if (this.#opening.url !== url) throw new AuthorityError('single_task_only', 'a different browser open is pending', {});
      return this.#opening.result;
    }
    const result = this.#openPage(taskId, url, input.authorize).finally(() => { this.#opening = null; });
    this.#opening = { url, result };
    return result;
  }

  async #openPage(taskId: string, url: string, authorize?: () => void): Promise<BrowserStatus> {
    let page: CdpPage | undefined;
    try {
      const chromium = await this.#ensureChromium();
      authorize?.();
      if (this.#closing !== null) throw new AuthorityError('authority_closed', 'browser runtime is closed', {});
      page = await CdpPage.open({ wsEndpoint: chromium.browserWsUrl, navigation: this.#navigation, commandTimeoutMs: this.#commandTimeoutMs,
        ...(this.#isolated ? { maxPayload: FIXTURE_CDP_MAX_PAYLOAD } : {}) });
      authorize?.();
      await page.navigate(url);
      authorize?.();
      if (this.#closing !== null) throw new AuthorityError('authority_closed', 'browser runtime is closed', {});
      const authority = new BrowserAuthority({
        page, ownerTaskId: taskId, navigation: this.#navigation, now: this.#now,
        drainTimeoutMs: this.#drainTimeoutMs, ownerTtlMs: this.#ownerTtlMs, observationTimeoutMs: this.#observationTimeoutMs,
      });
      this.#task = { taskId, page, authority };
      return this.status(taskId);
    } catch (error) {
      await page?.close().catch(() => undefined);
      if (this.#closing === null) await this.#release();
      throw error;
    }
  }

  async read(taskId: string, args: ReadArgs): Promise<string> {
    const selector = boundedSelector(args?.selector);
    return this.#run(taskId, 'read', args, async (page) => {
      if (args.as !== 'value') return page.readText(selector);
      const value = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.value : null; })()`);
      if (value === null || value === undefined) throw new CdpError('element_not_found', `missing element ${selector}`);
      return String(value);
    });
  }

  async click(taskId: string, args: ClickArgs): Promise<Point> {
    const selector = boundedSelector(args?.selector);
    return this.#run(taskId, 'click', args, (page) => page.click(selector));
  }

  async type(taskId: string, args: TypeArgs): Promise<{ ok: true }> {
    const selector = boundedSelector(args?.selector);
    const text = args?.text;
    if (typeof text !== 'string' || text.length === 0 || text.length > 1_000) {
      throw new AuthorityError('invalid_input', 'text must be a non-empty string of at most 1000 characters');
    }
    await this.#run(taskId, 'type', args, async (page) => {
      const focused = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el || typeof el.focus !== 'function') return false; el.focus(); return document.activeElement === el; })()`);
      if (focused !== true) throw new CdpError('element_not_found', `cannot focus element ${selector}`);
      await page.insertText(text);
    });
    return { ok: true };
  }

  async takeover(taskId: string, args: TakeoverArgs, authorize?: () => void): Promise<OwnerGrant> {
    const task = this.#taskOrThrow(taskId);
    return task.authority.requestTakeover({
      taskId, requesterId: bounded(args?.requesterId, 'requesterId'),
      ...(args?.ttlMs === undefined ? {} : { ttlMs: args.ttlMs }),
    }, authorize);
  }

  async handBack(taskId: string, args: { token: string }): Promise<HandBack> {
    const task = this.#taskOrThrow(taskId);
    return task.authority.handBack({ taskId, token: bounded(args?.token, 'token') });
  }

  async guardedAgentMarker(taskId: string, args: { epoch: string; controlEpoch: number }, authorize: () => void) {
    return this.#run(taskId, 'guardedAgentMarker', args, async (page) => {
      authorize();
      const marker = await page.readMarker();
      authorize();
      return marker;
    });
  }

  ownerMarker(taskId: string, token: string, authorize: () => void) {
    return this.#taskOrThrow(taskId).authority.runOwnerOp({ taskId, token }, authorize, (page) => page.readMarker());
  }

  ownerClick(taskId: string, token: string, selector: string, authorize: () => void) {
    return this.#taskOrThrow(taskId).authority.runOwnerOp({ taskId, token }, authorize, (page, check) => page.click(selector, check));
  }

  ownerFixtureJpeg(taskId: string, token: string, selector: string, authorize: () => void, verify: (viewport: FixtureViewport) => void) {
    return this.#taskOrThrow(taskId).authority.runOwnerOp({ taskId, token }, authorize, async (page, check) => {
      const before = await page.fixtureViewport(selector);
      check();
      verify(before);
      const jpeg = await page.viewportJpeg(before, check);
      check();
      const after = await page.fixtureViewport(selector);
      check();
      if (!sameFixtureViewport(before, after)) throw new CdpError('frame_changed', 'browser fixture changed during capture');
      return { viewport: after, jpeg };
    });
  }

  ownerFixtureClick(taskId: string, token: string, selector: string, point: CssPoint, expected: FixtureViewport, authorize: () => void) {
    return this.#taskOrThrow(taskId).authority.runOwnerOp({ taskId, token }, authorize,
      (page, check) => page.clickFixtureAt(selector, point, expected, check));
  }

  guardedHandBack(taskId: string, token: string, authorize: () => void, verify: (marker: BrowserMarker) => void) {
    return this.#taskOrThrow(taskId).authority.handBack({ taskId, token }, authorize, verify);
  }

  revokeOwner(taskId: string, token: string) {
    this.#taskOrThrow(taskId).authority.revokeOwner({ taskId, token });
  }

  /** Idempotent: closes the task, the browser, validates the launched PID and removes a self-made profile. */
  close(): Promise<BrowserCloseReport> {
    this.#closing ??= (async () => {
      await this.#opening?.result.catch(() => undefined);
      return this.#release();
    })();
    return this.#closing;
  }

  async #run<T>(taskId: string, tool: string, args: { epoch: string; controlEpoch: number }, run: (page: CdpPage) => Promise<T>): Promise<T> {
    const task = this.#taskOrThrow(taskId);
    return task.authority.runAgentOp({ taskId, tool, epoch: args.epoch, controlEpoch: args.controlEpoch }, () => run(task.page));
  }

  #taskOrThrow(taskId: string): TaskState {
    if (this.#closing !== null) throw new AuthorityError('authority_closed', 'browser runtime is closed', {});
    const task = this.#task;
    if (task === null) throw new AuthorityError('task_not_open', 'no task is open on this runtime', {});
    if (task.taskId !== taskId) throw new AuthorityError('task_mismatch', 'operation targets a task this runtime does not host', {});
    return task;
  }

  async #ensureChromium(): Promise<ChromiumProcess> {
    if (this.#chromium !== null) await this.#release();
    if (!existsSync(this.#chromePath)) throw new AuthorityError('chrome_missing', 'configured Chrome executable does not exist', {});
    this.#chromium = await launchChromium({ executablePath: this.#chromePath, launchTimeoutMs: this.#launchTimeoutMs,
      isolated: this.#isolated,
      ...(this.#profileDirOption === null ? {} : { profileDir: this.#profileDirOption }) });
    this.#ownsProfile = this.#profileDirOption === null;
    this.#profileDir = this.#chromium.userDataDir;
    return this.#chromium;
  }

  async #release(): Promise<BrowserCloseReport> {
    const task = this.#task;
    const chromium = this.#chromium;
    this.#task = null;
    const report: BrowserCloseReport = {
      taskId: task?.taskId ?? null, chromePid: chromium?.pid ?? null, chromeAlive: false,
      profileDir: this.#profileDir, profileRemoved: false,
    };
    const errors: unknown[] = [];
    try { task?.authority.close(); } catch (error) { errors.push(error); }
    try { await task?.page.close(); } catch (error) { errors.push(error); }
    if (chromium !== null) {
      try { await chromium.close(); } catch (error) { errors.push(error); }
      report.chromeAlive = chromium.alive;
      const profileDir = this.#profileDir;
      if (this.#ownsProfile && !report.chromeAlive && profileDir !== null) {
        try { chromium.cleanup(); } catch (error) { errors.push(error); }
        report.profileRemoved = !existsSync(profileDir);
      }
    }
    if (errors.length > 0) throw errors[0];
    this.#chromium = null;
    this.#profileDir = null;
    return report;
  }
}
