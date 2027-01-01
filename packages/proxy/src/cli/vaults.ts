/** The vaults aquaman can use, as the commands and the Mac app list them. Nothing here opens one. */

import { getConfigDir, loadConfig } from '../core/index.js';
import type { CredentialBackend } from '../core/types.js';
import { findOnPath, VAULT_READ_CAN_PROMPT } from '../core/credentials/vault-cli.js';
import { homeFolderName } from '../core/credentials/store.js';
import { shownVaults, VAULT_TITLE } from '../core/credentials/vaults.js';

export interface VaultLine {
  name: CredentialBackend;
  title: string;
  /** Holds aquaman's own records, and every key that is in no added vault. */
  main: boolean;
  added: boolean;
  new_keys: boolean;
  /** What it takes is on this computer already. */
  found: boolean;
  /** Reading it can make it ask the person. */
  asks: boolean;
  /** An added vault that a person has to unlock first; known only while aquaman runs. */
  locked?: boolean;
  /** What this vault calls the places inside it, for one that has them. */
  word?: string;
  /** The one that new keys of this vault go to. Left out when only its ID is known. */
  folder?: string;
  /** What has to be there first, for one that is not found. */
  needs?: string;
}

const TOOL: Partial<Record<CredentialBackend, string>> = { '1password': 'op', bitwarden: 'bw', keeper: 'keeper' };
const NEEDS: Partial<Record<CredentialBackend, string>> = {
  '1password': "1Password's command line tool, op",
  bitwarden: "Bitwarden's command line tool, bw",
  keeper: "Keeper's command line tool, and keeperFolderUid in ~/.aquaman/config.yaml",
  keepassxc: 'Your .kdbx file and its key file, named in ~/.aquaman/config.yaml',
  vault: "Your server's address and a token, in ~/.aquaman/config.yaml",
  'encrypted-file': 'A password in AQUAMAN_ENCRYPTION_PASSWORD, set before aquaman starts',
};

export function vaultLines(): VaultLine[] {
  const { credentials } = loadConfig();
  const main = credentials.backend;
  const words: Partial<Record<CredentialBackend, string>> = { '1password': 'vault', bitwarden: credentials.bitwardenOrganizationId ? 'collection' : 'folder', keeper: 'folder', vault: 'secrets engine' };
  const shown = shownVaults(getConfigDir(), main);
  const added = shown?.added ?? [];
  const inUse = [main, ...added];
  return [...inUse, ...(Object.keys(VAULT_TITLE) as CredentialBackend[]).filter((n) => !inUse.includes(n))]
    .filter((n) => n === main || added.includes(n) || (n === 'keychain' ? process.platform === 'darwin' : n === 'systemd-creds' ? process.platform === 'linux' : true))
    .map((name) => {
      const tool = TOOL[name];
      // Keeper takes a setting besides its tool, so the tool alone does not make it ready.
      const found = name === main || added.includes(name) || name === 'keychain' || name === 'systemd-creds' || (name !== 'keeper' && tool !== undefined && findOnPath(tool) !== null);
      const folder = shown?.within[name] ?? homeFolderName(name, credentials);
      return {
        name, title: VAULT_TITLE[name], main: name === main, added: added.includes(name), new_keys: name === (shown?.newKeys ?? main), found,
        asks: VAULT_READ_CAN_PROMPT.has(name), ...(words[name] ? { word: words[name] } : {}), ...(folder ? { folder } : {}), ...(found || !NEEDS[name] ? {} : { needs: NEEDS[name] }),
      };
    });
}
