/**
 * Broker client — talks to the aquaman-proxy daemon over UDS to
 * materialize credentials per tool call.
 *
 * Wraps `POST /broker/resolve` with retry, timeout, and clean errors.
 */

import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * aquaman's config dir, same rule as the proxy's getConfigDir(). Duplicated
 * rather than imported from aquaman-proxy on purpose: this CLI is spawned
 * from source (`npx tsx .../cli/index.ts`) in tests and dev, where the proxy's
 * dist build may not exist yet, and a runtime import would fail there.
 */
export function aquamanConfigDir(): string {
  return process.env['AQUAMAN_CONFIG_DIR'] || path.join(os.homedir(), '.aquaman');
}

/** Who asks, in the command's own words: for the log, and no proof of anything. `run` is the same for all keys of one command. */
export interface AskedBy { agent?: string; project?: string; run?: string }

export interface BrokerResolveOptions {
  service: string;
  key: string;
  ttlSeconds?: number;
  by?: AskedBy;
}

export interface BrokerResolveResult {
  value: string;
  expiresAt: string;
}

export interface BrokerClientOptions {
  socketPath?: string;
  timeoutMs?: number;
}

/** Same socket the daemon binds: `<configDir>/proxy.sock` (honors AQUAMAN_CONFIG_DIR). */
export function defaultSocketPath(): string {
  return path.join(aquamanConfigDir(), 'proxy.sock');
}

/**
 * A broker refusal or failure with the daemon's machine-readable `code`
 * (v0.15.0+: `broker_disabled`, `broker_ref_not_declared`,
 * `broker_ref_isolated`) and HTTP status, so callers can pick the right fix.
 */
export class BrokerError extends Error {
  readonly code?: string;
  readonly status?: number;
  readonly fix?: string;

  constructor(message: string, opts: { code?: string; status?: number; fix?: string } = {}) {
    super(message);
    this.name = 'BrokerError';
    this.code = opts.code;
    this.status = opts.status;
    this.fix = opts.fix;
  }
}

/**
 * An agent host's sandbox denies Unix-socket connects it has not been told to
 * allow, and the kernel reports that as EPERM (macOS Seatbelt) or
 * EACCES/EPERM (Linux seccomp). Say so, for each host, instead of surfacing a
 * bare errno: the command cannot tell which host it runs under.
 */
export function sandboxSocketHint(socketPath: string): string {
  return (
    `Connecting to the aquaman proxy socket at ${socketPath} was blocked, most likely by the ` +
    `agent host's sandbox, which denies Unix sockets by default. ` +
    `Under Claude Code on macOS, run \`aquaman coder setup claude-code\` (it allowlists this socket ` +
    `in sandbox.network.allowUnixSockets); on Linux/WSL2 its sandbox can only allow it with ` +
    `sandbox.network.allowAllUnixSockets: true, which opens every Unix socket to sandboxed commands. ` +
    `Under Codex, the sandbox blocks the socket unless a permissions profile allows it ` +
    `(network.enabled = true); run \`aquaman coder setup codex\` for the snippet. ` +
    `Under Antigravity, Grok Build and Copilot CLI no setting opens a single socket: run the command again outside ` +
    `the sandbox (in Antigravity, BypassSandbox: true), which the user is asked about.`
  );
}

/** `routed`: the project sends requests through the proxy with it and never gets the value, which is another approval. */
export interface AskedRef { service: string; key: string; routed?: boolean }

export class BrokerClient {
  private socketPath: string;
  private timeoutMs: number;

  constructor(opts: BrokerClientOptions = {}) {
    this.socketPath = opts.socketPath ?? defaultSocketPath();
    this.timeoutMs = opts.timeoutMs ?? 5000;
  }

  /**
   * Materialize a credential. Throws if the proxy is unreachable,
   * the credential is not found, or the request is policy-denied.
   */
  async resolve(opts: BrokerResolveOptions): Promise<BrokerResolveResult> {
    const body = JSON.stringify({
      service: opts.service,
      key: opts.key,
      ttl_seconds: opts.ttlSeconds,
      by: opts.by,
    });

    const { statusCode, payload } = await this.request('POST', '/broker/resolve', body);

    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      throw new Error(
        `Broker returned non-JSON response (status ${statusCode}): ${payload.slice(0, 200)}`
      );
    }

    if (statusCode >= 400) {
      const msg = json.error || `Broker error (HTTP ${statusCode})`;
      const fix = json.fix ? ` — ${json.fix}` : '';
      throw new BrokerError(`${msg}${fix}`, { code: json.code, status: statusCode, fix: json.fix });
    }

    if (typeof json.value !== 'string' || typeof json.expires_at !== 'string') {
      throw new Error('Broker response missing value / expires_at');
    }

    return { value: json.value, expiresAt: json.expires_at };
  }

  /**
   * For each reference, whether a resolve would return a value right now.
   * No values travel. Throws when the proxy cannot answer the question.
   */
  async available(refs: AskedRef[]): Promise<boolean[]> {
    return (await this.availability(refs)).available;
  }

  /**
   * `available()` plus whether the vault is locked: then nothing resolves
   * because a person has to unlock it (`aquaman unlock`), not because
   * nothing is stored, and the two have different fixes.
   */
  async availability(refs: AskedRef[]): Promise<{ available: boolean[]; locked: boolean; fix?: string; unapproved?: string[] }> {
    const { statusCode, payload } = await this.request('POST', '/broker/available', JSON.stringify({ refs }));
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      throw new BrokerError(`Proxy cannot report availability (HTTP ${statusCode})`, { status: statusCode });
    }
    if (statusCode !== 200 || !Array.isArray(json.available) || json.available.length !== refs.length) {
      throw new BrokerError(json.error || `Proxy cannot report availability (HTTP ${statusCode})`, { code: json.code, status: statusCode });
    }
    return {
      available: json.available.map((v: unknown) => v === true),
      locked: json.locked === true,
      ...(typeof json.fix === 'string' ? { fix: json.fix } : {}),
      // Declared references that wait for a person's approval before they are handed out.
      ...(Array.isArray(json.unapproved) ? { unapproved: json.unapproved.filter((r: unknown): r is string => typeof r === 'string' && /^aquaman:\/\/[a-z0-9][a-z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(r)) } : {}),
    };
  }

  /**
   * Where a program should send requests for this reference's service so the
   * proxy injects the credential: the proxy's URL for the service and the
   * token it accepts in place of the key. Never a credential value. `env`
   * holds other variables the program needs to start (for an AWS client, a
   * placeholder secret access key), none of them a stored value.
   */
  async route(ref: { service: string; key: string; by?: AskedBy }): Promise<{ url: string; token: string; env: Record<string, string> }> {
    const { statusCode, payload } = await this.request('POST', '/broker/route', JSON.stringify(ref));
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      throw new BrokerError(`Proxy returned no route (HTTP ${statusCode})`, { status: statusCode });
    }
    if (statusCode !== 200 || typeof json.url !== 'string' || typeof json.token !== 'string') {
      throw new BrokerError(json.error || `Proxy returned no route (HTTP ${statusCode})`, { code: json.code, fix: json.fix, status: statusCode });
    }
    const env: Record<string, string> = {};
    if (json.env && typeof json.env === 'object' && !Array.isArray(json.env)) {
      for (const [name, value] of Object.entries(json.env)) {
        if (typeof value === 'string') env[name] = value;
      }
    }
    return { url: json.url, token: json.token, env };
  }

  /**
   * Check whether the proxy is up and responsive.
   */
  async health(): Promise<{ status: string; version?: string }> {
    const { statusCode, payload } = await this.request('GET', '/_health');
    if (statusCode !== 200) {
      throw new Error(`Proxy health check failed: HTTP ${statusCode}`);
    }
    return JSON.parse(payload);
  }

  private request(
    method: 'GET' | 'POST',
    urlPath: string,
    body?: string
  ): Promise<{ statusCode: number; payload: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          path: urlPath,
          method,
          headers: body
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
            : undefined,
          timeout: this.timeoutMs,
        },
        (res) => {
          let chunks = '';
          res.on('data', (chunk) => { chunks += chunk; });
          res.on('end', () => {
            resolve({ statusCode: res.statusCode ?? 0, payload: chunks });
          });
        }
      );

      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
          reject(new BrokerError(
            `Cannot reach aquaman proxy at ${this.socketPath}. ` +
            `Start it with: aquaman init --agent <agent> --no-hooks  (or, in a terminal of your own: aquaman daemon)`,
            { code: 'proxy_unreachable' }
          ));
        } else if (err.code === 'EPERM' || err.code === 'EACCES') {
          reject(new BrokerError(sandboxSocketHint(this.socketPath), { code: 'socket_blocked' }));
        } else {
          reject(err);
        }
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Broker request timed out after ${this.timeoutMs}ms`));
      });

      if (body) req.write(body);
      req.end();
    });
  }
}
