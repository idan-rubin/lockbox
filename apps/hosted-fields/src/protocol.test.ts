import { describe, expect, it } from 'vitest';
import { acceptsCommand, isHostMessage, SOURCE } from './protocol.js';

const session = { channelId: 'chan-1', hostOrigin: 'https://app.example' };

describe('isHostMessage', () => {
  it('rejects non-objects and foreign sources', () => {
    expect(isHostMessage(null)).toBe(false);
    expect(isHostMessage('x')).toBe(false);
    expect(isHostMessage({ type: 'lockbox_start', channelId: 'c' })).toBe(false);
    expect(isHostMessage({ source: 'evil', type: 'lockbox_start', channelId: 'c' })).toBe(false);
  });

  it('accepts a well-formed lockbox envelope', () => {
    expect(isHostMessage({ source: SOURCE, type: 'lockbox_start', channelId: 'c' })).toBe(true);
  });
});

describe('acceptsCommand', () => {
  it('rejects commands before init binds a session', () => {
    expect(acceptsCommand(null, { channelId: 'chan-1' }, 'https://app.example')).toBe(false);
  });

  it('rejects a different origin than the binding embedder', () => {
    expect(acceptsCommand(session, { channelId: 'chan-1' }, 'https://evil.example')).toBe(false);
  });

  it('rejects a mismatched channelId', () => {
    expect(acceptsCommand(session, { channelId: 'other' }, 'https://app.example')).toBe(false);
  });

  it('accepts the binding embedder on the pinned channel', () => {
    expect(acceptsCommand(session, { channelId: 'chan-1' }, 'https://app.example')).toBe(true);
  });
});
