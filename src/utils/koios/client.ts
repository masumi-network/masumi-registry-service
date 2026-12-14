import { $Enums } from '@prisma/client';
import { CONFIG } from '@/utils/config';

const REQUEST_TIMEOUT_MS = 60_000;

export class KoiosRequestError extends Error {
  constructor(
    readonly status: number,
    path: string
  ) {
    // Only the endpoint name: never the URL (a deployment may embed a key in
    // it) and never the request headers.
    super(`Koios request to ${path} failed with status ${status}`);
    this.name = 'KoiosRequestError';
  }
}

export type KoiosClient = {
  get<T>(path: string, query?: Record<string, string>): Promise<T>;
  post<T>(
    path: string,
    body: unknown,
    query?: Record<string, string>
  ): Promise<T>;
};

export function createKoiosClient(params: {
  baseUrl: string;
  apiKey?: string;
}): KoiosClient {
  async function request<T>(
    method: 'GET' | 'POST',
    path: string,
    query: Record<string, string> | undefined,
    body?: unknown
  ): Promise<T> {
    const url = new URL(`${params.baseUrl}/${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (params.apiKey != null)
      headers.authorization = `Bearer ${params.apiKey}`;
    const response = await fetch(url, {
      method,
      redirect: 'error',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new KoiosRequestError(response.status, path);
    // Node 22 supplies the original JSON token before numeric rounding.
    return JSON.parse(
      await response.text(),
      (key: string, value: unknown, context?: { source?: string }) => {
        if (
          key === 'int' &&
          typeof value === 'number' &&
          !Number.isSafeInteger(value)
        ) {
          if (!context?.source) throw new Error('Inexact Koios datum integer');
          return BigInt(context.source);
        }
        return value;
      }
    ) as T;
  }

  return {
    get: (path, query) => request('GET', path, query),
    post: (path, body, query) => request('POST', path, query, body),
  };
}

// One client per network: the config is fixed for the process lifetime.
const clients = new Map<$Enums.Network, KoiosClient>();

export function getKoiosClient(network: $Enums.Network): KoiosClient {
  let client = clients.get(network);
  if (client == null) {
    const key = network === $Enums.Network.Mainnet ? 'mainnet' : 'preprod';
    client = createKoiosClient({
      baseUrl: CONFIG.KOIOS.baseUrls[key],
      apiKey: CONFIG.KOIOS.apiKeys[key],
    });
    clients.set(network, client);
  }
  return client;
}
