import type { SessionSigner } from '../auth/session.js';
import type { Clock } from '../clock.js';
import type { VaultService } from '../service.js';
import type { Store } from '../store/types.js';

export interface RouteDeps {
  service: VaultService;
  store: Store;
  sessions: SessionSigner;
  clock: Clock;
  sessionTtlSeconds: number;
}
