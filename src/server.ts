import { QUEUE_SEND_NOW_OBSERVATION_HEADER } from './project-queue-send-now.js';
import { QUEUE_COMPACT_HEADER } from './project-compaction.js';
import { projectSelection } from './project-selection.js';
import { ManagedPluginMarket } from './managed-plugin-market.js';
import { admissionChoice, admissionUuid, hiddenWindowsProjectSessions, pairedProjectActor, windowsProjectMove,
  windowsProjectRegistration } from './project-admission.js';
import { teamWorkRequestUuid } from './project-team-work.js';
import { isTeamCatalogScope } from './portability-schema.js';
import { hiddenRoleTaskSessions } from './project-role-tasks.js';
import { projectTitleId } from './project-session-rename.js';
import { worktreeForkInput, invalidWorktreeFork } from './project-worktree-fork.js';
import { extractXls } from './xls-import.js';
import { daySchedule } from './timetable.js';
import { TimedReminderService } from './timed-reminders.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AppConfig } from './config.js';
import type { ConversationService } from './conversation.js';
import { AppError } from './errors.js';
import { MESSAGE_JSON_BODY_BYTES, validateImages } from './image-input.js';
import type { MorningBriefingService } from './briefing.js';
import type { TimetableService } from './timetable.js';
import { pendingItems } from './pending.js';
import { webAsset } from './web-assets.js';
import type { WeatherService } from './weather.js';
import { shortText } from './life-state.js';
import type { StateStore } from './state.js';
import { ReminderService } from './reminders.js';
import type { DeliveryWorker } from './delivery.js';
import { MonitoringService } from './monitoring.js';
import { BrowserTakeoverService, type BrowserOwnerAction } from './browser-takeover.js';
import { BROWSER_OPERATION_INPUT_BYTES, browserCapabilities, browserJsonArgument } from './browser-operation-catalog.js';
import { FixtureMonitorSource } from './monitor-source.js';
import { DevelopmentService } from './development.js';
import { HOUYUTING_RISK } from './development-sample.js';
import { ApprovalNotifications } from './approval-notifications.js';
import { HmsApprovalRegistry, HMS_APPROVAL_REGISTRY_UNAVAILABLE } from './hms-approval-registry.js';
import { FileService } from './files.js';
import { PortabilityService } from './portability.js';
import { SyncService } from './sync.js';
import { ProjectHarnessChat } from './project-harness-chat.js';
import { ProjectNotifications } from './project-notifications.js';
import { HostOnline } from './host-online.js';
import { openAiCompletions } from './openai-compat.js';
import { readSessionAttachment } from './attachment-read.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PhoneBridge, PhoneError } from './phone-bridge.js';
import { PhoneInstallations } from './phone-installations.js';
import { PhoneNodeTransport, type PhoneNodeStatusTransport } from './device/phone-node-transport.js';
import { ScopedPhoneWrites } from './device/scoped-phone-writes.js';
import { SqlitePhoneWriteJournal } from './phone-write-journal.js';
import { PHONE_TOOL_READ_ACTIONS } from './phone-tools.js';
import { parsePhoneDisplayRequest, parseScopedPhoneDisplayCreate, PHONE_INSTALLATION_ID } from './phone-display.js';
import { ownUpgradedTransport } from './service-lifecycle.js';
import { PHONE_APPROVAL_RISK, PhoneApprovals } from './phone-approvals.js';
import { createPhoneWriteApprovalAuthority, validPhoneInputText } from './phone-authorization.js';
import { agentPresets, WorkbenchModels, workbenchSelection } from './workbench-models.js';
import { rewindPreviewContract } from './workbench-rewind.js';
import { QUEUE_REORDER_INTENT_HEADER, queueReorderIntentHeader } from './project-queue-reorder.js';
import { assertConnectorSessionVisible, connectorBinding, connectorConsent, hiddenConnectorSessions } from './connectors/session-binding.js';

/** Stable id for a read-only preview when the caller does not need its own replay key. */
function stableRequestId(seed: string): string {
  const hex=createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
}

function validPhoneToolToken(expected: string | undefined, header: string | undefined): boolean {
  const supplied = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header ?? '')?.[1];
  if (!expected || !supplied) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(expected), digest(supplied));
}

function phoneOwnerToken(config: AppConfig, header: string | undefined): string | undefined {
  const supplied = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(header ?? '')?.[1];
  const expected = config.pairingToken;
  if (!expected || !supplied || expected === config.phoneToolToken) return;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(expected), digest(supplied)) ? supplied : undefined;
}

function validPhoneOwnerToken(config: AppConfig, header: string | undefined): boolean {
  return phoneOwnerToken(config, header) !== undefined;
}

async function phoneResponse(response: ServerResponse, action: (signal: AbortSignal) => Promise<unknown>) {
  const cancel = new AbortController();
  const disconnected = () => { if (!response.writableFinished) cancel.abort(); };
  response.once('close', disconnected);
  if (response.destroyed) cancel.abort();
  try { json(response, 200, await action(cancel.signal)); }
  finally { response.off('close', disconnected); }
}

/** Pairing possession maps to a stable audit actor, never to the secret itself. */
export function ownerActor(config: AppConfig, header: string | undefined): string | undefined {
  return pairedProjectActor(config.ownerId,phoneOwnerToken(config,header));
}

function readDirectoryCursor(cursor: string, sign: (data: string) => string) {
  const match = /^([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{43})$/.exec(cursor);
  if (!match || !timingSafeEqual(Buffer.from(match[2]!), Buffer.from(sign(match[1]!))))
    throw new AppError('invalid_session_directory_cursor', 400);
  const [createdAt, id] = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as [number, string];
  return { createdAt, id };
}

function localActor(config: AppConfig): string {
  return config.ownerId ? `user:${config.ownerId}` : 'local-owner';
}

function historyLimit(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^[+-]?\d+$/.test(value)) throw new AppError('invalid_history_limit');
  return Math.max(1, Math.min(200, Number(value)));
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed) return;
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage, browserOperation = false, limitOverride?: number): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new AppError('json_required', 415);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    const limit = limitOverride ?? (browserOperation ? BROWSER_OPERATION_INPUT_BYTES : request.url === '/v1/timetable/imports/xls' ? 710_000 : request.url === '/v1/restores' ? 46 * 1024 * 1024 : request.url === '/v1/files' || request.url === '/v1/files/uploads' ? 6 * 1024 * 1024 : request.url === '/v1/timetable/imports/preview' ? 262_144 : 32_768);
    if (size > limit) throw new AppError('body_too_large', 413);
    chunks.push(chunk);
  }
  try {
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'), browserOperation ? browserJsonArgument : undefined);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result as Record<string, unknown>;
  } catch { throw new AppError('invalid_json'); }
}

function messageRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value))
    throw new AppError('invalid_message_request_id');
  return value;
}

/** The handler supports in-process contract tests without opening a listener. */
export function apiHandler(config: AppConfig, chat?: ConversationService, briefings?: MorningBriefingService, timetable?: TimetableService, weather?: Pick<WeatherService, 'today'>,
  reminders = chat ? new ReminderService(chat.store, config.briefing.timeZone) : undefined, delivery?: DeliveryWorker,
  monitors = chat ? new MonitoringService(chat.store, config.briefing.timeZone, new FixtureMonitorSource(config.monitorFixtureFile)) : undefined, browsers = chat ? new BrowserTakeoverService(chat.store) : undefined,
  development = chat ? new DevelopmentService(chat.store, config, undefined, [], Date.now, config.briefing.timeZone) : undefined,
  files = chat ? new FileService(chat.store, development) : undefined,
  portability = chat && files ? new PortabilityService(chat.store, config, files) : undefined,
  sync = chat ? new SyncService(chat.store, chat) : undefined,
  phone?: PhoneBridge, phoneApprovals?: PhoneApprovals, teamPoll?: (poll: () => void) => void,
  phoneNodes?: { transport: PhoneNodeStatusTransport; installations: PhoneInstallations }) {
  const timedReminders = chat ? new TimedReminderService(chat.store, config.briefing.timeZone) : undefined;
  const approvalNotifications = chat ? new ApprovalNotifications(chat.store) : undefined;
  const hmsConfig = config.hmsRegisteredApprovalPush;
  const hmsRegistry = chat && hmsConfig ? HmsApprovalRegistry.open(chat.store, hmsConfig.registrationKey, hmsConfig.clientId) : undefined;
  const projectPushDevice=config.hmsProjectPush?.installationId;
  const models = new WorkbenchModels(config);
  const directorySecret = randomBytes(32);
  const displayReasoningToken = config.pairingToken && phoneOwnerToken(config,'Bearer '+config.pairingToken);
  const projectChat = chat && ProjectHarnessChat.configured(chat.store,{...process.env,MUSE_HOST:config.host},config.briefing.timeZone,projectPushDevice,models,
    {imageInput:config.imageInput,imageOffload:config.imageOffload},Boolean(phoneApprovals),
    config.pairingToken ? ownerActor(config,'Bearer '+config.pairingToken) : undefined,
    displayReasoningToken ? createHash('sha256').update('sonetto-mobile-display-reasoning-v1\0').update(displayReasoningToken).digest('hex') : undefined);
  const hostOnline = chat ? new HostOnline(chat.store) : undefined;
  const managedPluginMarket = chat && projectChat && config.host==='127.0.0.1' && process.env.SONETTO_DSH_MARKET_CONFIG
    ? new ManagedPluginMarket(chat.store,config.dataDir) : undefined;
  const phoneInstallations = phoneNodes?.installations ?? (chat ? new PhoneInstallations(chat.store) : undefined);
  const projectNotifications = chat && projectChat ? new ProjectNotifications(chat.store) : undefined;
  if (projectChat && process.env.MUSE_PAPERCLIP_ADAPTER_URL)
    teamPoll?.(()=>{ void projectChat.pollTeam()?.catch(()=>console.warn('Paperclip team polling failed')); });
  const hiddenSessions = (store:StateStore,actor?:string) => new Set([
    ...hiddenConnectorSessions(store,actor),...hiddenWindowsProjectSessions(store.db,actor),...hiddenRoleTaskSessions(store.db),
  ]);
  const requireSessionAccess = (store:StateStore,sessionId:string,actor?:string) => {
    assertConnectorSessionVisible(hiddenConnectorSessions(store,actor),sessionId);
    if (hiddenWindowsProjectSessions(store.db,actor).includes(sessionId)) throw new AppError('session_not_found',404);
    if (hiddenRoleTaskSessions(store.db).includes(sessionId)) throw new AppError('session_not_found',404);
  };
  const messageImages = (images:unknown) => {
    if (images===undefined || Array.isArray(images) && images.length===0) return;
    if (!config.imageInput) throw new AppError('images_disabled',403);
    const items=validateImages(images);
    if (items.length) return {home:config.dshHome,items};
  };
  const submitMessage = (conversation: ConversationService, sessionId: string, message: unknown, requestId?: string, quote?: unknown, attachments: readonly string[] = [], scheduling?: unknown, images?: unknown, connectorActor?: string, worktreeScope?:unknown) => {
    requireSessionAccess(conversation.store,sessionId,connectorActor);
    const requestedImages = images !== undefined && !(Array.isArray(images) && images.length === 0);
    if (requestedImages && !config.imageInput) throw new AppError('images_disabled', 403);
    if (projectChat?.sessions.has(sessionId)) {
      const selection=quote===undefined ? undefined : projectSelection(quote);
      if (selection && !connectorActor) throw new AppError('pairing_required',401);
      if (attachments.length) throw new AppError('attachments_unavailable', 422);
      if (worktreeScope!==undefined && !connectorActor) throw new AppError('pairing_required',401);
      return projectChat.chatTurn(projectChat.submit(sessionId,message,requestId,scheduling,messageImages(images),selection,
        worktreeScope===undefined ? undefined : {actor:connectorActor!,executionScopeId:worktreeScope}));
    }
    const controlled = quote===undefined ? projectChat?.sendMainControl(sessionId,message,requestId) : undefined;
    if (controlled) {
      if (attachments.length) throw new AppError('attachments_unavailable', 422);
      return controlled;
    }
    return conversation.send(sessionId,message,requestId,quote,attachments,images,connectorActor);
  };
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      let url: URL;
      try {
        const base = new URL(`http://${request.headers.host || 'localhost'}`);
        if (!['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname) || base.username || base.password) throw new Error();
        const target = request.url || '/';
        if (!target.startsWith('/') || target.startsWith('//')) throw new Error();
        url = new URL(target, base);
        if (url.origin !== base.origin) throw new Error();
        if (request.headers.origin && request.headers.origin !== url.origin) throw new Error();
      } catch { throw new AppError('local_origin_required', 403); }
      const path = url.pathname;
      const method = request.method;
      const connectorActor = ownerActor(config, request.headers.authorization);
      const sessionVisible = (sessionId: string | undefined) => {
        if (chat && sessionId !== undefined) requireSessionAccess(chat.store,sessionId,connectorActor);
      };
      const scopedPath = /^\/v1\/(sessions|turns)\/([0-9a-f-]{36})(?:\/|$)/.exec(path);
      const requireRouteVisibility = () => {
        if (!scopedPath || !chat) return;
        const [, kind, id] = scopedPath;
        // Temporary and missing turns retain their existing route behavior.
        const sessionId = kind === 'sessions' ? id : (chat.store.db.prepare('SELECT sessionId FROM turns WHERE id=?')
          .get(id!) as { sessionId: string } | undefined)?.sessionId;
        sessionVisible(sessionId);
      };
      const body = async (...args: Parameters<typeof readBody>) => {
        const data = await readBody(...args);
        requireRouteVisibility(); // Consent may have changed while the request body was arriving.
        return data;
      };
      const notificationInstallation = approvalNotifications?.authenticate(request.headers.authorization);
      const approvalNotice = /^\/v1\/device\/approval-notifications\/([0-9a-f-]{36})$/.exec(path);
      const projectNotice = /^\/v1\/device\/project-notifications\/([0-9a-f-]{36})$/.exec(path);
      if (path === '/v1/device/approval-push') {
        if (method === 'DELETE' && !notificationInstallation && approvalNotifications?.revoked(request.headers.authorization)) {
          if (url.search || request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0)
            throw new AppError('invalid_hms_approval_registration');
          return json(response, 200, { revoked: true });
        }
        if (!hmsConfig || !approvalNotifications) throw new AppError('not_found', 404);
        if (!notificationInstallation) throw new AppError('approval_notification_credential_required', 401);
        if (url.search) throw new AppError('invalid_hms_approval_registration');
        if (method === 'DELETE') {
          if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0)
            throw new AppError('invalid_hms_approval_registration');
          approvalNotifications.optOut(notificationInstallation.id);
          delivery?.abortApprovalDelivery(notificationInstallation.id);
          return json(response, 200, { revoked: true });
        }
        if (method !== 'GET' && method !== 'PUT' && method !== 'PATCH') throw new AppError('not_found', 404);
        if (!hmsRegistry) throw new AppError(HMS_APPROVAL_REGISTRY_UNAVAILABLE, 503);
        if (method === 'GET') return json(response, 200, hmsRegistry.state(notificationInstallation));
        const data = await body(request, false, 8192);
        const current = approvalNotifications.authenticate(request.headers.authorization);
        if (!current) throw new AppError('approval_notification_credential_required', 401);
        const result = method === 'PUT' ? hmsRegistry.register(current, data) : hmsRegistry.setEnabled(current, data);
        if (!result.enabled) delivery?.abortApprovalDelivery(current.id);
        return json(response, 200, result);
      }
      if (notificationInstallation && !(method === 'GET' && (path === '/v1/sync' || approvalNotice || projectNotice)))
        throw new AppError('pairing_required', 401);
      const sessionContent = /^\/v1\/sessions\/[0-9a-f-]{36}(?:\/(?:history|project-control|archive|deletion|delete))?$/.test(path);
      const turnContent = /^\/v1\/turns\/[0-9a-f-]{36}(?:\/(?:edit|delete|cancel|retry|feedback|fork|rewind(?:\/preview)?))?$/.test(path);
      // Sync also serves the paired phone with redacted content: accept its
      // installation or tool credential, while still rejecting unknown tokens.
      const syncInstallation = (() => {
        if (path !== '/v1/sync' || !phoneInstallations) return false;
        const supplied = /^Bearer ([A-Za-z0-9._~+/=-]{8,256})$/.exec(request.headers.authorization ?? '')?.[1];
        return Boolean(supplied && phoneInstallations.authenticate(supplied));
      })();
      const syncPushInstallation = path === '/v1/sync' && notificationInstallation;
      if (path === '/v1/sync' && request.headers.authorization !== undefined &&
          !validPhoneOwnerToken(config,request.headers.authorization) &&
          !validPhoneToolToken(config.phoneToolToken,request.headers.authorization) && !syncInstallation &&
          !(syncPushInstallation && syncPushInstallation.sessionId === url.searchParams.get('sessionId')))
        throw new AppError('pairing_required',401);
      const messageReceipt = /^\/v1\/sessions\/([0-9a-f-]{36})\/messages\/([^/]+)$/.exec(path);
      const ownerRead = method === 'GET' && (
        /^\/v1\/(?:files|browser-tasks|portability|todos|memory|deliveries|permissions)(?:\/|$)/.test(path) ||
        /^\/v1\/sessions\/[0-9a-f-]{36}\/audit$/.test(path));
      const portabilityWrite = method === 'POST' && ['/v1/restores','/v1/backups','/v1/exports'].includes(path);
      const completionWrite = method === 'POST' && path === '/v1/chat/completions';
      const authorization = request.headers.authorization;
      const localOwnerRoute = path === '/v1/sessions' || sessionContent || turnContent || ownerRead;
      const pairedOnlyRoute = Boolean(messageReceipt && method === 'GET') || portabilityWrite || completionWrite;
      // The unpaired standalone service keeps the local workbench's existing
      // loopback contract. A paired deployment must authenticate these routes.
      if ((authorization !== undefined && (localOwnerRoute || pairedOnlyRoute) ||
          pairedOnlyRoute && config.pairingToken !== undefined) && !validPhoneOwnerToken(config,authorization))
        throw new AppError('pairing_required',401);
      const phoneStatus = phoneNodes && method === 'GET' &&
        /^\/v1\/sessions\/([0-9a-f-]{36})\/turns\/([0-9a-f-]{36})\/phone\/status$/.exec(path);
      if (chat && phoneNodes && phoneStatus) {
        if (!connectorActor) throw new AppError('pairing_required', 401);
        const [, sessionId, turnId] = phoneStatus;
        sessionVisible(sessionId);
        chat.store.session(sessionId!);
        const turn = chat.store.activeTurn(sessionId!);
        if (!turn || turn.id !== turnId || turn.status !== 'running') throw new AppError('phone_context_stale', 409);
        chat.store.permissions.assertTurn(turn.id);
        chat.store.life.assertCurrent(turn.id);
        const installationId = url.searchParams.get('installationId');
        if (url.searchParams.size !== 1 || !installationId ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(installationId)) {
          throw new AppError('invalid_phone_target', 400);
        }
        const state = phoneNodes.transport.status(installationId);
        if (!state) throw new AppError('phone_target_not_found', 404);
        return json(response, 200, { sessionId, turnId, installationId, state });
      }
      requireRouteVisibility();
      if (phoneApprovals && !config.phoneNodeWriteInstallations && path === '/v1/phone/guarded-click' && method === 'POST') {
        if (url.search || !validPhoneToolToken(config.phoneToolToken, request.headers.authorization)) throw new AppError('phone_auth_required', 401);
        const value = await body(request);
        if (request.headers['x-sonetto-approval'] !== undefined ||
            Object.keys(value).some(key => !['runtimeId', 'callId', 'observationId', 'index', 'displayId', 'operation', 'direction', 'text'].includes(key)) ||
            typeof value.runtimeId !== 'string' || value.runtimeId.length > 128 ||
            typeof value.callId !== 'string' || !value.callId || value.callId.length > 512 ||
            typeof value.observationId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.observationId) ||
            !Number.isSafeInteger(value.index) || Number(value.index) < 0 ||
            !Number.isSafeInteger(value.displayId) || Number(value.displayId) <= 0) {
          throw new AppError('invalid_phone_request');
        }
        const kind = value.operation ?? 'click';
        const operation = kind === 'click' && value.direction === undefined && value.text === undefined
          ? { kind: 'click' as const }
          : kind === 'scroll' && (value.direction === 'forward' || value.direction === 'backward') && value.text === undefined
            ? { kind: 'scroll' as const, direction: value.direction as 'forward' | 'backward' }
            : kind === 'text' && validPhoneInputText(value.text) && value.direction === undefined
              ? { kind: 'text' as const, text: value.text }
              : undefined;
        if (!operation) throw new AppError('invalid_phone_request');
        const { runtimeId, callId, observationId } = value;
        return await phoneResponse(response, signal => phoneApprovals.request(runtimeId, callId, observationId,
          Number(value.index), signal, operation, Number(value.displayId)));
      }
      if (phoneApprovals && path === '/v1/phone/display-proposal' && method === 'POST') {
        if (url.search || !validPhoneToolToken(config.phoneToolToken, request.headers.authorization)) throw new AppError('phone_auth_required', 401);
        const value = await body(request);
        const { runtimeId, callId, installationId } = value;
        const fields = ['runtimeId', 'callId', 'action', 'params', ...(config.phoneNodeWriteInstallations ? ['installationId'] : [])];
        if (request.headers['x-sonetto-approval'] !== undefined || Object.keys(value).some(key => !fields.includes(key)) ||
            typeof runtimeId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(runtimeId) ||
            typeof callId !== 'string' || !callId || callId.length > 512) throw new AppError('invalid_phone_request');
        if (config.phoneNodeWriteInstallations) {
          if (typeof installationId !== 'string' || !PHONE_INSTALLATION_ID.test(installationId))
            throw new AppError('invalid_phone_target');
          const display = parseScopedPhoneDisplayCreate(value.action, value.params);
          return await phoneResponse(response, signal => phoneApprovals.requestSelectedDisplay(runtimeId, callId, installationId, display, signal));
        }
        const display = parsePhoneDisplayRequest(value.action, value.params);
        return await phoneResponse(response, signal => phoneApprovals.requestDisplay(runtimeId, callId, display, signal));
      }
      if (phone && path === '/v1/phone/execute' && method === 'POST') {
        if (url.search || !validPhoneToolToken(config.phoneToolToken, request.headers.authorization)) throw new AppError('phone_auth_required', 401);
        const value = await body(request);
        const fields = phoneApprovals ? ['action', 'params', 'timeoutMs', 'runtimeId'] : ['action', 'params', 'timeoutMs'];
        if (Object.keys(value).some(key => !fields.includes(key)) ||
            typeof value.action !== 'string' || !(PHONE_TOOL_READ_ACTIONS as readonly string[]).includes(value.action) ||
            (value.params !== undefined && (!value.params || typeof value.params !== 'object' || Array.isArray(value.params))) ||
            (value.timeoutMs !== undefined && !Number.isSafeInteger(value.timeoutMs)) ||
            (phoneApprovals && (typeof value.runtimeId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.runtimeId))))
          throw new AppError('invalid_phone_request');
        const params = (value.params ?? {}) as Record<string, unknown>;
        const action = value.action;
        const timeout = typeof value.timeoutMs === 'number' ? Math.min(60_000, Math.max(500, value.timeoutMs)) : 20_000;
        return await phoneResponse(response, signal => phoneApprovals
          ? phoneApprovals.read(value.runtimeId as string, action, params, timeout, signal)
          : phone.execute(action, params, timeout, undefined, signal));
      }
      if (await webAsset(path, method, response)) return;
      if (method === 'GET' && path === '/healthz') return json(response, 200, { status: 'ready', provider: config.llm.provider });
      if (method === 'GET' && path === '/v1/timetable/week' && timetable) return json(response,200,await timetable.week());
      const visibleTodos = () => {
        if (!chat) return [];
        const hidden = hiddenSessions(chat.store,connectorActor);
        return chat.store.life.todos().filter((row) => !hidden.has(row.sessionId));
      };
      if (method === 'GET' && ['/v1/agenda/today','/v1/agenda/tomorrow'].includes(path) && timetable && chat && timedReminders) return json(response,200,daySchedule(await timetable.query(path.endsWith('tomorrow')?'tomorrow':'today'),visibleTodos(),timedReminders.list()));
      if (method === 'GET' && path === '/v1/timetable/today' && timetable) return json(response, 200, await timetable.query('today'));
      if (method === 'GET' && path === '/v1/weather/today' && weather) return json(response, 200, await weather.today());
      if (briefings) {
        if (method === 'GET' && path === '/v1/briefings') return json(response, 200, { briefings: briefings.store.briefings() });
        if (method === 'GET' && path === '/v1/briefings/today') return json(response, 200, briefings.today());
        if (method === 'POST' && path === '/v1/briefings/trigger') {
          if (Object.keys(await body(request)).length) throw new AppError('invalid_briefing_trigger');
          const briefing = await briefings.tick();
          return json(response, 200, { status: briefing ? 'ready' : 'not_due', briefing: briefing ?? null });
        }
        const briefing = /^\/v1\/briefings\/([^/]+)$/.exec(path);
        if (method === 'GET' && briefing) return json(response, 200, briefings.get(briefing[1]!));
      }
      if (!chat) throw new AppError('not_found', 404);
      const localBrowserDemo = () => config.pairingToken===undefined && ['127.0.0.1','::1','localhost'].includes(config.host);
      const browserScope = () => {
        const owner=ownerActor(config,authorization);
        if (!localBrowserDemo() && !owner)
          throw new AppError('pairing_required',401);
        return {owner,hidden:hiddenSessions(chat.store,owner)};
      };
      const life = chat.store.life;
      if (completionWrite) {
        const data = await body(request);
        const sessionId = typeof data.sonetto_session_id === 'string' ? data.sonetto_session_id : undefined;
        const completions = openAiCompletions({
          submit: (session, message, key, quote, attachments, images) =>
            submitMessage(chat, session, message, key, quote, attachments ?? [], undefined, images, connectorActor),
          selectedModel: session => {
            sessionVisible(session);
            return chat.selectedModel(session);
          },
          read: id => {
            // This is the original request's session, whose visibility can change during the stream.
            sessionVisible(sessionId);
            const turn = chat.turn(id);
            if (turn.sessionId !== sessionId) throw new AppError('turn_not_found', 404);
            const managed = projectChat?.sessions.has(turn.sessionId) ? projectChat : undefined;
            managed?.refresh(turn.sessionId);
            const projected = managed?.chatTurn(turn) ?? turn;
            const text = ['queued', 'running', 'waiting_approval'].includes(projected.status) ? turn.streamingReply : projected.reply;
            return { status: projected.status, ...(text == null ? {} : { text }), toolActivity: managed?.toolActivity(id) ?? chat.toolActivitySeq(id) };
          },
        }, config.llm.model, config.turnTimeoutMs, config.llm.models);
        return await completions(request, response, data);
      }
      if (projectChat && method==='POST' && path==='/v1/harness/projects') {
        projectChat.authorize('Vertin',request.headers.authorization);
        const data=await body(request);
        return json(response,200,await projectChat.createProject(data.project,data.agentPreset,data.templateId));
      }
      if (projectChat && path==='/v1/workbench/windows-projects/v1' && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_windows_project_registration');
        if (method==='GET') return json(response,200,{version:1});
        const workerAuthorization=request.headers['x-sonetto-worker-authorization'];
        projectChat.authorize('Vertin',typeof workerAuthorization==='string' ? workerAuthorization : undefined);
        return json(response,200,projectChat.registerWindowsProject(connectorActor,
          windowsProjectRegistration(await body(request,false,8192))));
      }
      if (projectChat && method==='POST' && path==='/v1/workbench/windows-projects/v1/move') {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_windows_project_move');
        const workerAuthorization=request.headers['x-sonetto-worker-authorization'];
        projectChat.authorize('Vertin',typeof workerAuthorization==='string' ? workerAuthorization : undefined);
        return json(response,200,projectChat.moveWindowsProject(connectorActor,
          windowsProjectMove(await body(request,false,8192))));
      }
      const marketRoute=/^\/v1\/workbench\/windows-plugin-market\/v1\/([0-9a-f-]{36})\/(capabilities|overview|entry|change|receipt)$/.exec(path);
      if (marketRoute) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (!managedPluginMarket) throw new AppError('not_found',404);
        const operation=marketRoute[2] as 'capabilities'|'overview'|'entry'|'change'|'receipt';
        if (url.search || method!==(operation==='capabilities'?'GET':'POST')) throw new AppError('market_invalid_params');
        return json(response,200,await managedPluginMarket.request(connectorActor,marketRoute[1]!,operation,
          operation==='capabilities' ? {} : await body(request,false,8192)));
      }
      const maintenance = /^\/v1\/harness\/(Sonetto|Vertin)\/maintenance$/.exec(path);
      if (projectChat && maintenance && method==='POST') {
        const role=projectChat.authorizeMaintenance(maintenance[1]!,request.headers.authorization);
        return json(response,200,projectChat.maintenance(role,await body(request)));
      }
      const roleEvent=/^\/v1\/harness\/Vertin\/([0-9a-f-]{36})\/role-event\/v1$/.exec(path);
      if (roleEvent && projectChat && method==='POST') {
        projectChat.authorize('Vertin',request.headers.authorization);
        if (url.search) throw new AppError('invalid_project_role_task');
        const data=await body(request,false,16*1024);
        if (Object.keys(data).some(key=>!['worker','attemptId','nativeSessionId','kind','result','index','sha256','proposals','roleNoProjectEpoch'].includes(key)))
          throw new AppError('invalid_project_role_task');
        return json(response,200,projectChat.roleTaskEvent(roleEvent[1]!,data,request.headers['x-sonetto-no-project-worker']));
      }
      const worker = /^\/v1\/harness\/(Sonetto|Vertin)\/(claim|presence|resources|managed-projects|[0-9a-f-]{36})(\/checkpoint|\/feedback|\/action|\/image|\/phone|\/exit-receipt|\/compact-exit|\/compact-status)?$/.exec(path);
      if (projectChat && worker && method==='POST') {
        const role=projectChat.authorize(worker[1]!,request.headers.authorization);
        if (worker[3] && !/^[0-9a-f-]{36}$/.test(worker[2]!)) throw new AppError('not_found',404);
        const event = !worker[3] && /^[0-9a-f-]{36}$/.test(worker[2]!);
        const {managedWorktree,...data}=await body(request,false,worker[3]==='/checkpoint' ? 5*1024*1024 :
          event ? 256*1024 : worker[3]==='/action' ? 64*1024 : undefined);
        if (/^[0-9a-f-]{36}$/.test(worker[2]!)) {
          projectChat.assertWorktreeWorkerEvent(role,worker[2]!,managedWorktree,event &&
            ['heartbeat','progress','activity','completed','failed'].includes(String(data.kind)));
        } else if (managedWorktree!==undefined && worker[2]!=='claim') throw new AppError('worker_binding',403);
        if (worker[3]==='/compact-exit') {
          if (role!=='Vertin' || url.search) throw new AppError('worker_binding',403);
          return json(response,200,projectChat.compactWorkerExit(messageRequestId(worker[2]),data));
        }
        if (worker[3]==='/compact-status') {
          if (role!=='Vertin' || url.search || Object.keys(data).some(key=>!['worker','launchNonce'].includes(key)))
            throw new AppError('worker_binding',403);
          return json(response,200,projectChat.compactWorkerStatus(messageRequestId(worker[2]),data));
        }
        if (worker[3]==='/exit-receipt') {
          if (role!=='Vertin') throw new AppError('worker_binding',403);
          if (url.search || Object.keys(data).some(key=>!['worker','sessionId','launchNonce','generation','proofVersion','nativeLineage'].includes(key)))
            throw new AppError('invalid_queue_exit_receipt');
          return json(response,200,projectChat.queueWorkerExit(worker[2]!,data));
        }
        if (worker[3]==='/phone') {
          if (!phoneApprovals) throw new AppError('not_found',404);
          if (url.search || request.headers['x-sonetto-approval'] !== undefined) throw new AppError('invalid_phone_request');
          return await phoneResponse(response,signal=>phoneApprovals.project(
            ()=>projectChat.phoneOwner(role,worker[2]!,data.worker),data,signal));
        }
        if (worker[3]==='/feedback') return json(response,200,projectChat.reportFeedback(role,worker[2]!,data));
        if (worker[3]==='/action') return json(response,200,await projectChat.projectAction(role,worker[2]!,data));
        if (worker[3]==='/image') return json(response,200,projectChat.jobImage(role,worker[2]!,data,config.dshHome));
        if (worker[3]==='/checkpoint' && data.kind!=='checkpoint') throw new AppError('invalid_worker_event');
        if (worker[2] === 'presence') return json(response, 200, projectChat.reportPresence(role,data.project,data.phoneReady,data.startup));
        if (worker[2] === 'resources') return json(response, 200, projectChat.reportResources(role,data.foreground));
        if (worker[2] === 'managed-projects') return json(response,200,projectChat.managedProjectsForWorker(role));
        if (worker[2]!=='claim') return json(response,200,projectChat.update(role,worker[2]!,data));
        const claim=projectChat.claim(role,data.project,data.worker,data.generation,data.affinity,data.portable,data.desktop,data.managesWorkspaces,data.fileRewind,data.queueStopProofVersion,data.compactionVersion,data.compactionModel,data.compactionReasoning,data.workerCopy,data.queueCompactionVersion,data.roleRuntimeVersion,data.roleExperienceVersion,data.roleWorkflowVersion,data.subagentStopVersion,data.teamWorkVersion,
          {version:data.roleNoProjectVersion,proof:request.headers['x-sonetto-no-project-worker'],experienceVersion:data.roleNoProjectExperienceVersion},managedWorktree);
        const marketProfileId=managedWorktree===undefined && role==='Vertin' && !data.desktop && (claim.job || claim.compact) &&
          await managedPluginMarket?.workerProfile(data.project);
        return json(response,200,{...claim,...(marketProfileId ? {marketProfileId} : {})});
      }
      if (method === 'GET' && approvalNotice && approvalNotifications)
        return json(response, 200, approvalNotifications.read(approvalNotice[1]!, request.headers.authorization,
          operationId => Boolean(phoneApprovals?.preview(operationId))));
      if (method==='GET' && projectNotice && projectNotifications)
        return json(response,200,projectNotifications.read(projectNotice[1]!,request.headers.authorization));
      const strict = (value: Record<string, unknown>, keys: string[]) => { if (Object.keys(value).some((key) => !keys.includes(key))) throw new AppError('invalid_life_input'); return value; };
      if (method === 'GET' && path === '/v1/permissions') return json(response, 200, { permissions: chat.store.permissions.list(), audit: chat.store.permissions.audit() });
      const permission = /^\/v1\/permissions\/([a-z_:_-]+)$/.exec(path);
      if (method === 'POST' && permission) {
        if ((isTeamCatalogScope(permission[1]!) && !connectorActor) ||
            (authorization !== undefined && !validPhoneOwnerToken(config, authorization)))
          throw new AppError('pairing_required', 401);
        const result = chat.store.permissions.change(permission[1]!, await body(request));
        if (result.scope === 'site:browser-demo') browsers?.sweep();
        return json(response, 200, result);
      }
      const nativeTurnAction = /^\/v1\/turns\/([0-9a-f-]{36})\/(retry|feedback|fork)$/.exec(path);
      if (method==='POST' && nativeTurnAction && projectChat) {
        const [,id,verb]=nativeTurnAction;
        const source=chat.store.turn(id!);
        if (config.pairingToken && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const allowed=verb==='feedback' ? ['sessionId','feedback'] : ['sessionId','requestId'];
        const data=strict(await body(request),allowed);
        if (data.sessionId!==undefined && (typeof data.sessionId!=='string' || !/^[0-9a-f-]{36}$/.test(data.sessionId)))
          throw new AppError('invalid_session');
        const session=typeof data.sessionId==='string' ? data.sessionId : source.sessionId;
        if (session!==source.sessionId || !projectChat.sessions.has(session)) throw new AppError('not_found',404);
        if (verb==='feedback') {
          if (!('feedback' in data) || (data.feedback!==null && data.feedback!=='like' && data.feedback!=='dislike'))
            throw new AppError('invalid_turn_feedback');
          return json(response,200,projectChat.setTurnFeedback(session,id!,data.feedback));
        }
        const requestId=messageRequestId(data.requestId);
        if (verb==='retry') {
          const receipt=projectChat.retryTurn(session,id!,requestId);
          return json(response,receipt.replayed?200:202,receipt);
        }
        const result=projectChat.forkConversation(session,id!,requestId);
        return json(response,result.replayed?200:201,result);
      }
      const turnEdit = /^\/v1\/turns\/([0-9a-f-]{36})\/(edit|delete)$/.exec(path);
      if (method==='POST' && turnEdit && (sync || projectChat)) {
        const id=turnEdit[1]!;
        const remove=turnEdit[2]==='delete';
        const data=await body(request);
        // A versioned correction is used by existing sync clients, including in project sessions.
        if (!remove && projectChat && ('requestId' in data || 'text' in data)) {
          if (config.pairingToken && !validPhoneOwnerToken(config,request.headers.authorization))
            throw new AppError('pairing_required',401);
          strict(data,['sessionId','requestId','text']);
          const session=chat.store.turn(id).sessionId;
          if (data.sessionId!==undefined && (typeof data.sessionId!=='string' || !/^[0-9a-f-]{36}$/.test(data.sessionId)))
            throw new AppError('invalid_session');
          if ((data.sessionId!==undefined && data.sessionId!==session) || !projectChat.sessions.has(session))
            throw new AppError('not_found',404);
          if (typeof data.text!=='string') throw new AppError('invalid_message');
          const result=projectChat.editTurnHistory(session,id,messageRequestId(data.requestId),data.text);
          return json(response,result.replayed?200:202,result);
        }
        if (sync) {
          if (projectChat?.isUnsettledInput(id)) throw new AppError('message_stale',409);
          return json(response,200,sync.editTurn(id,data,remove));
        }
      }
      if (sync) {
        const inherited = /^\/v1\/sessions\/([0-9a-f-]{36})\/inherited-history$/.exec(path);
        if (method === 'GET' && inherited) {
          if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('unauthorized', 401);
          return json(response, 200, sync.inheritedHistory(inherited[1]!, url.searchParams.get('before'), historyLimit(url.searchParams.get('limit')), url.searchParams.get('revision'), projectChat));
        }
        if (method === 'GET' && path === '/v1/sync') {
          const sessionId = shortText(url.searchParams.get('sessionId')), cursor = url.searchParams.get('cursor');
          sessionVisible(sessionId);
          projectChat?.refresh(sessionId);
          return json(response, 200, sync.readForHttp(sessionId, cursor, request.headers['x-sonetto-sync'], historyLimit(url.searchParams.get('limit')), projectChat,
            connectorActor !== undefined, connectorActor, url.searchParams.get('displayReasoning')==='1',
            url.searchParams.get('browserHandoff')==='1' ? browsers : undefined));
        }
        const displayReasoning = /^\/v1\/sessions\/([0-9a-f-]{36})\/turns\/([0-9a-f-]{36})\/display-reasoning$/.exec(path);
        if (method === 'GET' && displayReasoning) {
          if (!connectorActor) throw new AppError('pairing_required',401);
          const [,sessionId,turnId]=displayReasoning;
          sessionVisible(sessionId);
          if (!projectChat) throw new AppError('display_reasoning_not_found',404);
          projectChat.refresh(sessionId!);
          return json(response,200,projectChat.completedDisplayReasoning(sessionId!,turnId!));
        }
        const history = /^\/v1\/sessions\/([0-9a-f-]{36})\/history$/.exec(path);
        if (method === 'GET' && history) return json(response, 200, sync.history(history[1]!, url.searchParams.get('before'), historyLimit(url.searchParams.get('limit')), projectChat,
          validPhoneOwnerToken(config, request.headers.authorization), connectorActor !== undefined && url.searchParams.get('displayReasoning') === '1'));
      }
      if (files) {
        if (method === 'GET' && path === '/v1/files') {
          const id = url.searchParams.get('sessionId') ?? undefined;
          sessionVisible(id);
          const hidden = hiddenSessions(chat.store,connectorActor);
          return json(response, 200, { files: files.list(id, url.searchParams.get('taskId') ?? undefined).filter((row) => !hidden.has(row.sessionId)) });
        }
        if (method === 'POST' && path === '/v1/files/samples') {
          const value = await body(request);
          if (typeof value.sessionId === 'string') sessionVisible(value.sessionId.trim());
          return json(response, 201, { files: files.samples(value) });
        }
        if (method === 'POST' && path === '/v1/files/uploads' && !url.search) {
          if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('unauthorized', 401);
          const value = await body(request);
          if (Object.keys(value).some(key => !['sessionId', 'name', 'contentBase64'].includes(key)) || typeof value.sessionId !== 'string' || typeof value.name !== 'string' || typeof value.contentBase64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.contentBase64)) throw new AppError('invalid_upload');
          return json(response, 201, files.add({ sessionId: shortText(value.sessionId), name: shortText(value.name), bytes: Buffer.from(value.contentBase64, 'base64') }));
        }
        const turnAttachments = /^\/v1\/sessions\/([0-9a-f-]{36})\/turns\/([0-9a-f-]{36})\/attachments$/.exec(path);
        if (turnAttachments) {
          if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('pairing_required', 401);
          const [, sessionId, turnId] = turnAttachments;
          if (method === 'GET' && !url.search) return json(response, 200, { attachments: files.messageAttachments(sessionId!, turnId!) });
          if (method === 'POST' && !url.search) {
            const value = strict(await body(request), ['fileId']);
            if (typeof value.fileId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.fileId)) throw new AppError('invalid_attachment');
            return json(response, 200, { attachment: files.linkMessageAttachment(sessionId!, turnId!, value.fileId) });
          }
        }
        const sessionAttachments = /^\/v1\/sessions\/([0-9a-f-]{36})\/attachments$/.exec(path);
        if (method === 'GET' && sessionAttachments && !url.search) {
          if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('pairing_required', 401);
          return json(response, 200, { attachments: files.messageAttachments(sessionAttachments[1]!) });
        }
        if (method === 'POST' && path === '/v1/files') {
          const value = strict(await body(request), ['sessionId', 'turnId', 'name', 'contentBase64', 'synthetic']);
          if (value.synthetic !== true || typeof value.contentBase64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.contentBase64)) throw new AppError('synthetic_data_required');
          const sessionId = shortText(value.sessionId);
          sessionVisible(sessionId);
          return json(response, 201, files.add({ sessionId, name: shortText(value.name), bytes: Buffer.from(value.contentBase64, 'base64'), ...(value.turnId ? { turnId: shortText(value.turnId) } : {}) }));
        }
        const file = /^\/v1\/files\/([0-9a-f-]{36})\/(preview|content|download)$/.exec(path);
        if (method === 'GET' && file) {
          const id = file[1]!, version = url.searchParams.get('version');
          sessionVisible((chat.store.db.prepare('SELECT sessionId FROM delivered_files WHERE id=?').get(id) as { sessionId: string } | undefined)?.sessionId);
          if (file[2] === 'preview') return json(response, 200, files.preview(id, version));
          const content = files.get(id, version), inline = file[2] === 'content' && ['pdf', 'png', 'jpeg'].includes(content.row.kind);
          response.statusCode = 200; response.setHeader('Content-Type', inline ? content.mime : 'application/octet-stream'); response.setHeader('Cache-Control', 'no-store'); response.setHeader('X-Content-Type-Options', 'nosniff');
          response.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="muse-file.${content.row.name.split('.').at(-1)}"; filename*=UTF-8''${encodeURIComponent(content.row.name)}`);
          response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'self'"); response.setHeader('Referrer-Policy', 'no-referrer'); response.end(content.bytes); return;
        }
        const capture = /^\/v1\/development-tasks\/([0-9a-f-]{36})\/files$/.exec(path);
        if (method === 'POST' && capture) {
          const value = strict(await body(request), ['version', 'targetRevision']);
          return json(response, 200, { files: await files.captureTask(capture[1]!, shortText(value.version), shortText(value.targetRevision)) });
        }
      }
      if (portability) {
        if (method === 'GET' && path === '/v1/portability') {
          portability.assertWindowsProjectBackupScope(connectorActor);
          return json(response,200,{archives:portability.list(),restores:portability.receipts(),backupIssue:portability.backupIssue()});
        }
        if (method === 'POST' && path === '/v1/exports') return json(response, 201, portability.export(await body(request)));
        if (method === 'POST' && path === '/v1/backups') { strict(await body(request), []); return json(response, 201, portability.backup()); }
        if (method === 'POST' && path === '/v1/restores') return json(response, 201, portability.restore(await body(request)));
        const archive = /^\/v1\/archives\/([0-9a-f-]{36})\/download$/.exec(path);
        if (method === 'GET' && archive) {
          portability.assertWindowsProjectBackupScope(connectorActor);
          const content = portability.download(archive[1]!, url.searchParams.get('version'));
          response.statusCode = 200; response.setHeader('Content-Type', 'application/zip'); response.setHeader('Cache-Control', 'no-store'); response.setHeader('X-Content-Type-Options', 'nosniff');
          response.setHeader('Content-Disposition', `attachment; filename="${content.name}"`); response.end(content.bytes); return;
        }
      }
      if (development) {
        if (method === 'GET' && path === '/v1/development-tasks') return json(response, 200, { capabilities: development.capabilities(), tasks: development.list().map((row) => development.detail(row.id)) });
        if (method === 'POST' && path === '/v1/development-tasks') return json(response, 201, development.create(await body(request)));
        if (method === 'POST' && path === '/v1/development-tasks/existing-demo') return json(response, 201, await development.seedExisting(await body(request)));
        if (method === 'POST' && path === '/v1/development-tasks/adopt') return json(response, 201, await development.adopt(await body(request)));
        const wake = /^\/v1\/development-tasks\/([0-9a-f-]{36})\/wake-rules(?:\/([0-9a-f-]{36}))?$/.exec(path);
        if (wake) {
          const [, id, rule] = wake;
          if (method === 'GET' && !rule) return json(response, 200, development.wakeDetail(id!));
          if (method === 'POST' && !rule) return json(response, 201, development.createWake(id!, await body(request)));
          if (method === 'POST' && rule) return json(response, 200, development.changeWake(id!, rule, await body(request)));
        }
        const action = /^\/v1\/development-tasks\/([0-9a-f-]{36})(?:\/(instructions|decision|prepare-trial|target|stop|recover|trial|page-file|download|deploy))?$/.exec(path);
        if (action) {
          const id = action[1]!, operation = action[2];
          if (method === 'GET' && !operation) return json(response, 200, development.detail(id));
          if (method === 'GET' && ['trial', 'page-file', 'download'].includes(operation!)) {
            const file = await development.deliveredFile(id, url.searchParams.get('version'), url.searchParams.get('targetRevision'), operation === 'download');
            response.statusCode = 200;
            response.setHeader('Content-Type', file.mime); response.setHeader('Cache-Control', 'no-store'); response.setHeader('X-Content-Type-Options', 'nosniff');
            response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
            response.setHeader('Referrer-Policy', 'no-referrer');
            if (operation !== 'trial') response.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
            response.end(file.content); return;
          }
          if (method === 'POST' && operation) {
            const value = await body(request);
            switch (operation) {
              case 'instructions': return json(response, 202, development.instruct(id, value));
              case 'decision': return json(response, 200, await development.decide(id, value));
              case 'prepare-trial': {
                const trial = await development.prepareTrial(id, value);
                await files?.captureTask(id, trial.version, trial.targetRevision);
                return json(response, 200, trial);
              }
              case 'target': return json(response, 200, development.changeTarget(id, value));
              case 'stop': return json(response, 200, await development.stop(id, value));
              case 'recover': strict(value, []); return json(response, 200, await development.recover(id));
              case 'deploy': await development.deploy({ taskId: id, version: String(value.version ?? ''), targetRevision: String(value.targetRevision ?? '') });
            }
          }
        }
      }
      if (monitors) {
        if (method === 'GET' && path === '/v1/monitors') return json(response, 200, { sources: monitors.sources(), subscriptions: monitors.list(), proposals: monitors.proposals(), hits: monitors.hits() });
        if (method === 'POST' && path === '/v1/monitor-proposals') return json(response, 201, monitors.propose(await body(request)));
        const agreeMonitor = /^\/v1\/monitor-proposals\/([0-9a-f-]{36})\/agree$/.exec(path);
        if (method === 'POST' && agreeMonitor) return json(response, 200, monitors.agree(agreeMonitor[1]!, await body(request)));
        const monitorAction = /^\/v1\/monitors\/([0-9a-f-]{36})\/(check|cancel)$/.exec(path);
        if (method === 'POST' && monitorAction) {
          const value = await body(request);
          if (monitorAction[2] === 'cancel') return json(response, 200, monitors.cancel(monitorAction[1]!, value));
          strict(value, []); return json(response, 200, await monitors.check(monitorAction[1]!));
        }
      }
      if (browsers) {
        browsers.sweep();
        const realBrowserResponse = async (status: number, action: (signal: AbortSignal) => Promise<unknown>) => {
          const connection = new AbortController();
          const disconnected = () => { if (!response.writableEnded) connection.abort(); };
          response.once('close', disconnected);
          if (response.destroyed) connection.abort();
          try {
            const result = await action(connection.signal);
            if (!response.destroyed) return json(response, status, result);
          } catch (error) {
            if (!connection.signal.aborted) throw error;
          } finally { response.off('close', disconnected); }
        };
        if (method === 'GET' && path === '/v1/browser-operations') {
          return json(response, 200, { capabilities: browserCapabilities() });
        }
        const browserOperation = /^\/v1\/sessions\/([0-9a-f-]{36})\/browser-operations$/.exec(path);
        if (method === 'POST' && browserOperation) {
          const connection = new AbortController();
          const disconnected = () => { if (!response.writableEnded) connection.abort(); };
          response.once('close', disconnected);
          try {
            const value = await body(request, true);
            const reply = await browsers.catalog(browserOperation[1]!, value, connection.signal);
            if (!response.destroyed) return json(response, 200, reply);
            return;
          } catch (error) {
            if (connection.signal.aborted) return;
            throw error;
          } finally {
            response.removeListener('close', disconnected);
          }
        }
        if (method === 'GET' && path === '/v1/browser-tasks') {
          const scope = browserScope();
          const ownerStreamVersion = scope.owner ? browsers.ownerStreamVersion : undefined;
          return json(response, 200, { tasks: browsers.list(scope), ...(ownerStreamVersion ? { ownerStreamVersion } : {}) });
        }
        if (method === 'POST' && path === '/v1/browser-tasks') {
          browserScope();
          const value=await body(request), scope=browserScope();
          if (typeof value.sessionId !== 'string' || scope.hidden.has(value.sessionId) || chat.store.session(value.sessionId).archived)
            throw new AppError('session_not_found',404);
          if (value.decision === 'open_real') {
            if (!scope.owner) throw new AppError('pairing_required', 401);
            return await realBrowserResponse(201, (signal) => browsers.openOrdinary(value, browserScope, signal));
          }
          const task = browsers.create(value,null,scope.owner); return json(response, 201, browsers.needUser(task.id, task.version));
        }
        const browserAction = /^\/v1\/browser-tasks\/([0-9a-f-]{36})\/(acquire|frame|input|disconnect|hand-back|simulate|cancel)$/.exec(path);
        if (method === 'POST' && browserAction) {
          const id=browserAction[1]!;
          const authorize=()=>{
            const [task] = browsers.list(browserScope(),id);
            if (!task) throw new AppError('browser_task_not_found',404);
            return task;
          };
          authorize();
          const value=await body(request), task=authorize();
          if (!task.synthetic) {
            return await realBrowserResponse(200, (signal) => browsers.ordinaryAction(id, browserAction[2] as BrowserOwnerAction, value, authorize, signal));
          }
          switch (browserAction[2]) {
            case 'acquire': return json(response, 200, await browsers.acquire(id, value, authorize));
            case 'frame': return json(response, 200, browsers.frame(id, value));
            case 'input': return json(response, 200, browsers.input(id, value));
            case 'disconnect': return json(response, 200, browsers.disconnect(id, value));
            case 'hand-back': return json(response, 200, await browsers.handBack(id, value, authorize));
            case 'simulate': return json(response, 200, browsers.simulate(id, value));
            case 'cancel': return json(response, 200, browsers.cancel(id, value));
          }
        }
      }
      if (timedReminders) {
        if (method === 'GET' && path === '/v1/timed-reminders') return json(response, 200, {reminders:timedReminders.list(),timeZone:timedReminders.timeZone});
        if (method === 'POST' && path === '/v1/timed-reminders') return json(response, 201, timedReminders.create(await body(request)));
        const timed = /^\/v1\/timed-reminders\/([0-9a-f-]{36})$/.exec(path);
        if (method === 'POST' && timed) return json(response, 200, timedReminders.change(timed[1]!,await body(request)));
      }
      if(chat && method === 'GET') { const detail=/^\/v1\/deliveries\/([0-9a-f-]{36})$/.exec(path); if(detail) return json(response,200,chat.store.delivery.detail(detail[1]!,url.searchParams.get('sessionId')||'')); }
      if (reminders) {
        if (method === 'POST' && path === '/v1/timetable/imports/xls') return json(response,200,await extractXls(await body(request)));
        if (method === 'POST' && path === '/v1/timetable/imports/preview') return json(response, 201, reminders.imports.preview(await body(request)));
        if (method === 'GET' && path === '/v1/timetable/imports') return json(response, 200, reminders.imports.versions());
        const imported = /^\/v1\/timetable\/imports\/([0-9a-f-]{36})(\/confirm)?$/.exec(path);
        if (method === 'GET' && imported && !imported[2]) return json(response, 200, reminders.imports.get(imported[1]!));
        if (method === 'POST' && imported?.[2]) return json(response, 200, reminders.imports.confirm(imported[1]!, await body(request)));
        if (method === 'GET' && path === '/v1/reminders') return json(response, 200, { reminders: reminders.reminders(), proposals: reminders.proposals() });
        if (method === 'POST' && path === '/v1/reminder-proposals') return json(response, 201, reminders.propose(await body(request)));
        const agreement = /^\/v1\/reminder-proposals\/([0-9a-f-]{36})\/agree$/.exec(path);
        if (method === 'POST' && agreement) return json(response, 200, reminders.agree(agreement[1]!, await body(request)));
        if (method === 'GET' && path === '/v1/device/rules') return json(response, 200, reminders.rules(url.searchParams.get('deviceId')));
        if (method === 'POST' && path === '/v1/device/events') return json(response, 200, reminders.report(await body(request)));
        if (method === 'GET' && path === '/v1/quiet') return json(response, 200, chat.store.delivery.quiet());
        if (method === 'POST' && path === '/v1/quiet') return json(response, 200, chat.store.delivery.setQuiet(await body(request)));
        if (method === 'GET' && path === '/v1/deliveries') return json(response, 200, { deliveries: chat.store.delivery.records(url.searchParams.get('sessionId') ?? undefined) });
        if (method === 'GET' && path === '/v1/device/inbox') return json(response, 200, { inbox: chat.store.delivery.inbox(shortText(url.searchParams.get('deviceId'))) });
        const ack = /^\/v1\/deliveries\/([0-9a-f-]{36})\/ack$/.exec(path);
        if (method === 'POST' && ack) return json(response, 200, chat.store.delivery.acknowledge(ack[1]!, await body(request)));
        if (method === 'POST' && path === '/v1/deliveries/dispatch' && delivery) {
          strict(await body(request), []); await delivery.tick(); return json(response, 200, { dispatched: true });
        }
      }
      if (method === 'GET' && path === '/v1/todos') {
        const id = url.searchParams.get('sessionId');
        if (!id) return json(response, 200, { todos: visibleTodos() });
        sessionVisible(id);
        return json(response, 200, { todos: life.todos(id) });
      }
      if (method === 'POST' && path === '/v1/todos') {
        const data = strict(await body(request), ['sessionId', 'title', 'dueDate', 'requestKey']);
        const sessionId = shortText(data.sessionId);
        sessionVisible(sessionId);
        return json(response, 201, life.addTodo({ sessionId, title: data.title, dueDate: data.dueDate, requestKey: data.requestKey }));
      }
      const todo = /^\/v1\/todos\/([0-9a-f-]{36})\/(complete|cancel)$/.exec(path);
      if (method === 'POST' && todo) {
        const data = strict(await body(request), ['version']);
        sessionVisible(life.todo(todo[1]!).sessionId);
        return json(response, 200, life.setTodo(todo[1]!, todo[2] === 'complete' ? 'completed' : 'cancelled', shortText(data.version)));
      }
      const todoEdit = /^\/v1\/todos\/([0-9a-f-]{36})\/(edit|delete)$/.exec(path);
      if (method === 'POST' && todoEdit) {
        const value = strict(await body(request), todoEdit[2] === 'edit' ? ['version', 'title', 'dueDate'] : ['version', 'decision']);
        sessionVisible(life.todo(todoEdit[1]!).sessionId);
        if (todoEdit[2] === 'edit') return json(response, 200, life.editTodo(todoEdit[1]!, { version: shortText(value.version), title: value.title, dueDate: value.dueDate }));
        if (value.decision !== 'delete_todo') throw new AppError('explicit_deletion_required', 409);
        life.deleteTodo(todoEdit[1]!, shortText(value.version)); return json(response, 200, { deleted: true });
      }
      if (method === 'GET' && path === '/v1/todo-proposals') {
        const sessionId = shortText(url.searchParams.get('sessionId'));
        sessionVisible(sessionId);
        return json(response, 200, { proposals: life.proposals(sessionId) });
      }
      if (method === 'POST' && path === '/v1/todo-proposals') {
        const data = strict(await body(request), ['sessionId', 'title', 'dueDate', 'sourceKey', 'sourceTurnId']);
        const sessionId = shortText(data.sessionId);
        sessionVisible(sessionId);
        return json(response, 201, life.propose({ sessionId, title: data.title, dueDate: data.dueDate, sourceKey: data.sourceKey,
          ...(data.sourceTurnId === undefined ? {} : { sourceTurnId: shortText(data.sourceTurnId) }) }));
      }
      const agree = /^\/v1\/todo-proposals\/([0-9a-f-]{36})\/agree$/.exec(path);
      if (method === 'POST' && agree) {
        const data = strict(await body(request), ['sessionId', 'version', 'decision']);
        if (data.decision !== 'agree') throw new AppError('explicit_agreement_required', 409);
        const sessionId = shortText(data.sessionId);
        sessionVisible(sessionId);
        return json(response, 200, life.agree(agree[1]!, sessionId, shortText(data.version)));
      }
      if (method === 'GET' && path === '/v1/memory') return json(response, 200, life.memoryView(hiddenSessions(chat.store,connectorActor)));
      if (method === 'POST' && path === '/v1/memory') {
        const data = strict(await body(request), ['sessionId', 'key', 'value', 'expectedVersion', 'expiresAt']);
        if (data.expectedVersion !== null && typeof data.expectedVersion !== 'string') throw new AppError('memory_version_required', 409);
        return json(response, 200, life.writeMemory({ sessionId: shortText(data.sessionId), key: data.key, value: data.value,
          expectedVersion: data.expectedVersion as string | null, ...(data.expiresAt === undefined ? {} : { expiresAt: data.expiresAt as number | null }) }));
      }
      if (method === 'POST' && path === '/v1/memory/forget') {
        const data = strict(await body(request), ['sessionId', 'key', 'version']);
        chat.store.session(shortText(data.sessionId));
        const fact = life.forget(shortText(data.key,80),shortText(data.version),hiddenSessions(chat.store,connectorActor));
        return json(response, 200, { key: fact.key, version: fact.version, revision: fact.revision,
          scope: '有效记忆与后续检索已停止；旧聊天和历史备份需另行处理，普通导出会隐藏旧事实。' });
      }
      if (method === 'GET' && path === '/v1/history/search') return json(response, 200, { sources: life.search(url.searchParams.get('q'), undefined, connectorActor) });
      if (method === 'GET' && ['/v1/export/ordinary', '/v1/backup/ordinary'].includes(path)) return json(response, 200, life.ordinarySnapshot(url.searchParams.get('sessionId') ?? undefined));
      if (method === 'GET' && path === '/v1/pending') {
        const browserItems=browsers && {list:()=> !localBrowserDemo() && !connectorActor
          ? [] : browsers.list(browserScope())};
        const pending=pendingItems(chat, briefings, monitors, browserItems, development, validPhoneOwnerToken(config, request.headers.authorization));
        const skills=(projectChat?.pendingSkillApprovals() ?? []).map(approval=>({
          id:'approval:'+approval.id,kind:'skill',title:'Skill 候选待决定',approval,
        }));
        return json(response,200,{items:[...pending.items,...skills],count:pending.count+skills.length});
      }
      if (hostOnline && (path === '/v1/hosts/online' || /^\/v1\/hosts\/online\/[0-9a-f-]{36}$/.test(path))) {
        if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('pairing_required', 401);
        const hostReceipt = /^\/v1\/hosts\/online\/([0-9a-f-]{36})$/.exec(path);
        if (hostReceipt && method === 'GET') return json(response, 200, { receipt: hostOnline.read(hostReceipt[1]!) });
        if (path === '/v1/hosts/online' && method === 'POST') {
          const { replayed, ...receipt } = hostOnline.record(await body(request));
          return json(response, 200, { receipt, replayed });
        }
        if (path === '/v1/hosts/online' && method === 'GET') {
          const host = url.searchParams.get('host');
          const onlineAt = url.searchParams.get('onlineAt');
          if (!host || url.searchParams.getAll('host').length !== 1 || url.searchParams.getAll('onlineAt').length > 1)
            throw new AppError('invalid_host_online');
          return json(response, 200, { receipt: hostOnline.lookup(host,onlineAt) });
        }
      }
      if (projectChat && method === 'GET' && path === '/v1/usage/daily') {
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config, request.headers.authorization))
          throw new AppError('pairing_required', 401);
        return json(response, 200, projectChat.dailyUsage({
          date: url.searchParams.get('date'), from: url.searchParams.get('from'), to: url.searchParams.get('to') }));
      }
      const sessionUsage = /^\/v1\/sessions\/([0-9a-f-]{36})\/usage$/.exec(path);
      if (projectChat && method === 'GET' && sessionUsage) {
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config, request.headers.authorization))
          throw new AppError('pairing_required', 401);
        return json(response, 200, projectChat.sessionUsage(sessionUsage[1]!));
      }
      if (method === 'GET' && path === '/v1/sessions') {
        const { searchParams } = url;
        if (!searchParams.has('directory')) return json(response, 200, {
          sessions: chat.sessions(undefined,hiddenSessions(chat.store,connectorActor)).map(row=>projectChat?.chatSummary(row) ?? row),
        });
        const standalone = !config.pairingToken && authorization === undefined;
        if (!connectorActor && !standalone) throw new AppError('pairing_required', 401);
        const mode = searchParams.get('directory');
        const cursor = searchParams.get('cursor');
        const limit = searchParams.get('limit') ?? '100';
        if ((mode !== '1' && mode !== 'activity') || !/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 200 ||
            (mode === 'activity' && cursor !== null) ||
            [...searchParams.keys()].some(key => !['directory', 'cursor', 'limit'].includes(key) || searchParams.getAll(key).length !== 1))
          throw new AppError('invalid_session_directory', 400);
        const result = chat.store.atomic(() => {
          const size = Number(limit);
          const hidden = hiddenSessions(chat.store,connectorActor);
          const epoch = chat.store.db.prepare('SELECT epoch FROM sync_meta WHERE singleton=1').get()?.epoch;
          const scope = JSON.stringify([connectorActor, epoch, [...hidden].sort()]);
          const sign = (data: string) => createHmac('sha256', directorySecret).update(scope).update('.').update(data).digest('base64url');
          const before = cursor === null ? undefined : readDirectoryCursor(cursor, sign);
          const rows = chat.store.sessionDirectory(size + 1, hidden, mode === 'activity', Boolean(projectChat), before);
          const page = rows.slice(0, size);
          const last = page.at(-1);
          const tail = mode === '1' && rows.length > size && last ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url') : null;
          const sessions = chat.sessionSummaries(page).map(({canonicalRole, ...row}) => ({
            ...(projectChat?.chatSummary(row) ?? row), ...(canonicalRole ? {canonicalRole} : {}),
          }));
          return {directoryVersion: 1, sessions, nextCursor: tail === null ? null : tail + '.' + sign(tail)};
        });
        return json(response, 200, result);
      }
      const assistantApi='/v1/harness/assistant-sessions';
      function assistantAuthority() {
        if(!connectorActor) throw new AppError('pairing_required',401);
        const authority=projectChat!.assistantSessionAuthority(connectorActor);
        if(request.headers['x-sonetto-assistant-authority']!==authority)
          throw new AppError('assistant_authority_changed',409);
        return authority;
      }
      const noProjectRole=/^\/v1\/harness\/assistant-sessions\/v1\/sessions\/(Vertin|Sonetto)\/(main|side)\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/role-tasks\/no-project\/v1(?:\/(options|[0-9a-f-]{36})(\/cancel)?|\/experience\/v1\/roles\/([0-9a-f-]{36}))?$/.exec(path);
      if (projectChat && noProjectRole) {
        const [,role,kind,mainSessionId,sessionId,key,cancel,experienceRole]=noProjectRole;
        const target={assistantRole:role as 'Vertin'|'Sonetto',kind:kind as 'main'|'side',mainSessionId:mainSessionId!,sessionId:sessionId!};
        const assertScope=()=>{
          assistantAuthority();
          sessionVisible(target.sessionId);
          projectChat.assertAssistantSession(target.assistantRole,target.kind,target.mainSessionId,target.sessionId);
        };
        assertScope();
        if (experienceRole) {
          if (method==='GET')
            return json(response,200,projectChat.noProjectRoleExperience(connectorActor!,target,experienceRole,url.searchParams));
          if (method==='POST') {
            const value=await body(request,false,16*1024);
            assertScope();
            return json(response,200,projectChat.noProjectRoleExperience(connectorActor!,target,experienceRole,url.searchParams,value));
          }
          throw new AppError('not_found',404);
        }
        if (url.search) throw new AppError('invalid_no_project_role_task');
        if (method==='GET' && key==='options' && !cancel)
          return json(response,200,await projectChat.noProjectOptions(connectorActor!,target,assertScope));
        if (method==='POST' && !key) {
          const data=await body(request,false,64*1024);
          assertScope();
          return json(response,202,{receipt:await projectChat.submitNoProjectRole(connectorActor!,target,data,assertScope)});
        }
        if (key && key!=='options') {
          if (method==='GET' && !cancel) return json(response,200,projectChat.noProjectRoleReceipt(connectorActor!,target,key));
          if (method==='POST' && cancel) {
            strict(await body(request),[]);
            assertScope();
            return json(response,200,projectChat.noProjectRoleReceipt(connectorActor!,target,key,true));
          }
        }
        throw new AppError('not_found',404);
      }
      const assistantScope=/^\/v1\/harness\/assistant-sessions\/v1\/sessions\/(Vertin|Sonetto)\/(main|side)\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/(workbench|messages)(?:\/([0-9a-f-]{36}))?$/.exec(path);
      if(projectChat && assistantScope) {
        const [,rawRole,rawKind,main,session,endpoint,key]=assistantScope;
        const role=rawRole as 'Vertin'|'Sonetto', kind=rawKind as 'main'|'side';
        const assertScope=()=>{
          assistantAuthority();
          sessionVisible(session);
          projectChat.assertAssistantSession(role,kind,main!,session!);
        };
        assertScope();
        if(endpoint==='messages') {
          if(url.search) throw new AppError('invalid_assistant_session');
          if(method==='POST' && !key) {
            const data=strict(await body(request),['requestId','message']);
            assertScope();
            const requestId=messageRequestId(data.requestId);
            const turn=submitMessage(chat,session!,data.message,requestId,undefined,[],undefined,undefined,connectorActor);
            return json(response,202,{...turn,requestId});
          }
          if(method==='GET' && key) {
            const result=chat.messageReceipt(session!,messageRequestId(key));
            return json(response,200,result.turn ? {...result,turn:projectChat.chatTurn(result.turn)} : result);
          }
          throw new AppError('not_found',404);
        }
        if(method!=='GET' || key || url.searchParams.has('child') || request.headers['x-sonetto-worker-copy']!==undefined)
          throw new AppError('not_found',404);
      }
      const assistantCreateReceipt=/^\/v1\/harness\/assistant-sessions\/v1\/receipts\/(Vertin|Sonetto)\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(path);
      if(projectChat && assistantCreateReceipt && method==='GET') {
        if(url.search) throw new AppError('invalid_assistant_session');
        const authorityId=assistantAuthority();
        const [,role,main,rawRequest]=assistantCreateReceipt;
        const requestId=messageRequestId(rawRequest);
        const session=projectChat.assistantSessionCreationReceipt(role as 'Vertin'|'Sonetto',main!,requestId);
        if(session) sessionVisible(session.sessionId);
        return json(response,200,{version:1,authorityId,requestId,session});
      }
      if(projectChat && path===assistantApi+'/v1') {
        if(!connectorActor) throw new AppError('pairing_required',401);
        if(url.search) throw new AppError('invalid_assistant_session');
        if(method==='GET') {
          const directory=projectChat.assistantSessionDirectory(connectorActor);
          for(const group of directory.groups) {
            sessionVisible(group.main.sessionId);
            for(const side of group.sides) sessionVisible(side.sessionId);
          }
          return json(response,200,directory);
        }
        if(method==='POST') {
          const authorityId=assistantAuthority();
          const data=strict(await body(request),['role','mainSessionId','requestId','title']);
          if((data.role!=='Vertin' && data.role!=='Sonetto') || typeof data.mainSessionId!=='string')
            throw new AppError('invalid_assistant_session');
          const {role,mainSessionId}=data;
          const requestId=messageRequestId(data.requestId);
          assistantAuthority();
          sessionVisible(mainSessionId);
          projectChat.assertAssistantSession(role,'main',mainSessionId,mainSessionId);
          const created=projectChat.createAssistantSide(data);
          projectChat.assertAssistantSession(role,'side',mainSessionId,created.id);
          sessionVisible(created.id);
          return json(response,201,{version:1,authorityId,requestId,session:projectChat.assistantSessionRow(created.id)});
        }
      }
      if (projectChat && method === 'POST' && path === assistantApi) {
        if((config.pairingToken || request.headers.authorization) && !connectorActor)
          throw new AppError('pairing_required',401);
        return json(response, 201, projectChat.createAssistantSide(await body(request)));
      }
      if (method === 'POST' && path === '/v1/sessions') return json(response, 201, chat.createSession(await body(request), connectorActor));
      const connectorSession = /^\/v1\/sessions\/([0-9a-f-]{36})\/connector$/.exec(path);
      if (connectorSession && (method === 'GET' || method === 'PUT')) {
        const sessionId = connectorSession[1]!;
        if (!chat.connector && (!connectorActor || !connectorBinding(chat.store, sessionId)))
          throw new AppError('not_found', 404);
        if (!connectorActor) throw new AppError('pairing_required', 401);
        if (projectChat?.sessions.has(sessionId)) throw new AppError('connector_root_required', 422);
        const decision = method === 'PUT' ? await body(request) : undefined;
        return json(response, 200, chat.connector
          ? await chat.connector.consent(sessionId, connectorActor, decision)
          : connectorConsent(chat.store, sessionId, connectorActor, decision, null));
      }
      if (method === 'GET' && path === '/v1/agent-presets') {
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        return json(response,200,{defaultPreset:'standard',presets:agentPresets});
      }
      if (method === 'GET' && (path === '/v1/models' || path === '/v1/assistant-config')) {
        if ((path !== '/v1/models' || !projectChat || request.headers.authorization !== undefined) && !validPhoneOwnerToken(config, request.headers.authorization))
          throw new AppError('pairing_required', 401);
        if (path === '/v1/assistant-config') return json(response, 200, {
          defaultModel: config.llm.model, provider: 'sonetto', fixed: config.llm.models.length === 1, models: config.llm.models,
          ...(chat.ordinaryEffortModel ? { ordinaryModelRouting: { version: 1, models: [{ provider: 'sonetto', model: chat.ordinaryEffortModel,
            levels: ['default', 'low', 'high'], defaultLevel: 'off' }] } } : {}) });
        return json(response, 200, { object: 'list', data: projectChat ? await models.catalog() : config.llm.models.map(id => ({
          id, object:'model', provider:'sonetto', owned_by:'sonetto', default:id===config.llm.model,
          default_reasoning_level:'default', reasoning_levels:['default'], fixed:config.llm.models.length===1,
        })) });
      }
      const modelSelection = /^\/v1\/sessions\/([0-9a-f-]{36})\/model-selection$/.exec(path);
      if (modelSelection) {
        if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('pairing_required', 401);
        const id = modelSelection[1]!;
        sessionVisible(id);
        if (projectChat?.sessions.has(id) || chat.ownsManagedRoute(id)) throw new AppError('model_unavailable', 409);
        if (method === 'GET') {
          const row = chat.store.modelSelection(id);
          return json(response, 200, { version: row?.version ?? null,
            selection: row ? { provider: row.provider, model: row.model, level: row.level } : null,
            defaultModel: config.llm.model });
        }
        if (method === 'POST') {
          return json(response, 200, await models.select(chat.store,id,strict(await body(request), ['expectedVersion', 'choice']),false,
            connectorBinding(chat.store,id) || chat.store.session(id).kind === 'temporary' ? undefined : chat.ordinaryEffortModel));
        }
      }
      const replyReaction = /^\/v1\/sessions\/([0-9a-f-]{36})\/reply-reactions$/.exec(path);
      if (method === 'POST' && replyReaction) {
        if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('unauthorized', 401);
        return json(response, 200, chat.setReplyReaction(replyReaction[1]!, await body(request)));
      }
      const forkCreate = /^\/v1\/sessions\/([0-9a-f-]{36})\/forks$/.exec(path);
      const forkItem = /^\/v1\/sessions\/([0-9a-f-]{36})\/forks\/([0-9a-f-]{36})(\/reconcile|\/bind)?$/.exec(path);
      if (forkCreate || forkItem) {
        if (!validPhoneOwnerToken(config, request.headers.authorization)) throw new AppError('unauthorized', 401);
        if (forkCreate && method === 'POST') {
          const data = strict(await body(request), ['turnId', 'requestId', 'mode']);
          if (typeof data.turnId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(data.turnId) ||
            (data.mode !== undefined && data.mode !== 'before' && data.mode !== 'after' && data.mode !== 'user')) throw new AppError('invalid_fork_request');
          const { requestId, state } = chat.startFork(forkCreate[1]!, data.turnId, messageRequestId(data.requestId), data.mode ?? 'before');
          return json(response, 202, { requestId, state });
        }
        if (forkItem) {
          const sessionId = forkItem[1]!, requestId = messageRequestId(forkItem[2]);
          if (method === 'GET' && !forkItem[3]) { const status = chat.forkStatus(sessionId, requestId); return json(response, 200, { requestId, state: status.state }); }
          if (method === 'POST' && forkItem[3] === '/reconcile') { strict(await body(request), []); const status = chat.reconcileFork(sessionId, requestId); return json(response, 202, { requestId, state: status.state }); }
          if (method === 'GET' && forkItem[3] === '/bind') { const result = chat.forkBinding(sessionId, requestId, url.searchParams.get('externalKey')); return json(response, 200, { session: result ? chat.sessionRecord(result) : null }); }
          if (method === 'POST' && forkItem[3] === '/bind') { const data = strict(await body(request), ['externalKey']); return json(response, 200, chat.sessionRecord(chat.bindFork(sessionId, requestId, data.externalKey))); }
        }
      }
      const session = /^\/v1\/sessions\/([0-9a-f-]{36})$/.exec(path);
      const workbench = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench$/.exec(path)
        ?? (assistantScope?.[5]==='workbench' ? [path,assistantScope[4]!] : null);
      const templateConfiguration=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team\/templates\/([a-z0-9-]{1,64})\/config\/v1$/.exec(path);
      if (templateConfiguration && projectChat && (method==='GET' || method==='PUT')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_team_template_configuration');
        const update=method==='PUT' ? await body(request,false,64*1024) : undefined;
        return json(response,200,projectChat.teamTemplateConfiguration(templateConfiguration[1]!,templateConfiguration[2]!,update));
      }
      const frozenTeamConfiguration=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team\/config\/v1$/.exec(path);
      if (frozenTeamConfiguration && projectChat && method==='GET') {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_team_template_configuration');
        return json(response,200,projectChat.frozenTeamConfiguration(frozenTeamConfiguration[1]!,connectorActor));
      }
      const teamTemplate = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team\/templates(?:\/([a-z0-9-]{1,64})(?:\/roles(?:\/([a-z0-9-]{1,64}))?)?)?$/.exec(path);
      if (teamTemplate && projectChat) {
        if (!validPhoneOwnerToken(config,request.headers.authorization)) throw new AppError('pairing_required',401);
        const [,owner,template,code] = teamTemplate;
        if (method==='GET' && !template) return json(response,200,await projectChat.teamTemplates(owner!,'GET',''));
        if (method==='PUT' && template && !code && !path.endsWith('/roles')) return json(response,200,
          await projectChat.teamTemplates(owner!,'PUT',`/${template}`,strict(await body(request),['expectedVersion','defaultPreset'])));
        if (method==='POST' && !code && (template === undefined || path.endsWith('/roles'))) return json(response,201,
          await projectChat.teamTemplates(owner!,'POST',template ? `/${template}/roles` : '',await body(request)));
        if (method==='PUT' && template && code) return json(response,200,
          await projectChat.teamTemplates(owner!,'PUT',`/${template}/roles/${code}`,await body(request)));
        if (method==='DELETE' && template && !code && !path.endsWith('/roles')) return json(response,200,
          await projectChat.teamTemplates(owner!,'DELETE',`/${template}`));
        if (method==='DELETE' && template && code) return json(response,200,
          await projectChat.teamTemplates(owner!,'DELETE',`/${template}/roles/${code}`));
      }
      const roleSettings = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team\/role-settings(?:\/([a-z][a-z0-9-]{1,30}))?$/.exec(path);
      if (roleSettings && projectChat) {
        if (!validPhoneOwnerToken(config,request.headers.authorization)) throw new AppError('pairing_required',401);
        if (method==='GET' && !roleSettings[2]) return json(response,200,await projectChat.teamRoleSettings(roleSettings[1]!));
        if (method==='PUT' && roleSettings[2]) return json(response,200,await projectChat.teamRoleSettings(roleSettings[1]!,roleSettings[2],
          strict(await body(request),['expectedVersion','instructions','modelStrategy','model','reasoningLevel','skillVersions'])));
      }
      const queueResume = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/queue-resume-commands\/([0-9a-f-]{36})$/.exec(path);
      const queueCompact = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/queue-compact-commands\/([0-9a-f-]{36})$/.exec(path);
      if (queueCompact && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const observation=request.headers[QUEUE_COMPACT_HEADER];
        if (url.search || (observation!==undefined && (method!=='GET' || typeof observation!=='string')) ||
          (method==='GET' && (request.headers['transfer-encoding'] || Number(request.headers['content-length']??0)!==0)))
          throw new AppError('invalid_project_queue_compact');
        const session=messageRequestId(queueCompact[1]),commandId=messageRequestId(queueCompact[2]);
        sessionVisible(session);
        return json(response,200,projectChat.workbenchQueueCompact(connectorActor,session,commandId,
          method==='POST'?await body(request):undefined,observation));
      }
      const compactCommand = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/compact-commands\/([0-9a-f-]{36})$/.exec(path);
      if (compactCommand && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search || (method==='GET' && (request.headers['transfer-encoding'] ||
            Number(request.headers['content-length'] ?? 0)!==0))) throw new AppError('invalid_project_compaction');
        const session=messageRequestId(compactCommand[1]),commandId=messageRequestId(compactCommand[2]);
        sessionVisible(session);
        return json(response,200,projectChat.workbenchCompact(connectorActor,session,commandId,
          method==='POST' ? await body(request) : undefined));
      }
      if (queueResume && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search || (method==='GET' && (request.headers['transfer-encoding'] ||
            Number(request.headers['content-length'] ?? 0)!==0))) throw new AppError('invalid_queue_resume');
        const session=queueResume[1]!,commandId=messageRequestId(queueResume[2]);
        if (method==='GET') return json(response,200,projectChat.workbenchQueueResumeReceipt(connectorActor,session,commandId));
        const input=strict(await body(request),['expectedQueueVersion','autoDrain']);
        if (input.autoDrain!==true) throw new AppError('invalid_queue_resume');
        return json(response,200,projectChat.workbenchQueueResume(connectorActor,session,commandId,messageRequestId(input.expectedQueueVersion)));
      }
      const queueDelete = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/queue-delete-commands\/([0-9a-f-]{36})$/.exec(path);
      if (queueDelete && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const observation=request.headers['x-sonetto-queue-delete-observation'];
        if (url.search || (observation!==undefined && (typeof observation!=='string' || method!=='GET')) ||
            (method==='GET' && (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0)!==0)))
          throw new AppError('invalid_project_queue_delete');
        const session=messageRequestId(queueDelete[1]),commandId=messageRequestId(queueDelete[2]);
        sessionVisible(session);
        return json(response,200,method==='GET'
          ? projectChat.workbenchQueueDeleteReceipt(connectorActor,session,commandId,observation)
          : projectChat.workbenchQueueDelete(connectorActor,session,commandId,await body(request)));
      }
      const queueSendNow = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/queue-send-now-commands\/([0-9a-f-]{36})$/.exec(path);
      if (queueSendNow && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const observation=request.headers[QUEUE_SEND_NOW_OBSERVATION_HEADER];
        if (url.search || (observation!==undefined && (typeof observation!=='string' || method!=='GET')) ||
            (method==='GET' && (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0)!==0)))
          throw new AppError('invalid_project_queue_send_now');
        const session=messageRequestId(queueSendNow[1]),commandId=messageRequestId(queueSendNow[2]);
        sessionVisible(session);
        return json(response,200,method==='GET'
          ? projectChat.workbenchQueueSendNowReceipt(connectorActor,session,commandId,observation)
          : projectChat.workbenchQueueSendNow(connectorActor,session,commandId,await body(request)));
      }
      const queueReorder = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/queue-reorder-commands\/([0-9a-f-]{36})$/.exec(path);
      if (queueReorder && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const header=request.headers[QUEUE_REORDER_INTENT_HEADER];
        if (url.search || (header!==undefined && (typeof header!=='string' || method!=='GET')) ||
            (method==='GET' && (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0)!==0)))
          throw new AppError('invalid_project_queue_reorder');
        const session=messageRequestId(queueReorder[1]),commandId=messageRequestId(queueReorder[2]);
        sessionVisible(session);
        return json(response,200,method==='GET'
          ? projectChat.workbenchQueueReorderReceipt(connectorActor,session,commandId,
            header===undefined?undefined:queueReorderIntentHeader(commandId,header))
          : projectChat.workbenchQueueReorder(connectorActor,session,commandId,await body(request)));
      }
      const queueEdit = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/queue-edit-commands\/([0-9a-f-]{36})$/.exec(path);
      if (queueEdit && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search || (method==='GET' && (request.headers['transfer-encoding'] ||
            Number(request.headers['content-length'] ?? 0)!==0))) throw new AppError('invalid_project_queue_edit');
        const session=messageRequestId(queueEdit[1]),commandId=messageRequestId(queueEdit[2]);
        sessionVisible(session);
        return json(response,200,projectChat.workbenchQueueEdit(connectorActor,session,commandId,
          method==='POST' ? await body(request) : undefined));
      }
      const queueReceiptView=(error:string)=>{
        const includeRemoved=method==='GET' && url.searchParams.size===1 && url.searchParams.get('view')==='queue-delete-v1';
        if ((url.search && !includeRemoved) || (method==='GET' && (request.headers['transfer-encoding'] ||
            Number(request.headers['content-length'] ?? 0)!==0))) throw new AppError(error);
        return includeRemoved;
      };
      const queueCommand = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/queue-commands\/([0-9a-f-]{36})$/.exec(path);
      if (queueCommand && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const includeRemoved=queueReceiptView('invalid_project_queue_input');
        const session=queueCommand[1]!, commandId=messageRequestId(queueCommand[2]);
        if (method==='GET')
          return json(response,200,projectChat.workbenchQueueReceipt(connectorActor,session,commandId,includeRemoved));
        const input=strict(await body(request),['expectedForegroundExecutionId','message','idleEditObservation']);
        const observation=input.idleEditObservation;
        if (observation!==undefined && typeof observation!=='string') throw new AppError('invalid_project_queue_input');
        return json(response,200,projectChat.workbenchEnqueue(connectorActor,session,commandId,
          messageRequestId(input.expectedForegroundExecutionId),input.message,observation));
      }
      const guideCommand = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/guide-commands\/([0-9a-f-]{36})$/.exec(path);
      if (guideCommand && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const includeRemoved=queueReceiptView('invalid_project_guide');
        const session=guideCommand[1]!, commandId=messageRequestId(guideCommand[2]);
        if (method==='GET') return json(response,200,projectChat.workbenchGuideReceipt(connectorActor,session,commandId,includeRemoved));
        const input=strict(await body(request),['expectedForegroundExecutionId','message','allowQueueFallback']);
        return json(response,200,projectChat.workbenchGuide(connectorActor,session,commandId,
          messageRequestId(input.expectedForegroundExecutionId),input.message,input.allowQueueFallback));
      }
      const subagentStop = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/subagent-stop\/v1\/([0-9a-f-]{36})$/.exec(path);
      if (subagentStop && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search || (method==='GET' && (request.headers['transfer-encoding'] ||
            Number(request.headers['content-length'] ?? 0)!==0))) throw new AppError('subagent_stop_invalid');
        const data=method==='POST' ? strict(await body(request),['taskId','executionId']) : undefined;
        return json(response,200,projectChat.workbenchSubagentStop(connectorActor,subagentStop[1]!,messageRequestId(subagentStop[2]),data));
      }
      const stopCommand = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/stop-commands\/([0-9a-f-]{36})$/.exec(path);
      if (stopCommand && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search || (method==='GET' && (request.headers['transfer-encoding'] ||
            Number(request.headers['content-length'] ?? 0)!==0))) throw new AppError('invalid_stop_command');
        const session=stopCommand[1]!, commandId=messageRequestId(stopCommand[2]);
        if (method==='GET')
          return json(response,200,projectChat.workbenchStopReceipt(connectorActor,session,commandId));
        const input=strict(await body(request),['expectedForegroundExecutionId']);
        return json(response,200,projectChat.workbenchStop(connectorActor,session,commandId,
          messageRequestId(input.expectedForegroundExecutionId)));
      }
      const rewindCommand = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/rewind-commands\/([0-9a-f-]{36})$/.exec(path);
      if (method==='GET' && rewindCommand && projectChat) {
        if (!validPhoneOwnerToken(config,request.headers.authorization)) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_rewind_request');
        return json(response,200,projectChat.managedRewindCommand(rewindCommand[1]!,messageRequestId(rewindCommand[2])));
      }
      const resumeCommand = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team\/resume-commands\/([0-9a-f-]{36})$/.exec(path);
      if (resumeCommand && projectChat && (method==='GET' || method==='POST')) {
        if (!validPhoneOwnerToken(config,request.headers.authorization)) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_team_request');
        return json(response,200,await projectChat.teamImplementationResumeCommand(resumeCommand[1]!,resumeCommand[2]!,
          method==='POST' ? strict(await body(request),['requestId','generation','waitRunId']) : undefined));
      }
      const team = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team\/(roles|tasks)(?:\/([0-9a-f-]{36})(?:\/(artifact|invalidate|answers|revoke-work-item|resume-implementation))?)?$/.exec(path);
      if (team && projectChat) {
        if (!validPhoneOwnerToken(config,request.headers.authorization)) throw new AppError('pairing_required',401);
        const [,session,kind,key,action] = team;
        if (kind==='roles' && !key && (method==='GET' || method==='POST')) return json(response,method==='POST'?201:200,
          await projectChat.teamRoles(session!,method==='POST'
            ? strict(await body(request),['requestId','code','name','purpose','instruction','toolTemplate','model']) : undefined));
        if (kind==='tasks') {
          if (method==='GET' && key && action==='resume-implementation') {
            const query = url.searchParams;
            const generation = query.get('generation') ?? '';
            if (query.size!==2 || !/^[1-9][0-9]{0,15}$/.test(generation) || !query.has('waitRunId'))
              throw new AppError('invalid_team_request');
            return json(response,200,await projectChat.teamImplementationResumeReceipt(session!,key,
              Number(generation),query.get('waitRunId')));
          }
          if (method==='GET' && (!action || action==='artifact')) return json(response,200,
            await projectChat.teamTasks(session!,undefined,key,action==='artifact'?'artifact':undefined));
          if (method==='POST' && !key) return json(response,202,
            await projectChat.teamTasks(session!,strict(await body(request),['requestId','sourceTurnId','brief','workflow'])));
          if (method==='POST' && key && action==='answers') return json(response,200,
            await projectChat.teamAnswer(session!,key,strict(await body(request),['generation','questionId','decision','answer'])));
          if (method==='POST' && key && action==='resume-implementation') return json(response,200,
            await projectChat.teamResumeImplementation(session!,key,strict(await body(request),['generation','waitRunId'])));
          if (method==='POST' && key && action==='revoke-work-item') return json(response,200,
            await projectChat.teamRevokeWorkItem(session!,key,strict(await body(request),['generation','issueId','revisionBrief'])));
          if (method==='POST' && key && action==='invalidate') return json(response,200,
            await projectChat.teamTasks(session!,undefined,key,'invalidate'));
        }
      }
      const workbenchModel = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/model$/.exec(path);
      if (workbenchModel && projectChat?.sessions.has(workbenchModel[1]!)) {
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        if (method==='GET') return json(response,200,workbenchSelection(chat.store,workbenchModel[1]!));
        if (method==='POST') return json(response,200,await models.select(chat.store,workbenchModel[1]!,
          strict(await body(request),['expectedVersion','choice']),true));
      }
      const projectRename=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/tasks\/rename\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(path);
      if (projectRename && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const [,root,session,commandId]=projectRename;
        const project=url.searchParams.get('project');
        if (!project || url.searchParams.size!==1 || ![root,session,commandId].every(id=>projectTitleId.test(id!)))
          throw new AppError('project_session_rename_not_found',404);
        if (method==='GET' && (request.headers['transfer-encoding'] || Number(request.headers['content-length']??0)!==0))
          throw new AppError('invalid_project_session_title',422);
        const input=method==='POST'?await body(request,false,8192):undefined;
        return json(response,200,projectChat.renameProjectSession(connectorActor,root!,project,session!,commandId!,input));
      }
      const teamDispatchRoute=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team-work-dispatch\/v1\/([0-9a-f-]{36})$/.exec(path);
      if (teamDispatchRoute && projectChat && method==='GET') {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const root=url.searchParams.get('root'),project=url.searchParams.get('project');
        if (!root || !admissionUuid.test(root) || !project || url.searchParams.size!==2 ||
            !admissionUuid.test(teamDispatchRoute[2]!)) throw new AppError('invalid_team_work');
        return json(response,200,projectChat.teamWorkDispatchRead(teamDispatchRoute[1]!,connectorActor,project,root,teamDispatchRoute[2]!));
      }
      const teamWorkRoute=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/team-work-start\/v1$/.exec(path);
      if (teamWorkRoute && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const session=teamWorkRoute[1]!, root=url.searchParams.get('root'), project=url.searchParams.get('project');
        const keys=method==='GET' ? ['root','project','requestId'] : ['root','project'];
        const requestId=url.searchParams.get('requestId');
        if (!root || !admissionUuid.test(root) || !project ||
            [...url.searchParams.keys()].some(key=>!keys.includes(key) || url.searchParams.getAll(key).length!==1) ||
            (requestId!==null && !teamWorkRequestUuid.test(requestId))) throw new AppError('invalid_team_work');
        if (method==='GET') return json(response,200,projectChat.teamWorkRead(session,connectorActor,project,root,requestId??undefined));
        const data=strict(await body(request,false,8192),['requestId','configuration']);
        if (typeof data.requestId!=='string' || !teamWorkRequestUuid.test(data.requestId)) throw new AppError('invalid_team_work');
        return json(response,200,projectChat.userTeamWork(session,connectorActor,project,root,data.requestId,
          data.configuration===undefined ? undefined : admissionChoice(data.configuration)));
      }
      const admissionRoute=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/admission\/v1$/.exec(path);
      if (admissionRoute && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const session=admissionRoute[1]!;
        const keys=method==='GET' ? ['project'] : ['project','root'];
        if (keys.some(key=>url.searchParams.getAll(key).length!==1) || [...url.searchParams.keys()].length!==keys.length)
          throw new AppError('invalid_session_admission');
        const project=url.searchParams.get('project')!;
        if (method==='GET') return json(response,200,projectChat.admissionCapabilities(session,project));
        const root=url.searchParams.get('root')!;
        if (!admissionUuid.test(root)) throw new AppError('invalid_session_admission');
        sessionVisible(root);
        const data=strict(await body(request,false,MESSAGE_JSON_BODY_BYTES),['requestId','message','quote','images','configuration']);
        const requestId=messageRequestId(data.requestId);
        const turn=await projectChat.admitTaskMessage(session,root,project,connectorActor,requestId,data.message,
          admissionChoice(data.configuration),messageImages(data.images),data.quote===undefined ? undefined : projectSelection(data.quote));
        return json(response,202,{...projectChat.chatTurn(turn),requestId,
          sessionConfiguration:projectChat.sessionConfiguration(session,connectorActor)});
      }
      const legacyData=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/legacy-data\/v1$/.exec(path);
      if (legacyData && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const project=url.searchParams.get('project');
        if (!project || url.searchParams.getAll('project').length!==1) throw new AppError('invalid_legacy_data');
        return json(response,200,projectChat.legacyData(connectorActor,legacyData[1]!,project,url.searchParams,
          method==='POST' ? await body(request,false,8*1024*1024) : undefined));
      }
      const roleExperienceDiscovery=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/role-experience\/v2$/.exec(path);
      const roleExperienceV2=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/roles\/([0-9a-f-]{36})\/experience\/v2$/.exec(path);
      if (projectChat && (roleExperienceDiscovery && method==='GET' || roleExperienceV2 && (method==='GET' || method==='POST'))) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const root=(roleExperienceDiscovery??roleExperienceV2)![1]!;
        return json(response,200,projectChat.roleExperienceManagement(root,connectorActor,url.searchParams,roleExperienceV2?.[2],
          method==='POST' ? await body(request,false,8192) : undefined));
      }
      const roleExperience=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/roles\/([0-9a-f-]{36})\/experience\/v1$/.exec(path);
      if (roleExperience && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (method==='POST' && url.search) throw new AppError('invalid_role_experience');
        return json(response,200,projectChat.roleExperience(roleExperience[1]!,connectorActor,roleExperience[2]!,url.searchParams,
          method==='POST' ? await body(request,false,8192) : undefined));
      }
      const workflow=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/workflow-runs\/v1(?:\/([0-9a-f-]{36})(?:\/(cancel|resume)|\/nodes\/([a-z][a-z0-9-]{0,47})\/answer)?)?$/.exec(path);
      if (workflow && projectChat) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_project_workflow');
        const [,session,requestId,control,node]=workflow;
        if (method==='GET' && !requestId)
          return json(response,200,projectChat.workflowList(session!,connectorActor));
        if (method==='GET' && requestId && !control && !node)
          return json(response,200,projectChat.workflowReceipt(session!,connectorActor,requestId));
        if (method==='POST' && !requestId)
          return json(response,202,await projectChat.startWorkflow(session!,connectorActor,await body(request,false,16*1024)));
        if (method==='POST' && requestId && node)
          return json(response,200,projectChat.workflowAnswer(session!,connectorActor,requestId,node,await body(request,false,32*1024)));
        if (method==='POST' && requestId && (control==='cancel' || control==='resume'))
          return json(response,200,projectChat.workflowControl(session!,connectorActor,requestId,control,await body(request,false,8192)));
      }
      const roleTask=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/role-tasks\/v1(?:\/([0-9a-f-]{36})(\/cancel)?)?$/.exec(path);
      if (roleTask && projectChat) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        if (url.search) throw new AppError('invalid_project_role_task');
        if (method==='GET' && roleTask[2] && !roleTask[3]) return json(response,200,projectChat.roleTaskReceipt(roleTask[1]!,connectorActor,roleTask[2]));
        if (method==='POST' && roleTask[2] && roleTask[3]) {
          strict(await body(request),[]);
          return json(response,200,projectChat.cancelRoleTask(roleTask[1]!,connectorActor,roleTask[2]));
        }
        if (method==='POST' && !roleTask[2]) return json(response,202,
          await projectChat.dispatchRoleTask(roleTask[1]!,connectorActor,await body(request,false,64*1024)));
      }
      const taskRoute=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/tasks(?:\/(receipts|discard|child-parent)\/([0-9a-f-]{36}))?$/.exec(path);
      if (taskRoute && projectChat) {
        if ((config.pairingToken || request.headers.authorization) && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const root=taskRoute[1]!;
        if (projectChat.taskProject(root)!==url.searchParams.get('project')) throw new AppError('project_task_root_unavailable',404);
        if (!taskRoute[2] && method==='GET') {
          const hidden=hiddenSessions(chat.store,connectorActor);
          if (!url.searchParams.has('view')) return json(response,200,{tasks:projectChat.projectTasks(root).filter(row=>!hidden.has(String(row.id)))});
          if (url.searchParams.getAll('view').length!==1 || url.searchParams.get('view')!=='index')
            throw new AppError('invalid_project_task_view');
          const result=projectChat.projectTaskIndexResponse(root,connectorActor);
          return json(response,200,{...result,index:result.index.filter(row=>!hidden.has(row.id))});
        }
        if (!taskRoute[2] && method==='POST') {
          const data=strict(await body(request),['requestId','fingerprint','modelVersion','reservedId','planEnabled','admissionVersion']);
          if (typeof data.modelVersion!=='string' || typeof data.fingerprint!=='string' || !/^[0-9a-f]{64}$/.test(data.fingerprint)) throw new AppError('invalid_project_task');
          if (data.planEnabled!==undefined && typeof data.planEnabled!=='boolean') throw new AppError('invalid_project_task');
          if (data.admissionVersion!==undefined && data.admissionVersion!==1) throw new AppError('invalid_session_admission');
          if (data.admissionVersion===1 && !connectorActor) throw new AppError('pairing_required',401);
          const reservedId=data.reservedId===undefined ? undefined : messageRequestId(data.reservedId);
          return json(response,200,projectChat.createTask(root,messageRequestId(data.requestId),data.fingerprint,data.modelVersion,
            reservedId,data.planEnabled,data.admissionVersion===1 ? connectorActor : undefined));
        }
        if (taskRoute[2]==='child-parent' && method==='GET') {
          const session=projectChat.taskChildParent(root,taskRoute[3]!);
          if (typeof session==='string') sessionVisible(session);
          return json(response,200,{session});
        }
        if (taskRoute[2]==='receipts' && method==='GET') {
          const receipt=projectChat.taskReceipt(root,taskRoute[3]!);
          if (receipt) sessionVisible(String(receipt.session));
          return json(response,200,{receipt});
        }
        if (taskRoute[2]==='discard' && method==='POST') {
          strict(await body(request),[]);
          sessionVisible(taskRoute[3]!);
          projectChat.discardTask(root,taskRoute[3]!);
          return json(response,200,{discarded:true});
        }
      }
      const worktreeFork=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/tasks\/forks\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/worktree\/v1$/.exec(path);
      if (worktreeFork && projectChat && (method==='GET' || method==='POST')) {
        if (!connectorActor) throw new AppError('pairing_required',401);
        const [,root,source,key]=worktreeFork;
        const project=url.searchParams.get('project');
        if (!project || [...url.searchParams.keys()].length!==1 || !admissionUuid.test(root!) || !admissionUuid.test(source!))
          throw invalidWorktreeFork();
        const input=method==='POST' ? worktreeForkInput(await body(request,false,8192)) : undefined;
        if (input?.action==='commit') {
          const workerAuthorization=request.headers['x-sonetto-worker-authorization'];
          projectChat.authorize('Vertin',typeof workerAuthorization==='string' ? workerAuthorization : undefined);
        }
        const receipt=projectChat.worktreeFork(connectorActor,root!,project,source!,messageRequestId(key),input);
        return json(response,200,{receipt});
      }
      const projectFork=/^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/tasks\/forks\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(path);
      if (projectFork && projectChat && (method==='GET' || method==='POST')) {
        if ((config.pairingToken || request.headers.authorization) && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const [,root,source,key]=projectFork;
        if (projectChat.taskProject(root!)!==url.searchParams.get('project')) throw new AppError('project_task_root_unavailable',404);
        sessionVisible(source);
        const requestId=messageRequestId(key);
        if (method==='GET') return json(response,200,{receipt:projectChat.projectForkReceipt(root!,source!,requestId)});
        const data=strict(await body(request),['turnId']);
        if (typeof data.turnId!=='string' || !/^[0-9a-f-]{36}$/.test(data.turnId)) throw new AppError('invalid_fork_request');
        const result=projectChat.forkConversation(source!,data.turnId,requestId,root!);
        return json(response,result.replayed?200:201,{...result,sourceSessionId:source,turnId:data.turnId});
      }
      const workbenchBranch = /^\/v1\/sessions\/([0-9a-f-]{36})\/workbench\/(fork|branches)$/.exec(path);
      if (workbenchBranch && projectChat) {
        if (config.pairingToken && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const [,sessionId,action] = workbenchBranch;
        if (action==='branches' && method==='GET') return json(response,200,projectChat.workbenchBranches(sessionId!));
        if (action==='fork' && method==='POST') {
          const data = strict(await body(request),['turnId','requestId']);
          if (typeof data.turnId!=='string' || !/^[0-9a-f-]{36}$/.test(data.turnId)) throw new AppError('invalid_fork_request');
          const result = projectChat.forkConversation(sessionId!,data.turnId,messageRequestId(data.requestId));
          return json(response,result.replayed ? 200 : 201,result);
        }
      }
      const projectControl = /^\/v1\/sessions\/([0-9a-f-]{36})\/project-control$/.exec(path);
      if (projectChat && projectControl) {
        if (method === 'GET') return json(response, 200, projectChat.projectControl(projectControl[1]!));
        if (method === 'POST') {
          const data = await body(request), { action } = data;
          if (action === 'trackDelivery') return json(response, 200, projectChat.planDelivery(projectControl[1]!,data));
          if (action !== 'pause' && action !== 'resume') throw new AppError('invalid_project_action');
          return json(response, 200, projectChat.projectControl(projectControl[1]!, action));
        }
      }
      if (method === 'GET' && workbench && projectChat) {
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const child=url.searchParams.get('child') ?? undefined;
        if (child!==undefined && !/^[a-f0-9-]{36}$/.test(child)) throw new AppError('not_found',404);
        const paired=validPhoneOwnerToken(config,request.headers.authorization);
        const workerCopy=request.headers['x-sonetto-worker-copy'];
        if (workerCopy!==undefined) {
          if (!paired || !connectorActor) throw new AppError('pairing_required',401);
          if (url.search) throw new AppError('worker_copy_not_found',404);
          return json(response,200,projectChat.workbenchWorkerCopy(workbench[1]!,workerCopy));
        }
        const localSetup=config.pairingToken===undefined && ['127.0.0.1','::1','localhost'].includes(config.host);
        const includeReasoning=url.searchParams.get('displayReasoning')==='1' && (paired || localSetup);
        const history=url.searchParams.has('history');
        const historyKeys=['beforeTurn','activityTurn','beforeSeq','historyRevision'];
        if (!history && historyKeys.some(key=>url.searchParams.has(key))) throw new AppError('invalid_history_page');
        if (history && (config.pairingToken && !paired)) throw new AppError('pairing_required',401);
        if (history && (url.searchParams.get('history')!=='1' ||
            [...url.searchParams.keys()].some(key=>!['history','child','displayReasoning',...historyKeys].includes(key) ||
              url.searchParams.getAll(key).length!==1))) throw new AppError('invalid_history_page');
        const numberParam=(key:string)=>{
          const raw=url.searchParams.get(key);
          if(raw===null) return undefined;
          if(!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new AppError('invalid_history_page');
          return Number(raw);
        };
        const page=history ? {beforeTurn:numberParam('beforeTurn'),activityTurn:numberParam('activityTurn'),
          beforeSeq:numberParam('beforeSeq'),revision:url.searchParams.get('historyRevision')??undefined} : undefined;
        if (page && ((page.beforeSeq===undefined)!==(page.activityTurn===undefined) || (page.beforeTurn && (page.activityTurn || child)) ||
            (page.revision!==undefined && !/^[a-f0-9]{64}$/.test(page.revision)) ||
            ((page.beforeTurn || page.beforeSeq) && !page.revision))) throw new AppError('invalid_history_page');
        const snapshot=projectChat.workbench(workbench[1]!,child,includeReasoning,page,paired,connectorActor,true,
          request.headers['x-sonetto-queue-edit']==='1');
        if(page?.beforeTurn || page?.beforeSeq) return json(response,200,snapshot);
        if (child) return json(response,200,{...snapshot,pendingInteractions:[]});
        const session=workbench[1]!;
        const includePhone=paired;
        const approvals=chat.approvals(session,includePhone) as Array<{
          id:string;turnId:string;createdAt:number;risk:string;kind?:string;target?:string;
          consequence?:string;explanation?:string;sessionId:string;version:string;
          canApprove:boolean;canDeny:boolean;active:boolean;presentation:string}>;
        const blocking=approvals.some(row=>row.active && row.presentation==='blocking');
        // The desktop workbench only projects approvals it can actually decide.
        // Phone approvals need the device preview and stay on GET /v1/approvals.
        const pendingInteractions=approvals.filter(row=>row.kind!=='phone_approval').map(row=>({
          id:row.id,job:row.turnId,name:row.kind ?? row.risk,created:row.createdAt,
          summary:row.target || row.consequence || row.explanation || '待确认操作',
          sessionId:row.sessionId,version:row.version,canApprove:row.canApprove,canDeny:row.canDeny,
        }));
        const inputAvailable='inputAvailable' in snapshot && snapshot.inputAvailable;
        return json(response,200,{...snapshot,pendingInteractions,
          inputAvailable:inputAvailable && !blocking,
          ...(blocking ? {inputBlockedReason:'approval'} : {})});
      }
      if (method === 'GET' && session) {
        const snapshot=chat.session(session[1]!, validPhoneOwnerToken(config, request.headers.authorization));
        return json(response, 200, projectChat?.chatSession(snapshot) ?? snapshot);
      }
      const sessionAction = /^\/v1\/sessions\/([0-9a-f-]{36})\/(archive|deletion|delete)$/.exec(path);
      if (method === 'GET' && sessionAction?.[2] === 'deletion') return json(response, 200, life.deletionPlan(sessionAction[1]!));
      if (method === 'POST' && sessionAction) {
        const data = await body(request), id = sessionAction[1]!;
        sessionVisible(id);
        if (sessionAction[2] === 'archive') {
          strict(data, ['archived', 'version']);
          if (typeof data.archived !== 'boolean') throw new AppError('invalid_session');
          const version = shortText(data.version);
          const archived = data.archived;
          return json(response, 200, chat.store.atomic(() => {
            const record = development
              ? development.archiveSession(id, archived, version) : chat.store.archiveSession(id, archived, version);
            return chat.sessionRecord(record);
          }));
        }
        if (sessionAction[2] === 'delete') {
          await chat.deleteSession(id, data);
          browsers?.closeDeletedConversation(id);
          return json(response, 200, { deleted: true });
        }
      }
      const message = /^\/v1\/sessions\/([0-9a-f-]{36})\/messages$/.exec(path);
      if (method === 'POST' && message) {
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        // Image batches arrive as canonical base64 in the same JSON body; the generic
        // 32 KiB text limit would reject even one screenshot.
        const data = await body(request, false, MESSAGE_JSON_BODY_BYTES), sessionId=message[1]!;
        if (projectChat?.sessions.has(sessionId) && ('admissionVersion' in data || 'configuration' in data || 'sessionConfiguration' in data))
          throw new AppError('session_admission_required',409);
        const requestId=data.requestId===undefined ? undefined : messageRequestId(data.requestId);
        const turn=submitMessage(chat,sessionId,data.message,requestId,data.quote,[],data.scheduling,data.images,connectorActor,
          request.headers['x-sonetto-worktree-scope']);
        return json(response,202,requestId===undefined ? turn : {...turn,requestId});
      }
      if (method === 'GET' && messageReceipt) {
        const sessionId=messageReceipt[1]!;
        const result=chat.messageReceipt(sessionId,messageRequestId(messageReceipt[2]));
        return json(response,200,projectChat && result.turn ? {...result,managedEdit:projectChat.managedEditReceipt(sessionId,result.requestId),
          turn:projectChat.chatTurn(result.turn),sessionConfiguration:projectChat.sessionConfiguration(sessionId,connectorActor),
          ...(projectChat.isAdmissionReceipt(sessionId,result.requestId,connectorActor) ? {admissionVersion:1} : {})} : result);
      }
      // Session-scoped original read for message attachments (thumbnail sources).
      // The bytes are the admitted normalized object; hash and length are re-verified.
      const attachment = /^\/v1\/sessions\/([0-9a-f-]{36})\/attachments\/([^/]+)$/.exec(path);
      if (attachment && (method === 'GET' || method === 'HEAD')) {
        // Loopback with no credential stays available to the local workbench.
        // A presented phone credential must match the pairing token; session ownership is checked next.
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config, request.headers.authorization)) {
          throw new AppError('pairing_required', 401);
        }
        let attachmentId: string;
        try { attachmentId = decodeURIComponent(attachment[2]!); }
        catch { throw new AppError('attachment_not_in_session', 404); }
        const content = readSessionAttachment(chat.store, config.dshHome, attachment[1]!, attachmentId);
        const download = url.searchParams.get('download') === '1';
        // Header-safe fallback plus UTF-8 extended filename for non-ASCII display names.
        const display = content.name.replace(/[\x00-\x1f\x7f"\\]/g, '_').slice(0, 120) || 'attachment';
        const fallback = display.replace(/[^\x20-\x7e]/g, '_');
        response.statusCode = 200;
        response.setHeader('Content-Type', content.mediaType);
        response.setHeader('Content-Length', String(content.bytes.byteLength));
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'self'");
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(display)}`);
        if (method === 'HEAD') { response.end(); return; }
        response.end(content.bytes); return;
      }
      const planDecision = /^\/v1\/turns\/([0-9a-f-]{36})\/plan\/decision$/.exec(path);
      if (method === 'POST' && planDecision && projectChat) {
        if (!validPhoneOwnerToken(config,request.headers.authorization)) throw new AppError('pairing_required',401);
        return json(response,200,projectChat.decidePlan(planDecision[1]!,
          strict(await body(request),['requestId','decision','feedback','expectedStatus'])));
      }
      const turn = /^\/v1\/turns\/([0-9a-f-]{36})$/.exec(path);
      if (method === 'GET' && turn) {
        const result=chat.turn(turn[1]!, validPhoneOwnerToken(config, request.headers.authorization));
        return json(response, 200, projectChat?.chatTurn(result) ?? result);
      }
      const turnAction = /^\/v1\/turns\/([0-9a-f-]{36})\/(retry|feedback|rerun-edited)$/.exec(path);
      if (method==='POST' && turnAction && projectChat) {
        if (config.pairingToken && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const [,id,verb]=turnAction;
        const data=strict(await body(request),verb==='retry' ? ['sessionId','requestId']
          : verb==='rerun-edited' ? ['sessionId','requestId','text','managed'] : ['sessionId','feedback']);
        if (typeof data.sessionId!=='string' || !/^[0-9a-f-]{36}$/.test(data.sessionId)) throw new AppError('invalid_session');
        if (verb==='feedback') return json(response,200,projectChat.setTurnFeedback(data.sessionId,id!,data.feedback));
        if (verb==='rerun-edited') {
          let managed;
          if (data.managed!==undefined) {
            if (!data.managed || typeof data.managed!=='object' || Array.isArray(data.managed)) throw new AppError('invalid_edit');
            const {intent,modelVersion,model,level}=strict(data.managed as Record<string,unknown>,['intent','modelVersion','model','level']);
            if (typeof intent!=='string' || !/^[0-9a-f]{64}$/.test(intent) || typeof modelVersion!=='string' ||
                typeof model!=='string' || typeof level!=='string') throw new AppError('invalid_edit');
            managed={intent,modelVersion,model,level};
          }
          const result = projectChat.editTurnForRerun(data.sessionId,id!,messageRequestId(data.requestId),data.text,managed);
          return json(response,result.replayed ? 200 : 202,result);
        }
        const receipt=projectChat.retryTurn(data.sessionId,id!,messageRequestId(data.requestId));
        return json(response,receipt.replayed ? 200 : 202,receipt);
      }
      const turnFiles=/^\/v1\/turns\/([0-9a-f-]{36})\/file-changes$/.exec(path);
      const turnRewind=/^\/v1\/turns\/([0-9a-f-]{36})\/rewind(\/preview)?$/.exec(path);
      if (turnRewind && projectChat && (method==='POST' || method==='GET')) {
        if (config.pairingToken && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const source = turnRewind[1]!;
        const sourceTurn=chat.store.turn(source);
        const phase = turnRewind[2] ? 'preview' : 'apply';
        if (method==='GET' && turnRewind[2]) {
          if (url.searchParams.getAll('requestId').length>1 || url.searchParams.getAll('sessionId').length>1)
            throw new AppError('invalid_rewind_request');
          const supplied=url.searchParams.get('sessionId');
          const sessionId=supplied ?? sourceTurn.sessionId;
          if (!/^[0-9a-f-]{36}$/.test(sessionId) || sessionId!==sourceTurn.sessionId)
            throw new AppError('invalid_session');
          const waitRaw=url.searchParams.get('waitMs');
          const waitMs=waitRaw===null ? 8000 : Number(waitRaw);
          if (!Number.isSafeInteger(waitMs) || waitMs<0 || waitMs>30000) throw new AppError('invalid_rewind_request');
          const previewRequest=url.searchParams.get('requestId');
          const requestId=previewRequest===null ? stableRequestId('rewind-preview:'+source)
            : messageRequestId(previewRequest);
          const {view,pending}=await projectChat.previewRewind(sessionId,source,requestId,waitMs);
          return json(response,pending?202:200,rewindPreviewContract(view));
        }
        if (method==='GET') {
          if (url.searchParams.getAll('sessionId').length!==1 || url.searchParams.getAll('requestId').length!==1)
            throw new AppError('invalid_rewind_request');
          const data = Object.fromEntries(url.searchParams);
          if (typeof data.sessionId!=='string' || !/^[0-9a-f-]{36}$/.test(data.sessionId))
            throw new AppError('invalid_session');
          const requestId = messageRequestId(data.requestId);
          return json(response,200,projectChat.workbenchRewind(data.sessionId,source,requestId));
        }
        const data = strict(await body(request),phase==='preview' ? ['sessionId','requestId'] : ['sessionId','requestId','previewId']);
        if (data.sessionId!==undefined && (typeof data.sessionId!=='string' || !/^[0-9a-f-]{36}$/.test(data.sessionId)))
          throw new AppError('invalid_session');
        const sessionId=typeof data.sessionId==='string' ? data.sessionId : sourceTurn.sessionId;
        if (sessionId!==sourceTurn.sessionId) throw new AppError('not_found',404);
        const requestId = messageRequestId(data.requestId);
        if (phase==='preview') {
          const result = projectChat.requestWorkbenchRewind(sessionId,source,requestId,'preview');
          return json(response,result.replayed ? 200 : 202,result.result);
        }
        if (data.previewId===undefined) throw new AppError('workspace_rewind_preview_required',409);
        const result = projectChat.requestWorkbenchRewind(sessionId,source,requestId,'apply',
          messageRequestId(data.previewId));
        return json(response,result.replayed ? 200 : 202,result.result);
      }
      if (method==='GET' && turnFiles && projectChat) {
        if (config.pairingToken && !validPhoneOwnerToken(config,request.headers.authorization))
          throw new AppError('pairing_required',401);
        const sessionId=url.searchParams.get('sessionId');
        if (!sessionId || url.searchParams.getAll('sessionId').length!==1 || !/^[0-9a-f-]{36}$/.test(sessionId))
          throw new AppError('invalid_session');
        return json(response,200,projectChat.workbenchFileChanges(sessionId,turnFiles[1]!));
      }
      const cancel = /^\/v1\/turns\/([0-9a-f-]{36})\/cancel$/.exec(path);
      if (method === 'POST' && cancel) {
        strict(await body(request), []);
        if (!projectChat?.cancel(cancel[1]!)) await chat.cancelTurn(cancel[1]!);
        const result=chat.turn(cancel[1]!, validPhoneOwnerToken(config, request.headers.authorization));
        return json(response, 200, projectChat?.chatTurn(result) ?? result);
      }
      if (method === 'GET' && path === '/v1/approvals') {
        const sessionId=url.searchParams.get('sessionId') ?? undefined;
        if (sessionId!==undefined) {
          if (url.searchParams.getAll('sessionId').length!==1 || !/^[0-9a-f-]{36}$/.test(sessionId))
            throw new AppError('invalid_session');
          chat.store.session(sessionId);
          sessionVisible(sessionId);
        }
        const phoneFilter=url.searchParams.get('includePhone');
        if (phoneFilter!==null && (url.searchParams.getAll('includePhone').length!==1 ||
            !['0','1','true','false'].includes(phoneFilter)))
          throw new AppError('invalid_approval_filter');
        const includePhone = validPhoneOwnerToken(config, request.headers.authorization)
          && phoneFilter !== '0' && phoneFilter !== 'false';
        const hidden = hiddenSessions(chat.store,connectorActor);
        return json(response,200,{approvals:chat.approvals(sessionId,includePhone).filter((row) => !hidden.has(row.sessionId))});
      }
      const approvalReconcile = /^\/v1\/approvals\/([0-9a-f-]{36})\/reconcile$/.exec(path);
      if (method === 'POST' && approvalReconcile) {
        const id = approvalReconcile[1]!;
        const op = chat.store.operation(chat.store.approval(id).operationId);
        const actor = ownerActor(config, request.headers.authorization);
        if (!actor && (op.risk === PHONE_APPROVAL_RISK || request.headers.authorization !== undefined))
          throw new AppError('pairing_required', 401);
        const value = await body(request);
        sessionVisible(op.sessionId);
        return json(response, 200, chat.reconcileApproval(id, value, actor ?? localActor(config)));
      }
      const approval = /^\/v1\/approvals\/([0-9a-f-]{36})$/.exec(path);
      if (method === 'GET' && approval) {
        const sessionId=shortText(url.searchParams.get('sessionId')), turnId=shortText(url.searchParams.get('turnId'));
        const skill=projectChat?.skillApproval(approval[1]!,sessionId,turnId);
        if (skill) return json(response,200,{approval:skill});
        const row = chat.store.approval(approval[1]!);
        const op = chat.store.operation(row.operationId);
        sessionVisible(op.sessionId);
        if (op.risk === PHONE_APPROVAL_RISK && !validPhoneOwnerToken(config, request.headers.authorization)) {
          throw new AppError('pairing_required', 401);
        }
        return json(response,200,chat.approvalDetail(approval[1]!,sessionId,turnId));
      }
      if (method === 'POST' && approval) {
        if (request.headers.authorization !== undefined && !validPhoneOwnerToken(config, request.headers.authorization))
          throw new AppError('pairing_required', 401);
        const id = approval[1]!, value = await body(request);
        if (projectChat?.skillApproval(id)) return json(response,200,projectChat.decideSkill(id,value));
        const op = chat.store.operation(chat.store.approval(id).operationId);
        sessionVisible(op.sessionId);
        if (op.risk === PHONE_APPROVAL_RISK && !validPhoneOwnerToken(config, request.headers.authorization)) {
          throw new AppError('pairing_required', 401);
        }
        if (op.risk === HOUYUTING_RISK) {
          if (!development) throw new AppError('not_found', 404);
          return json(response, 200, development.decideHouyuting(id, value));
        }
        const actor = ownerActor(config, request.headers.authorization) ?? localActor(config);
        return json(response, 200, chat.decide(id, value, actor));
      }
      const audit = /^\/v1\/sessions\/([0-9a-f-]{36})\/audit$/.exec(path);
      if (method === 'GET' && audit) return json(response, 200, { records: chat.store.auditRecords(audit[1]!,
        validPhoneOwnerToken(config, request.headers.authorization)) });
      throw new AppError('not_found', 404);
    } catch (error) {
      if (error instanceof PhoneError) return json(response, 409, { error: error.code, message: error.message });
      if (error instanceof AppError) {
        const message = error.code==='team_already_delivered' ? '此团队任务已交付，不能作废。'
          : error.code==='team_invalidation_pending' ? '上一条团队任务正在作废，请稍后重新派工。' : undefined;
        return json(response, error.status, {error:error.code,...(message ? {message} : {})});
      }
      json(response, 500, { error: 'request_failed' });
    }
  };
}

export async function startServer(config: AppConfig, chat?: ConversationService, briefings?: MorningBriefingService, timetable?: TimetableService, weather?: Pick<WeatherService, 'today'>, reminders?: ReminderService, delivery?: DeliveryWorker, monitors?: MonitoringService, browsers?: BrowserTakeoverService, development?: DevelopmentService, files?: FileService, portability?: PortabilityService): Promise<Server> {
  if (config.phoneVirtualControl && (!chat || !/^[A-Za-z0-9_-]{43}$/.test(config.phoneToolToken ?? '') ||
      !validPhoneOwnerToken(config, `Bearer ${config.pairingToken ?? ''}`))) {
    throw new Error('Phone virtual control requires a conversation service and separate tool and owner credentials.');
  }
  if (config.phoneNodeReadPilot && (config.phoneVirtualControl || !chat ||
      !validPhoneOwnerToken(config, `Bearer ${config.pairingToken ?? ''}`))) {
    throw new Error('Phone node status pilot requires owner pairing and must run with phone virtual control disabled.');
  }
  const writeInstallations = config.phoneNodeWriteInstallations;
  if (writeInstallations && (config.phoneNodeReadPilot || config.phoneVirtualControl || !chat ||
      config.host !== '127.0.0.1' || config.port < 1 || config.llm.provider !== 'mock' ||
      !/^[A-Za-z0-9_-]{43}$/.test(config.phoneToolToken ?? '') ||
      !validPhoneOwnerToken(config, `Bearer ${config.pairingToken ?? ''}`))) {
    throw new Error('Scoped phone write pilot requires paired loopback mock H and a separate tool credential.');
  }
  const phoneAuthority = config.phoneVirtualControl || writeInstallations ? createPhoneWriteApprovalAuthority() : undefined;
  const phone = chat && !config.phoneNodeReadPilot && !writeInstallations ? new PhoneBridge(undefined, config.dataDir, {
    journal: new SqlitePhoneWriteJournal(chat.store), installations: new PhoneInstallations(chat.store),
    ...(phoneAuthority ? { authorizer: phoneAuthority.authorizer } : {}),
  }) : undefined;
  const nodeInstallations = chat && (config.phoneNodeReadPilot || writeInstallations) ? new PhoneInstallations(chat.store) : undefined;
  const scopedTransport = nodeInstallations && writeInstallations ? PhoneNodeTransport.scopedWrites(nodeInstallations, writeInstallations) : undefined;
  const scoped = scopedTransport && chat && phoneAuthority ? new ScopedPhoneWrites(chat.store, scopedTransport, phoneAuthority.authorizer) : undefined;
  const phoneApprovals = chat && phoneAuthority && (phone || scoped)
    ? new PhoneApprovals(chat.store, phone, phoneAuthority, config.briefing.timeZone, scoped) : undefined;
  const phoneNodes = nodeInstallations ? { transport: scopedTransport ?? PhoneNodeTransport.readOnly(nodeInstallations),
    installations: nodeInstallations } : undefined;
  let pollTeam: (()=>void) | undefined;
  const handler = apiHandler(config, chat, briefings, timetable, weather, reminders, delivery, monitors, browsers,
    development, files, portability, undefined, phone, phoneApprovals, poll => { pollTeam = poll; }, phoneNodes);
  const server = createServer((request, response) => { void handler(request, response); });
  const closePhone = async () => {
    if (phoneApprovals) {
      delivery?.attachPhoneApprovalPreview(undefined);
      phoneApprovals.close();
      chat?.attachPhoneApprovals(undefined);
    }
    await phone?.close();
    await phoneNodes?.transport.close();
  };
  phone?.attach(server);
  phoneNodes?.transport.attach(server);
  if (phone || phoneNodes) ownUpgradedTransport(server, closePhone);
  if (phoneApprovals) {
    chat?.attachPhoneApprovals(phoneApprovals);
    delivery?.attachPhoneApprovalPreview(operationId => Boolean(phoneApprovals.preview(operationId)));
  }
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  try { await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject); resolve();
    });
  }); } catch (error) { await closePhone(); throw error; }
  if (pollTeam) {
    const timer = setInterval(pollTeam,4000).unref();
    server.once('close',()=>clearInterval(timer));
    pollTeam();
  }
  return server;
}
