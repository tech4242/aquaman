/**
 * Aquaman OpenClaw Plugin
 *
 * Credential isolation for OpenClaw.
 * Credentials never enter the agent process - they're managed by a separate proxy.
 *
 * On a real gateway load it starts the aquaman proxy and redirects requests
 * that code in the gateway sends with the global `fetch` to a configured
 * service's host. Model and Telegram traffic does not pass through here: it is
 * routed by openclaw.json, which `aquaman openclaw setup` has OpenClaw write.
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

/** Where aquaman keeps its files, as the proxy this plugin starts has it. */
function getDefaultSocketPath(): string {
  return path.join(process.env.AQUAMAN_CONFIG_DIR || path.join(os.homedir(), '.aquaman'), 'proxy.sock');
}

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
 * Redirect what code in the gateway sends with the global `fetch` to a
 * configured service's host. OpenClaw's model transport and its channels build
 * their own HTTP clients and are not seen here.
 */
function activateHttpInterceptor(log: OpenClawPluginApi["logger"]): void {
  if (!socketPath) {
    log.error("Cannot activate HTTP interceptor: no socket path");
    return;
  }

  // The proxy's own map, so services from services.yaml are in it.
  const sourceMap = dynamicHostMap ?? new Map<string, string>();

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

/** OpenClaw's config, or null when it is not there or is not standard JSON. */
function readOpenClawConfig(): any {
  const stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  try {
    return JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH || path.join(stateDir, "openclaw.json"), "utf-8"));
  } catch {
    return null;
  }
}

/** The configured model providers whose requests openclaw.json sends to the proxy, and the ones it sends to their vendor. */
function modelRouting(services: string[]): { routed: string[]; notRouted: string[] } {
  const providers = readOpenClawConfig()?.models?.providers ?? {};
  const routed: string[] = [];
  const notRouted: string[] = [];
  for (const service of services.filter((s) => s === "anthropic" || s === "openai")) {
    const baseUrl = providers[service]?.baseUrl;
    if (typeof baseUrl === "string" && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(baseUrl)) routed.push(service);
    // Another address is the person's own choice, and nothing to report.
    else if (typeof baseUrl !== "string" || baseUrl.startsWith("http://aquaman.local/")) notRouted.push(service);
  }
  return { routed, notRouted };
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
    modelTraffic: modelRouting(services),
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
    const pluginCfg = api.pluginConfig as { services?: string[] } | undefined;
    configuredServices = pluginCfg?.services ?? ["anthropic", "openai"];

    if (fullLoad) {
      const { routed, notRouted } = modelRouting(configuredServices);
      if (routed.length > 0) api.logger.info(`Model traffic for ${routed.join(", ")} is routed through the proxy by openclaw.json`);
      if (notRouted.length > 0) api.logger.warn(`Model traffic for ${notRouted.join(", ")} is not routed through the proxy. Run: aquaman openclaw setup`);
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
    } else {
      if (fullLoad) {
        api.logger.info("aquaman proxy found, will start proxy on gateway start");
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
                `Update both: npm install -g aquaman-proxy && openclaw plugins install clawhub:@tech4242/aquaman-plugin`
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
              dynamicHostMap = await loadHostMap(defaultSock);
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
            .action(async () => {
              // This command is a process of its own, so what runs is asked for and not known.
              const status = getStatus(configuredServices);
              const running = await isProxyRunning(status.socketPath);
              console.log("\nAquaman Status:");
              console.log(`  Proxy binary: ${status.cliInstalled ? "found" : "NOT FOUND"}`);
              console.log(`  Proxy running: ${running ? "yes" : "no (it starts with the gateway)"}`);
              console.log(`  Socket path: ${status.socketPath}`);
              console.log(`  Services: ${configuredServices.join(", ")}`);
              if (status.fix && !status.cliInstalled) {
                console.log(`\n  Action needed: ${status.fix}`);
              }
              for (const service of status.modelTraffic.notRouted) {
                console.log(`  ${service}: not routed through the proxy. Run: aquaman openclaw setup`);
              }
            });

          // Each of these runs the aquaman program: with the terminal attached
          // where it asks for something, else with its output passed on.
          const ask = async (args: string[]) => {
            try {
              const code = await execAquamanProxyInteractive(args);
              if (code !== 0) process.exitCode = code;
            } catch {
              console.log(`\n  Run in your terminal:\n    aquaman ${args.join(" ")}\n`);
              process.exitCode = 1;
            }
          };
          const show = (...args: string[]) => async () => {
            try {
              const result = await execAquamanProxyCli(args);
              process.stdout.write(result.stdout);
              if (result.stderr) process.stderr.write(result.stderr);
              if (result.exitCode !== 0) process.exitCode = result.exitCode;
            } catch (err: any) {
              console.error(`Failed to run aquaman ${args.join(" ")}: ${err.message}`);
              process.exitCode = 1;
            }
          };

          aquamanCmd.command("setup").description("Run the setup wizard (stores keys, configures backend)").action(() => ask(["openclaw", "setup"]));
          aquamanCmd.command("doctor").description("Diagnose issues with actionable fixes").action(show("openclaw", "doctor"));
          const credsCmd = aquamanCmd.command("credentials").description("Credential management");
          credsCmd.command("list").description("List stored credentials").action(show("credentials", "list"));
          credsCmd.command("add <service> [key]").description("Add a credential (secure prompt)")
            .action((service: string, key: string = "api_key") => ask(["credentials", "add", service, key]));
          aquamanCmd.command("policy-list").description("List configured request policy rules").action(show("policy", "list"));
          aquamanCmd.command("audit-tail").description("Show recent audit log entries").action(show("audit", "tail"));
          aquamanCmd.command("services-list").description("List all configured services").action(show("services", "list"));
        },
        { commands: ["aquaman"] }
      );
    }

    registerStatusTool(api, configuredServices);
    if (fullLoad) api.logger.info("Aquaman plugin registered successfully");
  }
};

export default plugin;
