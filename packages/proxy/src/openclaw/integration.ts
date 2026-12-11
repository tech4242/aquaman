/**
 * OpenClaw integration - manages configuration and launching
 *
 * This module provides:
 * - Detection of OpenClaw installation
 * - Configuration of environment variables for proxy integration
 * - Launching OpenClaw with the correct configuration
 */

import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateOpenClawEnv, writeEnvFile, appendToShellRc, formatEnvForDisplay } from './env-writer.js';
import type { WrapperConfig, ServiceConfig } from '../core/index.js';
import { helperEnv } from '../core/credentials/vault-cli.js';

export interface OpenClawInfo {
  installed: boolean;
  version?: string;
  path?: string;
}

export interface LaunchOptions {
  args?: string[];
  cwd?: string;
  inheritStdio?: boolean;
}

/** Parse an OpenClaw calendar version string (e.g. "2026.6.6") into a tuple. */
export function parseCalendarVersion(
  version: string | undefined | null
): [number, number, number] | null {
  if (!version) return null;
  // Length guard: the unanchored match below backtracks quadratically on long
  // digit runs, and no real version string comes anywhere near this bound.
  if (version.length > 64) return null;
  const m = version.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * OpenClaw >= 2026.6.5 stores provider auth profiles in each agent's
 * `openclaw-agent.sqlite` and removed the runtime read path for
 * `auth-profiles.json` (openclaw/openclaw#89102). A placeholder written to the
 * JSON file at plugin load is therefore no longer picked up at request time —
 * it must be imported into SQLite once via `openclaw doctor --fix`.
 *
 * Returns true when the given version is at or past that boundary. Unknown /
 * unparseable versions return false (assume the legacy JSON path still works).
 */
export function authProfilesAreSqliteOnly(version: string | undefined | null): boolean {
  const parts = parseCalendarVersion(version);
  if (!parts) return false;
  const [y, m, d] = parts;
  if (y !== 2026) return y > 2026;
  if (m !== 6) return m > 6;
  return d >= 5;
}

function calendarAtLeast(version: string | undefined | null, min: [number, number, number]): boolean {
  const parts = parseCalendarVersion(version);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== min[i]) return parts[i] > min[i];
  }
  return true;
}

/**
 * OpenClaw >= 2026.8.1 (the "OpenClaw 2.0" line) finished the SQLite-only
 * auth-profile move (openclaw/openclaw#114033): a legacy `auth-profiles.json`
 * beside the SQLite store now BLOCKS those providers with
 * AUTH_PROFILE_MIGRATION_REQUIRED ("requires legacy credential migration; run
 * openclaw doctor --fix") instead of being ignored. Verified on 2026.9.1; on
 * 2026.7.33 the file is still just ignored.
 */
export function legacyAuthProfilesBlockProviders(version: string | undefined | null): boolean {
  return calendarAtLeast(version, [2026, 8, 1]);
}

/**
 * OpenClaw >= 2026.8.1 gates third-party plugin install/enable on capability
 * consent (#130168/#131301/#134183): non-interactively that's
 * `--accept-capabilities`, and npm/local sources also need `--force`
 * (#102197). A `clawhub:` source needs only the consent flag. 2026.7.33
 * accepts a bare `openclaw plugins install aquaman-plugin` (and rejects the
 * unknown flags), so this gates which command setup runs.
 */
export function pluginInstallNeedsCapabilityConsent(version: string | undefined | null): boolean {
  return calendarAtLeast(version, [2026, 8, 1]);
}

/**
 * OpenClaw 2026.11+ makes `openclaw plugins doctor` exit 1, and warns at load,
 * for a non-bundled plugin whose install provenance it cannot verify. Verified
 * live on 2026.11.3 with the published 0.17.0 plugin: a `clawhub:` install and
 * a plain copy into `extensions/` are both reported ("OpenClaw can't verify
 * where this plugin came from", trust reason `provenance-invalid` /
 * `record-missing`); an `npm:` install is classed `third-party-npm` and passes.
 * The plugin loads and registers its tool in every case. 2026.9.37 computes the
 * same trust reason but does not fail doctor on it.
 */
export function pluginProvenanceIsReported(version: string | undefined | null): boolean {
  return calendarAtLeast(version, [2026, 11, 0]);
}

export class OpenClawIntegration {
  private config: WrapperConfig;
  private services: ServiceConfig[];

  constructor(config: WrapperConfig, services: ServiceConfig[]) {
    this.config = config;
    this.services = services;
  }

  /**
   * Detect if OpenClaw is installed and get version info
   */
  async detectOpenClaw(): Promise<OpenClawInfo> {
    const binaryPath = this.config.openclaw.binaryPath || 'openclaw';

    return new Promise((resolve) => {
      const proc = spawn(binaryPath, ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: helperEnv(process.env, 'openclaw'),
      });

      let stdout = '';

      proc.stdout?.on('data', (data) => {
        stdout += data.toString();
      });

      proc.on('error', () => {
        resolve({ installed: false });
      });

      proc.on('close', (code) => {
        if (code === 0 && stdout) {
          // Parse version from output (e.g., "openclaw 1.2.3")
          const match = stdout.match(/openclaw\s+(\d+\.\d+\.\d+)/i);
          resolve({
            installed: true,
            version: match ? match[1] : stdout.trim(),
            path: binaryPath
          });
        } else {
          resolve({ installed: false });
        }
      });
    });
  }

  /**
   * Configure environment variables for OpenClaw.
   * Uses sentinel hostname (aquaman.local) — the plugin's HTTP interceptor
   * routes these through the UDS proxy.
   */
  async configureOpenClaw(): Promise<Record<string, string>> {
    return generateOpenClawEnv({ services: this.services });
  }

  /**
   * Write configuration according to the configured method
   */
  async writeConfiguration(env: Record<string, string>): Promise<string> {
    switch (this.config.openclaw.configMethod) {
      case 'dotenv': {
        const envPath = path.join(process.cwd(), '.env.aquaman');
        writeEnvFile(env, envPath);
        return envPath;
      }

      case 'shell-rc': {
        return appendToShellRc(env);
      }

      case 'env':
      default:
        // Return formatted string for display/export
        return formatEnvForDisplay(env);
    }
  }

  /**
   * Launch OpenClaw with the configured environment
   */
  async launchOpenClaw(options: LaunchOptions = {}): Promise<ChildProcess> {
    const info = await this.detectOpenClaw();

    if (!info.installed) {
      throw new Error(
        'OpenClaw not found. Install it with: npm install -g openclaw\n' +
        'Or specify the path in config: openclaw.binaryPath'
      );
    }

    const env = await this.configureOpenClaw();

    const binaryPath = this.config.openclaw.binaryPath || 'openclaw';
    const args = options.args || [];

    const proc = spawn(binaryPath, args, {
      cwd: options.cwd || process.cwd(),
      env: { ...process.env, ...env },
      stdio: options.inheritStdio ? 'inherit' : ['inherit', 'inherit', 'inherit']
    });

    return proc;
  }

  /**
   * Get environment variables for display (dry-run mode)
   */
  async getEnvForDisplay(): Promise<string> {
    const env = await this.configureOpenClaw();
    return formatEnvForDisplay(env);
  }
}

export function createOpenClawIntegration(
  config: WrapperConfig,
  services: ServiceConfig[]
): OpenClawIntegration {
  return new OpenClawIntegration(config, services);
}
