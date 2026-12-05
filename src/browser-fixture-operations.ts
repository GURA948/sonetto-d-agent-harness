import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BROWSER_FIXTURE_ORIGIN, BROWSER_OPERATION_REPORT_BYTES, BROWSER_OPERATION_TIMEOUT_MS, browserNavigationUrl,
} from './browser-operation-catalog.js';
import type { BrowserCatalogCommand } from './browser-operation-catalog.js';
import type { BrowserTask } from './browser-takeover.js';

type Point = { x: number; y: number };
type Scope = { document: string; viewport: string };
type Region = Point & { width: number; height: number };
type Metadata = { url: string; title: string; contentType: 'text/html'; viewport: {
  width: number; height: number; scope: string; deviceScaleFactor: number; scrollX: number; scrollY: number;
  scrollMaxY: number; pixelWidth: number; pixelHeight: number;
} };
type Observation = { text: string; scope: string; document: string; metadata: Metadata;
  signals: readonly unknown[]; controlFacts: readonly unknown[]; blockingLocator: null; redactions: null;
  renderFence: 'best_effort'; signalDiagnostics: null };
type ReleaseReason = 'AUTHORITY_UNAVAILABLE' | 'PROTECTED_WORK_PENDING' | 'SENSITIVE' | 'RETIRED' |
  'TOO_LARGE' | 'UNSUPPORTED' | 'EXECUTION_FAILED' | 'TIMED_OUT' | 'INCOHERENT_DOCUMENT' | 'HISTORY_FULL';
type Resolution = 'UNCHANGED' | 'HEALED';
type ElementValue = { kind: 'text' | 'html'; value: string } | { kind: 'value'; value: string | null } |
  { kind: 'checked'; value: boolean } | { kind: 'attribute'; name: string; value: string | null };
type ReportCapture = {
  image: { png: Uint8Array; width: number; height: number; encoded: { mimeType: 'PNG' | 'JPEG'; base64: string } };
  document: string; scope: Scope; viewport: Metadata['viewport']; redactionsPresent: boolean; region: Region; imageLoads: null;
};
type Receipt =
  | { kind: 'observed'; observation: Observation }
  | { kind: 'info'; metadata: Metadata; document: string }
  | { kind: 'pageRead'; read: 'TEXT' | 'HTML'; text: string; document: string }
  | { kind: 'elementRead'; value: ElementValue; resolution: Resolution }
  | { kind: 'wait'; matched: boolean; document: string }
  | { kind: 'action'; transition: { command: BrowserCatalogCommand['name']; changed: boolean }; resolution: Resolution | null; obscuredBy: null }
  | { kind: 'focus'; resolution: Resolution; focused: boolean }
  | { kind: 'fill'; resolution: Resolution; verification: 'matched'; submit: 'completed' | 'notRequested';
      observedValue: string; transition: null; diagnostics: null }
  | { kind: 'select'; resolution: Resolution; selected: boolean; changed: boolean; value: string }
  | { kind: 'selectRefused'; options: readonly string[] }
  | { kind: 'setChecked'; resolution: Resolution; changed: boolean; checked: boolean }
  | { kind: 'scroll'; resolution: Resolution | null }
  | { kind: 'captured'; capture: ReportCapture; protectedData: null };
type FailureCode = 'UNAUTHORIZED' | 'STALE_PAGE_REFERENCE' | 'TIMEOUT' | 'STALE_REF' | 'NOT_ACTIONABLE' | 'NAVIGATION_BLOCKED' | 'RESULT_TOO_LARGE';
type Failure = { code: FailureCode; detail: { reason: string } | null };
type Outcome = { kind: 'finished' } | { kind: 'interrupted' | 'rejected'; failure: Failure };
type CaptureRelease = { kind: 'available'; capture: ReportCapture } | { kind: 'withheld'; reason: ReleaseReason };
type ObservationRelease = { kind: 'available'; observation: Observation } | { kind: 'unavailable'; reason: ReleaseReason } |
  { kind: 'notRequested' };
type ReceiptRelease = { kind: 'available'; receipt: Receipt } | { kind: 'withheld'; reason: ReleaseReason } |
  { kind: 'notProduced' };

export type BrowserFixtureReport = {
  operationId: string; page: { pageId: string; browserSessionId: string }; task: { taskId: string; bindingId: string };
  outcome: Outcome; effect: 'NOT_STARTED' | 'COMPLETED' | 'PARTIALLY_COMPLETED'; progress: null; settlement: 'SETTLED';
  receipt: ReceiptRelease; observation: ObservationRelease; continuation: null; document: string; pageMetadata: {
    document: string; metadata: Metadata;
  }; capture: CaptureRelease | null; audio: null; heldPointer: null; timings: { source: 'fixture' };
};
export type BrowserOperationResult = { kind: 'reported'; report: BrowserFixtureReport } | { kind: 'refused' };

type Ref = '@e1' | '@e2' | '@e3' | '@e4' | '@e5';
type PageState = {
  document: string; scope: string; viewportScope: string; url: string; history: string[]; historyIndex: number; taskVersion: string;
  captureIssued: boolean; text: string; selected: string; checked: boolean; submitted: boolean;
  focused: Ref | null; hovered: Ref | null; scrollX: number; scrollY: number;
};
type Execution = {
  receipt?: Receipt; capture?: CaptureRelease; failure?: Failure; partial?: boolean;
};

const CONTROLS = new Map<Ref, string>([
  ['@e1', '演练草稿'], ['@e2', '纸张'], ['@e3', '确认演练'], ['@e4', '提交演练'], ['@e5', '演练已提交'],
]);
const OPTIONS = ['', 'paper'] as const;
const VIEWPORT = { width: 1280, height: 900, maxScrollX: 400, maxScrollY: 1800 };
const REGION: Region = { x: 120, y: 240, width: 800, height: 600 };
const RESOLUTION = 'UNCHANGED';

export class BrowserFixtureOperations {
  private readonly pages = new Map<string, PageState>();

  forget(sessionId: string): void { this.pages.delete(sessionId); }

  async execute(task: BrowserTask, command: BrowserCatalogCommand, operationId: string, signal: AbortSignal): Promise<BrowserOperationResult | null> {
    signal.throwIfAborted();
    if (!task.sessionValid) return { kind: 'refused' };
    const page = this.page(task);
    const pending = this.apply(task, page, command, signal);
    const result = pending instanceof Promise ? await pending : pending;
    signal.throwIfAborted();
    const outcome: Outcome = result.failure
      ? { kind: result.partial ? 'interrupted' : 'rejected', failure: result.failure }
      : { kind: 'finished' };
    const observation: ObservationRelease = !command.observeAfter || command.name === 'browser.observe'
      ? { kind: 'notRequested' }
      : task.frameAvailable
        ? { kind: 'available', observation: observe(page, task.title) }
        : { kind: 'unavailable', reason: 'AUTHORITY_UNAVAILABLE' };
    return { kind: 'reported', report: {
      operationId, page: { pageId: task.pageId, browserSessionId: task.browserSessionId },
      task: { taskId: task.id, bindingId: task.browserSessionId }, outcome,
      effect: result.partial ? 'PARTIALLY_COMPLETED' : result.failure ? 'NOT_STARTED' : 'COMPLETED',
      progress: null, settlement: 'SETTLED', receipt: result.receipt
        ? { kind: 'available', receipt: result.receipt } : { kind: 'notProduced' },
      observation, continuation: null, document: page.document,
      pageMetadata: { document: page.document, metadata: metadata(page, task.title) },
      capture: result.capture ?? null, audio: null, heldPointer: null, timings: { source: 'fixture' },
    } };
  }

  private page(task: BrowserTask): PageState {
    let page = this.pages.get(task.browserSessionId);
    if (!page) {
      page = { ...blankDocument(task.url), history: [task.url], historyIndex: 0, taskVersion: task.version };
      this.pages.set(task.browserSessionId, page);
    } else if (page.taskVersion !== task.version) {
      // A resumed task has a new authority version even when it returns to the same document.
      page.taskVersion = task.version;
      page.scope = randomUUID();
      invalidateCapture(page);
    }
    return page;
  }

  private apply(task: BrowserTask, page: PageState, command: BrowserCatalogCommand, signal: AbortSignal): Execution | Promise<Execution> {
    const params = command.params;
    if (command.name === 'browser.capture_challenge' || params.challenge_proof !== undefined) {
      return refused('UNAUTHORIZED', 'user_action_required');
    }
    const ref = params.ref as Ref | undefined;
    if (ref !== undefined && (params.scope !== page.scope || !CONTROLS.has(ref))) return refused('STALE_REF', 'invalid_scope_or_ref');
    switch (command.name) {
      case 'browser.observe': return { receipt: { kind: 'observed', observation: observe(page, task.title) } };
      case 'browser.info': return { receipt: { kind: 'info', metadata: metadata(page, task.title), document: page.document } };
      case 'browser.read': return { receipt: read(page, params, ref) };
      case 'browser.wait': return wait(page, params, ref, signal);
      case 'browser.click': {
        if (!ref || !actionable(page, ref)) return refused('NOT_ACTIONABLE');
        const changed = params.button === 'left' && click(page, ref);
        const receipt = action(command, changed, RESOLUTION);
        if (changed && ref === '@e4' && params.clicks === 2) {
          return { receipt, partial: true, failure: { code: 'NOT_ACTIONABLE', detail: { reason: 'disabled_after_first_click' } } };
        }
        if (params.button === 'left' && ref === '@e3' && params.clicks === 2) {
          click(page, ref);
          return { receipt: action(command, false, RESOLUTION) };
        }
        return { receipt };
      }
      case 'browser.hover':
        if (!ref || !visible(page, ref)) return refused('NOT_ACTIONABLE');
        const changed = page.hovered !== ref;
        page.hovered = ref;
        return { receipt: action(command, changed, RESOLUTION) };
      case 'browser.focus':
        if (!ref || !actionable(page, ref)) return refused('NOT_ACTIONABLE');
        page.focused = ref;
        return { receipt: { kind: 'focus', focused: true, resolution: RESOLUTION } };
      case 'browser.fill': {
        if (ref !== '@e1') return refused('NOT_ACTIONABLE');
        const value = (params.append ? page.text : '') + String(params.text);
        // Keep an editable fixture field within the legacy node's compact report budget.
        if (Buffer.byteLength(value) > BROWSER_OPERATION_REPORT_BYTES) return refused('RESULT_TOO_LARGE');
        page.focused = ref;
        page.text = value;
        if (params.submit) submit(page);
        return { receipt: { kind: 'fill', resolution: RESOLUTION, observedValue: page.text, verification: 'matched',
          submit: params.submit ? 'completed' : 'notRequested', transition: null, diagnostics: null } };
      }
      case 'browser.select': {
        if (ref !== '@e2') return refused('NOT_ACTIONABLE');
        const value = params.value;
        if (value !== '' && value !== 'paper') {
          return { ...refused('NOT_ACTIONABLE', 'fixture_option_unavailable'), receipt: { kind: 'selectRefused', options: OPTIONS } };
        }
        const changed = page.selected !== value;
        page.selected = value;
        return { receipt: { kind: 'select', resolution: RESOLUTION, selected: true, changed, value } };
      }
      case 'browser.check': {
        if (ref !== '@e3') return refused('NOT_ACTIONABLE');
        const checked = params.checked === true;
        const changed = page.checked !== checked;
        page.checked = checked;
        return { receipt: { kind: 'setChecked', resolution: RESOLUTION, checked, changed } };
      }
      case 'browser.press': {
        if (ref && !actionable(page, ref)) return refused('NOT_ACTIONABLE');
        const keys = params.keys as readonly { key: string; modifiers: readonly string[] }[];
        const changed = press(page, ref ?? page.focused, keys);
        return { receipt: action(command, changed, ref ? RESOLUTION : null) };
      }
      case 'browser.scroll':
        if (ref && !visible(page, ref)) return refused('NOT_ACTIONABLE');
        scroll(page, params, ref);
        return { receipt: { kind: 'scroll', resolution: ref ? RESOLUTION : null } };
      case 'browser.navigate': {
        const url = browserNavigationUrl(String(params.url));
        if (!url || url.origin !== BROWSER_FIXTURE_ORIGIN) {
          return refused('NAVIGATION_BLOCKED', 'fixture_origin_required');
        }
        if (url.href !== page.url) {
          page.history.splice(page.historyIndex + 1, page.history.length, url.href);
          page.historyIndex += 1;
        }
        Object.assign(page, blankDocument(url.href));
        return { receipt: action(command, true) };
      }
      case 'browser.history': {
        const index = page.historyIndex + Number(params.delta);
        const url = page.history[index];
        if (url === undefined) return refused('NAVIGATION_BLOCKED', 'history_unavailable');
        page.historyIndex = index;
        Object.assign(page, blankDocument(url));
        return { receipt: action(command, true) };
      }
      case 'browser.reload':
        Object.assign(page, blankDocument(page.url));
        return { receipt: action(command, true) };
      case 'browser.capture': {
        if (!task.frameAvailable) return { capture: { kind: 'withheld', reason: 'AUTHORITY_UNAVAILABLE' } };
        const capture = capturePage(page, task.title, params.image_format === 'png' ? 'PNG' : 'JPEG');
        page.captureIssued = true;
        return { receipt: { kind: 'captured', capture, protectedData: null }, capture: { kind: 'available', capture } };
      }
      case 'browser.click_at':
      case 'browser.pointer_path': {
        const scope = params.coordinate_scope as Scope;
        if (!task.frameAvailable || !page.captureIssued || scope.document !== page.document || scope.viewport !== page.viewportScope) {
          return refused('STALE_PAGE_REFERENCE', 'invalid_coordinate_scope');
        }
        const points = command.name === 'browser.click_at' ? [params.point as Point] : params.points as readonly Point[];
        if (!points.every(withinRegion)) return refused('NOT_ACTIONABLE', 'outside_fixture_capture');
        return { receipt: action(command, false) };
      }
    }
  }
}

function blankDocument(url: string): Omit<PageState, 'history' | 'historyIndex' | 'taskVersion'> {
  return { document: randomUUID(), scope: randomUUID(), viewportScope: randomUUID(), url, captureIssued: false,
    text: '', selected: '', checked: false, submitted: false, focused: null, hovered: null, scrollX: 0, scrollY: 0 };
}

function metadata(page: PageState, title: string): Metadata {
  return { url: page.url, title, contentType: 'text/html', viewport: {
    width: VIEWPORT.width, height: VIEWPORT.height, scope: page.viewportScope, deviceScaleFactor: 1,
    scrollX: page.scrollX, scrollY: page.scrollY, scrollMaxY: VIEWPORT.maxScrollY,
    pixelWidth: VIEWPORT.width, pixelHeight: VIEWPORT.height,
  } };
}

function visible(page: PageState, ref: Ref): boolean { return ref !== '@e5' || page.submitted; }
function actionable(page: PageState, ref: Ref): boolean { return visible(page, ref) && !(ref === '@e4' && page.submitted); }

function observe(page: PageState, title: string): Observation {
  const targets = Array.from(CONTROLS).filter(([ref]) => visible(page, ref)).map(([ref, label]) => `${ref} ${label}`);
  return { text: targets.join('\n'), scope: page.scope, document: page.document, metadata: metadata(page, title), signals: [],
    controlFacts: [], blockingLocator: null, redactions: null, renderFence: 'best_effort', signalDiagnostics: null };
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function html(page: PageState, ref: Ref): string {
  switch (ref) {
    case '@e1': return `<input name="draft" value="${escapeHtml(page.text)}">`;
    case '@e2': return `<select name="paper">${OPTIONS.map((option) =>
      `<option value="${option}"${option === page.selected ? ' selected' : ''}>${option}</option>`).join('')}</select>`;
    case '@e3': return `<input name="confirm" type="checkbox"${page.checked ? ' checked' : ''}>`;
    case '@e4': return `<button${page.submitted ? ' disabled' : ''}>提交演练</button>`;
    case '@e5': return `<p${page.submitted ? '' : ' hidden'}>演练已提交</p>`;
  }
}

function pageText(page: PageState): string {
  return Array.from(CONTROLS).filter(([ref]) => visible(page, ref)).map(([, label]) => label).join('\n');
}

function read(page: PageState, params: Record<string, unknown>, ref: Ref | undefined): Receipt {
  const reading = params.read;
  if (!ref) return { kind: 'pageRead', document: page.document, read: reading === 'html' ? 'HTML' : 'TEXT',
    text: reading === 'html' ? `<main>${Array.from(CONTROLS.keys(), (target) => html(page, target)).join('')}</main>` : pageText(page) };
  let value: ElementValue;
  switch (reading) {
    case 'html': value = { kind: 'html', value: html(page, ref) }; break;
    case 'value': value = { kind: 'value', value: ref === '@e1' ? page.text : ref === '@e2' ? page.selected : null }; break;
    case 'checked': value = { kind: 'checked', value: ref === '@e3' && page.checked }; break;
    case 'attribute': {
      const name = String(params.attribute);
      const attribute = name === 'type' && ref === '@e3' ? 'checkbox' : name === 'name' && ref === '@e1' ? 'draft' : null;
      value = { kind: 'attribute', name, value: attribute };
      break;
    }
    default: value = { kind: 'text', value: CONTROLS.get(ref) ?? '' };
  }
  return { kind: 'elementRead', resolution: RESOLUTION, value };
}

function waitMatches(page: PageState, params: Record<string, unknown>, ref: Ref | undefined): boolean {
  if (!ref) return pageText(page).includes(String(params.text)) !== (params.absent === true);
  switch (params.state) {
    case 'visible': return visible(page, ref);
    case 'hidden': return !visible(page, ref);
    case 'enabled': return ref !== '@e4' || !page.submitted;
    case 'disabled': return ref === '@e4' && page.submitted;
    case 'checked': return ref === '@e3' && page.checked;
    case 'unchecked': return ref === '@e3' && !page.checked;
    case 'value': return (ref === '@e1' ? page.text : ref === '@e2' ? page.selected : null) === params.value;
    default: return false;
  }
}

async function wait(page: PageState, params: Record<string, unknown>, ref: Ref | undefined, signal: AbortSignal): Promise<Execution> {
  const timeout = typeof params.timeout_ms === 'number' ? params.timeout_ms : BROWSER_OPERATION_TIMEOUT_MS;
  const receipt = (matched: boolean): Receipt => ({ kind: 'wait', matched, document: page.document });
  if (params.mode === 'delay') {
    const requested = Number(params.delay_ms);
    await delay(Math.min(requested, timeout), undefined, { signal });
    if (requested <= timeout) return { receipt: receipt(true) };
  } else {
    const deadline = performance.now() + timeout;
    while (true) {
      if (ref && params.scope !== page.scope) return refused('STALE_REF', 'invalid_scope_or_ref');
      if (waitMatches(page, params, ref)) return { receipt: receipt(true) };
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(25, remaining), undefined, { signal });
    }
  }
  return { ...refused('TIMEOUT'), receipt: receipt(false) };
}

function submit(page: PageState): boolean {
  if (page.submitted) return false;
  page.submitted = true;
  invalidateCapture(page);
  return true;
}

function click(page: PageState, ref: Ref): boolean {
  if (ref === '@e4') return submit(page);
  if (ref === '@e3') { page.checked = !page.checked; return true; }
  const changed = page.focused !== ref;
  page.focused = ref;
  return changed;
}

function press(page: PageState, ref: Ref | null, keys: readonly { key: string; modifiers: readonly string[] }[]): boolean {
  if (ref !== '@e1') return false;
  const previous = page.text;
  let submitted = false;
  for (const { key, modifiers } of keys) {
    if (key === 'Enter') submitted = submit(page) || submitted;
    else if (key === 'Backspace' && modifiers.length === 0) page.text = Array.from(page.text).slice(0, -1).join('');
    else if (modifiers.length === 0 && (key === 'Space' || Array.from(key).length === 1)) {
      const next = page.text + (key === 'Space' ? ' ' : key);
      if (Buffer.byteLength(next) <= BROWSER_OPERATION_REPORT_BYTES) page.text = next;
    }
  }
  return previous !== page.text || submitted;
}

function scroll(page: PageState, params: Record<string, unknown>, ref: Ref | undefined): void {
  const previousX = page.scrollX, previousY = page.scrollY;
  if (params.mode === 'edge') page.scrollY = params.edge === 'top' ? 0 : VIEWPORT.maxScrollY;
  else if (params.mode === 'element') page.scrollY = ref === '@e5' ? VIEWPORT.maxScrollY : 0;
  else {
    const pixels = Number(params.pixels);
    switch (params.direction) {
      case 'up': page.scrollY = Math.max(0, page.scrollY - pixels); break;
      case 'down': page.scrollY = Math.min(VIEWPORT.maxScrollY, page.scrollY + pixels); break;
      case 'left': page.scrollX = Math.max(0, page.scrollX - pixels); break;
      case 'right': page.scrollX = Math.min(VIEWPORT.maxScrollX, page.scrollX + pixels); break;
    }
  }
  if (previousX !== page.scrollX || previousY !== page.scrollY) invalidateCapture(page);
}

function invalidateCapture(page: PageState): void { page.viewportScope = randomUUID(); page.captureIssued = false; }
function withinRegion({ x, y }: Point): boolean {
  return x >= REGION.x && x < REGION.x + REGION.width && y >= REGION.y && y < REGION.y + REGION.height;
}

function action(command: BrowserCatalogCommand, changed: boolean, resolution: Resolution | null = null): Receipt {
  return { kind: 'action', transition: { command: command.name, changed }, resolution, obscuredBy: null };
}

function refused(code: FailureCode, reason?: string): Execution {
  return { failure: { code, detail: reason ? { reason } : null } };
}

// A one-pixel fixture in each format is sufficient to test real file types and capture geometry independently.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAANSURBVBhXY3jx9NZ/AAkHA6cbq8UeAAAAAElFTkSuQmCC';
const JPEG = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD2Wiiisij/2Q==';

function capturePage(page: PageState, title: string, mimeType: 'PNG' | 'JPEG'): ReportCapture {
  return { image: { png: Uint8Array.from(Buffer.from(PNG, 'base64')), width: 1, height: 1,
    encoded: { mimeType, base64: mimeType === 'PNG' ? PNG : JPEG } },
  document: page.document, scope: { document: page.document, viewport: page.viewportScope },
  viewport: metadata(page, title).viewport, redactionsPresent: false, region: { ...REGION }, imageLoads: null };
}
