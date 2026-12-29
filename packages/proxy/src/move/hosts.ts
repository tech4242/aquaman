/**
 * Taking an agent host's keys into the vault: the half of `aquaman move
 * hermes` and `aquaman move openclaw` that the daemon does.
 *
 * It reads the host's settings once, after a person asked for the move, and
 * stores what it found. It writes nothing there: the setting is changed
 * afterwards by the host's own program, and until then the host goes on with
 * the key it has. Where the settings are is worked out here; a caller names
 * the host and its profile, never a file.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CredentialStore } from '../core/credentials/store.js';
import { getHermesEnvPath, isHermesProfileName } from '../hermes/config-writer.js';
import { isOpenClawProfileName, openclawPaths } from '../openclaw/config-file.js';
import type { ProjectKeyItem } from '../credential-prompt.js';
import { assignment } from './env-file.js';
import { LOCAL_ADDRESS, isVendorAddress, openclawRoutable } from './openclaw-routes.js';
import { KeyError, fresh, openOwn } from './keys.js';

export type HostName = 'hermes' | 'openclaw';
export const isHostName = (v: unknown): v is HostName => v === 'hermes' || v === 'openclaw';

export interface HostKey extends ProjectKeyItem { value: string }

/** The settings whose requests a host can send through the proxy: name in the file, service. */
const MOVABLE: Record<HostName, ReadonlyArray<readonly [string, string]>> = {
  hermes: [['ANTHROPIC_API_KEY', 'anthropic'], ['OPENAI_API_KEY', 'openai']],
  openclaw: [['models.providers.anthropic.apiKey', 'anthropic'], ['models.providers.openai.apiKey', 'openai'], ['channels.telegram.botToken', 'telegram']],
};

/** `${VAR}` and what setups write in a key's place are not keys. */
function isKey(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && /^[\x21-\x7e]+$/.test(value) && !value.startsWith('aqm_') && !/^aquaman/.test(value) && !value.includes('${');
}

/**
 * The keys of a host that can be moved, as its settings hold them now.
 * `expected` is the file the caller is about to have changed. It is compared
 * and never opened: a host kept in another place in the caller's terminal
 * than in the daemon's environment would have one file's keys stored and
 * another file's settings changed.
 */
export async function hostKeys(host: HostName, profile: string | undefined, expected: string, home: string = os.homedir()): Promise<HostKey[]> {
  if (profile !== undefined && !(host === 'hermes' ? isHermesProfileName : isOpenClawProfileName)(profile)) throw new KeyError('profile_invalid', 'Not the name of a profile');
  const file = host === 'hermes' ? getHermesEnvPath(home, profile) : openclawPaths(profile).configPath;
  if (expected !== file) throw new KeyError('host_elsewhere', `Here ${host === 'hermes' ? 'Hermes' : 'OpenClaw'} keeps its settings in ${expected}, and aquaman was started where they are in ${file}`, 'Run in this terminal: aquaman stop, then aquaman start');
  const { text } = await openOwn(file);
  let read: (name: string) => unknown;
  let routable = (_service: string): boolean => true;
  if (host === 'hermes') {
    read = (name) => { const found = assignment(text, name); return found.ok ? found.line.value : undefined; };
    // An address of the person's own stays theirs, and so does one that cannot be read with certainty.
    routable = (service) => {
      const at = assignment(text, `${service.toUpperCase()}_BASE_URL`);
      return at.ok ? isVendorAddress(service, at.line.value) || LOCAL_ADDRESS.test(at.line.value) : at.reason === 'missing';
    };
  } else {
    let config: any;
    try { config = JSON.parse(text); } catch { throw new KeyError('host_config_unreadable', 'openclaw.json holds comments or is not complete, so aquaman cannot read it with certainty', 'Run: openclaw doctor --fix'); }
    routable = (service) => openclawRoutable(config, service);
    read = (name) => name.split('.').reduce<any>((node, part) => (node !== null && typeof node === 'object' ? node[part] : undefined), config);
  }
  const project = `${host === 'hermes' ? 'Hermes' : 'OpenClaw'}${profile ? ` (${profile})` : ''}`;
  return MOVABLE[host].flatMap(([name, service]) => {
    const value = read(name);
    return isKey(value) && routable(service) ? [{ name, service, file, project, value }] : [];
  });
}

/**
 * The copies of `openclaw.json` that OpenClaw keeps beside it and that still
 * hold a key which can be moved. They are its backups, so they are named to
 * the person and left alone.
 */
export function backupsWithKeys(configPath: string): string[] {
  const dir = path.dirname(configPath);
  let names: string[];
  try { names = fs.readdirSync(dir).filter((n) => n.startsWith(`${path.basename(configPath)}.`)); } catch { return []; }
  return names.map((n) => path.join(dir, n)).filter((file) => {
    try {
      const config = JSON.parse(fs.readFileSync(file, 'utf-8'));
      return MOVABLE.openclaw.some(([name]) => isKey(name.split('.').reduce<any>((node, part) => node?.[part], config)));
    } catch { return false; }
  });
}

/**
 * Stores one key under the service's own name, where an agent host's requests
 * get theirs from. Another key that is there already is not replaced: agent
 * hosts share one key per service, so which of the two it is, is the person's
 * choice.
 */
export async function takeHostKey(store: CredentialStore, key: string, found: HostKey): Promise<void> {
  const there = await fresh(store, found.service, key);
  if (there === found.value) return;
  if (there !== null) {
    throw new KeyError('vault_has_other', `Your vault holds a different ${found.service} key already, and agent hosts share one`, `To use the one in the vault, take the key out of ${found.project} yourself; to use this one, first run: aquaman credentials delete ${found.service} ${key}`);
  }
  await store.set(found.service, key, found.value);
  if (await fresh(store, found.service, key) !== found.value) throw new KeyError('vault_did_not_keep', 'The vault did not give back what was stored', 'Run: aquaman doctor');
}
