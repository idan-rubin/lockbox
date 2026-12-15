import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { LocalKms } from '../crypto/kms.js';
import { InMemoryStore } from '../store/memory.js';
import { cardRecord, insertTestCard } from '../store/test-cards.js';
import { panAad } from './aad.js';
import { EnvelopeVaultProvider } from './envelope.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

// The test configuration switches logging off. This keeps what the app writes to its log.
vi.mock('../logging.js', () => ({
  buildLoggerOptions: () => ({
    level: 'info',
    stream: {
      write: (line: string) => {
        logged.lines.push(line);
      },
    },
  }),
}));

const TENANT = randomUUID();
const WARNING = 'stored card references that do not parse were left out of the key check';
const config = loadConfig({
  NODE_ENV: 'test',
  LOCKBOX_VAULT_PROVIDER: 'envelope',
  LOCKBOX_KMS_KEY_ID: 'new',
  LOCKBOX_KMS_SECRET: 'new-secret',
});

interface LogEntry {
  level: number;
  msg: string;
  cards?: number;
}

function warnings(): LogEntry[] {
  return logged.lines
    .map((line) => JSON.parse(line) as LogEntry)
    .filter((entry) => entry.msg === WARNING);
}

async function storeWithReadableCard() {
  const store = new InMemoryStore();
  const id = randomUUID();
  const { vaultRef } = await new EnvelopeVaultProvider(new LocalKms('new', 'new-secret')).store({
    tenantId: TENANT,
    classification: 'pan',
    value: '4242424242424242',
    aad: panAad(TENANT, id),
  });
  await insertTestCard(store, cardRecord({ id, tenantId: TENANT, userId: id, vaultRef }));
  return store;
}

describe('buildApp', () => {
  beforeEach(() => {
    logged.lines.length = 0;
  });

  it('starts and warns, with the count only, when stored references do not parse', async () => {
    const store = await storeWithReadableCard();
    const broken = [
      cardRecord({ tenantId: TENANT, vaultRef: 'not-a-reference' }),
      cardRecord({ tenantId: TENANT, vaultRef: 'not-a-reference-either' }),
    ];
    for (const card of broken) await insertTestCard(store, card);

    const { app } = await buildApp({ config, store });
    try {
      expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }

    expect(warnings().map(({ level, cards }) => ({ level, cards }))).toEqual([
      { level: 40, cards: 2 },
    ]);
    const log = logged.lines.join('');
    expect(log).not.toContain('not-a-reference');
    for (const card of broken) expect(log).not.toContain(card.id);
  });

  it('does not warn when every stored reference parses', async () => {
    const { app } = await buildApp({ config, store: await storeWithReadableCard() });
    await app.close();
    expect(warnings()).toEqual([]);
  });
});
