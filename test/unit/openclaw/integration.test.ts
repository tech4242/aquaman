import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { OpenClawIntegration, createOpenClawIntegration } from 'aquaman-proxy';
import type { WrapperConfig } from 'aquaman-core';

describe('OpenClawIntegration', () => {
  let tempDir: string;

  const defaultConfig: WrapperConfig = {
    credentials: {
      backend: 'keychain',
      proxiedServices: ['anthropic', 'openai'],
    },
    audit: {
      enabled: true,
      logDir: '/tmp/audit'
    },
    services: {
      configPath: '/tmp/services.yaml'
    },
    openclaw: {
      autoLaunch: true,
      configMethod: 'env'
    }
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('createOpenClawIntegration', () => {
    it('should create an integration instance', () => {
      const integration = createOpenClawIntegration(defaultConfig);
      expect(integration).toBeInstanceOf(OpenClawIntegration);
    });
  });

  describe('detectOpenClaw', () => {
    it('should return installed: false when openclaw is not found', async () => {
      const config: WrapperConfig = {
        ...defaultConfig,
        openclaw: {
          ...defaultConfig.openclaw,
          binaryPath: '/nonexistent/path/openclaw'
        }
      };

      const integration = new OpenClawIntegration(config);
      const info = await integration.detectOpenClaw();

      expect(info.installed).toBe(false);
      expect(info.version).toBeUndefined();
    });
  });
});
