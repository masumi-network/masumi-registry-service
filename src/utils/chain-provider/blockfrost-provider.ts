import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { deserializeDatum } from '@meshsdk/core';
import { WITHDRAW_REDEEMER_CONSTRUCTOR } from '@/services/purchase-indexer/escrow-withdrawal';
import type { ChainProvider } from './types';

const REDEEMERS_PER_PAGE = 100;
// Bounds the process-lifetime cache; hashes come from chain data.
const MAX_CACHE_ENTRIES = 10_000;
// Blockfrost answers these for an asset id that does not exist or is
// malformed: the withdrawal can never be attributed, so it is not retried.
const PERMANENT_LOOKUP_STATUS_CODES = new Set([400, 404]);

// Redeemer data is content-addressed, so hash -> constructor never changes.
const redeemerConstructorCache = new Map<string, number | null>();

async function redeemerConstructor(
  blockfrost: BlockFrostAPI,
  redeemerDataHash: string
): Promise<number | null> {
  const cached = redeemerConstructorCache.get(redeemerDataHash);
  if (cached !== undefined) return cached;
  const datum = await blockfrost.scriptsDatum(redeemerDataHash);
  const constructor = (datum.json_value as { constructor?: unknown })
    ?.constructor;
  const value = typeof constructor === 'number' ? constructor : null;
  if (redeemerConstructorCache.size >= MAX_CACHE_ENTRIES) {
    redeemerConstructorCache.clear();
  }
  redeemerConstructorCache.set(redeemerDataHash, value);
  return value;
}

export function createBlockfrostChainProvider(
  blockfrost: BlockFrostAPI
): ChainProvider {
  return {
    name: 'blockfrost',
    // Unchanged from before providers existed, so existing cursors keep working.
    purchaseCursorKey: (scriptHash) => scriptHash,

    async listWithdrawals(scriptHash, page) {
      const redeemers = await blockfrost.scriptsRedeemers(scriptHash, {
        page,
        count: REDEEMERS_PER_PAGE,
        order: 'asc',
      });
      const withdrawals: { txHash: string; redeemerIndex: number }[] = [];
      for (const redeemer of redeemers) {
        if (redeemer.purpose !== 'spend') continue;
        const constructor = await redeemerConstructor(
          blockfrost,
          redeemer.redeemer_data_hash
        );
        if (constructor !== WITHDRAW_REDEEMER_CONSTRUCTOR) continue;
        withdrawals.push({
          txHash: redeemer.tx_hash,
          redeemerIndex: redeemer.tx_index,
        });
      }
      return {
        withdrawals,
        isFullPage: redeemers.length >= REDEEMERS_PER_PAGE,
      };
    },

    async txInputs(txHash) {
      const utxos = await blockfrost.txsUtxos(txHash);
      return utxos.inputs
        .filter((input) => !input.reference && !input.collateral)
        .map((input) => ({
          tx_hash: input.tx_hash,
          output_index: input.output_index,
          address: input.address,
          amount: input.amount,
          datum:
            input.inline_datum != null
              ? deserializeDatum(input.inline_datum)
              : null,
        }));
    },

    async txStatus(txHash) {
      const transaction = await blockfrost.txs(txHash);
      return {
        validContract: transaction.valid_contract,
        blockTime: transaction.block_time,
      };
    },

    async assetMintTxHash(assetId) {
      try {
        return (await blockfrost.assetsById(assetId)).initial_mint_tx_hash;
      } catch (error) {
        const statusCode = (error as { status_code?: number }).status_code;
        if (
          statusCode != null &&
          PERMANENT_LOOKUP_STATUS_CODES.has(statusCode)
        ) {
          return null;
        }
        throw error;
      }
    },

    async assetHolderAddress(assetId) {
      const holders = await blockfrost.assetsAddresses(assetId, {
        order: 'desc',
      });
      return holders[0]?.address ?? null;
    },
  };
}
