import { Semaphore } from 'async-mutex';
import { $Enums, Prisma } from '@prisma/client';
import { validateSpecUrl, type SpecKind } from '@/services/spec-validation';

// A health-check page can hold many OpenApi/X402 entries, each of which fetches
// its own (untrusted, up-to-5 MiB, up-to-20 s) spec URL. Bound how many run at
// once so a large page can't open a flood of concurrent outbound fetches.
const SPEC_FETCH_CONCURRENCY = 4;
const specFetchSemaphore = new Semaphore(SPEC_FETCH_CONCURRENCY);

/** null for Standard entries (no fetchable spec — use the /availability check). */
export function specKindForType(
  type: $Enums.RegistryEntryType
): SpecKind | null {
  if (type === $Enums.RegistryEntryType.OpenApi) return 'openapi';
  if (type === $Enums.RegistryEntryType.X402) return 'x402';
  if (type === $Enums.RegistryEntryType.A2A) return 'a2a';
  return null;
}

export type SpecEntryCheck = {
  status: $Enums.Status;
  // The snapshot to cache. null: the spec is valid but too large to cache, so
  // any older cached snapshot is stale and gets cleared.
  spec?: unknown;
  // Set on every valid check, also when the spec is too large to cache.
  specFormat?: $Enums.SpecFormat;
};

/**
 * For OpenApi/X402 entries: fetch + validate the advertised spec URL and map the
 * outcome onto the registry Status (valid → Online, invalid → Invalid,
 * unreachable → Offline). The spec is returned only on success so the caller
 * caches a known-good snapshot; a failed check leaves any previously-cached
 * snapshot untouched, and the periodic health loop re-checks next cycle — the
 * existing reconcile/backoff, reused unchanged.
 */
export async function checkSpecEntry(entry: {
  type: $Enums.RegistryEntryType;
  openApiSpecUrl: string | null;
  x402ResourcesUrl: string | null;

  A2A: { agentCardUrl: string; protocolVersions: string[] } | null;
}): Promise<SpecEntryCheck> {
  const kind = specKindForType(entry.type);
  if (kind == null) {
    // Not a spec-type entry; nothing fetchable to validate.
    return { status: $Enums.Status.Invalid };
  }

  let url: string | null;
  switch (kind) {
    case 'openapi':
      url = entry.openApiSpecUrl;
      break;
    case 'x402':
      url = entry.x402ResourcesUrl;
      break;
    case 'a2a':
      url = entry.A2A?.agentCardUrl ?? null;
      break;
    default: {
      const exhaustiveKind: never = kind;
      throw new Error(`unhandled spec kind: ${String(exhaustiveKind)}`);
    }
  }
  if (url == null) {
    // A spec-type entry with no URL is malformed metadata; mark Invalid.
    return { status: $Enums.Status.Invalid };
  }

  const declaredProtocolVersions = entry.A2A?.protocolVersions ?? [];
  if (kind === 'a2a' && declaredProtocolVersions.length === 0) {
    return { status: $Enums.Status.Invalid };
  }
  const outcome = await specFetchSemaphore.runExclusive(() =>
    validateSpecUrl(kind, url, { declaredProtocolVersions })
  );
  switch (outcome.outcome) {
    case 'valid':
      // Online either way; only cache the snapshot when it is small enough to
      // sit inline in the row without bloating every RegistryEntry read.
      return {
        status: $Enums.Status.Online,
        spec: isCacheableSpec(outcome.spec) ? outcome.spec : null,
        specFormat: outcome.format,
      };
    case 'invalid':
      return { status: $Enums.Status.Invalid };
    case 'unreachable':
      return { status: $Enums.Status.Offline };
  }
}

// A validated spec can be up to MAX_SPEC_BYTES (5 MiB); caching that inline in a
// JSONB column would bloat the table and every read. Only cache modest specs;
// larger ones stay valid (Online) but uncached — callers can fetch them live.
const MAX_CACHED_SPEC_BYTES = 256 * 1024;

export function isCacheableSpec(spec: unknown): boolean {
  try {
    // Byte length (not char count): a multi-byte spec must not slip past the cap.
    return Buffer.byteLength(JSON.stringify(spec)) <= MAX_CACHED_SPEC_BYTES;
  } catch {
    return false;
  }
}

/**
 * Prisma update fragment for a just-validated spec. Caches the snapshot when it
 * is small enough, and records the spec format on every valid check (a large
 * OpenAPI doc is valid but not cached, and callers still need its format).
 * A valid spec that is too large (spec: null) clears the old snapshot, so
 * GET /{id}/spec never pairs an old document with the new format.
 * specFormat: null clears the format too (see SPEC_CACHE_RESET).
 * Returns an empty object for non-spec results (Standard entries, or a failed
 * check), so a previously-cached snapshot is left untouched and GET /{id}/spec
 * keeps serving the last known-good copy.
 */
export function specCachePatch(result: {
  spec?: unknown;
  specFormat?: $Enums.SpecFormat | null;
}): {
  spec?: Prisma.InputJsonValue | typeof Prisma.DbNull;
  specValidatedAt?: Date | null;
  specFormat?: $Enums.SpecFormat | null;
} {
  return {
    ...(result.spec === null
      ? { spec: Prisma.DbNull, specValidatedAt: null }
      : result.spec !== undefined
        ? {
            spec: result.spec as Prisma.InputJsonValue,
            specValidatedAt: new Date(),
          }
        : {}),
    ...(result.specFormat !== undefined
      ? { specFormat: result.specFormat }
      : {}),
  };
}

// Clears the cached spec, its timestamp and its format. The registry sync
// uses it when an entry's metadata changes: the type or spec URL may differ
// now, so the old snapshot no longer describes the entry. The health loop
// validates the new spec and fills the cache again.
export const SPEC_CACHE_RESET = { spec: null, specFormat: null } as const;
