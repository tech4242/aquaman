/**
 * How long an upstream may send nothing before the proxy answers 504.
 *
 * A model call that is not streamed sends nothing until the whole answer is
 * ready, so the model providers declare a floor above the default, and the
 * default itself can be set.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createCredentialProxy, createServiceRegistry } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { MockUpstream, createMockUpstream } from '../helpers/mock-upstream.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const MODEL_SERVICES = ['anthropic', 'openai', 'xai', 'cloudflare-ai', 'mistral', 'huggingface', 'aws'];

describe('upstream idle timeout', () => {
  let upstream: MockUpstream;
  let store: MemoryStore;
  let socketPath: string;
  let stop: (() => Promise<void>) | null = null;

  beforeEach(async () => {
    upstream = createMockUpstream();
    await upstream.start();
    store = new MemoryStore();
    await store.set('anthropic', 'api_key', 'key-' + 'a'.repeat(24));
    await store.set('slack', 'bot_token', 'tok-' + 'b'.repeat(24));
    socketPath = tmpSocketPath();
  });

  afterEach(async () => {
    upstream.setResponseDelay(0);
    if (stop) await stop();
    stop = null;
    await upstream.stop();
    cleanupSocket(socketPath);
  });

  const start = async (requestTimeout: number | undefined) => {
    const registry = createServiceRegistry();
    registry.override('anthropic', { upstream: `http://127.0.0.1:${upstream.port}` });
    registry.override('slack', { upstream: `http://127.0.0.1:${upstream.port}` });
    const proxy = createCredentialProxy({
      socketPath,
      store,
      serviceRegistry: registry,
      allowedServices: ['anthropic', 'slack'],
      ...(requestTimeout === undefined ? {} : { requestTimeout }),
    });
    await proxy.start();
    stop = () => proxy.stop();
  };

  it.each(MODEL_SERVICES)('%s declares a floor above the ten minutes its clients wait', (name) => {
    expect(createServiceRegistry().get(name)!.minRequestTimeout).toBeGreaterThan(600_000);
  });

  it('a model request whose answer takes longer than the setting to begin is not cut', async () => {
    await start(100);
    upstream.setResponseDelay(400);
    const response = await udsFetch(socketPath, '/anthropic/v1/messages', { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
  });

  it('a service without a floor is answered 504 once the upstream was silent for the setting', async () => {
    await start(100);
    upstream.setResponseDelay(400);
    const response = await udsFetch(socketPath, '/slack/api/auth.test', { method: 'POST' });
    expect(response.status).toBe(504);
  });

  it('a longer setting lets the same request through', async () => {
    await start(2_000);
    upstream.setResponseDelay(400);
    const response = await udsFetch(socketPath, '/slack/api/auth.test', { method: 'POST' });
    expect(response.status).toBe(200);
  });
});
