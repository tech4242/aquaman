/** The ways to start, one per agent host, as the Markdown version of the home page lists them. */
export interface Host {
  id: string;
  name: string;
  /** How the credential reaches the thing that needs it. */
  how: string;
  commands: string;
  /** Docs slug of the full guide. */
  guide: string;
  note?: string;
  /** Whether "hand it to your agent" applies: only where an agent runs the setup. */
  agentPrompt?: boolean;
  /** The kind of host, which the list is grouped by. */
  group: HostGroup;
}

export type HostGroup = 'coding' | 'personal' | 'sandbox' | 'own';

/** The groups, in the order they are listed. */
export const HOST_GROUPS: { id: HostGroup; name: string }[] = [
  { id: 'coding', name: 'Coding assistants' },
  { id: 'personal', name: 'Personal agents' },
  { id: 'sandbox', name: 'Sandboxes' },
  { id: 'own', name: 'Your own app' },
];

export const AGENT_PROMPT = `Set up aquaman in this project so you can request credentials instead of me pasting them.
Read https://aquaman.sh/docs/agent-setup.md first and tell me
what it will change before you run anything.`;

export const HOSTS: Host[] = [
  {
    id: 'claude-code',
    group: 'coding',
    name: 'Claude Code',
    how: 'Claude asks for a key, you type it into a dialog, and each command that needs it gets it for as long as it runs. Output is redacted.',
    commands: `npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app && aquaman init --agent claude-code --no-hooks`,
    guide: 'claude-code',
    agentPrompt: true,
  },
  {
    id: 'codex',
    group: 'coding',
    name: 'Codex',
    how: 'Codex asks for a key, you type it into a dialog, and each command that needs it gets it for as long as it runs. Output is redacted.',
    commands: `npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app && aquaman init --agent codex --no-hooks`,
    guide: 'codex',
    note: "Codex's sandbox has to be allowed to reach the aquaman daemon; the guide has the setting.",
    agentPrompt: true,
  },
  {
    id: 'grok-build',
    group: 'coding',
    name: 'Grok Build',
    how: 'Grok Build asks for a key, you type it into a dialog, and each command that needs it gets it for as long as it runs. Output is redacted.',
    commands: `npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app && aquaman init --agent grok-build --no-hooks`,
    guide: 'grok-build',
    note: "Formerly Cursor. In the app's sandbox a command cannot reach aquaman; the guide says what happens then.",
    agentPrompt: true,
  },
  {
    id: 'antigravity',
    group: 'coding',
    name: 'Antigravity',
    how: 'Antigravity asks for a key, you type it into a dialog, and each command that needs it gets it for as long as it runs. Output is redacted.',
    commands: `npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app && aquaman init --agent antigravity --no-hooks`,
    guide: 'antigravity',
    note: "In its sandbox a command cannot reach aquaman; the guide says what happens then.",
    agentPrompt: true,
  },
  {
    id: 'copilot',
    group: 'coding',
    name: 'Copilot CLI',
    how: 'Copilot CLI asks for a key, you type it into a dialog, and each command that needs it gets it for as long as it runs. Output is redacted.',
    commands: `npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app && aquaman init --agent copilot --no-hooks`,
    guide: 'copilot',
    agentPrompt: true,
  },
  {
    id: 'openclaw',
    group: 'personal',
    name: 'OpenClaw',
    how: 'The gateway holds a placeholder. Model calls go to a local proxy that adds the real key on the way out.',
    commands: `openclaw plugins install clawhub:@tech4242/aquaman-plugin   # plugin + proxy
openclaw aquaman setup                                      # pick your vault, store keys, wire OpenClaw
openclaw                                                    # the proxy starts with the gateway`,
    guide: 'openclaw',
  },
  {
    id: 'hermes',
    group: 'personal',
    name: 'Hermes',
    how: 'Hermes is pointed at a local proxy and given a placeholder. The proxy adds the real provider key on the way out.',
    commands: `hermes plugins install aquaman --enable    # the plugin, from the Hermes plugin catalog
npm install -g aquaman-proxy               # the proxy it talks to
aquaman setup                              # pick your vault
aquaman credentials add anthropic api_key  # store a provider key
aquaman hermes setup                       # enable the local listener, point Hermes at it
aquaman daemon &                           # start the proxy
aquaman hermes doctor                      # verify`,
    guide: 'hermes',
  },
  {
    id: 'docker-sandboxes',
    group: 'sandbox',
    name: 'Docker Sandboxes',
    how: "Docker's own proxy injects the secret into the sandbox's traffic. aquaman supplies it from your vault, with an allow-list and a log entry per read.",
    commands: `npm install -g aquaman-proxy
aquaman setup                                        # pick your vault
aquaman daemon &                                     # start the daemon
aquaman credentials add github token                 # store the secret
aquaman request aquaman://github/token        # a dialog asks you to allow handing it out
sbx secret set github \\
  --command "$(command -v node) $(command -v aquaman) get aquaman://github/token" \\
  --refresh on-demand`,
    guide: 'docker-sandboxes',
  },
  {
    id: 'openshell',
    group: 'sandbox',
    name: 'OpenShell',
    how: 'OpenShell injects the key outside the sandbox. aquaman is its credential driver, so the key comes from your vault by reference and OpenShell keeps no copy.',
    commands: `npm install -g aquaman-proxy @grpc/grpc-js @grpc/proto-loader
aquaman setup                                        # pick your vault
aquaman openshell setup                              # enable the driver, prints the gateway config
aquaman stop; aquaman daemon &                       # start or restart the daemon
aquaman request aquaman://anthropic/api_key          # a dialog asks you to allow handing it to OpenShell`,
    guide: 'openshell',
  },
  {
    id: 'your-app',
    group: 'own',
    name: 'Your app/agent',
    how: 'Any app or agent you run yourself, in any language, as long as it reads its API base URL from the environment. It is started with a local token and aquaman\'s address; aquaman adds the real key on the way out and applies your request policies.',
    commands: `npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app && aquaman init --agent claude-code --no-hooks --loopback
aquaman request aquaman://openai/api_key --env OPENAI_API_KEY --via-proxy OPENAI_BASE_URL
aquaman-coder exec -- npm start`,
    guide: 'app-through-proxy',
    note: 'No coding agent is needed for this. `--agent` only decides which instruction file gets a short note (CLAUDE.md or AGENTS.md); pick either.',
  },
];

/** The list as Markdown, for the home page's `.md` version. */
export function hostsMarkdown(docLink: (slug: string) => string): string {
  const parts = ['## Start: pick your host', ''];
  for (const group of HOST_GROUPS) {
    parts.push(`### ${group.name}`, '');
    for (const h of HOSTS.filter((host) => host.group === group.id)) {
      parts.push(`#### ${h.name}`, '', h.how, '', '```bash', h.commands, '```', '');
      if (h.agentPrompt) parts.push('Or hand it to your agent by pasting this:', '', '```text', AGENT_PROMPT, '```', '');
      if (h.note) parts.push(h.note, '');
      parts.push(`Guide: [${h.name}](${docLink(h.guide)})`, '');
    }
  }
  return parts.join('\n');
}
