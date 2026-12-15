import { $Enums } from '@prisma/client';
import { logger } from '@/utils/logger';
import { getBlockfrostInstance } from '@/utils/blockfrost';

jest.mock('@/utils/logger', () => ({ logger: { info: jest.fn() } }));

const mockConfig = {
  BLOCKFROST_BASE_URLS: {} as { preprod?: string; mainnet?: string },
};
jest.mock('@/utils/config', () => ({
  get CONFIG() {
    return mockConfig;
  },
}));

describe('getBlockfrostInstance', () => {
  it('never writes the provider API key to the logs', () => {
    const apiKey = 'preprodSecretProjectId123';

    getBlockfrostInstance($Enums.Network.Preprod, apiKey);

    expect(logger.info).toHaveBeenCalled();
    expect(JSON.stringify((logger.info as jest.Mock).mock.calls)).not.toContain(
      apiKey
    );
  });

  it('talks to the default Blockfrost API root without a configured URL', () => {
    mockConfig.BLOCKFROST_BASE_URLS = {};
    const api = getBlockfrostInstance($Enums.Network.Preprod, 'default-key');
    expect(api.apiUrl).toBe('https://cardano-preprod.blockfrost.io/api/v0');
  });

  it('uses the configured full API root per network', () => {
    mockConfig.BLOCKFROST_BASE_URLS = {
      mainnet: 'https://mainnet.insight.iagon.com/api/v0',
    };
    const originalEnv = process.env;
    process.env = { ...originalEnv, BLOCKFROST_CUSTOM_KEY_MAINNET: 'insight' };
    try {
      const mainnet = getBlockfrostInstance($Enums.Network.Mainnet, 'k-main');
      const preprod = getBlockfrostInstance($Enums.Network.Preprod, 'k-pre');
      expect(mainnet.apiUrl).toBe('https://mainnet.insight.iagon.com/api/v0');
      expect(preprod.apiUrl).toBe(
        'https://cardano-preprod.blockfrost.io/api/v0'
      );
      expect(mainnet.options.projectId).toBe('insight');
    } finally {
      process.env = originalEnv;
    }
  });
});
