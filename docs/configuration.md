# Configuration

Configure the environment variables by copying the `.env.example` file to `.env`or `.env.local` and setup the
variables

- **DATABASE_URL**: The endpoint for a PostgreSQL database to be used
- **PORT**: The port to run the server on (default is 3000)
- **CORS_ALLOWED_ORIGINS**: A comma-separated allowlist of additional browser origins that may call the API cross-origin. Leave unset to avoid wildcard browser CORS exposure.

If you're setting up the database for the first time (or want to provide some initial data) you also need the
following variables before seeding:

- **Blockfrost_API_KEY**: An API Key from [https://blockfrost.io/](https://blockfrost.io/) for the correct blockchain network, you can create this for free
- **REGISTRY_SOURCE_NETWORK**: Preprod or Mainnet
- **Admin_KEY**: The key of the admin user, this key will have all permissions and can create new api_keys

## Blockchain data provider

The registry sync, purchase indexer and payment-information endpoint read the chain through the Blockfrost API. By default they use `cardano-preprod.blockfrost.io` and `cardano-mainnet.blockfrost.io`. To use another Blockfrost-compatible provider such as Iagon Insight, set the full API root per network:

- **BLOCKFROST_BASE_URL_PREPROD** / **BLOCKFROST_BASE_URL_MAINNET**: Optional. An `http(s)` URL that includes the version path, for example `https://preprod.insight.iagon.com/api/v0`. Query strings, fragments and embedded credentials are rejected at startup. Every Blockfrost call, SDK or direct, uses this root.

Set `BLOCKFROST_CUSTOM_KEY_PREPROD` or `BLOCKFROST_CUSTOM_KEY_MAINNET` together with the corresponding custom URL. Restart the service. Both clients send this key as `project_id`, as documented in the [Insight API specification](https://insight.iagon.com/docs/api/openapi.json). The stored source key is used only with the default provider. Use HTTPS except for local development on loopback. The provider must serve these endpoints with Blockfrost semantics: `scripts/{hash}/redeemers`, `scripts/datum/{hash}`, `txs/{hash}`, `txs/{hash}/utxos`, `assets/{asset}` and `assets/{asset}/addresses`.

Changing the root does not reset sync cursors. Switch providers only when both index the same chain history in the same order.

### Koios (opt-in)

Koios can replace Blockfrost per network. It is off unless you set it:

- **CARDANO_PROVIDER_PREPROD** / **CARDANO_PROVIDER_MAINNET**: `blockfrost` (default) or `koios`. Anything else fails at startup.
- **KOIOS_BASE_URL_PREPROD** / **KOIOS_BASE_URL_MAINNET**: Optional full API root including `/api/v1`. Defaults to `https://preprod.koios.rest/api/v1` and `https://api.koios.rest/api/v1`. Same URL rules as the Blockfrost roots.
- **KOIOS_API_KEY_PREPROD** / **KOIOS_API_KEY_MAINNET**: Optional bearer token. Sent as `Authorization: Bearer <key>` only when set. It is never logged or echoed in errors.

With `koios`, the Blockfrost key for that network is not used for sync, the purchase indexer or `payment-information`. The registry sync reads `policy_asset_info` and `policy_asset_mints`. The purchase indexer reads `credential_txs` and `tx_info`, and takes the per-script validity from `plutus_contracts[].valid_contract`. A transaction whose validity flag is missing is treated as failed, never as a successful withdrawal.

Switching provider needs no migration. Cursors are kept apart: Koios purchase cursors are stored under `koios:<scriptHash>` in `PaymentContractSyncState`, and the Koios registry cursor is `koios:<unix seconds>` in `RegistrySource.lastTxId`. Switching back resumes the Blockfrost cursor. Blockfrost mode that finds a `koios:` registry cursor re-reads its stored page, which is safe because every sync is an idempotent upsert. Purchase `redeemerIndex` is the position of the spent input in the transaction's sorted inputs on both providers, so a switch does not count a withdrawal twice.

Limits to know before enabling it:

- First sync from a `koios:` cursor of zero scans the whole policy. It is paged, but the public Koios endpoints are rate limited, so use a key or a self-hosted instance for mainnet.
- The registry scan is stateless by creation time with a 10 minute lookback. A burned and then re-minted asset name is not picked up again by the incremental scan.
- Agent minter checks need the asset's first mint. Koios only reports the latest mint transaction, so an asset minted more than once has no minter and its withdrawals are not attributed through it (fail closed).
- Registry metadata is read as CIP-25 (label 721) only. CIP-68 assets are not parsed on this path.
- Koios gives the datum as JSON, not CBOR. Integers above 2^53 in a datum would lose precision; none of the fields read are that large.
- A failed-phase-2 withdrawal whose spent input Koios does not return is skipped instead of recorded as unattributed.
- Reference-script spends were not tested against live Koios. The indexer matches the script by the spent input's payment credential.

## Schedules

The registry is updated every 2 minutes and the deregistered entries are updated every 3 minutes. You can change these schedules in the `.env` file.

- **UPDATE_CARDANO_REGISTRY_INTERVAL**: The interval in seconds to update the registry
- **UPDATE_CARDANO_DEREGISTER_INTERVAL**: The interval in seconds to update the deregistered entries
