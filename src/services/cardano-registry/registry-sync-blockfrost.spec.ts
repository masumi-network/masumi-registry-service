import { $Enums } from '@prisma/client';
import { getScriptsRedeemers } from './registry-sync-blockfrost';

const mockConfig = {
  BLOCKFROST_BASE_URLS: {} as { preprod?: string; mainnet?: string },
};
jest.mock('@/utils/config', () => ({
  get CONFIG() {
    return mockConfig;
  },
}));

describe('getScriptsRedeemers', () => {
  beforeEach(() => {
    global.fetch = jest
      .fn()
      .mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
    mockConfig.BLOCKFROST_BASE_URLS = {};
  });

  it('uses the Blockfrost roots by default', async () => {
    await getScriptsRedeemers($Enums.Network.Mainnet, 'key', 'policy', 2);
    await getScriptsRedeemers($Enums.Network.Preprod, 'key', 'policy', 1);

    expect((global.fetch as jest.Mock).mock.calls.map((c) => c[0])).toEqual([
      'https://cardano-mainnet.blockfrost.io/api/v0/scripts/policy/redeemers?count=100&page=2&order=asc',
      'https://cardano-preprod.blockfrost.io/api/v0/scripts/policy/redeemers?count=100&page=1&order=asc',
    ]);
  });

  it('sends the key as project_id to the configured API root', async () => {
    mockConfig.BLOCKFROST_BASE_URLS = {
      preprod: 'https://preprod.insight.iagon.com/api/v0',
    };

    await getScriptsRedeemers($Enums.Network.Preprod, 'insight-key', 'p', 1);

    expect(global.fetch).toHaveBeenCalledWith(
      'https://preprod.insight.iagon.com/api/v0/scripts/p/redeemers?count=100&page=1&order=asc',
      { headers: { project_id: 'insight-key' } }
    );
  });
});
