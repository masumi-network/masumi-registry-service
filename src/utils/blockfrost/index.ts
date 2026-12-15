// Cache BlockFrostAPI instances to prevent memory leaks from repeated instantiation

import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { $Enums } from '@prisma/client';
import { logger } from '@/utils/logger';
import {
  getConfiguredBlockfrostApiRoot,
  resolveBlockfrostProjectId,
} from './api-root';

// Key format: `${network}-${apiKey}`. The API root is fixed per process by env
// config, so it needs no part in the key.
const blockfrostInstanceCache = new Map<string, BlockFrostAPI>();

export function getBlockfrostInstance(
  network: $Enums.Network,
  apiKey: string
): BlockFrostAPI {
  const cacheKey = `${network}-${apiKey}`;
  let instance = blockfrostInstanceCache.get(cacheKey);

  if (!instance) {
    instance = new BlockFrostAPI({
      projectId: resolveBlockfrostProjectId(network, apiKey),
      gotOptions: { followRedirect: false },
      network: network === $Enums.Network.Mainnet ? 'mainnet' : 'preprod',
      // Full API root incl. version path. The SDK sends the key as the
      // `project_id` header, which Blockfrost-compatible providers accept.
      customBackend: getConfiguredBlockfrostApiRoot(network),
    });
    blockfrostInstanceCache.set(cacheKey, instance);
    // Never log cacheKey: it contains the provider API key.
    logger.info('Created new BlockFrostAPI instance', { network });
  }

  return instance;
}
