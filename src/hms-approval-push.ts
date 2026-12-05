import type { ApprovalAlert, ApprovalNotificationChannel, ApprovalNotificationTransport } from './approval-notifications.js';
import { AppError } from './errors.js';

const DEBUG_CLICK_PACKAGE = 'local.muse.reminders';
const PREVIEW_CLICK_PACKAGE = 'local.muse.reminders.approvalpreview';
type HmsApprovalClickPackage = typeof DEBUG_CLICK_PACKAGE | typeof PREVIEW_CLICK_PACKAGE;

export function isHmsApprovalClickPackage(value: unknown): value is HmsApprovalClickPackage {
  return value === DEBUG_CLICK_PACKAGE || value === PREVIEW_CLICK_PACKAGE;
}

export interface HmsPushApplication {
  clientId: string;
  clientSecret: string;
  clickPackage?: HmsApprovalClickPackage;
  projectClickPackage?: string;
  phoneApprovalClickPackage?: string;
}
export interface HmsApprovalPushConfig extends HmsPushApplication {
  installationId: string;
  pushToken: string;
}
type HmsPushOptions = HmsApprovalPushConfig | (HmsPushApplication & { tokenForRecipient(id: string): string | undefined });

export function isAndroidClickPackage(value: string) {
  return value.length<=150 && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(value);
}

const OAUTH_URL = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';
const PUSH_ORIGIN = 'https://push-api.cloud.huawei.com';
const MAX_TTL_SECONDS = 15 * 24 * 60 * 60;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TOKEN_EXPIRED = '80200003';
const PERMANENT_PUSH_ERRORS = new Set([
  '80100000', '80100001', '80100003', '80100004', '80100013', '80100016', '80100018',
  '80200001', '80200005', '80300002', '80300007', '80300008', '80300010', '80300011', '80300013', '80600003',
]);
const retry = () => new AppError('hms_approval_push_retry', 503);
const cancelled = () => ({ status: 'cancelled' as const });
const transientHttp = (status: number) => status === 408 || status === 429 || status >= 500;
const refusedHttp = (status: number) => status >= 400 && status < 500 && !transientHttp(status);
interface CachedToken { value: string; usableUntil: number }

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* The status may still be definitive. Never expose provider response content. */ }
  return {};
}

/** The delivery worker owns ambiguous retries for both static and registered destinations. */
export class HmsApprovalPush implements ApprovalNotificationChannel {
  readonly checksBeforeProviderSend = true;
  readonly #config: Readonly<HmsPushApplication>;
  readonly #destination: (id: string) => string | undefined;
  readonly #approvalPackage: string;
  #cachedToken: CachedToken | undefined;

  constructor(config: HmsPushOptions, private readonly fetcher: typeof fetch = fetch, private readonly now = Date.now) {
    const { clickPackage = DEBUG_CLICK_PACKAGE } = config;
    if (!isHmsApprovalClickPackage(clickPackage)
      || (config.projectClickPackage !== undefined && !isAndroidClickPackage(config.projectClickPackage))
      || (config.phoneApprovalClickPackage !== undefined && !isAndroidClickPackage(config.phoneApprovalClickPackage))
      || !/^[A-Za-z0-9_-]{1,128}$/.test(config.clientId) || !/^[\x21-\x7e]{1,4096}$/.test(config.clientSecret)
      || ('installationId' in config && (!UUID.test(config.installationId) || !/^[\x21-\x7e]{1,4096}$/.test(config.pushToken)))) {
      throw new AppError('hms_approval_push_invalid_config');
    }
    this.#config = { ...config };
    if ('tokenForRecipient' in config) {
      this.#destination = config.tokenForRecipient;
      this.#approvalPackage = config.phoneApprovalClickPackage ?? clickPackage;
    } else {
      const { installationId, pushToken } = config;
      this.#destination = id => id === installationId ? pushToken : undefined;
      this.#approvalPackage = clickPackage;
    }
  }

  async send(recipientId: string, alert: ApprovalAlert, transport: ApprovalNotificationTransport) {
    if (!UUID.test(alert.deliveryId) || !Number.isSafeInteger(transport.expiresAt) || !this.#destination(recipientId)) return cancelled();
    const project = alert.kind === 'project';
    const clickPackage = project ? this.#config.projectClickPackage
      : alert.kind === 'phone_approval' ? this.#config.phoneApprovalClickPackage : this.#approvalPackage;
    if (!clickPackage) return cancelled();
    const scheme = project ? 'sonetto-project' : 'sonetto-approval';
    for (const refreshed of [false, true]) {
      if (this.ttl(transport) < 1) return cancelled();
      if (transport.signal.aborted) throw retry();
      const token = await this.token(transport.signal);
      if (!token) return cancelled();

      // Fetching OAuth may have blocked while the user revoked or decided the approval.
      if (transport.signal.aborted) throw retry();
      // A registration can be replaced while OAuth or a refresh is pending.
      const pushToken = this.#destination(recipientId);
      if (!pushToken) return cancelled();
      try { transport.assertEligible(); }
      catch { throw new AppError('hms_approval_push_not_eligible', 409); }
      const ttl = this.ttl(transport);
      if (ttl < 1) return cancelled();

      const { deliveryId, title, body } = alert;
      const response = await this.post(`${PUSH_ORIGIN}/v1/${this.#config.clientId}/messages:send`, transport.signal, {
        headers: { 'Content-Type': 'application/json; charset=UTF-8', Authorization: `Bearer ${token.value}` },
        body: JSON.stringify({ validate_only: false, message: {
          android: { category: 'WORK', ttl: `${ttl}s`, notification: {
            title, body, tag: deliveryId, click_action: {
              type: 1, intent: `intent://${clickPackage}/open/${deliveryId}#Intent;scheme=${scheme};launchFlags=0x04000000;end`,
            },
          } },
          token: [pushToken],
        } }),
      });
      if (transientHttp(response.status)) throw retry();
      const { code } = await bodyOf(response);
      if (transport.signal.aborted) throw retry();
      if (code === TOKEN_EXPIRED && [200, 400, 401].includes(response.status)) {
        if (this.#cachedToken === token) this.#cachedToken = undefined;
        if (refreshed) return cancelled();
        continue;
      }
      if (response.status === 200 && code === '80000000') return { status: 'accepted' as const };
      if (refusedHttp(response.status) || (response.status === 200 && typeof code === 'string' && PERMANENT_PUSH_ERRORS.has(code))) return cancelled();
      throw retry();
    }
    return cancelled();
  }

  private ttl(transport: ApprovalNotificationTransport): number {
    return Math.min(MAX_TTL_SECONDS, Math.floor((transport.expiresAt - this.now()) / 1000));
  }

  private async token(signal: AbortSignal): Promise<CachedToken | undefined> {
    const startedAt = this.now();
    if (this.#cachedToken && this.#cachedToken.usableUntil > startedAt) return this.#cachedToken;
    const response = await this.post(OAUTH_URL, signal, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.#config.clientId, client_secret: this.#config.clientSecret }),
    });
    if (refusedHttp(response.status)) return undefined;
    if (response.status !== 200) throw retry();
    const { access_token: value, expires_in: expires, token_type: type } = await bodyOf(response);
    if (signal.aborted || typeof value !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(value) || type !== 'Bearer'
      || typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= 0) throw retry();
    const expiresAt = startedAt + expires * 1000;
    if (!Number.isSafeInteger(expiresAt) || this.now() >= expiresAt) throw retry();
    this.#cachedToken = { value, usableUntil: expiresAt - Math.min(30_000, expires * 100) };
    return this.#cachedToken;
  }

  private async post(url: string, signal: AbortSignal, init: Pick<RequestInit, 'headers' | 'body'>): Promise<Response> {
    if (signal.aborted) throw retry();
    try {
      return await this.fetcher(url, { ...init, method: 'POST', redirect: 'error', cache: 'no-store', signal });
    } catch { throw retry(); }
  }
}
