// File-backed dinner store. Writes are serialized twice: an in-process queue
// per dinner and a cross-process lock directory, because the Gateway plugin and
// the host console are separate processes. Each write re-reads the latest file,
// applies one engine transition, checks the version only moves forward, and
// replaces the file atomically. Cards and the board are re-rendered after it.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { renderBoard } from './board.ts';
import type { Clock } from './clock.ts';
import { clockNow } from './clock.ts';
import type { DinnerState, DraftInput, DraftResult } from './engine.ts';
import { createDinner, idProblem, VigiliaError } from './engine.ts';
import type { Minute } from './model.ts';

const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/** Card file name for a recipient: the host or a validated person id, nothing else. */
function cardName(recipient: string): string {
  if (recipient !== 'host' && idProblem(recipient, 'person') !== null) {
    throw new VigiliaError('bad_id', `Refusing to write a card for "${recipient}".`);
  }
  return `${recipient}.json`;
}

/** Windows refuses to replace a file another process has open; retry briefly. */
export function replaceFile(tmp: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 40 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

export class DinnerStore {
  readonly root: string;
  private readonly wall: () => number;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(root: string, wall: () => number = Date.now) {
    this.root = root;
    this.wall = wall;
    mkdirSync(root, { recursive: true });
  }

  dir(dinnerId: string): string {
    if (!SAFE_ID.test(dinnerId) || RESERVED.test(dinnerId)) throw new VigiliaError('bad_id', 'Dinner ids use lowercase letters, digits and hyphens.');
    return join(this.root, dinnerId);
  }

  private file(dinnerId: string): string {
    return join(this.dir(dinnerId), 'state.json');
  }

  now(state: DinnerState): Minute {
    return clockNow(state.clock, this.wall());
  }

  read(dinnerId: string): DinnerState | null {
    const f = this.file(dinnerId);
    if (!existsSync(f)) return null;
    return JSON.parse(readFileSync(f, 'utf8')) as DinnerState;
  }

  /** Serialized read-modify-write. `fn` mutates a fresh copy; a thrown error discards it. */
  update<T>(dinnerId: string, fn: (state: DinnerState, now: Minute) => T): Promise<{ state: DinnerState; result: T }> {
    return this.serial(dinnerId, async () => {
      const release = await this.lock(dinnerId);
      try {
        const state = this.read(dinnerId);
        if (!state) throw new VigiliaError('no_dinner', `No dinner "${dinnerId}" yet. Paste the conversation first.`);
        const before = state.version;
        const result = fn(state, this.now(state));
        if (state.version < before) throw new VigiliaError('version_regressed', 'Refusing to write an older version.');
        if (state.version > before) this.write(state);
        return { state, result };
      } finally {
        release();
      }
    });
  }

  /**
   * Runs `fn` under the same queue and lock as `update`, with a fresh read of
   * the dinner, and writes nothing to it. For side files that must agree with
   * the state they were checked against, such as the outbound ledger.
   */
  withLock<T>(dinnerId: string, fn: (state: DinnerState | null, dir: string) => T): Promise<T> {
    return this.serial(dinnerId, async () => {
      const release = await this.lock(dinnerId);
      try {
        return fn(this.read(dinnerId), this.dir(dinnerId));
      } finally {
        release();
      }
    });
  }

  /**
   * Creates or replaces a dinner from a draft, under the lock. A replacement is
   * a new draft with its own identity: versions keep growing, so no proposal id
   * repeats, and consent given for the earlier draft cannot approve this one.
   */
  create(dinnerId: string, draft: DraftInput, clock: Clock): Promise<{ state: DinnerState | null; draft: DraftResult }> {
    return this.serial(dinnerId, async () => {
      const release = await this.lock(dinnerId);
      try {
        const previous = this.read(dinnerId);
        if (previous?.confirmed) {
          throw new VigiliaError('already_confirmed', 'This dinner is confirmed. Record changes with preview_change instead of a new draft.');
        }
        const now = clockNow(previous?.clock ?? clock, this.wall());
        const base = previous ? { version: previous.version, drafts: previous.drafts ?? 1 } : undefined;
        const out = createDinner(dinnerId, draft, now, previous?.clock ?? clock, base);
        if (out.state) {
          if (previous && out.state.version <= previous.version) throw new VigiliaError('version_regressed', 'Refusing to write an older version.');
          this.write(out.state);
        }
        return out;
      } finally {
        release();
      }
    });
  }

  private serial<T>(dinnerId: string, job: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(dinnerId) ?? Promise.resolve();
    const next = prev.then(job, job);
    this.queues.set(dinnerId, next.catch(() => undefined));
    return next;
  }

  private async lock(dinnerId: string): Promise<() => void> {
    const dir = this.dir(dinnerId);
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, '.lock');
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        mkdirSync(lock);
        return () => rmSync(lock, { recursive: true, force: true });
      } catch {
        try {
          if (this.wall() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { recursive: true, force: true });
        } catch { /* lock vanished */ }
        await sleep(25);
      }
    }
    throw new VigiliaError('busy', 'The dinner is busy. Try again.');
  }

  private write(state: DinnerState): void {
    const dir = this.dir(state.dinnerId);
    const tmp = join(dir, `state.json.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    replaceFile(tmp, this.file(state.dinnerId));
    // Cards and board are projections of the committed state file.
    const cards = join(dir, 'cards');
    mkdirSync(cards, { recursive: true });
    for (const [recipient, card] of Object.entries(state.cards)) {
      const name = cardName(recipient);
      const tmpCard = join(cards, `${name}.${process.pid}.tmp`);
      writeFileSync(tmpCard, JSON.stringify({ recipient, ...card, version: state.version }, null, 2));
      replaceFile(tmpCard, join(cards, name));
    }
    const html = join(dir, `board.html.${process.pid}.tmp`);
    writeFileSync(html, renderBoard(state, this.now(state)));
    replaceFile(html, join(dir, 'board.html'));
  }
}
