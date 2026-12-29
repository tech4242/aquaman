/** Which of an agent host's requests can be sent through the proxy, read from its settings. */

/** The vendors' own addresses. A config that spells one out says nothing the default does not. */
const VENDOR: Record<string, RegExp> = {
  anthropic: /^https:\/\/api\.anthropic\.com(?:\/v1)?\/?$/,
  openai: /^https:\/\/api\.openai\.com(?:\/v1)?\/?$/,
  telegram: /^https:\/\/api\.telegram\.org\/?$/,
};
export const isVendorAddress = (service: string, url: unknown): boolean => typeof url === 'string' && VENDOR[service]?.test(url) === true;

/** An address setup wrote. */
export const LOCAL_ADDRESS = /^http:\/\/127\.0\.0\.1:\d+\/(?:anthropic|openai\/v1|telegram)$/;
/** What a host is given back when the move could not be finished. */
export const VENDOR_ADDRESS: Record<string, string> = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com/v1' };

/**
 * Whether OpenClaw's requests for this service can be sent through the proxy.
 * Not where the person gave an address of their own, and not for a Telegram
 * channel with several accounts or a token file.
 */
export function openclawRoutable(config: any, service: string): boolean {
  const own = (url: unknown): boolean => url !== undefined && !isVendorAddress(service, url) && !(typeof url === 'string' && LOCAL_ADDRESS.test(url));
  if (service !== 'telegram') return !own(config?.models?.providers?.[service]?.baseUrl);
  const channel = config?.channels?.telegram;
  return !own(channel?.apiRoot) && !channel?.tokenFile && Object.keys(channel?.accounts ?? {}).length === 0;
}
