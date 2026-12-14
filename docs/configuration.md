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

## Schedules

The registry is updated every 2 minutes and the deregistered entries are updated every 3 minutes. You can change these schedules in the `.env` file.

- **UPDATE_CARDANO_REGISTRY_INTERVAL**: The interval in seconds to update the registry
- **UPDATE_CARDANO_DEREGISTER_INTERVAL**: The interval in seconds to update the deregistered entries
