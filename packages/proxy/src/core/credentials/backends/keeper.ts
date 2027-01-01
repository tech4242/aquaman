/**
 * Keeper credential backend using Keeper Commander (the `keeper` CLI).
 * Requires: Commander installed (`pip install keepercommander`) with
 * persistent login set up once (`this-device register`,
 * `this-device persistent-login on`), and a folder for aquaman's records.
 *
 * Commander works with the standard Keeper password manager on any plan.
 * Keeper Secrets Manager (the KSM SDK) would avoid the CLI but needs the
 * Business Secrets Manager add-on, so it is not used here (issue #67).
 *
 * How Commander behaves:
 *   - `keeper --batch-mode get <UID> --format json|password`: folder JSON lists
 *     `records[{record_uid, record_name}]`; `password` prints only the password.
 *   - `keeper --batch-mode -` reads commands from stdin and exits non-zero on
 *     the first failure. Batch mode logs at WARNING, so commands are not echoed.
 *   - Field values starting with `$GEN`/`$JSON` are macros and a leading `=`
 *     is folded into the field name, so every value is written as
 *     `$BASE64:<encoded>`, which record-add/record-update decode.
 *
 * Secret values never go on argv or to disk: writes travel over stdin only.
 * If the persistent login has lapsed, Commander's login prompt would read the
 * first stdin line as the account email, so every write first runs a
 * stdin-closed read of the folder and aborts if that fails.
 *
 * Records are titled `aquaman::<service>::<key>` (the Bitwarden naming, which
 * cannot collide on hyphens) and live in one folder, addressed by UID so a
 * same-titled record elsewhere in the vault is never read.
 */

import { displayable } from '../displayable.js';
import { spawnSync } from 'node:child_process';
import { vaultCliEnv, pinnedPath, runTool, ToolQueue } from '../vault-cli.js';
import type { CredentialStore, VaultFolder, VaultFolders } from '../store.js';
import type { ParsedLocator } from '../links.js';

export interface KeeperStoreOptions {
  /** UID of the Keeper folder (or shared folder) holding aquaman's records. */
  folderUid: string;
  /** Commander config file (`keeper --config`). Default: Commander's own. */
  configPath?: string;
  /** Commander executable. Default: `keeper` on PATH. */
  command?: string;
  /** Per-invocation timeout in ms. Commander logs in and syncs on every run. */
  timeoutMs?: number;
}

const TITLE_PREFIX = 'aquaman';
const DEFAULT_TIMEOUT_MS = 60_000;
// Keeper UIDs are 22-char URL-safe base64; accept that alphabet only so a
// folder "UID" can never smuggle a second command into a batch line.
const KEEPER_UID = /^[A-Za-z0-9_-]{16,32}$/;

/**
 * A UID and the flags of its command, in an order Commander's parser reads as
 * meant. URL-safe base64 can begin with `-` (one UID in 64 does), and such a
 * UID in the usual place would be read as an option. It goes after the flags
 * and a `--`, which Commander passes on to the command's own argparse parser.
 */
function uidWithFlags(uid: string, flags: string[]): string[] {
  return uid.startsWith('-') ? [...flags, '--', uid] : [uid, ...flags];
}

export function keeperTitle(service: string, key: string): string {
  return `${TITLE_PREFIX}::${service}::${key}`;
}

function parseTitle(title: string): { service: string; key: string } | null {
  const parts = title.split('::');
  if (parts.length !== 3 || parts[0] !== TITLE_PREFIX || !parts[1] || !parts[2]) return null;
  return { service: parts[1], key: parts[2] };
}

/** POSIX single-quote for Commander's shlex-parsed command lines. */
function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export class KeeperStore implements CredentialStore {
  private folderUid: string;
  private configPath?: string;
  private command: string;
  private timeoutMs: number;

  constructor(options: KeeperStoreOptions) {
    if (!options.folderUid || !KEEPER_UID.test(options.folderUid)) {
      throw new Error(
        'Keeper backend needs the UID of the folder that holds aquaman records (credentials.keeperFolderUid or AQUAMAN_KEEPER_FOLDER_UID). ' +
        'Find it with: keeper get "<folder name>" --format json'
      );
    }
    this.folderUid = options.folderUid;
    this.configPath = options.configPath;
    this.command = options.command || 'keeper';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // Found once and started by that path from then on.
    const found = KeeperStore.find(this.command);
    if (!found) {
      throw new Error('Keeper Commander (keeper) not found. Install: pip install keepercommander');
    }
    this.command = found;
  }

  static isAvailable(command = 'keeper'): boolean {
    return KeeperStore.find(command) !== null;
  }

  /** The absolute path of the Commander program, or null. */
  private static find(command: string): string | null {
    try {
      const result = spawnSync('which', [command], { encoding: 'utf-8', env: vaultCliEnv('keeper') });
      return result.status === 0 ? pinnedPath(result.stdout) : null;
    } catch {
      return null;
    }
  }

  private baseArgs(): string[] {
    const args = ['--batch-mode'];
    if (this.configPath) args.push('--config', this.configPath);
    return args;
  }

  /**
   * Run one Commander command with stdin closed, so a lapsed login fails fast
   * instead of prompting. Only UIDs and flags go on argv here.
   */
  private async run(args: string[]): Promise<string> {
    const result = await this.tools.run(() => runTool(this.command, [...this.baseArgs(), ...args], {
      env: vaultCliEnv('keeper'), stdin: 'ignore', timeoutMs: this.timeoutMs,
    }));
    if (result.error) throw new Error(`keeper failed to run: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`keeper ${args[0]} failed: ${(result.stderr || result.stdout || 'unknown error').trim()}. ` +
        'If the session lapsed, run `keeper shell`, log in, and re-enable `this-device persistent-login on`.');
    }
    return result.stdout;
  }

  /** Run commands fed over stdin. Used for anything carrying a secret value. */
  private async runStdin(commands: string[]): Promise<void> {
    const result = await this.tools.run(() => runTool(this.command, [...this.baseArgs(), '-'], {
      env: vaultCliEnv('keeper'), input: commands.join('\n') + '\nq\n', timeoutMs: this.timeoutMs,
    }));
    if (result.error) throw new Error(`keeper failed to run: ${result.error.message}`);
    if (result.status !== 0) {
      // Never echo stdout/stderr here wholesale: a failing record line could be
      // reflected back, and it carries the (encoded) value.
      throw new Error(`keeper write failed (exit ${result.status}). Run \`aquaman doctor\` to check the Keeper session.`);
    }
  }

  /** One Commander process at a time, and a bound on how many reads wait for it. */
  private readonly tools = new ToolQueue();
  /** A write is several Commander runs; two writes do not run into each other. */
  private readonly writes = new ToolQueue();

  readonly folders: VaultFolders = {
    word: 'folder',
    list: async () => {
      const all = JSON.parse(await this.run(['ls', '-f', '-R', '--format', 'json'])) as Array<{ type?: unknown; uid?: unknown; name?: unknown }>;
      // A UID goes on a command line, so one that is none is left out.
      return all.flatMap((f): VaultFolder[] => (f.type === 'folder' && typeof f.uid === 'string' && KEEPER_UID.test(f.uid) ? [{ id: f.uid, name: String(f.name ?? f.uid) }] : []));
    },
    home: (all) => all.find((f) => f.id === this.folderUid),
    open: (id) => {
      if (!KEEPER_UID.test(id)) throw new Error('That is not the UID of a Keeper folder');
      return Object.assign(Object.create(this) as KeeperStore, { folderUid: id });
    },
  };

  /** Records in the aquaman folder, by title. */
  private async records(): Promise<Map<string, string[]>> {
    const out = await this.run(['get', ...uidWithFlags(this.folderUid, ['--format', 'json'])]);
    let parsed: any;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new Error(`keeper get ${this.folderUid}: expected folder JSON. Is keeperFolderUid a folder UID?`);
    }
    const byTitle = new Map<string, string[]>();
    for (const r of Array.isArray(parsed?.records) ? parsed.records : []) {
      if (typeof r?.record_uid !== 'string' || typeof r?.record_name !== 'string') continue;
      // The UID goes on a command line. One that is not a UID is not passed on, and not skipped either: a record that seemed absent would be written a second time.
      if (!KEEPER_UID.test(r.record_uid)) {
        throw new Error(`Keeper answered with a record UID that is not a UID for "${displayable(r.record_name)}"; nothing was read or written`);
      }
      const list = byTitle.get(r.record_name) ?? [];
      list.push(r.record_uid);
      byTitle.set(r.record_name, list);
    }
    return byTitle;
  }

  private async findUid(service: string, key: string): Promise<string | null> {
    const uids = (await this.records()).get(keeperTitle(service, key)) ?? [];
    if (uids.length > 1) {
      throw new Error(`Keeper folder has ${uids.length} records titled "${keeperTitle(service, key)}"; delete the duplicates`);
    }
    return uids[0] ?? null;
  }

  async get(service: string, key: string): Promise<string | null> {
    const uid = await this.findUid(service, key);
    if (!uid) return null;
    const out = await this.run(['get', ...uidWithFlags(uid, ['--format', 'password'])]);
    // Commander prints the password followed by a newline.
    const value = out.replace(/\r?\n$/, '');
    return value.length > 0 ? value : null;
  }

  async set(service: string, key: string, value: string, _metadata?: Record<string, string>): Promise<void> {
    return this.writes.run(() => this.setNow(service, key, value));
  }

  private async setNow(service: string, key: string, value: string): Promise<void> {
    if (!value) throw new Error('Keeper backend cannot store an empty value');
    // Proves the session is live with stdin closed before any secret is piped.
    const uid = await this.findUid(service, key);
    const encoded = `$BASE64:${Buffer.from(value, 'utf-8').toString('base64')}`;
    const line = uid
      ? `record-update ${uid.startsWith('-') ? `-r${uid}` : `-r ${uid}`} ${quote(`password=${encoded}`)}`
      : `record-add --folder=${this.folderUid} -t ${quote(keeperTitle(service, key))} -rt login ${quote(`password=${encoded}`)}`;
    await this.runStdin([line]);

    if ((await this.get(service, key)) !== value) {
      throw new Error(`Keeper did not store ${service}/${key} as written; check the record in Keeper`);
    }
  }

  async delete(service: string, key: string): Promise<boolean> {
    return this.writes.run(() => this.deleteNow(service, key));
  }

  private async deleteNow(service: string, key: string): Promise<boolean> {
    const uid = await this.findUid(service, key);
    if (!uid) return false;
    await this.run(['rm', '-f', ...uidWithFlags(uid, [])]);
    return true;
  }

  async list(service?: string): Promise<Array<{ service: string; key: string }>> {
    const out: Array<{ service: string; key: string }> = [];
    for (const title of (await this.records()).keys()) {
      const parsed = parseTitle(title);
      if (parsed && (!service || parsed.service === service)) out.push(parsed);
    }
    return out;
  }

  async exists(service: string, key: string): Promise<boolean> {
    return (await this.findUid(service, key)) !== null;
  }

  /**
   * A record aquaman did not write, by UID. The password comes from
   * `--format password`; any other field is looked up in the record's JSON by
   * label or by field type. Only the UID and flags go on argv. A record that
   * does not exist makes Commander fail, which is passed on as an error.
   */
  async readLinked(locator: ParsedLocator): Promise<string | null> {
    const [uid] = locator.path;
    if (locator.field === 'password') {
      const value = (await this.run(['get', uid, '--format', 'password'])).replace(/\r?\n$/, '');
      return value.length > 0 ? value : null;
    }
    const out = await this.run(['get', uid, '--format', 'json']);
    let record: any;
    try {
      record = JSON.parse(out);
    } catch {
      throw new Error(`keeper get ${uid}: expected record JSON`);
    }
    const fields = [record?.fields, record?.custom].flatMap((list) => (Array.isArray(list) ? list : []));
    const match = fields.find((f) => f?.label === locator.field) ?? fields.find((f) => f?.type === locator.field);
    const value = Array.isArray(match?.value) ? match.value[0] : match?.value;
    return typeof value === 'string' && value.length > 0 ? value : null;
  }
}
