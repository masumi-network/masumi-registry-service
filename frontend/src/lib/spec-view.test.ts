import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeSchema, readAgentCard, readOpenApi, readX402 } from './spec-view';

describe('describeSchema', () => {
  it('names a referenced schema and lists its fields', () => {
    const root = {
      components: {
        schemas: {
          Pet: {
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string' }, tag: { type: 'string', format: 'uuid' } },
          },
        },
      },
    };
    const summary = describeSchema(root, { $ref: '#/components/schemas/Pet' });
    assert.equal(summary.label, 'Pet · object');
    assert.deepEqual(summary.refs, ['#/components/schemas/Pet']);
    assert.deepEqual(
      summary.fields.map((field) => [field.name, field.required]),
      [
        ['name', true],
        ['tag', false],
      ],
    );
  });

  it('never resolves a reference through the prototype', () => {
    const summary = describeSchema({}, { $ref: '#/__proto__/constructor' });
    assert.equal(summary.label, '#/__proto__/constructor (unresolved)');
  });

  it('gives up on a reference cycle instead of looping', () => {
    const root = { a: { $ref: '#/b' }, b: { $ref: '#/a' } };
    assert.match(describeSchema(root, { $ref: '#/a' }).label, /unresolved/);
  });

  it('does not follow references outside the document', () => {
    assert.match(describeSchema({}, { $ref: 'https://evil.example/s.json' }).label, /unresolved/);
  });

  it('bounds the work a deeply nested schema can cause', () => {
    let schema: Record<string, unknown> = { type: 'string' };
    for (let depth = 0; depth < 10_000; depth += 1) schema = { type: 'array', items: schema };
    const summary = describeSchema({}, schema);
    assert.ok(summary.label.endsWith('…'));
    assert.ok(summary.label.length <= 201);
  });
});

describe('readOpenApi', () => {
  it('reads the operations of a valid document', () => {
    const view = readOpenApi({
      openapi: '3.1.0',
      info: { title: 'Agent', version: '1.0' },
      servers: [{ url: 'https://agent.example' }, { url: 42 }],
      paths: { '/run': { post: { summary: 'Run' }, notAMethod: {} } },
    });
    assert.ok(view);
    assert.deepEqual(view.servers, ['https://agent.example']);
    assert.deepEqual(
      view.operations.map((operation) => [operation.method, operation.path]),
      [['post', '/run']],
    );
  });

  it('rejects a document without a title, version or openapi field', () => {
    assert.equal(readOpenApi({ info: { title: 'x' } }), null);
    assert.equal(readOpenApi('not an object'), null);
  });
});

describe('readX402', () => {
  it('keeps only resources with a URL', () => {
    const view = readX402({
      x402Version: 1,
      resources: [{ resource: 'https://a/r' }, { type: 'x' }],
    });
    assert.equal(view?.resources.length, 1);
    assert.equal(readX402({ resources: [] }), null);
  });
});

describe('readX402 discovery JSON', () => {
  it('reads URL, path and object entries only when the format is X402Discovery', () => {
    const spec = {
      version: 1,
      endpoints: ['/forecast/btc', { url: 'https://a/r', method: 'POST' }, { method: 'GET' }],
    };
    const view = readX402(spec, 'X402Discovery');
    assert.deepEqual(
      view?.resources.map((r) => [r.resource, r.method]),
      [
        ['/forecast/btc', undefined],
        ['https://a/r', 'POST'],
      ],
    );
    assert.equal(view?.x402Version, 1);
    // The same JSON is not a Masumi manifest, so without the format it is unreadable.
    assert.equal(readX402(spec), null);
  });

  it('splits a Bazaar schema into its input and output parts', () => {
    const input = { type: 'object', properties: { q: { type: 'string' } } };
    const output = { type: 'object' };
    const spec = {
      items: [
        {
          resource: 'https://a/r',
          extensions: { bazaar: { schema: { type: 'object', properties: { input, output } } } },
        },
      ],
    };
    const [resource] = readX402(spec, 'X402Discovery')?.resources ?? [];
    assert.deepEqual(resource?.inputSchema, input);
    assert.deepEqual(resource?.outputSchema, output);
    // $refs in the split parts resolve against the Bazaar wrapper.
    assert.deepEqual(resource?.outputRoot, spec.items[0].extensions.bazaar.schema);
  });

  it('keeps a flat Bazaar schema whole when a field is merely named output', () => {
    const schema = {
      type: 'object',
      properties: { prompt: { type: 'string' }, output: { type: 'string', enum: ['json'] } },
    };
    const spec = { items: [{ resource: 'https://a/r', extensions: { bazaar: { schema } } }] };
    const [resource] = readX402(spec, 'X402Discovery')?.resources ?? [];
    assert.deepEqual(resource?.inputSchema, schema);
    assert.equal(resource?.outputSchema, undefined);
  });

  it('lets a direct schema win over the Bazaar one, also when it is a boolean', () => {
    const spec = {
      items: [
        {
          resource: 'https://a/r',
          outputSchema: false,
          extensions: {
            bazaar: { schema: { properties: { output: { type: 'object' } } } },
          },
        },
      ],
    };
    const [resource] = readX402(spec, 'X402Discovery')?.resources ?? [];
    assert.equal(resource?.outputSchema, undefined);
  });

  it('keeps a flat Bazaar schema whole when a field named output is a boolean', () => {
    const schema = { properties: { prompt: { type: 'string' }, output: false } };
    const spec = { items: [{ resource: 'https://a/r', extensions: { bazaar: { schema } } }] };
    const [resource] = readX402(spec, 'X402Discovery')?.resources ?? [];
    assert.deepEqual(resource?.inputSchema, schema);
  });

  it('keeps a flat Bazaar schema whole when a field named output is an object', () => {
    const schema = {
      properties: { prompt: { type: 'string' }, output: { type: 'object' } },
    };
    const spec = { items: [{ resource: 'https://a/r', extensions: { bazaar: { schema } } }] };
    const [resource] = readX402(spec, 'X402Discovery')?.resources ?? [];
    assert.deepEqual(resource?.inputSchema, schema);
  });

  it('takes the method from another target when the shown one has none', () => {
    const spec = { items: [{ resource: 'https://agent.example/v1', path: 'POST /v1' }] };
    const [resource] = readX402(spec, 'X402Discovery')?.resources ?? [];
    assert.equal(resource?.method, 'POST');
  });

  it('does not show a Bazaar envelope with a boolean output as input', () => {
    const spec = {
      items: [
        {
          resource: 'https://a/r',
          extensions: { bazaar: { schema: { properties: { output: false } } } },
        },
      ],
    };
    const [resource] = readX402(spec, 'X402Discovery')?.resources ?? [];
    assert.equal(resource?.inputSchema, undefined);
  });
});

describe('readAgentCard', () => {
  it('needs a name and ignores non-string protocol versions', () => {
    assert.equal(readAgentCard({}), null);
    const view = readAgentCard({ name: 'Agent', protocolVersions: ['1.0', 2] });
    assert.deepEqual(view?.protocolVersions, ['1.0']);
  });
});
