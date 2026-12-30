/** Which of an agent host's requests can be sent through the proxy, read from its settings. */

import { isAquamanPlaceholder, loadConfig } from '../core/index.js';
import { isAquamanRef } from '../openclaw/secretref.js';

/** The vendors' own addresses. A config that spells one out says nothing the default does not. */
const VENDOR: Record<string, RegExp> = {
  anthropic: /^https:\/\/api\.anthropic\.com(?:\/v1)?\/?$/,
  openai: /^https:\/\/api\.openai\.com(?:\/v1)?\/?$/,
  telegram: /^https:\/\/api\.telegram\.org\/?$/,
};
export const isVendorAddress = (service: string, url: unknown): boolean => typeof url === 'string' && VENDOR[service]?.test(url) === true;

/** The form of an address setup writes. */
const LOCAL_ADDRESS = /^http:\/\/127\.0\.0\.1:(\d+)\/(?:anthropic|openai\/v1|telegram)$/;

/** The port apps reach aquaman on, as the settings have it. */
export const localPort = (): string => String(loadConfig().loopback?.port ?? 8585);

/**
 * Whether setup wrote this address. A gateway of the person's own can have
 * the same form on another port, so the form alone says nothing: a token or a
 * reference of aquaman's has to stand beside it, or it has aquaman's port.
 */
export function isOurAddress(url: unknown, key: unknown): boolean {
  const port = typeof url === 'string' ? LOCAL_ADDRESS.exec(url)?.[1] : undefined;
  return port !== undefined && (isAquamanRef(key) || (typeof key === 'string' && key !== '' && isAquamanPlaceholder(key)) || port === localPort());
}
/** What a host is given back when the move could not be finished. */
export const VENDOR_ADDRESS: Record<string, string> = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com/v1' };

/**
 * Whether OpenClaw's requests for this service can be sent through the proxy.
 * Not where the person gave an address of their own, and not for a Telegram
 * channel with several accounts or a token file.
 */
export function openclawRoutable(config: any, service: string): boolean {
  const own = (url: unknown, key: unknown): boolean => url !== undefined && !isVendorAddress(service, url) && !isOurAddress(url, key);
  const provider = config?.models?.providers?.[service];
  if (service !== 'telegram') return !own(provider?.baseUrl, provider?.apiKey);
  const channel = config?.channels?.telegram;
  return !own(channel?.apiRoot, channel?.botToken) && !channel?.tokenFile && Object.keys(channel?.accounts ?? {}).length === 0;
}
