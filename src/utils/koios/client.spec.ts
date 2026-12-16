import { createKoiosClient, KoiosRequestError } from './client';

jest.mock('@/utils/config', () => ({
  CONFIG: { KOIOS: { baseUrls: {}, apiKeys: {} } },
}));

describe('Koios client', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock;
    fetchMock.mockResolvedValue({ ok: true, text: async () => '[]' });
  });

  it('sends the API key as a bearer token and query params on the URL', async () => {
    const client = createKoiosClient({
      baseUrl: 'https://koios.example/api/v1',
      apiKey: 'secret-token',
    });

    await client.post('credential_txs', { a: 1 }, { limit: '5' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      'https://koios.example/api/v1/credential_txs?limit=5'
    );
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe('Bearer secret-token');
    expect(init.body).toBe('{"a":1}');
  });

  it('preserves Plutus integers beyond safe number precision', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      text: async () => '[{"int":9007199254740993}]',
    });
    await expect(
      createKoiosClient({ baseUrl: 'https://example.com' }).get('tx_info')
    ).resolves.toEqual([{ int: 9007199254740993n }]);
  });

  it('sends no authorization header without a key', async () => {
    const client = createKoiosClient({
      baseUrl: 'https://koios.example/api/v1',
    });

    await client.get('tip');

    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty(
      'authorization'
    );
  });

  it('reports a failed request by status and endpoint, never the key or URL', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429 });
    const client = createKoiosClient({
      baseUrl: 'https://koios.example/api/v1',
      apiKey: 'secret-token',
    });

    const error: unknown = await client.get('tip').catch((caught) => caught);

    expect(error).toBeInstanceOf(KoiosRequestError);
    const failure = error as KoiosRequestError;
    expect(failure.status).toBe(429);
    expect(failure.message).toBe('Koios request to tip failed with status 429');
    expect(failure.message).not.toContain('secret-token');
  });
});
