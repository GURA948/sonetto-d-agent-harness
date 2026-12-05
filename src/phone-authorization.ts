import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isPhoneDisplayAction } from './phone-display.js';

export const PHONE_SCREEN_OBSERVATION_MAX_AGE_MS = 120_000;

/** Keep the Android UTF-16 limit and exclude direction controls before showing the exact text. */
export function validPhoneInputText(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 500 &&
    !/[\p{Cc}\p{Bidi_Control}\u200b-\u200d]/u.test(value);
}

/** Only server-trusted context belongs here. A device's self-reported hello is not a verified installation. */
export type PhoneWriteIntent = {
  action: string;
  params: Record<string, unknown>;
  timeoutMs: number;
  target: {
    connectionId: string;
    installationId?: string;
    observation?: { id: string; displayId: number; expiresAt: number };
    lifecycle?: { id: string; taskId: string; statusId: string; instanceId?: string; expiresAt: number };
  };
};

/** A successful call consumes the authorization synchronously, just before dispatch. */
export type PhoneWriteAuthorizer = {
  consume(input: PhoneWriteIntent, proof: string | undefined): boolean;
};

/** The deployed bridge has neither verified installations nor an authenticated per-intent decision producer. */
export const denyPhoneWrites: PhoneWriteAuthorizer = Object.freeze({ consume: () => false });

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Canonicalize the restricted JSON value, never relying on key insertion order or type coercion. */
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw new Error('phone_intent_invalid');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, item => canonical(item, depth + 1)).join(',') + ']';
  if (value && typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const fields = Object.getOwnPropertyDescriptors(value);
    return '{' + Object.keys(fields).sort().map(key => {
      const field = fields[key]!;
      if (!field.enumerable || !('value' in field)) throw new Error('phone_intent_invalid');
      return JSON.stringify(key) + ':' + canonical(field.value, depth + 1);
    }).join(',') + '}';
  }
  throw new Error('phone_intent_invalid');
}

function binding(intent: PhoneWriteIntent, now: number) {
  const { target, action, params, timeoutMs } = intent;
  const { observation, lifecycle } = target;
  const scope = observation ?? lifecycle;
  if (!validId(target.connectionId) || !validId(target.installationId) || !scope ||
      !validId(scope.id) || !Number.isSafeInteger(scope.expiresAt) ||
      scope.expiresAt <= now || scope.expiresAt > now + PHONE_SCREEN_OBSERVATION_MAX_AGE_MS ||
      !/^[a-z][a-zA-Z0-9_.]{0,63}$/.test(action) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60_000) return;
  if (lifecycle) {
    if (observation || !isPhoneDisplayAction(action) || !validId(lifecycle.taskId) || !validId(lifecycle.statusId) ||
        (action === 'display.create' ? lifecycle.instanceId !== undefined : !validId(lifecycle.instanceId))) return;
  } else if (!observation || isPhoneDisplayAction(action) || !Number.isSafeInteger(observation.displayId) ||
      observation.displayId < 0 || (Object.hasOwn(params, 'displayId') ? params.displayId : 0) !== observation.displayId) return;
  try {
    const command = canonical(params);
    if (Buffer.byteLength(command) > 32_768) return;
    const observationKey = JSON.stringify([target.installationId, target.connectionId, lifecycle ? 'display' : 'observation', scope.id]);
    const context = lifecycle ? [lifecycle.taskId, lifecycle.statusId, lifecycle.instanceId ?? null] : [observation!.displayId];
    return {
      observationKey,
      expiresAt: scope.expiresAt,
      intentHash: hash(JSON.stringify([observationKey, context, scope.expiresAt, action, command, timeoutMs])),
    };
  } catch {
    return;
  }
}

type Grant = { expiresAt: number; intentHash: Buffer; proofHash: Buffer | null };

/**
 * In-process capability for a trusted owner decision producer only. This factory has
 * no HTTP route or model integration. The caller must verify both the owner decision
 * and installation, and take the context from the live bridge, not the requester.
 */
export function createPhoneWriteApprovalAuthority(now: () => number = Date.now) {
  const grants = new Map<string, Grant>();
  const authorizer: PhoneWriteAuthorizer = Object.freeze({
    consume(intent: PhoneWriteIntent, proof: string | undefined) {
      if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
      const bound = binding(intent, now());
      if (!bound) return false;
      const grant = grants.get(bound.observationKey);
      if (!grant?.proofHash || !timingSafeEqual(grant.intentHash, bound.intentHash) ||
          !timingSafeEqual(grant.proofHash, hash(proof))) return false;
      // Preserve a proof-free tombstone until the observation expires: issuing again on
      // the same screen observation must not revive an already consumed grant.
      grant.proofHash = null;
      return true;
    },
  });
  return Object.freeze({
    authorizer,
    approveConfirmed(intent: PhoneWriteIntent): string | undefined {
      const at = now();
      for (const [key, grant] of grants) if (grant.expiresAt <= at) grants.delete(key);
      const bound = binding(intent, at);
      if (!bound || grants.has(bound.observationKey) || grants.size >= 32) return;
      const proof = randomBytes(32).toString('base64url');
      grants.set(bound.observationKey, { expiresAt: bound.expiresAt, intentHash: bound.intentHash, proofHash: hash(proof) });
      return proof;
    },
  });
}
