/**
 * Proxy process lifecycle manager
 *
 * Spawns and manages the aquaman proxy daemon as a separate process
 * for maximum credential isolation. Communicates via Unix domain socket.
 */

import { spawn, type ChildProcess } from 'node:child_process';

/**
 * What the proxy gets of the gateway's environment: a list, because the
 * gateway may hold keys that are none of the proxy's business. On it are the
 * process basics, what the vault tools need to reach their vault (the session
 * bus of a Linux keyring, a proxy, a company's certificates) and the settings
 * under aquaman's and the vault tools' own prefixes. A variable that makes a
 * process load code is not on it.
 */
const PROXY_ENV_NAMES = new Set<string>([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ', 'LANG', 'LANGUAGE', 'NODE_ENV',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', '__CF_USER_TEXT_ENCODING',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  // Which OpenClaw this is, and whether its config may be changed: `openclaw aquaman setup` works on that one.
  'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_CONFIG_READONLY', 'OPENCLAW_NIX_MODE',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
]);

const PROXY_ENV_PREFIXES = ['AQUAMAN_', 'VAULT_', 'BW_', 'BITWARDENCLI_', 'OP_', 'KEEPER_', 'KSM_', 'LC_', 'XDG_'];

export function pickProxyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      PROXY_ENV_NAMES.has(key) ||
      PROXY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      out[key] = value;
    }
  }
  return out;
}
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Find the aquaman proxy binary.
 *
 * Search order:
 * 1. Plugin's own node_modules/.bin/aquaman (bundled dep — version-matched)
 * 2. PATH (global install via npm install -g aquaman-proxy)
 */
export function findAquamanProxyBinary(): string | null {
  // 1. Resolve from this file's location → plugin package root → node_modules/.bin/
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(thisDir, '..');
  const localBin = path.join(pluginRoot, 'node_modules', '.bin', 'aquaman');
  if (fs.existsSync(localBin)) {
    return localBin;
  }

  // 2. Search PATH
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter);
  for (const dir of dirs) {
    const candidate = path.join(dir, 'aquaman');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not found in this dir
    }
  }

  return null;
}

/**
 * Execute an aquaman proxy CLI command (non-interactive).
 * Captures stdout/stderr and returns them.
 */
export function execAquamanProxyCli(
  args: string[],
  options?: { timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const binary = findAquamanProxyBinary();
    if (!binary) {
      reject(new Error('aquaman proxy binary not found. Install with: npm install -g aquaman-proxy'));
      return;
    }

    const proc = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: pickProxyEnv(),
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
    proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });

    proc.on('error', reject);
    proc.on('close', (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });

    const timeout = options?.timeoutMs ?? 30_000;
    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      reject(new Error(`aquaman CLI timed out after ${timeout}ms`));
    }, timeout);

    proc.on('close', () => clearTimeout(timer));
  });
}

/**
 * Execute an aquaman proxy CLI command interactively (stdio: inherit).
 * Used for commands that need TTY input (setup, credentials add).
 */
export function execAquamanProxyInteractive(
  args: string[],
): Promise<number> {
  return new Promise((resolve, reject) => {
    const binary = findAquamanProxyBinary();
    if (!binary) {
      reject(new Error('aquaman proxy binary not found. Install with: npm install -g aquaman-proxy'));
      return;
    }

    const proc = spawn(binary, args, {
      stdio: 'inherit',
      env: pickProxyEnv(),
    });

    proc.on('error', reject);
    proc.on('close', (code) => resolve(code ?? 1));
  });
}

export interface ProxyConnectionInfo {
  ready: boolean;
  socketPath: string;
  services: string[];
  backend: string;
  hostMap?: Record<string, string>;
}

export interface ProxyManagerOptions {
  onReady?: (info: ProxyConnectionInfo) => void;
  onError?: (error: Error) => void;
  onExit?: (code: number | null) => void;
}

export class ProxyManager {
  private process: ChildProcess | null = null;
  private options: ProxyManagerOptions;
  private connectionInfo: ProxyConnectionInfo | null = null;
  private starting = false;
  private startPromise: Promise<ProxyConnectionInfo> | null = null;

  constructor(options: ProxyManagerOptions) {
    this.options = options;
  }

  /**
   * Start the proxy process
   */
  async start(): Promise<ProxyConnectionInfo> {
    if (this.process && this.connectionInfo) {
      return this.connectionInfo;
    }

    if (this.starting && this.startPromise) {
      return this.startPromise;
    }

    this.starting = true;
    this.startPromise = this.doStart();

    try {
      const result = await this.startPromise;
      return result;
    } finally {
      this.starting = false;
      this.startPromise = null;
    }
  }

  private async doStart(): Promise<ProxyConnectionInfo> {
    return new Promise((resolve, reject) => {
      // Find aquaman binary
      const binaryPath = this.findBinary();

      if (!binaryPath) {
        const error = new Error(
          'aquaman proxy binary not found. Install with: npm install -g aquaman-proxy'
        );
        this.options.onError?.(error);
        reject(error);
        return;
      }

      // Build arguments — UDS is the default, no --port needed.
      // v0.12.0+ moved this command under the `openclaw` namespace.
      const args = ['openclaw', 'plugin-mode'];

      this.process = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: pickProxyEnv() });

      let stdout = '';
      let stderr = '';

      this.process.stdout?.on('data', (data) => {
        // Read only up to the ready line. What the proxy prints afterwards is
        // not kept: the gateway may run for months.
        if (this.connectionInfo) return;
        stdout += data.toString();

        // The ready line is not the first line: the proxy logs where it listens
        // before it. Every complete line is looked at.
        if (!this.connectionInfo) {
          const lines = stdout.split('\n');
          lines.pop(); // trailing partial line (or '') — wait for its newline
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('{')) continue;
            try {
              const info = JSON.parse(trimmed) as ProxyConnectionInfo;
              if (info.ready) {
                clearTimeout(tooLong);
                this.connectionInfo = info;
                this.options.onReady?.(info);
                resolve(info);
                break;
              }
            } catch {
              // Not the connection-info line
            }
          }
        }
      });

      this.process.stderr?.on('data', (data) => {
        if (!this.connectionInfo) stderr += data.toString();
        console.error('[aquaman-proxy]', data.toString().trim());
      });

      this.process.on('error', (error) => {
        clearTimeout(tooLong);
        this.options.onError?.(error);
        reject(error);
      });

      this.process.on('exit', (code) => {
        clearTimeout(tooLong);
        this.process = null;
        this.connectionInfo = null;
        this.options.onExit?.(code);

        if (!this.connectionInfo) {
          const stderrText = stderr || stdout;
          const error = new Error(`Proxy exited with code ${code}: ${stderrText}`);
          reject(error);
        }
      });

      // Cleared once this start has ended: a proxy that is started again within
      // these 10 seconds is not to be stopped by the timer of the one before.
      const tooLong = setTimeout(() => {
        if (!this.connectionInfo) {
          const error = new Error('Proxy startup timeout');
          this.stop();
          reject(error);
        }
      }, 10000);
    });
  }

  /**
   * Stop the proxy process
   */
  async stop(): Promise<void> {
    if (!this.process) {
      return;
    }

    // A child that never started (spawn failed) or has already gone emits no
    // further 'exit' event, so there is nothing to wait for.
    const current = this.process;
    if (current.pid === undefined || current.exitCode !== null || current.signalCode !== null) {
      this.process = null;
      this.connectionInfo = null;
      return;
    }

    return new Promise((resolve) => {
      const proc = current;

      const timeout = setTimeout(() => {
        proc.kill('SIGKILL');
      }, 5000);

      proc.on('exit', () => {
        clearTimeout(timeout);
        this.process = null;
        this.connectionInfo = null;
        resolve();
      });

      proc.kill('SIGTERM');
    });
  }

  /**
   * Check if proxy is running
   */
  isRunning(): boolean {
    return this.process !== null && this.connectionInfo !== null;
  }

  /**
   * Get connection info
   */
  getConnectionInfo(): ProxyConnectionInfo | null {
    return this.connectionInfo;
  }

  /**
   * Get socket path
   */
  getSocketPath(): string | null {
    return this.connectionInfo?.socketPath || null;
  }

  /**
   * Find the aquaman proxy binary
   */
  private findBinary(): string | null {
    return findAquamanProxyBinary();
  }
}

export function createProxyManager(options: ProxyManagerOptions): ProxyManager {
  return new ProxyManager(options);
}
