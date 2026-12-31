/**
 * Migrates credentials from openclaw.json into aquaman's secure credential store.
 *
 * OpenClaw stores channel tokens and plugin credentials as plaintext in its config
 * file. This migrator extracts them and stores them in the aquaman credential store
 * (keychain, encrypted-file, 1password, or vault), removing the plaintext exposure.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { CredentialStore } from '../core/index.js';
import { isAquamanPlaceholder } from '../core/index.js';
import { isReservedService } from '../core/credentials/reserved.js';
import { RESERVED_SERVICE_REASON } from '../broker-scope.js';
import { openclawPaths, type OpenClawWriteResult } from '../openclaw/config-file.js';

export interface CredentialMapping {
  /** JSON path segments within openclaw.json to find the credential */
  jsonPath: string[];
  /** Aquaman service name */
  service: string;
  /** Aquaman credential key */
  key: string;
  /** Human-readable description */
  description: string;
}

export interface MigrationResult {
  migrated: Array<{ service: string; key: string; source: string }>;
  skipped: Array<{ service: string; key: string; reason: string }>;
  errors: Array<{ service: string; key: string; error: string }>;
}

/**
 * Known credential field mappings from openclaw.json channel configs.
 *
 * Each entry maps a JSON path in openclaw.json → aquaman service/key pair.
 * Paths use the pattern: channels.<provider>.accounts.<accountId>.<field>
 * Since account IDs are dynamic, we walk all accounts per provider.
 */
const PROVIDER_CREDENTIAL_FIELDS: Array<{
  provider: string;
  fields: Array<{ field: string; service: string; key: string; description: string }>;
}> = [
  {
    provider: 'telegram',
    fields: [
      { field: 'botToken', service: 'telegram', key: 'bot_token', description: 'Telegram bot token' },
      { field: 'token', service: 'telegram', key: 'bot_token', description: 'Telegram bot token (alt field)' },
    ],
  },
  {
    provider: 'discord',
    fields: [
      { field: 'token', service: 'discord', key: 'bot_token', description: 'Discord bot token' },
    ],
  },
  {
    provider: 'slack',
    fields: [
      { field: 'botToken', service: 'slack', key: 'bot_token', description: 'Slack bot token' },
      { field: 'appToken', service: 'slack', key: 'app_token', description: 'Slack app token' },
      { field: 'userToken', service: 'slack', key: 'user_token', description: 'Slack user token' },
    ],
  },
  {
    provider: 'msteams',
    fields: [
      { field: 'appId', service: 'ms-teams', key: 'client_id', description: 'MS Teams app ID' },
      { field: 'appPassword', service: 'ms-teams', key: 'client_secret', description: 'MS Teams app password' },
      { field: 'tenantId', service: 'ms-teams', key: 'tenant_id', description: 'Azure tenant ID' },
    ],
  },
  {
    provider: 'matrix',
    fields: [
      { field: 'accessToken', service: 'matrix', key: 'access_token', description: 'Matrix access token' },
      { field: 'password', service: 'matrix', key: 'password', description: 'Matrix password' },
    ],
  },
  {
    provider: 'mattermost',
    fields: [
      { field: 'botToken', service: 'mattermost', key: 'bot_token', description: 'Mattermost bot token' },
    ],
  },
  {
    provider: 'line',
    fields: [
      { field: 'channelAccessToken', service: 'line', key: 'channel_access_token', description: 'LINE channel access token' },
      { field: 'channelSecret', service: 'line', key: 'channel_secret', description: 'LINE channel secret' },
    ],
  },
  {
    provider: 'twitch',
    fields: [
      { field: 'accessToken', service: 'twitch', key: 'access_token', description: 'Twitch access token' },
      { field: 'clientId', service: 'twitch', key: 'client_id', description: 'Twitch client ID' },
      { field: 'clientSecret', service: 'twitch', key: 'client_secret', description: 'Twitch client secret' },
      { field: 'refreshToken', service: 'twitch', key: 'refresh_token', description: 'Twitch refresh token' },
    ],
  },
  {
    provider: 'feishu',
    fields: [
      { field: 'appId', service: 'feishu', key: 'app_id', description: 'Feishu app ID' },
      { field: 'appSecret', service: 'feishu', key: 'app_secret', description: 'Feishu app secret' },
    ],
  },
  {
    provider: 'googlechat',
    fields: [
      { field: 'serviceAccount', service: 'google-chat', key: 'service_account', description: 'Google Chat service account JSON' },
    ],
  },
  {
    provider: 'bluebubbles',
    fields: [
      { field: 'password', service: 'bluebubbles', key: 'password', description: 'BlueBubbles password' },
    ],
  },
  {
    provider: 'nextcloud-talk',
    fields: [
      { field: 'botSecret', service: 'nextcloud', key: 'bot_secret', description: 'Nextcloud bot secret' },
      { field: 'apiUser', service: 'nextcloud', key: 'api_user', description: 'Nextcloud API user' },
      { field: 'apiPassword', service: 'nextcloud', key: 'api_password', description: 'Nextcloud API password' },
    ],
  },
  {
    provider: 'nostr',
    fields: [
      { field: 'privateKey', service: 'nostr', key: 'private_key', description: 'Nostr private key' },
    ],
  },
  {
    provider: 'tlon',
    fields: [
      { field: 'code', service: 'tlon', key: 'code', description: 'Tlon/Urbit access code' },
    ],
  },
  {
    provider: 'zalo',
    fields: [
      { field: 'botToken', service: 'zalo', key: 'bot_token', description: 'Zalo bot token' },
      { field: 'webhookSecret', service: 'zalo', key: 'webhook_secret', description: 'Zalo webhook secret' },
    ],
  },
];

/**
 * Locate the openclaw.json config file.
 */
export function findOpenClawConfig(customPath?: string): string {
  if (customPath) return customPath;
  return path.join(os.homedir(), '.openclaw', 'openclaw.json');
}

/**
 * Extract credentials from an openclaw.json config object.
 */
export function extractCredentials(config: any): CredentialMapping[] {
  const results: CredentialMapping[] = [];

  const channels = config?.channels;
  if (!channels || typeof channels !== 'object') return results;

  for (const providerDef of PROVIDER_CREDENTIAL_FIELDS) {
    const providerConfig = channels[providerDef.provider];
    if (!providerConfig || typeof providerConfig !== 'object') continue;

    // Check accounts sub-object (accounts.<id>.<field>)
    const accounts = providerConfig.accounts;
    if (accounts && typeof accounts === 'object') {
      for (const [accountId, accountConfig] of Object.entries(accounts)) {
        if (!accountConfig || typeof accountConfig !== 'object') continue;
        const acc = accountConfig as Record<string, any>;

        for (const fieldDef of providerDef.fields) {
          const value = acc[fieldDef.field];
          if (value && typeof value === 'string' && value.trim()
              && !isAquamanPlaceholder(value)) {
            results.push({
              jsonPath: ['channels', providerDef.provider, 'accounts', accountId, fieldDef.field],
              service: fieldDef.service,
              key: fieldDef.key,
              description: `${fieldDef.description} (account: ${accountId})`,
            });
          }
        }
      }
    }

    // Also check top-level provider fields (legacy flat config)
    for (const fieldDef of providerDef.fields) {
      const value = providerConfig[fieldDef.field];
      if (value && typeof value === 'string' && value.trim()
          && !isAquamanPlaceholder(value)) {
        // Avoid duplicating if already found in accounts
        const alreadyFound = results.some(
          r => r.service === fieldDef.service && r.key === fieldDef.key
        );
        if (!alreadyFound) {
          results.push({
            jsonPath: ['channels', providerDef.provider, fieldDef.field],
            service: fieldDef.service,
            key: fieldDef.key,
            description: fieldDef.description,
          });
        }
      }
    }
  }

  return results;
}

/**
 * Pattern matching credential-like field names in plugin configs.
 * Matches: *token*, *key*, *secret*, *password*, *credential*
 * Case-insensitive. Only matches string values (not arrays/objects).
 */
const CREDENTIAL_FIELD_PATTERN = /token|key|secret|password|credential/i;

/**
 * Fields that are clearly not credentials despite matching the pattern.
 * These are configuration values, not secrets.
 */
const CREDENTIAL_FIELD_EXCLUDES = new Set([
  'publicKey', 'publickey',
  'proxyPort', 'proxyport',
  'mode', 'backend', 'services',
  'enabled', 'secretNamespace',
]);

/**
 * Extract credentials from plugin config entries in openclaw.json.
 *
 * Scans `plugins.entries.<pluginId>.config.*` for fields matching credential
 * patterns (token, key, secret, password). Skips aquaman-plugin's own config.
 */
export function extractPluginCredentials(config: any, skipped?: SkippedPlugin[]): CredentialMapping[] {
  const results: CredentialMapping[] = [];

  const entries = config?.plugins?.entries;
  if (!entries || typeof entries !== 'object') return results;

  for (const [pluginId, pluginEntry] of Object.entries(entries)) {
    // Skip our own plugin — its config has non-credential fields like mode, backend
    if (pluginId === 'aquaman-plugin') continue;

    const entry = pluginEntry as Record<string, any>;
    const pluginConfig = entry?.config;
    if (!pluginConfig || typeof pluginConfig !== 'object') continue;

    const found: CredentialMapping[] = [];
    scanObjectForCredentials(pluginConfig, ['plugins', 'entries', pluginId, 'config'], pluginId, found);
    if (found.length === 0) continue;

    // The plugin id becomes the service name its credentials are stored
    // under, and it comes from a file anything can write.
    const reason = unstorableServiceReason(pluginId);
    if (reason !== null) {
      skipped?.push({ service: pluginId, reason });
      continue;
    }
    results.push(...found);
  }

  return results;
}

/** A plugin whose credentials are left where they are, and why. */
export interface SkippedPlugin {
  service: string;
  reason: string;
}

/** What every other entry point accepts as a service name (`credentials add`, the proxy, the backends). */
const STORABLE_SERVICE_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Why nothing is stored under this service name, or `null` when something
 * can be. The reserved service is where aquaman keeps the audit anchor.
 */
export function unstorableServiceReason(service: string): string | null {
  if (isReservedService(service)) return `the name ${RESERVED_SERVICE_REASON}`;
  if (!STORABLE_SERVICE_NAME.test(service)) {
    return 'the plugin id is not a service name aquaman can store under (lowercase letters, digits, dots, hyphens and underscores, starting with a letter or digit)';
  }
  return null;
}

/**
 * Recursively scan an object for credential-like fields.
 */
function scanObjectForCredentials(
  obj: Record<string, any>,
  pathPrefix: string[],
  pluginId: string,
  results: CredentialMapping[]
): void {
  for (const [field, value] of Object.entries(obj)) {
    if (CREDENTIAL_FIELD_EXCLUDES.has(field)) continue;

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // Recurse into nested config objects
      scanObjectForCredentials(value, [...pathPrefix, field], pluginId, results);
      continue;
    }

    if (typeof value !== 'string' || !value.trim()) continue;
    if (isAquamanPlaceholder(value)) continue;
    if (!CREDENTIAL_FIELD_PATTERN.test(field)) continue;

    // Convert camelCase field to snake_case key
    const snakeKey = field.replace(/([A-Z])/g, '_$1').toLowerCase().replace(/^_/, '');

    results.push({
      jsonPath: [...pathPrefix, field],
      service: pluginId,
      key: snakeKey,
      description: `${pluginId} plugin: ${field}`,
    });
  }
}

/**
 * Resolve a value from a nested object given a path of keys.
 */
function getNestedValue(obj: any, jsonPath: string[]): string | null {
  let current = obj;
  for (const key of jsonPath) {
    if (!current || typeof current !== 'object') return null;
    current = current[key];
  }
  return typeof current === 'string' ? current : null;
}

/**
 * Migrate credentials from openclaw.json into the aquaman credential store.
 */
export async function migrateFromOpenClaw(
  configPath: string,
  store: CredentialStore,
  options: { dryRun?: boolean; overwrite?: boolean } = {}
): Promise<MigrationResult> {
  const result: MigrationResult = {
    migrated: [],
    skipped: [],
    errors: [],
  };

  // Read openclaw.json
  if (!fs.existsSync(configPath)) {
    result.errors.push({
      service: '-',
      key: '-',
      error: `Config file not found: ${configPath}`,
    });
    return result;
  }

  let config: any;
  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    config = JSON.parse(content);
  } catch (err) {
    result.errors.push({
      service: '-',
      key: '-',
      error: `Failed to parse config: ${err}`,
    });
    return result;
  }

  // Extract credential mappings
  const mappings = extractCredentials(config);

  if (mappings.length === 0) {
    result.skipped.push({
      service: '-',
      key: '-',
      reason: 'No channel credentials found in config',
    });
    return result;
  }

  // Migrate each credential
  for (const mapping of mappings) {
    // extractCredentials() only maps fields that hold a non-empty string
    // which is not an aquaman placeholder.
    const value = getNestedValue(config, mapping.jsonPath)!;

    if (options.dryRun) {
      result.migrated.push({
        service: mapping.service,
        key: mapping.key,
        source: mapping.jsonPath.join('.'),
      });
      continue;
    }

    try {
      // Check for existing credential
      if (!options.overwrite) {
        const existing = await store.get(mapping.service, mapping.key);
        if (existing) {
          result.skipped.push({
            service: mapping.service,
            key: mapping.key,
            reason: 'Already exists in store (use --overwrite to replace)',
          });
          continue;
        }
      }

      await store.set(mapping.service, mapping.key, value);
      result.migrated.push({
        service: mapping.service,
        key: mapping.key,
        source: mapping.jsonPath.join('.'),
      });
    } catch (err) {
      result.errors.push({
        service: mapping.service,
        key: mapping.key,
        error: `Failed to store: ${err}`,
      });
    }
  }

  return result;
}

/**
 * Known provider patterns for credential files in ~/.openclaw/credentials/
 */
const CREDENTIALS_DIR_PATTERNS: Array<{
  filenamePattern: RegExp;
  service: string;
  key: string;
  description: string;
}> = [
  { filenamePattern: /^anthropic\.json$/i, service: 'anthropic', key: 'api_key', description: 'Anthropic API key' },
  { filenamePattern: /^openai\.json$/i, service: 'openai', key: 'api_key', description: 'OpenAI API key' },
  { filenamePattern: /^github\.json$/i, service: 'github', key: 'token', description: 'GitHub token' },
  { filenamePattern: /^xai\.json$/i, service: 'xai', key: 'api_key', description: 'xAI API key' },
];

/**
 * Scan a credentials directory for plaintext credential files.
 * Each file is matched against known provider patterns.
 */
export function scanCredentialsDir(credentialsDir: string): CredentialMapping[] {
  const results: CredentialMapping[] = [];

  if (!fs.existsSync(credentialsDir)) return results;

  let entries: string[];
  try {
    entries = fs.readdirSync(credentialsDir);
  } catch {
    return results;
  }

  for (const filename of entries) {
    const filePath = path.join(credentialsDir, filename);

    // Skip directories
    try {
      if (fs.statSync(filePath).isDirectory()) continue;
    } catch {
      continue;
    }

    // Match against known patterns
    const pattern = CREDENTIALS_DIR_PATTERNS.find(p => p.filenamePattern.test(filename));
    if (!pattern) continue;

    // Try to read and parse the file
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(content);

      // Look for a credential value in common field names
      const value = parsed.api_key || parsed.apiKey || parsed.token || parsed.key || parsed.secret;
      if (value && typeof value === 'string' && value.trim()) {
        results.push({
          jsonPath: ['credentials-dir', filename],
          service: pattern.service,
          key: pattern.key,
          description: pattern.description,
        });
      }
    } catch {
      // Skip unparseable files
    }
  }

  return results;
}

/**
 * Read a credential value from a credentials directory file.
 */
export function readCredentialFromFile(credentialsDir: string, filename: string): string | null {
  const filePath = path.join(credentialsDir, filename);
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(content);
    return parsed.api_key || parsed.apiKey || parsed.token || parsed.key || parsed.secret || null;
  } catch {
    return null;
  }
}

/**
 * Generate cleanup commands for migrated plaintext sources.
 */
export function getCleanupCommands(
  configPath: string,
  credentialsDir: string,
  migrated: MigrationResult['migrated']
): string[] {
  const commands: string[] = [];

  // Files from credentials dir can be rm'd
  for (const m of migrated) {
    if (m.source.startsWith('credentials-dir.')) {
      const filename = m.source.split('.').slice(1).join('.');
      commands.push(`rm ${path.join(credentialsDir, filename)}`);
    }
  }

  const hasConfigMigrations = migrated.some(m => m.source.startsWith('plugins.'));
  if (hasConfigMigrations) {
    commands.push(`# Tokens in ${configPath} — edit manually or run:`);
    commands.push('# aquaman openclaw migrate --auto --cleanup');
  }

  return commands;
}

/**
 * Result of cleaning up plaintext sources after migration.
 */
export interface CleanupResult {
  deleted: Array<{ source: string; description: string }>;
  errors: Array<{ source: string; error: string }>;
}

/**
 * A channel's token is not cleaned up. OpenClaw sends it to the channel's
 * service itself, so a placeholder in its place would stop the channel.
 * Telegram's is replaced by `aquaman move openclaw`, together with the address
 * its requests go to.
 */
export const staysInConfig = (source: string): boolean => source.startsWith('channels.');

/**
 * Set a nested value on an object given a path of keys.
 */
function setNestedValue(obj: any, jsonPath: string[], value: any): boolean {
  let current = obj;
  for (let i = 0; i < jsonPath.length - 1; i++) {
    if (!current || typeof current !== 'object') return false;
    current = current[jsonPath[i]];
  }
  if (!current || typeof current !== 'object') return false;
  const lastKey = jsonPath[jsonPath.length - 1];
  if (!(lastKey in current)) return false;
  current[lastKey] = value;
  return true;
}

/**
 * Remove plaintext credential sources after successful migration.
 *
 * - Credential files (from ~/.openclaw/credentials/): deleted entirely
 * - Plugins' tokens (from openclaw.json): replaced with "aquaman-proxy-managed" placeholder
 * - Channels' tokens stay (`staysInConfig`)
 *
 * The config is OpenClaw's file, so it is not written here: the config as
 * read and as it should be go to `writeConfig`, which hands the difference to
 * OpenClaw. A replacement is reported as done only when that was accepted.
 */
export async function cleanupSources(
  configPath: string,
  credentialsDir: string,
  migrated: MigrationResult['migrated'],
  writeConfig: (before: unknown, after: unknown) => Promise<OpenClawWriteResult>,
): Promise<CleanupResult> {
  const result: CleanupResult = { deleted: [], errors: [] };

  // 1. Delete credential files
  for (const m of migrated) {
    if (m.source.startsWith('credentials-dir.')) {
      const filename = m.source.split('.').slice(1).join('.');
      const filePath = path.join(credentialsDir, filename);
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          result.deleted.push({
            source: `credentials/${filename}`,
            description: `Deleted ${filePath}`,
          });
        }
      } catch (err) {
        result.errors.push({
          source: `credentials/${filename}`,
          error: `Failed to delete: ${err}`,
        });
      }
    }
  }

  // 2. Replace plugins' tokens with a placeholder
  const configMigrations = migrated.filter(m => m.source.startsWith('plugins.'));
  if (configMigrations.length > 0 && fs.existsSync(configPath)) {
    try {
      const content = fs.readFileSync(configPath, 'utf-8');
      const config = JSON.parse(content);
      const before = structuredClone(config);

      // Reported only once OpenClaw has taken the change: until then nothing
      // on disk has been replaced.
      const replaced: CleanupResult['deleted'] = [];
      for (const m of configMigrations) {
        const jsonPath = m.source.split('.');
        if (setNestedValue(config, jsonPath, 'aquaman-proxy-managed')) {
          replaced.push({
            source: `openclaw.json → ${m.source}`,
            description: `Replaced ${m.service}/${m.key} with placeholder`,
          });
        }
      }

      const write = await writeConfig(before, config);
      if (write.status === 'applied' || write.status === 'unchanged') {
        result.deleted.push(...replaced);
      } else if (write.status === 'manual') {
        result.errors.push({
          source: 'openclaw.json',
          error: `not changed (aquaman does not edit OpenClaw's config itself). The replacement is saved as a patch: ${write.command}`,
        });
      } else {
        result.errors.push({
          source: 'openclaw.json',
          error: `OpenClaw refused the change: ${write.detail}. The patch: ${write.command}`,
        });
      }
    } catch (err) {
      result.errors.push({
        source: 'openclaw.json',
        error: `Failed to update config: ${err}`,
      });
    }
  }

  return result;
}

export interface PluginUpstreamInfo {
  /** Plugin ID from openclaw.json */
  pluginId: string;
  /** Base upstream URL (protocol + host, no path) */
  upstream: string;
  /** Hostname extracted from URL for hostPatterns */
  hostname: string;
  /** Field name where the URL was found */
  sourceField: string;
}

/**
 * Explicit URL field names checked in priority order.
 */
const UPSTREAM_URL_FIELDS = [
  'endpoint', 'baseUrl', 'apiUrl', 'apiEndpoint', 'serverUrl', 'url', 'host',
];

/**
 * URL fields that should NOT be treated as upstream URLs.
 */
const EXCLUDED_URL_FIELDS = new Set([
  'webhookUrl', 'callbackUrl', 'redirectUrl', 'webhookurl', 'callbackurl', 'redirecturl',
]);

/**
 * Find an upstream URL from a plugin config object.
 *
 * Two-pass scan:
 * 1. Check explicit field names in priority order
 * 2. Fallback: any string value matching http(s):// (skipping credential and excluded fields)
 *
 * Returns `{ field, url }` or null.
 */
export function findUpstreamUrl(obj: Record<string, any>): { field: string; url: string } | null {
  // Pass 1: explicit field names in priority order
  for (const field of UPSTREAM_URL_FIELDS) {
    const value = obj[field];
    if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
      try {
        const parsed = new URL(value);
        return { field, url: `${parsed.protocol}//${parsed.host}` };
      } catch {
        continue;
      }
    }
  }

  // Pass 2: fallback — scan all string values for URLs
  for (const [field, value] of Object.entries(obj)) {
    if (typeof value !== 'string') continue;
    if (CREDENTIAL_FIELD_PATTERN.test(field)) continue;
    if (EXCLUDED_URL_FIELDS.has(field)) continue;
    if (!/^https?:\/\//i.test(value)) continue;

    try {
      const parsed = new URL(value);
      return { field, url: `${parsed.protocol}//${parsed.host}` };
    } catch {
      continue;
    }
  }

  return null;
}

/**
 * Extract upstream URLs from plugin config entries in openclaw.json.
 *
 * Scans `plugins.entries.<pluginId>.config.*` for URL-like fields.
 * Returns at most one URL per plugin, using field name priority.
 */
export function extractPluginUpstreamUrls(config: any): PluginUpstreamInfo[] {
  const results: PluginUpstreamInfo[] = [];

  const entries = config?.plugins?.entries;
  if (!entries || typeof entries !== 'object') return results;

  for (const [pluginId, pluginEntry] of Object.entries(entries)) {
    if (pluginId === 'aquaman-plugin') continue;

    const entry = pluginEntry as Record<string, any>;
    const pluginConfig = entry?.config;
    if (!pluginConfig || typeof pluginConfig !== 'object') continue;

    const found = findUpstreamUrl(pluginConfig);
    if (found) {
      try {
        const parsed = new URL(found.url);
        results.push({
          pluginId,
          upstream: found.url,
          hostname: parsed.hostname,
          sourceField: found.field,
        });
      } catch {
        // skip invalid
      }
    }
  }

  return results;
}

export { PROVIDER_CREDENTIAL_FIELDS, CREDENTIAL_FIELD_PATTERN };

/**
 * Options for the auto-migrate function used by both `migrate openclaw --auto`
 * and `aquaman setup`.
 */
export interface AutoMigrateOptions {
  /** The OpenClaw profile to read; the default one when it is not given. */
  profile?: string;
  configPath?: string;
  store: CredentialStore;
  servicesConfigPath?: string;
  isInteractive: boolean;
  isNonInteractive?: boolean;
  skipCleanup?: boolean;
  noColor?: boolean;
}

export interface AutoMigrateResult {
  found: number;
  migrated: number;
  skipped: boolean;
  /** Plugins whose credentials were left in openclaw.json because of their id. Absent when there are none. */
  unstorable?: SkippedPlugin[];
}

/**
 * Simplified auto-migrate for use during setup.
 *
 * Scans openclaw.json channels + plugins + credentials dir,
 * silently migrates without prompting (setup already confirmed by user).
 * Returns count of migrated credentials.
 */
export async function autoMigrateOpenClaw(options: AutoMigrateOptions): Promise<AutoMigrateResult> {
  const { stateDir: openclawStateDir, configPath } = openclawPaths(options.profile);
  const openclawConfigPath = options.configPath || configPath;
  const credentialsDir = path.join(openclawStateDir, 'credentials');

  const allCredentials: Array<{ service: string; key: string; value: string; source: string }> = [];
  const seen = new Set<string>();
  const unstorablePlugins: SkippedPlugin[] = [];
  const unstorable = (): { unstorable?: SkippedPlugin[] } => (unstorablePlugins.length > 0 ? { unstorable: unstorablePlugins } : {});

  // 1. Scan openclaw.json
  if (fs.existsSync(openclawConfigPath)) {
    try {
      const content = fs.readFileSync(openclawConfigPath, 'utf-8');
      const config = JSON.parse(content);

      const channelMappings = extractCredentials(config);
      for (const m of channelMappings) {
        let current: any = config;
        for (const key of m.jsonPath) {
          if (!current || typeof current !== 'object') { current = null; break; }
          current = current[key];
        }
        const value = typeof current === 'string' ? current : null;
        if (value && !isAquamanPlaceholder(value)) {
          const id = `${m.service}/${m.key}`;
          if (!seen.has(id)) {
            seen.add(id);
            allCredentials.push({ service: m.service, key: m.key, value, source: m.jsonPath.join('.') });
          }
        }
      }

      const pluginMappings = extractPluginCredentials(config, unstorablePlugins);
      for (const m of pluginMappings) {
        let current: any = config;
        for (const key of m.jsonPath) {
          if (!current || typeof current !== 'object') { current = null; break; }
          current = current[key];
        }
        const value = typeof current === 'string' ? current : null;
        if (value && !isAquamanPlaceholder(value)) {
          const id = `${m.service}/${m.key}`;
          if (!seen.has(id)) {
            seen.add(id);
            allCredentials.push({ service: m.service, key: m.key, value, source: m.jsonPath.join('.') });
          }
        }
      }
    } catch {
      // Skip unparseable config
    }
  }

  // 2. Scan credentials directory
  if (fs.existsSync(credentialsDir)) {
    const dirMappings = scanCredentialsDir(credentialsDir);
    for (const m of dirMappings) {
      const value = readCredentialFromFile(credentialsDir, m.jsonPath[1]);
      if (value) {
        const id = `${m.service}/${m.key}`;
        if (!seen.has(id)) {
          seen.add(id);
          allCredentials.push({ service: m.service, key: m.key, value, source: `credentials-dir.${m.jsonPath[1]}` });
        }
      }
    }
  }

  if (allCredentials.length === 0) {
    return { found: 0, migrated: 0, skipped: false, ...unstorable() };
  }

  // Migrate silently (setup already has user consent)
  let migrated = 0;
  for (const cred of allCredentials) {
    try {
      const existing = await options.store.get(cred.service, cred.key);
      if (!existing) {
        await options.store.set(cred.service, cred.key, cred.value);
        migrated++;
      }
    } catch {
      // Skip individual failures
    }
  }

  return { found: allCredentials.length, migrated, skipped: false, ...unstorable() };
}
