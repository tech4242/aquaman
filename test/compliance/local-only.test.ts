/**
 * Conformance: aquaman sends nothing of its own anywhere. What leaves the
 * machine is a request that somebody's app makes to the service it uses.
 *
 * The first rows hold the places in the code that can open a connection to a
 * list. A new one has to be added here, with whom it talks to.
 *
 * NIST SP 800-53 SC-7, AC-4.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const files = (dir: string, ending: RegExp): string[] => fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf-8' })
  .filter((f) => ending.test(f) && !/node_modules|dist\//.test(f)).map((f) => path.join(dir, f));

/** Who is on the other side, for every file that can open a connection. */
const TALKS_TO: Record<string, string> = {
  'packages/proxy/src/daemon.ts': 'the service a request is for',
  'packages/proxy/src/oauth-token-cache.ts': 'the sign-in address of that service',
  'packages/proxy/src/core/credentials/backends/vault.ts': 'the HashiCorp Vault the person configured',
  'packages/proxy/src/cli/index.ts': 'the daemon on its socket, and that Vault during setup',
  'packages/proxy/src/cli/unlock.ts': 'the daemon on its socket',
  'packages/coder/src/broker-client.ts': 'the daemon on its socket',
  'packages/plugin/src/proxy-health.ts': 'the daemon on its socket',
  'packages/plugin/src/http-interceptor.ts': 'the daemon on its socket, for a request of the gateway',
};
const OPENS = /\b(?:https?|http2|transport)\.(?:request|get|connect)\(|(?<![.\w])fetch\(|\borigFetch\b|\b(?:net|tls)\.(?:connect|createConnection)\(|\bdgram\b|\bnew WebSocket\b|\bundici\b.*\brequest\b/;

describe('nothing is sent but the requests of the person\'s own apps', () => {
  it('only the listed files can open a connection', () => {
    const found = ['proxy', 'coder', 'plugin'].flatMap((p) => files(`packages/${p}`, /^(?:src\/.*|index)\.(?:ts|mjs)$/))
      .concat('packages/plugin/secrets-resolver.mjs')
      .filter((f) => fs.readFileSync(path.join(ROOT, f), 'utf-8').split('\n').some((l) => !/^\s*(?:\*|\/\/|\/\*)/.test(l) && OPENS.test(l)));
    expect(found.sort()).toEqual(Object.keys(TALKS_TO).sort());
  });

  it('the Mac app has no code that can open one', () => {
    const swift = files('apps/macos/Sources', /\.swift$/);
    expect(swift.length).toBeGreaterThan(5);
    for (const f of swift) expect(fs.readFileSync(path.join(ROOT, f), 'utf-8'), f).not.toMatch(/URLSession|URLRequest|NWConnection|CFSocket|CFStream|WKWebView|\bsocket\(|import (?:Network|WebKit|CFNetwork)|contentsOf: URL\(string/);
  });

  it('a scan finds keys and tries no connection', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-offline-'));
    try {
      const tried = path.join(dir, 'tried'), hook = path.join(dir, 'hook.cjs');
      // Every connection of Node, fetch included, begins at one of these.
      fs.writeFileSync(hook, `const no = (what) => () => { require('node:fs').appendFileSync(${JSON.stringify(tried)}, what + '\\n'); throw new Error('no connection'); };
        require('node:net').Socket.prototype.connect = no('connect'); require('node:dgram').createSocket = no('udp'); require('node:dns').lookup = no('lookup');`);
      const under = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf-8', env: { ...process.env, NODE_OPTIONS: `--require=${hook}`, HOME: dir, AQUAMAN_CONFIG_DIR: path.join(dir, 'c') } });
      under('-e', `fetch('http://127.0.0.1:59999').catch(() => {})`);
      expect(fs.existsSync(tried), 'the hook sees a fetch').toBe(true);
      fs.rmSync(tried);
      fs.writeFileSync(path.join(dir, '.env'), `OPENAI_API_KEY=${'sk-' + 'proj-' + 'Zq7Lx2Vb9N'.repeat(7)}\n`);
      const r = under(path.join(ROOT, 'packages/proxy/dist/cli/index.js'), 'scan', dir, '--json');
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout).keys).toHaveLength(1);
      expect(fs.existsSync(tried)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
