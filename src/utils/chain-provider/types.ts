// Chain data the purchase indexer and payment-information route need. One
// implementation per provider, so the callers stay free of provider shapes.

export type ChainTxInput = {
  tx_hash: string;
  output_index: number;
  address: string;
  amount: ReadonlyArray<{ unit: string; quantity: string }>;
  // Decoded inline datum (Plutus JSON), null when the output has none.
  datum: unknown;
};

export type WithdrawalPage = {
  withdrawals: { txHash: string; redeemerIndex: number }[];
  // False on the last page: the cursor stays on it for the next run.
  isFullPage: boolean;
};

export interface ChainProvider {
  readonly name: 'blockfrost' | 'koios';
  // Key of a payment contract's resume cursor. Page numbers mean different
  // things per provider, so providers must not share one cursor row.
  purchaseCursorKey(scriptHash: string): string;
  // Seller withdrawals (spend redeemers with the Withdraw constructor) on one
  // page of a payment contract's history, oldest first. Pages are stable:
  // new history only appends.
  listWithdrawals(scriptHash: string, page: number): Promise<WithdrawalPage>;
  // Spent inputs of a tx (collateral and reference inputs excluded).
  txInputs(txHash: string): Promise<ChainTxInput[]>;
  // validContract is false when the tx failed phase-2 validation (only the
  // collateral was taken). blockTime is in unix seconds.
  txStatus(
    txHash: string
  ): Promise<{ validContract: boolean; blockTime: number }>;
  // Tx that first minted the asset. Null when the asset is unknown, or when
  // the provider cannot name the first mint (never guess a minter).
  assetMintTxHash(assetId: string): Promise<string | null>;
  // Address currently holding the (NFT) asset, null when nobody does.
  assetHolderAddress(assetId: string): Promise<string | null>;
}
