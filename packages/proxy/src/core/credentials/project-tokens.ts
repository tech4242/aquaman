/**
 * The tokens that stand in projects' files where their keys were.
 *
 * A token forwards requests to one service with one stored key, and does
 * nothing else: it opens no other endpoint and no other service, and it is
 * worth nothing off this machine. Each is made for one variable in one file
 * after a person agreed to the move, so it can be taken back without touching
 * any other project, and the audit log names the project it belongs to.
 *
 * The record is one item in the vault under the reserved service, and a copy
 * of it in memory answers the requests. The proxy that moves keys is the one
 * that writes it; another proxy finds a token it does not know by reading the
 * record again, at most once in a while.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fresh, type CredentialStore } from './store.js';
import { OneAtATime } from './one-at-a-time.js';
import { isVaultLocked } from './vault-lock.js';
import { RESERVED_SERVICE, PROJECT_TOKENS_KEY } from './reserved.js';

export const PROJECT_TOKEN_PREFIX = 'aqm_pt_';
const TOKEN = /^aqm_pt_[0-9a-f]{48}$/;
/** A project's token or an agent host's, anywhere in a text. */
export const LOCAL_TOKEN_ANYWHERE = /aqm_(?:pt|lb)_[0-9a-f]{48}/;
/** A token that is not known makes the record be read again, but not more often than this. */
const REREAD_MS = 5000;
const REREAD_MAX_MS = 15 * 60_000;
const FAILED_MAX_MS = 2 * 60_000;

export interface ProjectToken {
  /** What commands and the audit log call it; not a secret. */
  id: string;
  token: string;
  /** Unique among the records of one vault, so the audit log tells two folders of one name apart. */
  project: string;
  service: string;
  /** The vault key requests with this token get. */
  key: string;
  file: string;
  /** The variable the token stands under. */
  name: string;
  /** The variable that carries the proxy's address, on a line aquaman added. */
  address: string;
  made: string;
  /** Taken back by the person: it opens nothing, and the record only says where the key can be put back. */
  ended?: true;
}

export function isProjectToken(text: string): boolean {
  return TOKEN.test(text);
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A folder's name as it is written into the record: plain, short, never empty. */
export function projectLabel(folder: string): string {
  const plain = folder.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-');
  let from = 0, to = plain.length;
  while (from < to && '-.'.includes(plain[from]!)) from++;
  while (to > from && '-.'.includes(plain[to - 1]!)) to--;
  return plain.slice(from, to).slice(0, 48) || 'project';
}

export class ProjectTokens {
  private readonly changes = new OneAtATime();
  private known: ProjectToken[] | null = null;
  private readAt = 0;
  private wait = REREAD_MS;
  private failed: unknown = null;
  private reading: Promise<void> | null = null;

  constructor(private store: CredentialStore) {}

  private async read(): Promise<ProjectToken[]> {
    const raw = await fresh(this.store, RESERVED_SERVICE, PROJECT_TOKENS_KEY);
    if (raw === null) return [];
    let parsed: { v?: unknown; tokens?: unknown } | null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    // A record that is not one is not written over either: it says where keys are.
    if (parsed?.v !== 1 || !Array.isArray(parsed.tokens)) throw new Error('The record of project tokens in the vault cannot be read. Run: aquaman doctor');
    const text = (v: unknown): boolean => typeof v === 'string' && v !== '';
    return (parsed.tokens as ProjectToken[]).filter((t) =>
      t !== null && typeof t === 'object' && typeof t.token === 'string' && TOKEN.test(t.token) && [t.id, t.project, t.service, t.key, t.file, t.name, t.address, t.made].every(text));
  }

  /**
   * Reads the record if it was not read yet, or if `again` and the last
   * reading is a while ago. Whoever can reach the listener can ask for this
   * with a made-up token, and a reading can start the vault's tool, which may
   * ask the person: so every reading that did not help makes the wait before
   * the next one longer, and a vault that failed is not asked again at once.
   * A reading waits its turn among the changes, so that it never puts back
   * what a change just took away.
   */
  async load(again = false): Promise<void> {
    const waited = Date.now() - this.readAt >= this.wait;
    if (this.known !== null && !(again && waited)) return;
    if (this.failed !== null && !waited) throw this.failed;
    this.reading ??= this.changes.run(async () => {
      const before = this.known;
      try {
        this.known = await this.read();
        const news = before === null || this.known.some((t) => !before.some((b) => b.token === t.token));
        this.wait = news ? REREAD_MS : Math.min(this.wait * 2, REREAD_MAX_MS);
        this.failed = null;
      } catch (err) {
        // A locked vault answers without starting anything, and may be open the next moment.
        if (!isVaultLocked(err)) {
          this.wait = this.failed === null ? REREAD_MS : Math.min(this.wait * 2, FAILED_MAX_MS);
          this.failed = err;
        }
        throw err;
      } finally {
        this.readAt = Date.now();
        this.reading = null;
      }
    });
    await this.reading;
  }

  /** Forget the copy in memory; the next request reads the record. */
  forget(): void {
    this.known = null;
    this.failed = null;
    this.wait = REREAD_MS;
  }

  /** The record of the first of these texts that is a token, from memory. */
  find(presented: readonly string[]): ProjectToken | undefined {
    for (const text of presented) {
      if (!TOKEN.test(text)) continue;
      const hit = this.known?.find((t) => !t.ended && same(t.token, text));
      if (hit) return hit;
    }
    return undefined;
  }

  byId(id: string): ProjectToken | undefined {
    return this.known?.find((t) => t.id === id && !t.ended);
  }

  /** Whether a token that was good before has been ended since. A list that is not in memory says nothing. */
  isEnded(id: string): boolean {
    return this.known !== null && this.byId(id) === undefined;
  }

  async list(): Promise<ProjectToken[]> {
    await this.load();
    return [...this.known!];
  }

  private async change(alter: (now: ProjectToken[]) => ProjectToken[]): Promise<void> {
    const next = alter(await this.read());
    await this.store.set(RESERVED_SERVICE, PROJECT_TOKENS_KEY, JSON.stringify({ v: 1, tokens: next }));
    this.known = next;
    this.failed = null;
    this.wait = REREAD_MS;
    this.readAt = Date.now();
  }

  /** Makes a token for one variable of one file. An earlier one for the same place ends. */
  async make(of: Omit<ProjectToken, 'id' | 'token' | 'made'>): Promise<ProjectToken> {
    let made!: ProjectToken;
    await this.changes.run(() => this.change((now) => {
      const others = now.filter((t) => t.file !== of.file || t.name !== of.name);
      // Keys of one project share its name; another folder of the same name gets a number.
      const folder = (file: string): string => file.slice(0, file.lastIndexOf('/'));
      const taken = new Set(others.filter((t) => folder(t.file) !== folder(of.file)).map((t) => t.project));
      const label = projectLabel(of.project);
      let project = others.find((t) => folder(t.file) === folder(of.file))?.project ?? label;
      for (let n = 2; taken.has(project); n++) project = `${label}-${n}`;
      made = { ...of, project, id: randomBytes(4).toString('hex'), token: `${PROJECT_TOKEN_PREFIX}${randomBytes(24).toString('hex')}`, made: new Date().toISOString() };
      return [...others, made];
    }));
    return made;
  }

  /** Ends a token at once and keeps its record, which says where its key can be put back. */
  async end(id: string): Promise<void> {
    await this.alter(id, (all) => all.map((t) => (t.id === id ? { ...t, ended: true as const } : t)));
  }

  /** Ends a token at once and forgets it. */
  async remove(id: string): Promise<void> {
    await this.alter(id, (all) => all.filter((t) => t.id !== id));
  }

  private alter(id: string, how: (all: ProjectToken[]) => ProjectToken[]): Promise<void> {
    return this.changes.run(async () => {
      // From memory first: it stops working even if the vault cannot be reached.
      if (this.known) this.known = how(this.known);
      const now = await this.read();
      if (now.some((t) => t.id === id)) await this.change(how);
      else this.known = now;
    });
  }
}
