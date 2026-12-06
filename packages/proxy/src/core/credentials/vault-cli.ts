/**
 * Starting a vault's command-line tool (`bw`, `op`, `keeper`).
 *
 * The tool is found once, when the store is made, and started by that
 * absolute path from then on, so a file that appears earlier on PATH while
 * the process runs is not picked up. It is found by asking `which`, which is
 * itself looked up on PATH; `which` is given the same reduced environment. The tool's environment is the process's
 * own without aquaman's secrets and without the secrets of vaults the tool
 * has nothing to do with.
 */

export type VaultCli = 'bw' | 'op' | 'keeper';

/** Variables that carry a secret of one vault, by the tool that may be given them. */
const VAULT_SECRETS: ReadonlyArray<{ tool: VaultCli | null; matches: (name: string) => boolean }> = [
  // No vault tool is given the Vault token or the provider keys setup reads from the environment.
  { tool: null, matches: (n) => n === 'VAULT_TOKEN' || n === 'ANTHROPIC_API_KEY' || n === 'OPENAI_API_KEY' },
  { tool: 'bw', matches: (n) => n === 'BW_SESSION' || n === 'BW_CLIENTSECRET' || n === 'BW_PASSWORD' },
  { tool: 'op', matches: (n) => n === 'OP_SERVICE_ACCOUNT_TOKEN' || n === 'OP_CONNECT_TOKEN' || n.startsWith('OP_SESSION_') },
  { tool: 'keeper', matches: (n) => n === 'KEEPER_PASSWORD' || n === 'KSM_CONFIG' || n === 'KSM_TOKEN' },
];

/**
 * The environment for a vault tool this process starts. Everything named
 * `AQUAMAN_*` stays behind (the encrypted-file and KeePassXC passwords and the
 * loopback token travel under such names), and so does every other vault's
 * secret. What the tool reads for itself (its config directory, a proxy, a
 * certificate bundle) is passed on.
 */
export function vaultCliEnv(tool: VaultCli, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (name.startsWith('AQUAMAN_')) continue;
    if (VAULT_SECRETS.some((s) => s.tool !== tool && s.matches(name))) continue;
    env[name] = value;
  }
  return env;
}

/**
 * What `which` answered, if it is one absolute path. Anything else (nothing,
 * several lines, a relative path from a relative PATH entry) is not a place
 * to start a program from.
 */
export function pinnedPath(whichStdout: unknown): string | null {
  const text = String(whichStdout ?? '').trim();
  return text.startsWith('/') && !/[\r\n]/.test(text) ? text : null;
}
