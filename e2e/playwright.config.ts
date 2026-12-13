import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

const SEED_TENANT = '00000000-0000-4000-8000-000000000001';
const PK = 'pk_e2e';
const SK = 'sk_e2e';

// High ports chosen to avoid collisions with other local services.
const VAULT = 'http://localhost:8390';
const FIELDS = 'http://localhost:5390';
const HOST = 'http://localhost:3390';

const devServers: PlaywrightTestConfig['webServer'] = [
  {
    command: 'pnpm --filter @lockbox/vault-api dev',
    port: 8390,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NODE_ENV: 'development',
      PORT: '8390',
      LOCKBOX_SEED_TENANT_ID: SEED_TENANT,
      LOCKBOX_SEED_PUBLIC_KEY: PK,
      LOCKBOX_SEED_SECRET_KEY: SK,
      LOCKBOX_IFRAME_ORIGIN: FIELDS,
      LOCKBOX_FRAME_ANCESTORS: HOST,
    },
  },
  {
    command: 'pnpm --filter @lockbox/hosted-fields exec vite --port 5390 --strictPort',
    port: 5390,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      VITE_VAULT_API_URL: VAULT,
      VITE_ALLOWED_ORIGINS: HOST,
      VITE_FRAME_ANCESTORS: HOST,
    },
  },
];

export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  use: { baseURL: HOST, trace: 'on-first-retry' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    // scripts/smoke-images.sh starts both services from the release images.
    ...(process.env.LOCKBOX_E2E_DOCKER === '1' ? [] : devServers),
    {
      command: 'pnpm --filter @lockbox/e2e exec vite --port 3390 --strictPort',
      port: 3390,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        VITE_PK: PK,
        VITE_SK: SK,
        VITE_FIELDS_URL: FIELDS,
        VITE_API_URL: VAULT,
      },
    },
  ],
});
