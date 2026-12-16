import { $Enums, InboxAgentRegistrationStatus } from '@prisma/client';
import { prisma } from '@/utils/db';
import { logger } from '@/utils/logger';
import type { KoiosClient } from '@/utils/koios/client';
import type { SyncableRegistrySource } from './registry-sync-metadata';

// Koios has no redeemer history to page through (script_redeemers returns the
// whole history in one response), so the registry is read from the policy's
// asset list instead: new assets by creation time, burns by burn count.
// Assets carry their metadata, so the mint/burn txs are never fetched.

const CURSOR_PREFIX = 'koios:';
// Re-read this far behind the cursor: a rollback can shift a recent mint.
// Reapplying unchanged metadata clears the validated spec cache. Keep only
// the last successful scan per source, keyed by asset and latest mint hash.
const previousMints = new Map<string, Map<string, string>>();
const CURSOR_LOOKBACK_SECONDS = 600;
// Assets include their mint metadata, so pages stay small.
const MINT_PAGE_SIZE = 100;
const BURN_PAGE_SIZE = 1000;

type KoiosPolicyAsset = {
  asset_name: string | null;
  total_supply: string;
  creation_time: number;
  minting_tx_hash?: string | null;
  minting_tx_metadata?: unknown;
};

export function parseKoiosCursor(lastTxId: string | null): number {
  if (lastTxId == null || !lastTxId.startsWith(CURSOR_PREFIX)) return 0;
  const seconds = Number(lastTxId.slice(CURSOR_PREFIX.length));
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
}

function utf8Name(hexName: string): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.from(hexName, 'hex')
    );
  } catch {
    return null;
  }
}

// CIP-25 (label 721) entry of one asset: the object Blockfrost returns as
// onchain_metadata. The entry is keyed by the asset name as text, or as hex
// (CIP-25 v2 and non-text names).
export function cip25Metadata(
  txMetadata: unknown,
  policyId: string,
  hexName: string
): unknown {
  const policyEntry = (
    txMetadata as Record<string, Record<string, Record<string, unknown>>> | null
  )?.['721']?.[policyId];
  if (policyEntry == null || typeof policyEntry !== 'object') return null;
  const textName = utf8Name(hexName);
  return (
    policyEntry[hexName] ??
    (textName == null ? undefined : policyEntry[textName]) ??
    null
  );
}

export async function syncRegistrySourceKoios(params: {
  source: SyncableRegistrySource;
  client: KoiosClient;
  onMinted: (asset: string, onchainMetadata: unknown) => Promise<void>;
  onBurned: (asset: string) => Promise<void>;
}): Promise<void> {
  const { source, client } = params;
  const policyId = source.policyId;

  const previous = parseKoiosCursor(source.lastTxId)
    ? previousMints.get(source.id)
    : undefined;
  const current = new Map<string, string>();
  const since = Math.max(
    0,
    parseKoiosCursor(source.lastTxId) - CURSOR_LOOKBACK_SECONDS
  );
  for (let offset = 0; ; offset += MINT_PAGE_SIZE) {
    const assets = await client.get<KoiosPolicyAsset[]>('policy_asset_info', {
      _asset_policy: policyId,
      // Remints can keep the original creation time.
      or: `(creation_time.gte.${since},mint_cnt.gt.1)`,
      order: 'creation_time.asc,asset_name.asc',
      limit: String(MINT_PAGE_SIZE),
      offset: String(offset),
    });
    logger.info(`Found ${assets.length} registry assets at offset ${offset}`, {
      sourceId: source.id,
    });
    for (const asset of assets) {
      // Burned assets are handled below; they carry no usable registration.
      if (asset.total_supply === '0') continue;
      const hexName = asset.asset_name ?? '';
      const id = `${policyId}${hexName}`;
      if (asset.minting_tx_hash) {
        current.set(id, asset.minting_tx_hash);
        if (previous?.get(id) === asset.minting_tx_hash) continue;
      }
      await params.onMinted(
        id,
        cip25Metadata(asset.minting_tx_metadata, policyId, hexName)
      );
    }
    const last = assets.at(-1);
    if (
      last != null &&
      last.creation_time > parseKoiosCursor(source.lastTxId)
    ) {
      await prisma.registrySource.update({
        where: { id: source.id },
        data: { lastTxId: `${CURSOR_PREFIX}${last.creation_time}` },
      });
    }
    if (assets.length < MINT_PAGE_SIZE) break;
  }

  for (let offset = 0; ; offset += BURN_PAGE_SIZE) {
    const burned = await client.get<KoiosPolicyAsset[]>('policy_asset_mints', {
      _asset_policy: policyId,
      burn_cnt: 'gt.0',
      order: 'creation_time.asc,asset_name.asc',
      limit: String(BURN_PAGE_SIZE),
      offset: String(offset),
    });
    const assetIds = burned
      .filter((asset) => asset.total_supply === '0')
      .map((asset) => `${policyId}${asset.asset_name ?? ''}`);
    for (const assetId of await stillRegistered(assetIds)) {
      previous?.delete(assetId);
      current.delete(assetId);
      await params.onBurned(assetId);
    }
    if (burned.length < BURN_PAGE_SIZE) break;
  }
  previousMints.set(source.id, current);
}

// Burned assets already marked deregistered are skipped, so a run costs two
// queries per page instead of two writes per burned asset ever seen.
async function stillRegistered(assetIds: string[]): Promise<string[]> {
  if (assetIds.length === 0) return [];
  const [entries, inboxRegistrations] = await Promise.all([
    prisma.registryEntry.findMany({
      where: {
        assetIdentifier: { in: assetIds },
        status: { not: $Enums.Status.Deregistered },
      },
      select: { assetIdentifier: true },
    }),
    prisma.inboxAgentRegistration.findMany({
      where: {
        assetIdentifier: { in: assetIds },
        status: { not: InboxAgentRegistrationStatus.Deregistered },
      },
      select: { assetIdentifier: true },
    }),
  ]);
  return [
    ...new Set(
      [...entries, ...inboxRegistrations].map((row) => row.assetIdentifier)
    ),
  ];
}
