/**
 * `POST /_services/approve`: a command asks whether aquaman may send
 * credentials for a service from services.yaml, and the daemon puts that
 * question to the person at the screen, with the address the credentials
 * would go to.
 *
 * services.yaml can be written by any program running as the user, so the
 * definition is not taken from the request: the daemon shows the one it
 * loaded itself, and records the approval for exactly that definition. The
 * endpoint answers a status and nothing else.
 *
 * It shares the limits of `/broker/request`, through the same counters: one
 * dialog at a time, a bounded number per window, and no repeat for a while
 * after a decline.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { clampPromptTimeout, type CredentialPrompter, type PromptResult } from './credential-prompt.js';
import type { PromptLimiter } from './service-consent.js';
import { serviceDestinations, type ApprovableService } from './core/credentials/service-approvals.js';
import { isVaultLocked } from './core/credentials/vault-lock.js';
import { isVaultToolError } from './core/credentials/vault-cli.js';
import { isReservedService } from './core/credentials/reserved.js';

/** Starts with `/_`, which no service name can, and which the route token is refused on. */
export const SERVICE_APPROVE_PATH = '/_services/approve';

const SERVICE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** What a person runs to be asked. */
export const serviceApproveManual = (name: string): string => `A person runs once, on this machine: aquaman services approve ${name}`;

export interface ServiceApprovalContext {
  /** Whether the caller is the operator, on the owner-only socket. Nobody else is asked. */
  operator: boolean;
  /** Absent on a proxy that shows no dialogs (OpenClaw-hosted, or the broker switched off). */
  prompter: CredentialPrompter | undefined;
  limiter: PromptLimiter;
  /** The definition this proxy loaded under a name; `builtin` for one that is part of aquaman. */
  lookup(name: string): ApprovableService | 'builtin' | undefined;
  /** Absent on a proxy that does not check approvals. */
  approvals: { has(def: ApprovableService): Promise<boolean>; approve(def: ApprovableService): Promise<void> } | undefined;
  /** Record the outcome under the service's name; `error` is absent for an approval. */
  audit(service: string, error?: string): void;
  lockedBody(err: unknown): Record<string, unknown>;
}

/**
 *   200 { status: "ready" }     this definition is approved already
 *   200 { status: "approved" }  the person allowed it, and it is recorded
 *   200 { status: "declined" }  the person said no (or did so recently); no `fix`
 *   200 { status: "pending" }   nobody could be asked; `fix` says what a person runs
 *   400 / 404 { code }          not a custom service this proxy loaded, or not the Unix socket
 */
export async function handleServiceApproval(req: IncomingMessage, res: ServerResponse, ctx: ServiceApprovalContext): Promise<void> {
  res.setHeader('Content-Type', 'application/json');
  const reply = (statusCode: number, body: Record<string, unknown>) => {
    res.statusCode = statusCode;
    res.end(JSON.stringify(body));
  };
  const usage = 'POST { "service": "<name>" }';

  let bodyBuf = '';
  for await (const chunk of req) {
    bodyBuf += (chunk as Buffer).toString('utf-8');
    if (bodyBuf.length > 1024) {
      reply(400, { error: 'Request body too large', fix: usage });
      return;
    }
  }
  let body: { service?: unknown; timeout_seconds?: unknown } | null;
  try {
    body = JSON.parse(bodyBuf);
  } catch {
    body = null;
  }
  if (body === null || typeof body !== 'object') {
    reply(400, { error: 'Request body is not a JSON object', fix: usage });
    return;
  }

  if (!ctx.operator) {
    reply(404, { error: 'A service is only approved over the Unix socket', fix: 'Run in a terminal: aquaman services approve <name>', code: 'service_approval_local_only' });
    return;
  }
  if (!ctx.prompter || !ctx.approvals) {
    reply(404, {
      error: 'Approval dialogs are disabled on this proxy',
      fix: 'OpenClaw-hosted proxies never show dialogs. Stop the gateway, run: aquaman daemon, approve the service, then start the gateway again',
      code: 'broker_disabled',
    });
    return;
  }
  const name = body.service;
  if (typeof name !== 'string' || !SERVICE_NAME.test(name) || isReservedService(name)) {
    reply(400, { error: 'Missing or invalid "service"', fix: usage, code: 'service_name_invalid' });
    return;
  }
  const def = ctx.lookup(name);
  if (def === 'builtin') {
    reply(400, { error: `"${name}" is a built-in service: its address is part of aquaman and it needs no approval`, code: 'service_builtin' });
    return;
  }
  if (def === undefined) {
    reply(404, {
      error: `The running daemon has no service "${name}"`,
      fix: 'Add it to services.yaml (aquaman services validate), restart the daemon (aquaman stop, then aquaman daemon), then run this command again',
      code: 'service_unknown',
    });
    return;
  }

  try {
    if (await ctx.approvals.has(def)) {
      reply(200, { status: 'ready', service: name });
      return;
    }
  } catch (err) {
    if (isVaultLocked(err) || isVaultToolError(err)) {
      reply(503, ctx.lockedBody(err));
      return;
    }
    reply(500, { error: 'The approval record could not be read from the vault', fix: 'Run: aquaman doctor', code: 'approval_unreadable' });
    return;
  }

  const { limiter } = ctx;
  const cooldownKey = `service-approval:${name}`;
  const manual = serviceApproveManual(name);
  const now = Date.now();
  const declinedAt = limiter.declinedAt.get(cooldownKey);
  if (declinedAt !== undefined && now - declinedAt < limiter.cooldownMs) {
    ctx.audit(name, `declined: service ${name}`);
    reply(200, { status: 'declined', service: name, reason: 'declined a few minutes ago; not asking again yet' });
    return;
  }
  limiter.setTimes(limiter.times().filter((t) => now - t < limiter.windowMs));
  if (limiter.isOpen() || limiter.times().length >= limiter.maxPerWindow) {
    ctx.audit(name, `pending: service ${name}`);
    reply(200, {
      status: 'pending',
      service: name,
      reason: limiter.isOpen() ? 'another request is waiting for an answer' : 'too many requests in a short time',
      fix: manual,
    });
    return;
  }

  limiter.setOpen(true);
  limiter.times().push(now);
  limiter.saved?.();
  let result: PromptResult;
  try {
    result = await ctx.prompter.askService({ service: name, ...serviceDestinations(def), timeoutSeconds: clampPromptTimeout(body.timeout_seconds) });
  } catch (err) {
    result = { outcome: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
  } finally {
    limiter.setOpen(false);
  }

  if (result.outcome === 'approved') {
    try {
      // For the definition that was shown, which is the one this proxy forwards with.
      await ctx.approvals.approve(def);
    } catch (err) {
      ctx.audit(name, `approval not recorded: service ${name}`);
      if (isVaultLocked(err) || isVaultToolError(err)) {
        reply(503, ctx.lockedBody(err));
        return;
      }
      reply(500, { error: 'The approval could not be written to the vault', fix: 'Run: aquaman doctor', code: 'approval_not_recorded' });
      return;
    }
    ctx.audit(name);
    reply(200, { status: 'approved', service: name });
    return;
  }
  if (result.outcome === 'declined') {
    limiter.declinedAt.set(cooldownKey, Date.now());
    limiter.saved?.();
    // No `fix`: the command that does what the person just refused is not handed back.
    ctx.audit(name, `declined: service ${name}`);
    reply(200, { status: 'declined', service: name, reason: 'the person at the dialog said no' });
    return;
  }
  ctx.audit(name, `pending: service ${name}`);
  reply(200, {
    status: 'pending',
    service: name,
    // Anything but a plain yes or no, a typed value included, counts as no answer.
    reason: result.outcome === 'timeout' ? 'nobody answered the dialog'
      : result.outcome === 'unavailable' ? result.reason
      : 'the dialog did not return an approval',
    ...(result.outcome === 'unavailable' ? { code: 'prompt_unavailable' } : {}),
    fix: result.outcome === 'unavailable' && result.fix ? result.fix : manual,
  });
}
