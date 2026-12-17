# Configuration

Copy `.env.example` to `.env` and edit the settings below.

- **DATABASE_URL**: The endpoint for a PostgreSQL database to be used
- **PORT**: The port to run the server on (default is 3000)
- **CORS_ALLOWED_ORIGINS**: A comma-separated allowlist of additional browser origins that may call the API cross-origin. Leave unset to avoid wildcard browser CORS exposure.

For a new database set `ADMIN_KEY` and choose the networks to seed below.

## Blockchain data provider

Choose one provider per network. Use `koios` for [native Koios](https://koios.rest/) and `blockfrost` for Iagon Insight, Demeter.run or the default Blockfrost service. Restart the service after changing settings. Use only the lines for the networks you operate. Existing sources can keep their stored network-prefixed keys. Changing a seed variable does not rotate an existing source key.

### Native Koios

```dotenv
CARDANO_PROVIDER_PREPROD=koios
KOIOS_BASE_URL_PREPROD=https://preprod.koios.rest/api/v1
CARDANO_PROVIDER_MAINNET=koios
KOIOS_BASE_URL_MAINNET=https://api.koios.rest/api/v1
```

The URLs shown are the defaults. For authenticated access set `KOIOS_API_KEY_PREPROD` or `KOIOS_API_KEY_MAINNET` to the token without the Bearer prefix.

### Iagon Insight

```dotenv
CARDANO_PROVIDER_PREPROD=blockfrost
BLOCKFROST_BASE_URL_PREPROD=https://preprod.insight.iagon.com/api/v0
BLOCKFROST_CUSTOM_KEY_PREPROD=<preprod-insight-key>
CARDANO_PROVIDER_MAINNET=blockfrost
BLOCKFROST_BASE_URL_MAINNET=https://mainnet.insight.iagon.com/api/v0
BLOCKFROST_CUSTOM_KEY_MAINNET=<mainnet-insight-key>
```

The default selector `blockfrost` selects the compatible API format. Replace the placeholders with server-side [Insight](https://insight.iagon.com/docs/api/openapi.json) keys. The client sends the matching key as `project_id`. To use the default Blockfrost service, remove the custom URL and key and use a valid project ID for that network.

### Demeter.run

Create a [Demeter.run Blockfrost port](https://demeter.run/docs/blockfrost) for each network you use. Replace each placeholder with the key from that port. The service sends the key in the `project_id` header. Keep it out of the URL.

**Match each port key to its network.** Demeter routes by key, so a Preprod key on the Mainnet host can return Preprod data.

```dotenv
CARDANO_PROVIDER_PREPROD=blockfrost
BLOCKFROST_BASE_URL_PREPROD=https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0
BLOCKFROST_CUSTOM_KEY_PREPROD=<preprod-demeter-port-key>
CARDANO_PROVIDER_MAINNET=blockfrost
BLOCKFROST_BASE_URL_MAINNET=https://cardano-mainnet.blockfrost-m1.dmtr.host/api/v0
BLOCKFROST_CUSTOM_KEY_MAINNET=<mainnet-demeter-port-key>
```

### Fresh installation

The seed still reads the legacy variable names below. Choose one row per network. A marker identifies the network and requires the matching server configuration above. Keep provider tokens out of markers.

| Provider | `BLOCKFROST_API_KEY_PREPROD` | `BLOCKFROST_API_KEY_MAINNET` |
| --- | --- | --- |
| Koios | `preprod:koios` | `mainnet:koios` |
| Iagon with server key | `preprod:iagon` | `mainnet:iagon` |
| Demeter.run with server key | `preprod:demeter` | `mainnet:demeter` |
| Default Blockfrost | Preprod project ID | Mainnet project ID |

Omit the seed variable entirely for an unused network. A blank string still creates a source. The registry sync, purchase indexer and payment information endpoint all use the selected provider.

### Compatible API requirements

Use HTTPS except for local development on loopback. Include the version path and omit credentials, query strings and fragments. The provider must serve these endpoints with Blockfrost semantics: `scripts/{hash}/redeemers`, `scripts/datum/{hash}`, `txs/{hash}`, `txs/{hash}/utxos`, `assets/{asset}` and `assets/{asset}/addresses`.

Changing the root does not reset sync cursors. Switch providers only when both index the same chain history in the same order.

### Koios (opt-in)

With `koios`, the Blockfrost key for that network is not used for sync, the purchase indexer or `payment-information`. The registry sync reads `policy_asset_info` and `policy_asset_mints`. The purchase indexer reads `credential_txs` and `tx_info`, and takes the per-script validity from `plutus_contracts[].valid_contract`. A transaction whose validity flag is missing is treated as failed, never as a successful withdrawal.

Switching provider needs no migration. Cursors are kept apart: Koios purchase cursors are stored under `koios:<scriptHash>` in `PaymentContractSyncState`, and the Koios registry cursor is `koios:<unix seconds>` in `RegistrySource.lastTxId`. Switching back resumes the Blockfrost cursor. Blockfrost mode that finds a `koios:` registry cursor re-reads its stored page, which is safe because every sync is an idempotent upsert. Purchase `redeemerIndex` is the position of the spent input in the transaction's sorted inputs on both providers, so a switch does not count a withdrawal twice.

Limits to know before enabling it:

- First sync from a `koios:` cursor of zero scans the whole policy. It is paged, but the public Koios endpoints are rate limited, so use a key or a self-hosted instance for mainnet.
- The registry scan uses a 10 minute lookback and rechecks assets with multiple mints. The indexer uses `asset_history` to identify the first positive mint. It leaves attribution empty if two earliest mints share a timestamp.
- Registry metadata is read as CIP-25 (label 721) only. CIP-68 assets are not parsed on this path.
- A failed-phase-2 withdrawal whose spent input Koios does not return is skipped instead of recorded as unattributed.
- Reference-script spends were not tested against live Koios. The indexer matches the script by the spent input's payment credential.

## Schedules

The registry is updated every 2 minutes and the deregistered entries are updated every 3 minutes. You can change these schedules in the `.env` file.

- **UPDATE_CARDANO_REGISTRY_INTERVAL**: The interval in seconds to update the registry
- **UPDATE_CARDANO_DEREGISTER_INTERVAL**: The interval in seconds to update the deregistered entries
- **UPDATE_X402_PROBE_INTERVAL**: The interval in seconds between probes of the resources of `X402` agents (default 3600, minimum 300). Each cycle sends an unpaid `GET` to at most 500 resources (25 per agent), stalest first; results are served by `GET /registry-entry-x402-probes`
- **X402_DISCOVERY_FACILITATOR_URL**: The https base URL of the x402 facilitator whose Bazaar catalog `GET /x402-discovery` queries (default Coinbase CDP, `https://api.cdp.coinbase.com/platform/v2/x402`). It must be https on the default port, with no credentials, query or fragment. Callers cannot choose the facilitator. Only facilitators that implement `GET /discovery/merchant?payTo=` are supported
- **UPDATE_X402_OPENAPI_DISCOVERY_INTERVAL**: The interval in seconds between OpenAPI discovery runs for the origins of `X402` agents' resources (default 21600, minimum 300). Each cycle checks at most 100 origins (5 per agent), stalest first: the document advertised in the origin root's `Link: rel="service-desc"` header, then `/openapi.json`, `/.well-known/openapi.json` and `/openapi.yaml`. JSON documents up to 2 MiB are read; YAML documents over 64 KiB are not (reported `Invalid`). Results are served by `GET /registry-entry-x402-openapi`
