import { $Enums } from '@prisma/client';
import { CONFIG } from '@/utils/config';

// Same roots the Blockfrost SDK uses when no custom backend is set.
const DEFAULT_API_ROOTS = {
  [$Enums.Network.Preprod]: 'https://cardano-preprod.blockfrost.io/api/v0',
  [$Enums.Network.Mainnet]: 'https://cardano-mainnet.blockfrost.io/api/v0',
} satisfies Record<$Enums.Network, string>;

// Configured root, or undefined when the SDK default applies.
export function getConfiguredBlockfrostApiRoot(
  network: $Enums.Network
): string | undefined {
  return network === $Enums.Network.Mainnet
    ? CONFIG.BLOCKFROST_BASE_URLS.mainnet
    : CONFIG.BLOCKFROST_BASE_URLS.preprod;
}

// Full API root (no trailing slash) for every direct HTTP call, so SDK and
// direct paths always hit the same provider.
export function getBlockfrostApiRoot(network: $Enums.Network): string {
  return getConfiguredBlockfrostApiRoot(network) ?? DEFAULT_API_ROOTS[network];
}

export function resolveBlockfrostProjectId(
  network: $Enums.Network,
  storedKey: string
): string {
  if (!getConfiguredBlockfrostApiRoot(network)) return storedKey;
  const suffix = network === $Enums.Network.Mainnet ? 'MAINNET' : 'PREPROD';
  const key = process.env[`BLOCKFROST_CUSTOM_KEY_${suffix}`]?.trim();
  if (!key)
    throw new Error(
      `Missing BLOCKFROST_CUSTOM_KEY_${suffix} for custom API root`
    );
  return key;
}
