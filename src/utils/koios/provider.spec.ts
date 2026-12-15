import { createKoiosChainProvider, KOIOS_TXS_PER_PAGE } from './provider';
import type { KoiosClient } from './client';

const SCRIPT = 'bd'.repeat(28);
const OTHER_SCRIPT = 'ee'.repeat(28);

function utxo(txHash: string, txIndex: number, cred = SCRIPT, extra = {}) {
  return {
    tx_hash: txHash,
    tx_index: txIndex,
    value: '7000000',
    asset_list: null,
    payment_addr: { bech32: `addr_${cred.slice(0, 4)}`, cred },
    inline_datum: { value: { constructor: 0, fields: [] } },
    ...extra,
  };
}

function spend(
  constructor: number,
  spends: { tx_hash: string; tx_index: number } | null,
  valid = true
) {
  return {
    valid_contract: valid,
    spends_input: spends,
    input: {
      redeemer: { purpose: 'spend', datum: { value: { constructor } } },
    },
  };
}

function txInfo(
  txHash: string,
  inputs: ReturnType<typeof utxo>[],
  plutusContracts: ReturnType<typeof spend>[]
) {
  return {
    tx_hash: txHash,
    tx_timestamp: 1_700_000_000,
    inputs,
    plutus_contracts: plutusContracts,
  };
}

function makeClient(txs: string[], infos: ReturnType<typeof txInfo>[]) {
  const post = jest.fn(
    async (path: string, body?: unknown): Promise<unknown> => {
      if (path === 'credential_txs') return txs.map((tx_hash) => ({ tx_hash }));
      if (path === 'tx_info') {
        const wanted = (body as { _tx_hashes: string[] })._tx_hashes;
        return infos.filter((info) => wanted.includes(info.tx_hash));
      }
      throw new Error(`unexpected ${path}`);
    }
  );
  const get = jest.fn();
  return { client: { get, post } as unknown as KoiosClient, get, post };
}

describe('Koios chain provider', () => {
  it('namespaces the purchase cursor away from Blockfrost page numbers', () => {
    const { client } = makeClient([], []);
    expect(createKoiosChainProvider(client).purchaseCursorKey(SCRIPT)).toBe(
      `koios:${SCRIPT}`
    );
  });

  describe('listWithdrawals', () => {
    it('pages the contract history in a stable order', async () => {
      const { client, post } = makeClient([], []);
      await createKoiosChainProvider(client).listWithdrawals(SCRIPT, 3);
      expect(post).toHaveBeenCalledWith(
        'credential_txs',
        { _payment_credentials: [SCRIPT] },
        {
          order: 'block_height.asc,tx_hash.asc',
          limit: String(KOIOS_TXS_PER_PAGE),
          offset: String(2 * KOIOS_TXS_PER_PAGE),
        }
      );
    });

    it('indexes a withdrawal by its ledger-ordered spend index and ignores other redeemers', async () => {
      // Spent inputs sort to [aa#1, bb#0, cc#0]; the withdraw spends bb#0
      // (index 1) and the SubmitResult-style redeemer (constructor 5) is not
      // a withdrawal.
      const info = txInfo(
        'withdraw-tx',
        [utxo('cc', 0), utxo('aa', 1), utxo('bb', 0)],
        [
          spend(0, { tx_hash: 'bb', tx_index: 0 }),
          spend(5, { tx_hash: 'cc', tx_index: 0 }),
        ]
      );
      const { client } = makeClient(['withdraw-tx'], [info]);

      const page = await createKoiosChainProvider(client).listWithdrawals(
        SCRIPT,
        1
      );

      expect(page).toEqual({
        withdrawals: [{ txHash: 'withdraw-tx', redeemerIndex: 1 }],
        isFullPage: false,
      });
    });

    it('skips a withdraw redeemer whose input is not at this payment contract', async () => {
      const info = txInfo(
        'other-contract-tx',
        [utxo('aa', 0, OTHER_SCRIPT)],
        [spend(0, { tx_hash: 'aa', tx_index: 0 })]
      );
      const { client } = makeClient(['other-contract-tx'], [info]);

      const page = await createKoiosChainProvider(client).listWithdrawals(
        SCRIPT,
        1
      );

      expect(page.withdrawals).toEqual([]);
    });

    it('skips a redeemer whose spent input cannot be located', async () => {
      const info = txInfo(
        'odd-tx',
        [utxo('aa', 0)],
        [spend(0, { tx_hash: 'zz', tx_index: 9 }), spend(0, null)]
      );
      const { client } = makeClient(['odd-tx'], [info]);

      const page = await createKoiosChainProvider(client).listWithdrawals(
        SCRIPT,
        1
      );

      expect(page.withdrawals).toEqual([]);
    });

    it('stops instead of advancing when tx_info returns only part of a page', async () => {
      const { client } = makeClient(
        ['present', 'missing'],
        [txInfo('present', [], [])]
      );
      await expect(
        createKoiosChainProvider(client).listWithdrawals(SCRIPT, 1)
      ).rejects.toThrow('Koios has no tx missing');
    });

    it('reports a full page only when the tx slice is full', async () => {
      const hashes = Array.from(
        { length: KOIOS_TXS_PER_PAGE },
        (_, index) => `tx-${index}`
      );
      const { client } = makeClient(
        hashes,
        hashes.map((hash) => txInfo(hash, [], []))
      );

      const page = await createKoiosChainProvider(client).listWithdrawals(
        SCRIPT,
        1
      );

      expect(page.isFullPage).toBe(true);
    });
  });

  describe('txStatus', () => {
    it.each([
      ['every script succeeded', [true, true], true],
      ['a script failed phase-2 validation', [true, false], false],
    ])('when %s', async (_label, flags, expected) => {
      const info = txInfo(
        'tx',
        [],
        flags.map((valid) => spend(0, null, valid))
      );
      const { client } = makeClient([], [info]);

      await expect(
        createKoiosChainProvider(client).txStatus('tx')
      ).resolves.toEqual({ validContract: expected, blockTime: 1_700_000_000 });
    });

    it('fails closed for a tx without script results or without the flag', async () => {
      const noScripts = txInfo('plain', [], []);
      const unflagged = txInfo(
        'unflagged',
        [],
        [{ ...spend(0, null), valid_contract: undefined } as never]
      );
      const { client } = makeClient([], [noScripts, unflagged]);
      const provider = createKoiosChainProvider(client);

      await expect(provider.txStatus('plain')).resolves.toMatchObject({
        validContract: false,
      });
      await expect(provider.txStatus('unflagged')).resolves.toMatchObject({
        validContract: false,
      });
    });

    it('throws for a tx Koios does not know, so the run retries', async () => {
      const { client } = makeClient([], []);
      await expect(
        createKoiosChainProvider(client).txStatus('missing')
      ).rejects.toThrow('Koios has no tx missing');
    });
  });

  it('serves repeated tx lookups from one tx_info request', async () => {
    const info = txInfo('tx', [utxo('aa', 0)], [spend(0, null)]);
    const { client, post } = makeClient([], [info]);
    const provider = createKoiosChainProvider(client);

    await provider.txInputs('tx');
    await provider.txStatus('tx');

    expect(post).toHaveBeenCalledTimes(1);
  });

  it('maps spent inputs to lovelace plus token units with the inline datum', async () => {
    const info = txInfo(
      'tx',
      [
        utxo('aa', 2, SCRIPT, {
          asset_list: [
            {
              policy_id: 'ab'.repeat(28),
              asset_name: '5553444d',
              quantity: '25',
            },
          ],
        }),
        utxo('bb', 0, SCRIPT, { inline_datum: null }),
      ],
      []
    );
    const { client, post } = makeClient([], [info]);

    const inputs = await createKoiosChainProvider(client).txInputs('tx');

    expect(post).toHaveBeenCalledWith(
      'tx_info',
      expect.objectContaining({ _assets: true })
    );
    expect(inputs[0]).toEqual({
      tx_hash: 'aa',
      output_index: 2,
      address: `addr_${SCRIPT.slice(0, 4)}`,
      amount: [
        { unit: 'lovelace', quantity: '7000000' },
        { unit: `${'ab'.repeat(28)}5553444d`, quantity: '25' },
      ],
      datum: { constructor: 0, fields: [] },
    });
    expect(inputs[1].datum).toBeNull();
  });

  describe('assetMintTxHash', () => {
    const ASSET = `${'7e'.repeat(28)}${'cd'.repeat(32)}`;

    it('returns the mint tx of a once-minted asset', async () => {
      const { client, post } = makeClient([], []);
      post.mockResolvedValue([{ minting_tx_hash: 'mint-tx', mint_cnt: 1 }]);

      await expect(
        createKoiosChainProvider(client).assetMintTxHash(ASSET)
      ).resolves.toBe('mint-tx');
      expect(post).toHaveBeenCalledWith('asset_info', {
        _asset_list: [['7e'.repeat(28), 'cd'.repeat(32)]],
      });
    });

    it('uses the earliest positive mint even after a burn and remint', async () => {
      const { client, post, get } = makeClient([], []);
      post.mockResolvedValue([{ minting_tx_hash: 'later', mint_cnt: 2 }]);
      get.mockResolvedValue([
        {
          minting_txs: [
            { tx_hash: 'later', quantity: '1', block_time: 3 },
            { tx_hash: 'burn', quantity: '-1', block_time: 2 },
            { tx_hash: 'first', quantity: '1', block_time: 1 },
          ],
        },
      ]);
      await expect(
        createKoiosChainProvider(client).assetMintTxHash(ASSET)
      ).resolves.toBe('first');
    });

    it('returns null for an unknown or malformed asset without a lookup', async () => {
      const { client, post } = makeClient([], []);
      post.mockResolvedValue([]);
      const provider = createKoiosChainProvider(client);

      await expect(provider.assetMintTxHash(ASSET)).resolves.toBeNull();
      post.mockClear();
      await expect(provider.assetMintTxHash('abcd')).resolves.toBeNull();
      expect(post).not.toHaveBeenCalled();
    });
  });

  it('reads the current NFT holder', async () => {
    const { client, get } = makeClient([], []);
    get.mockResolvedValue([{ payment_address: 'addr_holder' }]);
    const asset = `${'7e'.repeat(28)}${'cd'.repeat(32)}`;

    await expect(
      createKoiosChainProvider(client).assetHolderAddress(asset)
    ).resolves.toBe('addr_holder');
    expect(get).toHaveBeenCalledWith('asset_nft_address', {
      _asset_policy: '7e'.repeat(28),
      _asset_name: 'cd'.repeat(32),
    });

    get.mockResolvedValue([]);
    await expect(
      createKoiosChainProvider(client).assetHolderAddress(asset)
    ).resolves.toBeNull();
  });
});
