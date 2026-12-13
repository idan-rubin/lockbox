import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Kms } from '../crypto/kms.js';
import { type TransitAuth, TransitKms } from '../crypto/transit-kms.js';
import { InMemoryStore } from '../store/memory.js';
import { EnvelopeVaultProvider } from './envelope.js';
import { assertCardKeysConfigured } from './key-check.js';

const SETTINGS_TO_CHECK =
  'This vault cannot wrap and unwrap a data key with its current key. ' +
  'Check the key service settings: LOCKBOX_KMS, and for Transit LOCKBOX_TRANSIT_ADDR, ' +
  'LOCKBOX_TRANSIT_KEY_NAME and LOCKBOX_TRANSIT_AUTH with either LOCKBOX_TRANSIT_TOKEN ' +
  'or LOCKBOX_TRANSIT_K8S_ROLE.';

const LOGIN = 'POST /v1/auth/kubernetes/login';
const ENCRYPT = 'POST /v1/transit/encrypt/lockbox';
const DECRYPT = 'POST /v1/transit/decrypt/lockbox';
const STATIC_TOKEN = 'static-transit-token';
const SERVICE_ACCOUNT_TOKEN = 'service-account-jwt';
const SIGNED_IN_TOKEN = 'signed-in-token';
const ANSWER_TEXT = 'text-of-an-answer';

interface Answer {
  status: number;
  location?: string;
  /** Sent as JSON. */
  body?: unknown;
}

interface KeyService {
  url: string;
  close: () => Promise<void>;
}

/** A local server that answers each call (method and path) as `answer` says. */
async function keyService(answer: (call: string) => Answer): Promise<KeyService> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const { status, location, body } = answer(`${req.method ?? ''} ${req.url ?? ''}`);
      res.writeHead(status, location ? { location } : { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function failing(failure: unknown): Kms {
  const fail = (): never => {
    throw failure;
  };
  return { keyId: 'failing', wrap: fail, unwrap: fail };
}

describe('assertCardKeysConfigured when the current key does not work', () => {
  let dir: string;
  let jwtPath: string;
  let server: KeyService;
  /** What the key service answers to each call; a test replaces one. */
  let answers: Record<string, Answer>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lockbox-key-check-'));
    jwtPath = join(dir, 'token');
    await writeFile(jwtPath, `${SERVICE_ACCOUNT_TOKEN}\n`);
    answers = {
      [LOGIN]: {
        status: 200,
        body: { auth: { client_token: SIGNED_IN_TOKEN, lease_duration: 100 } },
      },
      [ENCRYPT]: { status: 200, body: { data: { ciphertext: 'vault:v1:abc' } } },
      [DECRYPT]: { status: 200, body: { data: { plaintext: 'ZGVr' } } },
    };
    server = await keyService((call) => answers[call] ?? { status: 404 });
  });

  afterEach(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  function transit(auth: TransitAuth): Kms {
    return new TransitKms({ addr: server.url, keyName: 'lockbox', auth });
  }

  function withToken(): Kms {
    return transit({ kind: 'token', token: STATIC_TOKEN });
  }

  function withSignIn(): Kms {
    return transit({ kind: 'kubernetes', role: 'lockbox', mount: 'kubernetes', jwtPath });
  }

  /** What the refusal says after the settings to check. Nothing else of it is left over. */
  async function reasonGiven(kms: Kms): Promise<string> {
    const message = await assertCardKeysConfigured(
      new InMemoryStore(),
      new EnvelopeVaultProvider(kms),
    ).then(
      () => 'no refusal',
      (err: unknown) => (err instanceof Error ? err.message : 'not an error'),
    );
    for (const kept of [
      STATIC_TOKEN,
      SERVICE_ACCOUNT_TOKEN,
      SIGNED_IN_TOKEN,
      ANSWER_TEXT,
      server.url,
      '127.0.0.1',
      dir,
    ]) {
      expect(message).not.toContain(kept);
    }
    expect(message.slice(0, SETTINGS_TO_CHECK.length)).toBe(SETTINGS_TO_CHECK);
    return message.slice(SETTINGS_TO_CHECK.length);
  }

  it('ends with the status when the key service refuses the sign-in', async () => {
    answers[LOGIN] = { status: 403, body: { errors: [ANSWER_TEXT] } };
    expect(await reasonGiven(withSignIn())).toBe(' Reason: transit sign-in failed (403)');
  });

  it('ends with the error code when the service account token file is missing', async () => {
    await rm(jwtPath);
    expect(await reasonGiven(withSignIn())).toBe(' Reason: ENOENT');
  });

  it('ends with the status when the key service refuses the configured token', async () => {
    answers[ENCRYPT] = { status: 403, body: { errors: [ANSWER_TEXT] } };
    expect(await reasonGiven(withToken())).toBe(' Reason: transit encrypt failed (403)');
  });

  it('ends with the status when the key service does not decrypt', async () => {
    answers[DECRYPT] = { status: 500, body: { errors: [ANSWER_TEXT] } };
    expect(await reasonGiven(withToken())).toBe(' Reason: transit decrypt failed (500)');
  });

  it('ends with a fixed text when the sign-in answer cannot be used', async () => {
    answers[LOGIN] = { status: 200, body: { auth: { client_token: `${ANSWER_TEXT}\n` } } };
    expect(await reasonGiven(withSignIn())).toBe(
      ' Reason: transit sign-in failed (unexpected response)',
    );
  });

  it('ends with a fixed text when the service account token file cannot be used', async () => {
    await writeFile(jwtPath, `${SERVICE_ACCOUNT_TOKEN}\n${SERVICE_ACCOUNT_TOKEN}\n`);
    expect(await reasonGiven(withSignIn())).toBe(
      ' Reason: transit sign-in failed (unexpected service account token)',
    );
  });

  it('ends with the error code when nothing listens at the address', async () => {
    const kms = withToken();
    await server.close();
    expect(await reasonGiven(kms)).toBe(' Reason: ECONNREFUSED');
  });

  it('ends with the kind of error when the key service answers with a redirect', async () => {
    answers[ENCRYPT] = { status: 307, location: `${server.url}/${ANSWER_TEXT}` };
    expect(await reasonGiven(withToken())).toBe(' Reason: TypeError');
  });

  it('ends with the kind of error when an answer of the key service cannot be read', async () => {
    answers[ENCRYPT] = { status: 200, body: { data: { [ANSWER_TEXT]: ANSWER_TEXT } } };
    expect(await reasonGiven(withToken())).toBe(' Reason: ZodError');
  });

  it('ends with the kind of error when the key service does not answer in time', async () => {
    const timeout = new DOMException(`no answer from ${server.url}`, 'TimeoutError');
    expect(await reasonGiven(failing(timeout))).toBe(' Reason: TimeoutError');
  });

  it('takes the text of an error only from the key service client', async () => {
    const lookalike = new Error(`transit sign-in failed (${STATIC_TOKEN})`);
    expect(await reasonGiven(failing(lookalike))).toBe(' Reason: Error');
  });

  it('reads the code below an error only when the HTTP client reports a failed request', async () => {
    const refused = Object.assign(new Error(`connect to ${server.url}`), { code: 'ECONNREFUSED' });
    expect(await reasonGiven(failing(new TypeError('fetch failed', { cause: refused })))).toBe(
      ' Reason: ECONNREFUSED',
    );
    expect(await reasonGiven(failing(new TypeError(ANSWER_TEXT, { cause: refused })))).toBe(
      ' Reason: TypeError',
    );
    const nested = new TypeError('fetch failed', { cause: new Error('below', { cause: refused }) });
    expect(await reasonGiven(failing(nested))).toBe(' Reason: TypeError');
  });

  it.each([
    ['holds a token', STATIC_TOKEN],
    ['holds an address', 'https://transit.example:8200'],
    ['is in lower case', 'econnrefused'],
    ['is longer than a code', 'E'.repeat(41)],
    ['is empty', ''],
    ['is a number', 23],
  ])('gives the kind of error for a code that %s', async (_what, code) => {
    const coded = Object.assign(new RangeError(ANSWER_TEXT), { code });
    expect(await reasonGiven(failing(coded))).toBe(' Reason: RangeError');
  });

  it.each([
    ['holds a token', STATIC_TOKEN],
    ['holds an address', 'https://transit.example:8200'],
    ['is empty', ''],
  ])('says Error for an error whose name %s', async (_what, name) => {
    const named = Object.assign(new Error(ANSWER_TEXT), { name });
    expect(await reasonGiven(failing(named))).toBe(' Reason: Error');
  });

  it('says what kind of value was thrown when it is not an error', async () => {
    expect(await reasonGiven(failing(STATIC_TOKEN))).toBe(' Reason: string');
    expect(await reasonGiven(failing({ message: ANSWER_TEXT }))).toBe(' Reason: object');
  });
});
