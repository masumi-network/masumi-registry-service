import { $Enums } from '@prisma/client';
import { CONFIG } from '@/utils/config';
import { getBlockfrostInstance } from '@/utils/blockfrost';
import { getKoiosClient } from '@/utils/koios/client';
import { createKoiosChainProvider } from '@/utils/koios/provider';
import { createBlockfrostChainProvider } from './blockfrost-provider';
import type { ChainProvider } from './types';

export type { ChainProvider, ChainTxInput } from './types';

export function getCardanoProviderName(
  network: $Enums.Network
): 'blockfrost' | 'koios' {
  return network === $Enums.Network.Mainnet
    ? CONFIG.CARDANO_PROVIDERS.mainnet
    : CONFIG.CARDANO_PROVIDERS.preprod;
}

const koiosProviders = new Map<$Enums.Network, ChainProvider>();

// blockfrostApiKey is the source's stored key; Koios keys come from env.
export function getChainProvider(
  network: $Enums.Network,
  blockfrostApiKey: string
): ChainProvider {
  if (getCardanoProviderName(network) === 'koios') {
    let provider = koiosProviders.get(network);
    if (provider == null) {
      provider = createKoiosChainProvider(getKoiosClient(network));
      koiosProviders.set(network, provider);
    }
    return provider;
  }
  return createBlockfrostChainProvider(
    getBlockfrostInstance(network, blockfrostApiKey)
  );
}
