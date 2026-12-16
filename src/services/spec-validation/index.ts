import Ajv2020 from 'ajv/dist/2020.js';
import AjvDraft07 from 'ajv';
import { $Enums } from '@prisma/client';
import { parse as parseYaml } from 'yaml';
import { z } from '@/utils/zod-openapi';
import { logger } from '@/utils/logger';
import {
  PublicUrlValidationError,
  validatePublicUrl,
} from '@/utils/public-url';
import { fetchAgentCardBody } from '@/utils/a2a/fetch-agent-card';
import { agentCardSchema } from '@/utils/a2a/agent-card';

// Bounds for fetching an untrusted, agent-supplied spec URL (OWASP SSRF):
// resolve+reject non-public targets, never follow redirects (a public URL could
// 30x into an internal address), and cap time + size.
const FETCH_TIMEOUT_MS = 20_000;
const MAX_SPEC_BYTES = 5 * 1024 * 1024; // 5 MiB

export type SpecKind = 'openapi' | 'x402' | 'a2a';

// `valid`       — reachable and a valid spec (-> Online, cache the snapshot)
// `invalid`     — reachable but not a valid spec (-> Invalid)
// `unreachable` — network error / SSRF rejection / timeout (-> Offline)
export type SpecValidationOutcome =
  | { outcome: 'valid'; spec: unknown; format: $Enums.SpecFormat }
  | { outcome: 'invalid'; reason: string }
  | { outcome: 'unreachable'; reason: string };

// OpenAPI validation enforces the 3.1 spec's "valid document" requirements
// structurally (openapi + info{title,version} + at least one of paths /
// components / webhooks) and accepts JSON or YAML. x402 manifests are validated
// structurally AND each embedded input/output schema is checked against the JSON
// Schema dialect it declares (2020-12 by default, or draft-07) with ajv. External $refs are never dereferenced, so there
// is no $ref-based SSRF channel. (Full OpenAPI conformance — every embedded
// Operation/Schema object — would need a dedicated 3.1 parser such as
// @readme/openapi-parser, which is not installed here.)
const jsonObjectSchema = z.record(z.string(), z.unknown());

// 2020-12 validator, reused across calls. strict:false so an agent schema may
// carry annotation keywords ajv does not recognise; validateSchema still rejects
// anything that violates the 2020-12 meta-schema.
const ajv2020 = new Ajv2020({ strict: false });
// x402 sellers often publish draft-07 schemas (the x402 Bazaar extension does).
const ajvDraft07 = new AjvDraft07({ strict: false });
const DRAFT_07_IDS = new Set([
  'http://json-schema.org/draft-07/schema#',
  'http://json-schema.org/draft-07/schema',
]);
const DRAFT_2020_12_IDS = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2020-12/schema#',
]);

// True when `schema` is a valid JSON Schema for the dialect it declares:
// 2020-12 when `$schema` is absent or 2020-12, draft-07 when it says draft-07.
// Any other declared dialect is rejected. ajv throws (it does not return
// false) on a `$schema` it does not know, so that path is caught here and the
// entry is marked invalid instead of failing the whole health-check item.
function isValidJsonSchema(schema: Record<string, unknown>): boolean {
  const declared = schema.$schema;
  let validator: Ajv2020 | AjvDraft07;
  if (declared === undefined) validator = ajv2020;
  else if (typeof declared !== 'string') return false;
  else if (DRAFT_07_IDS.has(declared)) validator = ajvDraft07;
  // ajv treats an empty `$schema` as absent, so only known IDs pass here.
  else if (DRAFT_2020_12_IDS.has(declared)) validator = ajv2020;
  else return false;
  try {
    return validator.validateSchema(schema) === true;
  } catch {
    return false;
  }
}

const openApiDocumentSchema = z
  .object({
    // 3.0.x or 3.1.x; the doc self-declares its patch version.
    openapi: z
      .string()
      .regex(/^3\.(0|1)\.\d+$/, 'openapi must be a 3.0.x or 3.1.x version'),
    info: z.object({
      title: z.string().min(1),
      version: z.string().min(1),
    }),
    paths: jsonObjectSchema.optional(),
    components: jsonObjectSchema.optional(),
    webhooks: jsonObjectSchema.optional(),
  })
  // OpenAPI 3.1 relaxed 3.0's "paths required" to "at least one of paths,
  // components or webhooks".
  .refine(
    (doc) =>
      doc.paths != null || doc.components != null || doc.webhooks != null,
    'document must contain at least one of paths, components or webhooks'
  );

// x402 resource manifest (Masumi-defined; see docs/x402-agent-manifest.md).
// Pricing is agent-level (SupportedPaymentSources), so resources carry no
// `accepts`. Embedded input/output schemas are accepted as objects here; strict
// JSON-Schema-dialect validation is the deferred follow-up.
const x402ManifestSchema = z.object({
  x402Version: z.number().int().optional(),
  resources: z
    .array(
      z.object({
        resource: z.string().url(),
        type: z.enum(['http', 'mcp']).optional(),
        description: z.string().optional(),
        mimeType: z.string().optional(),
        inputSchema: jsonObjectSchema.optional(),
        outputSchema: jsonObjectSchema.optional(),
      })
    )
    .min(1),
});

// Plain x402 discovery JSON, as sellers publish it at /.well-known/x402 or as
// the x402 Bazaar lists it. It is a different format from the Masumi manifest
// above, so the registry records it as SpecFormat.X402Discovery. The list sits
// under `resources`, `endpoints` or `items`. Each entry is a URL or path string
// ("https://...", "/path" or "GET /path"), or an object that names the
// resource by `resource`, `url` or `path`. Price data (`accepts`) and the rest
// stay as the seller wrote them; the registry does not price from this file.
// A path ("/x") or an HTTP method plus path ("GET /x"). "//host" and "/\\host"
// are protocol-relative URLs that point at another host, so they are not paths.
const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;
const DISCOVERY_PATH_PATTERN = new RegExp(
  `^(?:(?:${HTTP_METHODS.join('|')}) )?\\/(?![/\\\\])\\S*$`
);
// Control characters (NUL, DEL, ...): new URL() strips some of them, so the
// stored target would differ from the one that was checked.
const hasControlChar = (value: string) =>
  [...value].some((char) => char <= '\x1f' || char === '\x7f');
function isDiscoveryTarget(value: string): boolean {
  if (hasControlChar(value)) return false;
  if (DISCOVERY_PATH_PATTERN.test(value)) return true;
  // new URL() would also accept "https:host" and normalise it.
  // A third slash or a backslash after the scheme is normalised away too.
  if (/\s/.test(value) || !/^https?:\/\/[^/\\]/i.test(value)) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}
const discoveryTargetSchema = z
  .string()
  .refine(
    isDiscoveryTarget,
    'resource must be an http(s) URL, a /path or "METHOD /path"'
  );
const discoveryEntrySchema = z.union([
  discoveryTargetSchema,
  z
    .object({
      resource: discoveryTargetSchema.optional(),
      url: discoveryTargetSchema.optional(),
      path: discoveryTargetSchema.optional(),
      // Free text: real sellers write values such as "GET-or-POST".
      method: z.string().optional(),
      accepts: z.array(jsonObjectSchema).optional(),
    })
    .passthrough()
    .refine(
      (entry) =>
        entry.resource != null || entry.url != null || entry.path != null,
      'each entry needs resource, url or path'
    )
    // "POST /x" with method "GET" (or with "GET /x" as its other target)
    // names two different calls.
    .refine((entry) => {
      const methods = [entry.resource, entry.url, entry.path]
        .map((target) => target?.match(/^([A-Z]+) /)?.[1])
        .concat(entry.method?.toUpperCase())
        .filter((method) => method != null);
      return new Set(methods).size <= 1;
    }, 'method does not match the method in the path'),
]);
const X402_DISCOVERY_LIST_KEYS = ['resources', 'endpoints', 'items'] as const;

function discoveryEntries(doc: unknown): unknown[] | null {
  if (doc == null || typeof doc !== 'object' || Array.isArray(doc)) return null;
  for (const key of X402_DISCOVERY_LIST_KEYS) {
    const list = (doc as Record<string, unknown>)[key];
    if (Array.isArray(list)) return list;
  }
  return null;
}

// Read the declared URLs from the original cached document. A URL schema
// normalizes tabs and newlines, so its transformed output is not the stored URL.
export function x402Resources(
  entry: {
    spec: unknown;
    x402ResourcesUrl: string | null;
  },
  getOnly = false
): string[] | null {
  const list = discoveryEntries(entry.spec);
  if (!list) return null;
  const resources: string[] = [];
  for (const item of list) {
    const parsed = discoveryEntrySchema.safeParse(item);
    if (!parsed.success) continue;
    const value = parsed.data;
    const targets =
      typeof value === 'string'
        ? [value]
        : [value.resource, value.url, value.path];
    const target = targets.find((url) => url != null);
    if (!target || (typeof value !== 'string' && value.type === 'mcp'))
      continue;
    // A method can be attached to a second field, e.g. {url, path: 'POST /submit'}.
    if (getOnly) {
      const explicit =
        typeof value === 'string' ? undefined : value.method?.toUpperCase();
      if (explicit && explicit !== 'GET') continue;
      if (targets.some((url) => url && /^(?!GET )[A-Z]+ /.test(url))) continue;
    }
    const url = target.replace(/^[A-Z]+ /, '');
    if (url.startsWith('/')) {
      if (!entry.x402ResourcesUrl || !URL.canParse(url, entry.x402ResourcesUrl))
        continue;
      resources.push(new URL(url, entry.x402ResourcesUrl).href);
    } else {
      resources.push(url);
    }
  }
  return resources;
}

// JSON Schemas a discovery entry can carry: the Bazaar extension's
// extensions.bazaar.schema, and inputSchema / outputSchema as in the manifest.
// Returns [label, value] for each one that is present, whatever its type.
function discoverySchemasOf(entry: unknown): [string, unknown][] {
  if (entry == null || typeof entry !== 'object') return [];
  const record = entry as Record<string, unknown>;
  const found: [string, unknown][] = [];
  for (const key of ['inputSchema', 'outputSchema']) {
    if (record[key] !== undefined) found.push([key, record[key]]);
  }
  const extensions = record.extensions;
  if (extensions != null && typeof extensions === 'object') {
    const bazaar = (extensions as Record<string, unknown>).bazaar;
    if (bazaar != null && typeof bazaar === 'object') {
      const schema = (bazaar as Record<string, unknown>).schema;
      if (schema !== undefined)
        found.push(['extensions.bazaar.schema', schema]);
    }
  }
  return found;
}

// true and false are valid JSON Schemas too (match anything / nothing).
function isJsonSchemaObject(value: unknown): boolean {
  if (typeof value === 'boolean') return true;
  return (
    value != null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    isValidJsonSchema(value as Record<string, unknown>)
  );
}

// True when the document carries fields that only discovery JSON uses: a list
// under `endpoints` / `items`, string entries, or entries with price data
// (`accepts`), extensions, an HTTP method, or a `url` / `path` target. Such a
// document is never read as a manifest.
function hasDiscoveryMarkers(doc: unknown): boolean {
  const list = discoveryEntries(doc);
  if (list == null) return false;
  if (!Array.isArray((doc as Record<string, unknown>).resources)) return true;
  return list.some(
    (entry) =>
      typeof entry === 'string' ||
      (entry != null &&
        typeof entry === 'object' &&
        ['accepts', 'extensions', 'method', 'url', 'path'].some(
          (key) => key in entry
        ))
  );
}

function validateX402Discovery(doc: unknown): string | null {
  const list = discoveryEntries(doc);
  if (list == null) {
    return `no ${X402_DISCOVERY_LIST_KEYS.join(' / ')} list`;
  }
  if (list.length === 0) return 'the list is empty';
  // One entry at a time: stop at the first bad entry instead of building an
  // error for every entry of a large document.
  for (const entry of list) {
    const result = discoveryEntrySchema.safeParse(entry);
    if (!result.success) return result.error.issues[0]?.message ?? 'unknown';
  }
  for (const [index, entry] of list.entries()) {
    for (const [label, schema] of discoverySchemasOf(entry)) {
      if (!isJsonSchemaObject(schema)) {
        return `entry ${index} ${label} is not a valid JSON Schema`;
      }
    }
  }
  return null;
}

type FetchResult =
  | { ok: true; body: string }
  | { ok: false; reason: string; unreachable: boolean };

async function fetchSpecBody(url: string): Promise<FetchResult> {
  let controller: AbortController | null = null;
  let timeoutId: NodeJS.Timeout | null = null;
  try {
    // SSRF guard: resolves DNS and rejects private/loopback/metadata targets.
    const { normalizedUrl } = await validatePublicUrl(url, {
      allowQuery: true,
    });
    controller = new AbortController();
    timeoutId = setTimeout(() => controller?.abort(), FETCH_TIMEOUT_MS);
    const response = await fetch(normalizedUrl, {
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        accept: 'application/json, application/yaml, text/yaml, text/plain',
      },
    });
    if (!response.ok || response.body == null) {
      return {
        ok: false,
        reason: `HTTP ${response.status}`,
        unreachable: true,
      };
    }
    // Enforce the size cap while streaming so an unbounded body can never
    // exhaust memory, even when the server omits Content-Length.
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_SPEC_BYTES) {
          await reader.cancel();
          controller.abort(); // also tear down the underlying request, not just the body stream
          return {
            ok: false,
            reason: `spec exceeds ${MAX_SPEC_BYTES} byte limit`,
            unreachable: false,
          };
        }
        chunks.push(value);
      }
    }
    return { ok: true, body: Buffer.concat(chunks).toString('utf8') };
  } catch (error) {
    // Abort a still-pending request on the error path only (on success the body
    // is already fully read, so aborting there would be a confusing no-op).
    controller?.abort();
    // A blocked (SSRF) URL is a hard config error, not a transient outage, but
    // both map to "unreachable" so the caller marks Offline and the periodic
    // loop keeps re-checking (a DNS record can later resolve to a public IP).
    const reason =
      error instanceof PublicUrlValidationError
        ? `blocked url: ${error.code}`
        : error instanceof Error
          ? error.message
          : String(error);
    return { ok: false, reason, unreachable: true };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

interface ParseOptions {
  /** false: the body must be JSON (an untrusted body is never YAML-parsed). */
  allowYaml?: boolean;
  /** Aliases the YAML parser may resolve; the library default is 100. */
  maxAliasCount?: number;
}

function parseJsonOrYaml(
  body: string,
  { allowYaml = true, maxAliasCount }: ParseOptions
): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    if (!allowYaml) throw error;
    // OpenAPI documents are commonly YAML; fall back before giving up.
    return parseYaml(body, { maxAliasCount });
  }
}

/** Structurally validate an OpenAPI 3.0/3.1 document body (JSON or YAML). */
export function parseOpenApiDocument(
  body: string,
  options: ParseOptions = {}
): SpecValidationOutcome {
  let parsed: unknown;
  try {
    parsed = parseJsonOrYaml(body, options);
  } catch (error) {
    return {
      outcome: 'invalid',
      reason: `${options.allowYaml === false ? 'not JSON' : 'not JSON or YAML'}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const result = openApiDocumentSchema.safeParse(parsed);
  if (!result.success) {
    return {
      outcome: 'invalid',
      reason: `not a valid OpenAPI document: ${result.error.issues[0]?.message ?? 'unknown'}`,
    };
  }
  return { outcome: 'valid', spec: parsed, format: $Enums.SpecFormat.OpenApi };
}

/** Fetch + structurally validate an OpenAPI 3.0/3.1 document (JSON or YAML). */
export async function validateOpenApiSpec(
  url: string
): Promise<SpecValidationOutcome> {
  const fetched = await fetchSpecBody(url);
  if (!fetched.ok) {
    return {
      outcome: fetched.unreachable ? 'unreachable' : 'invalid',
      reason: fetched.reason,
    };
  }
  return parseOpenApiDocument(fetched.body);
}

/**
 * Fetch + validate an x402 spec. A document with discovery-only fields (see
 * hasDiscoveryMarkers) is validated as x402 discovery JSON
 * (SpecFormat.X402Discovery). Any other document is tried as a Masumi resource
 * manifest first (SpecFormat.X402Manifest), then as discovery JSON, so callers
 * can tell the two formats apart.
 */
export async function validateX402Manifest(
  url: string
): Promise<SpecValidationOutcome> {
  const fetched = await fetchSpecBody(url);
  if (!fetched.ok) {
    return {
      outcome: fetched.unreachable ? 'unreachable' : 'invalid',
      reason: fetched.reason,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fetched.body);
  } catch (error) {
    return {
      outcome: 'invalid',
      reason: `manifest is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return checkX402Manifest(parsed);
}

export function checkX402Manifest(parsed: unknown): SpecValidationOutcome {
  if (hasDiscoveryMarkers(parsed)) {
    const discoveryError = validateX402Discovery(parsed);
    return discoveryError == null
      ? {
          outcome: 'valid',
          spec: parsed,
          format: $Enums.SpecFormat.X402Discovery,
        }
      : {
          outcome: 'invalid',
          reason: `not a valid x402 discovery document (${discoveryError})`,
        };
  }
  const result = x402ManifestSchema.safeParse(parsed);
  if (!result.success) {
    const discoveryError = validateX402Discovery(parsed);
    if (discoveryError == null) {
      return {
        outcome: 'valid',
        spec: parsed,
        format: $Enums.SpecFormat.X402Discovery,
      };
    }
    return {
      outcome: 'invalid',
      reason:
        `not a Masumi x402 manifest (${result.error.issues[0]?.message ?? 'unknown'}) ` +
        `and not an x402 discovery document (${discoveryError})`,
    };
  }
  // Each embedded input/output schema must be a valid JSON Schema.
  for (const [index, resource] of result.data.resources.entries()) {
    for (const key of ['inputSchema', 'outputSchema'] as const) {
      const schema = resource[key];
      if (schema != null && !isValidJsonSchema(schema)) {
        return {
          outcome: 'invalid',
          reason: `resources[${index}].${key} is not a valid JSON Schema`,
        };
      }
    }
  }
  return {
    outcome: 'valid',
    spec: parsed,
    format: $Enums.SpecFormat.X402Manifest,
  };
}

export async function validateAgentCard(
  url: string,
  declaredProtocolVersions: string[]
): Promise<SpecValidationOutcome> {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return { outcome: 'invalid', reason: 'agent card url is not a valid URL' };
  }
  if (protocol !== 'https:') {
    return { outcome: 'invalid', reason: 'agent card url must use https' };
  }

  const fetched = await fetchAgentCardBody(url);
  if (!fetched.ok) {
    return {
      outcome: fetched.unreachable ? 'unreachable' : 'invalid',
      reason: fetched.reason,
    };
  }
  let parsed: unknown;
  try {
    // Agent cards are JSON (unlike OpenAPI documents, which are often YAML).
    parsed = JSON.parse(fetched.body);
  } catch (error) {
    return {
      outcome: 'invalid',
      reason: `agent card is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const result = agentCardSchema.safeParse(parsed);
  if (!result.success) {
    return {
      outcome: 'invalid',
      reason: `not a valid agent card: ${result.error.issues[0]?.message ?? 'unknown'}`,
    };
  }
  const supportedVersions = new Set(result.data.protocolVersions);
  const missingVersions = declaredProtocolVersions.filter(
    (version) => !supportedVersions.has(version)
  );
  if (missingVersions.length > 0) {
    return {
      outcome: 'invalid',
      reason: `agent card does not support declared protocol version(s): ${missingVersions.join(', ')}`,
    };
  }
  return {
    outcome: 'valid',
    spec: parsed,
    format: $Enums.SpecFormat.A2AAgentCard,
  };
}

/** Validate whichever spec kind an entry advertises. */
export async function validateSpecUrl(
  kind: SpecKind,
  url: string,
  options: { declaredProtocolVersions?: string[] } = {}
): Promise<SpecValidationOutcome> {
  let outcome: SpecValidationOutcome;
  switch (kind) {
    case 'openapi':
      outcome = await validateOpenApiSpec(url);
      break;
    case 'x402':
      outcome = await validateX402Manifest(url);
      break;
    case 'a2a':
      outcome = await validateAgentCard(
        url,
        options.declaredProtocolVersions ?? []
      );
      break;
    default: {
      const exhaustiveKind: never = kind;
      throw new Error(`unhandled spec kind: ${String(exhaustiveKind)}`);
    }
  }
  if (outcome.outcome !== 'valid') {
    logger.info('Spec validation did not pass', {
      kind,
      url,
      outcome: outcome.outcome,
      reason: outcome.reason,
    });
  }
  return outcome;
}
