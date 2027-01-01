/**
 * Bitwarden credential backend using the `bw` CLI
 * Requires: Bitwarden CLI installed and logged in
 *
 * Session management: `bw` opens the vault with a session key that
 * `bw unlock` prints after a person typed the master password. This store
 * takes one from `BW_SESSION` in the environment it starts in, and a serving
 * process (`serving: true`) can also be handed one later (`adoptSession`,
 * reached through `aquaman unlock`). The session is kept in memory only and
 * goes to `bw` in its environment, never in its arguments.
 *
 * A serving process treats a locked vault as a state: it starts without a
 * session, and a session `bw` stops accepting (`bw lock`, `bw logout`, a
 * later `bw unlock`) puts it back there. Every read then throws
 * `VaultLockedError`. A one-shot command still refuses to start locked.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { vaultCliEnv, pinnedPath, runTool, ToolQueue, isVaultToolError } from '../vault-cli.js';
import type { CredentialStore, VaultFolder, VaultFolders } from '../store.js';
import type { ParsedLocator } from '../links.js';
import { VaultLockedError, isVaultLocked, type SessionAdoption, type VaultState } from '../vault-lock.js';

/** The vault could not be asked: locked, too much waiting, or the tool stopped. None of them is "not found". */
const vaultUnavailable = (err: unknown): boolean => isVaultLocked(err) || isVaultToolError(err);

export interface BitwardenStoreOptions {
  /** Folder name to store aquaman credentials (created if missing) */
  folder?: string;
  /** Organization ID (optional, for org vaults) */
  organizationId?: string;
  /** Collection ID (optional, for org collections) */
  collectionId?: string;
  /**
   * For a process that serves requests: start even when the vault is locked
   * or `bw` is logged out, and accept a session later.
   */
  serving?: boolean;
  /** For `open()`, which asks `bw` about the vault without holding the process up. */
  later?: boolean;
}

const DEFAULT_FOLDER = 'aquaman';
const ITEM_PREFIX = 'aquaman';

// Metadata key validation: must start with letter, only alphanum/underscore/hyphen
const SAFE_METADATA_KEY = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const BW_ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A session key is base64 text. Anything else is refused before `bw` is run,
 * so a caller cannot make this process start `bw` once per junk request or
 * put a line break into its environment.
 */
const SESSION_SHAPE = /^[A-Za-z0-9+/]{16,512}={0,2}$/;

/** What `bw` prints when a command needs the vault and it is not open, or nobody is logged in. */
const BW_LOCKED_OUTPUT = /Vault is locked\.|You are not logged in\./;

const SHELL_UNLOCK_FIX = 'Run: export BW_SESSION=$(bw unlock --raw)';

interface FoundItem { id: string; name: string; folderId?: string | null; collectionIds?: string[]; login?: { password?: string } }

/** Folders or collections as `bw` lists them; "No Folder" has no id. */
const named = (printed: string): VaultFolder[] =>
  (JSON.parse(printed) as Array<{ id: string | null; name: string }>).flatMap(({ id, name }) => (id ? [{ id, name }] : []));

interface BwStatus {
  status: 'unauthenticated' | 'locked' | 'unlocked';
  userId: string | null;
}

/**
 * Where `bw` may keep `data.json`, by the rule in its own start-up code: a
 * `bw-data` directory beside the program that runs (the `bw` binary, or the
 * interpreter of a `bw` that is a script), else `BITWARDENCLI_APPDATA_DIR`,
 * else the platform's directory. Which of the first two applies cannot be
 * told from outside, so all of them are watched.
 */
export function bwDataFiles(bwPath: string | null, env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  if (bwPath) {
    try {
      const real = fs.realpathSync(bwPath);
      dirs.push(path.join(path.dirname(real), 'bw-data'));
      const fd = fs.openSync(real, 'r');
      try {
        const head = Buffer.alloc(256);
        const first = head.toString('latin1', 0, fs.readSync(fd, head, 0, 256, 0)).split('\n')[0];
        const words = first.startsWith('#!') ? first.slice(2).trim().split(/\s+/) : [];
        const named = path.basename(words[0] ?? '') === 'env' ? words.slice(1).find((w) => !w.startsWith('-') && !w.includes('=')) : words[0];
        const candidates = !named ? [] : path.isAbsolute(named) ? [named] : (env['PATH'] ?? '').split(':').filter(Boolean).map((dir) => path.join(dir, named));
        for (const candidate of candidates) {
          try {
            dirs.push(path.join(path.dirname(fs.realpathSync(candidate)), 'bw-data'));
          } catch { /* not there */ }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch { /* a path that cannot be read adds nothing */ }
  }
  const home = env['HOME'] ?? '';
  if (env['BITWARDENCLI_APPDATA_DIR']) dirs.push(path.resolve(env['BITWARDENCLI_APPDATA_DIR']));
  else if (process.platform === 'darwin') dirs.push(path.join(home, 'Library/Application Support/Bitwarden CLI'));
  else if (env['XDG_CONFIG_HOME']) dirs.push(path.join(env['XDG_CONFIG_HOME'], 'Bitwarden CLI'));
  else dirs.push(path.join(home, '.config/Bitwarden CLI'));
  return [...new Set(dirs)].map((dir) => path.join(dir, 'data.json'));
}

export class BitwardenStore implements CredentialStore {
  private folder: string;
  private folderId: string | null = null;
  private organizationId?: string;
  private collectionId?: string;
  private session: string | null = null;
  private bwPath: string | null = null;
  private serving: boolean;
  private locked = false;
  /**
   * The account `bw` was logged in to when this process first saw one. A
   * session is only adopted for that account: handing one over must not be a
   * way to point a running daemon at a different vault.
   */
  private userId: string | null = null;

  constructor(options?: BitwardenStoreOptions) {
    this.folder = options?.folder || DEFAULT_FOLDER;
    this.organizationId = options?.organizationId;
    this.collectionId = options?.collectionId;
    this.serving = options?.serving === true;
    this.findBw();
    if (!options?.later) this.start();
  }

  private findBw(): void {
    try {
      const result = spawnSync('which', ['bw'], { encoding: 'utf-8', env: vaultCliEnv('bw') });
      this.bwPath = result.status === 0 ? pinnedPath(result.stdout) : null;
      if (!this.bwPath) {
        throw new Error('Bitwarden CLI (bw) not found. Install from: https://bitwarden.com/help/cli/');
      }
    } catch {
      throw new Error('Bitwarden CLI (bw) not found. Install from: https://bitwarden.com/help/cli/');
    }

  }

  /** Reads what `bw` said about the vault; true when this session has to be tried with a sync as well. */
  private settle(printed: string, envSession: string | null): boolean {
    let status: BwStatus;
    try {
      status = this.parseStatus(printed);
    } catch {
      throw new Error('Failed to check Bitwarden status. Is the CLI installed correctly?');
    }
    this.userId = status.userId;
    if (status.status === 'unlocked') {
      this.session = envSession;
      return false;
    }
    // `bw status` did not open the vault with this session; a sync is the second opinion.
    if (status.status === 'locked' && envSession) return true;
    if (!this.serving) {
      if (status.status === 'unauthenticated') throw new Error('Not logged in to Bitwarden. Run: bw login');
      throw new VaultLockedError('Bitwarden vault is locked. Run: bw unlock --raw and set BW_SESSION', SHELL_UNLOCK_FIX);
    }
    this.locked = true;
    return false;
  }

  private afterSync(worked: boolean, session: string): void {
    if (worked) { this.session = session; return; }
    if (!this.serving) throw new VaultLockedError('Bitwarden vault is locked and BW_SESSION is invalid. Run: bw unlock', SHELL_UNLOCK_FIX);
    this.locked = true;
  }

  private start(): void {
    const envSession = process.env['BW_SESSION'] || null;
    // A `bw` that fails or cannot be started says so in its own words.
    if (!this.settle(this.runStatus(envSession), envSession)) return;
    let status: number | null = null;
    try {
      status = spawnSync(this.bwPath!, ['sync'], { encoding: 'utf-8', env: this.bwEnv(envSession), maxBuffer: 10 * 1024 * 1024 }).status;
    } catch { /* it did not work */ }
    this.afterSync(status === 0, envSession!);
  }

  /** A store for a process that serves already: the same questions, with nothing else held up while `bw` runs. */
  static async open(options: BitwardenStoreOptions): Promise<BitwardenStore> {
    const store = new BitwardenStore({ ...options, serving: true, later: true });
    const envSession = process.env['BW_SESSION'] || null;
    const ask = (args: string[]): ReturnType<typeof runTool> => store.tools.run(() => runTool(store.bwPath!, args, { env: store.bwEnv(envSession) }));
    const said = await ask(['status']);
    if (said.error) throw new Error(`Failed to run bw command: ${said.error}`);
    if (said.status !== 0) throw new Error(`bw command failed: ${said.stderr || said.stdout || 'Unknown error'}`);
    if (store.settle(said.stdout, envSession)) store.afterSync((await ask(['sync'])).status === 0, envSession!);
    return store;
  }

  /**
   * The environment `bw` runs in. The session is the one this store holds and
   * nothing else: a `BW_SESSION` left in the process environment is not
   * passed on once the store has let go of it. `BW_NOINTERACTION` is what
   * bw's `--nointeraction` option sets: with it a locked vault is an error
   * ("Vault is locked.") instead of a master password prompt nobody can see.
   */
  private bwEnv(session: string | null): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...vaultCliEnv('bw'), BW_NOINTERACTION: 'true' };
    delete env['BW_SESSION'];
    if (session) env['BW_SESSION'] = session;
    return env;
  }

  /** One `bw` at a time, and a bound on how many reads wait for it. */
  private readonly tools = new ToolQueue();
  /** A write is several `bw` runs (look, then create or edit); two writes do not run into each other. */
  private readonly writes = new ToolQueue();

  /** `bw status` under the given session. Throws when `bw` cannot be run or does not answer with a status. */
  private async readStatus(session: string | null): Promise<BwStatus> {
    const result = await this.tools.run(() => runTool(this.bwPath!, ['status'], { env: this.bwEnv(session), maxBuffer: 1024 * 1024 }));
    if (result.error) throw new Error(`Failed to run bw command: ${result.error}`);
    if (result.status !== 0) throw new Error(`bw command failed: ${result.stderr || result.stdout || 'Unknown error'}`);
    return this.parseStatus(result.stdout);
  }

  /** What `bw status` printed under the given session, asked before this process serves anything. */
  private runStatus(session: string | null): string {
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync(this.bwPath!, ['status'], {
        encoding: 'utf-8',
        env: this.bwEnv(session),
        maxBuffer: 1024 * 1024
      });
    } catch (error) {
      throw new Error(`Failed to run bw command: ${error}`);
    }
    if (result.status !== 0) {
      throw new Error(`bw command failed: ${String(result.stderr || result.stdout || 'Unknown error')}`);
    }
    return String(result.stdout);
  }

  private parseStatus(printed: string): BwStatus {
    const parsed = JSON.parse(printed) as { status?: unknown; userId?: unknown };
    if (parsed.status !== 'unauthenticated' && parsed.status !== 'locked' && parsed.status !== 'unlocked') {
      throw new Error('bw status returned no status');
    }
    return { status: parsed.status, userId: typeof parsed.userId === 'string' && parsed.userId ? parsed.userId : null };
  }

  private lockedError(): VaultLockedError {
    return this.serving
      ? new VaultLockedError('The Bitwarden vault is locked, so the proxy cannot read credentials. Run: aquaman unlock')
      : new VaultLockedError('Bitwarden vault is locked. Run: bw unlock --raw and set BW_SESSION', SHELL_UNLOCK_FIX);
  }

  /** Let go of the session and everything read under it. */
  private markLocked(): void {
    // The session belongs to the store that was given it.
    if (this.root) return this.root.markLocked();
    this.session = null;
    this.folderId = null;
    this.locked = true;
  }

  /** Whether reads would be refused right now. It does not ask `bw`: see `checkSession()`. */
  vaultState(): VaultState {
    return this.locked ? 'locked' : 'unlocked';
  }

  /**
   * Take a session. It is checked with `bw status` first: only a session
   * under which `bw` reports the vault unlocked, for the account this
   * process started with, replaces what the store holds. A refused session
   * changes nothing, so a caller cannot lock a working daemon with junk.
   */
  async adoptSession(session: string): Promise<SessionAdoption> {
    const again = 'Run: aquaman unlock';
    if (typeof session !== 'string' || !SESSION_SHAPE.test(session)) {
      return { ok: false, code: 'session_malformed', error: 'That is not a Bitwarden session key', fix: again };
    }
    let status: BwStatus;
    try {
      status = await this.readStatus(session);
    } catch {
      return { ok: false, code: 'vault_cli_failed', error: 'The Bitwarden CLI could not be asked about the session', fix: 'Check that `bw status` works in a terminal, then run: aquaman unlock' };
    }
    if (status.status === 'unauthenticated') {
      return { ok: false, code: 'not_logged_in', error: 'The Bitwarden CLI is not logged in', fix: 'Run: bw login  and then: aquaman unlock' };
    }
    if (status.status !== 'unlocked') {
      return { ok: false, code: 'session_refused', error: 'The Bitwarden CLI does not open the vault with that session', fix: again };
    }
    // A status that names no account cannot be told from another account's.
    if (this.userId !== null && status.userId !== this.userId) {
      return {
        ok: false,
        code: 'account_changed',
        error: 'The Bitwarden CLI is logged in to a different account than the one this proxy started with',
        fix: 'Restart the proxy (aquaman stop, then start it again) and run: aquaman unlock',
      };
    }
    if (this.userId === null) this.userId = status.userId;
    this.session = session;
    this.folderId = null;
    this.locked = false;
    return { ok: true };
  }

  /**
   * Ask `bw` whether the session this store holds still opens the vault, and
   * become locked if it does not. Throws when `bw` cannot be asked.
   */
  async checkSession(): Promise<VaultState> {
    if (this.locked) return 'locked';
    const session = this.session;
    // A session taken while `bw` was being asked is not the one this answer is about.
    if ((await this.readStatus(session)).status !== 'unlocked' && this.session === session) this.markLocked();
    return this.vaultState();
  }

  /**
   * `bw` keeps the key a session opens in its data file and removes it on
   * `bw lock`; `bw unlock` stores a new one, which ends earlier sessions.
   * The stamp is the state of that file, and of every place `bw` might keep
   * it: null when none of them is there to look at.
   */
  sessionStamp(): string | null {
    this.dataFiles ??= bwDataFiles(this.bwPath, vaultCliEnv('bw'));
    let seen = false;
    const parts = this.dataFiles.map((file) => {
      try {
        const stat = fs.statSync(file, { bigint: true });
        seen = true;
        return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch {
        return '-';
      }
    });
    return seen ? parts.join('|') : null;
  }

  private dataFiles: string[] | null = null;

  /**
   * Drop the session from this process, including the copy it was started
   * with. `bw` is not told: the session key stays valid for anything else
   * that holds it until `bw lock` or `bw logout`.
   */
  forgetSession(): void {
    this.markLocked();
    delete process.env['BW_SESSION'];
  }

  /**
   * Run bw command with session token
   */
  private async runBw(args: string[], input?: string): Promise<string> {
    if (this.locked) throw this.lockedError();
    return this.tools.run(async () => {
      // It may have locked while this read waited its turn.
      if (this.locked) throw this.lockedError();
      const session = this.session;
      const result = await runTool(this.bwPath!, args, { env: this.bwEnv(session), input });
      if (result.error) throw new Error(`Failed to run bw command: ${result.error}`);
      if (result.status !== 0) {
        const error = result.stderr || result.stdout || 'Unknown error';
        // The session this run was given no longer opens the vault. From here
        // on that is the locked state, with its own fix, not a failed command.
        if (BW_LOCKED_OUTPUT.test(error)) {
          // A session a person handed over meanwhile is not the one `bw` refused.
          if (this.session === session) this.markLocked();
          throw this.lockedError();
        }
        throw new Error(`bw command failed: ${error}`);
      }
      return result.stdout;
    });
  }

  /** For a place a person chose: the store it was made from. */
  private root: BitwardenStore | null = null;

  private async listFolders(): Promise<VaultFolder[]> { return named(await this.runBw(['list', 'folders'])); }
  /** Bitwarden takes a new folder as base64 of its JSON. */
  private async makeFolder(name: string): Promise<VaultFolder> {
    return named(`[${await this.runBw(['create', 'folder', Buffer.from(JSON.stringify({ name })).toString('base64')])}]`)[0]!;
  }

  /** Collections where the settings name an organization, folders otherwise. */
  get folders(): VaultFolders {
    const { organizationId } = this;
    const open = (id: string): CredentialStore => {
      const there = Object.create(this.root ?? this) as BitwardenStore;
      return Object.assign(there, { root: this.root ?? this }, organizationId ? { collectionId: id } : { folderId: id });
    };
    if (organizationId) {
      return { word: 'collection', list: async () => named(await this.runBw(['list', 'collections', '--organizationid', organizationId])), home: (all) => all.find((c) => c.id === this.collectionId), open };
    }
    return { word: 'folder', list: () => this.listFolders(), make: (name) => this.makeFolder(name), home: (all) => all.find((f) => f.name === this.folder), open };
  }

  /**
   * Where this store's items are. One with the right name somewhere else in
   * the vault is not this one: it may be the same key at another place, or
   * somebody else's.
   */
  private async place(): Promise<{ flag: string; id: string; has(item: FoundItem): boolean }> {
    if (this.organizationId && this.collectionId) {
      const id = this.collectionId;
      return { flag: '--collectionid', id, has: (item) => item.collectionIds?.includes(id) === true };
    }
    this.folderId ??= (await this.listFolders()).find((f) => f.name === this.folder)?.id ?? null;
    const id = this.folderId;
    // Bitwarden leaves the items of a folder that was deleted without one.
    return { flag: '--folderid', id: id ?? 'null', has: (item) => (item.folderId ?? null) === id };
  }

  private getItemName(service: string, key: string): string {
    return `${ITEM_PREFIX}::${service}::${key}`;
  }

  private parseItemName(itemName: string): { service: string; key: string } | null {
    if (!itemName.startsWith(`${ITEM_PREFIX}::`)) {
      return null;
    }
    const parts = itemName.slice(ITEM_PREFIX.length + 2).split('::');
    if (parts.length < 2) {
      return null;
    }
    // Service and key can contain any characters except ::
    const service = parts[0];
    const key = parts.slice(1).join('::');
    return { service, key };
  }

  private async ensureFolderExists(): Promise<string> {
    if (this.folderId) return this.folderId;
    try {
      this.folderId = (await this.listFolders()).find((f) => f.name === this.folder)?.id ?? null;
      if (this.folderId) return this.folderId;
    } catch (error) {
      if (vaultUnavailable(error)) throw error;
      // Folder list failed, try to create anyway
    }
    try {
      this.folderId = (await this.makeFolder(this.folder)).id;
      console.log(`Created Bitwarden folder: ${this.folder}`);
      return this.folderId;
    } catch (createError) {
      if (vaultUnavailable(createError)) throw createError;
      throw new Error(`Failed to create folder "${this.folder}": ${createError}`);
    }
  }

  /**
   * Find an item by name in the aquaman folder
   */
  private async findItem(itemName: string): Promise<FoundItem | null> {
    try {
      const place = await this.place();
      const items = JSON.parse(await this.runBw(['list', 'items', '--search', itemName])) as FoundItem[];
      return items.find((item) => item.name === itemName && place.has(item)) ?? null;
    } catch (error) {
      // A locked vault is not a missing item.
      if (vaultUnavailable(error)) throw error;
      return null;
    }
  }

  async get(service: string, key: string): Promise<string | null> {
    const itemName = this.getItemName(service, key);
    const item = await this.findItem(itemName);

    if (!item) {
      return null;
    }

    // Get full item details (search doesn't include password by default)
    try {
      const result = await this.runBw(['get', 'item', item.id]);
      const fullItem = JSON.parse(result) as {
        login?: { password?: string };
        notes?: string;
      };

      // Prefer login.password, fall back to notes
      return fullItem.login?.password || fullItem.notes || null;
    } catch (error) {
      if (vaultUnavailable(error)) throw error;
      return null;
    }
  }

  async set(service: string, key: string, value: string, metadata?: Record<string, string>): Promise<void> {
    return this.writes.run(() => this.setNow(service, key, value, metadata));
  }

  private async setNow(service: string, key: string, value: string, metadata?: Record<string, string>): Promise<void> {
    const folderId = await this.ensureFolderExists();
    const itemName = this.getItemName(service, key);

    // Check if item already exists
    const existing = await this.findItem(itemName);

    // Build notes from metadata
    let notes = '';
    if (metadata) {
      for (const [k, v] of Object.entries(metadata)) {
        if (!SAFE_METADATA_KEY.test(k)) {
          throw new Error(`Invalid metadata key "${k}": must match /^[a-zA-Z][a-zA-Z0-9_-]*$/`);
        }
        notes += `${k}: ${v}\n`;
      }
    }

    if (existing) {
      // Update existing item
      // First get full item, modify, then edit
      try {
        const fullItemJson = await this.runBw(['get', 'item', existing.id]);
        const fullItem = JSON.parse(fullItemJson);

        // Update the password
        if (!fullItem.login) {
          fullItem.login = {};
        }
        fullItem.login.password = value;
        if (notes) {
          fullItem.notes = notes;
        }

        // Encode and edit — use stdin to avoid exposing credential in process arguments
        const encoded = Buffer.from(JSON.stringify(fullItem)).toString('base64');
        await this.runBw(['edit', 'item', existing.id], encoded);
      } catch (error) {
        if (vaultUnavailable(error)) throw error;
        throw new Error(`Failed to update credential: ${error}`);
      }
    } else {
      // Create new item
      const newItem: any = {
        type: 1, // Login type
        name: itemName,
        folderId,
        login: {
          password: value
        },
        notes: notes || undefined
      };

      // Add organization/collection if configured
      if (this.organizationId) {
        newItem.organizationId = this.organizationId;
      }
      if (this.collectionId) {
        newItem.collectionIds = [this.collectionId];
      }

      try {
        const encoded = Buffer.from(JSON.stringify(newItem)).toString('base64');
        // Use stdin to avoid exposing credential in process arguments
        await this.runBw(['create', 'item'], encoded);
      } catch (error) {
        if (vaultUnavailable(error)) throw error;
        throw new Error(`Failed to create credential: ${error}`);
      }
    }

    // Sync to ensure changes are persisted
    try {
      await this.runBw(['sync']);
    } catch {
      // Sync failure is non-fatal
    }
  }

  async delete(service: string, key: string): Promise<boolean> {
    return this.writes.run(() => this.deleteNow(service, key));
  }

  private async deleteNow(service: string, key: string): Promise<boolean> {
    const itemName = this.getItemName(service, key);
    const item = await this.findItem(itemName);

    if (!item) {
      return false;
    }

    try {
      await this.runBw(['delete', 'item', item.id]);

      // Sync to ensure deletion is persisted
      try {
        await this.runBw(['sync']);
      } catch {
        // Sync failure is non-fatal
      }

      return true;
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return false;
      }
      throw error;
    }
  }

  async list(service?: string): Promise<Array<{ service: string; key: string }>> {
    try {
      const place = await this.place();
      const result = await this.runBw(['list', 'items', place.flag, place.id]);
      const items = JSON.parse(result) as Array<{ name: string }>;

      const credentials: Array<{ service: string; key: string }> = [];

      for (const item of items) {
        const parsed = this.parseItemName(item.name);
        if (parsed) {
          if (!service || parsed.service === service) {
            credentials.push(parsed);
          }
        }
      }

      return credentials;
    } catch (error) {
      // Empty folder or no access
      if (error instanceof Error && error.message.includes('not found')) {
        return [];
      }
      throw error;
    }
  }

  async exists(service: string, key: string): Promise<boolean> {
    const itemName = this.getItemName(service, key);
    return (await this.findItem(itemName)) !== null;
  }

  /**
   * An item aquaman did not write: by id, or by a name that exactly one item
   * has. The name is one argument after `--search`, never part of a command.
   */
  async readLinked(locator: ParsedLocator): Promise<string | null> {
    const [item] = locator.path;
    let id = item;
    if (!BW_ITEM_ID.test(item)) {
      const found = JSON.parse(await this.runBw(['list', 'items', '--search', item])) as Array<{ id: string; name: string }>;
      const exact = found.filter((i) => i.name === item);
      if (exact.length === 0) return null;
      if (exact.length > 1) {
        throw new Error(`${exact.length} Bitwarden items are named "${item}". Link by item id instead: bw://<item id>/${locator.field}`);
      }
      id = exact[0].id;
    }
    let full: { name?: unknown; login?: Record<string, unknown>; notes?: unknown; fields?: Array<{ name?: unknown; value?: unknown }> };
    try {
      full = JSON.parse(await this.runBw(['get', 'item', id]));
    } catch (error) {
      if (error instanceof Error && /not found/i.test(error.message)) return null;
      throw error;
    }
    // Items named `aquaman::...` are the ones aquaman wrote. They are reached
    // by their own reference, never under a second name.
    if (typeof full.name === 'string' && full.name.startsWith(`${ITEM_PREFIX}::`)) {
      throw new Error(`${locator.text} names an item aquaman itself wrote; use that credential by its own reference`);
    }
    let value: unknown;
    if (locator.field === 'password' || locator.field === 'username') value = full.login?.[locator.field];
    else if (locator.field === 'notes') value = full.notes;
    else value = (Array.isArray(full.fields) ? full.fields : []).find((f) => f?.name === locator.field)?.value;
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  /**
   * Get the folder name being used
   */
  getFolder(): string {
    return this.folder;
  }

  /**
   * Check if Bitwarden CLI is available and unlocked
   */
  static isAvailable(): boolean {
    try {
      const whichResult = spawnSync('which', ['bw'], { encoding: 'utf-8', env: vaultCliEnv('bw') });
      const bw = whichResult.status === 0 ? pinnedPath(whichResult.stdout) : null;
      if (!bw) {
        return false;
      }

      const statusResult = spawnSync(bw, ['status'], { encoding: 'utf-8', env: vaultCliEnv('bw') });
      if (statusResult.status !== 0) {
        return false;
      }

      const status = JSON.parse(statusResult.stdout);
      // Available if logged in (locked or unlocked)
      return status.status !== 'unauthenticated';
    } catch {
      return false;
    }
  }

  /**
   * Check if vault is unlocked (ready for use)
   */
  static isUnlocked(): boolean {
    try {
      const whichResult = spawnSync('which', ['bw'], { encoding: 'utf-8', env: vaultCliEnv('bw') });
      const bw = whichResult.status === 0 ? pinnedPath(whichResult.stdout) : null;
      if (!bw) return false;
      const statusResult = spawnSync(bw, ['status'], { encoding: 'utf-8', env: vaultCliEnv('bw') });
      if (statusResult.status !== 0) {
        return false;
      }

      const status = JSON.parse(statusResult.stdout);

      if (status.status === 'unlocked') {
        return true;
      }

      // Check if BW_SESSION is set and valid
      if (status.status === 'locked' && process.env['BW_SESSION']) {
        const syncResult = spawnSync(bw, ['sync'], {
          encoding: 'utf-8',
          env: vaultCliEnv('bw')
        });
        return syncResult.status === 0;
      }

      return false;
    } catch {
      return false;
    }
  }
}

export function createBitwardenStore(options?: BitwardenStoreOptions): BitwardenStore {
  return new BitwardenStore(options);
}
