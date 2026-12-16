// dotenv must not refill variables from the developer's local .env file.
jest.mock('dotenv', () => ({ config: jest.fn() }));

const NUMERIC_VARS = [
  'UPDATE_CARDANO_REGISTRY_INTERVAL',
  'UPDATE_HEALTH_CHECK_INTERVAL',
  'UPDATE_PURCHASE_INDEX_INTERVAL',
  'UPDATE_X402_PROBE_INTERVAL',
  'UPDATE_X402_OPENAPI_DISCOVERY_INTERVAL',
  'DB_CONNECTION_TIMEOUT',
  'DB_CONNECTION_POOL_LIMIT',
  'DB_STAEMENT_TIMEOUT',
  'DB_POOL_TIMEOUT',
] as const;

const originalEnv = process.env;

function loadConfig(env: Record<string, string>) {
  process.env = { DATABASE_URL: 'postgresql://test', ...env };
  let config: typeof import('./index').CONFIG | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    config = require('./index').CONFIG;
  });
  return config!;
}

afterEach(() => {
  process.env = originalEnv;
});

describe('numeric configuration', () => {
  it('uses the documented defaults when the variables are unset', () => {
    expect(loadConfig({})).toMatchObject({
      UPDATE_CARDANO_REGISTRY_INTERVAL: 50,
      UPDATE_HEALTH_CHECK_INTERVAL: 100,
      UPDATE_PURCHASE_INDEX_INTERVAL: 300,
      UPDATE_X402_PROBE_INTERVAL: 3600,
      UPDATE_X402_OPENAPI_DISCOVERY_INTERVAL: 21600,
      RANKING_WEIGHTS: { distinctBuyers: 0.6, uptime: 0.3, lineageAge: 0.1 },
      DB_CONNECTION_TIMEOUT: 20,
      DB_CONNECTION_POOL_LIMIT: 5,
      DB_STAEMENT_TIMEOUT: 25000,
      DB_POOL_TIMEOUT: 25,
    });
  });

  it('accepts valid values', () => {
    expect(
      loadConfig({
        UPDATE_CARDANO_REGISTRY_INTERVAL: '120',
        UPDATE_HEALTH_CHECK_INTERVAL: ' 300 ',
        DB_CONNECTION_POOL_LIMIT: '10',
      })
    ).toMatchObject({
      UPDATE_CARDANO_REGISTRY_INTERVAL: 120,
      UPDATE_HEALTH_CHECK_INTERVAL: 300,
      DB_CONNECTION_POOL_LIMIT: 10,
    });
  });

  describe.each(NUMERIC_VARS)('%s', (name) => {
    it.each([
      ['garbage', 'garbage'],
      ['NaN', 'NaN'],
      ['Infinity', 'Infinity'],
      ['-Infinity', '-Infinity'],
      ['an empty string', ''],
      ['whitespace', '   '],
      ['a negative number', '-1'],
      ['zero', '0'],
      // 20000 is in range for every variable, so only the notation fails.
      ['hex notation', '0x4e20'],
      ['exponent notation', '2e4'],
      ['a leading plus sign', '+20000'],
    ])('rejects %s and names the variable', (_label, value) => {
      expect(() => loadConfig({ [name]: value })).toThrow(
        new RegExp(`^Invalid ${name} ENV variable`)
      );
    });
  });

  // The pool limit is not a timer, so it has no timer cap.
  it.each(NUMERIC_VARS.filter((name) => name !== 'DB_CONNECTION_POOL_LIMIT'))(
    'rejects a %s that would overflow a Node timer',
    (name) => {
      expect(() => loadConfig({ [name]: '99999999999' })).toThrow(
        new RegExp(`^Invalid ${name} ENV variable`)
      );
    }
  );

  it('keeps the existing minimums', () => {
    expect(() =>
      loadConfig({ UPDATE_CARDANO_REGISTRY_INTERVAL: '19' })
    ).toThrow(/UPDATE_CARDANO_REGISTRY_INTERVAL/);
    expect(() => loadConfig({ DB_STAEMENT_TIMEOUT: '9999' })).toThrow(
      /DB_STAEMENT_TIMEOUT/
    );
  });

  it('bounds the health-check interval like the registry sync interval', () => {
    expect(() => loadConfig({ UPDATE_HEALTH_CHECK_INTERVAL: '19' })).toThrow(
      /UPDATE_HEALTH_CHECK_INTERVAL/
    );
    expect(loadConfig({ UPDATE_HEALTH_CHECK_INTERVAL: '20' })).toMatchObject({
      UPDATE_HEALTH_CHECK_INTERVAL: 20,
    });
  });

  it('keeps the x402 probe interval at least five minutes', () => {
    expect(() => loadConfig({ UPDATE_X402_PROBE_INTERVAL: '299' })).toThrow(
      /UPDATE_X402_PROBE_INTERVAL/
    );
    expect(loadConfig({ UPDATE_X402_PROBE_INTERVAL: '300' })).toMatchObject({
      UPDATE_X402_PROBE_INTERVAL: 300,
    });
  });

  describe('X402_DISCOVERY_FACILITATOR_URL', () => {
    it('defaults to the Coinbase CDP facilitator', () => {
      expect(loadConfig({})).toMatchObject({
        X402_DISCOVERY_FACILITATOR_URL:
          'https://api.cdp.coinbase.com/platform/v2/x402',
      });
    });

    it('accepts an https url and drops a trailing slash', () => {
      expect(
        loadConfig({
          X402_DISCOVERY_FACILITATOR_URL: 'https://facilitator.example/x402/',
        })
      ).toMatchObject({
        X402_DISCOVERY_FACILITATOR_URL: 'https://facilitator.example/x402',
      });
    });

    it.each([
      ['http', 'http://facilitator.example'],
      ['garbage', 'not a url'],
      ['userinfo', 'https://user:pw@facilitator.example'],
      ['a query string', 'https://facilitator.example/x?a=1'],
      ['a custom port', 'https://facilitator.example:8443'],
      ['an empty query', 'https://facilitator.example/x?'],
      ['an empty fragment', 'https://facilitator.example/x#'],
      ['a backslash', 'https://facilitator.example\\@evil.example'],
    ])('rejects %s and names the variable', (_label, value) => {
      expect(() =>
        loadConfig({ X402_DISCOVERY_FACILITATOR_URL: value })
      ).toThrow(/^Invalid X402_DISCOVERY_FACILITATOR_URL ENV variable/);
    });
  });

  it('keeps the x402 OpenAPI discovery interval at least five minutes', () => {
    expect(() =>
      loadConfig({ UPDATE_X402_OPENAPI_DISCOVERY_INTERVAL: '299' })
    ).toThrow(/UPDATE_X402_OPENAPI_DISCOVERY_INTERVAL/);
    expect(
      loadConfig({ UPDATE_X402_OPENAPI_DISCOVERY_INTERVAL: '300' })
    ).toMatchObject({ UPDATE_X402_OPENAPI_DISCOVERY_INTERVAL: 300 });
  });

  it('requires a whole number of pool connections', () => {
    expect(() => loadConfig({ DB_CONNECTION_POOL_LIMIT: '2.5' })).toThrow(
      /DB_CONNECTION_POOL_LIMIT/
    );
  });

  it('rejects a malformed ranking weight and an all-zero weight set', () => {
    expect(() => loadConfig({ RANKING_WEIGHT_UPTIME: '-1' })).toThrow(
      /^Invalid RANKING_WEIGHT_UPTIME ENV variable/
    );
    expect(() =>
      loadConfig({
        RANKING_WEIGHT_DISTINCT_BUYERS: '0',
        RANKING_WEIGHT_UPTIME: '0',
        RANKING_WEIGHT_LINEAGE_AGE: '0',
      })
    ).toThrow(/RANKING_WEIGHT_\*/);
  });
});

describe('Blockfrost base URL configuration', () => {
  it('leaves the SDK default in place when unset or blank', () => {
    expect(loadConfig({}).BLOCKFROST_BASE_URLS).toEqual({
      preprod: undefined,
      mainnet: undefined,
    });
    expect(
      loadConfig({ BLOCKFROST_BASE_URL_PREPROD: '  ' }).BLOCKFROST_BASE_URLS
    ).toEqual({ preprod: undefined, mainnet: undefined });
  });

  it('keeps the full API root and drops trailing slashes', () => {
    expect(
      loadConfig({
        BLOCKFROST_BASE_URL_PREPROD:
          'https://preprod.insight.iagon.com/api/v0/',
        BLOCKFROST_BASE_URL_MAINNET: 'http://localhost:8080',
      }).BLOCKFROST_BASE_URLS
    ).toEqual({
      preprod: 'https://preprod.insight.iagon.com/api/v0',
      mainnet: 'http://localhost:8080',
    });
  });

  it.each([
    'not a url',
    'ftp://example.com/api/v0',
    'https://user:pass@example.com/api/v0',
    'https://example.com/api/v0?key=secret',
    'https://example.com/api/v0#frag',
  ])('rejects %s without echoing the value', (value) => {
    let message = '';
    try {
      loadConfig({ BLOCKFROST_BASE_URL_MAINNET: value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(
      /^Invalid BLOCKFROST_BASE_URL_MAINNET ENV variable/
    );
    expect(message).not.toContain('secret');
    expect(message).not.toContain('pass');
  });
});

describe('Koios provider configuration', () => {
  it('defaults to Blockfrost and the public Koios roots', () => {
    const config = loadConfig({});
    expect(config.CARDANO_PROVIDERS).toEqual({
      preprod: 'blockfrost',
      mainnet: 'blockfrost',
    });
    expect(config.KOIOS.baseUrls).toEqual({
      preprod: 'https://preprod.koios.rest/api/v1',
      mainnet: 'https://api.koios.rest/api/v1',
    });
    expect(config.KOIOS.apiKeys).toEqual({
      preprod: undefined,
      mainnet: undefined,
    });
  });

  it('selects the provider per network, ignoring case and whitespace', () => {
    expect(
      loadConfig({
        CARDANO_PROVIDER_PREPROD: ' Koios ',
        CARDANO_PROVIDER_MAINNET: 'blockfrost',
      }).CARDANO_PROVIDERS
    ).toEqual({ preprod: 'koios', mainnet: 'blockfrost' });
  });

  it('rejects an unknown provider', () => {
    expect(() => loadConfig({ CARDANO_PROVIDER_MAINNET: 'ogmios' })).toThrow(
      /^Invalid CARDANO_PROVIDER_MAINNET ENV variable/
    );
  });

  it('accepts a self-hosted Koios root and optional keys', () => {
    const config = loadConfig({
      KOIOS_BASE_URL_PREPROD: 'http://localhost:8053/api/v1/',
      KOIOS_API_KEY_PREPROD: ' tok.en-1 ',
    });
    expect(config.KOIOS.baseUrls.preprod).toBe('http://localhost:8053/api/v1');
    expect(config.KOIOS.apiKeys.preprod).toBe('tok.en-1');
  });

  it('rejects a malformed key without echoing it', () => {
    let message = '';
    try {
      loadConfig({ KOIOS_API_KEY_MAINNET: 'leaky-tok en' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^Invalid KOIOS_API_KEY_MAINNET ENV variable/);
    expect(message).not.toContain('leaky');
  });
});
