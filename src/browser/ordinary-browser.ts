import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { AppError } from '../errors.js';
import { AuthorityError } from './browser-authority.js';
import { BrowserRuntime } from './browser-runtime.js';
import { containsFixtureButton, type CssPoint, type FixtureViewport } from './cdp-chromium.js';

const path = '/browser-verification';
const title = '受限浏览器验证';
const selector = '#confirm';
const FRAME_TTL_MS = 2500;
const FRAME_TTL_NS = BigInt(FRAME_TTL_MS) * 1_000_000n;
const script = `
const button = document.getElementById('confirm');
const marker = document.getElementById('sonetto-marker');
const documentId = crypto.randomUUID();
function show(clicks) { marker.textContent = JSON.stringify({ documentId, clicks }); }
show(0);
button.addEventListener('click', (event) => {
  if (!event.isTrusted || button.disabled) return;
  button.disabled = true;
  show(1);
});
`;
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title>
<h1>${title}</h1><button id="confirm" type="button">确认浏览器输入</button>
<output id="sonetto-marker" aria-live="polite"></output><script>${script}</script></html>`;
const csp = `default-src 'none'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;

interface Verification { documentId: string; clicks: 0 | 1 }
export interface RealBrowserFrame extends Verification {
  synthetic: false; pageId: string; title: string; verified: boolean;
}
interface FrameReference {
  frameSequence: number; viewportGeneration: string; capturedAt: number; expiresAt: number;
}
export interface RealBrowserJpegFrame extends RealBrowserFrame, FrameReference {
  jpeg: Buffer; width: number; height: number; button: FixtureViewport['button'];
}
export type FramedPoint = CssPoint & Pick<FrameReference, 'frameSequence' | 'viewportGeneration'>;

/** One H-owned Chromium target on an H-owned loopback document. Only the named button is controllable. */
export class OrdinaryBrowser {
  #server?: Server;
  #runtime?: BrowserRuntime;
  #opening?: Promise<{ browserSessionId: string; pageId: string }>;
  #closing?: Promise<void>;
  #url = '';
  #documentId?: string;
  #pageId = '';
  #token: string | undefined;
  #returnedEpoch?: { epoch: string; controlEpoch: number };
  #frameSequence = 0;
  #lastFrame: (FrameReference & { viewport: FixtureViewport; deadline: bigint }) | undefined;
  #viewport: { width: number; height: number; generation: string } | undefined;
  busy = false;

  constructor(readonly taskId: string, readonly sessionId: string, private readonly chromePath: string,
    readonly authorize: () => void, private readonly now = Date.now, private readonly clock = process.hrtime.bigint) {}

  get lost() {
    const runtime = this.#runtime;
    return Boolean(this.#documentId && (!runtime?.chromeAlive || runtime.status(this.taskId).state === 'session_lost'));
  }
  get url() { return this.#url; }

  open(check: () => void) {
    return this.#opening ??= this.#open(check);
  }

  async #open(check: () => void) {
    check();
    const server = this.#server = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== path || request.headers.host !== new URL(this.#url).host) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'content-security-policy': csp, 'x-content-type-options': 'nosniff' }).end(html);
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    check();
    const address = server.address();
    if (!address || typeof address === 'string') throw new AppError('browser_unavailable', 503);
    const origin = `http://127.0.0.1:${address.port}`;
    this.#url = origin + path;
    const runtime = this.#runtime = await BrowserRuntime.open({ allowlist: { origins: [origin], paths: [path] },
      ownerTaskId: this.taskId, chromePath: this.chromePath, isolated: true, commandTimeoutMs: 2000 });
    check();
    const status = await runtime.openTask({ taskId: this.taskId, url: this.#url, authorize: check });
    check();
    const initial = await runtime.guardedAgentMarker(this.taskId, { epoch: status.runtimeEpoch, controlEpoch: status.controlEpoch }, check);
    const verification = this.#verification(initial);
    if (verification.clicks !== 0) throw new AppError('browser_page_mismatch', 409);
    this.#documentId = verification.documentId;
    this.#pageId = status.tabId;
    return { browserSessionId: status.browserSessionId, pageId: status.tabId };
  }

  async acquire(owner: string, ttlMs: number, check: () => void) {
    check();
    const grant = await this.#runtime!.takeover(this.taskId, { requesterId: owner, ttlMs }, check);
    this.#token = grant.token;
    this.#resetFrames();
    check();
    const frame = await this.frame(check);
    return { frame, expiresAt: grant.expiresAt };
  }

  async frame(check: () => void): Promise<RealBrowserFrame> {
    const marker = await this.#runtime!.ownerMarker(this.taskId, this.#token!, check);
    const verification = this.#verification(marker);
    return { ...verification, synthetic: false, pageId: this.#pageId, title, verified: verification.clicks === 1 };
  }

  async jpegFrame(check: () => void): Promise<RealBrowserJpegFrame> {
    const { jpeg, viewport } = await this.#runtime!.ownerFixtureJpeg(this.taskId, this.#token!, selector, check, (observed) => {
      this.#verification(observed);
    });
    check();
    const verification = this.#verification(viewport);
    const { width, height, button } = viewport;
    if (this.#viewport?.width !== width || this.#viewport.height !== height) this.#viewport = { width, height, generation: randomUUID() };
    const capturedAt = this.now();
    const reference = { frameSequence: ++this.#frameSequence, viewportGeneration: this.#viewport.generation,
      capturedAt, expiresAt: capturedAt + FRAME_TTL_MS };
    this.#lastFrame = { ...reference, viewport, deadline: this.clock() + FRAME_TTL_NS };
    return { ...verification, ...reference, synthetic: false, pageId: this.#pageId, title,
      verified: verification.clicks === 1, jpeg, width, height, button };
  }

  #viewportForPoint(point: FramedPoint) {
    const frame = this.#lastFrame;
    if (!frame || frame.frameSequence !== point.frameSequence || frame.viewportGeneration !== point.viewportGeneration
      || this.clock() >= frame.deadline) throw new AppError('browser_frame_stale', 409);
    if (!containsFixtureButton(frame.viewport, point)) throw new AppError('browser_point_outside_fixture', 409);
    return frame;
  }

  framedPoint(value: Record<string, unknown>): FramedPoint {
    const { x, y, frameSequence, viewportGeneration } = value;
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)
      || typeof frameSequence !== 'number' || !Number.isSafeInteger(frameSequence) || frameSequence < 1
      || typeof viewportGeneration !== 'string' || viewportGeneration.length !== 36) throw new AppError('invalid_browser_input');
    const point = { x, y, frameSequence, viewportGeneration };
    this.#viewportForPoint(point);
    return point;
  }

  async clickAt(point: FramedPoint, check: () => void): Promise<RealBrowserFrame> {
    check();
    const expected = this.#viewportForPoint(point);
    this.#lastFrame = undefined;
    await this.#runtime!.ownerFixtureClick(this.taskId, this.#token!, selector, point, expected.viewport, () => {
      check();
      if (this.clock() >= expected.deadline) throw new AppError('browser_input_expired', 409);
    });
    return this.#confirmedFrame(check);
  }

  async click(check: () => void): Promise<RealBrowserFrame> {
    if ((await this.frame(check)).verified) throw new AppError('browser_verification_complete', 409);
    this.#lastFrame = undefined;
    await this.#runtime!.ownerClick(this.taskId, this.#token!, selector, check);
    return this.#confirmedFrame(check);
  }

  async #confirmedFrame(check: () => void) {
    const frame = await this.frame(check);
    if (!frame.verified) throw new AppError('browser_verification_unconfirmed', 409);
    return frame;
  }

  async handBack(check: () => void) {
    this.#resetFrames();
    const token = this.#token!;
    this.#token = undefined;
    const runtime = this.#runtime!;
    const { runtimeEpoch } = runtime.status(this.taskId);
    const returned = await runtime.guardedHandBack(this.taskId, token, check, (marker) => {
      if (this.#verification(marker).clicks !== 1) throw new AppError('browser_verification_required', 409);
    });
    this.#returnedEpoch = { epoch: runtimeEpoch, controlEpoch: returned.controlEpoch };
    return { observedAt: returned.observedAt, documentId: this.#documentId! };
  }

  async observeReturned(documentId: string, check: () => void) {
    check();
    if (!this.#returnedEpoch || documentId !== this.#documentId) throw new AppError('browser_page_mismatch', 409);
    const marker = await this.#runtime!.guardedAgentMarker(this.taskId, this.#returnedEpoch, check);
    check();
    if (this.#verification(marker).clicks !== 1) throw new AppError('browser_verification_required', 409);
    return { clicks: 1 as const };
  }

  revoke() {
    this.#resetFrames();
    const token = this.#token;
    this.#token = undefined;
    if (token) {
      try { this.#runtime!.revokeOwner(this.taskId, token); }
      catch (error) {
        if (!(error instanceof AuthorityError) || !['browser_control_invalid', 'session_lost', 'authority_closed'].includes(error.code)) throw error;
      }
    }
  }

  #resetFrames() {
    this.#lastFrame = undefined;
    this.#viewport = undefined;
  }

  close() {
    return this.#closing ??= (async () => {
      await this.#opening?.catch(() => undefined);
      try { await this.#runtime?.close(); }
      finally {
        const server = this.#server;
        if (server) {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    })();
  }

  #verification(observation: { href: string; marker: string | null }): Verification {
    let value: Verification | undefined;
    try { if (observation.marker && observation.marker.length <= 100) value = JSON.parse(observation.marker) as Verification; } catch { /* Reject malformed projection below. */ }
    if (observation.href !== this.#url || typeof value?.documentId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.documentId)
      || (this.#documentId && value.documentId !== this.#documentId) || (value.clicks !== 0 && value.clicks !== 1)) {
      throw new AppError('browser_page_mismatch', 409);
    }
    return { documentId: value.documentId, clicks: value.clicks };
  }
}
