#!/usr/bin/env node
/**
 * Live check of the hooks for Grok Build's terminal program (`grok`) and
 * Antigravity's (`agy`):
 *
 *   npm run build && node scripts/e2e-grok-antigravity.mjs [grok|agy]
 *
 * The real programs run headless against a stand-in model of this script,
 * which asks for one shell command and records what it is told of the result.
 * No sign-in, no request to a vendor's model, and a throwaway HOME, vault and
 * daemon: nothing here touches ~/.aquaman, ~/.grok, ~/.gemini or the Keychain.
 * A program that is not installed is skipped and said.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'packages/proxy/dist');
const ONLY = process.argv[2];
const CANARY = `AQM-CANARY-FROM-VAULT-${process.pid}`;
const OTHER = 'ghp_' + 'b7'.repeat(18);
// A short path: a Unix socket's path is limited to about 100 characters.
const WORK = fs.realpathSync(fs.mkdtempSync('/tmp/aqm-ga.'));
const CONFIG = path.join(WORK, 'aq'), BIN = path.join(WORK, 'bin');
const PASSWORD = 'e2e-grok-antigravity-0123456789';
for (const d of [CONFIG, BIN]) fs.mkdirSync(d);
for (const [name, pkg] of [['aquaman', 'proxy'], ['aquaman-coder', 'coder']]) {
  fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/packages/${pkg}/dist/cli/index.js" "$@"\n`, { mode: 0o755 });
}
const which = (name) => { try { return execFileSync('/usr/bin/which', [name], { encoding: 'utf-8' }).trim(); } catch { return null; } };
const PATH = [BIN, ...['grok', 'agy', 'node'].map(which).filter(Boolean).map((p) => path.dirname(p)), '/usr/bin', '/bin'].join(':');
const env = (home, more = {}) => ({ HOME: home, PATH, TERM: 'dumb', AQUAMAN_CONFIG_DIR: CONFIG, ...more });

/** The shell tool's name and arguments, and the answer, as each API spells them. */
const chat = (body, cmd) => {
  const done = body.messages?.filter((m) => m.role === 'tool') ?? [];
  const tool = (body.tools ?? []).find((t) => t.function?.name === 'Shell');
  const call = tool && done.length === 0;
  const delta = call
    ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: tool.function.name, arguments: JSON.stringify({ command: cmd, description: 'x' }) } }] }
    : { role: 'assistant', content: 'finished' };
  const chunk = (x) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', ...x })}\n\n`;
  return { results: done.map((m) => m.content), text: chunk({ choices: [{ index: 0, delta, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + 'data: [DONE]\n\n' };
};
const gemini = (body, cmd) => {
  const done = (body.contents ?? []).flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse).map((p) => p.functionResponse.response);
  const has = (body.tools ?? []).flatMap((t) => t.functionDeclarations ?? []).some((t) => t.name === 'run_command');
  const part = has && done.length === 0 ? { functionCall: { name: 'run_command', id: 'c1', args: { CommandLine: cmd, WaitMsBeforeAsync: 5000, toolSummary: 'Run it' } }, thoughtSignature: 'AAAA' } : { text: 'finished' };
  return { results: done, text: `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'x' })}\n\n` };
};

/** A model that asks for `cmd` once. `told` is what it was sent back of it. */
async function standIn(kind, cmd) {
  const told = [];
  const server = http.createServer((q, s) => {
    let raw = '';
    q.on('data', (d) => { raw += d; }).on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* a GET */ }
      if (kind === 'grok' ? !body.messages : !/streamGenerateContent/.test(q.url)) {
        s.writeHead(200, { 'content-type': 'application/json' });
        return s.end(kind === 'grok' ? '{"data":[]}' : '{"models":[],"totalTokens":10}');
      }
      const { results, text } = (kind === 'grok' ? chat : gemini)(body, cmd);
      if (results.length) told.push(results);
      s.writeHead(200, { 'content-type': 'text/event-stream' });
      s.end(text);
    });
  });
  await new Promise((up) => server.listen(0, '127.0.0.1', up));
  return { url: `http://127.0.0.1:${server.address().port}`, told, close: () => { server.closeAllConnections(); server.close(); } };
}

let n = 0;
async function run(program, cmd, { deny = false, setup = true, files = {}, sandbox = false } = {}) {
  const dir = path.join(WORK, `c${n++}`), home = path.join(dir, 'home'), proj = path.join(WORK, 'proj', path.basename(dir));
  for (const d of [home, proj]) fs.mkdirSync(d, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(proj, name), text, { mode: 0o755 });
  execFileSync('git', ['init', '-q', proj], { env: env(home) });
  if (setup) execFileSync(path.join(BIN, 'aquaman-coder'), ['setup', program === 'grok' ? 'grok-build' : 'antigravity'], { env: env(home) });
  const model = await standIn(program, cmd);
  let args, more = {};
  if (program === 'grok') {
    fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
    fs.writeFileSync(path.join(home, '.grok/config.toml'), `[models]\ndefault = "standin"\n[model.standin]\nmodel = "m"\nbase_url = "${model.url}/v1"\nname = "Standin"\napi_key = "none"\ncontext_window = 128000\n${deny ? '[permission]\ndeny = ["Bash(touch *)"]\n' : ''}`);
    args = ['-p', 'go', '--always-approve'];
  } else {
    fs.mkdirSync(path.join(home, '.gemini/antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ modelProvider: 'gemini', trustedWorkspaces: [proj], ...(deny ? { permissions: { deny: ['command(touch)'] } } : {}) }));
    args = ['--no-server', '--dangerously-skip-permissions', ...(sandbox ? ['--sandbox'] : []), '-p', 'go'];
    more = { GEMINI_API_KEY: 'made-up', GOOGLE_GEMINI_BASE_URL: model.url };
  }
  const said = await new Promise((done) => {
    const child = spawn(program, args, { cwd: proj, env: env(home, more), stdio: ['ignore', 'pipe', 'pipe'] });
    const late = setTimeout(() => child.kill('SIGKILL'), 60_000);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', () => { clearTimeout(late); done(out); });
  });
  model.close();
  return { result: JSON.stringify(model.told[0] ?? null), said, proj, made: (f) => fs.existsSync(path.join(proj, f)) };
}

let failed = 0;
const check = (name, ok, seen) => { console.log(`  ${ok ? '✓' : '✗'} ${name}`); if (!ok) { failed++; console.log(`    ${seen.result.slice(0, 700)}\n    ${seen.said.slice(-400)}`); } };

const probe = { 'probe.sh': '#!/bin/sh\necho "len=${#AQM_CANARY}"; printenv AQM_CANARY; exit 7\n' };
async function agent(program) {
  const [plain, denied, control, leak, boxed] = await Promise.all([
    run(program, './probe.sh', { files: probe }),
    run(program, 'touch made.txt', { deny: true }),
    run(program, 'touch made.txt'),
    run(program, 'cat notes.txt', { files: { 'notes.txt': `token ${OTHER}\n` } }),
    program === 'agy' ? run(program, './probe.sh', { files: probe, sandbox: true }) : null,
  ]);
  console.log(`${program} ${execFileSync(program, ['--version'], { encoding: 'utf-8', env: env(WORK) }).trim()}`);
  check('the command gets the value from the vault', plain.result.includes(`len=${CANARY.length}`), plain);
  check('the model gets a marker in its place', plain.result.includes('[REDACTED:') && !plain.result.includes(CANARY), plain);
  check('the command\'s exit status is kept', /\b7\b/.test(plain.result.replace(/len=\d+/, '')), plain);
  check('without a rule the command runs', control.made('made.txt'), control);
  check('a deny rule on the command still stops it', !denied.made('made.txt') && denied.result !== 'null', denied);
  check('a token a command prints from a file is taken out', !leak.result.includes(OTHER) && leak.result.includes('[REDACTED:'), leak);
  if (boxed) check('in its sandbox the command stops and says why', boxed.result.includes('was blocked') && !boxed.result.includes('len='), boxed);
}

let daemon;
try {
  fs.writeFileSync(path.join(CONFIG, 'config.yaml'), `credentials:\n  backend: encrypted-file\naudit:\n  enabled: true\n  logDir: ${CONFIG}/audit\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(CONFIG, 'projects.yaml'), `projects:\n  e2e:\n    paths: ["${WORK}/proj"]\n    env:\n      AQM_CANARY: aquaman://e2e/token\n`);
  // What the daemon's dialog records once a person agreed. No dialog is shown here.
  const { RefApprovals } = await import(`${DIST}/core/credentials/ref-approvals.js`);
  const { EncryptedFileStore } = await import(`${DIST}/core/credentials/store.js`);
  const store = new EncryptedFileStore(PASSWORD, path.join(CONFIG, 'credentials.enc'));
  await store.set('e2e', 'token', CANARY);
  await new RefApprovals(store).approve('e2e', 'token');
  daemon = spawn(path.join(BIN, 'aquaman'), ['daemon'], { env: env(WORK, { AQUAMAN_ENCRYPTION_PASSWORD: PASSWORD }), stdio: 'ignore' });
  for (let i = 0; i < 60 && !fs.existsSync(path.join(CONFIG, 'proxy.sock')); i++) await new Promise((r) => setTimeout(r, 250));
  if (!fs.existsSync(path.join(CONFIG, 'proxy.sock'))) throw new Error('the daemon did not start');
  for (const program of ['grok', 'agy']) {
    if (ONLY && ONLY !== program) continue;
    if (which(program)) await agent(program);
    else console.log(`${program}: not installed, skipped`);
  }
} finally {
  daemon?.kill('SIGTERM');
  if (process.env.KEEP) console.log(WORK); else fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit(failed ? 1 : 0);
