/**
 * Core types for aquaman credential isolation layer
 *
 * This module focuses on unique features NOT in OpenClaw:
 * - Credential proxy via Unix domain socket
 * - Enterprise backends (1Password, Vault)
 * - Hash-chained tamper-evident audit logs
 * - Dynamic service registry
 */

export interface ToolCall {
  id: string;
  sessionId: string;
  agentId: string;
  tool: string;
  params: Record<string, unknown>;
  timestamp: Date;
}

export interface ToolResult {
  id: string;
  toolCallId: string;
  result: unknown;
  error?: string;
  timestamp: Date;
}

export interface AuditEntry {
  id: string;
  /**
   * Position in the log, starting at 1 and never restarting, covered by the
   * entry hash. An entry without one counts by its line position in its file.
   */
  seq?: number;
  timestamp: Date;
  type: 'tool_call' | 'tool_result' | 'credential_access';
  sessionId: string;
  agentId: string;
  data: ToolCall | ToolResult | CredentialAccess;
  /**
   * On the first entry of a chain: the chain's id, and for every chain on
   * disk that nothing had sealed at its last entry, that entry's sequence
   * and hash.
   */
  chain?: { id: string; seals?: Record<string, { seq: number; hash: string; from?: number }> };
  previousHash: string;
  hash: string;
}

export interface CredentialAccess {
  service: string;
  operation: 'read' | 'use' | 'rotate';
  success: boolean;
  error?: string;
  /** Free text for an entry that records something other than a request, such as an anchor reset. */
  note?: string;
  /** Who asked: `operator`, `loopback`, `route` or `agent:<name>`. */
  caller?: string;
  /** For a value that was handed out, or asked for: the key's name. */
  key?: string;
  /**
   * What the person's command said of itself: the coding agent and the project it runs for,
   * and a number that all keys of one command share. Said, not proven.
   */
  by?: { agent?: string; project?: string; run?: string };
  /** For a forwarded request: its HTTP method and its path, without the query. */
  method?: string;
  path?: string;
  /** Set when `path` is the first part of a longer one: the whole path's length and SHA-256. */
  pathCut?: { length: number; sha256: string };
  /**
   * What else the request may be to an upstream that honours an override: the
   * methods named by a method-override header or a `_method` query parameter,
   * and the paths named by `X-Original-URL` or `X-Rewrite-URL`. `unread` marks
   * an override that is not in the entry (one that could not be parsed, one
   * that carried a local token, or more than the entry holds).
   */
  also?: { methods?: string[]; paths?: string[]; unread?: true };
  /** The status the caller was answered with, or the upstream's for a forwarded request. */
  status?: number;
  /**
   * A forwarded request is recorded twice: `intent` before it is sent and
   * `outcome` once it is known how it ended. An intent with no outcome is a
   * request whose outcome is unknown. Both carry the same `request`.
   */
  phase?: 'intent' | 'outcome';
  request?: string;
  /**
   * On the entry a writer makes before it deletes old chains: what goes with
   * them. The counts include what earlier entries of this kind in those
   * chains already said, so they stand for everything that was ever deleted.
   */
  pruned?: PrunedSummary;
}

/** One caller's use of one service, counted over entries that are about to be deleted. */
export interface PrunedUse {
  caller: string;
  service: string;
  /** Requests and reads: every entry but the second one of a forwarded request. */
  requests: number;
  /** How many of them ended well. */
  ok: number;
  /** The time of the first and of the last of them. */
  first: string;
  last: string;
}

export interface PrunedSummary {
  /** The chains this entry was written for. */
  chains: string[];
  /** Entries in them, of every kind. */
  entries: number;
  uses: PrunedUse[];
  /** How far each of the chains was counted: the sequence of its last entry that is in these counts. */
  upTo?: Record<string, number>;
}

export interface ServiceConfig {
  name: string;
  upstream: string;
  authHeader: string;
  authPrefix?: string;
  credentialKey: string;
  description?: string;
}

export interface CredentialsConfig {
  backend: 'keychain' | '1password' | 'vault' | 'encrypted-file' | 'keepassxc' | 'systemd-creds' | 'bitwarden' | 'keeper';
  proxiedServices: string[];
  encryptionPassword?: string;
  /**
   * TTL (seconds) for the daemon's in-memory credential cache (v0.13.1+).
   * Unset → backend-conditional default via resolveCacheTtl(): 900 s for
   * backends with per-access cost (1password, bitwarden, vault, keeper), 0 (disabled)
   * for the rest. Explicit 0 disables for any backend; explicit >0 enables
   * for any backend. Only long-lived daemon processes cache — one-shot CLI
   * commands never do.
   */
  cacheTtlSeconds?: number;
  /**
   * How long a forwarded request may go without a byte from the upstream
   * before the proxy answers 504, in seconds. Unset: 30. A service with a
   * floor of its own (the model providers, Telegram, AWS) keeps the larger
   * of the two.
   */
  upstreamIdleTimeoutSeconds?: number;
  // 1Password options
  onePasswordVault?: string;
  onePasswordAccount?: string;
  // HashiCorp Vault options
  vaultAddress?: string;
  vaultToken?: string;
  vaultNamespace?: string;
  vaultMountPath?: string;
  // KeePassXC options
  keepassxcDatabasePath?: string;
  keepassxcKeyFilePath?: string;
  // systemd-creds options
  systemdCredsDir?: string;
  // Bitwarden options
  bitwardenFolder?: string;
  bitwardenOrganizationId?: string;
  bitwardenCollectionId?: string;
  // Keeper options (Keeper Commander, v0.16.0+)
  keeperFolderUid?: string;
  keeperConfigPath?: string;
  /**
   * References read from items that already exist in the vault:
   * `<service>/<key>` to a locator of the configured backend's scheme
   * (credentials/links.ts). Written by `aquaman credentials link` and by an
   * approved `aquaman request --from`. aquaman only reads these items.
   */
  links?: Record<string, string>;
}

export interface AuditConfig {
  enabled: boolean;
  logDir: string;
  /**
   * How often, at most, the process that writes the audit log stores the
   * log's anchor in the credential store, in seconds. Default 60. `0` turns
   * anchoring off.
   */
  anchorIntervalSeconds?: number;
  /**
   * How many rotated log files (10 MB each) are kept before the oldest is
   * deleted. Default 10. `0` keeps all.
   */
  maxArchives?: number;
}

export interface ServicesConfig {
  configPath: string;
}

export interface OpenClawConfig {
  autoLaunch: boolean;
  configMethod: 'env' | 'dotenv' | 'shell-rc';
  binaryPath?: string;
}

/**
 * Opt-in loopback TCP listener (v0.13.0+).
 *
 * Foreign-language agent hosts (Hermes, a Python host) build
 * their own HTTP client internally and expose no transport/socket hook, so a
 * UDS-dialing dispatcher can't be injected. For those hosts the proxy exposes
 * a 127.0.0.1:<port> listener that honors the host's native base_url + api_key
 * convention. This is default-off and never reachable off-box; access control
 * is the generated per-install token (the UDS path stays the default and keeps
 * its 0o600 file-permission gate).
 */
export interface LoopbackConfig {
  enabled: boolean;
  port: number;
  /** Generated at setup; required when enabled. Presented by the host as the provider api_key. */
  token?: string;
  /**
   * A token of its own for each agent host, so that the log says which one
   * asked and one can be cut off alone. Flat names beside `token`: OpenClaw's
   * resolver reads this section line by line. A host set up without one
   * presents `token`, which does not say who holds it.
   */
  openclawToken?: string;
  hermesToken?: string;
  /** Bind address — always loopback. Defaults to 127.0.0.1; never bind 0.0.0.0. */
  host?: string;
  /** How many requests one token holder may have under way at once. Default 64. */
  maxRequestsInFlight?: number;
}

export interface HermesConfig {
  configMethod: 'env' | 'dotenv';
  binaryPath?: string;
}

/**
 * Credential broker (`POST /broker/resolve`), served by `aquaman daemon` only
 * (v0.15.0+). The broker hands credential VALUES to same-user callers, so it
 * serves only refs declared for materialization: the env refs in
 * projects.yaml, plus `allowedRefs` here (e.g. Hermes secret-source bindings).
 * OpenClaw-hosted proxies never serve it.
 */
export interface BrokerConfig {
  /** Serve the broker from `aquaman daemon`. Default true. */
  enabled: boolean;
  /** Extra `aquaman://service/key` refs callers may materialize. Manage with `aquaman broker allow|revoke`. */
  allowedRefs?: string[];
}

/** OpenShell integration (v0.17.0+). */
export interface OpenShellConfig {
  driver: {
    /** Serve the external credential driver from `aquaman daemon`. Default false; `aquaman openshell setup` turns it on. */
    enabled: boolean;
    /** Unix socket the OpenShell gateway dials. Default `<configDir>/openshell.sock`. */
    socketPath?: string;
  };
}

export interface WrapperConfig {
  credentials: CredentialsConfig;
  audit: AuditConfig;
  services: ServicesConfig;
  openclaw: OpenClawConfig;
  loopback?: LoopbackConfig;
  hermes?: HermesConfig;
  broker?: BrokerConfig;
  openshell?: OpenShellConfig;
  policy?: Record<string, { defaultAction: 'allow' | 'deny'; rules: Array<{ method: string; path: string; action: 'allow' | 'deny' }> }>;
}

export type CredentialBackend = 'keychain' | '1password' | 'vault' | 'encrypted-file' | 'keepassxc' | 'systemd-creds' | 'bitwarden' | 'keeper';
