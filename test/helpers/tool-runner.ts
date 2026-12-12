/**
 * A stand-in for the runner that starts a vault's tool, for tests that script
 * the tool's answers.
 *
 * Those tests replace `spawnSync` of `node:child_process` with a function
 * that answers as `op` or `bw` would. The stores start their tool through
 * `runTool()` in `vault-cli.ts`; here it hands every start to that same
 * function, so a test's script answers the store whichever way it asks.
 *
 *   vi.mock('<path>/vault-cli.js', async (original) =>
 *     (await import('<path>/helpers/tool-runner.js')).withScriptedRunner(original));
 */

import type * as VaultCli from '../../packages/proxy/src/core/credentials/vault-cli.js';

export async function withScriptedRunner(original: () => Promise<unknown>): Promise<typeof VaultCli> {
  const actual = (await original()) as typeof VaultCli;
  const runTool: typeof VaultCli.runTool = async (command, args, opts) => {
    const { spawnSync } = await import('node:child_process');
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync(command, [...args], {
        encoding: 'utf-8',
        env: opts.env,
        input: opts.input,
        maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
      });
    } catch (err) {
      // What a tool that cannot be started looks like to the store.
      return { status: null, stdout: '', stderr: '', error: err instanceof Error ? err : new Error(String(err)) };
    }
    return {
      status: result?.status ?? null,
      stdout: String(result?.stdout ?? ''),
      stderr: String(result?.stderr ?? ''),
      ...(result?.error ? { error: result.error } : {}),
    };
  };
  return { ...actual, runTool };
}
