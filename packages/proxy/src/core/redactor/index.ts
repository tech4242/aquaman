/**
 * Secret-pattern redactor.
 *
 * Scans arbitrary strings for known credential shapes and replaces matches
 * with `[REDACTED:<kind>]` markers. Used by:
 *   - aquaman-coder PostToolUse hooks (rewrite tool output before transcript)
 *   - aquaman-coder PreShell hooks (block calls with literal secrets in args)
 *   - Audit-log self-redaction (no secret reaches current.jsonl)
 *
 * The patterns target well-defined provider token shapes. False positives
 * are possible (any sufficiently random string of the right length can match
 * a generic pattern), so consumers that need high precision should pair this
 * with structured-output redaction (e.g., known field names) rather than
 * relying on regex alone.
 *
 * This module is dependency-free and does no I/O: every export takes input
 * and returns the redacted output.
 */

import { createKeyBlockReader, replaceKeyBlocks } from './key-blocks.js';

export interface SecretPattern {
  /** Stable identifier for the kind of secret. Used in the redaction marker. */
  kind: string;
  /** One-line human description of what this pattern detects. */
  description: string;
  /** Pattern. Match is replaced with `[REDACTED:<kind>]`. */
  regex: RegExp;
  /**
   * Where the pattern matches, for one that an expression cannot say or
   * would be too large to compile: `[start, end)` of each match, in order
   * and not overlapping. Used in place of `regex` when present.
   */
  find?: (text: string) => Array<[start: number, end: number]>;
}

/**
 * A private key block. What counts as one is decided by the reader in
 * `key-blocks.ts`, for a whole text and for a stream alike; the expression
 * here only finds a BEGIN marker.
 */
export const PRIVATE_KEY_PATTERN: SecretPattern = {
  kind: 'private-key',
  description: 'PEM-encoded private key block',
  regex: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP |ENCRYPTED )?PRIVATE KEY( BLOCK)?-----/g,
};

/**
 * Built-in patterns. Ordered roughly by specificity (more-specific first)
 * so a match doesn't get swallowed by a looser later pattern.
 *
 * **Order matters.** `anthropic-key` MUST appear before `openai-key`
 * because the OpenAI regex `sk-(?:proj-)?...` also matches `sk-ant-...`.
 * `redact()` walks patterns top-to-bottom and the first match wins;
 * `containsSecret` with a custom pattern list bypasses this safeguard,
 * so callers passing a subset should preserve the specific-first order.
 *
 * Each regex uses the global flag so `String.replace` redacts all
 * occurrences in one pass.
 */
export const BUILTIN_PATTERNS: readonly SecretPattern[] = [
  PRIVATE_KEY_PATTERN,
  {
    kind: 'anthropic-key',
    description: 'Anthropic API key (sk-ant-...)',
    regex: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/g,
  },
  {
    kind: 'openai-key',
    description: 'OpenAI API key (sk-... including project keys)',
    regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: 'github-token',
    description: 'GitHub fine-grained / classic / OAuth / refresh token',
    regex: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g,
  },
  {
    kind: 'github-fine-grained',
    description: 'GitHub fine-grained PAT (github_pat_)',
    regex: /\bgithub_pat_[A-Za-z0-9_]{82}\b/g,
  },
  {
    kind: 'stripe-key',
    description: 'Stripe secret/live/test key',
    regex: /\bsk_(?:live|test)_[A-Za-z0-9]{24,99}\b/g,
  },
  {
    kind: 'slack-token',
    description: 'Slack token (xoxb / xoxp / xoxa / xoxr / xoxs)',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    kind: 'aws-access-key-id',
    description: 'AWS Access Key ID (AKIA / ASIA prefix)',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: 'aws-secret-access-key',
    description: 'AWS Secret Access Key (40-char base64-ish following aws_secret_access_key)',
    // Bind to a contextual prefix so we don't redact arbitrary 40-char strings.
    // The gaps are bounded: a stream holds a name back only while its value can still follow.
    regex: /\b(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY)["\s]{0,64}[:=]["\s]{0,64}([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+])/g,
  },
  {
    kind: 'google-api-key',
    description: 'Google API key (AIza...)',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    kind: 'gitlab-pat',
    description: 'GitLab personal access token (glpat-)',
    regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: 'gitlab-runner-token',
    description: 'GitLab runner authentication token (glrt-)',
    regex: /\bglrt-[A-Za-z0-9_.-]{20,}\b/g,
  },
  {
    kind: 'gitlab-oauth-secret',
    description: 'GitLab OAuth application secret (gloas-)',
    regex: /\bgloas-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: 'npm-token',
    description: 'npm automation/granular token (npm_)',
    regex: /\bnpm_[A-Za-z0-9]{36,}\b/g,
  },
  {
    kind: 'telegram-token',
    description: 'Telegram bot token (<number>:AA...)',
    regex: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: 'huggingface-token',
    description: 'Hugging Face token (hf_)',
    regex: /\bhf_[A-Za-z0-9]{34,}\b/g,
  },
  {
    kind: 'groq-key',
    description: 'Groq API key (gsk_)',
    regex: /\bgsk_[A-Za-z0-9]{52,}\b/g,
  },
  {
    kind: 'xai-key',
    description: 'xAI API key (xai-)',
    regex: /\bxai-[A-Za-z0-9]{70,}\b/g,
  },
  {
    kind: 'perplexity-key',
    description: 'Perplexity API key (pplx-)',
    regex: /\bpplx-[A-Za-z0-9]{48,}\b/g,
  },
  {
    kind: 'sendgrid-key',
    description: 'SendGrid API key (SG.)',
    regex: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: 'jwt',
    description: 'JSON Web Token (three dot-separated base64url segments)',
    // Conservative: require all three segments to look base64url and be of typical lengths.
    // It begins where a run of those characters begins: with a word boundary
    // alone, every `eyJ` after a `-` inside one long run is tried to the end of the run.
    regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: 'atlassian-token',
    description: 'Atlassian API token (ATATT3xF prefix)',
    // Real tokens are ~190 chars total; require at least 100 trailing chars to
    // avoid matching the bare 8-char sentinel and benign occurrences of the prefix.
    regex: /\bATATT3xF[A-Za-z0-9_=\-+/]{100,}\b/g,
  },
  {
    kind: 'bearer-token',
    description: 'Authorization header Bearer token',
    regex: /\b(?:Authorization|authorization)\s{0,64}:\s{0,64}Bearer\s{1,64}[A-Za-z0-9._\-+/=]{16,}/g,
  },
  {
    kind: 'aquaman-placeholder',
    description: 'aquaman placeholder marker (auth-profiles.json) — defensive',
    regex: /\baquaman-proxy-managed\b/g,
  },
];

/**
 * Build SecretPatterns that match the given exact string values literally
 * (any regex metacharacters in the values are escaped). Designed for the
 * "I just resolved these values from the vault and I'm about to spawn a
 * subprocess with them in its env — strip them out of stdout/stderr no
 * matter what shape they happen to have" use case.
 *
 * Returns patterns tagged `injected-value`. Prepend them to BUILTIN_PATTERNS
 * so the value-based match wins over any generic shape match (the kind tag
 * in the audit trail then correctly says "this is one of our injected
 * values" rather than misattributing it to a provider shape).
 *
 * Empty or whitespace-only values are skipped — otherwise the regex would
 * match between every character and redact the entire input.
 */
export function buildValuePatterns(values: readonly string[]): SecretPattern[] {
  const patterns: SecretPattern[] = [];
  const add = (pattern: SecretPattern, value: string) => {
    VALUE_OF.set(pattern, value);
    patterns.push(pattern);
  };
  // The longest first: a value that holds another one (a URL with the
  // password in it) is replaced whole, not only where the shorter one stands.
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (!value || value.trim().length === 0) continue;
    // Every form is a search, not an expression: an expression for a value
    // of some thousand characters does not compile. `regex` says the same
    // for a short value and matches nothing for a long one.
    const regex = (text: string, flags: string) => (text.length <= 1024 ? new RegExp(escapeForRegex(text), flags) : /(?!)/g);
    add({
      kind: 'injected-value',
      description: 'aquaman-injected env value (resolved from vault at runtime)',
      regex: regex(value, 'g'),
      find: (text) => occurrences(text, value),
    }, value);
    if ([...value].length > 1) {
      add({
        kind: 'injected-value',
        description: 'aquaman-injected env value with terminal escape sequences between its characters',
        regex: regex(value, 'g'),
        find: (text) => withEscapesBetween(text, value),
      }, value);
    }
    for (const find of writtenAnotherWay(value)) {
      add({
        kind: 'injected-value',
        description: 'aquaman-injected env value as a tool printed it (base64, hexadecimal, percent-encoded)',
        regex: regex(value, 'g'),
        find,
      }, value);
    }
  }
  return patterns;
}

/** The value each pattern of `buildValuePatterns()` was made for. */
const VALUE_OF = new WeakMap<SecretPattern, string>();

/**
 * A terminal escape sequence as `grep --color`, `tput sgr0` and others put
 * them inside a match: a CSI sequence as ECMA-48 has it (up to 64 parameter
 * characters, colon sub-parameters and a truecolor pair included), a
 * character-set selection (`ESC ( B`), and shift in or shift out. An OSC
 * sequence (a hyperlink, a window title) is not one of them.
 */
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]{0,64}[ -/]{0,8}[@-~]|[()][0-9A-Za-z])|[\u000e\u000f]/g;
/** The same, and one the text ends inside. */
const ESCAPE_SEQUENCE_OR_START = /\u001b(?:\[[0-?]{0,64}[ -/]{0,8}[@-~]|[()][0-9A-Za-z])|[\u000e\u000f]|\u001b(?:\[[0-?]{0,64}[ -/]{0,8}|[()])?$/g;
/** The beginning of a sequence, at the end of a text. */
const ESCAPE_SEQUENCE_START = /\u001b(?:\[[0-?]{0,64}[ -/]{0,8}|[()])?$/;
/** The longest a sequence is. */
const ESCAPE_SEQUENCE_MAX = 75;
/**
 * How many characters of escape sequences may stand between two characters
 * of a value. More than that is not the value in a whole text either, so a
 * stream holds a bounded amount for a value still arriving.
 */
const ESCAPE_GAP_MAX = 256;

/** `text` without its escape sequences, and for each character left the place it came from. */
function withoutEscapes(text: string, sequence: RegExp): { plain: string; at: number[] } {
  let plain = '';
  const at: number[] = [];
  let done = 0;
  const take = (stop: number) => {
    for (let i = done; i < stop; i++) at.push(i);
    plain += text.slice(done, stop);
  };
  for (const match of text.matchAll(sequence)) {
    take(match.index);
    done = match.index + match[0].length;
  }
  take(text.length);
  return { plain, at };
}

/**
 * Where `value` stands in `text` with at least one escape sequence between
 * its characters (the value as it is belongs to the plain pattern). Done by
 * taking the sequences out and looking for the value in what is left: an
 * expression with a sequence allowed after every character does not compile
 * for a value of a few thousand characters.
 */
function withEscapesBetween(text: string, value: string): Array<[number, number]> {
  if (!text.includes('\u001b')) return [];
  const { plain, at } = withoutEscapes(text, ESCAPE_SEQUENCE);
  const found: Array<[number, number]> = [];
  let from = plain.indexOf(value);
  while (from !== -1) {
    const start = at[from];
    const end = at[from + value.length - 1] + 1;
    let near = true;
    if (end - start > value.length) {
      for (let i = from + 1; near && i < from + value.length; i++) near = at[i] - at[i - 1] - 1 <= ESCAPE_GAP_MAX;
      if (near) found.push([start, end]);
    }
    from = plain.indexOf(value, near ? from + value.length : from + 1);
  }
  return found;
}

/** An encoded form shorter than this is too likely to be ordinary text. */
const MIN_ENCODED_FORM = 10;

/**
 * The forms in which ordinary tools print a value without anyone meaning to
 * hide it, besides colour codes between its characters (`withEscapesBetween`):
 *
 * - inside base64 (`curl -v -u user:$TOKEN` prints the Basic header), at each
 *   of the three byte offsets and in both alphabets, on one line (base64
 *   wrapped over lines is not one of the forms). The whole run it stands in
 *   is redacted, because
 *   the characters beside it encode the neighbouring bytes together with the
 *   first and last of the value.
 * - as hexadecimal digits, in one run or with white space between them
 *   (`xxd -p`, `od -An -tx1`). A dump with an offset and a text column
 *   (`hexdump -C`) is not this form.
 * - percent-encoded, whichever characters the encoder chose to encode and a
 *   space written as `+`.
 */
interface WrittenForms {
  cores: string[];
  hex: string | null;
  bytes: Buffer | null;
}

function writtenForms(value: string): WrittenForms {
  const bytes = Buffer.from(value, 'utf8');
  const cores = new Set<string>();
  for (let offset = 0; offset < 3; offset++) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const encoded = padded.slice(0, padded.indexOf('=') === -1 ? padded.length : padded.indexOf('='));
    const core = encoded.slice([0, 2, 3][offset], (offset + bytes.length) % 3 === 0 ? undefined : -1);
    if (core.length < MIN_ENCODED_FORM) continue;
    cores.add(core);
    cores.add(core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  const hex = bytes.toString('hex');
  // Percent-encoded by the strictest encoder: every byte that is not a letter, a digit or one of `-._~`.
  let strict = 0;
  for (const b of bytes) {
    const plain = (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 45 || b === 46 || b === 95 || b === 126;
    strict += plain ? 1 : 3;
  }
  return {
    cores: [...cores],
    hex: hex.length >= MIN_ENCODED_FORM ? hex : null,
    // Also a value with nothing an ordinary encoder would touch: some encode `~`, and some every byte.
    bytes: strict >= MIN_ENCODED_FORM ? bytes : null,
  };
}

function writtenAnotherWay(value: string): Array<(text: string) => Array<[number, number]>> {
  const forms: Array<(text: string) => Array<[number, number]>> = [];
  const { cores, hex, bytes } = writtenForms(value);
  if (cores.length > 0) forms.push((text) => base64RunsWith(text, cores));
  // Hexadecimal is written in either case.
  if (hex !== null) {
    forms.push((text) => occurrences(asciiLower(text), hex));
    forms.push((text) => spacedOccurrences(asciiLower(text), hex));
  }
  if (bytes !== null) forms.push((text) => percentOccurrences(text, bytes));
  return forms;
}

/** White space between hexadecimal digits: how much of it may stand between two bytes. */
const HEX_GAP_MAX = 16;
/** Where a gap may stand: between two bytes, never inside one. */
const betweenBytes = (j: number): boolean => j % 2 === 0;
const isHexGap = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/**
 * `needle` read from `start` on, with up to `maxGap` gap characters allowed
 * between two of its characters. The place after it; -1 when the text is not
 * that; -2 when the text ends first, so it may still be.
 */
function gappedEnd(text: string, start: number, needle: string, isGap: (c: number) => boolean, maxGap: number, gapAt: (j: number) => boolean): number {
  let p = start;
  for (let j = 0; j < needle.length; j++) {
    if (j > 0 && gapAt(j)) for (let gap = 0; gap < maxGap && p < text.length && isGap(text.charCodeAt(p)); gap++) p++;
    if (p >= text.length) return -2;
    if (text.charCodeAt(p) !== needle.charCodeAt(j)) return -1;
    p++;
  }
  return p;
}

/** How much of the end of `text` is the beginning of `needle` written with gaps, and not all of it. */
function gappedPrefixAtEnd(text: string, needle: string, isGap: (c: number) => boolean, maxGap: number, gapAt: (j: number) => boolean): number {
  const first = needle.charCodeAt(0);
  for (let s = Math.max(0, text.length - needle.length * (1 + maxGap)); s < text.length; s++) {
    if (text.charCodeAt(s) !== first) continue;
    if (gappedEnd(text, s, needle, isGap, maxGap, gapAt) === -2) return text.length - s;
  }
  return 0;
}

/**
 * Where `hex` stands in `text` with white space between its bytes (written
 * without any it belongs to the plain search).
 */
function spacedOccurrences(text: string, hex: string): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  const first = hex[0];
  for (let s = text.indexOf(first); s !== -1; s = text.indexOf(first, s)) {
    const end = gappedEnd(text, s, hex, isHexGap, HEX_GAP_MAX, betweenBytes);
    if (end > 0 && end - s > hex.length) {
      found.push([s, end]);
      s = end;
    } else s++;
  }
  return found;
}

const hexDigit = (c: number): number =>
  c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;

/**
 * `bytes` read from `start` on, each written as itself or as `%XX`, and a
 * space also as `+`. The place after them and whether any was encoded; -1
 * when the text is not that; -2 when the text ends first.
 */
function percentEnd(text: string, start: number, bytes: Buffer): { end: number; encoded: boolean } {
  let p = start;
  let encoded = false;
  for (const b of bytes) {
    if (p >= text.length) return { end: -2, encoded };
    const c = text.charCodeAt(p);
    if (c === 37) {
      const high = p + 1 < text.length ? hexDigit(text.charCodeAt(p + 1)) : -2;
      const low = p + 2 < text.length ? hexDigit(text.charCodeAt(p + 2)) : -2;
      if (high === b >> 4 && low === (b & 15)) {
        p += 3;
        encoded = true;
        continue;
      }
      // The text ends inside what may be this byte's escape.
      if (high === -2 || (high === b >> 4 && low === -2)) return { end: -2, encoded };
    }
    if (c === 43 && b === 32) {
      p++;
      encoded = true;
    } else if (c === b) p++;
    else return { end: -1, encoded };
  }
  return { end: p, encoded };
}

/** Where the value stands in `text` percent-encoded, in part or in whole. */
function percentOccurrences(text: string, bytes: Buffer): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  if (!text.includes('%') && !text.includes('+')) return found;
  const first = bytes[0];
  for (let s = 0; s < text.length; s++) {
    const c = text.charCodeAt(s);
    if (c !== 37 && c !== first && !(c === 43 && first === 32)) continue;
    const { end, encoded } = percentEnd(text, s, bytes);
    if (end > 0 && encoded) {
      found.push([s, end]);
      s = end - 1;
    }
  }
  return found;
}

/** How much of the end of `text` is the beginning of the value percent-encoded, and not all of it. */
function percentPrefixAtEnd(text: string, bytes: Buffer): number {
  const first = bytes[0];
  for (let s = Math.max(0, text.length - 3 * bytes.length); s < text.length; s++) {
    const c = text.charCodeAt(s);
    if (c !== 37 && c !== first && !(c === 43 && first === 32)) continue;
    if (percentEnd(text, s, bytes).end === -2) return text.length - s;
  }
  return 0;
}

/** Where `needle` stands in `text`: each occurrence, left to right, none overlapping the one before. */
function occurrences(text: string, needle: string): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) found.push([at, at + needle.length]);
  return found;
}

/** `text` with A to Z in lower case and nothing else changed, so every character keeps its place. */
let lowered: { of: string; is: string } | undefined;
function asciiLower(text: string): string {
  if (lowered?.of === text) return lowered.is;
  const is = /[A-Z]/.test(text) ? text.replace(/[A-Z]+/g, (run) => run.toLowerCase()) : text;
  lowered = { of: text, is };
  return is;
}

const isBase64CharAt = (text: string, at: number): boolean => {
  const c = text.charCodeAt(at);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 47 || c === 45 || c === 95;
};

/**
 * Every run of base64 characters that holds one of `cores`, with the
 * padding after it: the whole run, because the characters beside the core
 * encode the neighbouring bytes together with the first and last of the value.
 */
function base64RunsWith(text: string, cores: readonly string[]): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  let pos = 0;
  for (;;) {
    let best = -1;
    let length = 0;
    for (const core of cores) {
      const at = text.indexOf(core, pos);
      if (at !== -1 && (best === -1 || at < best)) {
        best = at;
        length = core.length;
      }
    }
    if (best === -1) return found;
    let start = best;
    while (start > pos && isBase64CharAt(text, start - 1)) start--;
    let end = best + length;
    while (end < text.length && isBase64CharAt(text, end)) end++;
    for (let pad = 0; pad < 2 && text.charCodeAt(end) === 61; pad++) end++;
    found.push([start, end]);
    pos = end;
  }
}

function escapeForRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redact every match of every pattern in `patterns` from `input`.
 *
 * Returns the redacted string and a summary of what was replaced.
 *
 * @param input The string to scan.
 * @param patterns Patterns to apply. Defaults to BUILTIN_PATTERNS.
 *
 * @example
 *   redact("token=sk-ant-abc123def456...etc")
 *   → { output: "token=[REDACTED:anthropic-key]", findings: [{kind:"anthropic-key", count:1}] }
 */
export function redact(
  input: string,
  patterns: readonly SecretPattern[] = BUILTIN_PATTERNS
): { output: string; findings: { kind: string; count: number }[] } {
  if (typeof input !== 'string' || input.length === 0) {
    return { output: input, findings: [] };
  }

  let output = input;
  const findings: { kind: string; count: number }[] = [];

  if (output.length > LONG_RUN_MAX) {
    const runs = createLongRunReader();
    output = runs.push(output) + runs.end();
    if (runs.count() > 0) findings.push({ kind: LONG_RUN_KIND, count: runs.count() });
  }

  for (let p = 0; p < patterns.length; p++) {
    const pattern = patterns[p];
    let count = 0;
    if (pattern === PRIVATE_KEY_PATTERN) {
      ({ output, count } = replaceKeyBlocks(output, `[REDACTED:${pattern.kind}]`));
    } else if (pattern.find) {
      const group = searchedRun(patterns, p);
      p += group.length - 1;
      const counts = new Map<string, number>();
      let text = '';
      let done = 0;
      for (const { start, end, kind } of unionOfRanges(output, group)) {
        text += `${output.slice(done, start)}[REDACTED:${kind}]`;
        done = end;
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
      if (counts.size > 0) output = text + output.slice(done);
      for (const [kind, n] of counts) findings.push({ kind, count: n });
    } else {
      // Reset lastIndex defensively in case a caller passed a pre-used /g regex.
      pattern.regex.lastIndex = 0;
      output = output.replace(pattern.regex, () => {
        count++;
        return `[REDACTED:${pattern.kind}]`;
      });
    }
    if (count > 0) {
      findings.push({ kind: pattern.kind, count });
    }
  }

  return { output, findings };
}

/** How much trailing text a stream redactor keeps back while waiting for a line to finish. */
const STREAM_LINE_HOLDBACK = 4096;

/**
 * The longest run of token characters that is read as text. A longer one is
 * no credential and no text anyone reads: it is replaced whole by a marker,
 * in a whole text and in a stream alike, so a stream never has to hold more
 * than this for a token that is still arriving, and never writes the
 * beginning of one before its end is known.
 */
export const LONG_RUN_MAX = 1024 * 1024;
const LONG_RUN_KIND = 'long-token';

/**
 * The characters the builtin token shapes are made of. A run of them is one
 * candidate token: no builtin pattern for a single token matches across a
 * character outside this set, and `\b` reads every such character alike.
 */
const TOKEN_CHARS = (() => {
  const table = new Uint8Array(128);
  for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-.+/=') table[ch.charCodeAt(0)] = 1;
  return table;
})();
const isTokenCharAt = (text: string, at: number): boolean => {
  const code = text.charCodeAt(at);
  return code < 128 && TOKEN_CHARS[code] === 1;
};

/**
 * Each builtin pattern that is made of several parts with white space or
 * punctuation between them, as far as it has got when a text ends inside it:
 * the name of a header or variable, its separator, and as much of the value
 * as has arrived, possibly on later lines. Matched at the end of a text. A
 * name that is followed by anything the pattern could not go on with does
 * not match, so a finished line that only mentions `Authorization` is not
 * held once the next line shows that no value follows.
 */
const PATTERNS_IN_PROGRESS: readonly RegExp[] = [
  /\b(?:Authorization|authorization)\s{0,64}(?::\s{0,64}(?:B|Be|Bea|Bear|Beare|Bearer(?:\s{1,64}[A-Za-z0-9._\-+/=]*)?)?)?$/,
  /\b(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY)["\s]{0,64}(?:[:=]["\s]{0,64}[A-Za-z0-9/+=]{0,40})?$/,
  /\b\d{8,10}(?::[A-Za-z0-9_-]{0,35})?$/,
];
/**
 * How much text before its end is looked at for a pattern in progress. More
 * than the longest lead of any of them: the name, both gaps at their
 * bound, and the part of the value that does not match yet.
 */
const PATTERN_PROGRESS_WINDOW = 256;

/**
 * Runs of token characters as they arrive: one longer than LONG_RUN_MAX is
 * replaced by a marker. Takes its input one character after another, so the
 * result is the same however the text is cut.
 */
function createLongRunReader(): { push(text: string): string; end(): string; count(): number } {
  /** The run the text ends in, as far as it has arrived. */
  let held = '';
  /** A long run has been replaced and is still arriving. */
  let dropping = false;
  let found = 0;
  const marker = `[REDACTED:${LONG_RUN_KIND}]`;
  return {
    push(text) {
      let out = '';
      let i = 0;
      if (dropping) {
        while (i < text.length && isTokenCharAt(text, i)) i++;
        if (i === text.length) return '';
        dropping = false;
      }
      while (i < text.length) {
        let j = i;
        while (j < text.length && isTokenCharAt(text, j)) j++;
        const run = held.length + (j - i);
        if (run > LONG_RUN_MAX) {
          found++;
          out += marker;
          held = '';
          if (j === text.length) {
            dropping = true;
            return out;
          }
        } else if (j === text.length) {
          held += text.slice(i);
          return out;
        } else {
          out += held + text.slice(i, j);
          held = '';
        }
        // What stands between two runs.
        i = j;
        while (j < text.length && !isTokenCharAt(text, j)) j++;
        out += text.slice(i, j);
        i = j;
      }
      return out;
    },
    end() {
      const rest = held;
      held = '';
      dropping = false;
      return rest;
    },
    count: () => found,
  };
}

export interface StreamRedactor {
  /** Feed the next chunk; returns the text that is now safe to write. */
  push(chunk: string): string;
  /** The stream ended; returns whatever was still held back, redacted. */
  end(): string;
}

interface Tracked {
  /** The redacted text. */
  output: string;
  /** `from[i]` and `to[i]`: the input offsets where the source of output character `i` begins and ends. */
  from: number[];
  to: number[];
}

/**
 * `redact()`, with each character of the result tied to the place in the
 * input it stands for. A character that was not redacted covers itself;
 * every character of a marker covers the whole match the marker replaced.
 * The patterns are applied one after another to the running result, exactly
 * as `redact()` applies them.
 */
/** The patterns from `at` on that are searches (the injected values), up to the first that is an expression. */
function searchedRun(patterns: readonly SecretPattern[], at: number): SecretPattern[] {
  let end = at;
  while (end < patterns.length && patterns[end].find && patterns[end] !== PRIVATE_KEY_PATTERN) end++;
  return patterns.slice(at, end);
}

/**
 * Where any of a run of searched patterns is found in one text, every
 * pattern looked for in the text as it is, and ranges that overlap joined
 * into one. Two values that overlap in the text are therefore replaced
 * together, with nothing of the second left, and no value is found across a
 * marker that another one's replacement put there. A joined range has the
 * kind of the pattern that begins first, and of the earlier pattern (the
 * longer value) when two begin together.
 */
function unionOfRanges(text: string, group: readonly SecretPattern[]): Array<{ start: number; end: number; kind: string }> {
  const found: Array<{ start: number; end: number; kind: string; order: number }> = [];
  group.forEach((pattern, order) => {
    for (const [start, end] of pattern.find!(text)) if (end > start) found.push({ start, end, kind: pattern.kind, order });
  });
  found.sort((a, b) => a.start - b.start || a.order - b.order);
  const out: Array<{ start: number; end: number; kind: string }> = [];
  for (const range of found) {
    const last = out[out.length - 1];
    if (last && range.start < last.end) last.end = Math.max(last.end, range.end);
    else out.push({ start: range.start, end: range.end, kind: range.kind });
  }
  return out;
}

function redactTracked(input: string, patterns: readonly SecretPattern[]): Tracked {
  let output = input;
  let from = Array.from({ length: input.length }, (_, i) => i);
  let to = Array.from({ length: input.length }, (_, i) => i + 1);
  for (let p = 0; p < patterns.length; p++) {
    const pattern = patterns[p];
    pattern.regex.lastIndex = 0;
    let text = '';
    let nextFrom: number[] | undefined;
    let nextTo: number[] | undefined;
    let done = 0;
    let ranges: Iterable<{ start: number; end: number; kind: string }>;
    if (pattern.find) {
      const group = searchedRun(patterns, p);
      p += group.length - 1;
      ranges = unionOfRanges(output, group);
    } else {
      ranges = Array.from(output.matchAll(pattern.regex), (match) => ({ start: match.index, end: match.index + match[0].length, kind: pattern.kind }));
    }
    for (const { start, end, kind } of ranges) {
      if (end === start) continue;
      nextFrom ??= [];
      nextTo ??= [];
      text += output.slice(done, start);
      for (let i = done; i < start; i++) { nextFrom.push(from[i]); nextTo.push(to[i]); }
      const marker = `[REDACTED:${kind}]`;
      text += marker;
      for (let i = 0; i < marker.length; i++) { nextFrom.push(from[start]); nextTo.push(to[end - 1]); }
      done = end;
    }
    pattern.regex.lastIndex = 0;
    if (nextFrom && nextTo) {
      text += output.slice(done);
      for (let i = done; i < output.length; i++) { nextFrom.push(from[i]); nextTo.push(to[i]); }
      output = text;
      from = nextFrom;
      to = nextTo;
    }
  }
  return { output, from, to };
}

/** The first index of an ascending list whose entry is not below `at`. */
function firstNotBelow(list: readonly number[], at: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (list[mid] < at) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Redact a stream that arrives in chunks.
 *
 * A secret can straddle two chunks (a pipe delivers whatever the writer
 * flushed, and a 64 KB buffer boundary can fall anywhere), and redacting each
 * chunk on its own would let both halves through. The pieces written add up
 * to exactly what `redact()` gives for the whole text, however it is cut.
 *
 * The text goes through the same steps `redact()` takes, each one a reader
 * that takes its input as it arrives:
 *
 *   1. runs of token characters longer than LONG_RUN_MAX become a marker;
 *   2. the patterns in front of the private key pattern (the injected
 *      values);
 *   3. private key blocks (`key-blocks.ts`);
 *   4. the patterns after it.
 *
 * Only the builtin patterns and the patterns of `buildValuePatterns()` are
 * taken: what is held back is worked out for those, and a pattern nobody
 * worked it out for would be applied to pieces. Any other pattern throws.
 *
 * Steps 2 and 4 keep back the end of what they have seen until more arrives,
 * and what they keep back is kept as it arrived, not redacted: the beginning
 * of a literal value can have the shape of a builtin pattern on its own (the
 * first half of an API key is still key-shaped), and a marker in its place
 * would no longer end like the beginning of the value. Each push redacts
 * everything held plus the new chunk with the whole of it in view, writes the
 * redacted form of the part before the cut, and keeps the part after the cut
 * untouched. Kept back:
 *
 *   - the end of the text that is the beginning of a literal value, as it
 *     is, percent-encoded, or with terminal escape sequences inside it;
 *   - the unfinished last line: STREAM_LINE_HOLDBACK of it, and up to twice
 *     that while nothing else has arrived, so a long line that comes in
 *     small pieces is read once per STREAM_LINE_HOLDBACK and not once per
 *     piece;
 *   - the run of token characters the text ends in, and any such run the cut
 *     would fall inside: a token is not judged until the character after it
 *     has arrived, because what follows decides whether and how far it
 *     matches. Step 1 bounds it;
 *   - a match in the current view that reaches past the cut;
 *   - a builtin pattern in several parts that the text ends inside
 *     (`PATTERNS_IN_PROGRESS`): a header or variable name with as much of
 *     its separator and value as has arrived, also across lines.
 *
 * A finished line is written at once unless it ends like the beginning of a
 * value, ends inside a pattern in several parts (a line that is just
 * `Authorization: Bearer`), or belongs to a key block that is still
 * arriving. A program that answers one line at a time and then waits (a
 * stdio MCP server, a REPL) therefore has each reply written when it is
 * produced, including one that mentions a BEGIN line in a sentence or a JSON
 * string.
 *
 * Nothing is redacted while the whole of what a step holds is one unfinished
 * line or one unfinished run of token characters, since nothing would be
 * written either way; text that arrives a few characters at a time is
 * therefore not read again on every push. Any other held text is: a push
 * costs time in proportion to what is held.
 *
 * `longestValue` and `values` are accepted for callers that pass them; the
 * values are read from the patterns themselves.
 */
export function createStreamRedactor(
  patterns: readonly SecretPattern[] = BUILTIN_PATTERNS,
  _longestValue = 0,
  values?: readonly string[],
): StreamRedactor {
  for (const pattern of patterns) {
    if (!BUILTIN_PATTERNS.includes(pattern) && !VALUE_OF.has(pattern)) {
      throw new TypeError(`A stream is redacted with the builtin patterns and the patterns of buildValuePatterns() only; "${pattern.kind}" is neither. Use redact() on the whole text for other patterns.`);
    }
  }
  const literalsOf = (list: readonly SecretPattern[]): string[] => {
    const found = new Set<string>();
    for (const pattern of list) {
      const value = VALUE_OF.get(pattern);
      if (value !== undefined) found.add(value);
    }
    return [...found];
  };
  const steps: Array<{ push(text: string): string; end(): string }> = [createLongRunReader()];
  const keyAt = patterns.indexOf(PRIVATE_KEY_PATTERN);
  if (keyAt === -1) {
    steps.push(createPatternStep(patterns, [...new Set([...literalsOf(patterns), ...(values ?? [])])]));
  } else {
    const before = patterns.slice(0, keyAt);
    const after = patterns.slice(keyAt + 1).filter((pattern) => pattern !== PRIVATE_KEY_PATTERN);
    if (before.length > 0) steps.push(createPatternStep(before, [...new Set([...literalsOf(before), ...(values ?? [])])]));
    steps.push(createKeyBlockReader(`[REDACTED:${PRIVATE_KEY_PATTERN.kind}]`));
    if (after.length > 0) steps.push(createPatternStep(after, literalsOf(after)));
  }
  return {
    push(chunk: string): string {
      let text = chunk;
      for (const step of steps) {
        if (text === '') return '';
        text = step.push(text);
      }
      return text;
    },
    end(): string {
      let text = '';
      for (const step of steps) text = (text === '' ? '' : step.push(text)) + step.end();
      return text;
    },
  };
}

/** One step of a stream redactor: a list of patterns, none of them the private key pattern. */
function createPatternStep(patterns: readonly SecretPattern[], values: readonly string[]): StreamRedactor {
  let pending = '';
  /** `pending` is nothing but token characters. */
  let pendingIsRun = true;
  /** `pending` has no line break in it. */
  let pendingIsLine = true;
  const literals = values.filter((v) => v && v.trim().length > 0);
  const written = literals.map(writtenForms);
  return {
    push(chunk: string): string {
      const raw = pending + chunk;
      const end = raw.length;

      // What the chunk alone settles, without reading what is held again.
      let chunkRun = chunk.length;
      while (chunkRun > 0 && isTokenCharAt(chunk, chunkRun - 1)) chunkRun--;
      const chunkBreak = chunk.lastIndexOf('\n');
      const isRun = pendingIsRun && chunkRun === 0;
      const isLine = pendingIsLine && chunkBreak < 0;
      if (isRun || (isLine && end <= 2 * STREAM_LINE_HOLDBACK)) {
        pending = raw;
        pendingIsRun = isRun;
        pendingIsLine = isLine;
        return '';
      }

      const lineStart = chunkBreak >= 0 ? pending.length + chunkBreak + 1 : raw.lastIndexOf('\n') + 1;
      let forValues = 0;
      if (literals.length > 0) {
        forValues = valuePrefixAtEnd(raw, literals);
        // The forms that are not one run of token characters: the text may end inside one.
        for (const { hex, bytes } of written) {
          if (bytes !== null) forValues = Math.max(forValues, percentPrefixAtEnd(raw, bytes));
          if (hex !== null) {
            const tail = raw.slice(-hex.length * (1 + HEX_GAP_MAX));
            forValues = Math.max(forValues, gappedPrefixAtEnd(asciiLower(tail), hex, isHexGap, HEX_GAP_MAX, betweenBytes));
          }
        }
        forValues = Math.max(forValues, escapedValuePrefixAtEnd(raw, literals));
      }
      const valueStart = end - Math.min(end, forValues);
      let cut = Math.min(valueStart, Math.max(lineStart, end - STREAM_LINE_HOLDBACK));

      // The run of token characters the text ends in is not finished.
      let run = chunkRun > 0 ? pending.length + chunkRun : end;
      if (chunkRun === 0) {
        run = pending.length;
        while (run > 0 && isTokenCharAt(raw, run - 1)) run--;
      }
      if (run < cut) cut = run;

      const { output, from, to } = redactTracked(raw, patterns);

      /** How many characters of the redacted text stand for input before `at`. */
      const redactedBefore = (at: number): number => firstNotBelow(from, at);

      // A pattern in several parts that the text ends inside. Looked for in
      // the redacted text, which is what the pattern will be applied to (a
      // value redacted in front of a name is what gives it its word
      // boundary), and in the text as it arrived (a pattern applied later
      // may have taken the name into a match of its own, which the earlier
      // pattern undoes once its value is there). Looked for where the text
      // ends, where a literal value that is still arriving begins (that
      // value will be a marker, and the pattern ends in front of it), and
      // where a match begins that reaches the end of the text (it may still
      // grow out of its pattern, and then the text is the value of another).
      const last = output.length - 1;
      const openMatch = last >= 0 && to[last] === end && to[last] - from[last] > 1 ? from[last] : end;
      for (const stop of new Set([end, valueStart, openMatch])) {
        const redactedStop = redactedBefore(stop);
        const redacted = output.slice(Math.max(0, redactedStop - PATTERN_PROGRESS_WINDOW), redactedStop);
        const arrived = raw.slice(Math.max(0, stop - PATTERN_PROGRESS_WINDOW), stop);
        for (const pattern of PATTERNS_IN_PROGRESS) {
          const inRedacted = pattern.exec(redacted);
          if (inRedacted && inRedacted[0].length > 0) {
            const at = from[redactedStop - (redacted.length - inRedacted.index)];
            if (at < cut) cut = at;
          }
          const inArrived = pattern.exec(arrived);
          if (inArrived && inArrived[0].length > 0) {
            const at = stop - (arrived.length - inArrived.index);
            if (at < cut) cut = at;
          }
        }
      }

      // The matches of the current view, in order: where each begins and ends in the input.
      const matches: Array<[number, number]> = [];
      for (let i = 0; i < output.length; i++) {
        if (to[i] - from[i] > 1 && (matches.length === 0 || matches[matches.length - 1][0] !== from[i])) matches.push([from[i], to[i]]);
      }

      // The remaining rules can only move the cut back, and moving it can
      // bring another into play, so they are applied until none moves it.
      for (;;) {
        const before = cut;

        // Not inside a match of the current view.
        let low = 0;
        let high = matches.length;
        while (low < high) {
          const mid = (low + high) >> 1;
          if (matches[mid][1] <= cut) low = mid + 1;
          else high = mid;
        }
        if (low < matches.length && matches[low][0] < cut) cut = matches[low][0];

        // Not inside a run of token characters.
        while (cut > 0 && cut < end && isTokenCharAt(raw, cut - 1) && isTokenCharAt(raw, cut)) cut--;

        // Not inside an escape sequence, also when the rest of it is still
        // to come: what follows the cut would be read as text of its own.
        const sequence = ESCAPE_SEQUENCE_START.exec(raw.slice(Math.max(0, cut - ESCAPE_SEQUENCE_MAX), cut));
        if (sequence) cut -= sequence[0].length;

        // Not between the two halves of a character outside the BMP, also
        // when the second half is still to come.
        if (cut > 0 && (raw.charCodeAt(cut - 1) & 0xfc00) === 0xd800 && (cut === end || (raw.charCodeAt(cut) & 0xfc00) === 0xdc00)) cut--;

        if (cut === before) break;
      }

      pending = raw.slice(cut);
      pendingIsRun = run <= cut;
      pendingIsLine = lineStart <= cut;
      return output.slice(0, redactedBefore(cut));
    },
    end(): string {
      const out = redact(pending, patterns).output;
      pending = '';
      pendingIsRun = true;
      pendingIsLine = true;
      return out;
    },
  };
}

/** Length of the longest end of `text` that is the beginning, and not the whole, of one of `values`. */
function valuePrefixAtEnd(text: string, values: readonly string[]): number {
  let longest = 0;
  for (const value of values) {
    for (let k = Math.min(value.length - 1, text.length); k > longest; k--) {
      if (text.endsWith(value.slice(0, k))) { longest = k; break; }
    }
  }
  return longest;
}

/**
 * As `valuePrefixAtEnd`, for a value that arrives with terminal escape
 * sequences between its characters: how much of the end of `text`, escape
 * sequences included, is the beginning of such a value.
 */
function escapedValuePrefixAtEnd(text: string, values: readonly string[]): number {
  if (!text.includes('\u001b')) return 0;
  const { plain, at } = withoutEscapes(text, ESCAPE_SEQUENCE_OR_START);
  // Only as far back as the sequences between two characters stay short.
  if (plain.length === 0 || text.length - 1 - at[plain.length - 1] > ESCAPE_GAP_MAX) return 0;
  let near = plain.length - 1;
  while (near > 0 && at[near] - at[near - 1] - 1 <= ESCAPE_GAP_MAX) near--;
  const held = valuePrefixAtEnd(plain.slice(near), values);
  return held === 0 ? 0 : text.length - at[plain.length - held];
}

/**
 * Convenience: returns true iff any pattern matches the input.
 * Use when you only need to decide "block / pass" without rewriting.
 */
export function containsSecret(
  input: string,
  patterns: readonly SecretPattern[] = BUILTIN_PATTERNS
): boolean {
  if (typeof input !== 'string' || input.length === 0) return false;
  // Decided by what redact() would replace, so the two never disagree.
  return redact(input, patterns).findings.length > 0;
}

/**
 * Recursively redact secret-shaped strings in an arbitrary JSON-like value
 * (object / array / string / primitive). Useful for tool inputs/outputs that
 * arrive as parsed JSON.
 *
 * Numbers, booleans, null, undefined are returned unchanged.
 * Returns a deep copy — input is never mutated.
 */
export function redactDeep(
  value: unknown,
  patterns: readonly SecretPattern[] = BUILTIN_PATTERNS
): { output: unknown; findings: { kind: string; count: number }[] } {
  const aggregate = new Map<string, number>();

  function walk(v: unknown): unknown {
    if (typeof v === 'string') {
      // A file in base64 (a PDF an agent read) is no run of a token, and a
      // marker in its place would be a broken file.
      if (v.length > LONG_RUN_MAX && patterns === BUILTIN_PATTERNS && v.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v)) return v;
      const { output, findings } = redact(v, patterns);
      for (const f of findings) {
        aggregate.set(f.kind, (aggregate.get(f.kind) ?? 0) + f.count);
      }
      return output;
    }
    if (Array.isArray(v)) {
      return v.map(walk);
    }
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, vv] of Object.entries(v as Record<string, unknown>)) {
        out[k] = walk(vv);
      }
      return out;
    }
    return v;
  }

  const output = walk(value);
  const findings = Array.from(aggregate.entries()).map(([kind, count]) => ({ kind, count }));
  return { output, findings };
}
