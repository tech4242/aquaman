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

import * as os from 'node:os';
import type { CredentialStore } from '../core/credentials/store.js';
import { getHermesEnvPath, isHermesProfileName } from '../hermes/config-writer.js';
import { isOpenClawProfileName, openclawPaths } from '../openclaw/config-file.js';
import type { ProjectKeyItem } from '../credential-prompt.js';
import { assignment } from './env-file.js';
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

/** The keys of a host that can be moved, as its settings hold them now. */
export async function hostKeys(host: HostName, profile: string | undefined, home: string = os.homedir()): Promise<HostKey[]> {
  if (profile !== undefined && !(host === 'hermes' ? isHermesProfileName : isOpenClawProfileName)(profile)) throw new KeyError('profile_invalid', 'Not the name of a profile');
  const file = host === 'hermes' ? getHermesEnvPath(home, profile) : openclawPaths(profile).configPath;
  const { text } = await openOwn(file);
  let read: (name: string) => unknown;
  if (host === 'hermes') {
    read = (name) => { const found = assignment(text, name); return found.ok ? found.line.value : undefined; };
  } else {
    let config: any;
    try { config = JSON.parse(text); } catch { throw new KeyError('host_config_unreadable', 'openclaw.json holds comments or is not complete, so aquaman cannot read it with certainty', 'Run: openclaw doctor --fix'); }
    read = (name) => name.split('.').reduce<any>((node, part) => (node !== null && typeof node === 'object' ? node[part] : undefined), config);
  }
  const project = `${host === 'hermes' ? 'Hermes' : 'OpenClaw'}${profile ? ` (${profile})` : ''}`;
  return MOVABLE[host].flatMap(([name, service]) => {
    const value = read(name);
    return isKey(value) ? [{ name, service, file, project, value }] : [];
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
