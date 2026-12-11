/**
 * Unit tests for the secret-pattern redactor (packages/proxy/src/core/redactor/).
 *
 * Each pattern is hit with at least one positive case (must redact), at
 * least one negative case (must not false-match), and aggregate behavior
 * is covered via redactDeep.
 */

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { redact, redactDeep, containsSecret, BUILTIN_PATTERNS, buildValuePatterns, createStreamRedactor } from 'aquaman-core';

describe('redact (single string)', () => {
  describe('Anthropic API key', () => {
    it('redacts sk-ant- keys', () => {
      const { output, findings } = redact('export ANTHROPIC_API_KEY=sk-ant-api03-abc123def456ghi789jkl012mno345pqr678');
      expect(output).toContain('[REDACTED:anthropic-key]');
      expect(output).not.toMatch(/sk-ant-/);
      expect(findings).toEqual([{ kind: 'anthropic-key', count: 1 }]);
    });

    it('does not match short non-keys', () => {
      const { findings } = redact('sk-ant-short');
      expect(findings.find((f) => f.kind === 'anthropic-key')).toBeUndefined();
    });
  });

  describe('OpenAI API key', () => {
    it('redacts sk-... classic keys', () => {
      const { output } = redact('OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789');
      expect(output).toContain('[REDACTED:openai-key]');
    });

    it('redacts sk-proj- keys', () => {
      const { output } = redact('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz1234');
      expect(output).toContain('[REDACTED:openai-key]');
    });
  });

  describe('GitHub tokens', () => {
    it('redacts gh{p,o,u,s,r}_ tokens', () => {
      const samples = [
        'ghp_' + 'a'.repeat(36),
        'gho_' + 'b'.repeat(36),
        'ghu_' + 'c'.repeat(36),
        'ghs_' + 'd'.repeat(36),
        'ghr_' + 'e'.repeat(36),
      ];
      for (const s of samples) {
        const { output } = redact(`token=${s}`);
        expect(output).toContain('[REDACTED:github-token]');
        expect(output).not.toContain(s);
      }
    });

    it('redacts github_pat_ fine-grained tokens', () => {
      const fg = 'github_pat_' + 'A'.repeat(82);
      const { output } = redact(`gh_fg=${fg}`);
      expect(output).toContain('[REDACTED:github-fine-grained]');
    });
  });

  describe('Stripe key', () => {
    it('redacts sk_live_ and sk_test_', () => {
      const { output: liveOut } = redact('STRIPE_KEY=sk_live_' + 'a'.repeat(24));
      expect(liveOut).toContain('[REDACTED:stripe-key]');
      const { output: testOut } = redact('STRIPE_KEY=sk_test_' + 'b'.repeat(40));
      expect(testOut).toContain('[REDACTED:stripe-key]');
    });
  });

  describe('Slack token', () => {
    it('redacts xoxb-/xoxp-/xoxa-/xoxr-/xoxs-', () => {
      for (const prefix of ['xoxb', 'xoxp', 'xoxa', 'xoxr', 'xoxs']) {
        const token = `${prefix}-123456789-${'a'.repeat(20)}`;
        const { output } = redact(`SLACK=${token}`);
        expect(output).toContain('[REDACTED:slack-token]');
      }
    });
  });

  describe('AWS', () => {
    it('redacts AKIA-prefix access key IDs', () => {
      const { output } = redact('AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE');
      expect(output).toContain('[REDACTED:aws-access-key-id]');
    });

    it('redacts ASIA-prefix STS access key IDs', () => {
      const { output } = redact('AWS_ACCESS_KEY_ID=ASIAIOSFODNN7EXAMPLE');
      expect(output).toContain('[REDACTED:aws-access-key-id]');
    });

    it('redacts contextual aws_secret_access_key=... values', () => {
      const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY=';
      const { output } = redact(`aws_secret_access_key = ${secret}`);
      expect(output).toContain('[REDACTED:aws-secret-access-key]');
    });

    it.each(['+', '/'])('redacts a secret access key that ends in %s', (last) => {
      const { output } = redact(`AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKE${last}\n`);
      expect(output).toBe('[REDACTED:aws-secret-access-key]\n');
    });

    it('a run of eyJ- that is no token is read in linear time', () => {
      const started = Date.now();
      expect(redact('eyJ-'.repeat(50_000)).output).toBe('eyJ-'.repeat(50_000));
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('a value that holds another injected value is replaced whole, whichever was given first', () => {
      const url = 'postgres://admin:s3cretPassw0rd@db.internal:5432/app';
      for (const values of [['s3cretPassw0rd', url], [url, 's3cretPassw0rd']]) {
        expect(redact(`DATABASE_URL=${url}`, buildValuePatterns(values)).output).toBe('DATABASE_URL=[REDACTED:injected-value]');
      }
    });

    describe('an injected value as real tools print it', () => {
      const value = 'q7RkP2mXw9LbT4hJcN8sVfY3zAeU6dGiQ1oHtZ5x';
      const symbols = 'Tr0ub4dor&3!(x)*';
      const patterns = buildValuePatterns([value, symbols]);
      const tool = (cmd: string, args: string[], input: string) => spawnSync(cmd, args, { input, encoding: 'utf-8' }).stdout;

      it.each([
        ['xxd -p', 'xxd', ['-p']],
        ['od -An -tx1', 'od', ['-An', '-tx1']],
      ])('%s: nothing of the value is left', (_name, cmd, args) => {
        const printed = tool(cmd, args, value);
        // Not every machine has the tool (a slim container has no xxd).
        if (typeof printed !== 'string' || printed === '') return;
        expect(printed.replace(/\s/g, '')).toContain(Buffer.from(value).toString('hex'));
        const { output } = redact(`before\n${printed}after\n`, patterns);
        expect(output).toContain('[REDACTED:injected-value]');
        expect(output.replace(/\s/g, '')).not.toContain(Buffer.from(value).toString('hex').slice(0, 12));
        expect(output.replace(/\s/g, '')).not.toContain(Buffer.from(value).toString('hex').slice(-12));
      });

      it('base64 on one line is a form; base64 wrapped over lines is not one, in a whole text and in a stream alike', () => {
        const encoded = Buffer.from(`user-name-of-some-length:${value}`).toString('base64');
        expect(redact(`Authorization: Basic ${encoded}\ndone\n`, patterns).output).not.toContain(encoded.slice(30, 50));
        const wrapped = `${encoded.replace(/(.{20})/g, '$1\n')}\n`;
        const whole = redact(wrapped, patterns).output;
        expect(whole).toBe(wrapped);
        const stream = createStreamRedactor(patterns, 0, [value]);
        expect(wrapped.split('\n').map((line, i, all) => stream.push(i < all.length - 1 ? `${line}\n` : line)).join('') + stream.end()).toBe(whole);
      });

      it.each([
        ['every reserved character encoded, capitals', 'Tr0ub4dor%263%21%28x%29%2A'],
        ['the same in lower case', 'Tr0ub4dor%263%21%28x%29%2a'],
        ['only what encodeURIComponent encodes', 'Tr0ub4dor%263!(x)*'],
        ['every character encoded', [...symbols].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('')],
      ])('percent-encoded, %s', (_name, form) => {
        expect(redact(`GET /login?password=${form}&next=1`, patterns).output).toBe('GET /login?password=[REDACTED:injected-value]&next=1');
      });

      it('a space written as +', () => {
        expect(redact('q=my+secret+pass+phrase&x=1', buildValuePatterns(['my secret pass phrase'])).output).toBe('q=[REDACTED:injected-value]&x=1');
      });

      it('text that only resembles a form is left alone', () => {
        const text = 'Tr0ub4dor%26 and 71 37 52 6b 50 and cTdSa1AybVh3\nOUxiVDRo';
        expect(redact(text, patterns).output).toBe(text);
      });
    });

    it('a value with half of a surrogate pair in it is still a value to look for', () => {
      const value = 'abc\ud800defghijkl';
      expect(redact(`x ${value} y`, buildValuePatterns([value])).output).toBe('x [REDACTED:injected-value] y');
    });

    it('does not false-positive an arbitrary 40-char string', () => {
      const { findings } = redact('hash: 5d41402abc4b2a76b9719d911017c592ABCDEFGH');
      expect(findings.find((f) => f.kind === 'aws-secret-access-key')).toBeUndefined();
    });
  });

  describe('Google API key', () => {
    it('redacts AIza... keys', () => {
      const key = 'AIzaSy' + 'D'.repeat(33); // 39 chars total
      const { output } = redact(`GOOGLE_API_KEY=${key}`);
      expect(output).toContain('[REDACTED:google-api-key]');
    });
  });

  describe('GitLab PAT', () => {
    it('redacts glpat- tokens', () => {
      const { output } = redact('GL=glpat-abcdefghijklmnopqrstuv');
      expect(output).toContain('[REDACTED:gitlab-pat]');
    });

    it('redacts glrt- runner tokens', () => {
      const { output } = redact('RUNNER=glrt-t1_abcdefghijklmnopqrstuv');
      expect(output).toContain('[REDACTED:gitlab-runner-token]');
      expect(output).not.toContain('glrt-');
    });

    it('redacts gloas- OAuth application secrets', () => {
      const { output } = redact('SECRET=gloas-' + 'f'.repeat(64));
      expect(output).toContain('[REDACTED:gitlab-oauth-secret]');
      expect(output).not.toContain('gloas-');
    });
  });

  describe('npm token', () => {
    it('redacts npm_ tokens', () => {
      const { output } = redact('npm_token=npm_' + 'a'.repeat(36));
      expect(output).toContain('[REDACTED:npm-token]');
    });
  });

  describe('JWT', () => {
    it('redacts three-segment base64url tokens', () => {
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
      const { output } = redact(`bearer ${jwt}`);
      expect(output).toContain('[REDACTED:jwt]');
    });
  });

  describe('PEM private key block', () => {
    it('redacts the full BEGIN/END block', () => {
      const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...\n-----END PRIVATE KEY-----';
      const { output, findings } = redact(`config: ${pem}`);
      expect(output).toContain('[REDACTED:private-key]');
      expect(output).not.toContain('BEGIN PRIVATE KEY');
      expect(findings.find((f) => f.kind === 'private-key')?.count).toBe(1);
    });

    it('redacts RSA / OPENSSH / EC variants', () => {
      for (const kind of ['RSA', 'OPENSSH', 'EC']) {
        const pem = `-----BEGIN ${kind} PRIVATE KEY-----\nfakebody\n-----END ${kind} PRIVATE KEY-----`;
        const { output } = redact(pem);
        expect(output).toBe('[REDACTED:private-key]');
      }
    });
  });

  describe('Bearer header', () => {
    it('redacts Authorization: Bearer ...', () => {
      const { output } = redact('Authorization: Bearer abc123def456ghi789jkl');
      expect(output).toContain('[REDACTED:bearer-token]');
    });
  });

  describe('aquaman placeholder', () => {
    it('redacts the literal aquaman-proxy-managed marker (defensive)', () => {
      const { output } = redact('key: aquaman-proxy-managed');
      expect(output).toContain('[REDACTED:aquaman-placeholder]');
    });
  });

  describe('multiple matches', () => {
    it('redacts every match of every pattern', () => {
      // Built via concat so the literal Stripe-shaped string never appears
      // in source — GitHub push protection's secret scanner pattern-matches
      // committed literals like `sk_live_<24chars>` and rejects the push.
      const input = 'GH=ghp_' + 'a'.repeat(36) + ' STRIPE=sk_live_' + 'b'.repeat(24);
      const { output, findings } = redact(input);
      expect(output).toContain('[REDACTED:github-token]');
      expect(output).toContain('[REDACTED:stripe-key]');
      const githubCount = findings.find((f) => f.kind === 'github-token')?.count;
      const stripeCount = findings.find((f) => f.kind === 'stripe-key')?.count;
      expect(githubCount).toBe(1);
      expect(stripeCount).toBe(1);
    });
  });

  describe('edge cases', () => {
    it('returns input unchanged when empty', () => {
      expect(redact('').output).toBe('');
      expect(redact('').findings).toEqual([]);
    });

    it('returns input unchanged when no patterns match', () => {
      const { output, findings } = redact('hello world, no secrets here');
      expect(output).toBe('hello world, no secrets here');
      expect(findings).toEqual([]);
    });

    it('handles non-string input defensively', () => {
      // @ts-expect-error: testing non-string path
      const result = redact(null);
      expect(result.output).toBe(null);
      expect(result.findings).toEqual([]);
    });

    it('does not mutate input string', () => {
      const input = 'key=ghp_' + 'a'.repeat(36);
      const before = input;
      redact(input);
      expect(input).toBe(before);
    });
  });
});

describe('Atlassian API token', () => {
  // Atlassian API tokens have a documented prefix; pattern is defense-in-depth
  // for tokens not injected through aquaman (e.g., hardcoded in code).
  // Real tokens start with the literal 8-char sentinel "ATATT3xF" and run
  // ~190 chars total.
  it('redacts ATATT3xF-prefixed tokens', () => {
    const sample = 'CONFLUENCE_TOKEN=ATATT3xF' + 'A'.repeat(180) + '=ABCD1234';
    const { output, findings } = redact(sample);
    expect(output).toContain('[REDACTED:atlassian-token]');
    expect(output).not.toContain('ATATT3xF');
    expect(findings.find((f) => f.kind === 'atlassian-token')?.count).toBe(1);
  });

  it('does not match a bare ATATT3xF without the rest', () => {
    const { findings } = redact('ATATT3xF');  // too short
    expect(findings.find((f) => f.kind === 'atlassian-token')).toBeUndefined();
  });
});

describe('buildValuePatterns', () => {
  it('produces patterns for each non-empty value, the literal one first, and none for an empty one', () => {
    const patterns = buildValuePatterns(['hello', 'world', '']);
    // Each form of a value is a pattern of its own and carries the value's expression.
    expect([...new Set(patterns.map((p) => p.regex.source))]).toEqual(['hello', 'world']);
    for (const p of patterns) expect(p.find).toBeTypeOf('function');
    expect(patterns[0].regex.source).toBe('hello');
    expect(buildValuePatterns([''])).toEqual([]);
    for (const p of patterns) {
      expect(p.kind).toBe('injected-value');
      expect(p.regex.flags).toContain('g');
    }
  });

  it('takes a value of any length: 20,000 characters, as it is and with colour codes inside it', () => {
    const value = `kubeconfig ${'certificate-data: Zm9vYmFy '.repeat(800)}end`;
    expect(value.length).toBeGreaterThan(20_000);
    const patterns = [...buildValuePatterns([value]), ...BUILTIN_PATTERNS];
    expect(redact(`a ${value} b`, patterns).output).toBe('a [REDACTED:injected-value] b');
    const coloured = `${value.slice(0, 9000)}\u001b[01;31m\u001b[K${value.slice(9000, 9010)}\u001b[m\u001b[K${value.slice(9010)}`;
    expect(redact(`a ${coloured} b`, patterns).output).toBe('a [REDACTED:injected-value] b');
  });

  it('redacts a value that has NO recognizable shape (the whole point)', () => {
    // Dummy value that doesn't match ANY BUILTIN pattern. Without value-based
    // redaction this would leak through.
    const value = 'dummy-xyz-12345-no-shape';
    const patterns = [...buildValuePatterns([value]), ...BUILTIN_PATTERNS];
    const { output, findings } = redact(`leaked: ${value}`, patterns);
    expect(output).toBe('leaked: [REDACTED:injected-value]');
    expect(findings.find((f) => f.kind === 'injected-value')?.count).toBe(1);
  });

  it('escapes regex metacharacters so values with . * + ? etc. still match literally', () => {
    const value = 'a.b*c+d?e(f)g[h]i$j^k|l\\m/n';
    const patterns = buildValuePatterns([value]);
    const { output } = redact(`x ${value} y`, patterns);
    expect(output).toBe('x [REDACTED:injected-value] y');
  });

  it('redacts every occurrence in one pass (global flag)', () => {
    const value = 'sekret';
    const patterns = buildValuePatterns([value]);
    const { output, findings } = redact(`${value}-then-${value}-and-${value}`, patterns);
    expect(output).toBe('[REDACTED:injected-value]-then-[REDACTED:injected-value]-and-[REDACTED:injected-value]');
    expect(findings[0].count).toBe(3);
  });

  it('value patterns run before BUILTIN_PATTERNS so the kind tag stays "injected-value"', () => {
    // A value that ALSO happens to match a builtin pattern. The caller-supplied
    // pattern should win because we prepend it.
    const value = 'sk-ant-' + 'X'.repeat(40);
    const patterns = [...buildValuePatterns([value]), ...BUILTIN_PATTERNS];
    const { output, findings } = redact(`leaked: ${value}`, patterns);
    expect(output).toBe('leaked: [REDACTED:injected-value]');
    expect(findings.find((f) => f.kind === 'anthropic-key')).toBeUndefined();
  });

  it('skips empty and whitespace-only values to avoid matching everything', () => {
    expect(buildValuePatterns([])).toHaveLength(0);
    expect(buildValuePatterns([''])).toHaveLength(0);
    expect(buildValuePatterns(['   '])).toHaveLength(0);
  });
});

describe('containsSecret', () => {
  it('returns true when any pattern matches', () => {
    expect(containsSecret('ghp_' + 'x'.repeat(36))).toBe(true);
    expect(containsSecret('AKIAIOSFODNN7EXAMPLE')).toBe(true);
  });

  it('returns false on safe input', () => {
    expect(containsSecret('hello world')).toBe(false);
    expect(containsSecret('')).toBe(false);
  });

  it('respects custom pattern list', () => {
    // Only the github-token pattern in the custom list
    const ghOnly = BUILTIN_PATTERNS.filter((p) => p.kind === 'github-token');
    expect(containsSecret('AKIAIOSFODNN7EXAMPLE', ghOnly)).toBe(false);
    expect(containsSecret('ghp_' + 'a'.repeat(36), ghOnly)).toBe(true);
  });
});

describe('redactDeep', () => {
  it('redacts strings inside an object', () => {
    const { output, findings } = redactDeep({
      anthropic: 'sk-ant-' + 'a'.repeat(40),
      ok: 'hello',
      nested: { github: 'ghp_' + 'b'.repeat(36) },
    });
    expect((output as any).anthropic).toContain('[REDACTED:anthropic-key]');
    expect((output as any).nested.github).toContain('[REDACTED:github-token]');
    expect((output as any).ok).toBe('hello');
    expect(findings.length).toBeGreaterThanOrEqual(2);
  });

  it('redacts strings inside an array', () => {
    const { output } = redactDeep([
      'ghp_' + 'a'.repeat(36),
      'safe',
      ['nested', 'AKIAIOSFODNN7EXAMPLE'],
    ]);
    const arr = output as string[];
    expect(arr[0]).toContain('[REDACTED:github-token]');
    expect(arr[1]).toBe('safe');
    expect((arr[2] as unknown as string[])[1]).toContain('[REDACTED:aws-access-key-id]');
  });

  it('returns numbers, booleans, null, undefined unchanged', () => {
    const input = { a: 42, b: true, c: null, d: undefined, e: 3.14 };
    const { output } = redactDeep(input);
    expect(output).toEqual(input);
  });

  it('does not mutate input', () => {
    const input = { token: 'ghp_' + 'a'.repeat(36) };
    const before = { ...input };
    redactDeep(input);
    expect(input).toEqual(before);
  });

  it('aggregates counts across nested matches', () => {
    const { findings } = redactDeep([
      'ghp_' + 'a'.repeat(36),
      { x: 'ghp_' + 'b'.repeat(36) },
      'ghp_' + 'c'.repeat(36),
    ]);
    const gh = findings.find((f) => f.kind === 'github-token');
    expect(gh?.count).toBe(3);
  });
});

describe('createStreamRedactor with the literal values', () => {
  const value = 'vault-value-that-must-not-appear-0042';
  const other = 'vault-other';
  const multiline = 'first-line-of-a-key\nsecond-line-of-a-key';
  const all = [value, other, multiline];
  const patterns = [...buildValuePatterns(all), ...BUILTIN_PATTERNS];
  const run = (chunks: string[]) => {
    const r = createStreamRedactor(patterns, 0, all);
    return chunks.map((c) => r.push(c)).join('') + r.end();
  };

  it('writes a finished line at once, with nothing kept back', () => {
    const r = createStreamRedactor(patterns, 0, all);
    const line = '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n';
    expect(r.push(line)).toBe(line);
    expect(r.end()).toBe('');
  });

  it('keeps back the end of a finished line only while it could be the start of a value', () => {
    const r = createStreamRedactor(patterns, 0, all);
    // The end of the line is held, and with it the line: nothing of a line is written before its end is settled.
    expect(r.push('x first-line-of-a-key\n')).toBe('');
    expect(r.push('unrelated\n')).toBe('x first-line-of-a-key\nunrelated\n');
  });

  for (const v of all) {
    it(`redacts ${JSON.stringify(v.slice(0, 16))}... split at every position`, () => {
      const text = `before ${v} after\n`;
      for (let cut = 1; cut < text.length; cut++) {
        expect(run([text.slice(0, cut), text.slice(cut)]), `cut at ${cut}`).toBe('before [REDACTED:injected-value] after\n');
      }
    });

    it(`redacts ${JSON.stringify(v.slice(0, 16))}... delivered one character at a time`, () => {
      expect(run([...`a\n${v}\nb=${v}\n`])).toBe('a\n[REDACTED:injected-value]\nb=[REDACTED:injected-value]\n');
    });
  }

  it('redacts a value that begins like another one and then differs', () => {
    // "vault-" starts both; the text goes on as the longer value.
    const text = `k=${value}\n`;
    for (let cut = 1; cut < text.length; cut++) {
      expect(run([text.slice(0, cut), text.slice(cut)])).toBe('k=[REDACTED:injected-value]\n');
    }
  });

  it('loses nothing and changes nothing when there is nothing to redact', () => {
    const text = Array.from({ length: 500 }, (_, i) => `row ${i} vault- first-line ${'x'.repeat(40)}`).join('\n') + '\n';
    expect(run(text.match(/[\s\S]{1,131}/g)!)).toBe(text);
  });

  it('ignores an empty value instead of holding everything back', () => {
    const r = createStreamRedactor(BUILTIN_PATTERNS, 0, ['', '   ']);
    expect(r.push('plain line\n')).toBe('plain line\n');
  });
});

describe('createStreamRedactor', () => {
  const value = 'vault-value-that-must-not-appear-0042';
  const patterns = [...buildValuePatterns([value]), ...BUILTIN_PATTERNS];
  const run = (chunks: string[]) => {
    const r = createStreamRedactor(patterns, value.length);
    return chunks.map((c) => r.push(c)).join('') + r.end();
  };

  it('redacts a value split across chunks at every possible position', () => {
    const text = `before ${value} after\n`;
    for (let cut = 1; cut < text.length; cut++) {
      const out = run([text.slice(0, cut), text.slice(cut)]);
      expect(out, `cut at ${cut}`).toBe('before [REDACTED:injected-value] after\n');
    }
  });

  it('redacts a value delivered one character at a time', () => {
    const out = run([...`x=${value};y=${value}\n`]);
    expect(out).toBe('x=[REDACTED:injected-value];y=[REDACTED:injected-value]\n');
  });

  it('redacts a shape-based secret split inside a line', () => {
    const key = 'sk-ant-api03-' + 'A'.repeat(95);
    const out = run([`key=${key.slice(0, 40)}`, `${key.slice(40)}\nnext line\n`]);
    expect(out).not.toContain(key.slice(0, 40));
    expect(out).toContain('next line');
  });

  it('writes nothing it has not finished checking, and loses nothing', () => {
    const r = createStreamRedactor(patterns, value.length);
    const first = r.push('line one\nline t');
    expect(first.startsWith('line one\n') || first === '').toBe(true);
    expect(first + r.push('wo\n') + r.end()).toBe('line one\nline two\n');
  });

  it('passes long output through unchanged when there is nothing to redact', () => {
    const text = Array.from({ length: 2000 }, (_, i) => `row ${i} ${'x'.repeat(50)}`).join('\n') + '\n';
    const chunks = text.match(/[\s\S]{1,777}/g)!;
    expect(run(chunks)).toBe(text);
  });
});

/**
 * The part a stream redactor keeps back is kept as it arrived. The beginning
 * of an injected value can match a builtin pattern on its own (the first half
 * of an API key is still key-shaped). If that part were stored redacted, the
 * text would no longer end like the beginning of the value, and the rest of
 * the value would be written when it arrived.
 */
describe('createStreamRedactor: an injected value whose beginning has a builtin shape', () => {
  const tail = (n: number) => Array.from({ length: n }, (_, i) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[(i * 7 + 3) % 62]).join('');

  const VALUES: Array<[string, string]> = [
    ['an Anthropic key', `sk-ant-api03-${tail(95)}`],
    ['an OpenAI project key', `sk-proj-${tail(120)}`],
    ['a Slack bot token', `xoxb-1234567890-1234567890123-${tail(24)}`],
    ['a GitLab token', `glpat-${tail(40)}`],
    ['a GitHub token', `ghp_${tail(60)}`],
  ];

  /** exec's own wiring: value patterns first, then the builtin ones, the literal values handed over. */
  const run = (value: string, chunks: string[]) => {
    const r = createStreamRedactor([...buildValuePatterns([value]), ...BUILTIN_PATTERNS], value.length, [value]);
    return chunks.map((c) => r.push(c)).join('') + r.end();
  };

  /** Whether 12 or more consecutive characters of the value reached the output. */
  const leaks = (value: string, out: string): boolean => {
    for (let i = 0; i + 12 <= value.length; i++) if (out.includes(value.slice(i, i + 12))) return true;
    return false;
  };

  for (const [name, value] of VALUES) {
    const text = `KEY=${value}\nnext line\n`;

    it(`${name} cut at every position: no 12 characters of it are written`, () => {
      const bad: number[] = [];
      for (let cut = 1; cut < text.length; cut++) {
        if (leaks(value, run(value, [text.slice(0, cut), text.slice(cut)]))) bad.push(cut);
      }
      expect(bad).toEqual([]);
    });

    it(`${name} cut twice, at every pair of positions: no 12 characters of it are written`, () => {
      const bad: Array<[number, number]> = [];
      for (let a = 1; a < text.length; a++) {
        for (let b = a + 1; b < text.length; b++) {
          if (leaks(value, run(value, [text.slice(0, a), text.slice(a, b), text.slice(b)]))) bad.push([a, b]);
        }
      }
      expect(bad).toEqual([]);
    });

    it(`${name} cut at every position: what is written is what one piece gives`, () => {
      const whole = run(value, [text]);
      expect(whole).toBe('KEY=[REDACTED:injected-value]\nnext line\n');
      for (let cut = 1; cut < text.length; cut++) {
        expect(run(value, [text.slice(0, cut), text.slice(cut)])).toBe(whole);
      }
    });
  }

  it('a value cut after its key-shaped beginning is one marker, not a builtin marker and the rest', () => {
    const value = VALUES[0][1];
    expect(run(value, [`KEY=${value.slice(0, 50)}`, `${value.slice(50)}\n`])).toBe('KEY=[REDACTED:injected-value]\n');
  });
});

describe('createStreamRedactor: a match that is still arriving is kept whole, inside the holdback bounds', () => {
  const stream = (chunks: string[], patterns = BUILTIN_PATTERNS) => {
    const r = createStreamRedactor(patterns, 0, []);
    const written = chunks.map((c) => r.push(c));
    return { written, out: written.join('') + r.end() };
  };

  it('a token still growing at the end of a line longer than the line holdback stays whole', () => {
    const token = `sk-ant-${'a1B2'.repeat(40)}`;
    const line = `${'x'.repeat(6000)} ${token}`;
    for (const cut of [line.length - 150, line.length - 100, line.length - 40, line.length - 1]) {
      const { out } = stream([line.slice(0, cut), `${line.slice(cut)}\n`]);
      expect(out).toBe(`${'x'.repeat(6000)} [REDACTED:anthropic-key]\n`);
    }
  });

  it('a token longer than the line holdback, delivered in small pieces, is one marker', () => {
    const token = `sk-ant-${'a1B2'.repeat(2500)}`;
    const chunks: string[] = [];
    const text = `id=${token} done\n`;
    for (let i = 0; i < text.length; i += 700) chunks.push(text.slice(i, i + 700));
    expect(stream(chunks).out).toBe('id=[REDACTED:anthropic-key] done\n');
  });

  it('a private key block whose lines arrive one chunk each is redacted whole', () => {
    const lines = ['before', '-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAA', 'QyNTUxOQAAACDh6vG0', '-----END OPENSSH PRIVATE KEY-----', 'after'];
    const { written, out } = stream(lines.map((l) => `${l}\n`));
    expect(out).toBe('before\n[REDACTED:private-key]\nafter\n');
    // The line before the block is not kept waiting for it.
    expect(written[0]).toBe('before\n');
  });

  it('a BEGIN line followed by more key material than is held for a block is a key: its marker is written and the rest is dropped as it arrives', () => {
    const r = createStreamRedactor(BUILTIN_PATTERNS, 0, []);
    let written = r.push('-----BEGIN PRIVATE KEY-----\n');
    expect(written).toBe('');
    for (let i = 0; i < 80; i++) written += r.push(`${'m'.repeat(1023)}\n`);
    written += r.push('after the key\n');
    expect(written).toBe('[REDACTED:private-key]after the key\n');
    expect(r.end()).toBe('');
    expect(redact(`-----BEGIN PRIVATE KEY-----\n${`${'m'.repeat(1023)}\n`.repeat(80)}after the key\n`).output).toBe('[REDACTED:private-key]after the key\n');
  });

  it('a BEGIN line that is never closed, with less after it than that, is written when the text ends', () => {
    const r = createStreamRedactor(BUILTIN_PATTERNS, 0, []);
    const text = `-----BEGIN PRIVATE KEY-----\n${`${'m'.repeat(1023)}\n`.repeat(20)}`;
    expect(r.push(text)).toBe('');
    expect(r.end()).toBe(text);
    expect(redact(text).output).toBe(text);
  });

  it('text around a match is written unchanged and in order, at every cut', () => {
    const text = `a ghp_${'Z9'.repeat(20)} b\nc xoxb-123456789012-abcdefghij d\ne\n`;
    const whole = stream([text]).out;
    expect(whole).toBe('a [REDACTED:github-token] b\nc [REDACTED:slack-token] d\ne\n');
    for (let cut = 1; cut < text.length; cut++) {
      expect(stream([text.slice(0, cut), text.slice(cut)]).out).toBe(whole);
    }
  });
});

describe('an injected value in forms found by review', () => {
  const both = (text: string, values: string[]) => {
    const patterns = [...buildValuePatterns(values), ...BUILTIN_PATTERNS];
    const whole = redact(text, patterns).output;
    for (const size of [1, 3, 7, text.length]) {
      const stream = createStreamRedactor(patterns, 0, values);
      let out = '';
      for (let at = 0; at < text.length; at += size) out += stream.push(text.slice(at, at + size));
      expect(out + stream.end(), `in pieces of ${size}`).toBe(whole);
    }
    return whole;
  };

  // The shape of a client secret some identity providers issue: nothing in it an ordinary encoder touches but `~`.
  const unreserved = 'abc8Q' + '~dEfGhIjKlMnOpQrStUvWxYz0123456789_.-';
  it.each([
    ['an encoder that encodes `~` (Java, PHP)', unreserved.replace('~', '%7E')],
    ['the same in lower case', unreserved.replace('~', '%7e')],
    ['an encoder that encodes every byte', [...unreserved].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('')],
  ])('a value of unreserved characters only, percent-encoded by %s', (_name, form) => {
    expect(both(`client_id=app&client_secret=${form}&grant_type=client_credentials\n`, [unreserved])).toBe('client_id=app&client_secret=[REDACTED:injected-value]&grant_type=client_credentials\n');
  });

  const value = 'hunter2-S3cretPassw0rd';
  it.each([
    ['what `tput sgr0` prints for xterm', '\u001b(B\u001b[m'],
    ['sgr0 with shift in', '\u001b[m\u000f'],
    ['a truecolor foreground and background in one sequence', '\u001b[38;2;255;255;255;48;2;100;100;100m'],
    ['colon sub-parameters', '\u001b[4:3m'],
    ['a private-mode sequence', '\u001b[?25l'],
  ])('with %s between two of its characters', (_name, sequence) => {
    const out = both(`found: ${value.slice(0, 8)}${sequence}${value.slice(8)}\n`, [value]);
    expect(out).toBe('found: [REDACTED:injected-value]\n');
  });

  it('an OSC hyperlink between two characters is not one of the forms, in a whole text and a stream alike', () => {
    const text = `found: ${value.slice(0, 8)}\u001b]8;;https://example.com\u001b\\${value.slice(8)}\n`;
    expect(both(text, [value])).toBe(text);
  });
});

