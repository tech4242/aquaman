/**
 * 1Password credential backend using the `op` CLI
 * Requires: 1Password CLI installed and signed in
 */

import { spawnSync } from 'node:child_process';
import { vaultCliEnv, pinnedPath, runTool, ToolQueue, isVaultToolError, VaultToolError, VAULT_PROMPT_DISMISSED_CODE } from '../vault-cli.js';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredentialStore, VaultFolder, VaultFolders } from '../store.js';
import type { ParsedLocator } from '../links.js';

export interface OnePasswordStoreOptions {
  vault?: string;
  account?: string;
  /** For `open()`, which asks whether `op` is signed in without holding the process up. */
  later?: boolean;
}

const DEFAULT_VAULT = 'aquaman';
const ITEM_PREFIX = 'aquaman';

// Metadata key validation: must start with letter, only alphanum/underscore/hyphen
const SAFE_METADATA_KEY = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

// The `op` CLI reports missing items with a few different phrasings depending
// on version. Match all of them so get/delete/list return cleanly instead of
// throwing.
export function isItemNotFoundError(message: string): boolean {
  return message.includes('not found')
    || message.includes("isn't an item")
    || message.includes('no item');
}

// Writes `template` to a 0o600 file inside a freshly-made 0o700 tempdir and
// invokes `fn` with the path. Unlinks the file and rmdir's the directory
// after `fn` returns or throws, so the JSON template never lingers on disk.
export async function writeTemplateAndRun<T>(template: string, fn: (path: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'aquaman-op-'));
  const file = join(dir, 'template.json');
  writeFileSync(file, template, { mode: 0o600 });
  try {
    return await fn(file);
  } finally {
    try { unlinkSync(file); } catch { /* best-effort */ }
    try { rmdirSync(dir); } catch { /* best-effort */ }
  }
}

/** What `op` prints when its Touch ID or password prompt was dismissed or not answered. */
export function isPromptDismissed(output: string): boolean {
  return output.includes('authorization prompt dismissed');
}

/** The fix for a dismissed prompt: approve it once, in a place where the approval lasts. */
export const OP_PROMPT_FIX = 'Ask the person to approve the 1Password prompt, then make the request once more; do not repeat it while nobody answers. '
  + '1Password keeps an approval for the terminal the daemon was started in, so start it in a terminal of your own (aquaman daemon), '
  + 'or use a 1Password service account (OP_SERVICE_ACCOUNT_TOKEN) for a daemon with no terminal. Run: aquaman doctor';

/** `op` could not be started or its answer could not be read: that says nothing about what the vault holds. */
class OpDidNotRun extends Error {}

export class OnePasswordStore implements CredentialStore {
  private vault: string;
  private account?: string;
  private opPath: string | null = null;

  constructor(options?: OnePasswordStoreOptions) {
    this.vault = options?.vault || DEFAULT_VAULT;
    this.account = options?.account;
    this.findOp();
    if (options?.later) return;
    let result: { status: number | null; stdout: unknown; stderr: unknown } = { status: null, stdout: '', stderr: '' };
    try {
      result = spawnSync(this.opPath!, this.signInCheck(), { encoding: 'utf-8', env: vaultCliEnv('op'), maxBuffer: 10 * 1024 * 1024 });
    } catch { /* it did not start */ }
    this.requireSignIn(result);
  }

  /** A store for a process that serves already: the same check, with nothing else held up while `op` runs. */
  static async open(options: OnePasswordStoreOptions): Promise<OnePasswordStore> {
    const store = new OnePasswordStore({ ...options, later: true });
    store.requireSignIn(await store.tools.run(() => runTool(store.opPath!, store.signInCheck(), { env: vaultCliEnv('op'), ownGroup: false })));
    return store;
  }

  private findOp(): void {
    try {
      const result = spawnSync('which', ['op'], { encoding: 'utf-8', env: vaultCliEnv('op') });
      this.opPath = result.status === 0 ? pinnedPath(result.stdout) : null;
      if (!this.opPath) {
        throw new Error('1Password CLI (op) not found. Install from: https://1password.com/downloads/command-line/');
      }
    } catch {
      throw new Error('1Password CLI (op) not found. Install from: https://1password.com/downloads/command-line/');
    }
  }

  private signInCheck(): string[] {
    return ['account', 'get', ...(this.account ? ['--account', this.account] : [])];
  }

  private requireSignIn(result: { status: number | null; stdout: unknown; stderr: unknown }): void {
    if (result.status === 0) return;
    throw new Error(isPromptDismissed(`${result.stderr ?? ''}${result.stdout ?? ''}`)
      ? `1Password asked a person to approve the read, and the prompt was dismissed or not answered. ${OP_PROMPT_FIX}`
      : 'Not signed in to 1Password. Run: op signin');
  }

  /** One `op` at a time, and a bound on how many reads wait for it. */
  private readonly tools = new ToolQueue();
  /** A write is several `op` runs (look, then create or edit); two writes do not run into each other. */
  private readonly writes = new ToolQueue();

  private async runOp(args: string[], input?: string): Promise<string> {
    const accountArgs = this.account ? ['--account', this.account] : [];
    // In this process's session: `op` ties a Touch ID approval to its terminal, and in a session of its own it would ask on every run.
    const result = await this.tools.run(() => runTool(this.opPath!, [...args, ...accountArgs], { env: vaultCliEnv('op'), input, ownGroup: false }));
    if (result.error) throw new OpDidNotRun(`Failed to run op command: ${result.error}`);
    if (result.status !== 0 && isPromptDismissed(result.stderr || result.stdout)) {
      throw new VaultToolError(VAULT_PROMPT_DISMISSED_CODE, '1Password asked a person to approve the read, and the prompt was dismissed or not answered', OP_PROMPT_FIX);
    }
    if (result.status !== 0) {
      throw new Error(`op command failed: ${result.stderr || result.stdout || 'Unknown error'}`);
    }
    return result.stdout;
  }

  private getItemName(service: string, key: string): string {
    return `${ITEM_PREFIX}-${service}-${key}`;
  }

  /** One title for `a-b` + `c` and `a` + `b-c`: both are read from the same item. */
  itemIdentity(service: string, key: string): string {
    return this.getItemName(service, key);
  }

  private parseItemName(itemName: string): { service: string; key: string } | null {
    if (!itemName.startsWith(`${ITEM_PREFIX}-`)) {
      return null;
    }
    const parts = itemName.slice(ITEM_PREFIX.length + 1).split('-');
    if (parts.length < 2) {
      return null;
    }
    // Handle service names with dashes by taking first part as service
    const service = parts[0];
    const key = parts.slice(1).join('-');
    return { service, key };
  }

  /** Set once `op` showed the vault exists: it is not asked again on every write. A vault removed later fails the write itself. */
  private vaultSeen = false;
  /** Titles of items `op` showed to exist, so a write edits at once; one that is gone meanwhile is created on the edit's refusal. */
  private itemsSeen = new Set<string>();

  private async ensureVaultExists(): Promise<void> {
    if (this.vaultSeen) return;
    try {
      await this.runOp(['vault', 'get', this.vault]);
      this.vaultSeen = true;
    } catch (err) {
      // A tool that was busy or did not answer says nothing about the vault: no second one is made on that.
      if (isVaultToolError(err) || err instanceof OpDidNotRun) throw err;
      // Vault doesn't exist, create it
      try {
        await this.runOp(['vault', 'create', this.vault]);
        this.vaultSeen = true;
        console.log(`Created 1Password vault: ${this.vault}`);
      } catch (createError) {
        if (isVaultToolError(createError)) throw createError;
        throw new Error(`Failed to create vault "${this.vault}": ${createError}`);
      }
    }
  }

  /** The vaults of the account. An id and not a name says which one: two can have one name, and a name can change. */
  readonly folders: VaultFolders = {
    word: 'vault',
    list: async () => (JSON.parse(await this.runOp(['vault', 'list', '--format', 'json'])) as VaultFolder[]).map(({ id, name }) => ({ id, name })),
    make: async (name) => {
      const { id } = JSON.parse(await this.runOp(['vault', 'create', name, '--format', 'json'])) as VaultFolder;
      return { id, name };
    },
    home: (all) => all.find((v) => v.id === this.vault) ?? all.find((v) => v.name === this.vault),
    open: (id) => {
      const there = Object.create(this) as OnePasswordStore;
      // Everything else is this store's own: the program, the account, and the one queue for both.
      Object.assign(there, { vault: id, vaultSeen: true, itemsSeen: new Set<string>() });
      return there;
    },
  };

  async get(service: string, key: string): Promise<string | null> {
    const itemName = this.getItemName(service, key);

    try {
      const result = await this.runOp([
        'item', 'get', itemName,
        '--vault', this.vault,
        '--fields', 'credential',
        '--format', 'json'
      ]);

      const parsed = JSON.parse(result);
      this.itemsSeen.add(itemName);
      return parsed.value || null;
    } catch (error) {
      // Item not found is not an error. The `op` CLI uses different phrasings
      // depending on version / locale, so we match all known variants.
      if (error instanceof Error && isItemNotFoundError(error.message)) {
        this.itemsSeen.delete(itemName);
        return null;
      }
      throw error;
    }
  }

  async set(service: string, key: string, value: string, metadata?: Record<string, string>): Promise<void> {
    return this.writes.run(() => this.setNow(service, key, value, metadata));
  }

  private async setNow(service: string, key: string, value: string, metadata?: Record<string, string>): Promise<void> {
    await this.ensureVaultExists();

    const itemName = this.getItemName(service, key);
    const tags = [ITEM_PREFIX, service];

    if (metadata) {
      for (const k of Object.keys(metadata)) {
        if (!SAFE_METADATA_KEY.test(k)) {
          throw new Error(`Invalid metadata key "${k}": must match /^[a-zA-Z][a-zA-Z0-9_-]*$/`);
        }
      }
    }

    // An item seen before is edited without reading it first; each `op` run can be a prompt.
    const existing = this.itemsSeen.has(itemName) ? '' : await this.get(service, key);
    const fields: Array<Record<string, string>> = [
      { id: 'credential', type: 'CONCEALED', value }
    ];
    if (metadata) {
      for (const [k, v] of Object.entries(metadata)) {
        fields.push({ id: k, type: 'STRING', value: v });
      }
    }

    // The `op` CLI's stdin path for JSON templates (`op item create -`) is
    // unreliable when invoked via Node child_process (op parses argv before
    // the spawn pipe flushes, then errors with "provide the item category").
    // The only Node-spawn-safe way to set field values without leaking them
    // on argv (visible via /proc/<pid>/cmdline on Linux) is to write the
    // template to a 0o600 file in a 0o700 mkdtemp dir, then pass --template.
    const editTemplate = JSON.stringify({ fields });
    const createTemplate = JSON.stringify({
      title: itemName,
      category: 'API_CREDENTIAL',
      tags,
      fields
    });

    if (existing !== null) {
      try {
        await writeTemplateAndRun(editTemplate, (tmplPath) => this.runOp(['item', 'edit', itemName, '--vault', this.vault, '--template', tmplPath]));
        this.itemsSeen.add(itemName);
        return;
      } catch (error) {
        // Removed since it was seen: created below. Anything else is the write's answer.
        if (!(error instanceof Error && isItemNotFoundError(error.message))) throw error;
        this.itemsSeen.delete(itemName);
      }
    }
    // When --template provides the category in JSON, do NOT pass --category
    // on the CLI — op rejects it as a duplicate.
    await writeTemplateAndRun(createTemplate, (tmplPath) => this.runOp(['item', 'create', '--vault', this.vault, '--template', tmplPath]));
    this.itemsSeen.add(itemName);
  }

  async delete(service: string, key: string): Promise<boolean> {
    const itemName = this.getItemName(service, key);

    try {
      this.itemsSeen.delete(itemName);
      await this.runOp([
        'item', 'delete', itemName,
        '--vault', this.vault
      ]);
      return true;
    } catch (error) {
      if (error instanceof Error && isItemNotFoundError(error.message)) {
        return false;
      }
      throw error;
    }
  }

  async list(service?: string): Promise<Array<{ service: string; key: string }>> {
    try {
      const listArgs = [
        'item', 'list',
        '--vault', this.vault,
        '--tags', service ? `${ITEM_PREFIX},${service}` : ITEM_PREFIX,
        '--format', 'json'
      ];

      const result = await this.runOp(listArgs);
      const items = JSON.parse(result) as Array<{ title: string }>;

      const credentials: Array<{ service: string; key: string }> = [];

      for (const item of items) {
        const parsed = this.parseItemName(item.title);
        if (parsed) {
          if (!service || parsed.service === service) {
            credentials.push(parsed);
          }
        }
      }

      return credentials;
    } catch (error) {
      // Vault or no items matching tag — both surface as "not found"-style.
      if (error instanceof Error && isItemNotFoundError(error.message)) {
        return [];
      }
      throw error;
    }
  }

  async exists(service: string, key: string): Promise<boolean> {
    const value = await this.get(service, key);
    return value !== null;
  }

  /**
   * An item aquaman did not write, by secret reference. The reference is
   * rebuilt from the parsed parts and passed to `op read` as one argument.
   */
  async readLinked(locator: ParsedLocator): Promise<string | null> {
    // Items named `aquaman-...` are the ones aquaman wrote, in whichever vault
    // a person had it store them. They are reached by their own reference,
    // never under a second name. An item addressed by its ID is not recognised
    // here.
    if (locator.path[1].toLowerCase().startsWith(`${ITEM_PREFIX}-`)) {
      throw new Error(`${locator.text} names an item aquaman itself wrote; use that credential by its own reference`);
    }
    const reference = `op://${[...locator.path, locator.field].join('/')}`;
    try {
      const value = await this.runOp(['read', '--no-newline', reference]);
      return value.length > 0 ? value : null;
    } catch (error) {
      if (error instanceof Error && isItemNotFoundError(error.message)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Get the vault name being used
   */
  getVault(): string {
    return this.vault;
  }

  /**
   * Check if 1Password CLI is available and signed in
   */
  static isAvailable(): boolean {
    try {
      const whichResult = spawnSync('which', ['op'], { encoding: 'utf-8', env: vaultCliEnv('op') });
      const op = whichResult.status === 0 ? pinnedPath(whichResult.stdout) : null;
      if (!op) {
        return false;
      }

      const accountResult = spawnSync(op, ['account', 'get'], { encoding: 'utf-8', env: vaultCliEnv('op') });
      return accountResult.status === 0;
    } catch {
      return false;
    }
  }
}

export function createOnePasswordStore(options?: OnePasswordStoreOptions): OnePasswordStore {
  return new OnePasswordStore(options);
}
