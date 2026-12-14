import {
  cip25Metadata,
  parseKoiosCursor,
  syncRegistrySourceKoios,
} from './registry-sync-koios';
import type { KoiosClient } from '@/utils/koios/client';
import type { SyncableRegistrySource } from './registry-sync-metadata';

const mockRegistrySourceUpdate = jest.fn();
const mockRegistryEntryFindMany = jest.fn();
const mockInboxFindMany = jest.fn();

jest.mock('@/utils/db', () => ({
  prisma: {
    registrySource: {
      update: (...args: unknown[]) => mockRegistrySourceUpdate(...args),
    },
    registryEntry: {
      findMany: (...args: unknown[]) => mockRegistryEntryFindMany(...args),
    },
    inboxAgentRegistration: {
      findMany: (...args: unknown[]) => mockInboxFindMany(...args),
    },
  },
}));
jest.mock('@/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const POLICY = '7e'.repeat(28);
const source = {
  id: 'source-1',
  policyId: POLICY,
  lastTxId: null,
} as unknown as SyncableRegistrySource;

describe('parseKoiosCursor', () => {
  it.each([
    [null, 0],
    ['abcdef0123', 0], // a Blockfrost tx hash is not a Koios cursor
    ['koios:abc', 0],
    ['koios:-5', 0],
    ['koios:1700000000', 1_700_000_000],
  ])('%s -> %s', (value, expected) => {
    expect(parseKoiosCursor(value)).toBe(expected);
  });
});

describe('cip25Metadata', () => {
  const metadata = (key: string) => ({
    '721': { [POLICY]: { [key]: { name: 'agent' } } },
  });

  it('finds the entry by text name and by hex name', () => {
    const hexName = Buffer.from('agent-1').toString('hex');
    expect(cip25Metadata(metadata('agent-1'), POLICY, hexName)).toEqual({
      name: 'agent',
    });
    expect(cip25Metadata(metadata(hexName), POLICY, hexName)).toEqual({
      name: 'agent',
    });
  });

  it('returns null without a 721 entry for the policy or asset', () => {
    expect(cip25Metadata(null, POLICY, 'aa')).toBeNull();
    expect(cip25Metadata({ '721': {} }, POLICY, 'aa')).toBeNull();
    expect(cip25Metadata(metadata('other'), POLICY, 'aa')).toBeNull();
  });
});

describe('syncRegistrySourceKoios', () => {
  const onMinted = jest.fn();
  const onBurned = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockRegistryEntryFindMany.mockResolvedValue([]);
    mockInboxFindMany.mockResolvedValue([]);
  });

  function clientWith(
    handler: (path: string, params: Record<string, string>) => unknown
  ) {
    const get = jest.fn(async (path: string, params: Record<string, string>) =>
      handler(path, params)
    );
    return { client: { get } as unknown as KoiosClient, get };
  }

  it('re-reads 10 minutes behind the stored cursor and advances it', async () => {
    const { client, get } = clientWith((path) =>
      path === 'policy_asset_info'
        ? [
            {
              asset_name: 'aa',
              total_supply: '1',
              creation_time: 1_700_000_900,
              minting_tx_metadata: null,
            },
          ]
        : []
    );

    await syncRegistrySourceKoios({
      source: {
        ...source,
        lastTxId: 'koios:1700000500',
      } as SyncableRegistrySource,
      client,
      onMinted,
      onBurned,
    });

    expect(get.mock.calls[0][1]).toMatchObject({
      _asset_policy: POLICY,
      or: '(creation_time.gte.1699999900,mint_cnt.gt.1)',
    });
    expect(onMinted).toHaveBeenCalledWith(`${POLICY}aa`, null);
    expect(mockRegistrySourceUpdate).toHaveBeenCalledWith({
      where: { id: 'source-1' },
      data: { lastTxId: 'koios:1700000900' },
    });
  });

  it('scans from the beginning when the cursor is a Blockfrost tx hash', async () => {
    const { client, get } = clientWith(() => []);

    await syncRegistrySourceKoios({
      source: {
        ...source,
        lastTxId: 'ab'.repeat(32),
      } as SyncableRegistrySource,
      client,
      onMinted,
      onBurned,
    });

    expect(get.mock.calls[0][1]).toMatchObject({
      or: '(creation_time.gte.0,mint_cnt.gt.1)',
    });
    expect(mockRegistrySourceUpdate).not.toHaveBeenCalled();
  });

  it('does not sync an asset that is already burned, and deregisters only live rows', async () => {
    const burnedId = `${POLICY}bb`;
    mockRegistryEntryFindMany.mockResolvedValue([
      { assetIdentifier: burnedId },
    ]);
    const { client } = clientWith((path) =>
      path === 'policy_asset_info'
        ? [
            { asset_name: 'bb', total_supply: '0', creation_time: 10 },
            { asset_name: 'cc', total_supply: '1', creation_time: 11 },
          ]
        : [
            { asset_name: 'bb', total_supply: '0', creation_time: 10 },
            { asset_name: 'dd', total_supply: '2', creation_time: 12 },
          ]
    );

    await syncRegistrySourceKoios({ source, client, onMinted, onBurned });

    expect(onMinted).toHaveBeenCalledTimes(1);
    expect(onMinted).toHaveBeenCalledWith(`${POLICY}cc`, null);
    // Only the burned asset is looked up, not the one with supply left.
    expect(
      mockRegistryEntryFindMany.mock.calls[0][0].where.assetIdentifier
    ).toEqual({
      in: [burnedId],
    });
    expect(onBurned).toHaveBeenCalledTimes(1);
    expect(onBurned).toHaveBeenCalledWith(burnedId);
  });

  it('preserves cached specs across lookbacks and applies the next mint once', async () => {
    const row = {
      asset_name: 'ab',
      total_supply: '1',
      creation_time: 1,
      minting_tx_hash: 'first',
    };
    const { client } = clientWith((path) =>
      path === 'policy_asset_info' ? [row] : []
    );
    const args = {
      source: { ...source, id: 'reminted', lastTxId: 'koios:1000' },
      client,
      onMinted,
      onBurned,
    };
    await syncRegistrySourceKoios(args);
    await syncRegistrySourceKoios(args);
    expect(onMinted).toHaveBeenCalledTimes(1);
    row.minting_tx_hash = 'next';
    await syncRegistrySourceKoios(args);
    await syncRegistrySourceKoios(args);
    expect(onMinted).toHaveBeenCalledTimes(2);
    expect(mockRegistrySourceUpdate).not.toHaveBeenCalled();
  });

  it('pages through a full mint page', async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({
      asset_name: index.toString(16).padStart(4, '0'),
      total_supply: '1',
      creation_time: 100 + index,
    }));
    const { client, get } = clientWith((path, params) =>
      path === 'policy_asset_info' && params.offset === '0' ? page : []
    );

    await syncRegistrySourceKoios({ source, client, onMinted, onBurned });

    const offsets = get.mock.calls
      .filter(([path]) => path === 'policy_asset_info')
      .map(([, params]) => params.offset);
    expect(offsets).toEqual(['0', '100']);
    expect(onMinted).toHaveBeenCalledTimes(100);
  });
});
