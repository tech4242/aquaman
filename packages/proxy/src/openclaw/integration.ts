/**
 * OpenClaw on this machine: which version, what that version needs, and
 * starting it. How its requests reach the proxy is a matter of openclaw.json
 * (`aquaman openclaw setup`), never of environment variables.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type { WrapperConfig } from '../core/index.js';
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

function calendarAtLeast(version: string | undefined | null, min: [number, number, number]): boolean {
  const parts = parseCalendarVersion(version);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== min[i]) return parts[i] > min[i];
  }
  return true;
}

/** The first OpenClaw aquaman works with, as the plugin's manifest has it. */
export const OPENCLAW_MIN = '2026.6.5';

/** True for a version known to be older than that. One that cannot be read is taken for a current one. */
export function openclawTooOld(version: string | undefined | null): boolean {
  return parseCalendarVersion(version) !== null && !calendarAtLeast(version, [2026, 6, 5]);
}

/**
 * What `openclaw --version` says, or null when it does not answer.
 * AQUAMAN_OPENCLAW_VERSION is used instead when set.
 */
export function openclawVersion(): string | null {
  if (process.env['AQUAMAN_OPENCLAW_VERSION']) return process.env['AQUAMAN_OPENCLAW_VERSION'];
  try {
    const said = execFileSync('openclaw', ['--version'], { stdio: 'pipe', encoding: 'utf-8', timeout: 20_000, env: helperEnv(process.env, 'openclaw') });
    return said.trim().split('\n').pop()!.trim() || null;
  } catch { return null; }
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
  return parseCalendarVersion(version) === null || calendarAtLeast(version, [2026, 8, 1]);
}

/**
 * How OpenClaw is told to install aquaman's plugin: ClawHub, with the owner.
 * ClawHub does not find the package by its name alone. From here it lands in
 * `extensions/`, where setup and doctor look for it, on every version it was
 * run on (2026.7.33 and 2026.12.23); an npm install lands elsewhere.
 */
export const OPENCLAW_PLUGIN = 'clawhub:@tech4242/aquaman-plugin';

/**
 * OpenClaw >= 2026.8.1 gates third-party plugin install/enable on capability
 * consent (#130168/#131301/#134183): non-interactively that's
 * `--accept-capabilities`, and npm/local sources also need `--force`
 * (#102197). A `clawhub:` source needs only the consent flag, which earlier
 * versions reject as unknown.
 */
export function pluginInstallNeedsCapabilityConsent(version: string | undefined | null): boolean {
  return parseCalendarVersion(version) === null || calendarAtLeast(version, [2026, 8, 1]);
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

  constructor(config: WrapperConfig) {
    this.config = config;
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
   * Launch OpenClaw in the person's own environment
   */
  async launchOpenClaw(options: LaunchOptions = {}): Promise<ChildProcess> {
    const info = await this.detectOpenClaw();

    if (!info.installed) {
      throw new Error(
        'OpenClaw not found. Install it with: npm install -g openclaw\n' +
        'Or specify the path in config: openclaw.binaryPath'
      );
    }

    const binaryPath = this.config.openclaw.binaryPath || 'openclaw';
    const args = options.args || [];

    const proc = spawn(binaryPath, args, {
      cwd: options.cwd || process.cwd(),
      env: process.env,
      stdio: options.inheritStdio ? 'inherit' : ['inherit', 'inherit', 'inherit']
    });

    return proc;
  }
}

export function createOpenClawIntegration(config: WrapperConfig): OpenClawIntegration {
  return new OpenClawIntegration(config);
}
