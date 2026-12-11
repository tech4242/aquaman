/**
 * On Linux an approval is the account password, asked by polkit, and whether
 * that is set up is a fact of the machine the tests run on (CI: it is not).
 * `aquaman init --agent` and `aquaman doctor` report it, so a test of what
 * else they say reads their answer through these.
 */

import { polkitStatus } from '../../packages/proxy/src/polkit.js';

/** False only on a Linux machine where nothing can be approved yet. */
export const APPROVALS_READY = process.platform !== 'linux' || (await polkitStatus()).ready;

export const APPROVAL_STEP = 'make approvals possible on this machine';

/** JSON a command printed, without the step that depends on this machine's polkit. */
export function parsedWithoutApprovalStep(text: string): any {
  const out = JSON.parse(text);
  if (out && Array.isArray(out.human_steps)) out.human_steps = out.human_steps.filter((s: unknown) => typeof s !== 'string' || !s.startsWith(APPROVAL_STEP));
  return out;
}
