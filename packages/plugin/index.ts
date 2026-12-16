/**
 * Aquaman OpenClaw Plugin
 *
 * Credential isolation for OpenClaw.
 * Credentials never enter the agent process - they're managed by a separate proxy.
 *
 * Usage:
 *   1. Install aquaman: npm install -g aquaman-proxy
 *   2. Store credentials: aquaman credentials add anthropic api_key
 *   3. Enable this plugin in openclaw.json
 *
 * The plugin will:
 *   - Start the aquaman proxy on plugin load
 *   - Set ANTHROPIC_BASE_URL, OPENAI_BASE_URL etc. to route through proxy via UDS
 *   - The proxy injects credentials into requests
 *   - Agent never sees the actual API keys
 */

// OpenClaw plugin SDK types — defined locally to avoid import resolution failures.
// The root import "openclaw/plugin-sdk" broke for user-installed plugins in OpenClaw 2026.3.23
// (GitHub issue #53403: jiti resolver can't walk from ~/.openclaw/extensions/ to OpenClaw's
// package tree). Since we only use these as compile-time types, local definitions are zero-risk
// and make the plugin resilient to SDK path changes. Revert to SDK import if OpenClaw stabilizes
// module resolution for user-installed plugins.

interface OpenClawPluginLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

interface OpenClawPluginApi {
  logger: OpenClawPluginLogger;
  pluginConfig: unknown;
  /**
   * Why the host is calling register(). Only "full" is a real gateway load;
   * `plugins inspect` / `doctor` / `install` call it with "discovery" /
   * "tool-discovery" just to collect registrations. Absent on older hosts
   * (treated as "full"). Verified on 2026.7.33 and 2026.9.1.
   */
  registrationMode?: string;
  /** Host runtime info. `version` is the gateway's own version (2026.7.33+ verified). */
  runtime?: { version?: string };
  registerService(def: {
    id: string;
    start(ctx: { logger: OpenClawPluginLogger }): void | Promise<void>;
    stop(ctx: { logger: OpenClawPluginLogger }): void | Promise<void>;
  }): void;
  registerCommand(def: {
    name: string;
    description: string;
    acceptsArgs: boolean;
    requireAuth: boolean;
    handler(): Promise<{ text: string }>;
  }): void;
  registerCli?(
    fn: (opts: { program: any }) => void,
    opts: { commands: string[] },
  ): void;
  registerTool(
    factory: () => {
      name: string;
      label: string;
      description: string;
      parameters: { type: "object"; properties: Record<string, unknown>; required: string[] };
      execute(toolCallId: string, params: unknown): Promise<{
        content: { type: "text"; text: string }[];
        details: unknown;
      }>;
    },
    opts: { names: string[] },
  ): void;
}

type OpenClawPluginDefinition = {
  id?: string;
  name?: string;
  description?: string;
  version?: string;
  register?: (api: OpenClawPluginApi) => void | Promise<void>;
};
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { HttpInterceptor, createHttpInterceptor } from "./src/http-interceptor.js";
import { createProxyManager, findAquamanProxyBinary, execAquamanProxyCli, execAquamanProxyInteractive, type ProxyManager } from "./src/proxy-manager.js";
import { loadHostMap, isProxyRunning, getProxyVersion } from "./src/proxy-health.js";
import { createRestarter, type Restarter } from "./src/proxy-restart.js";

/**
 * Find an executable in PATH using filesystem checks (no shell execution).
 * Avoids execSync("which ...") which triggers dangerous-exec security audit flags.
 */

// Read plugin version from package.json. The published entry is dist/index.js,
// so package.json sits one level up; from source (tests) it's alongside.
const pluginDir = path.dirname(new URL(import.meta.url).pathname);
let PLUGIN_VERSION = 'unknown';
for (const candidate of [path.join(pluginDir, '..', 'package.json'), path.join(pluginDir, 'package.json')]) {
  try {
    const pkg = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
    if (pkg?.name === 'aquaman-plugin' && typeof pkg.version === 'string') {
      PLUGIN_VERSION = pkg.version;
      break;
    }
  } catch { /* try the next candidate */ }
}

let proxyManager: ProxyManager | null = null;
let restarter: Restarter | null = null;
let httpInterceptor: HttpInterceptor | null = null;
let socketPath: string | null = null;
let dynamicHostMap: Map<string, string> | null = null;
let configuredServices: string[] = ["anthropic", "openai"];

/** Default socket path */
function getDefaultSocketPath(): string {
  const configDir = path.join(os.homedir(), '.aquaman');
  return path.join(configDir, 'proxy.sock');
}

/** Fallback host map used when proxy doesn't provide one */
const FALLBACK_HOST_MAP = new Map<string, string>([
  ['api.anthropic.com', 'anthropic'],
  ['api.openai.com', 'openai'],
  ['api.github.com', 'github'],
  ['api.x.ai', 'xai'],
  ['gateway.ai.cloudflare.com', 'cloudflare-ai'],
  ['api.mistral.ai', 'mistral'],
  ['router.huggingface.co', 'huggingface'],
  ['slack.com', 'slack'],
  ['*.slack.com', 'slack'],
  ['discord.com', 'discord'],
  ['*.discord.com', 'discord'],
  ['api.telegram.org', 'telegram'],
  ['matrix.org', 'matrix'],
  ['*.matrix.org', 'matrix'],
  ['api.line.me', 'line'],
  ['api-data.line.me', 'line'],
  ['api.twitch.tv', 'twitch'],
  ['id.twitch.tv', 'twitch'],
  ['api.twilio.com', 'twilio'],
  ['*.twilio.com', 'twilio'],
  ['api.telnyx.com', 'telnyx'],
  ['api.elevenlabs.io', 'elevenlabs'],
  ['openapi.zalo.me', 'zalo'],
  ['graph.microsoft.com', 'ms-teams'],
  ['open.feishu.cn', 'feishu'],
  ['open.larksuite.com', 'feishu'],
  ['chat.googleapis.com', 'google-chat'],
]);

/**
 * Check if aquaman proxy binary is available (local node_modules or PATH)
 */
function isAquamanProxyInstalled(): boolean {
  return findAquamanProxyBinary() !== null;
}

/**
 * Start the aquaman proxy daemon using ProxyManager
 */
async function startProxy(log: OpenClawPluginApi["logger"]): Promise<boolean> {
  try {
    let serving = false;
    const mgr = createProxyManager({
      config: {},
      onReady: (info) => {
        socketPath = info.socketPath;
        if (info.hostMap && typeof info.hostMap === "object") {
          dynamicHostMap = new Map(Object.entries(info.hostMap));
        }
      },
      onError: (err) => log.error(`Proxy error: ${err.message}`),
      onExit: (code) => {
        proxyManager = null;
        // An exit before the proxy was serving is a failed start, which the
        // caller of startProxy() handles.
        if (serving) {
          serving = false;
          restarter?.exited(code);
        } else {
          log.warn(`Proxy exited with code ${code}`);
        }
      },
    });
    await mgr.start();
    serving = true;
    proxyManager = mgr;
    socketPath = mgr.getSocketPath();
    return true;
  } catch (err) {
    log.error(`Failed to start proxy: ${err}`);
    return false;
  }
}

/**
 * Stop the proxy daemon and deactivate the HTTP interceptor
 */
function stopProxy(): void {
  restarter?.stop();
  restarter = null;
  if (httpInterceptor) {
    httpInterceptor.deactivate();
    httpInterceptor = null;
  }
  if (proxyManager) {
    proxyManager.stop();
    proxyManager = null;
  }
  socketPath = null;
}

/**
 * Activate the HTTP interceptor to redirect channel API traffic through the proxy.
 * This is what provides credential isolation for channels that don't support base URL overrides.
 */
function activateHttpInterceptor(log: OpenClawPluginApi["logger"]): void {
  if (!socketPath) {
    log.error("Cannot activate HTTP interceptor: no socket path");
    return;
  }

  // Use dynamic host map from proxy (includes custom services from services.yaml)
  // Falls back to builtin map for backward compatibility.
  const sourceMap = dynamicHostMap || FALLBACK_HOST_MAP;

  // Restrict interception to services the operator opted into. The interceptor
  // only redirects traffic to hosts whose service value appears in the plugin's
  // `services` config. Channels not in `services` keep their normal direct-to-
  // upstream behavior. (Closes ClawScan ASI02.)
  const allowed = new Set(configuredServices);
  const effectiveHostMap = new Map<string, string>();
  for (const [host, service] of sourceMap) {
    if (allowed.has(service)) effectiveHostMap.set(host, service);
  }

  httpInterceptor = createHttpInterceptor({
    socketPath,
    hostMap: effectiveHostMap,
    log: (msg) => log.info(msg),
  });

  httpInterceptor.activate();
  const skipped = sourceMap.size - effectiveHostMap.size;
  log.info(
    `HTTP interceptor active: ${effectiveHostMap.size} host patterns redirected through proxy` +
      (skipped > 0 ? ` (${skipped} known patterns skipped — not in plugin services config)` : "")
  );
}

/**
 * Set environment variables for SDK clients using sentinel hostname
 */
/**
 * Services whose openclaw.json baseUrl already points at an aquaman loopback
 * listener (written by `aquaman openclaw setup`, v0.15.0+).
 *
 * OpenClaw's model transport builds its own undici dispatcher: it never calls
 * globalThis.fetch and resolves hostnames itself, so the `aquaman.local`
 * sentinel cannot work for provider traffic (it fails with ENOTFOUND, and
 * before that it silently went direct). Those providers are routed by config
 * instead, and setting a sentinel env var for them would only give other
 * readers — sidecars, harnesses — an unresolvable URL.
 */
function loopbackRoutedServices(stateDir: string): Set<string> {
  const routed = new Set<string>();
  try {
    const raw = fs.readFileSync(path.join(stateDir, "openclaw.json"), "utf-8");
    const providers = JSON.parse(raw)?.models?.providers ?? {};
    for (const [service, entry] of Object.entries<any>(providers)) {
      const baseUrl = entry?.baseUrl;
      if (typeof baseUrl === "string" && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(baseUrl)) {
        routed.add(service);
      }
    }
  } catch {
    // no config / unreadable — fall back to the sentinel path
  }
  return routed;
}

/**
 * The environment variable that carries a service's sentinel base URL.
 * configureEnvironment() sets it and the status surfaces read it back, so
 * both go through this one function: GitHub clients read GITHUB_API_URL, and
 * a hyphen is not valid in a variable name.
 */
function sentinelEnvName(service: string): string {
  if (service === "github") return "GITHUB_API_URL";
  return `${service.toUpperCase().replace(/-/g, "_")}_BASE_URL`;
}

function configureEnvironment(log: OpenClawPluginApi["logger"], services: string[]): void {
  const stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  const routed = loopbackRoutedServices(stateDir);
  if (routed.size > 0) {
    log.info(
      `Model traffic for ${[...routed].join(", ")} is routed through the proxy by openclaw.json baseUrl — not setting sentinel env vars for those`
    );
  }
  for (const service of services) {
    if (routed.has(service)) continue;
    const serviceUrl = `http://aquaman.local/${service}`;

    const envKey = sentinelEnvName(service);
    process.env[envKey] = serviceUrl;
    log.info(`Set ${envKey}=${serviceUrl}`);
  }
}

/**
 * Build status object for both the tool and slash command
 */
function getStatus(services: string[]) {
  const cliInstalled = isAquamanProxyInstalled();
  return {
    cliInstalled,
    proxyRunning: proxyManager !== null,
    socketPath: socketPath || getDefaultSocketPath(),
    services,
    httpInterceptorActive: httpInterceptor?.isActive() ?? false,
    ...(cliInstalled ? {} : { fix: "Run: npm install -g aquaman-proxy && aquaman openclaw setup" }),
    ...(!cliInstalled ? {} : proxyManager === null ? { fix: "Run: aquaman openclaw setup" } : {}),
    environmentVariables: Object.fromEntries(
      services.map((s) => {
        const key = sentinelEnvName(s);
        return [key, process.env[key] ?? null];
      })
    ),
  };
}

/**
 * Register the aquaman_status tool — always registered (works in degraded mode)
 */
function registerStatusTool(api: OpenClawPluginApi, services: string[]): void {
  api.registerTool(
    () => {
      return {
        name: "aquaman_status",
        label: "Aquaman Status",
        description:
          "Check aquaman credential proxy status and configured services",
        parameters: {
          type: "object" as const,
          properties: {},
          required: [] as string[],
        },
        async execute(_toolCallId: string, _params: unknown) {
          const status = getStatus(services);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
            details: status,
          };
        },
      };
    },
    { names: ["aquaman_status"] }
  );
}

/**
 * Auto-generate auth-profiles.json with placeholder keys for proxied services.
 * OpenClaw checks its auth store before making API calls — without a placeholder
 * key, requests are rejected before they ever reach the proxy.
 *
 * NOTE (OpenClaw >= 2026.6.5): the runtime read path for auth-profiles.json was
 * removed in openclaw/openclaw#89102 — provider auth profiles now live in each
 * agent's openclaw-agent.sqlite. We still write the JSON file (it remains the
 * import source), but on those versions OpenClaw only ingests it via a one-shot
 * `openclaw doctor --fix`, which then archives the file. `aquaman openclaw
 * doctor` detects this and points the operator at the import step. We can't run
 * that import from plugin load — the process-launching module is isolated to
 * proxy-manager.ts to keep the OpenClaw security scanner clean.
 *
 * v0.14.0+: on gateways with the SecretRef wiring in openclaw.json (written by
 * `aquaman openclaw setup` on >= 2026.6.5), this whole surface is legacy — the
 * manifest's secretProviderIntegrations resolver supplies the placeholder via
 * the canonical SecretRef path, so generation is skipped entirely.
 */

/**
 * True when openclaw.json already carries the aquaman SecretRef provider
 * wiring (secrets.providers.aquaman → this plugin's exec integration).
 * Deliberately a local fs read, not an aquaman-proxy import — keeps the
 * plugin entry free of anything the OpenClaw security scanner flags.
 */
function secretRefWiringPresent(stateDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(stateDir, "openclaw.json"), "utf-8");
    const config = JSON.parse(raw);
    const provider = config?.secrets?.providers?.aquaman;
    if (provider?.source !== "exec") return false;
    // Setup writes the provider as this plugin's integration, or with the
    // resolver script as its command where OpenClaw does not accept Node's.
    return (
      provider?.pluginIntegration?.pluginId === "aquaman-plugin" ||
      (typeof provider?.command === "string" &&
        provider.command.endsWith("/extensions/aquaman-plugin/dist/secrets-resolver.mjs"))
    );
  } catch {
    return false;
  }
}

/**
 * True when the gateway version is at least `min` (calendar versions like
 * 2026.9.1 or 2026.9.1-beta.2). Unknown versions return false.
 */
function gatewayAtLeast(version: string | undefined, min: [number, number, number]): boolean {
  const m = typeof version === "string" ? /^(\d{4})\.(\d{1,2})\.(\d{1,3})/.exec(version) : null;
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

/**
 * Legacy placeholder writer for gateways that still read auth-profiles.json.
 *
 * OpenClaw >= 2026.6.5 stopped reading that file at runtime (profiles live in
 * SQLite), so writing it there does nothing useful. On the 2.0 line
 * (2026.8.1+) it is actively harmful: a legacy JSON beside the SQLite store
 * blocks those providers with AUTH_PROFILE_MIGRATION_REQUIRED, and since this
 * ran on every load it came back even after `openclaw doctor --fix` archived
 * it (verified on 2026.9.1). On those versions the placeholder reaches the
 * gateway through the SecretRef wiring `aquaman openclaw setup` writes.
 */
function ensureAuthProfiles(
  log: OpenClawPluginApi["logger"],
  services: string[],
  gatewayVersion: string | undefined,
): void {
  const stateDir =
    process.env.OPENCLAW_STATE_DIR ||
    path.join(os.homedir(), ".openclaw");
  const profilesPath = path.join(
    stateDir,
    "agents",
    "main",
    "agent",
    "auth-profiles.json"
  );

  if (secretRefWiringPresent(stateDir)) {
    log.info(
      "SecretRef wiring active — skipping legacy auth-profiles.json generation"
    );
    return;
  }

  if (gatewayAtLeast(gatewayVersion, [2026, 6, 5])) {
    log.warn(
      `OpenClaw ${gatewayVersion} reads provider credentials from SecretRefs, not auth-profiles.json. ` +
      "Run `aquaman openclaw setup` to wire the aquaman SecretRef provider (no auth-profiles.json is written)."
    );
    return;
  }

  if (fs.existsSync(profilesPath)) return;

  const profiles: Record<string, any> = {};
  const order: Record<string, string[]> = {};

  for (const service of services) {
    if (service === "anthropic" || service === "openai") {
      profiles[`${service}:default`] = {
        type: "api_key",
        provider: service,
        key: "aquaman-proxy-managed",
      };
      order[service] = [`${service}:default`];
    }
  }

  const dir = path.dirname(profilesPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    profilesPath,
    JSON.stringify({ version: 1, profiles, order }, null, 2),
    { mode: 0o600 }
  );
  log.info(
    `Generated auth-profiles.json with placeholder keys at ${profilesPath}`
  );
}

/**
 * Aquaman OpenClaw Plugin Definition
 */
const plugin: OpenClawPluginDefinition = {
  id: 'aquaman-plugin',
  name: 'Aquaman: API Key Protection',
  version: PLUGIN_VERSION,
  description: 'API key protection for OpenClaw. Credentials stay in your vault, never in the agent\'s memory',

  register(api) {
    // Host calls with registrationMode "discovery" / "tool-discovery" only to
    // collect registrations (`plugins inspect`, `doctor`, `install`). Register
    // everything in every mode, but only touch the filesystem and process env
    // on a real gateway load.
    const fullLoad = api.registrationMode === undefined || api.registrationMode === "full";
    if (fullLoad) api.logger.info("Aquaman plugin loaded");

    // Read services from plugin config
    const pluginCfg = api.pluginConfig as
      | { backend?: string; services?: string[]; autoGenerateAuthProfiles?: boolean }
      | undefined;
    configuredServices = pluginCfg?.services ?? ["anthropic", "openai"];

    // Auto-generate auth-profiles.json if missing. Opt-out via plugin config
    // `autoGenerateAuthProfiles: false` for operators managing their own auth
    // profiles. (Closes ClawScan ASI03.)
    const autoGenerateAuthProfiles = pluginCfg?.autoGenerateAuthProfiles ?? true;
    if (!fullLoad) {
      // discovery: no side effects
    } else if (autoGenerateAuthProfiles) {
      ensureAuthProfiles(api.logger, configuredServices, api.runtime?.version);
    } else {
      api.logger.info("auto-generation of auth-profiles.json disabled by plugin config");
    }

    // Check if aquaman proxy binary is available
    const proxyAvailable = isAquamanProxyInstalled();

    if (!proxyAvailable) {
      if (fullLoad) {
        api.logger.warn(
          "aquaman proxy not found. Install with: npm install -g aquaman-proxy"
        );
        api.logger.warn(
          "Then run: aquaman openclaw setup"
        );
      }
      // DO NOT call configureEnvironment() — sentinel URLs without a proxy
      // would break all API calls (connection refused to non-existent socket)
    } else {
      if (fullLoad) {
        api.logger.info("aquaman proxy found, will start proxy on gateway start");
        // Configure environment variables immediately (sentinel hostname)
        configureEnvironment(api.logger, configuredServices);
      }

      // Register service for proxy lifecycle management
      api.registerService({
        id: 'aquaman-proxy',
        async start(ctx) {
          ctx.logger.info("Starting aquaman proxy...");

          restarter = createRestarter({ start: () => startProxy(ctx.logger), log: ctx.logger });
          const started = await startProxy(ctx.logger);
          if (started && socketPath) {
            restarter.started();
            ctx.logger.info("Aquaman proxy started successfully");

            // Check for version mismatch between plugin and proxy
            const proxyVersion = await getProxyVersion(socketPath);
            if (proxyVersion && proxyVersion !== PLUGIN_VERSION) {
              ctx.logger.warn(
                `Warning: plugin version ${PLUGIN_VERSION} \u2260 proxy version ${proxyVersion}. ` +
                `Update both: npm install -g aquaman-proxy && openclaw plugins install aquaman-plugin`
              );
            }

            // Activate HTTP interceptor to redirect channel traffic through proxy
            activateHttpInterceptor(ctx.logger);
          } else {
            ctx.logger.error("Failed to start aquaman proxy");
            // Check if another instance is already running
            const defaultSock = getDefaultSocketPath();
            const alreadyRunning = await isProxyRunning(defaultSock);
            if (alreadyRunning) {
              socketPath = defaultSock;
              ctx.logger.info(
                "Another aquaman instance is already running — using it"
              );
              // Load host map from existing proxy
              const map = await loadHostMap(defaultSock);
              dynamicHostMap = map.size > 0 ? map : FALLBACK_HOST_MAP;
              activateHttpInterceptor(ctx.logger);
            } else {
              ctx.logger.error(
                "No running proxy found. Check: openclaw aquaman doctor"
              );
            }
          }
        },
        async stop(ctx) {
          ctx.logger.info("Stopping aquaman proxy...");
          stopProxy();
        }
      });
    }

    // --- Commands, tools, and CLI are ALWAYS registered (even without proxy) ---
    // This ensures ClawHub users who installed the plugin but haven't run setup
    // still get actionable commands and status information.

    // Register /aquaman-status slash command for humans
    api.registerCommand({
      name: 'aquaman-status',
      description: 'Show aquaman credential proxy status and configured services',
      acceptsArgs: false,
      requireAuth: true,
      async handler() {
        const status = getStatus(configuredServices);
        return { text: JSON.stringify(status, null, 2) };
      }
    });

    // Register CLI commands if available
    if (api.registerCli) {
      api.registerCli(
        ({ program }) => {
          const aquamanCmd = program
            .command("aquaman")
            .description("Aquaman: API key protection");

          aquamanCmd
            .command("status")
            .description("Show aquaman proxy status")
            .action(() => {
              const status = getStatus(configuredServices);
              console.log("\nAquaman Status:");
              console.log(`  Proxy binary: ${status.cliInstalled ? "found" : "NOT FOUND"}`);
              console.log(`  Proxy running: ${status.proxyRunning}`);
              console.log(`  Socket path: ${status.socketPath}`);
              console.log(`  Services: ${configuredServices.join(", ")}`);
              if (status.fix) {
                console.log(`\n  Action needed: ${status.fix}`);
              }
              if (status.proxyRunning) {
                console.log("\nEnvironment Variables:");
                for (const service of configuredServices) {
                  const envKey = sentinelEnvName(service);
                  console.log(`  ${envKey}=${process.env[envKey] ?? "(not set)"}`);
                }
              }
            });

          aquamanCmd
            .command("setup")
            .description("Run the setup wizard (stores keys, configures backend)")
            .action(async () => {
              try {
                const exitCode = await execAquamanProxyInteractive(['openclaw', 'setup']);
                if (exitCode !== 0) process.exitCode = exitCode;
              } catch {
                console.log("\n  Run in your terminal:\n    aquaman openclaw setup\n");
              }
            });

          aquamanCmd
            .command("doctor")
            .description("Diagnose issues with actionable fixes")
            .action(async () => {
              try {
                const result = await execAquamanProxyCli(['openclaw', 'doctor']);
                process.stdout.write(result.stdout);
                if (result.stderr) process.stderr.write(result.stderr);
                if (result.exitCode !== 0) process.exitCode = result.exitCode;
              } catch (err: any) {
                console.error(`Failed to run aquaman doctor: ${err.message}`);
                process.exitCode = 1;
              }
            });

          const credsCmd = aquamanCmd
            .command("credentials")
            .description("Credential management");

          credsCmd
            .command("list")
            .description("List stored credentials")
            .action(async () => {
              try {
                const result = await execAquamanProxyCli(['credentials', 'list']);
                process.stdout.write(result.stdout);
                if (result.stderr) process.stderr.write(result.stderr);
              } catch (err: any) {
                console.error(`Failed: ${err.message}`);
              }
            });

          credsCmd
            .command("add <service> [key]")
            .description("Add a credential (secure prompt)")
            .action(async (service: string, key: string = "api_key") => {
              try {
                const exitCode = await execAquamanProxyInteractive(['credentials', 'add', service, key]);
                if (exitCode !== 0) process.exitCode = exitCode;
              } catch {
                console.log(`\n  Run in your terminal:\n    aquaman credentials add ${service} ${key}\n`);
              }
            });

          aquamanCmd
            .command("policy-list")
            .description("List configured request policy rules")
            .action(async () => {
              try {
                const result = await execAquamanProxyCli(['policy', 'list']);
                process.stdout.write(result.stdout);
                if (result.stderr) process.stderr.write(result.stderr);
              } catch (err: any) {
                console.error(`Failed: ${err.message}`);
              }
            });

          aquamanCmd
            .command("audit-tail")
            .description("Show recent audit log entries")
            .action(async () => {
              try {
                const result = await execAquamanProxyCli(['audit', 'tail']);
                process.stdout.write(result.stdout);
                if (result.stderr) process.stderr.write(result.stderr);
              } catch (err: any) {
                console.error(`Failed: ${err.message}`);
              }
            });

          aquamanCmd
            .command("services-list")
            .description("List all configured services")
            .action(async () => {
              try {
                const result = await execAquamanProxyCli(['services', 'list']);
                process.stdout.write(result.stdout);
                if (result.stderr) process.stderr.write(result.stderr);
              } catch (err: any) {
                console.error(`Failed: ${err.message}`);
              }
            });
        },
        { commands: ["aquaman"] }
      );
    }

    registerStatusTool(api, configuredServices);
    if (fullLoad) api.logger.info("Aquaman plugin registered successfully");
  }
};

export default plugin;
