import { fetchAgentCardBody } from '@/utils/a2a/fetch-agent-card';
import { lookup } from 'node:dns/promises';
import {
  checkX402Manifest,
  parseOpenApiDocument,
  validateAgentCard,
  validateOpenApiSpec,
  validateSpecUrl,
  validateX402Manifest,
} from './index';

jest.mock('@/utils/a2a/fetch-agent-card', () => ({
  fetchAgentCardBody: jest.fn(),
}));

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(),
}));

function mockFetchOnce(options: {
  ok?: boolean;
  status?: number;
  body?: string | string[];
}) {
  const { ok = true, status = 200, body = '' } = options;
  const chunks = Array.isArray(body) ? body : [body];
  (fetchAgentCardBody as jest.Mock).mockResolvedValueOnce(
    ok
      ? { ok: true, body: chunks.join('') }
      : { ok: false, reason: `HTTP ${status}`, unreachable: true }
  );
  const encoder = new TextEncoder();
  (global.fetch as jest.Mock).mockResolvedValueOnce({
    ok,
    status,
    headers: { get: () => 'application/json' },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
  });
}

const VALID_OPENAPI = JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'Test API', version: '1.0.0' },
  paths: {},
});

const VALID_X402_MANIFEST = JSON.stringify({
  x402Version: 2,
  resources: [
    { resource: 'https://agent.example/x/summarize', type: 'http' },
    { resource: 'https://agent.example/x/tool', type: 'mcp' },
  ],
});

describe('spec-validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (fetchAgentCardBody as jest.Mock).mockReset();
    global.fetch = jest.fn();
    // Public IP -> passes the SSRF guard.
    (lookup as jest.Mock).mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ]);
  });

  describe('validateOpenApiSpec', () => {
    it('accepts a valid OpenAPI 3.1 document', async () => {
      mockFetchOnce({ body: VALID_OPENAPI });
      const result = await validateOpenApiSpec(
        'https://agent.example/openapi.json'
      );
      expect(result.outcome).toBe('valid');
      if (result.outcome === 'valid') {
        expect((result.spec as { openapi: string }).openapi).toBe('3.1.0');
      }
    });

    it('rejects a document missing info.version as invalid', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'T' },
          paths: {},
        }),
      });
      const result = await validateOpenApiSpec(
        'https://agent.example/openapi.json'
      );
      expect(result.outcome).toBe('invalid');
    });

    it('rejects a document with none of paths/components/webhooks as invalid', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'T', version: '1.0.0' },
        }),
      });
      const result = await validateOpenApiSpec(
        'https://agent.example/openapi.json'
      );
      expect(result.outcome).toBe('invalid');
    });

    it('treats a non-2xx response as unreachable', async () => {
      mockFetchOnce({ ok: false, status: 502 });
      const result = await validateOpenApiSpec(
        'https://agent.example/openapi.json'
      );
      expect(result.outcome).toBe('unreachable');
    });

    it('rejects a private/SSRF target as unreachable (guard throws)', async () => {
      (lookup as jest.Mock).mockResolvedValue([
        { address: '10.0.0.5', family: 4 },
      ]);
      const result = await validateOpenApiSpec(
        'https://internal.local/openapi.json'
      );
      expect(result.outcome).toBe('unreachable');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('rejects a body over the size cap as invalid', async () => {
      mockFetchOnce({ body: 'x'.repeat(5 * 1024 * 1024 + 1) });
      const result = await validateOpenApiSpec(
        'https://agent.example/openapi.json'
      );
      expect(result.outcome).toBe('invalid');
    });

    it('accepts a YAML OpenAPI document', async () => {
      mockFetchOnce({
        body: 'openapi: 3.1.0\ninfo:\n  title: Test API\n  version: 1.0.0\npaths: {}\n',
      });
      const result = await validateOpenApiSpec(
        'https://agent.example/openapi.yaml'
      );
      expect(result.outcome).toBe('valid');
    });
  });

  describe('parseOpenApiDocument', () => {
    const doc = {
      openapi: '3.1.0',
      info: { title: 'T', version: '1' },
      paths: {},
    };

    it('accepts a JSON document', () => {
      expect(parseOpenApiDocument(JSON.stringify(doc))).toEqual({
        outcome: 'valid',
        spec: doc,
        format: 'OpenApi',
      });
    });

    it('accepts a YAML document', () => {
      const yaml =
        'openapi: 3.0.3\ninfo:\n  title: T\n  version: "1"\npaths: {}\n';
      expect(parseOpenApiDocument(yaml)).toMatchObject({ outcome: 'valid' });
    });

    it('rejects text that is neither JSON nor YAML as invalid', () => {
      expect(parseOpenApiDocument('{ not: [valid')).toMatchObject({
        outcome: 'invalid',
      });
    });

    it('rejects an HTML page as invalid, never unreachable', () => {
      expect(
        parseOpenApiDocument('<!doctype html><html></html>')
      ).toMatchObject({
        outcome: 'invalid',
      });
    });

    it('rejects a JSON document that is not OpenAPI', () => {
      expect(parseOpenApiDocument('{"hello":"world"}')).toMatchObject({
        outcome: 'invalid',
        reason: expect.stringContaining('not a valid OpenAPI document'),
      });
    });
  });

  describe('validateX402Manifest', () => {
    it('accepts a valid x402 resource manifest', async () => {
      mockFetchOnce({ body: VALID_X402_MANIFEST });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result).toMatchObject({
        outcome: 'valid',
        format: 'X402Manifest',
      });
    });

    it('rejects a manifest with no resources as invalid', async () => {
      mockFetchOnce({ body: JSON.stringify({ resources: [] }) });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result.outcome).toBe('invalid');
    });

    it('rejects a resource with a non-URL resource field as invalid', async () => {
      mockFetchOnce({
        body: JSON.stringify({ resources: [{ resource: 'not-a-url' }] }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result.outcome).toBe('invalid');
    });

    it('rejects a non-JSON body as invalid', async () => {
      mockFetchOnce({ body: 'not json at all' });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result.outcome).toBe('invalid');
    });

    it('accepts a resource with a valid embedded JSON Schema', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          resources: [
            {
              resource: 'https://agent.example/x/summarize',
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
              },
            },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result.outcome).toBe('valid');
    });

    it('rejects a resource whose embedded schema violates JSON Schema 2020-12', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          resources: [
            {
              resource: 'https://agent.example/x/summarize',
              // `type` must be a known JSON Schema type, not an arbitrary string.
              outputSchema: { type: 'definitely-not-a-type' },
            },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result.outcome).toBe('invalid');
    });
  });

  describe('validateX402Manifest JSON Schema dialects', () => {
    // Regression: ajv threw on a draft-07 `$schema` instead of returning
    // false, so the health-check item failed instead of reaching a status.
    it('accepts an embedded draft-07 schema', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          resources: [
            {
              resource: 'https://agent.example/x/summarize',
              inputSchema: {
                $schema: 'http://json-schema.org/draft-07/schema#',
                type: 'object',
                properties: { text: { type: 'string' } },
              },
            },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result).toMatchObject({
        outcome: 'valid',
        format: 'X402Manifest',
      });
    });

    // ajv reads an empty `$schema` as absent; it must not pass as 2020-12.
    it.each(['', 'https://example.com/not-a-dialect'])(
      'marks a declared dialect %p it does not know invalid',
      async (dialect) => {
        mockFetchOnce({
          body: JSON.stringify({
            resources: [
              {
                resource: 'https://agent.example/x/summarize',
                inputSchema: { $schema: dialect, type: 'object' },
              },
            ],
          }),
        });
        const result = await validateX402Manifest(
          'https://agent.example/.well-known/x402.json'
        );
        expect(result.outcome).toBe('invalid');
      }
    );

    it('marks an unknown declared dialect invalid instead of throwing', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          resources: [
            {
              resource: 'https://agent.example/x/summarize',
              inputSchema: {
                $schema: 'https://example.com/not-a-dialect',
                type: 'object',
              },
            },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402.json'
      );
      expect(result.outcome).toBe('invalid');
    });
  });

  describe('validateX402Manifest discovery JSON', () => {
    it('accepts a /.well-known/x402 file that lists URL and path strings', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          version: 1,
          resources: [
            'https://agent.example/api/report',
            '/forecast/btc',
            'GET /api/brief',
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result).toMatchObject({
        outcome: 'valid',
        format: 'X402Discovery',
      });
    });

    it('accepts a boolean bazaar schema (true is a valid JSON Schema)', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          items: [
            {
              resource: 'https://agent.example/api',
              extensions: { bazaar: { schema: true } },
            },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result).toMatchObject({
        outcome: 'valid',
        format: 'X402Discovery',
      });
    });

    it('accepts Bazaar-style entries with accepts and a draft-07 bazaar schema', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          x402Version: 2,
          items: [
            {
              resource: 'https://agent.example/api/report',
              type: 'http',
              accepts: [{ scheme: 'exact', network: 'eip155:8453' }],
              extensions: {
                bazaar: {
                  schema: {
                    $schema: 'http://json-schema.org/draft-07/schema#',
                    type: 'object',
                    properties: { input: { type: 'object' } },
                  },
                },
              },
            },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result).toMatchObject({
        outcome: 'valid',
        format: 'X402Discovery',
      });
    });

    it('reads a resources entry with a path as discovery', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          resources: [
            { resource: 'https://agent.example/v1', path: 'POST /v1' },
          ],
        }),
      });
      await expect(
        validateX402Manifest('https://agent.example/.well-known/x402')
      ).resolves.toMatchObject({ outcome: 'valid', format: 'X402Discovery' });
    });

    it('accepts a lowercase method that matches the method in the path', async () => {
      mockFetchOnce({
        body: JSON.stringify({ items: [{ path: 'POST /x', method: 'post' }] }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result).toMatchObject({
        outcome: 'valid',
        format: 'X402Discovery',
      });
    });

    it('rejects a discovery entry whose bazaar schema is not valid JSON Schema', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          endpoints: [
            {
              url: 'https://agent.example/api/report',
              extensions: {
                bazaar: { schema: { type: 'definitely-not-a-type' } },
              },
            },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result.outcome).toBe('invalid');
    });

    // Bazaar items under `resources` also fit the Masumi manifest shape. The
    // price data marks them as discovery, so their schema is still checked.
    it('reads a resources list with accepts as discovery and checks its schema', async () => {
      const doc = (schema: unknown) =>
        JSON.stringify({
          resources: [
            {
              resource: 'https://agent.example/api/report',
              accepts: [{ scheme: 'exact', network: 'eip155:8453' }],
              extensions: { bazaar: { schema } },
            },
          ],
        });
      mockFetchOnce({ body: doc({ type: 'object' }) });
      await expect(
        validateX402Manifest('https://agent.example/.well-known/x402')
      ).resolves.toMatchObject({ outcome: 'valid', format: 'X402Discovery' });
      mockFetchOnce({ body: doc({ type: 'definitely-not-a-type' }) });
      await expect(
        validateX402Manifest('https://agent.example/.well-known/x402')
      ).resolves.toMatchObject({ outcome: 'invalid' });
    });

    it.each([
      ['a string bazaar schema', { extensions: { bazaar: { schema: 'x' } } }],
      ['a URL with an invalid port', { resource: 'https://a.example:99999/x' }],
      ['a protocol-relative URL', { resource: '//evil.example/x' }],
      ['a NUL in a URL', { resource: 'https://a.example/x\x00' }],
      ['a NUL in a path', { path: '/\x00/a' }],
      [
        'a backslash protocol-relative URL',
        { resource: 'GET /\\evil.example/x' },
      ],
      [
        'a third slash after the scheme',
        { resource: 'https:///evil.example/x' },
      ],
      [
        'a URL with no slashes after the scheme',
        { resource: 'https:a.example' },
      ],
      ['a word that is not an HTTP method', { resource: 'FOOBAR /x' }],
      [
        'a method that differs from the path',
        { path: 'POST /x', method: 'GET' },
      ],
      [
        'two targets with different methods',
        { resource: 'GET /x', path: 'POST /x' },
      ],
    ])('rejects a discovery entry with %s', async (_label, fields) => {
      mockFetchOnce({
        body: JSON.stringify({
          items: [{ resource: 'https://agent.example/api', ...fields }],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result.outcome).toBe('invalid');
    });

    // The manifest has no method field, so reading this as a manifest drops it.
    it('reads a resources list with a method as discovery', async () => {
      mockFetchOnce({
        body: JSON.stringify({
          resources: [
            { resource: 'https://agent.example/api', method: 'POST' },
          ],
        }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result).toMatchObject({
        outcome: 'valid',
        format: 'X402Discovery',
      });
    });

    it('rejects an entry that names no resource, url or path', async () => {
      mockFetchOnce({
        body: JSON.stringify({ resources: [{ method: 'GET' }] }),
      });
      const result = await validateX402Manifest(
        'https://agent.example/.well-known/x402'
      );
      expect(result.outcome).toBe('invalid');
    });
  });

  describe('validateAgentCard', () => {
    const CARD_URL = 'https://agent.example/.well-known/agent-card.json';

    function agentCard(overrides: Record<string, unknown> = {}) {
      return JSON.stringify({
        protocolVersions: ['1.0'],
        name: 'Test A2A Agent',
        description: 'Does A2A things',
        version: '1.2.3',
        supportedInterfaces: [
          {
            url: 'https://agent.example/a2a',
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
          },
        ],
        capabilities: { streaming: true },
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [
          {
            id: 'summarize',
            name: 'Summarize',
            description: 'Summarizes text',
            tags: ['nlp'],
            inputModes: ['text/plain'],
            outputModes: ['text/plain'],
          },
        ],
        ...overrides,
      });
    }

    it('accepts a valid agent card', async () => {
      mockFetchOnce({ body: agentCard() });
      const result = await validateAgentCard(CARD_URL, ['1.0']);
      expect(result.outcome).toBe('valid');
      expect(fetchAgentCardBody).toHaveBeenCalledWith(CARD_URL);
      expect(global.fetch).not.toHaveBeenCalled();
      if (result.outcome === 'valid') {
        expect((result.spec as { name: string }).name).toBe('Test A2A Agent');
      }
    });

    it('accepts unknown/newer card fields (passthrough forward-compat)', async () => {
      mockFetchOnce({ body: agentCard({ someFutureField: { a: 1 } }) });
      const result = await validateAgentCard(CARD_URL, ['1.0']);
      expect(result.outcome).toBe('valid');
    });

    it('rejects an interface protocolVersion absent from protocolVersions', async () => {
      mockFetchOnce({
        body: agentCard({
          protocolVersions: ['1.0'],
          supportedInterfaces: [
            {
              url: 'https://agent.example/a2a',
              protocolBinding: 'JSONRPC',
              protocolVersion: '2.0',
            },
          ],
        }),
      });
      const result = await validateAgentCard(CARD_URL, ['1.0']);
      expect(result.outcome).toBe('invalid');
    });

    it('rejects a declared on-chain version the card does not publish', async () => {
      // The on-chain <-> card integrity check: the entry claims 9.9, the card
      // only backs 1.0, so the on-chain claim is false.
      mockFetchOnce({ body: agentCard({ protocolVersions: ['1.0'] }) });
      const result = await validateAgentCard(CARD_URL, ['1.0', '9.9']);
      expect(result.outcome).toBe('invalid');
      if (result.outcome === 'invalid') {
        expect(result.reason).toContain('9.9');
      }
    });

    it('checks declared versions without repeated card-array scans', async () => {
      const protocolVersions = Array.from(
        { length: 512 },
        (_, index) => `${index}.0`
      );
      const declaredVersions = Array.from({ length: 1024 }, (_, index) =>
        index % 2 === 0 ? '999999.0' : '888888.0'
      );
      mockFetchOnce({
        body: agentCard({
          protocolVersions,
          supportedInterfaces: protocolVersions.map((protocolVersion) => ({
            url: 'https://agent.example/a2a',
            protocolBinding: 'JSONRPC',
            protocolVersion,
          })),
        }),
      });
      let membershipOperations = 0;
      const originalIncludes = Array.prototype.includes;
      const originalHas = Set.prototype.has;
      const includesSpy = jest.spyOn(Array.prototype, 'includes');
      const hasSpy = jest.spyOn(Set.prototype, 'has');
      const isMissingVersion = (value: unknown) =>
        value === '999999.0' || value === '888888.0';
      includesSpy.mockImplementation(function (this: unknown[], value, start) {
        if (
          this.length === protocolVersions.length &&
          this[0] === protocolVersions[0] &&
          isMissingVersion(value)
        ) {
          membershipOperations += this.length;
        }
        return originalIncludes.call(this, value, start);
      });
      hasSpy.mockImplementation(function (this: Set<unknown>, value) {
        if (isMissingVersion(value)) membershipOperations += 1;
        return originalHas.call(this, value);
      });
      let result: Awaited<ReturnType<typeof validateAgentCard>>;
      try {
        result = await validateAgentCard(CARD_URL, declaredVersions);
      } finally {
        includesSpy.mockRestore();
        hasSpy.mockRestore();
      }
      expect(result).toEqual({
        outcome: 'invalid',
        reason: `agent card does not support declared protocol version(s): ${declaredVersions.join(', ')}`,
      });
      expect(membershipOperations).toBe(declaredVersions.length);
    });

    it('rejects a published version without a supported interface', async () => {
      mockFetchOnce({ body: agentCard({ protocolVersions: ['1.0', '9.9'] }) });
      const result = await validateAgentCard(CARD_URL, ['9.9']);
      expect(result.outcome).toBe('invalid');
    });

    it.each(['€', '1.0.0', 'v1.0', '1'.repeat(64) + '.0'])(
      'rejects malformed protocol version %s',
      async (version) => {
        mockFetchOnce({
          body: agentCard({
            protocolVersions: [version],
            supportedInterfaces: [
              {
                url: 'https://agent.example/a2a',
                protocolBinding: 'JSONRPC',
                protocolVersion: version,
              },
            ],
          }),
        });
        expect((await validateAgentCard(CARD_URL, [version])).outcome).toBe(
          'invalid'
        );
      }
    );

    it('accepts when every declared version is published by the card', async () => {
      mockFetchOnce({
        body: agentCard({
          protocolVersions: ['1.0', '1.1'],
          supportedInterfaces: ['1.0', '1.1'].map((protocolVersion) => ({
            url: 'https://agent.example/a2a',
            protocolBinding: 'JSONRPC',
            protocolVersion,
          })),
        }),
      });
      const result = await validateAgentCard(CARD_URL, ['1.0', '1.1']);
      expect(result.outcome).toBe('valid');
    });

    it('rejects a non-https card url before fetching (MIP-002 requires https)', async () => {
      const result = await validateAgentCard(
        'http://agent.example/.well-known/agent-card.json',
        ['1.0']
      );
      expect(result.outcome).toBe('invalid');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('rejects a card with no skills as invalid', async () => {
      mockFetchOnce({ body: agentCard({ skills: [] }) });
      const result = await validateAgentCard(CARD_URL, ['1.0']);
      expect(result.outcome).toBe('invalid');
    });

    it('rejects an http supportedInterfaces url as invalid', async () => {
      mockFetchOnce({
        body: agentCard({
          supportedInterfaces: [
            {
              url: 'http://agent.example/a2a',
              protocolBinding: 'JSONRPC',
              protocolVersion: '1.0',
            },
          ],
        }),
      });
      const result = await validateAgentCard(CARD_URL, ['1.0']);
      expect(result.outcome).toBe('invalid');
    });

    it('rejects an unknown protocolBinding as invalid', async () => {
      mockFetchOnce({
        body: agentCard({
          supportedInterfaces: [
            {
              url: 'https://agent.example/a2a',
              protocolBinding: 'SOAP',
              protocolVersion: '1.0',
            },
          ],
        }),
      });
      const result = await validateAgentCard(CARD_URL, ['1.0']);
      expect(result.outcome).toBe('invalid');
    });

    it('rejects a non-JSON body as invalid', async () => {
      mockFetchOnce({ body: 'not json at all' });
      const result = await validateAgentCard(CARD_URL, ['1.0']);
      expect(result.outcome).toBe('invalid');
    });

    it('propagates a blocked card destination as unreachable', async () => {
      (fetchAgentCardBody as jest.Mock).mockResolvedValue({
        ok: false,
        reason: 'blocked url: private-address',
        unreachable: true,
      });
      const result = await validateAgentCard(
        'https://metadata.internal/.well-known/agent-card.json',
        ['1.0']
      );
      expect(result.outcome).toBe('unreachable');
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('validateSpecUrl dispatch', () => {
    it('routes a2a to the agent-card validator, not the x402 one', async () => {
      // Regression guard: the dispatcher was a two-way ternary, so a third kind
      // would silently be validated against the x402 manifest schema.
      mockFetchOnce({
        body: JSON.stringify({
          protocolVersions: ['1.0'],
          name: 'A',
          description: 'd',
          version: '1',
          supportedInterfaces: [
            {
              url: 'https://agent.example/a2a',
              protocolBinding: 'GRPC',
              protocolVersion: '1.0',
            },
          ],
          capabilities: {},
          defaultInputModes: [],
          defaultOutputModes: [],
          skills: [
            {
              id: 's',
              name: 'S',
              description: 'd',
              tags: [],
              inputModes: [],
              outputModes: [],
            },
          ],
        }),
      });
      const result = await validateSpecUrl(
        'a2a',
        'https://agent.example/.well-known/agent-card.json',
        { declaredProtocolVersions: ['1.0'] }
      );
      // An x402 validator would have rejected this body (no `resources`).
      expect(result.outcome).toBe('valid');
    });
  });
});

describe('checkX402Manifest', () => {
  const manifestWith = (inputSchema: unknown) => ({
    x402Version: 2,
    resources: [{ resource: 'https://a.example/x', inputSchema }],
  });

  it('reports a schema in an unknown dialect as invalid instead of throwing', () => {
    expect(
      checkX402Manifest(
        manifestWith({
          $schema: 'https://json-schema.org/draft/2019-09/schema',
        })
      )
    ).toMatchObject({ outcome: 'invalid' });
    expect(checkX402Manifest(manifestWith({ $schema: 5 }))).toMatchObject({
      outcome: 'invalid',
    });
  });

  it('reports a pathologically deep schema as invalid instead of throwing', () => {
    let deep: Record<string, unknown> = { type: 'string' };
    for (let level = 0; level < 5000; level += 1) {
      deep = { type: 'array', items: deep };
    }

    expect(checkX402Manifest(manifestWith(deep))).toMatchObject({
      outcome: 'invalid',
    });
  });
});
