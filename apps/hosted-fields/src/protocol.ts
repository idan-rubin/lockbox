import type { HostToIframeMessage, IframeToHostMessage } from '@lockbox/types';

/** Protocol source tag, kept local so the iframe bundle never imports zod from @lockbox/types. */
export const SOURCE = 'lockbox';

export type { HostToIframeMessage, IframeToHostMessage };

export function isHostMessage(value: unknown): value is HostToIframeMessage {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.source === SOURCE &&
    typeof record.type === 'string' &&
    typeof record.channelId === 'string'
  );
}
