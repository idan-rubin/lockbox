import type { SessionRevocationStore } from '../auth/session-revocation.js';
import type { SessionSigner } from '../auth/session.js';
import type { Clock } from '../clock.js';
import type { VaultService } from '../service.js';
import type { Store } from '../store/types.js';

export interface RouteDeps {
  service: VaultService;
  store: Store;
  sessions: SessionSigner;
  revocations: SessionRevocationStore;
  clock: Clock;
  sessionTtlSeconds: number;
}
