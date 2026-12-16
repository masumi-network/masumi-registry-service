import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { Status } from '@prisma/client';
import { z } from '@/utils/zod-openapi';
import {
  registryEntryX402ProbesSchemaInput,
  registryEntryX402ProbesSchemaOutput,
} from '@/routes/api/registry-entry-x402-probes';

export function registerX402Paths(
  registry: OpenAPIRegistry,
  apiKeyAuthName: string
) {
  registry.registerPath({
    method: 'get',
    path: '/registry-entry-x402-probes/',
    description:
      "Returns what the registry's unpaid probes of an X402 agent's resources " +
      'last answered: the live x402 challenge of each resource and whether it ' +
      "agrees with the entry's registered EVM payment sources. Informational " +
      "only; it never changes the entry's status. Resources are probed in " +
      'rotation, so a resource that has not been probed yet is absent, and ' +
      'only the first 100 resources of a manifest are tracked. Use `checkedAt` ' +
      'for freshness: rows of an entry that is no longer Online keep their last ' +
      'result. An agent can answer the probe differently from a real buyer, so ' +
      'a match is not a trust signal.',
    summary: 'REQUIRES API KEY Authentication (+user)',
    tags: ['registry-entry'],
    request: {
      query: registryEntryX402ProbesSchemaInput.openapi({
        example: {
          network: 'Preprod',
          agentIdentifier:
            '222222222222222222222222222222222222222222222222222222222222222222',
        },
      }),
    },
    security: [{ [apiKeyAuthName]: [] }],
    responses: {
      200: {
        description: 'The last probe result of each probed resource',
        content: {
          'application/json': {
            schema: z
              .object({
                data: registryEntryX402ProbesSchemaOutput,
                status: z.string(),
              })
              .openapi({
                example: {
                  data: {
                    agentIdentifier:
                      '222222222222222222222222222222222222222222222222222222222222222222',
                    status: Status.Online,
                    resources: [
                      {
                        resource: 'https://agent.example/v1/summarize',
                        outcome: 'Payable',
                        httpStatus: 402,
                        x402Version: 2,
                        accepts: [
                          {
                            scheme: 'exact',
                            network: 'eip155:8453',
                            amount: '80000',
                            asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                            payTo: '0x9f86b5b01d584e2ef5ac2c7a60f3e5164d548881',
                            maxTimeoutSeconds: 60,
                          },
                        ],
                        matchesRegisteredSources: true,
                        mismatches: [],
                        reason: null,
                        checkedAt: new Date(120000),
                      },
                    ],
                  },
                  status: 'success',
                },
              }),
          },
        },
      },
      400: {
        description: 'Bad Request (possible parameters missing or invalid)',
      },
      401: {
        description: 'Unauthorized',
      },
      404: {
        description: 'Registry entry not found, or it is not an X402 entry',
      },
      500: {
        description: 'Internal Server Error',
      },
    },
  });
}
