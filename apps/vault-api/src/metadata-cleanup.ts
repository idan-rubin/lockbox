import type { FastifyBaseLogger } from 'fastify';
import type { PendingMetadataDelete, Store } from './store/types.js';
import type { VaultProvider } from './vault/provider.js';

export async function deleteMetadata(
  store: Store,
  vault: VaultProvider,
  pending: PendingMetadataDelete,
  logger?: FastifyBaseLogger,
): Promise<boolean> {
  const { id: cardId, tenantId, metadataRef } = pending;
  try {
    await vault.delete({ tenantId, vaultRef: metadataRef });
    if (vault.storesExternally) await store.completeMetadataDelete(pending);
    return true;
  } catch {
    logger?.error({ tenantId, cardId }, 'card_metadata_cleanup_pending');
    return false;
  }
}

export async function retryMetadataDeletes(
  store: Store,
  vault: VaultProvider,
  logger?: FastifyBaseLogger,
) {
  const pageSize = 100;
  let afterId: string | null = null;
  let failed = 0;
  for (;;) {
    const page: PendingMetadataDelete[] = await store.pendingMetadataDeletes(afterId, pageSize);
    for (const pending of page) {
      if (!(await deleteMetadata(store, vault, pending, logger))) failed++;
    }
    const last = page.at(-1);
    if (!last || page.length < pageSize) break;
    afterId = last.id;
  }
  if (failed) throw new Error(`Could not remove metadata for ${failed} deleted cards`);
}
