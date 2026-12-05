import type { OpenBaoSource } from './openbao-journal.js';
import { PILOT_CAPABILITY, PILOT_CONNECTION, PILOT_PURPOSE } from './pilot-contract.js';

export const QQ_PILOT_CAPABILITY = 'read_qq_inbox';
export const QQ_PILOT_COMMAND = '/qq inbox';
export const QQ_PILOT_PURPOSE = '只读专用 QQ 邮箱最新一封邮件的信封信息，不读取正文。';

export interface ConnectorOffer {
  connectionId: string;
  capability: string;
  purpose: string;
  /** When set, only one root may bind this credential version, including after revocation. */
  exclusivePrefix?: string;
  openBao?: OpenBaoSource;
}

export const SYNTHETIC_OFFER: ConnectorOffer = {
  connectionId: PILOT_CONNECTION, capability: PILOT_CAPABILITY, purpose: PILOT_PURPOSE,
};
