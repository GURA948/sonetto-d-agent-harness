/** QQ Mail narrow read-only IMAP adapter: injected socket, fixed sequence
 * CAPABILITY -> LOGIN -> EXAMINE INBOX -> FETCH UIDs -> UID FETCH headers -> LOGOUT. */
import { schemaFingerprint } from "../catalog.js";
import type { CapabilityDefinition, ConnectorDefinition } from "../catalog.js";

export const QQ_MAIL_MAX_MESSAGES = 20, QQ_MAIL_LINE_BYTES = 8192, QQ_MAIL_TIMEOUT_MS = 8000;
export type QqMailErrorCode = "auth_failed" | "timeout" | "protocol_error" | "too_large" |
  "empty_inbox" | "test_message_not_found" | "ambiguous_test_message" | "read_state_changed";
export type QqMailStage = "tls" | "greeting" | "capability" | "login" | "examine" | "uid" |
  "search" | "flags_before" | "envelope" | "flags_after" | "logout";
export class QqMailError extends Error {
  readonly code: QqMailErrorCode;
  constructor(code: QqMailErrorCode) { super(`qq-mail: ${code}`); this.name = "QqMailError"; this.code = code; }
}
export interface ImapSocket {
  write(chunk: string): void; end(): void; onData(listener: (chunk: string | Buffer) => void): void;
  onClose(listener: () => void): void; onError(listener: (error: unknown) => void): void;
}
export interface ImapConnectOptions { readonly host: string; readonly port: number; readonly signal: AbortSignal }
export type ImapConnector = (options: ImapConnectOptions) => Promise<ImapSocket>;
export interface QqMailMessage { from: string; subject: string; date: string; messageId: string; size: number }
export interface QqMailInbox {
  readonly messages: QqMailMessage[];
  readonly seenBefore?: boolean;
  readonly seenAfter?: boolean;
}
export interface ReadInboxInput { user: string; authCode: string; signal: AbortSignal }
export interface QqMailOptions {
  connect: ImapConnector;
  maxMessages?: number;
  timeoutMs?: number;
  testSubject?: string;
  onStage?: (stage: QqMailStage) => void;
}
export interface QqMailAdapter { readonly definition: ConnectorDefinition; readInbox(input: ReadInboxInput): Promise<QqMailInbox> }

const QQ_READ_SCHEMA = { type: "object", additionalProperties: false, properties: {}, required: [] } as const;
const QQ_CAPABILITY: CapabilityDefinition = {
  capabilityId: "qq-mail.read-inbox", method: "read_inbox", access: "read",
  schemaDigest: schemaFingerprint(QQ_READ_SCHEMA), scope: "qq-mail.read",
  accountTypes: ["qq-mail"], idempotent: true, sensitiveFields: ["authCode"], maturity: "supported",
};
export const QQ_MAIL_DEFINITION: ConnectorDefinition = Object.freeze({
  kind: "qq-mail", vendor: "Tencent QQ Mail", adapterVersion: "p0-04a.1", sourceKind: "imap",
  docsUrl: "https://service.mail.qq.com/", termsUrl: "https://mail.qq.com/",
  authKind: "password", scope: "qq-mail.read", status: "supported", capabilities: Object.freeze([QQ_CAPABILITY]),
});

interface TaggedReply { status: "OK" | "NO" | "BAD"; text: string }
type Token = string | Token[];
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_RESPONSE_BYTES = 512 * 1024;
const EXISTS = /^\* (\d+) EXISTS$/im, TAGGED = /^(\S+) (OK|NO|BAD)\b/i;
const quote = (value: string): string => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const display = (value: string): string => value.replace(/[\r\n\t]+/g, " ").slice(0, 512);

function parseExists(text: string): number {
  const match = EXISTS.exec(text), count = Number(match?.[1]);
  if (match?.[1] === undefined || !Number.isSafeInteger(count) || count < 0) throw new QqMailError("protocol_error");
  return count;
}
function parseUids(text: string): number[] {
  return text.split("\r\n").flatMap((line) => {
    const fields = fetchFields(line);
    const uid = fields && fetchUid(fields);
    return uid ? [uid] : [];
  });
}

function uniqueSearchUid(text: string): number {
  const matches = text.split("\r\n").map(line => /^\* SEARCH(?: +([\d ]+))? *$/i.exec(line)).filter(match => match !== null);
  if (matches.length !== 1) throw new QqMailError("protocol_error");
  const ids = matches[0]?.[1]?.trim();
  if (!ids) throw new QqMailError("test_message_not_found");
  const uids = new Set<number>();
  for (const raw of ids.split(/ +/)) {
    const uid = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(uid) || uid > 0xffffffff) throw new QqMailError("protocol_error");
    uids.add(uid);
  }
  if (uids.size !== 1) throw new QqMailError("ambiguous_test_message");
  return uids.values().next().value!;
}

function tokens(source: string): Token[] {
  let index = 0;
  const skip = (): void => { while (source[index] === " ") index += 1; };
  const atom = (): string => {
    let out = "";
    while (index < source.length && !" ()".includes(source[index] ?? "")) { out += source[index] ?? ""; index += 1; }
    return out.toUpperCase() === "NIL" ? "" : out;
  };
  const value = (depth: number): Token => {
    if (depth > 16 || source[index] === ")") throw new QqMailError("protocol_error");
    skip();
    if (source[index] === "(") {
      index += 1;
      const list: Token[] = [];
      while (index < source.length) {
        skip();
        if (source[index] === ")") { index += 1; return list; }
        list.push(value(depth + 1));
      }
      throw new QqMailError("protocol_error");
    }
    if (source[index] !== '"') return atom();
    index += 1;
    let out = "";
    while (index < source.length && source[index] !== '"') {
      if (source[index] === "\\") index += 1;
      out += source[index] ?? "";
      index += 1;
    }
    if (source[index] !== '"') throw new QqMailError("protocol_error");
    index += 1;
    return out;
  };
  const result: Token[] = [];
  while (index < source.length) { skip(); if (index < source.length) result.push(value(0)); }
  return result;
}

function fetchFields(line: string): Map<string, Token> | undefined {
  const prefix = /^\* \d+ FETCH (?=\()/i.exec(line);
  if (!prefix) return;
  const parsed = tokens(line.slice(prefix[0].length));
  const [fields] = parsed;
  if (parsed.length !== 1 || !Array.isArray(fields) || fields.length % 2) throw new QqMailError("protocol_error");
  const result = new Map<string, Token>();
  for (let index = 0; index < fields.length; index += 2) {
    const key = fields[index], value = fields[index + 1];
    if (typeof key !== "string" || value === undefined || result.has(key.toUpperCase())) throw new QqMailError("protocol_error");
    result.set(key.toUpperCase(), value);
  }
  return result;
}

function fetchUid(fields: Map<string, Token>): number | undefined {
  const raw = fields.get("UID");
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return;
  const uid = Number(raw);
  if (Number.isSafeInteger(uid) && uid <= 0xffffffff) return uid;
}

function parseSeen(text: string, uid: number): boolean {
  const replies = text.split("\r\n").map(fetchFields).filter(fields => fields && fetchUid(fields) === uid && fields.has("FLAGS"));
  const flags = replies[0]?.get("FLAGS");
  if (replies.length !== 1 || !Array.isArray(flags) || flags.some(flag => typeof flag !== "string")) {
    throw new QqMailError("protocol_error");
  }
  return flags.some(flag => typeof flag === "string" && flag.toLowerCase() === "\\seen");
}

function parseFetchLine(line: string): { uid: number; message: QqMailMessage } | null {
  const fields = fetchFields(line);
  if (!fields) return null;
  const uid = fetchUid(fields), envelope = fields.get("ENVELOPE");
  if (uid === undefined || !Array.isArray(envelope)) return null;
  const rawSize = fields.get("RFC822.SIZE"), rawDate = fields.get("INTERNALDATE");
  if (typeof rawSize !== "string" || !/^\d+$/.test(rawSize) || typeof rawDate !== "string" || !rawDate.trim() || envelope.length !== 10)
    throw new QqMailError("protocol_error");
  const size = Number(rawSize);
  if (!Number.isSafeInteger(size) || size < 0) throw new QqMailError("protocol_error");
  const subject = typeof envelope[1] === "string" ? envelope[1] : "";
  const addresses = Array.isArray(envelope[2]) ? envelope[2] : [];
  const first: Token[] = Array.isArray(addresses[0]) ? addresses[0] : [];
  const mailbox = typeof first[2] === "string" ? first[2] : "";
  const host = typeof first[3] === "string" ? first[3] : "";
  const messageId = typeof envelope[9] === "string" ? envelope[9] : "";
  return {
    uid,
    message: {
      from: display(mailbox !== "" && host !== "" ? `${mailbox}@${host}` : mailbox || host),
      subject: display(subject), date: display(rawDate), messageId: display(messageId), size,
    },
  };
}

function createSession(socket: ImapSocket, signal: AbortSignal) {
  let buffer = Buffer.alloc(0), received = 0, logical = "", queued: string[] = [], counter = 0, closed = false;
  let waiter: { tag: string | null; resolve: (reply: TaggedReply) => void; reject: (error: QqMailError) => void } | null = null;

  const fail = (error: QqMailError): void => {
    if (closed) return;
    closed = true;
    const active = waiter;
    waiter = null;
    active?.reject(error);
  };
  const handleLine = (line: string): void => {
    queued.push(line);
    if (/^\* BYE\b/i.test(line)) { fail(new QqMailError("protocol_error")); return; }
    if (waiter === null) return;
    if (waiter.tag === null) {
      if (!/^\* (OK|PREAUTH)\b/i.test(line)) return;
      const active = waiter; waiter = null; active.resolve({ status: "OK", text: queued.join("\r\n") }); queued = [];
      return;
    }
    const tagMatch = TAGGED.exec(line);
    if (tagMatch?.[1] !== waiter.tag) return;
    const status = (tagMatch[2] ?? "BAD").toUpperCase() as "OK" | "NO" | "BAD";
    const active = waiter; waiter = null;
    const text = queued.join("\r\n"); queued = [];
    active.resolve({ status, text });
  };

  socket.onData((chunk) => {
    if (closed) return;
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    received += data.length;
    if (received > MAX_RESPONSE_BYTES) { fail(new QqMailError("too_large")); return; }
    buffer = Buffer.concat([buffer, data]);
    while (!closed) {
      const crlf = buffer.indexOf("\r\n");
      if (crlf < 0) {
        if (buffer.length > QQ_MAIL_LINE_BYTES) fail(new QqMailError("too_large"));
        return;
      }
      if (crlf > QQ_MAIL_LINE_BYTES) { fail(new QqMailError("too_large")); return; }
      const line = buffer.toString("utf8", 0, crlf);
      const marker = /\{(\d+)\}$/.exec(line);
      if (marker?.[1] !== undefined) {
        const size = Number(marker[1]);
        if (!Number.isSafeInteger(size) || size > QQ_MAIL_LINE_BYTES) { fail(new QqMailError("too_large")); return; }
        const start = crlf + 2;
        if (buffer.length - start < size) return;
        const literal = buffer.toString("utf8", start, start + size); buffer = buffer.subarray(start + size);
        logical += `${line.slice(0, marker.index)}"${literal.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ")}"`;
        if (Buffer.byteLength(logical, "utf8") > QQ_MAIL_LINE_BYTES * 2) { fail(new QqMailError("too_large")); return; }
        continue;
      }
      buffer = buffer.subarray(crlf + 2);
      logical += line;
      const complete = logical; logical = "";
      if (Buffer.byteLength(complete, "utf8") > QQ_MAIL_LINE_BYTES * 2) { fail(new QqMailError("too_large")); return; }
      handleLine(complete);
    }
  });
  socket.onClose(() => fail(new QqMailError("protocol_error")));
  socket.onError(() => fail(new QqMailError("protocol_error")));

  const onAbort = (): void => { fail(new QqMailError("timeout")); try { socket.end(); } catch { /* already closed */ } };
  if (signal.aborted) queueMicrotask(onAbort);
  else signal.addEventListener("abort", onAbort, { once: true });

  const send = (verb: string): Promise<TaggedReply> => new Promise<TaggedReply>((resolve, reject) => {
    if (closed || waiter !== null) { reject(new QqMailError("protocol_error")); return; }
    const tag = `a${++counter}`;
    waiter = { tag, resolve, reject };
    try { socket.write(`${tag} ${verb}\r\n`); }
    catch { waiter = null; reject(new QqMailError("protocol_error")); }
  });

  return {
    hello: () => new Promise<void>((resolve, reject) => {
      if (closed) { reject(new QqMailError("protocol_error")); return; }
      if (queued.some((line) => /^\* (OK|PREAUTH)\b/i.test(line))) { queued = []; resolve(); return; }
      waiter = { tag: null, resolve: () => resolve(), reject };
    }),
    async command(verb: string, options?: { auth?: boolean }): Promise<string> {
      const reply = await send(verb);
      if (reply.status !== "OK") throw new QqMailError(options?.auth === true ? "auth_failed" : "protocol_error");
      return reply.text;
    },
    dispose(): void {
      signal.removeEventListener("abort", onAbort);
      try { socket.end(); } catch { /* already closed */ }
    },
  };
}

export function createQqMailAdapter(options: QqMailOptions): QqMailAdapter {
  if (typeof options?.connect !== "function") throw new TypeError("connect must be a function");
  const requested = options.maxMessages ?? 10;
  const maxMessages = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, QQ_MAIL_MAX_MESSAGES) : 10;
  const testSubject = options.testSubject;
  if (testSubject !== undefined && (maxMessages !== 1 || !/^[ -~]{1,80}$/.test(testSubject))) {
    throw new TypeError("operator proof requires one message and a bounded subject");
  }
  const requestedTimeout = options.timeoutMs ?? QQ_MAIL_TIMEOUT_MS;
  const timeoutMs = Number.isSafeInteger(requestedTimeout) && requestedTimeout >= 1
    ? Math.min(requestedTimeout, 60_000) : QQ_MAIL_TIMEOUT_MS;

  async function readInbox(input: ReadInboxInput): Promise<QqMailInbox> {
    const { user, authCode, signal } = input;
    if (typeof user !== "string" || typeof authCode !== "string" || user.length === 0 || authCode.length === 0
      || user.length > 254 || authCode.length > 128 || CONTROL_CHARS.test(user) || CONTROL_CHARS.test(authCode)) {
      throw new QqMailError("protocol_error");
    }
    const total = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let socket: ImapSocket;
    options.onStage?.("tls");
    try {
      socket = await options.connect({ host: "imap.qq.com", port: 993, signal: total });
    } catch {
      throw new QqMailError(total.aborted ? "timeout" : "protocol_error");
    }
    const session = createSession(socket, total);
    try {
      options.onStage?.("greeting");
      await session.hello();
      options.onStage?.("capability");
      await session.command("CAPABILITY");
      options.onStage?.("login");
      await session.command(`LOGIN ${quote(user)} ${quote(authCode)}`, { auth: true });
      options.onStage?.("examine");
      const examined = await session.command("EXAMINE INBOX");
      if (/\[READ-WRITE\]/i.test(examined)) throw new QqMailError("protocol_error");
      const exists = parseExists(examined);
      if (testSubject !== undefined && exists === 0) throw new QqMailError("empty_inbox");
      let messages: QqMailMessage[] = [];
      let seenBefore: boolean | undefined, seenAfter: boolean | undefined;
      if (exists > 0) {
        const count = Math.min(exists, maxMessages);
        let uids: number[];
        if (testSubject !== undefined) {
          options.onStage?.("search");
          uids = [uniqueSearchUid(await session.command(`UID SEARCH SUBJECT ${quote(testSubject)}`))];
        } else {
          options.onStage?.("uid");
          uids = [...new Set(parseUids(await session.command(`FETCH ${exists - count + 1}:* (UID)`)))]
            .sort((left, right) => left - right).slice(-count);
        }
        if (uids.length !== count) throw new QqMailError("protocol_error");
        const uid = uids[0]!;
        if (testSubject !== undefined) {
          options.onStage?.("flags_before");
          seenBefore = parseSeen(await session.command(`UID FETCH ${uid} (UID FLAGS)`), uid);
        }
        options.onStage?.("envelope");
        const reply = await session.command(`UID FETCH ${uids.join(",")} (ENVELOPE INTERNALDATE RFC822.SIZE)`);
        const parsed = reply.split("\r\n").map(parseFetchLine)
          .filter((item): item is { uid: number; message: QqMailMessage } => item !== null)
          .sort((left, right) => left.uid - right.uid);
        if (parsed.length !== count || parsed.some((item, index) => item.uid !== uids[index])) throw new QqMailError("protocol_error");
        if (testSubject !== undefined) {
          options.onStage?.("flags_after");
          seenAfter = parseSeen(await session.command(`UID FETCH ${uid} (UID FLAGS)`), uid);
          if (seenBefore !== seenAfter) throw new QqMailError("read_state_changed");
        }
        messages = parsed.map((item) => item.message);
      }
      options.onStage?.("logout");
      try { await session.command("LOGOUT"); } catch { /* closing anyway */ }
      return { messages, ...(seenBefore !== undefined && seenAfter !== undefined ? { seenBefore, seenAfter } : {}) };
    } catch (error) {
      if (error instanceof QqMailError) throw error;
      throw new QqMailError(total.aborted ? "timeout" : "protocol_error");
    } finally {
      session.dispose();
    }
  }

  return { definition: QQ_MAIL_DEFINITION, readInbox };
}
