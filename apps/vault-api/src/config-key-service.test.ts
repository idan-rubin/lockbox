import { describe, expect, it } from 'vitest';
import { configWarnings, loadConfig } from './config.js';

const production = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://u:p@db:5432/lockbox?sslmode=verify-full',
  REDIS_URL: 'rediss://:p@cache:6379',
  LOCKBOX_SESSION_SECRET: 'a-sufficiently-random-session-secret',
  LOCKBOX_IFRAME_ORIGIN: 'https://fields.example',
  LOCKBOX_FRAME_ANCESTORS: 'https://app.example',
  LOCKBOX_TRUST_PROXY: '10.42.0.0/16',
} as const;

const withDatabase = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://u:p@db:5432/lockbox',
  LOCKBOX_SESSION_SECRET: 's'.repeat(32),
} as const;

const withoutDatabase = { NODE_ENV: 'development' } as const;

const transit = {
  LOCKBOX_KMS: 'transit',
  LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
} as const;

const providerBacked = {
  LOCKBOX_VAULT_PROVIDER: 'provider-backed',
  LOCKBOX_VAULT_TOKEN: 'real-token',
} as const;

function problemOf(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
    return 'no problem';
  } catch (err) {
    return err instanceof Error ? err.message : 'not an error';
  }
}

describe('loadConfig with a Transit key service address', () => {
  const message =
    'LOCKBOX_TRANSIT_ADDR must be https when a database is configured or in production';
  const http = { ...transit, LOCKBOX_TRANSIT_ADDR: 'http://transit.example:8200' };
  const https = { ...transit, LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200' };

  it('requires https when a database is configured', () => {
    expect(() => loadConfig({ ...withDatabase, ...http })).toThrow(message);
    expect(() => loadConfig({ ...withDatabase, ...transit })).toThrow(message);
    expect(() => loadConfig({ ...withDatabase, ...https })).not.toThrow();
  });

  it('requires https in production', () => {
    expect(() => loadConfig({ ...production, ...http })).toThrow(message);
    expect(() => loadConfig({ ...production, ...https })).not.toThrow();
  });

  it('accepts http only without a database outside production', () => {
    expect(() => loadConfig({ ...withoutDatabase, ...http })).not.toThrow();
    expect(() => loadConfig({ ...withDatabase, NODE_ENV: 'test', ...http })).toThrow(message);
  });
});

describe('loadConfig with an external vault address', () => {
  const message = 'LOCKBOX_VAULT_URL must be https when a database is configured or in production';
  const http = { ...providerBacked, LOCKBOX_VAULT_URL: 'http://vault.example' };
  const https = { ...providerBacked, LOCKBOX_VAULT_URL: 'https://vault.example' };

  it('requires https when a database is configured', () => {
    expect(() => loadConfig({ ...withDatabase, ...http })).toThrow(message);
    expect(() => loadConfig({ ...withDatabase, ...providerBacked })).toThrow(message);
    expect(() => loadConfig({ ...withDatabase, ...https })).not.toThrow();
  });

  it('requires https in production', () => {
    expect(() => loadConfig({ ...production, ...http })).toThrow(message);
    expect(() => loadConfig({ ...production, ...https })).not.toThrow();
  });

  it('accepts http only without a database outside production', () => {
    expect(() => loadConfig({ ...withoutDatabase, ...http })).not.toThrow();
    expect(() => loadConfig({ ...withDatabase, NODE_ENV: 'test', ...http })).toThrow(message);
  });
});

describe('loadConfig with Transit sign-in settings', () => {
  const address = { LOCKBOX_KMS: 'transit', LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200' };
  const base = { NODE_ENV: 'test', ...address } as const;
  const kubernetes = {
    ...base,
    LOCKBOX_TRANSIT_AUTH: 'kubernetes',
    LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox',
  } as const;

  it('signs in with the configured token unless told otherwise', () => {
    const config = loadConfig({ ...base, LOCKBOX_TRANSIT_TOKEN: 'real-transit-token' });
    expect(config.LOCKBOX_TRANSIT_AUTH).toBe('token');
  });

  it('requires LOCKBOX_TRANSIT_TOKEN for token sign-in', () => {
    const message = 'LOCKBOX_TRANSIT_TOKEN is required when LOCKBOX_TRANSIT_AUTH=token';
    expect(() => loadConfig({ ...base })).toThrow(message);
    expect(() => loadConfig({ ...base, LOCKBOX_TRANSIT_AUTH: 'token' })).toThrow(message);
    expect(() => loadConfig({ ...base, LOCKBOX_TRANSIT_TOKEN: '' })).toThrow(message);
  });

  it('requires LOCKBOX_TRANSIT_K8S_ROLE for Kubernetes sign-in', () => {
    const message = 'LOCKBOX_TRANSIT_K8S_ROLE is required when LOCKBOX_TRANSIT_AUTH=kubernetes';
    expect(() => loadConfig({ ...kubernetes, LOCKBOX_TRANSIT_K8S_ROLE: undefined })).toThrow(
      message,
    );
    expect(() => loadConfig({ ...kubernetes })).not.toThrow();
  });

  it('refuses a token beside Kubernetes sign-in', () => {
    expect(() =>
      loadConfig({ ...kubernetes, LOCKBOX_TRANSIT_TOKEN: 'real-transit-token' }),
    ).toThrow('LOCKBOX_TRANSIT_TOKEN must not be set when LOCKBOX_TRANSIT_AUTH=kubernetes');
    expect(() => loadConfig({ ...kubernetes, LOCKBOX_TRANSIT_TOKEN: '' })).not.toThrow();
  });

  it('checks the sign-in settings only when the key service is Transit', () => {
    const local = { NODE_ENV: 'test', LOCKBOX_KMS_SECRET: 'test-secret' } as const;
    expect(loadConfig({ ...local, LOCKBOX_TRANSIT_AUTH: 'kubernetes' }).LOCKBOX_TRANSIT_AUTH).toBe(
      'kubernetes',
    );
  });

  it('defaults the Kubernetes mount and the service account token path', () => {
    const config = loadConfig({ ...kubernetes });
    expect(config.LOCKBOX_TRANSIT_K8S_MOUNT).toBe('kubernetes');
    expect(config.LOCKBOX_TRANSIT_K8S_JWT_PATH).toBe(
      '/var/run/secrets/kubernetes.io/serviceaccount/token',
    );
  });

  it('accepts a Kubernetes mount made of path segments and nothing else', () => {
    for (const mount of ['kubernetes', 'k8s-prod', 'clusters/prod_1']) {
      const config = loadConfig({ ...kubernetes, LOCKBOX_TRANSIT_K8S_MOUNT: mount });
      expect(config.LOCKBOX_TRANSIT_K8S_MOUNT).toBe(mount);
    }
    for (const mount of [
      '',
      '/kubernetes',
      'kubernetes/',
      'a//b',
      '../sys',
      'a b',
      'a?b',
      'a%2Fb',
    ]) {
      expect(() => loadConfig({ ...kubernetes, LOCKBOX_TRANSIT_K8S_MOUNT: mount })).toThrow(
        /LOCKBOX_TRANSIT_K8S_MOUNT/,
      );
    }
  });

  it('refuses a sign-in method other than token and kubernetes', () => {
    expect(() => loadConfig({ ...base, LOCKBOX_TRANSIT_AUTH: 'approle' })).toThrow(
      /LOCKBOX_TRANSIT_AUTH/,
    );
  });
});

describe('loadConfig with Transit settings beside a vault that does not use Transit', () => {
  const external = {
    NODE_ENV: 'test',
    ...providerBacked,
    LOCKBOX_VAULT_URL: 'https://vault.example',
    LOCKBOX_KMS: 'transit',
    LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200',
  } as const;

  it('starts without a Transit token', () => {
    expect(problemOf({ ...external })).toBe('no problem');
    expect(problemOf({ ...external, LOCKBOX_TRANSIT_AUTH: 'token' })).toBe('no problem');
  });

  it('starts without a Kubernetes role', () => {
    expect(problemOf({ ...external, LOCKBOX_TRANSIT_AUTH: 'kubernetes' })).toBe('no problem');
  });

  it('starts with a token beside Kubernetes sign-in', () => {
    expect(
      problemOf({
        ...external,
        LOCKBOX_TRANSIT_AUTH: 'kubernetes',
        LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox',
        LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
      }),
    ).toBe('no problem');
  });

  it('still applies each of the three rules to the envelope vault', () => {
    const envelope = { ...external, LOCKBOX_VAULT_PROVIDER: 'envelope' } as const;
    expect(problemOf({ ...envelope })).toBe(
      'Invalid configuration: LOCKBOX_TRANSIT_TOKEN is required when LOCKBOX_TRANSIT_AUTH=token',
    );
    expect(problemOf({ ...envelope, LOCKBOX_TRANSIT_AUTH: 'kubernetes' })).toBe(
      'Invalid configuration: ' +
        'LOCKBOX_TRANSIT_K8S_ROLE is required when LOCKBOX_TRANSIT_AUTH=kubernetes',
    );
    expect(
      problemOf({
        ...envelope,
        LOCKBOX_TRANSIT_AUTH: 'kubernetes',
        LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox',
        LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
      }),
    ).toBe(
      'Invalid configuration: ' +
        'LOCKBOX_TRANSIT_TOKEN must not be set when LOCKBOX_TRANSIT_AUTH=kubernetes',
    );
  });
});

describe('loadConfig with Kubernetes sign-in settings beside token sign-in', () => {
  const token = {
    NODE_ENV: 'test',
    LOCKBOX_KMS: 'transit',
    LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200',
    LOCKBOX_TRANSIT_TOKEN: 'real-transit-token',
  } as const;
  const given = {
    LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox',
    // The values these two default to: only the environment shows that they were set.
    LOCKBOX_TRANSIT_K8S_MOUNT: 'kubernetes',
    LOCKBOX_TRANSIT_K8S_JWT_PATH: '/var/run/secrets/kubernetes.io/serviceaccount/token',
  } as const;
  const names = [
    'LOCKBOX_TRANSIT_K8S_ROLE',
    'LOCKBOX_TRANSIT_K8S_MOUNT',
    'LOCKBOX_TRANSIT_K8S_JWT_PATH',
  ] as const;
  const refusal = (name: string) =>
    `${name} is set but only read with LOCKBOX_TRANSIT_AUTH=kubernetes`;

  it.each(names)('refuses %s, with or without LOCKBOX_TRANSIT_AUTH=token', (name) => {
    const message = `Invalid configuration: ${refusal(name)}`;
    expect(problemOf({ ...token })).toBe('no problem');
    expect(problemOf({ ...token, [name]: given[name] })).toBe(message);
    expect(problemOf({ ...token, LOCKBOX_TRANSIT_AUTH: 'token', [name]: given[name] })).toBe(
      message,
    );
  });

  it('names each of the three that is set', () => {
    expect(problemOf({ ...token, ...given })).toBe(
      `Invalid configuration: ${names.map(refusal).join('; ')}`,
    );
  });

  it('accepts an empty role and an empty token path', () => {
    const empty = { LOCKBOX_TRANSIT_K8S_ROLE: '', LOCKBOX_TRANSIT_K8S_JWT_PATH: '' };
    expect(problemOf({ ...token, ...empty })).toBe('no problem');
  });

  it('accepts the three with Kubernetes sign-in', () => {
    const kubernetes = { ...token, LOCKBOX_TRANSIT_TOKEN: '', LOCKBOX_TRANSIT_AUTH: 'kubernetes' };
    expect(problemOf({ ...kubernetes, ...given })).toBe('no problem');
  });

  it('accepts the three beside a vault or a key store that does not use Transit', () => {
    const external = { ...providerBacked, LOCKBOX_VAULT_URL: 'https://vault.example' };
    expect(problemOf({ ...token, ...external, ...given })).toBe('no problem');
    expect(problemOf({ ...token, LOCKBOX_KMS: 'local', ...given })).toBe('no problem');
  });
});

describe('configWarnings', () => {
  const warning =
    'LOCKBOX_TRANSIT_AUTH=token uses a long-lived Vault token; ' +
    'prefer LOCKBOX_TRANSIT_AUTH=kubernetes';
  const address = { LOCKBOX_KMS: 'transit', LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200' };
  const token = { ...address, LOCKBOX_TRANSIT_TOKEN: 'real-transit-token' };

  it('warns about a long-lived Transit token in production', () => {
    expect(configWarnings(loadConfig({ ...production, ...token }))).toEqual([warning]);
  });

  it('has no warning for Kubernetes sign-in, another key store or another environment', () => {
    const kubernetes = {
      ...address,
      LOCKBOX_TRANSIT_AUTH: 'kubernetes',
      LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox',
    };
    const external = { ...providerBacked, LOCKBOX_VAULT_URL: 'https://vault.example' };
    expect(configWarnings(loadConfig({ ...production, ...kubernetes }))).toEqual([]);
    expect(configWarnings(loadConfig({ ...production, ...external }))).toEqual([]);
    expect(configWarnings(loadConfig({ ...withDatabase, ...token }))).toEqual([]);
  });

  it('has no warning for a Transit token beside a vault that does not use Transit', () => {
    const external = { ...providerBacked, LOCKBOX_VAULT_URL: 'https://vault.example', ...token };
    expect(configWarnings(loadConfig({ ...production, ...token }))).toEqual([warning]);
    expect(configWarnings(loadConfig({ ...production, ...external }))).toEqual([]);
  });
});

describe('loadConfig with a token that goes into a request header', () => {
  const settings = {
    LOCKBOX_TRANSIT_TOKEN: {
      ...withoutDatabase,
      LOCKBOX_KMS: 'transit',
      LOCKBOX_TRANSIT_ADDR: 'https://transit.example:8200',
    },
    LOCKBOX_VAULT_TOKEN: {
      ...withoutDatabase,
      LOCKBOX_VAULT_PROVIDER: 'provider-backed',
      LOCKBOX_VAULT_URL: 'https://vault.example',
    },
  } as const;
  const visible = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) =>
    String.fromCharCode(0x21 + i),
  ).join('');

  describe.each(['LOCKBOX_TRANSIT_TOKEN', 'LOCKBOX_VAULT_TOKEN'] as const)('%s', (name) => {
    it.each([
      ['holds a line break', 'real\ntoken'],
      ['holds a carriage return', 'real\rtoken'],
      ['holds a space', 'real token'],
      ['holds a tab', 'real\ttoken'],
      ['holds a NUL', 'real\0token'],
      ['holds a DEL', 'real\x7ftoken'],
      ['holds a character outside ASCII', 'r\u00e9al-token'],
    ])('refuses a value that %s', (_what, value) => {
      // The whole message: nothing of the value is in it.
      expect(problemOf({ ...settings[name], [name]: value })).toBe(
        `Invalid configuration: ${name} must contain only visible ASCII characters ` +
          '(no spaces or line breaks)',
      );
    });

    it('takes a value with white space or a line break at its ends without them', () => {
      for (const value of ['real-token\n', 'real-token\r\n', ' real-token ', '\treal-token']) {
        expect(loadConfig({ ...settings[name], [name]: value })[name]).toBe('real-token');
      }
    });

    it('accepts every visible ASCII character', () => {
      expect(visible).toHaveLength(94);
      expect(loadConfig({ ...settings[name], [name]: visible })[name]).toBe(visible);
    });
  });
});
