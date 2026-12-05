/** Minimal synthetic QQ IMAP server on 127.0.0.1:0 plus an injected-socket
 * connector. Real CRLF text; one FETCH response carries a subject literal.
 * Every client command is recorded so tests can prove the read-only set. */
import { connect, createServer } from "node:net";
import { once } from "node:events";

const quote = (value) => `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

function envelopeLine(message) {
  const subject = message.subject ?? "";
  const rendered = message.literal === true ? `{${Buffer.byteLength(subject)}}\r\n${subject}` : quote(subject);
  const from = message.from ?? { name: "Sender", mailbox: "sender", host: "example.invalid" };
  const date = message.date ?? "Mon, 05 Feb 2024 10:00:00 +0800";
  const messageId = `<${message.messageId ?? "fixture@example.invalid"}>`;
  return `* ${message.seq} FETCH (UID ${message.uid} ENVELOPE (${quote(date)} ${rendered} `
    + `((${quote(from.name)} NIL ${quote(from.mailbox)} ${quote(from.host)})) NIL NIL NIL NIL NIL NIL ${quote(messageId)}) `
    + `INTERNALDATE ${quote(date)} RFC822.SIZE ${message.size ?? 0})`;
}

function responder(socket, line, messages) {
  const tag = line.split(" ")[0], verb = line.slice(tag.length).trim();
  if (/^CAPABILITY$/i.test(verb)) return void socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY completed\r\n`);
  if (/^LOGIN /i.test(verb)) {
    const ok = line.includes(quote(socket.fixtureUser)) && line.includes(quote(socket.fixtureAuth));
    return void socket.write(ok ? `${tag} OK LOGIN completed\r\n`
      : `${tag} NO [AUTHENTICATIONFAILED] Login failed SEKRET-SERVER-TEXT\r\n`);
  }
  if (/^EXAMINE INBOX$/i.test(verb)) return void socket.write(`* ${messages.length} EXISTS\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
  if (/^FETCH (\d+):\* \(UID\)$/i.test(verb)) {
    const first = Number(/^FETCH (\d+):\*/i.exec(verb)[1]);
    const body = messages.filter((item) => item.seq >= first).map((item) => `* ${item.seq} FETCH (UID ${item.uid})`).join("\r\n");
    return void socket.write(`${body === "" ? "" : `${body}\r\n`}${tag} OK FETCH completed\r\n`);
  }
  if (/^UID FETCH /i.test(verb)) {
    const set = verb.slice("UID FETCH ".length).split(" (")[0];
    const wanted = new Set(set.split(",").flatMap((part) => {
      const range = /^(\d+):\*$/.exec(part);
      return range === null ? [Number(part)] : messages.map((item) => item.uid).filter((uid) => uid >= Number(range[1]));
    }));
    const body = messages.filter((item) => wanted.has(item.uid)).map(envelopeLine).join("\r\n");
    return void socket.write(`${body === "" ? "" : `${body}\r\n`}${tag} OK UID FETCH completed\r\n`);
  }
  if (/^LOGOUT$/i.test(verb)) {
    socket.write(`* BYE fixture logging out\r\n${tag} OK LOGOUT completed\r\n`);
    socket.end();
    return;
  }
  socket.write(`${tag} BAD unsupported\r\n`);
}

export async function startImapFixture({ messages = [], user = "fixture@qq.invalid",
  authCode = "fixture-auth-code", mode = "normal" } = {}) {
  const commands = [];
  const server = createServer((socket) => {
    socket.fixtureUser = user; socket.fixtureAuth = authCode;
    socket.setEncoding("utf8");
    socket.on("error", () => { /* client may leave mid-response */ });
    socket.write("* OK [CAPABILITY IMAP4rev1] synthetic loopback\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        commands.push(line);
        if (mode !== "silent") { try { responder(socket, line, messages); } catch { /* client already ended */ } }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port, user, authCode, commands,
    async close() {
      server.closeAllConnections?.(); await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function createLoopbackConnector(port) {
  return ({ signal }) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("aborted")); return; }
    const socket = connect(port, "127.0.0.1");
    const onAbort = () => { socket.destroy(); reject(new Error("aborted")); };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("error", (error) => { signal.removeEventListener("abort", onAbort); reject(error); });
    socket.once("connect", () => {
      signal.removeEventListener("abort", onAbort);
      socket.setEncoding("utf8");
      resolve({
        write: (chunk) => { socket.write(chunk); }, end: () => { socket.end(); },
        onData: (listener) => { socket.on("data", listener); },
        onClose: (listener) => { socket.on("close", listener); },
        onError: (listener) => { socket.on("error", listener); },
      });
    });
  });
}
