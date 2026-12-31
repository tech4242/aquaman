/**
 * The kinds of key the scan knows by their shape, and what can be done about
 * each. A kind with an `address` can be swapped for a local token: the
 * program's own client then sends its requests to the proxy, which adds the
 * key.
 */

export interface SwapTarget {
  /** The builtin service the proxy forwards to. */
  service: string;
  /** The names a client reads its key from by itself. */
  names: readonly string[];
  /** The variable that carries the address. */
  address: string;
  /** What follows `http://127.0.0.1:<port>/<service>` in it. */
  path: string;
  /** The vendor's own host, as code that names it itself has it. */
  host: string;
  /** Whether the vendor's client reads `address` without being told to. */
  automatic: boolean;
}

export interface KeyKind {
  id: string;
  label: string;
  /** The shape in a file that holds settings, where a name stands beside it. */
  shape: RegExp;
  /** A stricter shape for running text, where nothing stands beside it. Defaults to `shape`. */
  loose?: RegExp;
  /** Other vendors make keys of this shape too: it is this vendor's when the value matches `sure` or the name `fits`. */
  shared?: { sure?: RegExp; fits: RegExp; label: string };
  swap?: SwapTarget;
}

/** The most keys one question names. */
export const KEYS_PER_DIALOG = 10;

const B = '(?<![A-Za-z0-9_-])';
const E = '(?![A-Za-z0-9_-])';

export const KEY_KINDS: readonly KeyKind[] = [
  {
    id: 'anthropic', label: 'Anthropic', shape: new RegExp(`${B}sk-ant-(?:api|admin)\\d{2}-[A-Za-z0-9_-]{80,}${E}`, 'g'),
    swap: { service: 'anthropic', names: ['ANTHROPIC_API_KEY'], address: 'ANTHROPIC_BASE_URL', path: '', host: 'api.anthropic.com', automatic: true },
  },
  { id: 'openrouter', label: 'OpenRouter', shape: new RegExp(`${B}sk-or-v1-[0-9a-f]{64}${E}`, 'g') },
  {
    id: 'openai', label: 'OpenAI', shape: new RegExp(`${B}sk-(?!ant-|or-)(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{32,}${E}`, 'g'),
    // OpenAI's keys carry this marker in the middle; other `sk-` text does not.
    loose: new RegExp(`${B}sk-(?!ant-|or-)[A-Za-z0-9_-]{16,}T3BlbkFJ[A-Za-z0-9_-]{16,}${E}`, 'g'),
    swap: { service: 'openai', names: ['OPENAI_API_KEY'], address: 'OPENAI_BASE_URL', path: '/v1', host: 'api.openai.com', automatic: true },
    shared: { sure: /T3BlbkFJ/, fits: /OPENAI/i, label: 'API key' },
  },
  {
    id: 'gemini', label: 'Google AI', shape: new RegExp(`${B}AIza[A-Za-z0-9_-]{35}${E}`, 'g'),
    swap: { service: 'gemini', names: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], address: 'GOOGLE_GEMINI_BASE_URL', path: '', host: 'generativelanguage.googleapis.com', automatic: true },
    shared: { fits: /GEMINI|GENAI|GENERATIVE|^GOOGLE_(?:AI_)?API_KEY$/i, label: 'Google' },
  },
  {
    id: 'stripe-live', label: 'Stripe (live)', shape: new RegExp(`${B}[sr]k_live_[A-Za-z0-9]{20,}${E}`, 'g'),
    swap: { service: 'stripe', names: ['STRIPE_SECRET_KEY', 'STRIPE_API_KEY'], address: 'STRIPE_BASE_URL', path: '', host: 'api.stripe.com', automatic: false },
  },
  {
    id: 'stripe-test', label: 'Stripe (test)', shape: new RegExp(`${B}[sr]k_test_[A-Za-z0-9]{20,}${E}`, 'g'),
    swap: { service: 'stripe', names: ['STRIPE_SECRET_KEY', 'STRIPE_API_KEY'], address: 'STRIPE_BASE_URL', path: '', host: 'api.stripe.com', automatic: false },
  },
  {
    id: 'github', label: 'GitHub', shape: new RegExp(`${B}(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})${E}`, 'g'),
    swap: { service: 'github', names: ['GITHUB_TOKEN', 'GH_TOKEN'], address: 'GITHUB_API_URL', path: '', host: 'api.github.com', automatic: false },
  },
  {
    id: 'slack', label: 'Slack', shape: new RegExp(`${B}xox[bpe]-[A-Za-z0-9-]{40,}${E}`, 'g'),
    swap: { service: 'slack', names: ['SLACK_BOT_TOKEN', 'SLACK_TOKEN'], address: 'SLACK_API_URL', path: '/api/', host: 'slack.com', automatic: false },
  },
  { id: 'aws', label: 'AWS access key', shape: new RegExp(`${B}AKIA[A-Z2-7]{16}${E}`, 'g') },
  { id: 'telegram', label: 'Telegram bot', shape: new RegExp(`${B}\\d{8,10}:AA[A-Za-z0-9_-]{33}${E}`, 'g') },
  { id: 'npm', label: 'npm', shape: new RegExp(`${B}npm_[A-Za-z0-9]{36}${E}`, 'g') },
  { id: 'huggingface', label: 'Hugging Face', shape: new RegExp(`${B}hf_[A-Za-z0-9]{34}${E}`, 'g') },
  { id: 'groq', label: 'Groq', shape: new RegExp(`${B}gsk_[A-Za-z0-9]{52}${E}`, 'g') },
  { id: 'xai', label: 'xAI', shape: new RegExp(`${B}xai-[A-Za-z0-9]{70,}${E}`, 'g') },
  { id: 'perplexity', label: 'Perplexity', shape: new RegExp(`${B}pplx-[A-Za-z0-9]{48,}${E}`, 'g') },
  { id: 'sendgrid', label: 'SendGrid', shape: new RegExp(`${B}SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}${E}`, 'g') },
];

/** Every service a project's key can be swapped for, by service name. */
export const SWAP_TARGETS: ReadonlyMap<string, SwapTarget> = new Map(
  KEY_KINDS.filter((k) => k.swap).map((k) => [k.swap!.service, k.swap!]),
);

/** Whose key a whole value is, by its shape and the name it stands under. `kind` is null when several vendors make keys like it. */
export function recognise(name: string, value: string): { kind: KeyKind | null; label: string } | null {
  const kind = KEY_KINDS.find((k) => [...value.matchAll(k.shape)].some((m) => m[0].length === value.length));
  if (!kind) return null;
  const { shared } = kind;
  return shared && !shared.sure?.test(value) && !shared.fits.test(name) ? { kind: null, label: shared.label } : { kind, label: kind.label };
}

const MADE_UP = /your|example|dummy|sample|placeholder|change_?me|replace|redacted|fake|demo|testing|xxxx|\.\.\.|<|>|\*\*\*|abcdef|bcdefg|cdefgh|012345|123456|234567|345678|456789|567890|(.)\1{4}/i;
/** The part of a key its vendor fixes, which says nothing about whether the rest is real. */
const FIXED = /^(?:sk-ant-(?:api|admin)\d{2}-|sk-or-v1-|sk-(?:proj-|svcacct-|admin-|None-)?|AIza|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|xox[bpe]-|AKIA|\d{8,10}:AA|npm_|hf_|gsk_|xai-|SG\.)/;

/** Bits per character, from how often each character occurs. */
export function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}

/**
 * Whether a value of a key's shape is one somebody wrote rather than one a
 * vendor made: a placeholder, an example from documentation, a test value.
 */
export function looksMadeUp(value: string): boolean {
  const body = value.replace(FIXED, '').replace(/T3BlbkFJ/, '');
  if (body.length === 0) return true;
  // A random text of this length has close to the most distinct characters it can.
  const least = Math.min(3.2, Math.log2(body.length) * 0.72);
  if (entropy(body) < least) return true;
  const hit = MADE_UP.exec(body);
  // Four letters turn up in a long random text by chance; a word at its start, or in a short one, does not.
  return hit !== null && (body.length <= 32 || hit.index < 8 || hit[0].length >= 5);
}
