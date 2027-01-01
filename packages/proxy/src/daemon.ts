/**
 * Credential proxy daemon - holds secrets and proxies authenticated API calls
 * OpenClaw connects to this proxy via Unix domain socket instead of directly to external APIs
 */

import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleKeys, placeSaid } from './move/keys-endpoint.js';
import { isProjectToken, type ProjectTokens, LOCAL_TOKEN_ANYWHERE } from './core/credentials/project-tokens.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { type CredentialStore, generateId } from './core/index.js';
import { ServiceRegistry, createServiceRegistry, type ServiceDefinition, type AuthMode } from './service-registry.js';
import { OAuthTokenCache, createOAuthTokenCache } from './oauth-token-cache.js';
import { matchPolicy, type PolicyConfig } from './request-policy.js';
import { awsHeaderActions, awsBodyKind, formBodyActions, s3DeleteKeys } from './aws-policy.js';
import { parseRequestTarget, policyPathInterpretations, policyMethods, policyPathOverrides, policyHeadersOf, requestOverrides, withBodyOverrides } from './request-target.js';
import { bodyScannerFor, type BodyScanner, type BodyOverrides } from './body-overrides.js';
import { clampPromptTimeout, type CredentialPrompter, type PromptResult, type LoginItemUnit } from './credential-prompt.js';
import { handleServiceConsent, SERVICE_CONSENT_PATH, type PromptLimiter } from './service-consent.js';
import type { DialogLimitsStore } from './dialog-limits.js';
import { handleServiceApproval, SERVICE_APPROVE_PATH } from './service-approval.js';
import type { ApprovableService } from './core/credentials/service-approvals.js';
import { isReservedService, reservedServiceRefusal, type BrokerScope } from './broker-scope.js';
import { routableKeys, routeRequiredKeys, routeKeyMismatch, basicTokenCandidates, textCarries, tokenNeedles, bodyGuard } from './route-auth.js';
import {
  AWS_DNS_SUFFIX,
  EMPTY_PAYLOAD_SHA256,
  SIGV4_MAX_BUFFERED_BODY,
  SIGV4_MAX_BUFFERED_BODIES,
  SIGV4_BODY_READ_TIMEOUT_MS,
  sigV4HeaderPaths,
  SIGV4_PLACEHOLDER_SECRET,
  amzDate,
  canonicalQuery,
  canonicalUri,
  isSigV4SignedHeader,
  isSigV4StrippedHeader,
  parseSigV4Authorization,
  payloadPlan,
  resolveSigV4Target,
  sha256Hex,
  sigV4AuthorizationRefusal,
  sigV4RouteEnv,
  sigV4RoutingSegmentCount,
  sigV4TokenCandidates,
  sigV4WireSegments,
  signSigV4,
} from './sigv4.js';
import type { CredentialLinker } from './core/credentials/linked-store.js';
import { linkRequestPlan, linkUnreadableReply } from './link-request.js';
import { VaultsError } from './core/credentials/vaults.js';
import { isVaultLocked as isLockedVault, VAULT_LOCKED_CODE, VAULT_UNLOCK_FIX } from './core/credentials/vault-lock.js';
import { isVaultToolError } from './core/credentials/vault-cli.js';
import { handleVaultUnlock, handleVaultLock, VAULT_UNLOCK_PATH, VAULT_LOCK_PATH } from './vault-session.js';
import { AGENT_HOSTS, isAgentHost, type AgentAccess, type AgentHost } from './core/credentials/agent-access.js';
import { saidOfItself } from './audit-record.js';
import type { CredentialAccess } from './core/types.js';
import { type Caller, type Endpoint, CACHE_DROP_PATH, KEYS_PATH, callerLabel, endpointFor, isOperator, mayCall, ON_BEHALF_HEADER } from './caller.js';

/**
 * What a caller is told when the vault is locked: a state a person ends with
 * one command, not a missing credential and not a broken backend. 503
 * because it passes; the code and the fix are the same on every endpoint.
 */
/** How many requests one token holder may have under way at once, unless the config says otherwise. */
export const IN_FLIGHT_MAX = 64;

/**
 * The vault could not be asked: it is locked, too many reads are waiting for
 * its tool, or the tool did not finish and was stopped. Each is answered 503
 * with its own code and fix, and never as "not found": a consumer must not
 * carry on without the credential.
 */
function vaultUnavailable(err: unknown): err is Error & { code: string; fix?: string } {
  return isLockedVault(err) || isVaultToolError(err);
}

function vaultUnavailableBody(err: unknown): { error: string; fix: string; code: string } {
  return {
    error: err instanceof Error ? err.message : 'The vault is locked',
    fix: (err as { fix?: string } | null)?.fix ?? VAULT_UNLOCK_FIX,
    code: isVaultToolError(err) ? err.code : VAULT_LOCKED_CODE,
  };
}

/** The code an audit entry names for a vault that could not be asked. */
function vaultCode(err: unknown): string {
  return isVaultToolError(err) ? err.code : VAULT_LOCKED_CODE;
}

// Service name validation: lowercase alphanum, dots, hyphens, underscores
const SAFE_SERVICE_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * A url-path service carries its credential in a path segment instead of a
 * header (Telegram: `/bot<TOKEN>/sendMessage`). A client pointed at us sends
 * that segment filled with whatever it has — a placeholder, or on the loopback
 * listener the aquaman token, because the segment is the only auth slot the
 * shape has.
 */
export interface UrlPathCredentialSlot {
  /** Index of the credential segment within the service-relative path. */
  index: number;
  /** What the client put there. Never forwarded upstream. */
  presented: string;
}

/**
 * Only the first two segments are considered. Telegram builds exactly
 * `/bot<TOKEN>/<method>` and `/file/bot<TOKEN>/<file_path>`, so a deeper scan
 * would only add ways for a method or file name to be mistaken for the slot.
 */
const URL_PATH_SLOT_SCAN_DEPTH = 2;

/**
 * Locate the credential segment in a service-relative path.
 *
 * Returns null when the client sent no such segment, which is the shape the
 * plugin's fetch interceptor produces (`/telegram/sendMessage`). Callers then
 * insert the credential at index 0, the pre-v0.15.0 behaviour.
 */
export function findUrlPathCredentialSlot(
  segments: string[],
  authPathTemplate: string
): UrlPathCredentialSlot | null {
  const templateSegments = authPathTemplate.split('/').filter(s => s);
  if (templateSegments.length !== 1) return null;
  const [prefix, suffix] = templateSegments[0].split('{token}');
  if (suffix === undefined) return null;

  const depth = Math.min(segments.length, URL_PATH_SLOT_SCAN_DEPTH);
  for (let index = 0; index < depth; index++) {
    const segment = segments[index];
    if (segment.length <= prefix.length + suffix.length) continue;
    if (!segment.startsWith(prefix) || !segment.endsWith(suffix)) continue;
    return {
      index,
      presented: segment.slice(prefix.length, segment.length - suffix.length)
    };
  }
  return null;
}

/**
 * Constant-time string comparison that doesn't leak length via an early
 * return. timingSafeEqual requires equal-length buffers, so unequal lengths
 * are compared against self (to burn comparable time) and then rejected.
 */
/** The Host header names this machine's loopback interface (any port). */
function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return true; // HTTP/1.0 clients; a browser always sends one
  // The whole header is matched: a name, then at most a port. Anything after
  // the closing bracket of an IPv6 literal other than a port is not this host.
  const m = /^(\[[^\]]*\]|[^:]*)(?::\d{1,5})?$/.exec(host);
  if (!m) return false;
  const name = m[1].toLowerCase();
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

function timingSafeStrEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ab.length !== bb.length) {
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

// Read version from package.json
const __daemonFilename = fileURLToPath(import.meta.url);
const __daemonDirname = path.dirname(__daemonFilename);
const daemonPkgJson = JSON.parse(fs.readFileSync(path.resolve(__daemonDirname, '../package.json'), 'utf-8'));
const DAEMON_VERSION: string = daemonPkgJson.version;

export interface CredentialProxyOptions {
  socketPath: string;
  store: CredentialStore;
  allowedServices: string[];
  /**
   * Called once per request with what happened; the CLI writes the audit
   * entry here. If it throws or rejects, the entry was not written: a broker
   * resolve then refuses to return the value, and a forwarded request's
   * response is withheld from the client.
   */
  onRequest?: (info: RequestInfo) => unknown;
  serviceRegistry?: ServiceRegistry;
  requestTimeout?: number; // How long an upstream may send nothing, in ms; 30000 when unset. `credentials.upstreamIdleTimeoutSeconds` in config.yaml.
  policyConfig?: PolicyConfig;
  /**
   * Opt-in loopback TCP listener for foreign-language agent hosts (Hermes)
   * that can't dial a UDS. Default-off. When set, the proxy ALSO listens on
   * `host:port` (host defaults to 127.0.0.1) and requires every request on
   * that listener to present `token` — as `x-api-key`, `Authorization: Bearer`,
   * or `x-aquaman-token`. Requests on the UDS are unaffected (file-perm gated).
   */
  loopback?: { port: number; token: string; host?: string; /** Requests one token holder may have under way at once (`IN_FLIGHT_MAX` when unset). */ maxRequestsInFlight?: number; /** The tokens of agent hosts that have one of their own, as they are now. */ agentTokens?: () => Partial<Record<AgentHost, string>> };
  /**
   * Credential broker (`POST /broker/resolve`) scope. When omitted the broker
   * is OFF: the endpoint refuses every request without touching the vault.
   * Only `aquaman daemon` passes a scope; OpenClaw-hosted proxies never do.
   * See broker-scope.ts for the rules.
   */
  broker?: BrokerScope;
  /**
   * `POST /broker/request`: an agent asks for a credential by reference and
   * the human supplies or approves it in a dialog the daemon shows. Needs
   * `broker` as well; without both the endpoint is off. Unix socket only.
   */
  credentialRequests?: {
    prompter: CredentialPrompter;
    /** Persist the ref as declared, so the broker scope serves it from now on. */
    declare(service: string, key: string): void | Promise<void>;
    /** Keeps a service agent hosts may reach from now on in the config; `allowedServices` follows at once. */
    serve?: (service: string) => void;
    /**
     * Makes links to items that already exist in the vault (`from` in the
     * request). Without it a request that names an item is refused.
     */
    links?: CredentialLinker;
  };
  /**
   * A person's approvals for handing a reference's value out. With it, a
   * declared reference is resolved only once it is approved; `aquaman daemon`
   * always passes it.
   */
  refApprovals?: {
    has(service: string, key: string): Promise<boolean>;
    approve(service: string, key: string): Promise<void>;
    /** The narrower approval: a program may be routed to the reference. */
    hasRoute(service: string, key: string): Promise<boolean>;
    approveRoute(service: string, key: string): Promise<void>;
  };
  /**
   * A person's approvals for services from services.yaml. With it, the proxy
   * adds a credential for such a service, and routes a program to it, only
   * once the definition it loaded is approved; every serving command passes it.
   */
  serviceApprovals?: {
    has(def: ApprovableService): Promise<boolean>;
    approve(def: ApprovableService): Promise<void>;
  };
  /**
   * The tokens that stand in projects' files where their keys were. Every
   * serving command passes it, so a project works whichever proxy is up; keys
   * are only moved where dialogs are shown.
   */
  projectTokens?: ProjectTokens;
  /**
   * Which agent hosts a person cut off. With it, a request with the token of
   * one that was is refused before anything else is looked at; every serving
   * command passes it.
   */
  agentAccess?: AgentAccess;
  /** What this proxy is, said over the socket: the daemon, or one an OpenClaw gateway started for itself. */
  role?: 'daemon' | 'openclaw';
  /**
   * What a login item for this proxy runs: its own Node binary, CLI entry and
   * config directory. Named in the login-item dialog and returned with an
   * approval; `aquaman daemon` passes it.
   */
  loginItem?: LoginItemUnit;
  /**
   * Where the dialog limits are kept across a restart. With it, stopping and
   * starting the proxy does not set the limits back; `aquaman daemon` passes it.
   */
  dialogLimits?: DialogLimitsStore;
  /** Bounds on AWS request bodies held in memory to be hashed. Defaults: `SIGV4_MAX_BUFFERED_BODIES`, `SIGV4_BODY_READ_TIMEOUT_MS`. */
  sigv4?: { maxBufferedBodies?: number; bodyReadTimeoutMs?: number };
  /** Bounds on request bodies read ahead for a method they name. Defaults: `BODY_HOLD_MAX`, `BODY_HOLD_TOTAL`, `BODY_HOLD_TIMEOUT_MS`. */
  bodyHold?: { max?: number; total?: number; timeoutMs?: number };
  /**
   * Called when a session handed over on `/_vault/unlock` opened the vault,
   * so whatever waited for the vault (the audit anchor) can go on.
   */
  onVaultUnlocked?: () => void;
}

/** Headers about one connection and not about the request, in either direction. */
const OWN_CONNECTION = ['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'trailer'];

const ACCESS_ENDED = { error: 'The person using this machine ended this agent\'s access to their keys. Only they can turn it on again', code: 'agent_access_ended' };
/** What an app is told whose token was taken back while its request was under way. */
const TOKEN_ENDED = { error: 'The person using this machine ended this project\'s access to the key', fix: 'Run: aquaman keys', code: 'project_access_ended' };

const AUDIT_UNAVAILABLE_FIX = 'Check that the audit directory (~/.aquaman/audit by default) is writable and the disk is not full. Run: aquaman doctor';
const AUDIT_UNAVAILABLE_NOT_SENT = {
  error: 'The audit log could not be written, so the request was not sent',
  fix: AUDIT_UNAVAILABLE_FIX,
  code: 'audit_unavailable',
};
const AUDIT_UNAVAILABLE_FORWARD = {
  error: 'The audit log could not be written, so the response was withheld',
  fix: AUDIT_UNAVAILABLE_FIX,
  code: 'audit_unavailable',
};

/** A ref the human declined is not asked about again for this long. */
const REQUEST_DECLINE_COOLDOWN_MS = 10 * 60 * 1000;
const REQUEST_NAME_MAX = 64;
/** At most this many dialogs per window, so a looping caller cannot bury the human in prompts. */
const REQUEST_WINDOW_MS = 10 * 60 * 1000;
const REQUEST_MAX_PROMPTS_PER_WINDOW = 6;

/** Every well-formed `%XX` decoded, byte for byte, and anything else left as it is: one bad escape elsewhere in a URL must not hide a token in it. */
function percentDecoded(text: string): string {
  return text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Endpoints whose handler refuses an agent host itself, with its own code. Every one is tried in `caller-endpoints.test.ts`. */
export const OWN_LOOPBACK_REFUSAL: ReadonlySet<Endpoint> = new Set<Endpoint>(['broker.route', 'broker.request', 'service.consent', 'services.approve', 'vault.unlock', 'vault.lock', 'cache.drop', 'keys']);

/** At most this many cache drops are carried out per window; the rest are refused without an audit entry. */
export const CACHE_DROP_MAX = 3;
export const CACHE_DROP_WINDOW_MS = 60_000;

/** How long refusals that named no service are gathered into one audit entry. */
export const REFUSED_WINDOW_MS = 60_000;

/**
 * How many refused requests of one token holder get an entry each per window.
 * A refusal costs its sender nothing, and the log is rotated and pruned by
 * size, so entries without number would let the holder of a local token push
 * the record of what it did out of the log.
 */
export const REFUSAL_ENTRIES_MAX = 30;

const REFUSED_REASONS = ['no_valid_token', 'host_not_loopback'] as const;
type RefusedReason = (typeof REFUSED_REASONS)[number];

export interface RequestInfo {
  id: string;
  service: string;
  method: string;
  path: string;
  timestamp: Date;
  authenticated: boolean;
  statusCode?: number;
  error?: string;
  /** Who asked: `operator`, `loopback`, `route` or `agent:<name>`. */
  caller?: string;
  /** The name of the key that was asked for, and what the command said of itself; see `CredentialAccess`. */
  key?: string;
  by?: CredentialAccess['by'];
  /** What else the request may be to an upstream that honours an override header; see `CredentialAccess.also`. */
  also?: { methods?: string[]; paths?: string[]; unread?: true };
  /**
   * A forwarded request is recorded twice: `intent` before it is sent, and
   * `outcome` once it is known how it ended. Everything else is recorded once
   * and has no phase.
   */
  phase?: 'intent' | 'outcome';
}

interface ServiceConfig {
  upstream: string;
  authHeader: string;
  authPrefix?: string;
  credentialKey: string;
}


/** The most of one body that is read ahead of the policy decision, of all bodies together, and how long a client may take. */
const BODY_HOLD_MAX = 8 * 1024 * 1024;
const BODY_HOLD_TOTAL = 64 * 1024 * 1024;
const BODY_HOLD_TIMEOUT_MS = 30_000;

/**
 * A request body that is read for a method it names (`body-overrides.ts`).
 * `held` is what was read before the policy decision and is still to be
 * sent; `whole` says that is the entire body, and `finished` that the reader
 * has given its answer.
 */
interface BodyWatch {
  scanner: BodyScanner;
  held: Buffer[];
  whole: boolean;
  finished: boolean;
  /** Whether policy refuses a request whose body named this. */
  denied: (found: BodyOverrides) => boolean;
  /** Put what the body named into the request's audit entry. */
  note: (found: BodyOverrides) => void;
}

export class CredentialProxy {
  /** The caller of the request being handled, so every record of it names who asked. */
  private readonly callers = new AsyncLocalStorage<Caller>();
  private server: http.Server | null = null;
  private loopbackServer: http.Server | null = null;
  /**
   * What a program routed through the proxy presents in place of its key.
   * Separate from the loopback token that agent hosts hold: this one is
   * accepted only for forwarding to a service a project has routed, never by
   * a broker endpoint. Made per daemon start and kept in memory only.
   */
  private readonly routeToken = `aqm_rt_${crypto.randomBytes(24).toString('hex')}`;
  private options: CredentialProxyOptions;
  private running = false;
  private serviceRegistry: ServiceRegistry;
  private oauthCache: OAuthTokenCache;

  constructor(options: CredentialProxyOptions) {
    this.options = options;
    this.serviceRegistry = options.serviceRegistry || createServiceRegistry();
    this.oauthCache = createOAuthTokenCache();
    if (options.dialogLimits) {
      const kept = options.dialogLimits.load(Date.now(), Math.max(REQUEST_WINDOW_MS, REQUEST_DECLINE_COOLDOWN_MS));
      this.requestPromptTimes = kept.times;
      for (const [key, at] of Object.entries(kept.declined)) this.requestDeclinedAt.set(key, at);
    }
  }

  /** AWS request bodies being read into memory right now. */
  private sigV4Buffering = 0;

  /** Every vault key a service definition makes the proxy read. */
  private static keysRead(def: ServiceDefinition): unknown[] {
    const oauth = def.oauthConfig;
    return [...new Set<string>([
      def.credentialKey,
      ...(def.additionalCredentialKeys ?? []),
      ...Object.values(def.additionalHeaders ?? {}).map((h) => h.credentialKey),
      // The client credentials go to the token URL, and so does every
      // credential the URL names in braces.
      ...(oauth ? [oauth.clientIdKey, oauth.clientSecretKey, ...(oauth.tokenUrl.match(/\{(\w+)\}/g) ?? []).map((t) => t.slice(1, -1))] : []),
    ])];
  }

  /**
   * The key of a services.yaml definition whose vault item is, by name, an
   * item of a built-in service, and that service. Only a store that joins
   * service and key into one item name can have one (`itemIdentity`): there
   * `cloudflare` + `ai-api_token` and `cloudflare-ai` + `api_token` are one
   * item, and so are `openai-org` + `id` and `openai` + `org-id`.
   * `<builtin>/<any key>` begins with the same text whatever the key, so an
   * item of another service that begins with it is one of the built-in's
   * items under a second name, whichever key that is.
   */
  private builtinItemRead(service: string, def: ServiceDefinition): { key: string; builtin: string } | undefined {
    const identity = this.options.store.itemIdentity?.bind(this.options.store);
    if (!identity || ServiceRegistry.isBuiltinService(service)) return undefined;
    // Item names are compared without regard to case: whether a vault tells
    // `AI-api_token` from `ai-api_token` is the vault's business, and a name
    // that differs only in case is not one to hand out on that hope.
    const prefixes: Array<[string, string]> = [];
    for (const builtin of ServiceRegistry.getBuiltinServiceNames()) {
      const probe = identity(builtin, 'k');
      if (probe !== undefined && probe.endsWith('k')) prefixes.push([builtin, probe.slice(0, -1).toLowerCase()]);
    }
    for (const key of CredentialProxy.keysRead(def)) {
      // A key that is not text cannot be compared, and a store would turn it
      // into text of its own making: it is not read at all.
      if (typeof key !== 'string') return { key: String(key), builtin: prefixes[0]?.[0] ?? 'a built-in service' };
      if (key === '') continue;
      const item = identity(service, key);
      if (item === undefined) continue;
      const hit = prefixes.find(([, prefix]) => item.toLowerCase().startsWith(prefix));
      if (hit) return { key, builtin: hit[0] };
    }
    return undefined;
  }

  /** `locked` or `unlocked` for the vault a session opens, the main one or an added one; nothing where there is none. */
  private vaultHealth(): { vault?: string } {
    const { store } = this.options;
    const state = store.vaultState?.() ?? store.vaults?.sessionState();
    return state === undefined ? {} : { vault: state };
  }

  async start(): Promise<void> {
    if (this.running) {
      throw new Error('Credential proxy already running');
    }

    const handlerFor = (listener: 'socket' | 'loopback') => (req: IncomingMessage, res: ServerResponse) => {
      this.handleRequest(req, res, listener).catch(error => {
        console.error('Proxy error:', error);
        res.statusCode = 500;
        res.end('Internal proxy error');
      });
    };

    const tooLong = socketPathTooLong(this.options.socketPath);
    if (tooLong) throw new SocketPathError(tooLong);

    this.server = http.createServer(handlerFor('socket'));

    // Clean up stale socket (atomic — no TOCTOU race)
    try { fs.unlinkSync(this.options.socketPath); } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
    }

    // Ensure socket directory exists
    const socketDir = path.dirname(this.options.socketPath);
    if (!fs.existsSync(socketDir)) {
      fs.mkdirSync(socketDir, { recursive: true });
    }

    await new Promise<void>((resolve, reject) => {
      // Set restrictive umask so the socket file is created owner-only.
      // process.umask() is unsupported in worker threads — guard with try/catch.
      let prevUmask: number | undefined;
      try { prevUmask = process.umask(0o177); } catch { /* worker thread */ }

      this.server!.listen(this.options.socketPath, () => {
        if (prevUmask !== undefined) try { process.umask(prevUmask); } catch { /* worker */ }
        // Explicitly chmod the socket to 0o600 — umask isn't honored under
        // Vitest worker threads (process.umask is unsupported there) and we
        // want a hard guarantee, not a best-effort one.
        try { fs.chmodSync(this.options.socketPath, 0o600); } catch { /* socket gone */ }
        this.running = true;
        this.refusedClosed = false;
        console.log(`Credential proxy listening on ${this.options.socketPath}`);
        resolve();
      });

      this.server!.on('error', (err: NodeJS.ErrnoException) => {
        if (prevUmask !== undefined) try { process.umask(prevUmask); } catch { /* worker */ }
        reject(err);
      });
    });

    // Opt-in loopback TCP listener (Hermes path). Token-gated; bound to
    // loopback only. If it fails to bind, tear down the UDS server too so we
    // don't leave a half-started proxy running.
    if (this.options.loopback) {
      const { port, host = '127.0.0.1' } = this.options.loopback;
      this.loopbackServer = http.createServer(handlerFor('loopback'));
      try {
        await new Promise<void>((resolve, reject) => {
          this.loopbackServer!.on('error', reject);
          this.loopbackServer!.listen(port, host, () => {
            console.log(`Credential proxy loopback listening on http://${this.getLoopbackAddress()}`);
            resolve();
          });
        });
      } catch (err) {
        this.loopbackServer = null;
        await this.stop();
        throw err;
      }
    }
  }

  /**
   * Validate the per-request loopback token. The agent host presents it as the
   * provider api_key, so it arrives in whatever header that provider's SDK uses
   * (`x-api-key` for Anthropic, `Authorization: Bearer` for OpenAI), or as an
   * explicit `x-aquaman-token`. Comparison is constant-time.
   */
  private agentHostCaller(req: IncomingMessage): Caller | null {
    if (!this.options.loopback) return null;
    const presented = this.presentedTokens(req);
    const holds = (expected: string | undefined): boolean => !!expected && presented.some(c => timingSafeStrEqual(c, expected));
    const own = this.options.loopback.agentTokens?.() ?? {};
    for (const host of AGENT_HOSTS) if (holds(own[host])) return { kind: 'loopback', host };
    return holds(this.options.loopback.token) ? { kind: 'loopback' } : null;
  }

  /** The tokens agent hosts present, the shared one first. */
  private agentHostTokens(): string[] {
    const { token, agentTokens } = this.options.loopback ?? {};
    return [token, ...Object.values(agentTokens?.() ?? {})].filter((t): t is string => !!t);
  }

  /**
   * What an agent host is told when a person cut it off, or null. While any
   * host is cut off the shared token opens nothing, because it does not say
   * who holds it. A record that cannot be read refuses: nobody knows then.
   */
  private async cutOff(caller: Caller): Promise<{ status: number; body: Record<string, unknown> } | null> {
    const access = this.options.agentAccess;
    if (!access || caller.kind !== 'loopback') return null;
    try { await access.load(); } catch (err) {
      if (vaultUnavailable(err)) return { status: 503, body: vaultUnavailableBody(err) };
      return { status: 503, body: { error: 'The record of agent access could not be read from the vault', fix: 'Run: aquaman doctor', code: 'agent_access_unreadable' } };
    }
    return this.isCutOff(caller) ? { status: 403, body: ACCESS_ENDED } : null;
  }

  /** The same from memory, for a caller that was let in before. */
  private isCutOff(caller: Caller | undefined): boolean {
    const access = this.options.agentAccess;
    if (!access || caller?.kind !== 'loopback') return false;
    return caller.host ? access.isOff(caller.host) : access.anyOff();
  }

  /** The broker's scope for a caller. OpenClaw is never handed a value, whichever proxy it reaches. */
  private brokerFor(caller: Caller): BrokerScope | undefined {
    return caller.kind === 'loopback' && caller.host === 'openclaw' ? undefined : this.options.broker;
  }

  /**
   * Whether the request presents the route token, for a service a project has
   * routed. A client sends its "key" in whatever header the vendor uses, so
   * the service's own auth header is read as well.
   */
  private isRouteTokenValid(req: IncomingMessage): boolean {
    if (!this.options.loopback) return false;
    const target = parseRequestTarget(req.url || '/');
    const service = target.ok ? target.segments[0] : undefined;
    if (!service || !SAFE_SERVICE_NAME.test(service) || !this.isServiceRouted(service)) return false;
    const def = this.serviceRegistry.get(service)!;
    const candidates = this.presentedTokens(req);
    const own = req.headers[def.authHeader.toLowerCase()];
    const ownValue = Array.isArray(own) ? own[0] : own;
    if (ownValue) {
      candidates.push(def.authPrefix && ownValue.startsWith(def.authPrefix) ? ownValue.slice(def.authPrefix.length) : ownValue);
    }
    // A basic client builds the header itself, so the token is one half of the pair.
    if (def.authMode === 'basic') candidates.push(...basicTokenCandidates(req.headers.authorization));
    // An AWS client signs with the token as its access key id, so it arrives
    // inside the credential scope of the signature.
    if (def.authMode === 'sigv4') candidates.push(...sigV4TokenCandidates(req.headers.authorization));
    return candidates.some(c => timingSafeStrEqual(c, this.routeToken));
  }

  /** Every place a client may have put a local token. */
  private presentedTokens(req: IncomingMessage): string[] {
    const candidates: string[] = [];
    const header = (name: string): string | undefined => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };

    const explicit = header('x-aquaman-token');
    if (explicit) candidates.push(explicit);

    const apiKey = header('x-api-key');
    if (apiKey) candidates.push(apiKey);

    const authz = header('authorization');
    if (authz) {
      // GitHub clients send `token <value>` as well as `Bearer <value>`.
      candidates.push(authz.replace(/^(?:Bearer|token)\s+/i, ''));
    }

    const pathBorne = this.urlPathTokenCandidate(req.url || '/');
    if (pathBorne) candidates.push(pathBorne);

    return candidates;
  }

  /** For a request whose body decides what it does: the policy check to make once the body is read. `true` is denied; a body that was not read (`null`) is denied. */
  private readonly bodyPolicy = new WeakMap<IncomingMessage, (body: Buffer | null) => boolean>();
  /** Refused requests whose remaining body was already read and dropped for its two seconds. */
  private readonly readOut = new WeakSet<IncomingMessage>();
  /** The reader of a body that may name another method, with what was read ahead of sending. */
  private readonly bodyWatch = new WeakMap<IncomingMessage, BodyWatch>();
  /** Bytes of request bodies read ahead and not yet sent, over all requests. */
  private bodyBytesHeld = 0;

  /** What to look for in a body so that no local token its sender holds goes upstream in one; made once per token. */
  private readonly needlesOf = new Map<string, Buffer[]>();
  private localTokenNeedles(): Buffer[] {
    const caller = this.callers.getStore();
    const own = caller?.kind === 'project' ? this.options.projectTokens?.byId(caller.id)?.token : undefined;
    const tokens = [this.routeToken, ...this.agentHostTokens(), own].filter((t): t is string => typeof t === 'string' && t !== '');
    return tokens.flatMap((token) => {
      let needles = this.needlesOf.get(token);
      if (!needles) this.needlesOf.set(token, needles = tokenNeedles(token));
      return needles;
    });
  }

  /** True for a header value that is, or wraps, one of this proxy's own tokens. Those never go upstream. */
  private carriesLocalToken(value: string): boolean {
    const tokens = [this.routeToken, ...this.agentHostTokens()];
    // Also by their form: which project tokens there are may not be known yet, and an agent's may have just been replaced.
    return textCarries(value, tokens, LOCAL_TOKEN_ANYWHERE);
  }

  /**
   * A url-path service sends no auth header at all, so the loopback token can
   * only arrive in the credential segment. OpenClaw's Telegram channel, for
   * instance, is pointed at us with `channels.telegram.apiRoot` and a
   * placeholder bot token; the placeholder it sends is the loopback token.
   */
  private urlPathTokenCandidate(url: string): string | undefined {
    const target = parseRequestTarget(url);
    if (!target.ok) return undefined;
    const segments = target.segments;
    const service = segments[0];
    if (!service || !SAFE_SERVICE_NAME.test(service)) return undefined;
    if (!this.isServiceProxied(service)) return undefined;

    const serviceDef = this.serviceRegistry.get(service);
    if (!serviceDef || serviceDef.authMode !== 'url-path' || !serviceDef.authPathTemplate) {
      return undefined;
    }
    return findUrlPathCredentialSlot(segments.slice(1), serviceDef.authPathTemplate)?.presented;
  }

  private callerOf(req: IncomingMessage, listener: 'socket' | 'loopback', endpoint: Endpoint): Caller {
    if (listener === 'socket') {
      const host = req.headers[ON_BEHALF_HEADER];
      if (host === undefined || endpoint === 'health') return { kind: 'operator' };
      return isAgentHost(host) ? { kind: 'loopback', host } : { kind: 'anonymous' };
    }
    // The health check is answered without looking at tokens.
    if (endpoint === 'health') return { kind: 'anonymous' };
    const host = this.agentHostCaller(req);
    if (host) return host;
    if (this.isRouteTokenValid(req)) return { kind: 'route' };
    const project = this.options.projectTokens?.find(this.projectTokenCandidates(req));
    if (project) return { kind: 'project', name: project.project, id: project.id };
    return { kind: 'anonymous' };
  }

  /**
   * What the request presents that has the form of a project token: in the
   * places every local token is read from, and in the header the addressed
   * service takes its key in.
   */
  private projectTokenCandidates(req: IncomingMessage): string[] {
    const candidates = this.presentedTokens(req);
    const target = parseRequestTarget(req.url || '/');
    const def = target.ok && target.segments[0] && SAFE_SERVICE_NAME.test(target.segments[0]) ? this.serviceRegistry.get(target.segments[0]) : undefined;
    const own = def?.authHeader ? req.headers[def.authHeader.toLowerCase()] : undefined;
    if (typeof own === 'string') candidates.push(def!.authPrefix && own.startsWith(def!.authPrefix) ? own.slice(def!.authPrefix.length) : own);
    return candidates.filter(isProjectToken);
  }

  /**
   * Has the record of project tokens in memory before a caller is decided.
   * Read from the vault only for a request that presents something of a
   * project token's form, and read again when that is a token it does not
   * know. Answers what to refuse with when the vault cannot be read.
   */
  private async knowProjectTokens(req: IncomingMessage): Promise<{ status: number; body: Record<string, unknown> } | null> {
    const tokens = this.options.projectTokens;
    if (!tokens) return null;
    const presented = this.projectTokenCandidates(req);
    if (presented.length === 0) return null;
    try {
      await tokens.load();
      if (!tokens.find(presented)) await tokens.load(true);
      return null;
    } catch (err) {
      if (vaultUnavailable(err)) return { status: 503, body: vaultUnavailableBody(err) };
      return { status: 503, body: { error: 'The record of project tokens could not be read from the vault', fix: 'Run: aquaman doctor', code: 'project_tokens_unreadable' } };
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse, listener: 'socket' | 'loopback'): Promise<void> {
    const requestId = generateId();
    const url = req.url || '/';
    const endpoint = endpointFor(url, req.method, { consent: SERVICE_CONSENT_PATH, approve: SERVICE_APPROVE_PATH, unlock: VAULT_UNLOCK_PATH, lock: VAULT_LOCK_PATH });

    // A browser page can be made to send requests here under a name it
    // controls (DNS rebinding). Nothing legitimate addresses this listener by
    // any name other than the loopback ones.
    if (listener === 'loopback' && !isLoopbackHostHeader(req.headers.host)) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 403;
      this.noteRefused('host_not_loopback');
      res.end(JSON.stringify({ error: 'Loopback request rejected: unexpected Host header', fix: 'Address the proxy as 127.0.0.1 or localhost' }));
      return;
    }

    // Who is calling is decided here, once, and everything below asks the
    // caller, never the listener. The socket is owner-only, so what arrives on
    // it is the operator. The loopback listener is reachable by every local
    // process, so there a token decides: the loopback token is an agent host,
    // the route token a routed program (good for forwarding to routed services
    // and for nothing else), and no token is nobody.
    const unread = listener === 'loopback' && endpoint !== 'health' ? await this.knowProjectTokens(req) : null;
    if (unread) {
      this.noteRefused('no_valid_token');
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = unread.status;
      res.end(JSON.stringify(unread.body));
      return;
    }
    const caller = this.callerOf(req, listener, endpoint);
    if (caller.kind === 'anonymous' && endpoint !== 'health') {
      this.noteRefused('no_valid_token');
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 401;
      res.end(JSON.stringify({
        error: 'Loopback request rejected: missing or invalid aquaman loopback token',
        fix: this.projectTokenCandidates(req).length > 0
          ? 'This project\'s local token was ended. Put a key into its .env file and move it again: aquaman scan'
          : 'The host must present the loopback token as its placeholder credential. Hermes: aquaman hermes status. OpenClaw: aquaman openclaw status'
      }));
      return;
    }
    // A caller that only forwards gets one answer for everything else, whether
    // or not the path names an endpoint, so it learns nothing about them.
    const forwardOnly = caller.kind === 'route' || caller.kind === 'project' || caller.kind === 'agent';
    if (forwardOnly && endpoint !== 'health' && (!mayCall(caller, endpoint) || url.startsWith('/broker/') || url.startsWith('/_'))) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'This token only forwards requests to routed services', code: 'route_token_forward_only' }));
      return;
    }
    // The table decides. The endpoints named in OWN_LOOPBACK_REFUSAL answer an
    // agent host themselves, each with the code and fix its clients know; for
    // every other endpoint and kind the table's no is given here, so an
    // endpoint added without a check of its own is closed, not open.
    if (!mayCall(caller, endpoint) && !(caller.kind === 'loopback' && OWN_LOOPBACK_REFUSAL.has(endpoint))) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'This caller may not use this endpoint', code: 'caller_not_allowed' }));
      return;
    }
    // A token holder has a bounded number of requests under way at once, so
    // one of them cannot keep the proxy's connections, held bodies and vault
    // queue to itself. The operator's socket is not counted: it is the person,
    // and the commands that set things right arrive there.
    // A client that left while the tokens were read has closed already, and would never give its place back.
    if (res.destroyed || req.socket.destroyed) return;
    if (caller.kind !== 'operator' && caller.kind !== 'anonymous') {
      const name = callerLabel(caller);
      const max = this.options.loopback?.maxRequestsInFlight ?? IN_FLIGHT_MAX;
      const under = this.inFlight.get(name) ?? new Set<ServerResponse>();
      if (under.size >= max) {
        this.emitRequest({
          id: requestId, service: 'aquaman-proxy', method: 'CALLER_BUSY', path: '/', caller: name,
          timestamp: new Date(), authenticated: true, statusCode: 429,
          error: `caller_busy: ${max} requests of this caller are already under way`,
        });
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Retry-After', '1');
        res.statusCode = 429;
        res.end(JSON.stringify({
          error: `${max} requests with this token are already under way`,
          fix: 'Wait for one to finish and send the request again. The limit is loopback.maxRequestsInFlight in config.yaml',
          code: 'caller_busy',
        }));
        return;
      }
      this.inFlight.set(name, under.add(res));
      if (caller.kind === 'project') this.tokenOf.set(res, caller.id);
      // Under way until the answer is finished or the connection is gone, not until the handler returns: a response may still be streaming.
      const done = (): void => {
        under.delete(res);
        if (under.size === 0 && this.inFlight.get(name) === under) this.inFlight.delete(name);
      };
      res.once('close', done);
      res.once('finish', done);
    }
    // An endpoint no agent host may use refuses one itself, cut off or not.
    const ended = mayCall(caller, endpoint) ? await this.cutOff(caller) : null;
    if (ended) {
      // Named by its service only: the path of some services holds the token.
      const target = parseRequestTarget(url);
      const named = target.ok && endpoint === 'forward' && this.serviceRegistry.get(target.segments[0] ?? '') ? target.segments[0]! : 'aquaman-proxy';
      this.emitRequest({
        id: requestId, service: named, method: req.method || 'GET', path: '/', caller: callerLabel(caller),
        timestamp: new Date(), authenticated: false, statusCode: ended.status, error: `${ended.body['code']}: ${ended.body['error']}`,
      });
      req.resume();
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = ended.status;
      res.end(JSON.stringify(ended.body));
      return;
    }
    await this.callers.run(caller, () => this.handleFor(req, res, caller, endpoint, requestId, url));
  }

  /** Requests under way, by caller. */
  private readonly inFlight = new Map<string, Set<ServerResponse>>();
  /** The project token each of them came with. */
  private readonly tokenOf = new WeakMap<ServerResponse, string>();

  private async handleFor(req: IncomingMessage, res: ServerResponse, caller: Caller, endpoint: Endpoint, requestId: string, url: string): Promise<void> {
    const operator = isOperator(caller);
    const viaRouteToken = caller.kind === 'route';
    const project = caller.kind === 'project' ? this.options.projectTokens?.byId(caller.id) : undefined;

    // Health check endpoint
    if (url === '/_health' || url === '/_health/') {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      res.end(JSON.stringify({
        status: 'ok',
        version: DAEMON_VERSION,
        uptime: process.uptime(),
        services: this.options.allowedServices,
        // Only over the socket: lets `aquaman init` confirm the pid file names this process before signalling it.
        ...(operator ? { pid: process.pid, ...(this.options.role ? { role: this.options.role } : {}) } : {}),
        // Only over the socket, and only for a backend a person unlocks:
        // whether reads are refused until `aquaman unlock`. Answered from
        // memory, so a health check never starts the vault's CLI.
        ...(operator ? this.vaultHealth() : {}),
      }));
      return;
    }

    // Host map endpoint — returns hostname→service mapping for interceptors
    if (url === '/_hostmap' || url === '/_hostmap/') {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      const hostMap = this.serviceRegistry.buildHostMap();
      const obj: Record<string, string> = {};
      for (const [pattern, serviceName] of hostMap) {
        obj[pattern] = serviceName;
      }
      res.end(JSON.stringify(obj));
      return;
    }

    // Broker endpoint: resolves a vault-stored credential and returns its
    // VALUE, with a short-lived expiry hint. Used by aquaman-coder (v0.12.0+)
    // and the Hermes secret source (v0.14.0+) to materialize declared refs.
    // The expires_at field is a hint for the consumer, not a server-side
    // expiration. Scoped since v0.15.0: off unless the proxy was built with a
    // BrokerScope, and limited to declared refs when on (broker-scope.ts).
    if (endpoint === 'broker.resolve') {
      await this.handleBrokerResolve(req, res, requestId, caller);
      return;
    }

    if (endpoint === 'broker.route') {
      await this.handleBrokerRoute(req, res, caller);
      return;
    }

    if (endpoint === 'broker.available') {
      await this.handleBrokerAvailable(req, res, caller);
      return;
    }

    if (endpoint === 'broker.request') {
      await this.handleBrokerRequest(req, res, requestId, caller);
      return;
    }

    if (endpoint === 'service.consent') {
      await handleServiceConsent(req, res, {
        operator,
        // Off wherever credential requests are off: the same dialog machinery.
        prompter: this.options.broker ? this.options.credentialRequests?.prompter : undefined,
        limiter: this.promptLimiter,
        unit: this.options.loginItem,
        audit: (error) => this.emitRequest({
          id: requestId, service: 'aquaman-service', method: 'SERVICE_CONSENT', path: SERVICE_CONSENT_PATH,
          timestamp: new Date(), authenticated: false, statusCode: 200, error,
        }),
      });
      return;
    }

    if (endpoint === 'services.approve') {
      await handleServiceApproval(req, res, {
        operator,
        prompter: this.options.broker ? this.options.credentialRequests?.prompter : undefined,
        limiter: this.promptLimiter,
        lookup: (name) => (ServiceRegistry.isBuiltinService(name) ? 'builtin' : this.serviceRegistry.get(name)),
        approvals: this.options.serviceApprovals,
        audit: (service, error) => this.emitRequest({
          id: requestId, service, method: 'SERVICE_APPROVAL', path: SERVICE_APPROVE_PATH,
          timestamp: new Date(), authenticated: false, statusCode: 200, error,
        }),
        lockedBody: vaultUnavailableBody,
      });
      return;
    }

    const vaultPath = url.endsWith('/') ? url.slice(0, -1) : url;
    if (endpoint === 'vault.unlock' || endpoint === 'vault.lock') {
      const unlock = endpoint === 'vault.unlock';
      await (unlock ? handleVaultUnlock : handleVaultLock)(req, res, {
        operator,
        // The main vault when it takes a session, else the added one that does.
        store: this.options.store.adoptSession ? this.options.store : (await this.options.store.vaults?.sessionVault()) ?? this.options.store,
        refusals: this.unlockRefusals,
        onUnlocked: () => {
          this.options.onVaultUnlocked?.();
          // A vault that was locked when it was added is looked through now.
          if (!this.options.store.adoptSession) void this.options.store.vaults?.lookAgain('bitwarden').catch(() => { /* `aquaman vault add bitwarden` does it again */ });
        },
        audit: (error) => this.emitRequest({
          id: requestId, service: 'aquaman-vault', method: unlock ? 'VAULT_UNLOCK' : 'VAULT_LOCK', path: vaultPath,
          timestamp: new Date(), authenticated: false, statusCode: error ? 403 : 200, error,
        }),
      });
      return;
    }

    if (endpoint === 'keys') {
      await handleKeys(req, res, {
        operator,
        prompter: this.options.broker ? this.options.credentialRequests?.prompter : undefined,
        limiter: this.promptLimiter,
        store: this.options.store,
        tokens: this.options.projectTokens,
        access: this.options.agentAccess,
        // What it asked for before is not delivered either.
        hangUp: (host) => { for (const name of [`agent:${host}`, 'loopback']) for (const open of [...(this.inFlight.get(name) ?? [])]) open.destroy(); },
        hangUpToken: (id) => { for (const under of [...this.inFlight.values()]) for (const open of [...under]) if (this.tokenOf.get(open) === id) open.destroy(); },
        origin: () => { const at = this.getLoopbackAddress(); return at === null ? null : `http://${at}`; },
        credentialKey: (service) => this.serviceRegistry.get(service)!.credentialKey,
        isShared: (service, key) => this.serviceRegistry.get(service)?.credentialKey === key,
        serve: (service) => {
          if (this.options.allowedServices.includes(service)) return;
          this.options.credentialRequests?.serve?.(service);
          this.options.allowedServices = [...this.options.allowedServices, service];
        },
        audit: (service, what, error) => this.recordRequest({
          id: requestId, service, method: 'PROJECT_KEY', path: `${KEYS_PATH}/${what.replace(/ /g, '/')}`,
          timestamp: new Date(), authenticated: false, statusCode: 200, error,
        }),
        lockedBody: vaultUnavailableBody,
      });
      return;
    }

    if (endpoint === 'cache.drop') {
      // Nothing in the body is read. Only the TTL cache can be dropped; what a
      // backend keeps in memory itself (systemd-creds, keepassxc, encrypted-file)
      // is not, and the answer says which case this is.
      req.resume();
      if (!mayCall(caller, endpoint)) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'The cache is only dropped over the Unix socket', fix: 'Run on the machine itself: aquaman credentials refresh', code: 'cache_drop_socket_only' }));
        return;
      }
      // Each drop sends the next use of every credential back to the vault,
      // which on some vaults asks a person, and writes an entry: both are bounded.
      const now = Date.now();
      this.cacheDrops = this.cacheDrops.filter((t) => now - t < CACHE_DROP_WINDOW_MS);
      if (this.cacheDrops.length >= CACHE_DROP_MAX) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 429;
        res.end(JSON.stringify({ error: 'The cache was dropped several times in the last minute', fix: 'Wait a minute and run it again', code: 'cache_drop_rate_limited' }));
        return;
      }
      this.cacheDrops.push(now);
      const store = this.options.store as { flush?: () => void };
      const several = this.options.store.vaults !== undefined && (await this.options.store.vaults.names().catch(() => null))?.added.length !== 0;
      const cached = typeof store.flush === 'function' || several;
      store.flush?.();
      this.options.store.vaults?.forget();
      this.options.projectTokens?.forget();
      this.options.agentAccess?.forget();
      this.emitRequest({
        id: requestId, service: 'aquaman-vault', method: 'CACHE_DROP', path: CACHE_DROP_PATH,
        timestamp: new Date(), authenticated: false, statusCode: 200,
      });
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      res.end(JSON.stringify({ status: cached ? 'dropped' : 'no_cache' }));
      return;
    }

    // One strict reading of the request target, used for the service name,
    // the policy check AND the upstream path. Anything a server could read
    // two ways (backslashes, dot segments, encoded separators) is refused
    // here; request-target.ts explains each case.
    const target = parseRequestTarget(url);
    if (!target.ok) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 400;
      res.end(JSON.stringify({
        error: `Request rejected: ${target.reason}`,
        fix: 'Send a plain path: no backslashes, no "." or ".." segments, no encoded separators'
      }));
      return;
    }

    // Parse service from path: /anthropic/v1/messages -> anthropic
    // A project's token names its service, so a client that takes only a host
    // for its address, and leaves the service's name out of the path, is
    // understood too. A path that names some other service is not.
    const byToken = project !== undefined && target.segments[0] !== undefined && target.segments[0] !== project.service && !isReservedService(target.segments[0]) && this.serviceRegistry.get(target.segments[0]) === undefined;
    const pathParts = byToken ? [project.service, ...target.segments] : target.segments;
    const service = pathParts[0];

    // Validate service name to prevent path traversal / injection
    // A reserved name is never forwarded for, whatever the config lists.
    if (service && (!SAFE_SERVICE_NAME.test(service) || isReservedService(service))) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }

    // A project's token is for the one service its key was for.
    if (caller.kind === 'project' && project?.service !== service) {
      this.emitRequest({
        id: requestId, service: 'aquaman-proxy', method: req.method || 'GET', path: '/', caller: callerLabel(caller),
        timestamp: new Date(), authenticated: true, statusCode: 404, error: 'project_token_other_service',
      });
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'This token only forwards requests to the service its key was for', code: 'project_token_other_service' }));
      return;
    }

    if (!service || !(caller.kind === 'project' ? true : viaRouteToken ? this.isServiceRouted(service) : this.isServiceProxied(service))) {
      // Named only when it is a service aquaman knows: the rest is whatever the caller wrote.
      this.emitRequest({
        id: requestId, service: service && this.serviceRegistry.get(service) ? service : 'aquaman-proxy', method: req.method || 'GET', path: '/', caller: callerLabel(caller),
        timestamp: new Date(), authenticated: caller.kind !== 'operator', statusCode: 404, error: 'service_not_proxied',
      });
      res.statusCode = 404;
      res.end('Not found');
      return;
    }

    const serviceDef = this.serviceRegistry.get(service);
    if (!serviceDef) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }

    const authMode: AuthMode = serviceDef.authMode || 'header';

    if (authMode === 'none') {
      res.statusCode = 400;
      res.end(`Service "${service}" is at-rest storage only and does not support proxying`);
      return;
    }

    const config: ServiceConfig = {
      upstream: serviceDef.upstream,
      authHeader: serviceDef.authHeader,
      authPrefix: serviceDef.authPrefix,
      // Two projects can have a key of their own for one service.
      credentialKey: project?.key ?? serviceDef.credentialKey
    };

    // Split the credential segment out of a url-path request before anything
    // else reads the path, so policy rules match the method (`/sendMessage`,
    // not `/bot<TOKEN>/sendMessage`) and nothing observable records the token
    // the client presented.
    const sentSegments = pathParts.slice(1);
    const root = ServiceRegistry.isBuiltinService(service) ? serviceDef.apiRoot : undefined;
    const rooted = root !== undefined && sentSegments[0] !== undefined && root.before.includes(sentSegments[0]);
    const serviceSegments = rooted ? [root.segment, ...sentSegments] : sentSegments;
    const credentialSlot = authMode === 'url-path' && serviceDef.authPathTemplate
      ? findUrlPathCredentialSlot(serviceSegments, serviceDef.authPathTemplate)
      : null;
    // Likewise the segments that only select an AWS host: policy matches the
    // path AWS receives, whichever way the host was chosen.
    const canonicalSegments = credentialSlot
      ? serviceSegments.filter((_, i) => i !== credentialSlot.index)
      : authMode === 'sigv4'
        ? serviceSegments.slice(sigV4RoutingSegmentCount(serviceSegments))
        : serviceSegments;
    const remainingPath = '/' + canonicalSegments.join('/');

    const requestInfo: RequestInfo = {
      id: requestId,
      service,
      method: req.method || 'GET',
      path: credentialSlot || rooted || byToken ? `/${service}${remainingPath}` : url,
      timestamp: new Date(),
      authenticated: false,
      caller: callerLabel(caller),
    };

    // The path and the query go upstream as sent, so they must not carry what
    // the headers are cleaned of: a token of this proxy in the URL would reach
    // the upstream and its logs. This is the first thing looked at once there
    // is a record to write, because every later refusal records the path. A
    // url-path service's own slot is not part of it; the token there has been
    // taken out and the key goes in its place.
    {
      const outbound = '/' + serviceSegments.filter((_, i) => i !== credentialSlot?.index).join('/') + target.search;
      if (this.carriesLocalToken(outbound)) {
        const code = authMode === 'sigv4' ? 'sigv4_local_token_in_url' : 'local_token_in_url';
        requestInfo.path = `/${service}`;
        requestInfo.error = code;
        requestInfo.statusCode = 400;
        this.emitRequest(requestInfo);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({
          error: 'The request URL contains a local proxy token, which is never sent to an upstream',
          fix: 'Send the token in the header the service authenticates with, not in the path or the query string',
          code,
        }));
        return;
      }
    }

    // What policy and the entry read the headers as: a name with `_` also under its name with `-`.
    const policyHeaders = policyHeadersOf(req.headers);

    // An override header goes upstream as sent, and an upstream that honours
    // it carries out another method or path than the request line names. The
    // entry says so, whether or not there is a policy to check it against.
    {
      const also = requestOverrides(req.method || 'GET', policyHeaders, target.search, (text) => this.carriesLocalToken(text));
      if (also) requestInfo.also = also;
    }

    // A body can name another method too (a `_method` field), and some
    // upstreams carry that out. Which ones is not something the proxy can
    // know, so a body is read for it only for a service whose policy says its
    // upstream does (`methodInBody`). It is then read ahead, up to a bound, so
    // that policy and the entry written before sending know what it names;
    // what is longer is read as it is sent, and the request is cut off before
    // its last byte if policy refuses it. An AWS body is read where it is hashed.
    const scanner = this.options.policyConfig?.[service]?.methodInBody === true ? bodyScannerFor(policyHeaders, req.headers) : null;
    let watch: BodyWatch | undefined;
    if (scanner) {
      watch = {
        scanner, held: [], whole: false, finished: false,
        denied: () => false,
        note: (found) => {
          const also = withBodyOverrides(requestInfo.also, req.method || 'GET', found, (text) => this.carriesLocalToken(text));
          if (also) requestInfo.also = also;
        },
      };
      this.bodyWatch.set(req, watch);
      if (authMode !== 'sigv4') {
        try {
          await this.holdBody(req, res, watch);
        } catch (error) {
          // The client went away in the middle of its body: nobody is left to answer.
          requestInfo.error = `body_aborted: ${error instanceof Error ? error.message : String(error)}`;
          requestInfo.statusCode = 400;
          this.emitRequest(requestInfo);
          if (!res.headersSent && !res.destroyed) { res.statusCode = 400; res.end(); }
          return;
        }
        if (watch.whole) {
          watch.finished = true;
          watch.note(scanner.end());
        } else {
          // The entry written before sending cannot say what the rest names.
          watch.note({ methods: scanner.soFar().methods, unread: true });
        }
      }
    }

    // Policy check — before credential retrieval. The request must be allowed
    // under every reading an upstream might apply: each path interpretation
    // (encoded slashes, `;params`, a path named by `X-Original-URL` or
    // `X-Rewrite-URL`) and each method a method-override header or `_method`
    // query parameter names. One denied combination denies the request.
    if (this.options.policyConfig) {
      const policyConfig = this.options.policyConfig;
      // A path-override header the parser refuses cannot be evaluated, so a
      // service that has rules does not get the request.
      const overrides = policyPathOverrides(policyHeaders);
      // An S3 copy reads a second object, named in a header. That object is
      // read, whatever the method of the request that names it, so it is
      // checked as a GET: a rule that stops reading a bucket also stops
      // copying out of it, and a bucket that may only be read can be copied from.
      const named = authMode === 'sigv4'
        ? sigV4HeaderPaths(req.headers, (p) => {
            const t = parseRequestTarget(p);
            return t.ok ? policyPathInterpretations(t.segments) : null;
          })
        : { ok: true as const, paths: [] };
      const paths = [...policyPathInterpretations(canonicalSegments), ...(overrides.ok ? overrides.paths : [])];
      const methods = policyMethods(req.method || 'GET', policyHeaders, target.search);
      // An AWS request is also the service it is signed for and, on the APIs
      // that have one path for every action, the action it names.
      const signedFor = authMode === 'sigv4' ? (parseSigV4Authorization(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined)?.service ?? '') : null;
      const headerActions = signedFor === null ? [] : awsHeaderActions(req.headers, target.search);
      const awsOf = (action?: string) => signedFor === null ? undefined : { service: signedFor, ...(action === undefined ? {} : { action }) };
      const refused = (method: string, p: string, action?: string) => !matchPolicy(service, method, p, policyConfig, awsOf(action)).allowed;
      const refusedFor = (actions: string[]) => (actions.length ? actions : [undefined]).some((a) => methods.some((method) => paths.some((p) => refused(method, p, a))));
      const hasRules = policyConfig[service] !== undefined;
      // What a body names is refused like what a header names; a body that
      // names a method in a way that cannot be read is refused for a service
      // that has rules.
      const bodyRefused = (found: BodyOverrides) => hasRules && (found.unread ||
        (found.methods.length > 0 && (headerActions?.length ? headerActions : [undefined]).some((a) => found.methods.some((m) => paths.some((p) => refused(m, p, a))))));
      if (watch) watch.denied = bodyRefused;
      const bodyFound = watch ? (watch.finished ? watch.scanner.end() : watch.scanner.soFar()) : null;
      // Where the body says what the request does (an `Action` in a form, the
      // keys of an S3 multi-object delete), policy is decided once the body
      // has been read, in forwardSigV4, and before anything is read from the vault.
      const bodyKind = signedFor !== null && hasRules && headerActions !== null
        ? awsBodyKind(req.method || 'GET', req.headers, target.search, signedFor)
        : null;
      if (bodyKind) {
        this.bodyPolicy.set(req, (body) => {
          if (body === null) return true;
          if (bodyKind === 'form') {
            const inBody = formBodyActions(body);
            return inBody === null || refusedFor([...headerActions!, ...inBody]);
          }
          const keys = s3DeleteKeys(body);
          if (keys === null || refusedFor(headerActions!)) return true;
          return keys.some((key) => policyPathInterpretations([...canonicalSegments, ...key.split('/').filter((part) => part !== '')]).some((p) => refused('DELETE', p)));
        });
      }
      const denied = ((!overrides.ok || !named.ok || headerActions === null) && hasRules) ||
        (!bodyKind && headerActions !== null && refusedFor(headerActions)) ||
        (named.ok && named.paths.some((p) => refused('GET', p))) ||
        (bodyFound !== null && bodyRefused(bodyFound));
      if (denied) {
        requestInfo.error = `Policy denied: ${req.method || 'GET'} ${remainingPath}`;
        requestInfo.statusCode = 403;
        this.emitRequest(requestInfo);
        // A body still on its way is read and dropped first, for two seconds
        // at most: an answer written while the client is still sending is
        // lost with the connection, and the client never learns why.
        if (!req.complete && !req.destroyed) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2000);
            const done = () => { clearTimeout(timer); resolve(); };
            req.once('end', done);
            req.once('close', done);
            req.resume();
          });
          this.readOut.add(req);
        }
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 403;
        res.end(JSON.stringify({
          error: `Request denied by policy: ${req.method || 'GET'} ${requestInfo.path}`,
          fix: `Check policy rules for "${service}" in ~/.aquaman/config.yaml`
        }));
        return;
      }
    }

    // A service from services.yaml sends what the proxy reads for it to an
    // upstream that file names. On a store that joins service and key into
    // one item name, such a service can be given a name and a key that
    // together spell an item of a built-in service, and would be handed
    // that service's credential. It gets nothing instead.
    const borrowed = this.builtinItemRead(service, serviceDef);
    if (borrowed) {
      requestInfo.error = `service_item_collision: ${service}/${borrowed.key} is an item of ${borrowed.builtin}`;
      requestInfo.statusCode = 403;
      this.emitRequest(requestInfo);
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 403;
      res.end(JSON.stringify({
        error: `The credential ${service}/${borrowed.key} is stored under the same vault item name as a credential of the built-in service "${borrowed.builtin}", so it is not sent to the upstream services.yaml names for "${service}"`,
        fix: `Rename the service or the key in services.yaml, or use the built-in "${borrowed.builtin}" service`,
        code: 'service_item_collision',
      }));
      return;
    }

    // A service from services.yaml sends its credential where that file
    // says, and the file is any program's to write. Nothing is read from the
    // vault for one until a person has approved the definition this proxy loaded.
    const unapproved = await this.customServiceRefusal(service, serviceDef)
      ?? (viaRouteToken ? await this.routeRefusal(service, serviceDef) : null);
    if (unapproved) {
      requestInfo.error = unapproved.record;
      requestInfo.statusCode = unapproved.status;
      this.emitRequest(requestInfo);
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = unapproved.status;
      res.end(JSON.stringify(unapproved.body));
      return;
    }

    if (authMode === 'sigv4') {
      try {
        await this.forwardSigV4(req, res, serviceDef, serviceSegments, target.search, url, requestInfo);
      } catch (error) {
        // Recorded like any other failed attempt, so an entry that says a
        // request was about to be sent is followed by how it ended.
        requestInfo.error = error instanceof Error ? error.message : String(error);
        requestInfo.statusCode = 500;
        this.emitRequest(requestInfo);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end('Proxy error');
        }
      }
      return;
    }

    try {
      // Get primary credential from store
      const credential = await this.options.store.get(service, config.credentialKey);

      if (!credential) {
        requestInfo.error = 'Credential not found';
        requestInfo.statusCode = 401;
        this.emitRequest(requestInfo);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 401;
        res.end(JSON.stringify({
          error: `No credential found for ${service}/${config.credentialKey}`,
          fix: `Run: aquaman credentials add ${service} ${config.credentialKey}`
        }));
        return;
      }

      requestInfo.authenticated = true;

      // Build upstream URL based on auth mode
      let upstreamPath: string;

      if (authMode === 'url-path' && serviceDef.authPathTemplate) {
        // Put the real token back in the position the client used it: index 0
        // for `/bot<TOKEN>/sendMessage`, index 1 for the file-download shape
        // `/file/bot<TOKEN>/<file_path>`. A client that sent no segment at all
        // gets the credential prefixed, as before.
        // A credential that contains a slash would silently become extra path
        // segments and send the request somewhere the service definition never
        // named. No url-path token has one; refuse rather than guess.
        if (credential.includes('/')) {
          requestInfo.error = 'Invalid credential: url-path token contains a slash';
          requestInfo.statusCode = 500;
          this.emitRequest(requestInfo);
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 500;
          res.end(JSON.stringify({
            error: `Stored credential ${service}/${config.credentialKey} is not a valid ${service} token`,
            fix: `Re-add it: aquaman credentials add ${service} ${config.credentialKey}`
          }));
          return;
        }
        const template = serviceDef.authPathTemplate;
        const injected = (template.startsWith('/') ? template.slice(1) : template)
          .replace('{token}', credential);
        const segments = [...canonicalSegments];
        segments.splice(credentialSlot?.index ?? 0, 0, injected);
        upstreamPath = '/' + segments.join('/');
      } else {
        upstreamPath = remainingPath;
      }

      // Host and scheme come from the service definition and nothing else.
      // Never resolve a client-supplied path against the upstream with
      // `new URL(path, base)`: a path that parses as scheme-relative
      // (`//host`, or `/\host`) replaces the host, and the credential follows.
      const upstreamBase = new URL(config.upstream);
      const upstreamUrl = new URL(upstreamBase.origin);
      upstreamUrl.pathname = upstreamPath;
      upstreamUrl.search = target.search;
      if (upstreamUrl.origin !== upstreamBase.origin || upstreamUrl.username || upstreamUrl.password) {
        requestInfo.error = 'Upstream origin mismatch';
        requestInfo.statusCode = 400;
        this.emitRequest(requestInfo);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Request rejected: path does not resolve to the service upstream', fix: 'Send a plain path' }));
        return;
      }

      // Forward the request with auth mode context
      await this.proxyRequest(req, res, upstreamUrl, serviceDef, credential, requestInfo);

    } catch (error) {
      if (vaultUnavailable(error)) {
        // Nothing was sent upstream: the credential could not be read.
        requestInfo.error = `${vaultCode(error)}: ${service}/${config.credentialKey}`;
        requestInfo.statusCode = 503;
        this.emitRequest(requestInfo);
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 503;
          res.end(JSON.stringify(vaultUnavailableBody(error)));
        }
        return;
      }
      requestInfo.error = error instanceof Error ? error.message : String(error);
      requestInfo.statusCode = 500;
      this.emitRequest(requestInfo);
      res.statusCode = 500;
      res.end('Proxy error');
    }
  }

  private async proxyRequest(
    clientReq: IncomingMessage,
    clientRes: ServerResponse,
    upstreamUrl: URL,
    serviceDef: ServiceDefinition,
    credential: string,
    requestInfo: RequestInfo
  ): Promise<void> {
    const isHttps = upstreamUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const authMode: AuthMode = serviceDef.authMode || 'header';

    // Copy headers, strip auth-related ones
    const headers: Record<string, string> = {};

    if (clientReq.headers) {
      for (const [key, value] of Object.entries(clientReq.headers)) {
        // The connection to the upstream is the proxy's own, and it speaks nothing but HTTP on it.
        if (key.toLowerCase() === 'host' || OWN_CONNECTION.includes(key.toLowerCase())) continue;
        // Strip existing auth header if we're injecting one
        if (serviceDef.authHeader && key.toLowerCase() === serviceDef.authHeader.toLowerCase()) continue;
        if (key.toLowerCase() === 'authorization') continue;
        // Never forward the loopback access token to the upstream provider
        if (['x-aquaman-token', ON_BEHALF_HEADER].includes(key.toLowerCase())) continue;
        // Nor in any other header a client may have put it in.
        if ((Array.isArray(value) ? value : [value ?? '']).some((v) => this.carriesLocalToken(v))) continue;
        if (value) {
          headers[key] = Array.isArray(value) ? value[0] : value;
        }
      }
    }

    // Inject authentication based on auth mode
    if (authMode === 'header') {
      const authValue = serviceDef.authPrefix
        ? `${serviceDef.authPrefix}${credential}`
        : credential;
      headers[serviceDef.authHeader] = authValue;
    } else if (authMode === 'basic') {
      // Basic auth: base64(primary:secondary)
      let password = '';
      if (serviceDef.additionalCredentialKeys?.length) {
        password = await this.options.store.get(
          requestInfo.service, serviceDef.additionalCredentialKeys[0]
        ) || '';
      }
      const encoded = Buffer.from(`${credential}:${password}`).toString('base64');
      headers['Authorization'] = `Basic ${encoded}`;
    }
    // url-path mode: credential already injected into URL by handleRequest, no header needed
    else if (authMode === 'oauth' && serviceDef.oauthConfig) {
      // The exchange sends the client secret to the token endpoint, so the
      // entry is written before it and not only before the request itself.
      if (!(await this.recordIntent(requestInfo, clientReq, clientRes))) return;
      if (this.endedMeanwhile(requestInfo, clientReq, clientRes)) return;
      const accessToken = await this.oauthCache.getToken(
        requestInfo.service, serviceDef.oauthConfig, this.options.store
      );
      const authValue = serviceDef.authPrefix
        ? `${serviceDef.authPrefix}${accessToken}`
        : `Bearer ${accessToken}`;
      headers[serviceDef.authHeader || 'Authorization'] = authValue;
    }

    // Inject additional headers (e.g. Twitch Client-Id)
    if (serviceDef.additionalHeaders) {
      for (const [headerName, headerDef] of Object.entries(serviceDef.additionalHeaders)) {
        const headerCredential = await this.options.store.get(
          requestInfo.service, headerDef.credentialKey
        );
        if (headerCredential) {
          const headerValue = headerDef.prefix
            ? `${headerDef.prefix}${headerCredential}`
            : headerCredential;
          headers[headerName] = headerValue;
        }
      }
    }

    return this.sendUpstream(transport, {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (isHttps ? 443 : 80),
      path: upstreamUrl.pathname + upstreamUrl.search,
      method: clientReq.method,
      headers
    }, clientReq, this.heldWhole(clientReq), clientRes, serviceDef, requestInfo);
  }

  /**
   * Write the entry that says a request is about to be sent. False when it
   * could not be written: the client has been answered and nothing is sent.
   * From here on the record is the request's outcome.
   */
  private async recordIntent(requestInfo: RequestInfo, clientReq: IncomingMessage, clientRes: ServerResponse): Promise<boolean> {
    if (await this.recordRequest({ ...requestInfo, phase: 'intent' })) {
      requestInfo.phase = 'outcome';
      return true;
    }
    clientReq.resume();
    // The entry may be in the file all the same (written, then not flushed).
    // If the log takes another, it says the request did not go.
    this.emitRequest({ ...requestInfo, phase: 'outcome', statusCode: 500, error: 'not_sent: the entry before sending could not be written' });
    if (!clientRes.headersSent) {
      clientRes.setHeader('Content-Type', 'application/json');
      clientRes.statusCode = 500;
      clientRes.end(JSON.stringify(AUDIT_UNAVAILABLE_NOT_SENT));
    }
    return false;
  }

  /** A person may have ended this agent's or project's access while the vault was read. Asked right before anything secret leaves; true when the request was refused. */
  private endedMeanwhile(requestInfo: RequestInfo, clientReq: IncomingMessage, clientRes: ServerResponse): boolean {
    const caller = this.callers.getStore();
    const project = caller?.kind === 'project' && this.options.projectTokens?.isEnded(caller.id) === true;
    if (!project && !this.isCutOff(caller)) return false;
    const said = project ? TOKEN_ENDED : ACCESS_ENDED;
    clientReq.resume();
    this.emitRequest({ ...requestInfo, statusCode: 403, error: `not_sent: ${said.code}` });
    if (!clientRes.headersSent) {
      clientRes.setHeader('Content-Type', 'application/json');
      clientRes.statusCode = 403;
      clientRes.end(JSON.stringify(said));
    }
    return true;
  }

  /**
   * Send one request upstream and hand the answer back once its audit entry
   * is written. The body is the client's stream, or `body` when the proxy has
   * already read it.
   */
  private async sendUpstream(
    transport: typeof http | typeof https,
    options: https.RequestOptions,
    clientReq: IncomingMessage,
    body: Buffer | null,
    clientRes: ServerResponse,
    serviceDef: ServiceDefinition,
    requestInfo: RequestInfo
  ): Promise<void> {
    // Nothing leaves before it is on record that it is about to: an entry
    // written only afterwards would be missing for exactly the requests a
    // crash or a full disk interrupted.
    if (requestInfo.phase !== 'outcome' && !(await this.recordIntent(requestInfo, clientReq, clientRes))) return;
    if (this.endedMeanwhile(requestInfo, clientReq, clientRes)) return;
    // Whoever asked has gone, and with them their place among the requests under way.
    if (clientRes.closed) {
      this.emitRequest({ ...requestInfo, statusCode: 499, error: 'not_sent: the app ended the request' });
      return;
    }
    return new Promise((resolve) => {
      // One request has one outcome: a timeout also ends the request with an
      // error, and an error can follow an answer.
      let ended = false;
      const failed = (status: number, error: string): boolean => {
        if (ended) return false;
        ended = true;
        requestInfo.error = error;
        requestInfo.statusCode = status;
        this.emitRequest(requestInfo);
        return true;
      };
      const proxyReq = transport.request(options, (proxyRes) => {
        if (ended) { proxyRes.resume(); return; }
        // Not a status an answer can have, so there is none to hand on.
        if (!((proxyRes.statusCode ?? 0) >= 200 && proxyRes.statusCode! <= 999)) {
          failed(502, `The upstream answered with status ${proxyRes.statusCode}`);
          proxyReq.destroy();
          clientRes.statusCode = 502;
          clientRes.end('Upstream error');
          resolve();
          return;
        }
        ended = true;
        requestInfo.statusCode = proxyRes.statusCode;
        // The upstream has answered, so the credential was used. The client
        // gets that answer only once the use is on record.
        void this.recordRequest(requestInfo).then((recorded) => {
          if (!recorded) {
            proxyRes.resume();
            if (!clientRes.headersSent) {
              clientRes.setHeader('Content-Type', 'application/json');
              clientRes.statusCode = 500;
              clientRes.end(JSON.stringify(AUDIT_UNAVAILABLE_FORWARD));
            }
            resolve();
            return;
          }

          // Copy response headers (except those that shouldn't be forwarded)
          const responseHeaders = proxyRes.headers;
          for (const [key, value] of Object.entries(responseHeaders)) {
            // These are about the connection to the upstream; the client's is another one.
            if (['transfer-encoding', ...OWN_CONNECTION].includes(key.toLowerCase())) continue;
            if (value) {
              clientRes.setHeader(key, value);
            }
          }

          clientRes.statusCode = proxyRes.statusCode || 200;
          // An answer that breaks off is broken off for the client too, or it would wait for the rest.
          const over = (): void => { if (!proxyRes.complete) clientRes.destroy(); resolve(); };
          if (proxyRes.destroyed) { over(); return; }
          proxyRes.on('error', over);
          proxyRes.on('close', over);
          proxyRes.pipe(clientRes);
        }).catch(() => {
          // An answer that cannot be handed on ends this request, not the daemon.
          proxyReq.destroy();
          clientRes.destroy();
          resolve();
        });
      });
      // An app that leaves gives its place back, so what it asked for ends with it.
      clientRes.once('close', () => {
        if (clientRes.writableFinished) return;
        failed(499, 'The app ended the request before the answer');
        proxyReq.destroy();
        resolve();
      });

      proxyReq.on('upgrade', (_res, socket) => {
        socket.destroy();
        if (failed(502, 'The upstream wanted to change the protocol') && !clientRes.headersSent) { clientRes.statusCode = 502; clientRes.end('Upstream error'); }
        resolve();
      });
      proxyReq.on('error', (error) => {
        if (!failed(502, error.message)) { resolve(); return; }

        if (!clientRes.headersSent) {
          clientRes.statusCode = 502;
          clientRes.end('Upstream error');
        }
        resolve();
      });

      // An upstream that sends nothing for this long is answered 504, so a
      // request cannot hang for good. A service whose answers take long to
      // begin (a long poll, a model call that is not streamed) declares a
      // floor, so a shorter setting cannot cut it short.
      const timeout = Math.max(this.options.requestTimeout ?? 30000, serviceDef.minRequestTimeout ?? 0);
      proxyReq.setTimeout(timeout, () => {
        const first = failed(504, 'Gateway timeout');
        proxyReq.destroy();
        if (!first) { resolve(); return; }

        if (!clientRes.headersSent) {
          clientRes.statusCode = 504;
          clientRes.end('Gateway Timeout');
        }
        resolve();
      });

      // Forward the request body. It goes upstream as the client wrote it, so
      // it must not carry what the headers and the URL are cleaned of: one of
      // this proxy's own tokens. A body read whole is searched before any of
      // it leaves; one passed on in pieces is searched as it goes, and the
      // request is cut off before the first byte of a token is sent.
      const needles = this.localTokenNeedles();
      const refuseBody = () => {
        proxyReq.destroy();
        clientReq.unpipe();
        clientReq.resume();
        if (!failed(400, 'local_token_in_body: the request body carried a local proxy token; the request was not completed')) { resolve(); return; }
        if (!clientRes.headersSent) {
          clientRes.setHeader('Content-Type', 'application/json');
          clientRes.statusCode = 400;
          clientRes.end(JSON.stringify({
            error: 'The request body contains a local proxy token, which is never sent to an upstream',
            fix: 'Send the token only in the header the service authenticates with',
            code: 'local_token_in_body',
          }));
        }
        resolve();
      };
      // A body is also read for a method it names. One that policy refuses
      // is not completed: the last byte of a body is sent only once all of
      // it has been read.
      const watch = this.bodyWatch.get(clientReq);
      const refusePolicy = () => {
        proxyReq.destroy();
        clientReq.resume();
        if (!failed(403, `Policy denied: ${clientReq.method || 'GET'} ${requestInfo.path} as named in the request body; the request was not completed`)) { resolve(); return; }
        if (!clientRes.headersSent) {
          clientRes.setHeader('Content-Type', 'application/json');
          clientRes.statusCode = 403;
          clientRes.end(JSON.stringify({
            error: `Request denied by policy: ${clientReq.method || 'GET'} ${requestInfo.path}`,
            fix: `Check policy rules for "${requestInfo.service}" in ~/.aquaman/config.yaml`,
          }));
        }
        resolve();
      };
      const settled = (found: BodyOverrides): boolean => {
        watch!.note(found);
        if (!watch!.denied(found)) return false;
        refusePolicy();
        return true;
      };
      if (body) {
        if (watch && !watch.finished) {
          watch.finished = true;
          watch.scanner.push(body);
          if (settled(watch.scanner.end())) return;
        }
        if (needles.some((n) => body.includes(n))) refuseBody();
        else proxyReq.end(body);
        return;
      }
      const guard = bodyGuard(needles);
      let last: Buffer = Buffer.alloc(0);
      const pass = (chunk: Buffer, read: boolean) => {
        if (ended) return;
        if (read && watch && !watch.finished) {
          watch.scanner.push(chunk);
          const found = watch.scanner.soFar();
          if (watch.denied(found)) { watch.finished = true; settled(found); return; }
        }
        const out = guard.push(chunk);
        if (out === null) { refuseBody(); return; }
        const ready = last.length ? Buffer.concat([last, out]) : out;
        if (ready.length === 0) return;
        last = Buffer.from(ready.subarray(ready.length - 1));
        const send = ready.subarray(0, ready.length - 1);
        if (send.length && !proxyReq.write(send)) {
          clientReq.pause();
          proxyReq.once('drain', () => clientReq.resume());
        }
      };
      if (watch) {
        for (const chunk of watch.held) pass(chunk, false);
        watch.held = [];
      }
      clientReq.on('data', (chunk: Buffer) => pass(chunk, true));
      clientReq.on('end', () => {
        if (ended) return;
        if (watch && !watch.finished) {
          watch.finished = true;
          if (settled(watch.scanner.end())) return;
        }
        const rest = guard.end();
        if (rest === null) return;
        proxyReq.end(last.length ? Buffer.concat([last, rest]) : rest);
      });
      clientReq.on('error', () => proxyReq.destroy());
      clientReq.resume();
    });
  }

  /**
   * Forward a request to AWS, signed by the proxy (authMode `sigv4`).
   *
   * The client signed with placeholder credentials. Its `Authorization`
   * header is read for two things only, the region and the signing name, and
   * then dropped with everything else its signature consisted of. The host
   * is built from validated labels under amazonaws.com (sigv4.ts), the body
   * is hashed by the proxy, the date is the proxy's clock, and the request
   * that leaves is signed with the keys from the vault. A request the proxy
   * cannot sign completely is refused before any key is read.
   */
  private async forwardSigV4(
    req: IncomingMessage,
    res: ServerResponse,
    serviceDef: ServiceDefinition,
    segments: string[],
    search: string,
    rawUrl: string,
    requestInfo: RequestInfo
  ): Promise<void> {
    const service = requestInfo.service;
    const refuse = (status: number, body: { error: string; fix: string; code?: string }) => {
      requestInfo.error = body.code ? `${body.code}: ${body.error}` : body.error;
      requestInfo.statusCode = status;
      this.emitRequest(requestInfo);
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = status;
      res.end(JSON.stringify(body));
    };
    const header = (name: string): string | undefined => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };

    const scope = parseSigV4Authorization(header('authorization'));
    if (!scope) {
      const r = sigV4AuthorizationRefusal(header('authorization'));
      refuse(r.status, { error: r.error, fix: r.fix, code: r.code });
      return;
    }
    const awsTarget = resolveSigV4Target(segments, scope);
    if (!awsTarget.ok) {
      refuse(awsTarget.status, { error: awsTarget.error, fix: awsTarget.fix, code: awsTarget.code });
      return;
    }
    const query = canonicalQuery(search);
    if (!query.ok) {
      refuse(query.status, { error: query.error, fix: query.fix, code: query.code });
      return;
    }
    const plan = payloadPlan(header('x-amz-content-sha256'), awsTarget.service);
    if (!plan.ok) {
      refuse(plan.status, { error: plan.error, fix: plan.fix, code: plan.code });
      return;
    }
    // The request-target parser drops empty segments. For most services that
    // changes nothing; for AWS a doubled slash is part of an object key and a
    // trailing slash part of an API path, and the signature covers the path
    // byte for byte. The trailing slash is kept, a doubled slash is refused.
    const q = rawUrl.indexOf('?');
    const rawPath = q === -1 ? rawUrl : rawUrl.slice(0, q);
    if (rawPath.includes('//')) {
      refuse(400, { error: 'The path contains an empty segment ("//"), which the proxy does not forward to AWS', fix: 'Use object keys and paths without doubled slashes', code: 'sigv4_path_unsupported' });
      return;
    }
    const trailingSlash = awsTarget.segments.length > 0 && rawPath.endsWith('/');
    // The URL goes to AWS as sent, so it must not carry what the headers are
    // cleaned of.
    const decodedUrl = percentDecoded(rawUrl);
    if ([rawUrl, decodedUrl].some((u) => this.carriesLocalToken(u) || u.includes(SIGV4_PLACEHOLDER_SECRET))) {
      refuse(400, { error: 'The request URL contains a local proxy token or the placeholder secret, which are never sent to AWS', fix: 'Remove it from the path and the query string', code: 'sigv4_local_token_in_url' });
      return;
    }

    // Headers: everything the client's signature was made of is left behind,
    // as is anything that carries one of this proxy's tokens or the placeholder.
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (isSigV4StrippedHeader(key)) continue;
      const values = Array.isArray(value) ? value : [value ?? ''];
      if (values.some((v) => this.carriesLocalToken(v) || v.includes(SIGV4_PLACEHOLDER_SECRET))) continue;
      if (values[0]) headers[key] = values[0];
    }

    let body: Buffer | null = null;
    let payloadHash: string;
    if (plan.mode === 'literal') {
      payloadHash = plan.value;
    } else {
      // Reading the rest of a refused body for a moment lets the client
      // receive the answer; one still sending after that is cut off.
      const drain = () => {
        req.resume();
        const closing = setTimeout(() => { if (!req.complete) req.destroy(); }, 2000);
        closing.unref();
        req.once('end', () => clearTimeout(closing));
        req.once('close', () => clearTimeout(closing));
      };
      // Each body waiting to be hashed is held whole, before any credential
      // is read, so both how many are held at once and how long a client may
      // take are bounded: a program with a route token cannot make the proxy
      // hold memory without end.
      const limits = this.options.sigv4 ?? {};
      if (this.sigV4Buffering >= (limits.maxBufferedBodies ?? SIGV4_MAX_BUFFERED_BODIES)) {
        refuse(503, {
          error: 'The proxy is already holding as many AWS request bodies as it hashes at one time',
          fix: 'Send the request again in a moment, or send fewer requests with a body at once',
          code: 'sigv4_busy',
        });
        drain();
        return;
      }
      let read: Buffer | null | 'timeout';
      this.sigV4Buffering++;
      try {
        read = await this.readBodyCapped(req, SIGV4_MAX_BUFFERED_BODY, limits.bodyReadTimeoutMs ?? SIGV4_BODY_READ_TIMEOUT_MS);
      } catch (error) {
        // The client went away in the middle of its body: nobody is left to answer.
        requestInfo.error = `sigv4_body_aborted: ${error instanceof Error ? error.message : String(error)}`;
        requestInfo.statusCode = 400;
        this.emitRequest(requestInfo);
        if (!res.headersSent && !res.destroyed) { res.statusCode = 400; res.end(); }
        return;
      } finally {
        this.sigV4Buffering--;
      }
      if (read === 'timeout') {
        refuse(408, {
          error: 'The request body did not arrive in time for the proxy to hash it for the signature',
          fix: 'Send the request again',
          code: 'sigv4_body_timeout',
        });
        drain();
        return;
      }
      if (read === null) {
        refuse(413, {
          error: `The request body is larger than ${SIGV4_MAX_BUFFERED_BODY / (1024 * 1024)} MiB, the most the proxy holds in memory to hash for the signature`,
          fix: 'Send it in smaller parts (a multipart upload), or for S3 with an unsigned payload (x-amz-content-sha256: UNSIGNED-PAYLOAD)',
          code: 'sigv4_body_too_large',
        });
        // Closing a socket that still has unread input resets it, and the
        // client would lose the answer.
        drain();
        return;
      }
      body = read;
      payloadHash = body.length === 0 ? EMPTY_PAYLOAD_SHA256 : sha256Hex(body);
      delete headers['transfer-encoding'];
      if (body.length > 0 || header('content-length') !== undefined) headers['content-length'] = String(body.length);
    }

    // A body that decides what the request does is put to policy now that it is read.
    const bodyPolicy = this.bodyPolicy.get(req);
    const watch = this.bodyWatch.get(req);
    let namedInBody = false;
    if (watch && !watch.finished) {
      if (body) {
        watch.finished = true;
        watch.scanner.push(body);
        const found = watch.scanner.end();
        watch.note(found);
        namedInBody = watch.denied(found);
      } else {
        watch.note({ methods: [], unread: true });
      }
    }
    if (namedInBody || bodyPolicy?.(body)) {
      refuse(403, {
        error: `Request denied by policy: ${req.method || 'GET'} ${requestInfo.path}`,
        fix: `Check policy rules for "${service}" in ~/.aquaman/config.yaml`,
      });
      // A body that was not read is dropped as it arrives, so the client gets the answer.
      if (body === null) {
        req.resume();
        const closing = setTimeout(() => { if (!req.complete) req.destroy(); }, 2000);
        closing.unref();
        req.once('close', () => clearTimeout(closing));
      }
      return;
    }

    let accessKeyId: string | null;
    let secretAccessKey: string | null;
    let sessionToken: string | null;
    const secretKeyName = serviceDef.additionalCredentialKeys?.[0] ?? 'secret_access_key';
    const tokenKeyName = serviceDef.additionalCredentialKeys?.[1];
    try {
      accessKeyId = await this.options.store.get(service, serviceDef.credentialKey);
      secretAccessKey = accessKeyId === null ? null : await this.options.store.get(service, secretKeyName);
      sessionToken = secretAccessKey === null || !tokenKeyName ? null : await this.options.store.get(service, tokenKeyName);
    } catch (error) {
      if (vaultUnavailable(error)) {
        requestInfo.error = `${vaultCode(error)}: ${service}/${serviceDef.credentialKey}`;
        requestInfo.statusCode = 503;
        this.emitRequest(requestInfo);
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(vaultUnavailableBody(error)));
        return;
      }
      requestInfo.error = error instanceof Error ? error.message : String(error);
      requestInfo.statusCode = 500;
      this.emitRequest(requestInfo);
      res.statusCode = 500;
      res.end('Proxy error');
      return;
    }
    if (accessKeyId === null || secretAccessKey === null) {
      const missing = accessKeyId === null ? serviceDef.credentialKey : secretKeyName;
      refuse(401, { error: `No credential found for ${service}/${missing}`, fix: `Run: aquaman credentials add ${service} ${missing}` });
      return;
    }
    requestInfo.authenticated = true;

    const now = amzDate(new Date());
    headers['host'] = awsTarget.host;
    headers['x-amz-date'] = now;
    headers['x-amz-content-sha256'] = payloadHash;
    if (sessionToken) headers['x-amz-security-token'] = sessionToken;

    const toSign: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (key === 'host' || isSigV4SignedHeader(key)) toSign[key] = value;
    }
    const wireSegments = sigV4WireSegments(awsTarget.segments, awsTarget.service);
    const signed = signSigV4({
      method: req.method || 'GET',
      canonicalUri: canonicalUri(wireSegments, trailingSlash, awsTarget.service),
      canonicalQuery: query.canonical,
      headers: toSign,
      payloadHash,
      region: awsTarget.region,
      service: awsTarget.service,
      accessKeyId,
      secretAccessKey,
      amzDate: now,
    });
    headers['authorization'] = signed.authorization;

    // The connection goes to the host named above, over TLS. A definition
    // whose upstream is not the AWS suffix exists only through `override()`,
    // which tests use to stand in for AWS: the connection then goes there,
    // while the Host header and the signature still name the AWS host.
    const base = new URL(serviceDef.upstream);
    const toAws = base.protocol === 'https:' && base.hostname === AWS_DNS_SUFFIX && base.port === '';
    const upstreamPath = `/${wireSegments.join('/')}${trailingSlash ? '/' : ''}${search}`;
    await this.sendUpstream(base.protocol === 'https:' ? https : http, {
      hostname: toAws ? awsTarget.host : base.hostname,
      port: toAws ? 443 : base.port || (base.protocol === 'https:' ? 443 : 80),
      path: upstreamPath,
      method: req.method,
      headers,
      ...(toAws ? { servername: awsTarget.host } : {}),
    }, req, body, res, serviceDef, requestInfo);
  }

  /** The body of a request when all of it was read ahead, or null. */
  private heldWhole(req: IncomingMessage): Buffer | null {
    const watch = this.bodyWatch.get(req);
    if (!watch?.whole) return null;
    const body = Buffer.concat(watch.held);
    watch.held = [];
    return body;
  }

  /**
   * Read a request body ahead of the policy decision, through its reader,
   * until it ends or a bound is met: the size of one body, of all bodies held
   * at once, or the time a client takes. Past a bound the body is left
   * paused and the rest is read as it is sent. Rejects when the client goes away.
   */
  private holdBody(req: IncomingMessage, res: ServerResponse, watch: BodyWatch): Promise<void> {
    const limits = this.options.bodyHold ?? {};
    const max = limits.max ?? BODY_HOLD_MAX;
    const total = limits.total ?? BODY_HOLD_TOTAL;
    const declared = Number(req.headers['content-length']);
    if ((Number.isFinite(declared) && declared > max) || this.bodyBytesHeld >= total) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let size = 0;
      res.once('close', () => {
        // The answer is written. What was read ahead is let go here, and a
        // body that is still arriving after a refusal is read and dropped
        // for a moment and then cut: left paused, it would stay in memory
        // for as long as the client keeps the connection.
        this.bodyBytesHeld -= size;
        size = 0;
        // Only once an answer was written: a client that went away while the
        // request was still being worked on must not turn it into one with no body.
        if (!res.writableEnded) return;
        watch.held = [];
        if (!req.complete && !req.destroyed) {
          req.resume();
          // A body that was already given its time before the answer gets no more.
          const closing = setTimeout(() => { if (!req.complete) req.destroy(); }, this.readOut.has(req) ? 0 : 2000);
          closing.unref();
          req.once('end', () => clearTimeout(closing));
          req.once('close', () => clearTimeout(closing));
        }
      });
      const done = (whole: boolean) => {
        clearTimeout(deadline);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', fail);
        if (!whole) req.pause();
        watch.whole = whole;
        resolve();
      };
      const fail = (err: Error) => { clearTimeout(deadline); reject(err); };
      const deadline = setTimeout(() => done(false), limits.timeoutMs ?? BODY_HOLD_TIMEOUT_MS);
      deadline.unref();
      const onData = (chunk: Buffer) => {
        watch.scanner.push(chunk);
        watch.held.push(chunk);
        size += chunk.length;
        this.bodyBytesHeld += chunk.length;
        if (size > max || this.bodyBytesHeld > total) done(false);
      };
      const onEnd = () => done(true);
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', fail);
    });
  }

  /** Read a request body into memory, or return null once it is known to exceed `cap` bytes. */
  private readBodyCapped(req: IncomingMessage, cap: number, timeoutMs: number): Promise<Buffer | null | 'timeout'> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > cap) return Promise.resolve(null);
    // Listeners, not `for await`: leaving that loop early destroys the
    // socket, and the refusal still has to be written to it.
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (result: Buffer | null | 'timeout') => {
        clearTimeout(deadline);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', fail);
        resolve(result);
      };
      const fail = (err: Error) => { clearTimeout(deadline); reject(err); };
      const deadline = setTimeout(() => { req.pause(); done('timeout'); }, timeoutMs);
      deadline.unref();
      const onData = (chunk: Buffer) => {
        size += chunk.length;
        if (size > cap) {
          req.pause();
          done(null);
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => done(Buffer.concat(chunks));
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', fail);
    });
  }

  /**
   * Hand one request to `onRequest` (the audit log) and say whether that
   * worked. Never throws and never rejects: a log that cannot be written is
   * reported on stderr and to the caller, and the daemon keeps running.
   */
  private async recordRequest(info: RequestInfo): Promise<boolean> {
    if (!this.options.onRequest) return true;
    if (info.caller === undefined) {
      const caller = this.callers.getStore();
      if (caller) info.caller = callerLabel(caller);
    }
    if (this.refusalNotRecordedSingly(info)) return true;
    try {
      await this.options.onRequest(info);
      return true;
    } catch (err) {
      console.error(
        `AUDIT FAILURE: could not record ${info.method} ${info.service} (${info.path.split('?')[0].slice(0, 512)}): ${err instanceof Error ? err.message : String(err)}. ` +
        'Credential values are not handed out until the audit log can be written.',
      );
      return false;
    }
  }

  private refusals = new Map<string, { count: number; timer: NodeJS.Timeout }>();

  /**
   * Whether this is a refusal past what its caller gets an entry each for in
   * the window that is open. Those are counted, and the window's end writes
   * their number as one entry. Only a holder of a local token is counted: the
   * operator is software running as the user, which can write to the log's
   * directory itself, and requests with no token have their own count.
   */
  private refusalNotRecordedSingly(info: RequestInfo): boolean {
    if (info.error === undefined || info.phase !== undefined || info.method === 'REFUSED') return false;
    const caller = info.caller;
    if (caller === undefined || caller === 'operator' || caller === 'anonymous') return false;
    if (this.refusedClosed) return false;
    let open = this.refusals.get(caller);
    if (!open) {
      const timer = setTimeout(() => this.flushRefusals(caller), REFUSED_WINDOW_MS);
      timer.unref();
      open = { count: 0, timer };
      this.refusals.set(caller, open);
    }
    open.count += 1;
    return open.count > REFUSAL_ENTRIES_MAX;
  }

  private flushRefusals(caller?: string): void {
    for (const [name, open] of [...this.refusals]) {
      if (caller !== undefined && name !== caller) continue;
      clearTimeout(open.timer);
      this.refusals.delete(name);
      const more = open.count - REFUSAL_ENTRIES_MAX;
      if (more > 0) {
        this.emitRequest({
          id: generateId(), service: 'aquaman-proxy', method: 'REFUSED', path: '/', caller: name,
          timestamp: new Date(), authenticated: true, statusCode: 429,
          error: `refusals_not_listed: ${more} more refused request${more === 1 ? '' : 's'} from this caller within ${REFUSED_WINDOW_MS / 1000} s, after the first ${REFUSAL_ENTRIES_MAX}, each of which has its own entry`,
        });
      }
    }
  }

  /**
   * The refusal for a service from services.yaml whose definition, as this
   * proxy loaded it, no person has approved; `null` for a builtin service, an
   * approved one, and a proxy made without approvals. A record that cannot be
   * read refuses too.
   */
  private async customServiceRefusal(service: string, def: ServiceDefinition): Promise<{ status: number; record: string; body: Record<string, unknown> } | null> {
    const approvals = this.options.serviceApprovals;
    if (!approvals || ServiceRegistry.isBuiltinService(service)) return null;
    try {
      if (await approvals.has(def)) return null;
    } catch (err) {
      if (vaultUnavailable(err)) return { status: 503, record: `${vaultCode(err)}: service ${service}`, body: vaultUnavailableBody(err) };
      return {
        status: 500,
        record: `approvals_unreadable: service ${service}`,
        body: { error: 'The record of approved services could not be read from the vault', fix: 'Run: aquaman doctor', code: 'approval_unreadable' },
      };
    }
    return {
      status: 403,
      record: `service_unapproved: ${service}`,
      body: {
        error: `"${service}" comes from services.yaml, and no person has approved sending its credentials to the address that file names`,
        fix: `A person runs once, on this machine: aquaman services approve ${service}`,
        code: 'service_unapproved',
      },
    };
  }

  /**
   * Why a request with the route token is not forwarded for a service: no
   * person approved a route to it. The one token covers every routed service,
   * so a route line written for another service must not open that one.
   * Null when a routed key of the service is approved, and for a proxy made
   * without approvals.
   */
  private async routeRefusal(service: string, def: ServiceDefinition): Promise<{ status: number; record: string; body: Record<string, unknown> } | null> {
    const approvals = this.options.refApprovals;
    if (!approvals) return null;
    const routed = this.options.broker?.routedRefs?.();
    const keys = routableKeys(def).filter((key) => routed?.has(`aquaman://${service}/${key}`) === true);
    try {
      for (const key of keys) if (await approvals.hasRoute(service, key)) return null;
    } catch (err) {
      if (vaultUnavailable(err)) return { status: 503, record: `${vaultCode(err)}: route ${service}`, body: vaultUnavailableBody(err) };
      return {
        status: 500,
        record: `approvals_unreadable: route ${service}`,
        body: { error: 'The record of approved references could not be read from the vault', fix: 'Run: aquaman doctor', code: 'approval_unreadable' },
      };
    }
    return {
      status: 403,
      record: `route_unapproved: ${service}`,
      body: {
        error: `A project routes a program to "${service}", and no person has approved the route`,
        fix: `A person runs once, on this machine: ${keys.map((key) => `aquaman request aquaman://${service}/${key}`).join(' or ')}`,
        code: 'route_unapproved',
      },
    };
  }

  /** Record a request whose outcome hands nothing out (a refusal, an error). */
  private emitRequest(info: RequestInfo): void {
    void this.recordRequest(info);
  }

  /** Refusals on the loopback listener that named no service, counted for the window that is open. */
  private cacheDrops: number[] = [];
  private refusedClosed = false;
  private refused: { counts: Record<RefusedReason, number>; timer: NodeJS.Timeout } | null = null;

  /**
   * A request refused before a service is known (no valid token, a Host that
   * is not a loopback name) is recorded, but any local process can send such
   * requests as fast as it likes, so they are not given an entry each: the
   * first of a window is written at once, the rest of that window as one
   * entry with their number when it closes.
   */
  private noteRefused(reason: RefusedReason): void {
    if (this.refusedClosed) return;
    if (this.refused) {
      // The first of each kind in a window is written at once, so one kind cannot hide behind another.
      if (this.refused.counts[reason] < 0) {
        this.refused.counts[reason] = 0;
        this.recordRefused(reason, 0);
      } else {
        this.refused.counts[reason] += 1;
      }
      return;
    }
    this.recordRefused(reason, 0);
    const timer = setTimeout(() => this.flushRefused(), REFUSED_WINDOW_MS);
    timer.unref();
    this.refused = { counts: { no_valid_token: -1, host_not_loopback: -1, [reason]: 0 } as Record<RefusedReason, number>, timer };
  }

  private flushRefused(): void {
    const open = this.refused;
    if (!open) return;
    clearTimeout(open.timer);
    this.refused = null;
    for (const reason of REFUSED_REASONS) if (open.counts[reason] > 0) this.recordRefused(reason, open.counts[reason]);
  }

  private recordRefused(reason: RefusedReason, more: number): void {
    this.emitRequest({
      id: generateId(), service: 'aquaman-proxy', method: 'REFUSED', path: '/', caller: 'anonymous',
      timestamp: new Date(), authenticated: false, statusCode: reason === 'host_not_loopback' ? 403 : 401,
      error: more === 0
        ? `${reason}: a request on the loopback listener was refused before any service was read`
        : `${reason}: ${more} more request${more === 1 ? '' : 's'} on the loopback listener refused the same way within ${REFUSED_WINDOW_MS / 1000} s`,
    });
  }

  /**
   * Broker endpoint handler. Resolves a vault-stored credential and returns
   * it with an expiry hint so the consumer (typically an aquaman-coder hook)
   * can scrub it after the indicated TTL. The daemon does not cache the
   * value beyond this single response — every call re-reads from the vault.
   *
   * Request body (JSON):
   *   { "service": "aws", "key": "secret_access_key", "ttl_seconds": 60 }
   *
   * Responses:
   *   200 → { "value": "...", "expires_at": "ISO-8601 UTC" }
   *   400 → { "error": "...", "fix": "..." }       (malformed body)
   *   404 → { "error": "...", "fix": "..." }       (credential not found)
   *   500 → { "error": "...", "fix": "..." }       (vault backend failed)
   *
   * The expires_at field is advisory; the consumer is expected to honor it.
   * v0.12.0+ — used by the aquaman-coder hook adapters to materialize
   * credentials per tool call without writing .env files to disk.
   */
  /** When sessions handed to `/_vault/unlock` were refused (vault-session.ts). */
  private readonly unlockRefusals: number[] = [];
  private requestPromptOpen = false;
  private requestPromptTimes: number[] = [];
  private requestDeclinedAt = new Map<string, number>();
  /** The dialog limits above, for the other endpoint that shows a dialog: one budget for both. */
  private readonly promptLimiter: PromptLimiter = {
    cooldownMs: REQUEST_DECLINE_COOLDOWN_MS,
    windowMs: REQUEST_WINDOW_MS,
    maxPerWindow: REQUEST_MAX_PROMPTS_PER_WINDOW,
    isOpen: () => this.requestPromptOpen,
    setOpen: (open) => { this.requestPromptOpen = open; },
    times: () => this.requestPromptTimes,
    setTimes: (times) => { this.requestPromptTimes = times; },
    declinedAt: this.requestDeclinedAt,
    saved: () => this.saveDialogLimits(),
  };

  /** Writes the dialog counters where the next start of the proxy reads them. */
  private saveDialogLimits(): void {
    const store = this.options.dialogLimits;
    if (!store) return;
    const now = Date.now();
    const declined: Record<string, number> = {};
    for (const [key, at] of this.requestDeclinedAt) {
      if (now - at < REQUEST_DECLINE_COOLDOWN_MS) declined[key] = at;
    }
    store.save({ times: this.requestPromptTimes.filter((t) => now - t < REQUEST_WINDOW_MS), declined });
  }

  /**
   * POST /broker/request  { service, key, project? }
   *
   * Makes a credential available by reference without the caller ever
   * holding it. Never returns a value and never replaces a stored one.
   *
   *   200 { status: "ready" }     already stored and declared; nothing asked
   *   200 { status: "stored" }    the human typed it; now stored and declared
   *   200 { status: "approved" }  already stored; the human allowed its use
   *   200 { status: "linked" }    `from` named a vault item; the human allowed it and it resolved
   *   200 { status: "declined" }  the human said no (or did so recently)
   *   200 { status: "pending" }   nobody could be asked; `fix` says what to run
   *   404 { code }                broker off here, or not the Unix socket
   */
  /**
   * `POST /broker/available`: for each reference, whether `/broker/resolve`
   * would return a value right now. Never returns one. The scope is checked
   * before the vault, as in resolve, so an undeclared reference answers
   * `false` whatever the vault holds.
   */
  /** Whether requests for this service are forwarded for agent hosts and socket clients: the configured list. */
  private isServiceProxied(service: string): boolean {
    return this.options.allowedServices.includes(service);
  }

  /**
   * Whether a project has routed a program to this service in a way the
   * proxy can serve: the service takes its credential in a header, as HTTP
   * basic auth or as an AWS signature, and the routed reference is a key a
   * program presents the route token in place of (route-auth.ts).
   */
  private isServiceRouted(service: string): boolean {
    const def = this.serviceRegistry.get(service);
    if (!def) return false;
    const routed = this.options.broker?.routedRefs?.();
    return routableKeys(def).some((key) => routed?.has(`aquaman://${service}/${key}`) === true);
  }

  /** Requests whose reference is being looked up in the vault before a dialog. */
  private requestChecking = 0;

  /**
   * Why no dialog can be shown for this reference right now, or null: the
   * person said no to it a few minutes ago, another request is being looked
   * at or shown, or the window's number of dialogs is used up.
   */
  private requestRefusedNow(ref: string): { status: 'declined' | 'pending'; reason: string } | null {
    const now = Date.now();
    const declinedAt = this.requestDeclinedAt.get(ref);
    if (declinedAt !== undefined && now - declinedAt < REQUEST_DECLINE_COOLDOWN_MS) {
      return { status: 'declined', reason: 'declined a few minutes ago; not asking again yet' };
    }
    this.requestPromptTimes = this.requestPromptTimes.filter((t) => now - t < REQUEST_WINDOW_MS);
    if (this.requestPromptOpen || this.requestChecking > 0) return { status: 'pending', reason: 'another credential request is waiting for an answer' };
    if (this.requestPromptTimes.length >= REQUEST_MAX_PROMPTS_PER_WINDOW) return { status: 'pending', reason: 'too many credential requests in a short time' };
    return null;
  }

  /**
   * `POST /broker/route`: where a program should send its requests for one
   * service so that the proxy, not the program, holds the credential. Returns
   * the loopback listener's URL for the service and the listener's token.
   *
   * The token is the capability to reach the local proxy, not a credential:
   * it works only on this machine, the proxy strips it, and request policy
   * applies to everything sent with it. So this endpoint never touches a
   * credential value, and the token it returns is refused by every broker
   * endpoint. It answers only over the Unix socket, only for a reference a
   * project has routed, only for a service the proxy injects a header or
   * basic auth for, only when the reference names a key the proxy would
   * inject, and only when every key of that injection is stored.
   */
  private async handleBrokerRoute(req: IncomingMessage, res: ServerResponse, caller: Caller): Promise<void> {
    res.setHeader('Content-Type', 'application/json');
    const reply = (statusCode: number, body: Record<string, unknown>) => {
      res.statusCode = statusCode;
      res.end(JSON.stringify(body));
    };
    let bodyBuf = '';
    for await (const chunk of req) {
      bodyBuf += (chunk as Buffer).toString('utf-8');
      if (bodyBuf.length > 4096) {
        reply(400, { error: 'Request body too large', fix: 'POST { service, key }' });
        return;
      }
    }
    let body: { service?: unknown; key?: unknown; by?: unknown } | null;
    try {
      body = JSON.parse(bodyBuf);
    } catch {
      body = null;
    }
    const service = body && typeof body === 'object' ? body.service : undefined;
    const key = body && typeof body === 'object' ? body.key : undefined;
    if (
      typeof service !== 'string' || !SAFE_SERVICE_NAME.test(service) ||
      typeof key !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(key)
    ) {
      reply(400, { error: 'Expected { service, key }', fix: 'POST a JSON body naming one reference' });
      return;
    }
    const refuse = (code: string, error: string, fix: string) => {
      reply(404, { error, fix, code });
      this.emitRequest({
        id: crypto.randomUUID(),
        service,
        method: 'BROKER',
        path: '/broker/route',
        timestamp: new Date(),
        authenticated: false,
        statusCode: 404,
        error: `${code}: ${service}/${key}`,
      });
    };
    const reserved = reservedServiceRefusal(service, key);
    if (reserved) {
      refuse(reserved.code, reserved.reason, reserved.fix);
      return;
    }
    if (!isOperator(caller)) {
      refuse('route_socket_only', 'Routes are handed out over the Unix socket only', 'Ask over the proxy socket');
      return;
    }
    const scope = this.options.broker;
    if (!scope) {
      refuse('broker_disabled', 'The credential broker is disabled on this proxy', 'OpenClaw-hosted proxies do not hand out routes. Run: aquaman daemon');
      return;
    }
    // Scope before anything else, as in resolve: an answer about a reference
    // nobody routed must not depend on what the vault or the registry holds.
    if (!scope.routedRefs?.().has(`aquaman://${service}/${key}`)) {
      refuse('route_not_recorded', `No project routes a program to aquaman://${service}/${key}`, `Bind it with: aquaman coder bind <NAME>=aquaman://${service}/${key} --via-proxy <URL_ENV>`);
      return;
    }
    // A route line is any program's to write. Without a person's approval of
    // it nothing is looked up and no token is given.
    if (this.options.refApprovals) {
      let approved: boolean;
      try {
        approved = await this.options.refApprovals.hasRoute(service, key);
      } catch (err) {
        if (vaultUnavailable(err)) reply(503, vaultUnavailableBody(err));
        else reply(500, { error: 'The record of approved references could not be read from the vault', fix: 'Run: aquaman doctor', code: 'approval_unreadable' });
        return;
      }
      if (!approved) {
        refuse('route_unapproved', `aquaman://${service}/${key} is routed by a project, and no person has approved the route`, `A person runs once, on this machine: aquaman request aquaman://${service}/${key}`);
        return;
      }
    }
    const address = this.getLoopbackAddress();
    if (!address) {
      refuse('route_listener_off', 'The loopback listener is not running, so there is nowhere to send requests', 'Run: aquaman init --agent <agent> --no-hooks --loopback');
      return;
    }
    const serviceDef = this.serviceRegistry.get(service);
    if (!serviceDef) {
      refuse('route_service_unknown', `The proxy has no definition for "${service}", so it cannot forward requests for it`, `Add "${service}" to services.yaml (see docs/app-through-proxy.md), or bind the reference without --via-proxy`);
      return;
    }
    const keys = routableKeys(serviceDef);
    if (keys.length === 0) {
      refuse('route_unsupported', `"${service}" does not take its credential in a request header or as HTTP basic auth, and is not AWS (which the proxy signs), so a program cannot be routed to it this way`, 'Bind the reference without --via-proxy');
      return;
    }
    if (!keys.includes(key)) {
      const mismatch = routeKeyMismatch(service, keys, key, serviceDef.authMode);
      refuse('route_key_mismatch', mismatch.error, mismatch.fix);
      return;
    }
    // A route for a services.yaml service whose key is, by item name, a
    // built-in's: forwarding would refuse every request, and the vault read
    // below would say whether the built-in's item exists.
    const borrowedItem = this.builtinItemRead(service, serviceDef);
    if (borrowedItem) {
      refuse('service_item_collision',
        `The credential ${service}/${borrowedItem.key} is stored under the same vault item name as a credential of the built-in service "${borrowedItem.builtin}", so it is not routed`,
        `Rename the service or the key in services.yaml, or use the built-in "${borrowedItem.builtin}" service`);
      return;
    }
    // No route to a services.yaml service a person has not approved: the
    // token would open forwarding that is refused, and the vault read below
    // would say whether its credential exists.
    const unapprovedService = await this.customServiceRefusal(service, serviceDef);
    if (unapprovedService) {
      // 404 like this endpoint's other refusals: `exec` leaves the one
      // variable unset and still runs the project's other commands.
      const status = unapprovedService.status === 403 ? 404 : unapprovedService.status;
      res.statusCode = status;
      res.end(JSON.stringify(unapprovedService.body));
      this.emitRequest({
        id: crypto.randomUUID(), service, method: 'BROKER', path: '/broker/route', timestamp: new Date(),
        authenticated: false, statusCode: status, error: unapprovedService.record,
      });
      return;
    }
    // Every key the proxy injects for the service, the routed one first: a
    // basic request sent with half a pair, or an AWS request with no key to
    // sign with, would only fail at the upstream.
    for (const needed of [key, ...routeRequiredKeys(serviceDef).filter((k) => k !== key)]) {
      let stored = false;
      try {
        stored = (await this.options.store.get(service, needed)) !== null;
      } catch (err) {
        if (vaultUnavailable(err)) {
          // Not "not found": the fix is to unlock, not to add the credential again.
          reply(503, vaultUnavailableBody(err));
          this.emitRequest({
            id: crypto.randomUUID(), service, method: 'BROKER', path: '/broker/route', timestamp: new Date(),
            authenticated: false, statusCode: 503, error: `${vaultCode(err)}: ${service}/${needed}`,
          });
          return;
        }
        stored = false;
      }
      if (!stored) {
        refuse('credential_not_found', `Credential not found: ${service}/${needed}`, `Run: aquaman credentials add ${service} ${needed}`);
        return;
      }
    }
    const routeUrl = `http://${address}/${service}`;
    // An AWS client also needs a secret access key to start, and some
    // services need their own endpoint variable; `env` names those. The
    // secret it carries is a fixed placeholder, never a stored value.
    // The entry first, like every hand-out: the token opens forwarding for the service.
    const recorded = await this.recordRequest({
      id: crypto.randomUUID(),
      service,
      method: 'BROKER_ROUTE',
      path: '/broker/route',
      timestamp: new Date(),
      authenticated: true,
      statusCode: 200,
      key,
      ...saidOfItself(body?.by),
    });
    if (!recorded) {
      reply(500, { error: `The audit log could not be written, so no route was given for ${service}`, fix: AUDIT_UNAVAILABLE_FIX, code: 'audit_unavailable' });
      return;
    }
    reply(200, { url: routeUrl, token: this.routeToken, ...(serviceDef.authMode === 'sigv4' ? { env: sigV4RouteEnv(routeUrl) } : {}) });
  }

  private async handleBrokerAvailable(req: IncomingMessage, res: ServerResponse, caller: Caller): Promise<void> {
    res.setHeader('Content-Type', 'application/json');
    const reply = (statusCode: number, body: Record<string, unknown>) => {
      res.statusCode = statusCode;
      res.end(JSON.stringify(body));
    };
    let bodyBuf = '';
    for await (const chunk of req) {
      bodyBuf += (chunk as Buffer).toString('utf-8');
      if (bodyBuf.length > 16384) {
        reply(400, { error: 'Request body too large', fix: 'Ask about at most 64 references' });
        return;
      }
    }
    let refs: unknown;
    try {
      refs = (JSON.parse(bodyBuf) as { refs?: unknown } | null)?.refs;
    } catch {
      refs = undefined;
    }
    if (!Array.isArray(refs) || refs.length > 64) {
      reply(400, { error: 'Expected { refs: [{ service, key }] } with at most 64 entries', fix: 'POST a JSON body with a refs array' });
      return;
    }
    const scope = this.brokerFor(caller);
    if (!scope) {
      reply(404, {
        error: 'The credential broker is disabled on this proxy',
        fix: 'OpenClaw-hosted proxies never hand out credential values. Run: aquaman daemon',
        code: 'broker_disabled',
      });
      return;
    }
    const available: boolean[] = [];
    // Declared references that wait for a person's approval, by name: they passed the scope.
    const unapproved: string[] = [];
    // Set only by a reference that passed the scope and then met a locked
    // vault, so the answer still says nothing about references out of scope.
    let locked: unknown;
    for (const ref of refs as Array<{ service?: unknown; key?: unknown; routed?: unknown } | null>) {
      const service = ref?.service;
      const key = ref?.key;
      let ok = false;
      if (
        typeof service === 'string' && SAFE_SERVICE_NAME.test(service) &&
        typeof key === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(key) &&
        !isReservedService(service) &&
        (scope.check(service, key, isOperator(caller) ? 'uds' : 'loopback').allowed ||
          // A routed reference is usable by its project without being resolvable.
          (isOperator(caller) && scope.routedRefs?.().has(`aquaman://${service}/${key}`) === true))
      ) {
        try {
          const handedOut = scope.check(service, key, isOperator(caller) ? 'uds' : 'loopback').allowed;
          const routedHere = isOperator(caller) && scope.routedRefs?.().has(`aquaman://${service}/${key}`) === true;
          // One project can route a reference that another gets the value of, and each needs its own approval. The caller says which it means.
          const asRoute = typeof ref?.routed === 'boolean' ? ref.routed : routedHere;
          if (asRoute ? !routedHere : ref?.routed === false && !handedOut) { available.push(false); continue; }
          const approvals = this.options.refApprovals;
          if (approvals && !(asRoute ? await approvals.hasRoute(service, key) : !handedOut || await approvals.has(service, key))) {
            unapproved.push(`aquaman://${service}/${key}`);
            available.push(false);
            continue;
          }
          ok = (await this.options.store.get(service, key)) !== null;
        } catch (err) {
          // The question could not be put to the vault at all. That is not "nothing resolves":
          // the caller is told so and decides as for a proxy that cannot answer.
          if (isVaultToolError(err)) {
            reply(503, vaultUnavailableBody(err));
            return;
          }
          if (isLockedVault(err)) locked = err;
          ok = false;
        }
      }
      available.push(ok);
    }
    // `locked` tells "nothing resolves because the vault is locked" apart
    // from "nothing is stored", which have different fixes.
    // `unapproved` is always there, so that its absence means a proxy that does not check approvals.
    const waiting = unapproved.length === 0 ? { unapproved } : { unapproved, approve: `A person runs once, on this machine: ${unapproved.map((r) => `aquaman request ${r}`).join(' && ')}` };
    reply(200, locked === undefined ? { available, ...waiting } : { available, ...waiting, locked: true, code: VAULT_LOCKED_CODE, fix: vaultUnavailableBody(locked).fix });
  }

  private async handleBrokerRequest(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    caller: Caller
  ): Promise<void> {
    res.setHeader('Content-Type', 'application/json');
    const reply = (statusCode: number, body: Record<string, unknown>) => {
      res.statusCode = statusCode;
      res.end(JSON.stringify(body));
    };

    let bodyBuf = '';
    for await (const chunk of req) {
      bodyBuf += (chunk as Buffer).toString('utf-8');
      if (bodyBuf.length > 4096) {
        reply(400, { error: 'Request body too large', fix: 'Keep broker requests under 4 KB' });
        return;
      }
    }
    let body: { service?: unknown; key?: unknown; project?: unknown; timeout_seconds?: unknown; routed?: unknown; from?: unknown; declare?: unknown };
    try {
      body = JSON.parse(bodyBuf);
    } catch {
      reply(400, { error: 'Request body is not valid JSON', fix: 'POST a JSON body with { service, key }' });
      return;
    }
    if (body === null || typeof body !== 'object') {
      reply(400, { error: 'Request body is not a JSON object', fix: 'POST a JSON body with { service, key }' });
      return;
    }
    const { service, key } = body;
    // Both names are shown to a person in the dialog, so they stay short
    // enough to read in full.
    if ((typeof service === 'string' && service.length > REQUEST_NAME_MAX) || (typeof key === 'string' && key.length > REQUEST_NAME_MAX)) {
      reply(400, { error: `Service and key names are limited to ${REQUEST_NAME_MAX} characters here`, fix: 'Use a shorter reference' });
      return;
    }
    if (typeof service !== 'string' || !SAFE_SERVICE_NAME.test(service)) {
      reply(400, { error: `Invalid service name: ${JSON.stringify(service)}`, fix: 'Service names must match /^[a-z0-9][a-z0-9._-]*$/' });
      return;
    }
    if (typeof key !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(key)) {
      reply(400, { error: `Invalid key name: ${JSON.stringify(key)}`, fix: 'Key names must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/' });
      return;
    }
    // Before the vault is asked anything and before any dialog: a reserved
    // name is never stored, approved or declared for a caller.
    const reserved = reservedServiceRefusal(service, key);
    if (reserved) {
      reply(404, { error: reserved.reason, fix: reserved.fix, code: reserved.code });
      return;
    }
    const project = typeof body.project === 'string' ? body.project : undefined;
    const timeoutSeconds = clampPromptTimeout(body.timeout_seconds);
    const ref = `aquaman://${service}/${key}`;
    // Asked for on behalf of a binding made through the proxy: the value is
    // stored, and the reference is not declared for handing out.
    // A reference a project routes and nothing declares is asked about as a
    // route, whatever the request says: agreeing must not make the value available.
    const routed = body.routed === true ||
      (this.options.broker?.routedRefs?.().has(`aquaman://${service}/${key}`) === true && !this.options.broker.check(service, key, 'uds').allowed);
    let manual = routed
      ? `aquaman credentials add ${service} ${key}`
      : `In a terminal of your own: aquaman credentials add ${service} ${key} && aquaman request ${ref}`;

    const audit = (error?: string) => this.emitRequest({
      id: requestId,
      service,
      method: 'BROKER_REQUEST',
      path: '/broker/request',
      timestamp: new Date(),
      authenticated: false,
      statusCode: 200,
      error,
    });

    const scope = this.options.broker;
    const requests = this.options.credentialRequests;
    if (!scope || !requests) {
      reply(404, {
        error: 'Credential requests are disabled on this proxy',
        fix: 'OpenClaw-hosted proxies never take credential requests. Run: aquaman daemon',
        code: 'broker_disabled',
      });
      return;
    }
    if (!isOperator(caller)) {
      reply(404, {
        error: 'Credential requests are only accepted on the Unix socket',
        fix: `Run on the machine itself: aquaman request ${ref}`,
        code: 'broker_request_local_only',
      });
      return;
    }

    // A locked vault is answered before any dialog, from memory: the person
    // would be asked for a value or an approval that cannot be stored or
    // checked until they have unlocked it.
    if (this.options.store.vaultState?.() === 'locked') {
      reply(503, { error: 'The vault is locked, so nothing can be stored or approved yet', fix: VAULT_UNLOCK_FIX, code: VAULT_LOCKED_CODE });
      return;
    }

    // `from` asks for a link to an item that already exists in the vault.
    // Until the person has agreed, only the locator's syntax and the link map
    // are looked at: reading or probing the item here would let a request
    // find out which items exist.
    // `declare: false` with `from` links the reference and leaves it
    // undeclared: the proxy can inject the value, nothing is handed out.
    const linkOnly = body.from !== undefined && body.declare === false && !routed;
    // A locked vault is answered before any dialog: the person would be asked
    // for a value or an approval that cannot be stored or checked.
    let link: Awaited<ReturnType<typeof linkRequestPlan>>;
    try {
      link = await linkRequestPlan(requests.links, service, key, body.from, routed, !linkOnly);
    } catch (err) {
      if (!vaultUnavailable(err)) throw err;
      reply(503, vaultUnavailableBody(err));
      return;
    }
    if (link && !link.ok) {
      reply(link.status, { error: link.error, fix: link.fix, code: link.code });
      return;
    }
    if (linkOnly && link && !link.pending) {
      // Already linked to this item with a person's approval: nothing to ask.
      reply(200, { status: 'ready', ref });
      return;
    }
    const linkFrom = link?.pending ? link.locator : undefined;
    if (link?.pending) manual = link.manual;

    const declared = routed
      ? scope.routedRefs?.().has(ref) === true
      : scope.check(service, key, 'uds').allowed;
    // A reference that is handed out needs a person's approval for its name,
    // and so does a route to one, as the narrower kind. A link-only request
    // has the link's own approval.
    const approvals = linkOnly ? undefined : this.options.refApprovals;
    let approved = true;
    if (approvals) {
      try {
        approved = routed ? await approvals.hasRoute(service, key) : await approvals.has(service, key);
      } catch (err) {
        if (vaultUnavailable(err)) reply(503, vaultUnavailableBody(err));
        else reply(500, { error: 'The record of approved references could not be read from the vault', fix: 'Run: aquaman doctor' });
        return;
      }
    }

    // Whether the value is stored is a question for the vault's tool, which
    // on some vaults prompts a person. A caller must not be able to make the
    // daemon ask it at will, so it is asked in two cases only. For a
    // reference a person already approved (there are only as many as were
    // approved), through the cache, which remembers a missing one for a few
    // seconds. And for any other reference only when a dialog could be shown
    // for it right now: not after a recent no, not while another request is
    // being looked at or shown, not past the number of dialogs in the window.
    const ready = declared && approved;
    if (!ready && linkFrom === undefined) {
      const refusedNow = this.requestRefusedNow(ref);
      if (refusedNow) {
        audit(`${refusedNow.status}: ${service}/${key}`);
        reply(200, { ...refusedNow, ref, ...(refusedNow.status === 'pending' ? { fix: manual } : {}) });
        return;
      }
    }
    let exists: boolean;
    // Counted only where the lookup stands in for a dialog: a lookup for a
    // reference that is ready must not keep a person's request waiting.
    if (!ready) this.requestChecking++;
    try {
      exists = linkFrom === undefined && (ready
        ? (await this.options.store.get(service, key)) !== null
        : await this.options.store.exists(service, key));
    } catch (err) {
      if (vaultUnavailable(err)) {
        reply(503, vaultUnavailableBody(err));
        return;
      }
      reply(500, {
        error: `Vault backend error checking ${service}/${key}: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'Check that the configured backend is accessible. Run: aquaman doctor',
      });
      return;
    } finally {
      if (!ready) this.requestChecking--;
    }
    if (exists && declared && approved) {
      reply(200, { status: 'ready', ref });
      return;
    }
    // A linked reference whose item cannot be read is not asked for as a new
    // value: a typed value is never written over a link.
    if (!exists && linkFrom === undefined && requests.links?.linkOf(service, key) !== undefined) {
      reply(404, linkUnreadableReply(service, key));
      return;
    }

    // What keeps a new value from being stored is said before a person types it.
    if (!exists && linkFrom === undefined && this.options.store.vaults && !this.requestRefusedNow(ref)) {
      this.requestChecking++;
      try {
        await this.options.store.vaults.checkRoom(service, key, project);
      } catch (err) {
        audit(`not stored: ${service}/${key}`);
        if (vaultUnavailable(err)) reply(503, vaultUnavailableBody(err));
        else if (err instanceof VaultsError) reply(409, { error: err.message, fix: err.fix, code: err.code });
        else reply(500, { error: `The vault for new keys cannot be used: ${err instanceof Error ? err.message : String(err)}`, fix: 'Run: aquaman doctor' });
        return;
      } finally {
        this.requestChecking--;
      }
    }

    // The place is decided here, so that the window names the one the value goes to.
    const { vaults } = this.options.store;
    const goes = exists || linkFrom !== undefined ? undefined : await vaults?.placeForNew(project);
    const into = goes !== undefined && goes !== await vaults!.placeForNew() ? await placeSaid(vaults!, goes) : undefined;

    const now = Date.now();
    // Asked again here, with no wait between this look and the dialog opening.
    const refusedNow = this.requestRefusedNow(ref);
    if (refusedNow) {
      audit(`${refusedNow.status}: ${service}/${key}`);
      reply(200, { ...refusedNow, ref, ...(refusedNow.status === 'pending' ? { fix: manual } : {}) });
      return;
    }

    this.requestPromptOpen = true;
    this.requestPromptTimes.push(now);
    this.saveDialogLimits();
    let result: PromptResult;
    try {
      // The dialog's wording has to match what a caller can obtain once the
      // person agrees. A routed request leaves the value out of reach only
      // while the reference is not declared some other way; one that is
      // already declared is handed out, and the dialog must say so.
      // An approval of the name from earlier counts too: with it, a
      // declaration written afterwards by any program is enough for the value
      // to be handed out. If the record cannot be read the stronger wording is shown.
      const approvedBefore = this.options.refApprovals
        ? await this.options.refApprovals.has(service, key).catch(() => true)
        : false;
      const handedOut = scope.check(service, key, 'uds').allowed || approvedBefore;
      const keptFromCallers = routed && !handedOut;
      result = linkFrom !== undefined
        ? await requests.prompter.askApproval({ service, key, project, timeoutSeconds, routed: keptFromCallers, from: linkFrom, linkOnly: linkOnly && !handedOut })
        : exists
          ? await requests.prompter.askApproval({ service, key, project, timeoutSeconds, routed: keptFromCallers })
          : await requests.prompter.askValue({ service, key, project, timeoutSeconds, routed: keptFromCallers, ...(into ? { into: { vault: into.vault, ...(into.into ? { at: into.into } : {}) } } : {}) });
    } catch (err) {
      result = { outcome: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    } finally {
      this.requestPromptOpen = false;
    }

    if (result.outcome === 'declined') {
      this.requestDeclinedAt.set(ref, Date.now());
      this.saveDialogLimits();
      // No `fix` here: a command that completes what the person just refused
      // is not something to hand back to the caller.
      audit(`declined: ${service}/${key}`);
      reply(200, { status: 'declined', ref, reason: 'the person at the dialog said no' });
      return;
    }
    if (result.outcome === 'timeout' || result.outcome === 'unavailable') {
      audit(`pending: ${service}/${key}`);
      reply(200, {
        status: 'pending',
        ref,
        reason: result.outcome === 'timeout' ? 'nobody answered the dialog' : result.reason,
        // Told apart from "nobody answered": on a machine that cannot show a
        // dialog, a command at a terminal has its own way to ask the person.
        ...(result.outcome === 'unavailable' ? { code: 'prompt_unavailable' } : {}),
        fix: result.outcome === 'unavailable' && result.fix ? result.fix : manual,
      });
      return;
    }

    try {
      if (linkFrom !== undefined) {
        // The person agreed, so the item is read here for the first time. A
        // link is written only if it resolves and nothing is stored under the
        // reference; this refusal may say the item is missing.
        const made = await requests.links!.establish(service, key, linkFrom);
        if (!made.ok) {
          audit(`${made.code}: ${service}/${key}`);
          reply(404, { error: made.error, fix: made.fix, code: made.code });
          return;
        }
      }
      // Checked again: the dialog was open for a while, and a stored value is never replaced.
      if (result.outcome === 'entered' && !(await this.options.store.exists(service, key))) {
        await this.options.store.set(service, key, result.value, undefined, goes);
      }
      // The approval first: a declared reference without one is refused, the other way round it would be handed out.
      if (approvals && !approved) await (routed ? approvals.approveRoute(service, key) : approvals.approve(service, key));
      if (!declared && !routed && !linkOnly) await requests.declare(service, key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      audit(vaultUnavailable(err) ? `${vaultCode(err)}: ${service}/${key}` : message);
      // The vault locked while the dialog was open: nothing was stored.
      if (vaultUnavailable(err)) reply(503, vaultUnavailableBody(err));
      else if (err instanceof VaultsError) reply(409, { error: err.message, fix: err.fix, code: err.code });
      else reply(500, { error: `Could not store ${service}/${key}: ${message}`, fix: 'Run: aquaman doctor' });
      return;
    }
    audit();
    reply(200, { status: linkFrom !== undefined ? 'linked' : result.outcome === 'entered' ? 'stored' : 'approved', ref });
  }

  private async handleBrokerResolve(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    caller: Caller
  ): Promise<void> {
    res.setHeader('Content-Type', 'application/json');

    // Read request body
    let bodyBuf = '';
    for await (const chunk of req) {
      bodyBuf += (chunk as Buffer).toString('utf-8');
      if (bodyBuf.length > 4096) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Broker request body too large', fix: 'Keep broker requests under 4 KB' }));
        return;
      }
    }

    let body: { service?: unknown; key?: unknown; ttl_seconds?: unknown; by?: unknown };
    try {
      body = JSON.parse(bodyBuf);
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Broker request body is not valid JSON', fix: 'POST a JSON body with { service, key, ttl_seconds }' }));
      return;
    }

    if (body === null || typeof body !== 'object') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Broker request body is not a JSON object', fix: 'POST a JSON body with { service, key, ttl_seconds }' }));
      return;
    }

    const service = body.service;
    const key = body.key;
    const ttlInput = body.ttl_seconds;

    if (typeof service !== 'string' || !service) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Broker request missing required string field: service', fix: 'Include { service: "<name>" } in the JSON body' }));
      return;
    }
    if (typeof key !== 'string' || !key) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Broker request missing required string field: key', fix: 'Include { key: "<name>" } in the JSON body' }));
      return;
    }
    if (!SAFE_SERVICE_NAME.test(service)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: `Invalid service name: ${JSON.stringify(service)}`, fix: 'Service names must match /^[a-z0-9][a-z0-9._-]*$/' }));
      return;
    }
    // Key name validation: alphanumeric, dots, hyphens, underscores. Allows
    // common patterns like "api_key", "secret_access_key", "bot_token".
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(key)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: `Invalid key name: ${JSON.stringify(key)}`, fix: 'Key names must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/' }));
      return;
    }

    // For the log. An agent's own token says who it is, so only the person's commands are asked.
    const asked = { key, ...(isOperator(caller) ? saidOfItself(body.by) : {}) };

    // TTL defaults to 60 seconds; clamp to [1, 3600].
    let ttlSeconds = 60;
    if (ttlInput !== undefined) {
      if (typeof ttlInput !== 'number' || !Number.isFinite(ttlInput) || ttlInput < 1 || ttlInput > 3600) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Invalid ttl_seconds (must be a number 1..3600)', fix: 'Omit ttl_seconds to use the 60-second default' }));
        return;
      }
      ttlSeconds = Math.floor(ttlInput);
    }

    // Scope check BEFORE the vault lookup: a refusal must not depend on (or
    // reveal) what the vault holds. 404 rather than 403 so that clients which
    // treat 401/403 as "bad token" (the Hermes source aborts all refs on
    // those) handle a refusal per ref, like a missing credential.
    const scope = this.brokerFor(caller);
    const decision = reservedServiceRefusal(service, key) ?? (scope
      ? scope.check(service, key, isOperator(caller) ? 'uds' : 'loopback')
      : {
          allowed: false as const,
          code: 'broker_disabled' as const,
          reason: 'The credential broker is disabled on this proxy',
          fix: 'OpenClaw-hosted proxies never hand out credential values. For coding agents or the Hermes secret source, run: aquaman daemon',
        });
    if (!decision.allowed) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: decision.reason, fix: decision.fix, code: decision.code }));
      this.emitRequest({
        id: requestId, ...asked,
        service,
        method: 'BROKER',
        path: '/broker/resolve',
        timestamp: new Date(),
        authenticated: false,
        statusCode: 404,
        error: `${decision.code}: ${service}/${key}`,
      });
      return;
    }

    // Declared is not enough: the files that declare can be written by any
    // program running as the user. A person has to have agreed to this name.
    const approvals = this.options.refApprovals;
    if (approvals) {
      let approved: boolean;
      try {
        approved = await approvals.has(service, key);
      } catch (err) {
        const locked = vaultUnavailable(err);
        res.statusCode = locked ? 503 : 500;
        res.end(JSON.stringify(locked ? vaultUnavailableBody(err) : { error: 'The record of approved references could not be read from the vault', fix: 'Run: aquaman doctor' }));
        this.emitRequest({
          id: requestId, ...asked, service, method: 'BROKER', path: '/broker/resolve', timestamp: new Date(),
          authenticated: false, statusCode: res.statusCode, error: `${locked ? vaultCode(err) : 'approvals_unreadable'}: ${service}/${key}`,
        });
        return;
      }
      if (!approved) {
        res.statusCode = 404;
        res.end(JSON.stringify({
          error: `aquaman://${service}/${key} is declared, and no person has approved handing it out`,
          fix: `A person runs once, on this machine: aquaman request aquaman://${service}/${key}`,
          code: 'broker_ref_unapproved',
        }));
        this.emitRequest({
          id: requestId, ...asked, service, method: 'BROKER', path: '/broker/resolve', timestamp: new Date(),
          authenticated: false, statusCode: 404, error: `broker_ref_unapproved: ${service}/${key}`,
        });
        return;
      }
    }

    // Fetch from vault
    let value: string | null;
    try {
      value = await this.options.store.get(service, key);
    } catch (err) {
      if (vaultUnavailable(err)) {
        // 503, not 404: a consumer must not treat a locked vault as one
        // missing credential and carry on without it.
        res.statusCode = 503;
        res.end(JSON.stringify(vaultUnavailableBody(err)));
        this.emitRequest({
          id: requestId, ...asked, service, method: 'BROKER', path: '/broker/resolve', timestamp: new Date(),
          authenticated: false, statusCode: 503, error: `${vaultCode(err)}: ${service}/${key}`,
        });
        return;
      }
      res.statusCode = 500;
      const message = err instanceof Error ? err.message : String(err);
      res.end(JSON.stringify({
        error: `Vault backend error resolving ${service}/${key}: ${message}`,
        fix: 'Check that the configured backend (keychain, 1password, vault, etc.) is accessible. Run: aquaman doctor'
      }));
      this.emitRequest({
        id: requestId, ...asked,
        service,
        method: 'BROKER',
        path: `/broker/resolve`,
        timestamp: new Date(),
        authenticated: false,
        statusCode: 500,
        error: message,
      });
      return;
    }

    if (value === null) {
      res.statusCode = 404;
      res.end(JSON.stringify({
        error: `No credential found for ${service}/${key}`,
        fix: `Run: aquaman credentials add ${service} ${key}`,
        code: 'credential_not_found'
      }));
      this.emitRequest({
        id: requestId, ...asked,
        service,
        method: 'BROKER',
        path: `/broker/resolve`,
        timestamp: new Date(),
        authenticated: false,
        statusCode: 404,
        // Without an error the audit logger records this as a successful use.
        error: `credential_not_found: ${service}/${key}`,
      });
      return;
    }

    // The audit entry comes first (service and outcome, never the value): a
    // value leaves this process only once its read is on record.
    const recorded = await this.recordRequest({
      id: requestId, ...asked,
      service,
      method: 'BROKER',
      path: `/broker/resolve`,
      timestamp: new Date(),
      authenticated: true,
      statusCode: 200,
    });
    if (!recorded) {
      res.statusCode = 500;
      res.end(JSON.stringify({
        error: `The audit log could not be written, so ${service}/${key} was not handed out`,
        fix: AUDIT_UNAVAILABLE_FIX,
        code: 'audit_unavailable',
      }));
      return;
    }

    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    res.statusCode = 200;
    res.end(JSON.stringify({ value, expires_at: expiresAt }));
  }

  async stop(): Promise<void> {
    const socketPath = this.options.socketPath;

    // No window is opened while the listeners close: its count would never be written.
    this.flushRefusals();
    this.refusedClosed = true;
    this.flushRefused();

    // Close the loopback listener first (if any), then the UDS server.
    if (this.loopbackServer) {
      const lb = this.loopbackServer;
      this.loopbackServer = null;
      await new Promise<void>((resolve) => lb.close(() => resolve()));
    }

    if (!this.running || !this.server) {
      return;
    }

    return new Promise((resolve, reject) => {
      this.server!.close((error) => {
        if (error) {
          reject(error);
        } else {
          this.running = false;
          this.server = null;
          // Clean up socket file
          try { fs.unlinkSync(socketPath); } catch { /* already removed */ }
          resolve();
        }
      });
    });
  }

  isRunning(): boolean {
    return this.running;
  }

  getSocketPath(): string {
    return this.options.socketPath;
  }

  /**
   * Returns the loopback bind address (host:port) if the listener is active,
   * else null. Reports the actually-bound port (so `port: 0` resolves to the
   * OS-assigned port) when available.
   */
  getLoopbackAddress(): string | null {
    if (!this.loopbackServer || !this.options.loopback) return null;
    const host = this.options.loopback.host ?? '127.0.0.1';
    const addr = this.loopbackServer.address();
    const port = addr && typeof addr === 'object' ? addr.port : this.options.loopback.port;
    return `${host}:${port}`;
  }

  getServiceRegistry(): ServiceRegistry {
    return this.serviceRegistry;
  }

  getServiceConfigs(): Record<string, ServiceConfig> {
    return this.serviceRegistry.toConfigMap();
  }
}

/**
 * The longest path a Unix socket can be bound at: the kernel's address
 * structure holds 104 bytes on macOS and 108 on Linux, and a path that fills
 * it binds and accepts connections.
 */
export const MAX_UNIX_SOCKET_PATH = process.platform === 'darwin' ? 104 : 108;

/** Why the proxy cannot listen at this path, when the path is too long to bind; otherwise `null`. */
export function socketPathTooLong(socketPath: string): string | null {
  const bytes = Buffer.byteLength(socketPath);
  if (bytes <= MAX_UNIX_SOCKET_PATH) return null;
  return `The proxy socket path is ${bytes} bytes, and a Unix socket path can be at most ${MAX_UNIX_SOCKET_PATH} here: ${socketPath}`;
}

/** The proxy cannot listen where it was told to. Carries the fix. */
export class SocketPathError extends Error {
  readonly fix = 'Use a shorter config directory: set AQUAMAN_CONFIG_DIR to a short directory that only you can write to';
  constructor(message: string) {
    super(message);
    this.name = 'SocketPathError';
  }
}

export function createCredentialProxy(options: CredentialProxyOptions): CredentialProxy {
  return new CredentialProxy(options);
}

export type { ServiceDefinition };
