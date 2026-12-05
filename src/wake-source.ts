import type { AppConfig } from './config.js';
import type { StateStore } from './state.js';
import { privateDirectory, readLocal } from './local-files.js';
import { strictFields } from './timetable-import.js';
import { WakeBook, wakeDigest } from './wake.js';
import type { DshHost } from './dsh-host.js';

/** One application-owned timer for the approved daily clock and the registered file. */
export class WakeSourceWorker {
  private readonly book: WakeBook;
  private timer: NodeJS.Timeout | undefined;
  private root: string | undefined;
  private ensuring: Promise<void> | undefined;

  constructor(store: StateStore, private readonly config: AppConfig, now = Date.now, private readonly host?: DshHost) {
    this.book = new WakeBook(store, now);
  }

  tick(): void {
    this.book.tickChat(this.config);
    this.observeFile();
    if (!this.ensuring && this.host?.automatedWake && this.book.claimChat(this.config)) {
      this.ensuring = this.host.ensureStarted().catch(() => {
        this.book.failHostStart();
      }).catch(() => { /* Retain the claim if SQLite is temporarily unable to commit. */ })
        .finally(() => { this.ensuring = undefined; });
    }
  }

  private observeFile(): void {
    const name = this.config.wake.fileName;
    if (!name) return;
    let revision: number, fingerprint: string;
    try {
      const root = privateDirectory(this.config.dataDir, ['wake-sources']);
      this.root ??= root;
      if (root !== this.root) return;
      const raw = strictFields(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readLocal(root, name, 4096))), ['revision', 'value']);
      if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0 ||
        typeof raw.value !== 'string' || raw.value.length > 512) return;
      revision = raw.revision;
      fingerprint = wakeDigest(raw.value);
    } catch { return; } // Missing, unsafe or partially written files cannot advance the cursor.
    this.book.observeChatFile(revision, fingerprint, this.config);
  }

  start(): void {
    if (this.timer) return;
    try { this.tick(); } catch { /* A rejected observation can be corrected without blocking startup. */ }
    this.timer = setInterval(() => { try { this.tick(); } catch { /* Retain the last accepted observation. */ } }, 1000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.ensuring;
  }
}
