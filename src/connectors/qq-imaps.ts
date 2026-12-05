import { checkServerIdentity, connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import type { ImapConnector } from './adapters/qq-mail.js';

const HOST = 'imap.qq.com', PORT = 993;

/** The optional dialer is only for trusted in-process tests. Product configuration cannot override this endpoint. */
export function qqImapsTransport(dial: (options: ConnectionOptions) => TLSSocket = connect): ImapConnector {
  return ({ host, port, signal }) => {
    if (host !== HOST || port !== PORT || signal.aborted) return Promise.reject(new Error('qq_imaps_unavailable'));
    return new Promise((resolve, reject) => {
      const socket = dial({ host: HOST, port: PORT, servername: HOST, minVersion: 'TLSv1.2', rejectUnauthorized: true,
        checkServerIdentity: (_hostname, certificate) => checkServerIdentity(HOST, certificate) });
      socket.pause(); // The greeting is consumed only after secureConnect and adapter listener installation.
      const abort = () => socket.destroy(new Error('qq_imaps_aborted'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      socket.on('error', () => reject(new Error('qq_imaps_unavailable')));
      socket.once('close', () => {
        signal.removeEventListener('abort', abort);
        reject(new Error('qq_imaps_unavailable'));
      });
      socket.once('secureConnect', () => {
        if (!socket.authorized || signal.aborted) { abort(); return; }
        resolve({
          write: chunk => { if (socket.destroyed || signal.aborted) throw new Error('qq_imaps_unavailable'); socket.write(chunk); },
          end: () => socket.destroy(),
          onData: callback => { socket.on('data', callback); socket.resume(); },
          onClose: callback => { socket.on('close', callback); },
          onError: callback => { socket.on('error', () => callback(new Error('qq_imaps_unavailable'))); },
        });
      });
    });
  };
}
