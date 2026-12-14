import { WITHDRAW_REDEEMER_CONSTRUCTOR } from '@/services/purchase-indexer/escrow-withdrawal';
import type { ChainProvider, ChainTxInput } from '@/utils/chain-provider/types';
import type { KoiosClient } from './client';

// Koios has no redeemer paging, so a page is a slice of the contract's tx
// history ordered by (block_height, tx_hash). This is not the Blockfrost
// redeemer page, which is why the cursor key is namespaced.
export const KOIOS_TXS_PER_PAGE = 50;
// Bounds the per-provider tx_info cache; one run touches a few hundred txs.
const MAX_CACHED_TXS = 500;
const ASSET_ID = /^([0-9a-f]{56})((?:[0-9a-f]{2}){0,32})$/i;

type KoiosAsset = {
  policy_id: string;
  asset_name: string | null;
  quantity: string;
};
type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  value: string;
  asset_list: KoiosAsset[] | null;
  payment_addr: { bech32: string; cred: string };
  inline_datum: { value?: unknown } | null;
};
type KoiosPlutusContract = {
  valid_contract?: boolean;
  spends_input: { tx_hash: string; tx_index: number } | null;
  input?: {
    redeemer?: { purpose?: string; datum?: { value?: unknown } };
  };
};
type KoiosTxInfo = {
  tx_hash: string;
  tx_timestamp: number;
  inputs: KoiosUtxo[] | null;
  plutus_contracts: KoiosPlutusContract[] | null;
};
type KoiosAssetInfo = { minting_tx_hash: string | null; mint_cnt: number };

const TX_INFO_FLAGS = {
  _inputs: true,
  _metadata: false,
  _assets: true,
  _withdrawals: false,
  _certs: false,
  _scripts: true,
  _bytecode: false,
};

function splitAssetId(assetId: string): [string, string] | null {
  const match = ASSET_ID.exec(assetId);
  return match == null ? null : [match[1], match[2]];
}

function constructorOf(value: unknown): number | null {
  const constructor = (value as { constructor?: unknown } | null)?.constructor;
  return typeof constructor === 'number' || typeof constructor === 'bigint'
    ? Number(constructor)
    : null;
}

// Same order the ledger uses for spend redeemer indexes (see
// spentInputForRedeemer), so rows match what the Blockfrost provider writes.
function ledgerOrder(left: KoiosUtxo, right: KoiosUtxo): number {
  if (left.tx_hash === right.tx_hash) return left.tx_index - right.tx_index;
  return left.tx_hash < right.tx_hash ? -1 : 1;
}

function toChainInput(input: KoiosUtxo): ChainTxInput {
  return {
    tx_hash: input.tx_hash,
    output_index: input.tx_index,
    address: input.payment_addr.bech32,
    amount: [
      { unit: 'lovelace', quantity: input.value },
      ...(input.asset_list ?? []).map((asset) => ({
        unit: `${asset.policy_id}${asset.asset_name ?? ''}`,
        quantity: asset.quantity,
      })),
    ],
    datum: input.inline_datum?.value ?? null,
  };
}

export function createKoiosChainProvider(client: KoiosClient): ChainProvider {
  const txInfoCache = new Map<string, KoiosTxInfo>();

  async function txInfos(txHashes: string[]): Promise<KoiosTxInfo[]> {
    // Preserve this page even if another lookup evicts entries during the request.
    const page = new Map<string, KoiosTxInfo>();
    for (const hash of txHashes) {
      const cached = txInfoCache.get(hash);
      if (cached) page.set(hash, cached);
    }
    const missing = txHashes.filter((hash) => !page.has(hash));
    if (missing.length > 0) {
      const fetched = await client.post<KoiosTxInfo[]>('tx_info', {
        _tx_hashes: missing,
        ...TX_INFO_FLAGS,
      });
      if (txInfoCache.size + fetched.length > MAX_CACHED_TXS)
        txInfoCache.clear();
      for (const info of fetched) {
        if (!missing.includes(info.tx_hash))
          throw new Error('Unexpected Koios transaction');
        page.set(info.tx_hash, info);
        txInfoCache.set(info.tx_hash, info);
      }
    }
    // A lagging tx_info replica must not advance the purchase cursor.
    return txHashes.map((hash) => {
      const info = page.get(hash);
      if (!info) throw new Error(`Koios has no tx ${hash}`);
      return info;
    });
  }

  async function txInfo(txHash: string): Promise<KoiosTxInfo> {
    return (await txInfos([txHash]))[0];
  }

  return {
    name: 'koios',
    purchaseCursorKey: (scriptHash) => `koios:${scriptHash}`,

    async listWithdrawals(scriptHash, page) {
      const txs = await client.post<{ tx_hash: string }[]>(
        'credential_txs',
        { _payment_credentials: [scriptHash] },
        {
          order: 'block_height.asc,tx_hash.asc',
          limit: String(KOIOS_TXS_PER_PAGE),
          offset: String((page - 1) * KOIOS_TXS_PER_PAGE),
        }
      );
      const withdrawals: { txHash: string; redeemerIndex: number }[] = [];
      for (const info of await txInfos(txs.map((tx) => tx.tx_hash))) {
        const spent = [...(info.inputs ?? [])].sort(ledgerOrder);
        for (const contract of info.plutus_contracts ?? []) {
          const redeemer = contract.input?.redeemer;
          if (
            redeemer?.purpose !== 'spend' ||
            constructorOf(redeemer.datum?.value) !==
              WITHDRAW_REDEEMER_CONSTRUCTOR ||
            contract.spends_input == null
          ) {
            continue;
          }
          const { tx_hash, tx_index } = contract.spends_input;
          const redeemerIndex = spent.findIndex(
            (input) => input.tx_hash === tx_hash && input.tx_index === tx_index
          );
          // The spent input must sit at this payment contract: the redeemer
          // belongs to some script of the tx, not necessarily this one.
          if (
            redeemerIndex === -1 ||
            spent[redeemerIndex].payment_addr.cred !== scriptHash
          ) {
            continue;
          }
          withdrawals.push({ txHash: info.tx_hash, redeemerIndex });
        }
      }
      return {
        withdrawals,
        isFullPage: txs.length >= KOIOS_TXS_PER_PAGE,
      };
    },

    async txInputs(txHash) {
      return ((await txInfo(txHash)).inputs ?? []).map(toChainInput);
    },

    async txStatus(txHash) {
      const info = await txInfo(txHash);
      const contracts = info.plutus_contracts ?? [];
      return {
        // Fail closed: a tx with no script result is not a successful
        // withdrawal, and an unreported flag is not a success.
        validContract:
          contracts.length > 0 &&
          contracts.every((contract) => contract.valid_contract === true),
        blockTime: info.tx_timestamp,
      };
    },

    async assetMintTxHash(assetId) {
      const parts = splitAssetId(assetId);
      if (parts == null) return null;
      const [info] = await client.post<KoiosAssetInfo[]>('asset_info', {
        _asset_list: [parts],
      });
      if (!info) return null;
      if (info.mint_cnt === 1) return info.minting_tx_hash;
      const [history] = await client.get<
        {
          minting_txs: {
            tx_hash: string;
            quantity: string;
            block_time: number;
          }[];
        }[]
      >('asset_history', { _asset_policy: parts[0], _asset_name: parts[1] });
      const mints = (history?.minting_txs ?? [])
        .filter((t) => BigInt(t.quantity) > 0n)
        .sort((a, b) => a.block_time - b.block_time);
      if (!mints.length || mints.length !== info.mint_cnt)
        throw new Error('Incomplete Koios mint history');
      // Block timestamps cannot distinguish two mints in the same block.
      if (mints[1]?.block_time === mints[0].block_time) return null;
      return mints[0].tx_hash;
    },

    async assetHolderAddress(assetId) {
      const parts = splitAssetId(assetId);
      if (parts == null) return null;
      const holders = await client.get<{ payment_address: string }[]>(
        'asset_nft_address',
        { _asset_policy: parts[0], _asset_name: parts[1] }
      );
      return holders[0]?.payment_address ?? null;
    },
  };
}
