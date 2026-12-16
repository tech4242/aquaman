/**
 * `credentials.upstreamIdleTimeoutSeconds` in config.yaml reaches a real
 * daemon: a forwarded request whose upstream sends nothing for longer than
 * the setting is answered 504, and the same request passes under a longer one.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { EncryptedFileStore } from '../../packages/proxy/src/core/credentials/store.js';
import { approveServicesInFile } from '../helpers/approve-ref.js';
import { createSandbox, startDaemon, PASSWORD, T, type Sandbox } from './cov-cli-core-helpers.js';
import { udsFetch } from '../helpers/uds-proxy.js';

const SILENT_MS = 2500;

describe('credentials.upstreamIdleTimeoutSeconds on a real daemon', () => {
  let sb: Sandbox;
  let slow: http.Server;

  beforeEach(async () => {
    sb = createSandbox();
    slow = http.createServer((_req, res) => { setTimeout(() => res.end('{"ok":true}'), SILENT_MS); });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', () => r()));
    fs.writeFileSync(path.join(sb.config, 'services.yaml'), [
      'services:',
      '  - name: slowapi',
      `    upstream: http://127.0.0.1:${(slow.address() as AddressInfo).port}`,
      '    authMode: header',
      '    authHeader: Authorization',
      '    authPrefix: "Bearer "',
      '    credentialKey: api_key',
      '',
    ].join('\n'));
    await new EncryptedFileStore(PASSWORD, path.join(sb.config, 'credentials.enc')).set('slowapi', 'api_key', 'key-' + 'c'.repeat(24));
  });

  afterEach(async () => {
    await sb.cleanup();
    slow.closeAllConnections();
    await new Promise<void>((r) => slow.close(() => r()));
  });

  const serve = async (seconds: number) => {
    sb.writeConfig([
      'credentials:',
      '  backend: encrypted-file',
      '  proxiedServices: [slowapi]',
      `  upstreamIdleTimeoutSeconds: ${seconds}`,
      '',
    ].join('\n'));
    await approveServicesInFile(sb.config, PASSWORD, 'slowapi');
    await startDaemon(sb);
    return udsFetch(path.join(sb.config, 'proxy.sock'), '/slowapi/v1/things', { method: 'GET' });
  };

  it('an upstream silent for longer than the setting is answered 504', async () => {
    expect((await serve(1)).status).toBe(504);
  }, T);

  it('the same upstream passes under a longer setting', async () => {
    expect((await serve(10)).status).toBe(200);
  }, T);
});
