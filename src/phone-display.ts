import { AppError } from './errors.js';

export const PHONE_DISPLAY_ACTIONS = ['display.create', 'display.launch', 'display.release'] as const;
export const SCOPED_PHONE_DISPLAY_SIZE = Object.freeze({ width: 800, height: 1200, densityDpi: 240 });
export const PHONE_INSTALLATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type PhoneDisplayAction = typeof PHONE_DISPLAY_ACTIONS[number];
export type PhoneDisplayRequest =
  | { action: 'display.create'; params: { width: number; height: number; densityDpi: number } }
  | { action: 'display.launch'; params: { displayId: number; packageName: string } }
  | { action: 'display.release'; params: { displayId: number } };

export function isPhoneDisplayAction(value: unknown): value is PhoneDisplayAction {
  return (PHONE_DISPLAY_ACTIONS as readonly unknown[]).includes(value);
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function validPhonePackage(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(value);
}

/** Accept task parameters. Device instance and session identities come from the bridge. */
export function parsePhoneDisplayRequest(action: unknown, value: unknown): PhoneDisplayRequest {
  if (isPhoneDisplayAction(action) && value && typeof value === 'object' && !Array.isArray(value)) {
    const { width, height, densityDpi, displayId, packageName } = value as Record<string, unknown>;
    const count = Object.keys(value).length;
    if (action === 'display.create' && count === 3 && integer(width, 320, 1920) &&
        integer(height, 320, 2400) && integer(densityDpi, 120, 640)) return { action, params: { width, height, densityDpi } };
    if (integer(displayId, 1, 2_147_483_647)) {
      if (action === 'display.launch' && count === 2 && validPhonePackage(packageName)) return { action, params: { displayId, packageName } };
      if (action === 'display.release' && count === 1) return { action, params: { displayId } };
    }
  }
  throw new AppError('invalid_phone_request');
}

export type PhoneDisplayCreate = Extract<PhoneDisplayRequest, { action: 'display.create' }>;

export function parseScopedPhoneDisplayCreate(action: unknown, params: unknown): PhoneDisplayCreate {
  const request = parsePhoneDisplayRequest(action, params);
  const size = SCOPED_PHONE_DISPLAY_SIZE;
  if (request.action !== 'display.create' || request.params.width !== size.width ||
      request.params.height !== size.height || request.params.densityDpi !== size.densityDpi) {
    throw new AppError('phone_action_unavailable', 409);
  }
  return request;
}

export function positiveDisplay(value: unknown): value is number { return integer(value, 1, 2_147_483_647); }
export function opaqueDisplayKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

export function createdPhoneDisplay(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { created, displayId, displayInstanceId, sessionId } = value as Record<string, unknown>;
  if (created === true && positiveDisplay(displayId) && opaqueDisplayKey(displayInstanceId) && opaqueDisplayKey(sessionId)) {
    return { result: { created: true, displayId, displayInstanceId }, sessionId };
  }
}
