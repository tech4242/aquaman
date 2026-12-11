/**
 * Stands in for the daemon and for a command in scripts/e2e-polkit.sh: the
 * real functions from polkit.ts and cli/polkit.ts, run against a real polkit.
 *
 *   driver status
 *   driver approve <action> <seconds> [--internal] [--delay <ms>] name=value...
 *   driver agent <pid>            register this terminal for <pid>, then wait
 *   driver policy <user>...       print the policy file
 */
import { polkitApprove, polkitPolicy, polkitStatus, type PolkitAction } from '../../packages/proxy/src/polkit.js';
import { startTerminalAgent } from '../../packages/proxy/src/cli/polkit.js';

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'status') {
    console.log(JSON.stringify(await polkitStatus()));
    return;
  }
  if (command === 'policy') {
    process.stdout.write(polkitPolicy(rest));
    return;
  }
  if (command === 'agent') {
    const agent = await startTerminalAgent(Number(rest[0]));
    console.log(agent ? 'AGENT_READY' : 'AGENT_NONE');
    if (agent) await new Promise((resolve) => setTimeout(resolve, 30000));
    agent?.stop();
    return;
  }
  if (command === 'approve') {
    const [action, seconds, ...more] = rest;
    const details: Record<string, string> = {};
    let internalAgent = false;
    let delay = 0;
    for (let i = 0; i < more.length; i++) {
      if (more[i] === '--internal') internalAgent = true;
      else if (more[i] === '--delay') delay = Number(more[++i]);
      else details[more[i].slice(0, more[i].indexOf('='))] = more[i].slice(more[i].indexOf('=') + 1);
    }
    console.log(`PID ${process.pid}`);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    console.log(`RESULT ${JSON.stringify(await polkitApprove({ action: action as PolkitAction, details, seconds: Number(seconds), internalAgent }))}`);
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
