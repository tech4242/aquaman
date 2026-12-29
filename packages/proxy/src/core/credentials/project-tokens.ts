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
import type { CredentialStore } from './store.js';
import { OneAtATime } from './one-at-a-time.js';
import { RESERVED_SERVICE, PROJECT_TOKENS_KEY } from './reserved.js';

export const PROJECT_TOKEN_PREFIX = 'aqm_pt_';
const TOKEN = /^aqm_pt_[0-9a-f]{48}$/;
/** A token that is not known makes the record be read again, but not more often than this. */
const REREAD_MS = 5000;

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
  return folder.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 48) || 'project';
}

export class ProjectTokens {
  private readonly changes = new OneAtATime();
  private known: ProjectToken[] | null = null;
  private readAt = 0;
  private reading: Promise<void> | null = null;

  constructor(private store: CredentialStore) {}

  private async read(): Promise<ProjectToken[]> {
    const cached = this.store as CredentialStore & { getFresh?: (service: string, key: string) => Promise<string | null> };
    const raw = cached.getFresh ? await cached.getFresh(RESERVED_SERVICE, PROJECT_TOKENS_KEY) : await this.store.get(RESERVED_SERVICE, PROJECT_TOKENS_KEY);
    if (raw === null) return [];
    let parsed: { v?: unknown; tokens?: unknown } | null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    // A record that is not one is not written over either: it says where keys are.
    if (parsed?.v !== 1 || !Array.isArray(parsed.tokens)) throw new Error('The record of project tokens in the vault cannot be read. Run: aquaman doctor');
    const text = (v: unknown): boolean => typeof v === 'string' && v !== '';
    return (parsed.tokens as ProjectToken[]).filter((t) =>
      t !== null && typeof t === 'object' && typeof t.token === 'string' && TOKEN.test(t.token) && [t.id, t.project, t.service, t.key, t.file, t.name, t.address, t.made].every(text));
  }

  /** Reads the record if it was not read yet, or if `again` and the last reading is a while ago. */
  async load(again = false): Promise<void> {
    if (this.known !== null && !(again && Date.now() - this.readAt >= REREAD_MS)) return;
    this.reading ??= (async () => {
      try {
        this.known = await this.read();
        this.readAt = Date.now();
      } finally { this.reading = null; }
    })();
    await this.reading;
  }

  /** Forget the copy in memory; the next request reads the record. */
  forget(): void {
    this.known = null;
  }

  /** The record of the first of these texts that is a token, from memory. */
  find(presented: readonly string[]): ProjectToken | undefined {
    for (const text of presented) {
      if (!TOKEN.test(text)) continue;
      const hit = this.known?.find((t) => same(t.token, text));
      if (hit) return hit;
    }
    return undefined;
  }

  byId(id: string): ProjectToken | undefined {
    return this.known?.find((t) => t.id === id);
  }

  /** Every token there is, for the check that none of them goes upstream. */
  tokens(): string[] {
    return (this.known ?? []).map((t) => t.token);
  }

  async list(): Promise<ProjectToken[]> {
    await this.load();
    return [...this.known!];
  }

  private async change(alter: (now: ProjectToken[]) => ProjectToken[]): Promise<void> {
    const next = alter(await this.read());
    await this.store.set(RESERVED_SERVICE, PROJECT_TOKENS_KEY, JSON.stringify({ v: 1, tokens: next }));
    this.known = next;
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

  /** Ends a token at once. Returns its record, or undefined when there is none. */
  async remove(id: string): Promise<ProjectToken | undefined> {
    return this.changes.run(async () => {
      let gone: ProjectToken | undefined;
      const now = await this.read();
      gone = now.find((t) => t.id === id);
      if (gone) await this.change((all) => all.filter((t) => t.id !== id));
      return gone;
    });
  }
}
