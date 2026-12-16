# Masumi Registry Service

The registry tracks Cardano agent NFTs and checks endpoint availability. Use the Node and pnpm versions in [package.json](package.json). The Next.js admin UI is a static export served at `/admin`.

## API and data

- Register routes in [the API router](src/routes/api/index.ts). Use `authenticatedEndpointFactory` for protected endpoints, `adminAuthenticatedEndpointFactory` for admin operations and `unauthenticatedEndpointFactory` only for public endpoints.
- Validate inputs and outputs with `@/utils/zod-openapi`. Name output schemas with `.openapi('SchemaName')` and use `z.enum()` for Prisma enums. Use `createHttpError()` and structured `@/utils/logger` errors without secrets or internal details in responses.
- Keep HTTP types in routes, business logic in services and Prisma queries in repositories. Export services and repositories as singleton objects. Use `@/utils/db` instead of new clients or raw SQL. Justify any use of `any`.
- Keep each endpoint's `cursorId` ordering and inclusion rules. [Registry queries and diffs](src/repositories/registry-entry/registry-entry.repository.ts) sort differently.

## Trust boundaries

- [Auth middleware](src/utils/middleware/auth-middleware/index.ts) reads the `token` header. Use `hashToken()` for SHA-256 storage and lookup. Reject revoked keys, enforce admin permissions and respect usage limits in handler `options`. Never commit or log tokens, credentials or `.env` files.
- Validate agent URLs with `validatePublicUrl()` before fetching. Bound requests with timeouts and clean up in `finally`. For [health checks](src/services/health-check/health-check.service.ts), verify the `/availability` response's `agentIdentifier` against the asset identifier. A mismatched agent is Invalid, not merely Offline.
- During sync, use `metadataStringConvert()` for split metadata and the network-selected clients via `getChainProvider()` for shared reads. Release mutexes in `finally`. Use `Promise.allSettled()` where independent checks should survive individual failures.
- [Seeding](prisma/seed.ts) reads `ADMIN_KEY`, `BLOCKFROST_API_KEY_PREPROD` and `BLOCKFROST_API_KEY_MAINNET`. Use the [provider setup guide](docs/configuration.md#blockchain-data-provider) for network markers. For runtime defaults see [configuration code](src/utils/config/index.ts).

## Checks

- Regenerate Prisma after schema changes with `pnpm prisma:generate`. Never hand-edit `frontend/src/lib/api/generated/`. For API changes, `pnpm check:api-client` regenerates OpenAPI and the admin client and flags uncommitted changes.
- Run relevant Jest specs (`pnpm test`) or admin tests (`pnpm test:frontend`). Mock external fetches and cover failures. The pre-commit hook runs lint-staged. Use Conventional Commits up to 72 characters and PRs for main and dev.
