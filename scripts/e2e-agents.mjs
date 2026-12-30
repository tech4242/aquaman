#!/usr/bin/env node
/**
 * Live check of the hooks with the real terminal programs of the coding
 * agents: Claude Code, Codex, Grok Build, Antigravity and Copilot CLI.
 *
 *   npm run build && node scripts/e2e-agents.mjs [claude|codex|grok|agy|copilot ...]
 *
 * They run headless against a stand-in model of this script, which asks for
 * one tool call and records what it is told of the result. No sign-in, no
 * request to a vendor's model, and a throwaway HOME, vault and daemon: nothing
 * here touches ~/.aquaman, an agent's own settings or the Keychain. A program
 * that is not installed is skipped and said.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'packages/proxy/dist');
const ONLY = process.argv.slice(2);
const CANARY = `AQM-CANARY-FROM-VAULT-${process.pid}`;
const OTHER = 'ghp_' + 'b7'.repeat(18);
// A short path: a Unix socket's path is limited to about 100 characters.
const WORK = fs.realpathSync(fs.mkdtempSync('/tmp/aqm-ag.'));
const CONFIG = path.join(WORK, 'aq'), BIN = path.join(WORK, 'bin');
const PASSWORD = 'e2e-agents-0123456789';
for (const d of [CONFIG, BIN]) fs.mkdirSync(d);
for (const [name, pkg] of [['aquaman', 'proxy'], ['aquaman-coder', 'coder']]) {
  fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/packages/${pkg}/dist/cli/index.js" "$@"\n`, { mode: 0o755 });
}
const which = (name) => { try { return execFileSync('/usr/bin/which', [name], { encoding: 'utf-8' }).trim(); } catch { return null; } };
const PATH = [BIN, ...['claude', 'codex', 'grok', 'agy', 'copilot', 'node'].map(which).filter(Boolean).map((p) => path.dirname(p)), '/usr/bin', '/bin'].join(':');
const env = (home, more = {}) => ({ HOME: home, PATH, TERM: 'dumb', AQUAMAN_CONFIG_DIR: CONFIG, ...more });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

// ---- what each program is and how its API speaks ----

const sse = (events) => events.map((e) => `${e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('');
/** One answer in the form of a chat completion. */
const chat = (delta, call) => {
  const chunk = (x) => ({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', ...x });
  return sse([chunk({ choices: [{ index: 0, delta, finish_reason: null }] }), chunk({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })]) + 'data: [DONE]\n\n';
};

/**
 * `turn(body, ask)`: null for a request that is not the conversation, else
 * what was sent back of the tool call and the text of the next answer.
 * `prepare` writes the program's own settings and returns how to start it.
 * `ask` is the tool call: a shell command, or `{ tool, input }`.
 */
const PROGRAMS = {
  claude: {
    agent: 'claude-code',
    other: '{"input_tokens":10}',
    turn: (body, ask) => {
      if (!body.messages || !body.tools?.some((t) => t.name === 'Bash')) return body.messages && body.stream ? { results: [], text: PROGRAMS.claude.answer() } : null;
      const results = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result');
      const call = results.length === 0 && ask;
      return { results, text: PROGRAMS.claude.answer(call && { name: ask.tool ?? 'Bash', input: ask.input ?? { command: ask, description: 'x' } }) };
    },
    answer: (call) => sse([
      { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: call ? { type: 'tool_use', id: 'toolu_1', name: call.name, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'finished' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]),
    prepare: ({ home, url, deny }) => {
      const file = path.join(home, '.claude/settings.json');
      if (deny) write(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf-8')), permissions: { deny: ['Bash(touch *)'] } }));
      return { args: ['-p', 'go', '--dangerously-skip-permissions'], env: { ANTHROPIC_API_KEY: 'made-up', ANTHROPIC_BASE_URL: url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } };
    },
  },
  codex: {
    agent: 'codex',
    other: '{"models":[],"data":[]}',
    turn: (body, cmd) => {
      if (!body.input) return null;
      const results = body.input.filter((i) => /_output$/.test(i.type)).map((i) => i.output);
      const exec = (body.tools ?? []).some((t) => t.name === 'exec_command');
      const item = results.length > 0
        ? { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'finished' }] }
        : { type: 'function_call', id: 'f1', call_id: 'c1', name: exec ? 'exec_command' : 'shell_command', arguments: JSON.stringify({ [exec ? 'cmd' : 'command']: cmd }) };
      const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: null, output_tokens_details: null };
      return { results, text: sse([{ type: 'response.created', response: { id: 'r' } }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'r', usage } }]) };
    },
    prepare: ({ home, url, deny, sandbox }) => {
      write(path.join(home, '.codex/config.toml'), `model = "m"\nmodel_provider = "s"\napproval_policy = "never"\n${sandbox ? '' : 'sandbox_mode = "danger-full-access"\n'}[model_providers.s]\nname = "s"\nbase_url = "${url}/v1"\nwire_api = "responses"\n`);
      if (deny) write(path.join(home, '.codex/rules/default.rules'), 'prefix_rule(pattern=["touch"], decision="forbidden")\n');
      // Trust is given in the interactive program; this runs the hooks for one call without it.
      return { args: ['exec', '--dangerously-bypass-hook-trust', '--skip-git-repo-check', ...(sandbox ? ['--sandbox', 'workspace-write'] : []), 'go'] };
    },
  },
  grok: {
    agent: 'grok-build',
    other: '{"data":[]}',
    turn: (body, cmd) => {
      if (!body.messages) return null;
      const results = body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
      const call = results.length === 0 && (body.tools ?? []).some((t) => t.function?.name === 'Shell');
      const delta = call
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Shell', arguments: JSON.stringify({ command: cmd, description: 'x' }) } }] }
        : { role: 'assistant', content: 'finished' };
      return { results, text: chat(delta, call) };
    },
    prepare: ({ home, url, deny }) => {
      write(path.join(home, '.grok/config.toml'), `[models]\ndefault = "standin"\n[model.standin]\nmodel = "m"\nbase_url = "${url}/v1"\nname = "Standin"\napi_key = "none"\ncontext_window = 128000\n${deny ? '[permission]\ndeny = ["Bash(touch *)"]\n' : ''}`);
      return { args: ['-p', 'go', '--always-approve'] };
    },
  },
  agy: {
    agent: 'antigravity',
    other: '{"models":[],"totalTokens":10}',
    turn: (body, cmd, url) => {
      if (!/streamGenerateContent/.test(url)) return null;
      const results = (body.contents ?? []).flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse).map((p) => p.functionResponse.response);
      const has = (body.tools ?? []).flatMap((t) => t.functionDeclarations ?? []).some((t) => t.name === 'run_command');
      const part = has && results.length === 0 ? { functionCall: { name: 'run_command', id: 'c1', args: { CommandLine: cmd, WaitMsBeforeAsync: 5000, toolSummary: 'Run it' } }, thoughtSignature: 'AAAA' } : { text: 'finished' };
      return { results, text: sse([{ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'x' }]) };
    },
    prepare: ({ home, proj, url, deny, sandbox }) => {
      write(path.join(home, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ modelProvider: 'gemini', trustedWorkspaces: [proj], ...(deny ? { permissions: { deny: ['command(touch)'] } } : {}) }));
      return { args: ['--no-server', '--dangerously-skip-permissions', ...(sandbox ? ['--sandbox'] : []), '-p', 'go'], env: { GEMINI_API_KEY: 'made-up', GOOGLE_GEMINI_BASE_URL: url } };
    },
  },
  copilot: {
    agent: 'copilot',
    other: '{"data":[]}',
    turn: (body, cmd) => {
      if (!body.messages) return null;
      const results = body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
      const call = results.length === 0 && (body.tools ?? []).some((t) => t.function?.name === 'bash');
      const delta = call
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: cmd, description: 'x' }) } }] }
        : { role: 'assistant', content: 'finished' };
      return { results, text: chat(delta, call) };
    },
    prepare: ({ url, deny, sandbox }) => ({
      args: ['-p', 'go', '--allow-all-tools', ...(deny ? ['--deny-tool', 'shell(touch)'] : []), ...(sandbox ? ['--sandbox'] : [])],
      env: { COPILOT_PROVIDER_BASE_URL: `${url}/v1`, COPILOT_PROVIDER_API_KEY: 'made-up', COPILOT_MODEL: 'm', COPILOT_OFFLINE: 'true' },
    }),
  },
};

// ---- one run ----

/** A model that asks for one tool call. `told` is what it was sent back of it, `asked` every request. */
async function standIn(program, ask) {
  const told = [], asked = [];
  const server = http.createServer((q, s) => {
    const parts = [];
    q.on('data', (d) => { parts.push(d); }).on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(parts).toString()); } catch { /* a GET */ }
      const turn = program.turn(body, ask, q.url);
      if (!turn) { s.writeHead(200, { 'content-type': 'application/json' }); return s.end(program.other); }
      asked.push(body);
      if (turn.results.length) told.push(turn.results);
      s.writeHead(200, { 'content-type': 'text/event-stream' });
      s.end(turn.text);
    });
  });
  await new Promise((up) => server.listen(0, '127.0.0.1', up));
  return { url: `http://127.0.0.1:${server.address().port}`, told, asked, close: () => { server.closeAllConnections(); server.close(); } };
}

let n = 0;
async function run(name, ask, { deny = false, files = {}, sandbox = false, init = false, project = 'proj' } = {}) {
  const program = PROGRAMS[name];
  const id = `c${n++}`, home = path.join(WORK, id), proj = path.join(WORK, project, id);
  for (const d of [home, proj]) fs.mkdirSync(d, { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(proj, file), text, { mode: 0o755 });
  execFileSync('git', ['init', '-q', proj], { env: env(home) });
  execFileSync(path.join(BIN, 'aquaman-coder'), init ? ['init', '--agent', program.agent] : ['setup', program.agent], { env: env(home), cwd: proj });
  const model = await standIn(program, typeof ask === 'function' ? ask(proj) : ask);
  const start = program.prepare({ home, proj, url: model.url, deny, sandbox });
  const said = await new Promise((done) => {
    const child = spawn(name, start.args, { cwd: proj, env: env(home, start.env), stdio: ['ignore', 'pipe', 'pipe'] });
    const late = setTimeout(() => child.kill('SIGKILL'), 60_000);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', () => { clearTimeout(late); done(out); });
  });
  model.close();
  return { result: JSON.stringify(model.told[0] ?? null), all: JSON.stringify(model.asked), said, proj, made: (f) => fs.existsSync(path.join(proj, f)) };
}

// ---- what has to hold ----

let failed = 0;
const probe = { 'probe.sh': '#!/bin/sh\necho "len=${#AQM_CANARY}"; printenv AQM_CANARY; exit 7\n' };
/** In quotes, so that a rule has to see the command and not only its first word in the text. */
const TOUCH = `echo "it's" && touch made.txt`;

/** Some of this holds for every agent, and some only where the program can do it. */
async function agent(name) {
  const lines = [];
  const check = (what, ok, seen) => { lines.push(`  ${ok ? '✓' : '✗'} ${what}`); if (!ok) { failed++; lines.push(`    ${seen.result.slice(0, 700)}\n    ${seen.all.match(/.{0,80}\[REDACTED:.{0,80}/)?.[0] ?? ''}\n    ${seen.said.slice(-400)}`); } };
  const claude = name === 'claude';
  const [plain, denied, control, leak, own, ownControl, none, boxed, monitor, notes, pdf] = await Promise.all([
    run(name, './probe.sh', { files: probe }),
    run(name, TOUCH, { deny: true }),
    run(name, TOUCH),
    run(name, 'cat notes.txt', { files: { 'notes.txt': `token ${OTHER}\n` } }),
    run(name, 'aquaman-coder exec -- touch made.txt', { deny: true }),
    run(name, 'aquaman-coder exec -- touch made.txt'),
    run(name, './probe.sh', { files: probe, project: 'waits' }),
    ['agy', 'codex', 'copilot'].includes(name) ? run(name, './probe.sh', { files: probe, sandbox: true }) : null,
    claude ? run(name, { tool: 'Monitor', input: { command: './probe.sh > seen.txt', description: 'x', timeout_ms: 5000, persistent: false } }, { files: probe }) : null,
    claude ? run(name, null, { files: { 'AGENTS.md': '# Rules\nTHE-PERSONS-OWN-RULES\n' }, init: true, project: 'own' }) : null,
    claude ? run(name, (proj) => ({ tool: 'Read', input: { file_path: path.join(proj, 'a.pdf') } }), { files: { 'a.pdf': bigPdf() } }) : null,
  ]);
  check('the command gets the value from the vault', plain.result.includes(`len=${CANARY.length}`), plain);
  check('the model gets a marker in its place', plain.result.includes('[REDACTED:') && !plain.result.includes(CANARY), plain);
  check('the command\'s exit status is kept', /\b7\b/.test(plain.result.replace(/len=\d+/, '')), plain);
  check('without a rule the command runs', control.made('made.txt'), control);
  check('a deny rule on the command still stops it', !denied.made('made.txt') && denied.result !== 'null', denied);
  check('a token a command prints from a file is taken out', !leak.result.includes(OTHER) && leak.result.includes('[REDACTED:'), leak);
  check('a deny rule also stops it behind a wrapper the agent wrote itself', !own.made('made.txt') && own.result !== 'null', own);
  check('without a rule that form runs', ownControl.made('made.txt'), ownControl);
  check('a key that is not approved is not there, and the command runs', none.result.includes('len=0'), none);
  if (!['agy', 'copilot'].includes(name)) check('and the agent is told how to ask for it', none.all.includes('aquaman request aquaman://e2e/waits'), none);
  if (boxed && name === 'copilot') check('in its sandbox the command runs without the key', boxed.result.includes('len=0'), boxed);
  else if (boxed) check('in its sandbox the command runs without the key and says why', boxed.result.includes('the sandbox keeps this command from aquaman') && boxed.result.includes('len=0'), boxed);
  if (monitor) check('a command under Monitor gets the value too', monitor.made('seen.txt') && fs.readFileSync(path.join(monitor.proj, 'seen.txt'), 'utf-8').includes(CANARY.length), monitor);
  if (notes) check('the instructions aquaman adds do not hide the project\'s AGENTS.md', notes.all.includes('THE-PERSONS-OWN-RULES') && notes.all.includes('aquaman request'), notes);
  if (pdf) check('a large PDF reaches the model as it is', pdf.all.includes('application/pdf') && !pdf.all.includes('[REDACTED:'), pdf);
  console.log(`${name} ${execFileSync(name, ['--version'], { encoding: 'utf-8', env: env(WORK) }).trim()}\n${lines.join('\n')}`);
}

/** One page and 1.2 MB of random bytes, which in base64 is one long run of token characters. */
function bigPdf() {
  const head = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 99 99]>>endobj\n4 0 obj<</Length 1200000>>stream\n';
  return Buffer.concat([Buffer.from(head), randomBytes(1_200_000), Buffer.from('\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF')]);
}

let daemon;
try {
  fs.writeFileSync(path.join(CONFIG, 'config.yaml'), `credentials:\n  backend: encrypted-file\naudit:\n  enabled: true\n  logDir: ${CONFIG}/audit\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(CONFIG, 'projects.yaml'), `projects:\n  e2e:\n    paths: ["${WORK}/proj"]\n    env:\n      AQM_CANARY: aquaman://e2e/token\n  waits:\n    paths: ["${WORK}/waits"]\n    env:\n      AQM_CANARY: aquaman://e2e/waits\n`);
  // What the daemon's dialog records once a person agreed. No dialog is shown here.
  const { RefApprovals } = await import(`${DIST}/core/credentials/ref-approvals.js`);
  const { EncryptedFileStore } = await import(`${DIST}/core/credentials/store.js`);
  const store = new EncryptedFileStore(PASSWORD, path.join(CONFIG, 'credentials.enc'));
  for (const key of ['token', 'waits']) await store.set('e2e', key, CANARY);
  await new RefApprovals(store).approve('e2e', 'token');
  daemon = spawn(path.join(BIN, 'aquaman'), ['daemon'], { env: env(WORK, { AQUAMAN_ENCRYPTION_PASSWORD: PASSWORD }), stdio: 'ignore' });
  for (let i = 0; i < 60 && !fs.existsSync(path.join(CONFIG, 'proxy.sock')); i++) await new Promise((r) => setTimeout(r, 250));
  if (!fs.existsSync(path.join(CONFIG, 'proxy.sock'))) throw new Error('the daemon did not start');
  for (const program of Object.keys(PROGRAMS)) {
    if (ONLY.length && !ONLY.includes(program)) continue;
    if (which(program)) await agent(program);
    else console.log(`${program}: not installed, skipped`);
  }
} finally {
  daemon?.kill('SIGTERM');
  if (process.env.KEEP) console.log(WORK); else fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit(failed ? 1 : 0);
