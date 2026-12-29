import { describe, it, expect } from 'vitest';
import {
  parseCalendarVersion,
  openclawTooOld,
  legacyAuthProfilesBlockProviders,
  pluginInstallNeedsCapabilityConsent,
} from 'aquaman-proxy';

describe('parseCalendarVersion', () => {
  it('parses an OpenClaw calendar version', () => {
    expect(parseCalendarVersion('2026.6.6')).toEqual([2026, 6, 6]);
  });

  it('extracts a version from noisy output', () => {
    expect(parseCalendarVersion('openclaw 2026.5.12')).toEqual([2026, 5, 12]);
  });

  it('returns null for missing/unparseable input', () => {
    expect(parseCalendarVersion(undefined)).toBeNull();
    expect(parseCalendarVersion('')).toBeNull();
    expect(parseCalendarVersion('nightly')).toBeNull();
  });
});

describe('openclawTooOld', () => {
  it.each([
    ['2025.12.31', true],
    ['2026.5.12', true],
    ['2026.6.4', true],
    ['2026.6.5', false],
    ['2026.6.10', false],
    ['2026.12.23', false],
    ['2027.1.1', false],
    // A version that cannot be read is not held against the program.
    ['nightly', false],
    [null, false],
  ])('%s → %s', (version, expected) => {
    expect(openclawTooOld(version)).toBe(expected);
  });
});

describe('OpenClaw 2.0 (2026.8.1+) gates', () => {
  // #114033: a legacy auth-profiles.json now BLOCKS providers
  // (AUTH_PROFILE_MIGRATION_REQUIRED) instead of being ignored. Verified on
  // 2026.9.1; 2026.7.33 still ignores it.
  it.each([
    ['2026.7.33', false],
    ['2026.7.99', false],
    ['2026.8.1', true],
    ['2026.8.1-beta.3', true],
    ['2026.9.1', true],
    ['2026.9.4', true],
    ['2027.1.1', true],
    [undefined, true],
  ])('legacyAuthProfilesBlockProviders(%s) → %s', (version, expected) => {
    expect(legacyAuthProfilesBlockProviders(version as string | undefined)).toBe(expected);
  });

  // Capability consent for third-party plugin install/enable arrived with the
  // same line; 2026.7.33 rejects --accept-capabilities as unknown.
  it.each([
    ['2026.7.33', false],
    ['2026.8.1', true],
    ['2026.9.1', true],
    [null, true],
  ])('pluginInstallNeedsCapabilityConsent(%s) → %s', (version, expected) => {
    expect(pluginInstallNeedsCapabilityConsent(version as string | null)).toBe(expected);
  });
});
