import type { VaultService } from '../service.js';
import type { Store } from '../store/types.js';

export interface RouteDeps {
  service: VaultService;
  store: Store;
}
