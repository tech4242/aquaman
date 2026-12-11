/**
 * Request-level policy enforcement for aquaman proxy
 *
 * Evaluates method + path rules per service before credential injection.
 * Denied requests never get real credentials.
 */

export interface PolicyRule {
  method: string;
  path: string;
  action: 'allow' | 'deny';
  /** For an AWS request: the signing name the rule is for (`s3`, `dynamodb`). An allow rule without one allows no AWS request. */
  awsService?: string;
  /** For an AWS request that names an action (`X-Amz-Target`, an `Action` parameter): the actions the rule is for, `*` for all. */
  awsActions?: string[];
}

/** What an AWS request is beyond its method and path: the service it is signed for and, where the API has one, the action it names. */
export interface AwsRequest {
  service: string;
  action?: string;
}

/**
 * Whether a rule is about this request at all, before its method and path
 * are compared. Many AWS APIs have one path for every action and every
 * service answers on `/`, so for an AWS request a rule also has to be about
 * the service, and about the action when the request names one. An allow
 * rule that does not say which service, or which actions, allows none of
 * them; a deny rule that does not say denies all of them.
 */
function ruleIsAbout(rule: PolicyRule, aws: AwsRequest | undefined): boolean {
  if (!aws) return rule.awsService === undefined && rule.awsActions === undefined;
  if (rule.awsService !== undefined && rule.awsService !== aws.service) return false;
  if (rule.awsService === undefined && rule.action === 'allow') return false;
  if (aws.action === undefined) return rule.awsActions === undefined;
  if (rule.awsActions === undefined) return rule.action === 'deny';
  if (rule.awsActions.includes('*')) return true;
  return rule.action === 'deny'
    ? rule.awsActions.some((a) => a.toLowerCase() === aws.action!.toLowerCase())
    : rule.awsActions.includes(aws.action);
}

export interface ServicePolicy {
  defaultAction: 'allow' | 'deny';
  rules: PolicyRule[];
  /**
   * The upstream carries out a method that a request body names (a `_method`
   * field, as Rack, Rails, Symfony, Laravel and Phoenix apps do). Only then
   * is a body read for one, and one that cannot be read refused. The method
   * line, the override headers and a `_method` query parameter are read for
   * every service that has rules.
   */
  methodInBody?: boolean;
}

export type PolicyConfig = Record<string, ServicePolicy>;

/**
 * Match a glob pattern against a URL path using segment-based matching.
 *
 * - `**` matches zero or more whole path segments
 * - `*` within a segment is a substring wildcard (shell-glob style):
 *   `admin.*` matches `admin.users.list`
 * - An exact segment `foo` matches only `foo`
 */
export function matchPathPattern(pattern: string, urlPath: string): boolean {
  // Normalize: strip leading slash, split on /
  const patternParts = pattern.replace(/^\//, '').replace(/\/$/, '').split('/').filter(Boolean);
  const pathParts = urlPath.replace(/^\//, '').replace(/\/$/, '').split('/').filter(Boolean);

  return matchSegments(patternParts, 0, pathParts, 0);
}

function matchSegments(
  pattern: string[], pi: number,
  path: string[], si: number
): boolean {
  while (pi < pattern.length && si < path.length) {
    const seg = pattern[pi];

    if (seg === '**') {
      // ** matches zero or more whole segments
      // Try matching the rest of pattern against every suffix of path
      for (let skip = si; skip <= path.length; skip++) {
        if (matchSegments(pattern, pi + 1, path, skip)) return true;
      }
      return false;
    }

    // Match single segment (may contain * as substring wildcard)
    if (!matchSegment(seg, path[si])) return false;
    pi++;
    si++;
  }

  // Consume trailing ** patterns (they match zero segments)
  while (pi < pattern.length && pattern[pi] === '**') pi++;

  return pi === pattern.length && si === path.length;
}

function matchSegment(pattern: string, segment: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === segment;

  // Convert segment pattern to regex: * → .*
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(segment);
}

/**
 * A path as a deny rule compares it. Upstream routers differ in what they
 * take to be the same path, and a deny rule has to hold for all of them, so
 * each segment is reduced to what the most lenient of them would read:
 *
 *   - Unicode compatibility forms become their plain letters (NFKC), so a
 *     full-width or ligature spelling of `admin` is `admin`;
 *   - case is ignored;
 *   - dots and white space at the end of a segment are dropped, as servers
 *     on Windows file-name rules (IIS) and some frameworks do.
 *
 * Only the deny side is folded, so folding can only deny more. A segment that
 * is nothing but dots and spaces folds to an empty one, which the matcher
 * skips as an upstream that trims it would.
 */
const DOT_OR_SPACE = /[.\s\u00a0\u200b\ufeff]/u;

/** The segment without the dots and white space it ends in. One pass from the end, whatever the segment holds. */
function withoutTrailingDotsAndSpace(segment: string): string {
  let end = segment.length;
  while (end > 0 && DOT_OR_SPACE.test(segment[end - 1])) end--;
  return segment.slice(0, end);
}

export function denyFold(path: string): string {
  return path
    .split('/')
    .map((segment) => withoutTrailingDotsAndSpace(segment.normalize('NFKC').toLowerCase()))
    .join('/');
}

/**
 * Evaluate policy for a request. Returns whether the request is allowed
 * and the rule that matched (if any).
 *
 * First-match-wins: rules are evaluated top-to-bottom.
 * If no rule matches, defaultAction applies.
 */
export function matchPolicy(
  service: string,
  method: string,
  remainingPath: string,
  config: PolicyConfig,
  aws?: AwsRequest
): { allowed: boolean; matchedRule?: PolicyRule } {
  const servicePolicy = config[service];
  if (!servicePolicy) {
    return { allowed: true };
  }

  for (const rule of servicePolicy.rules) {
    const methodMatches = rule.method === '*' || rule.method.toUpperCase() === method.toUpperCase();
    if (!methodMatches) continue;
    if (!ruleIsAbout(rule, aws)) continue;

    // A deny rule is matched on the folded form of both sides (`denyFold()`),
    // so a spelling an upstream reads as the denied path does not pass the
    // rule. Allow rules stay exact, because loosening them would let through
    // paths nobody wrote a rule for.
    const pathMatches = rule.action === 'deny'
      ? matchPathPattern(denyFold(rule.path), denyFold(remainingPath))
      : matchPathPattern(rule.path, remainingPath);
    if (pathMatches) {
      return {
        allowed: rule.action === 'allow',
        matchedRule: rule
      };
    }
  }

  return {
    allowed: servicePolicy.defaultAction === 'allow'
  };
}

/**
 * Extract and return PolicyConfig from a WrapperConfig's policy field.
 * Returns empty config if no policy is set.
 */
export function loadPolicyFromConfig(config: { policy?: Record<string, any> }): PolicyConfig {
  if (!config.policy) return {};

  const result: PolicyConfig = {};
  for (const [service, sp] of Object.entries(config.policy)) {
    result[service] = {
      defaultAction: sp.defaultAction === 'deny' ? 'deny' : 'allow',
      rules: Array.isArray(sp.rules) ? sp.rules.map((r: any) => ({
        method: String(r.method || '*'),
        path: String(r.path || '/'),
        action: r.action === 'allow' ? 'allow' : 'deny',
        ...(typeof r.awsService === 'string' ? { awsService: r.awsService } : {}),
        ...(Array.isArray(r.awsActions) ? { awsActions: r.awsActions.map(String) } : {})
      })) : [],
      ...(sp.methodInBody === true ? { methodInBody: true } : {})
    };
  }
  return result;
}

/**
 * Validate a PolicyConfig. Returns errors for invalid rules.
 */
export function validatePolicyConfig(policy: PolicyConfig): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  for (const [service, sp] of Object.entries(policy)) {
    if (sp.defaultAction !== 'allow' && sp.defaultAction !== 'deny') {
      errors.push(`service "${service}" has invalid defaultAction "${sp.defaultAction}" (expected "allow" or "deny")`);
    }

    for (let i = 0; i < sp.rules.length; i++) {
      const rule = sp.rules[i];
      if (rule.action !== 'allow' && rule.action !== 'deny') {
        errors.push(`rule ${i + 1} for "${service}" has unknown action "${rule.action}" (expected "allow" or "deny")`);
      }
      if (!rule.path.startsWith('/')) {
        errors.push(`rule ${i + 1} for "${service}" has path "${rule.path}" that doesn't start with /`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Default policy presets for common services. Conservative: default-allow
 * with specific denies for dangerous admin/billing/send endpoints.
 */
export function getDefaultPolicyPresets(): Record<string, ServicePolicy> {
  return {
    anthropic: {
      defaultAction: 'allow',
      rules: [
        // Anthropic Admin API: /v1/organizations/{org_id}/... manages API keys, users, workspaces, billing
        { method: '*', path: '/v1/organizations/**', action: 'deny' },
      ]
    },
    openai: {
      defaultAction: 'allow',
      rules: [
        // OpenAI Admin API: /v1/organization/... manages admin keys, users, projects
        { method: '*', path: '/v1/organization/**', action: 'deny' },
        { method: 'DELETE', path: '/v1/**', action: 'deny' },
      ]
    },
    gmail: {
      defaultAction: 'allow',
      rules: [
        // Gmail send. Policy paths are the upstream API's full path after the
        // service prefix, and Gmail's REST path is /gmail/v1/users/{userId}/...
        { method: 'POST', path: '/gmail/v1/users/*/messages/send', action: 'deny' },
        // Pre-0.15.0 form, kept so configs written with it keep matching.
        { method: 'POST', path: '/v1/users/*/messages/send', action: 'deny' },
      ]
    },
    slack: {
      defaultAction: 'allow',
      rules: [
        // Slack admin methods. Real Slack Web API traffic arrives as
        // /api/admin.users.list (the interceptor keeps the full slack.com
        // path; the proxy doesn't prepend the upstream's base path). Through
        // v0.14.x this preset only had '/admin.*', which never matched a
        // working request (verified against slack.com 2026-09-18).
        { method: '*', path: '/api/admin.*', action: 'deny' },
        { method: '*', path: '/admin.*', action: 'deny' },
      ]
    }
  };
}

/**
 * Known-ineffective rule shapes: deny rules written against a path that real
 * upstream traffic never has. Returns human-readable warnings (empty when
 * fine). These came from our own pre-0.15.0 presets, which `aquaman setup`
 * persisted into users' config.yaml, so they outlive the preset fix.
 */
export function lintPolicyConfig(config: PolicyConfig): string[] {
  const warnings: string[] = [];
  const denies = (svc: string) =>
    (config[svc]?.rules ?? []).filter(r => r.action === 'deny').map(r => r.path);

  const slack = denies('slack');
  if (slack.includes('/admin.*') && !slack.some(p => p.startsWith('/api/'))) {
    warnings.push(
      "slack: deny rule '/admin.*' never matches real Slack traffic, which arrives as /api/admin.*. " +
      "Add a rule for path '/api/admin.*' (the v0.15.0 preset has both)."
    );
  }
  const gmail = denies('gmail');
  if (gmail.includes('/v1/users/*/messages/send') && !gmail.some(p => p.startsWith('/gmail/'))) {
    warnings.push(
      "gmail: deny rule '/v1/users/*/messages/send' doesn't match Gmail's real path /gmail/v1/users/*/messages/send. " +
      "Add a rule for that path (the v0.15.0 preset has both)."
    );
  }
  // Every AWS service answers on `/`, so an allow rule for `aws` has to say
  // which service it is for. One that does not allows nothing.
  const unnamed = (config['aws']?.rules ?? []).filter((r) => r.action === 'allow' && r.awsService === undefined);
  if (unnamed.length > 0) {
    warnings.push(
      `aws: ${unnamed.length === 1 ? 'an allow rule names' : `${unnamed.length} allow rules name`} no AWS service (${unnamed.map((r) => `${r.method} ${r.path}`).join(', ')}), ` +
      "so nothing is allowed by it. Add awsService with the signing name, for example awsService: s3."
    );
  }
  for (const [service, sp] of Object.entries(config)) {
    if (service === 'aws') continue;
    if (sp.rules.some((r) => r.awsService !== undefined || r.awsActions !== undefined)) {
      warnings.push(`${service}: a rule with awsService or awsActions applies to AWS requests only and never matches here.`);
    }
  }
  return warnings;
}
