import http, { type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  REMOTE_TUNNEL_STREAM_KIND,
  matchTunnelRoute,
  type RemoteTunnelRouteRule,
} from '@nimiplatform/kit/shell/electron/main';
import type { RemoteMediaProvider } from './remote-media.js';

export type ManifestTunnelRouteEntry = Readonly<{
  path: string;
  methods: readonly string[];
  kind: 'http';
}>;

/**
 * Canonical Mode-2 pc-app-tunnel allowlist for OpenMontage.
 * Must stay 1:1 with `remote_access.routes` in `nimi.app.yaml`.
 */
export const OPENMONTAGE_MANIFEST_TUNNEL_ROUTES: readonly ManifestTunnelRouteEntry[] = Object.freeze([
  { path: '/api/media/inspect', methods: ['GET'], kind: 'http' },
  { path: '/api/media/pipeline', methods: ['POST'], kind: 'http' },
  { path: '/api/media/checkpoint', methods: ['POST'], kind: 'http' },
  { path: '/api/media/subtitles', methods: ['POST'], kind: 'http' },
  { path: '/api/media/upload', methods: ['POST'], kind: 'http' },
  { path: '/api/media/renders', methods: ['POST'], kind: 'http' },
  { path: '/api/media/audio', methods: ['POST'], kind: 'http' },
  { path: '/api/media/operations/:id', methods: ['GET'], kind: 'http' },
  { path: '/api/media/operations/:id/stop', methods: ['POST'], kind: 'http' },
  { path: '/api/media/operations/:id/release', methods: ['POST'], kind: 'http' },
  { path: '/api/media/results/:id', methods: ['GET'], kind: 'http' },
]);

export const OPENMONTAGE_TUNNEL_ROUTES: readonly RemoteTunnelRouteRule[] = Object.freeze(
  OPENMONTAGE_MANIFEST_TUNNEL_ROUTES.map((entry) =>
    Object.freeze({
      path: entry.path,
      methods: Object.freeze([...entry.methods]),
      websocket: false,
    }),
  ),
);

export type MediaTunnelServer = Readonly<{
  baseUrl: string;
  close: () => Promise<void>;
}>;

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const REJECTED_BROWSER_HEADERS = new Set(['origin', 'referer', 'cookie', 'authorization']);

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::ffff:127.0.0.1' || remoteAddress === '::1';
}

function hasForbiddenBrowserHeader(headers: IncomingHttpHeaders): boolean {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (REJECTED_BROWSER_HEADERS.has(lower) || lower.startsWith('sec-fetch-')) {
      return true;
    }
  }
  return false;
}

function resolveTunnelOwner(headers: IncomingHttpHeaders): string {
  const raw = headers['x-om-client'];
  if (typeof raw === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(raw)) {
    return `tunnel:${raw}`;
  }
  return 'tunnel:default';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw Object.assign(new Error('Request body exceeds 1 MiB limit.'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  if (!total) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON body must be an object.');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw Object.assign(
      new Error(error instanceof Error ? error.message : 'Invalid JSON request body.'),
      { statusCode: 400 },
    );
  }
}

function requiredOffsetParam(value: string | null): number {
  const parsed = Number(value ?? '0');
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw Object.assign(new Error('Invalid offset query parameter.'), { statusCode: 400 });
  }
  return parsed;
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Malformed URL path segment.'), { statusCode: 400 });
  }
}

export async function createMediaTunnelServer(
  provider: Pick<RemoteMediaProvider, 'handleOperation'>,
): Promise<MediaTunnelServer> {
  let boundHost = '';
  let closed = false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (
      closed
      || !isLoopbackAddress(req.socket.remoteAddress)
      || !boundHost
      || req.headers.host !== boundHost
      || hasForbiddenBrowserHeader(req.headers)
    ) {
      sendJson(res, 403, { error: 'Forbidden OpenMontage media tunnel request.' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    if (!matchTunnelRoute(OPENMONTAGE_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, method, rawUrl)) {
      sendJson(res, 403, { error: 'Route forbidden by OpenMontage tunnel allowlist.' });
      return;
    }

    const parsed = new URL(rawUrl, `http://${boundHost}`);
    const pathname = parsed.pathname;
    const owner = resolveTunnelOwner(req.headers);

    try {
      if (pathname === '/api/media/inspect' && method === 'GET') {
        sendJson(res, 200, await provider.handleOperation(owner, 'inspect', {}));
        return;
      }
      if (pathname === '/api/media/pipeline' && method === 'POST') {
        sendJson(res, 200, await provider.handleOperation(owner, 'pipeline', await readJsonBody(req)));
        return;
      }
      if (pathname === '/api/media/checkpoint' && method === 'POST') {
        const body = await readJsonBody(req);
        const payload = 'input' in body ? body : { input: body };
        sendJson(res, 200, await provider.handleOperation(owner, 'checkpoint', payload));
        return;
      }
      if (pathname === '/api/media/subtitles' && method === 'POST') {
        sendJson(res, 200, await provider.handleOperation(owner, 'subtitles', await readJsonBody(req)));
        return;
      }
      if (pathname === '/api/media/upload' && method === 'POST') {
        sendJson(res, 200, await provider.handleOperation(owner, 'upload', await readJsonBody(req)));
        return;
      }
      if (pathname === '/api/media/renders' && method === 'POST') {
        sendJson(res, 200, await provider.handleOperation(owner, 'render.start', await readJsonBody(req)));
        return;
      }
      if (pathname === '/api/media/audio' && method === 'POST') {
        sendJson(res, 200, await provider.handleOperation(owner, 'audio.start', await readJsonBody(req)));
        return;
      }

      const segments = pathname.split('/').filter(Boolean);
      if (segments[0] === 'api' && segments[1] === 'media') {
        if (segments[2] === 'operations' && segments[3]) {
          const operationId = decodeSegment(segments[3]);
          if (segments.length === 4 && method === 'GET') {
            sendJson(res, 200, await provider.handleOperation(owner, 'operation.read', { id: operationId }));
            return;
          }
          if (segments.length === 5 && segments[4] === 'stop' && method === 'POST') {
            sendJson(res, 200, await provider.handleOperation(owner, 'operation.stop', { id: operationId }));
            return;
          }
          if (segments.length === 5 && segments[4] === 'release' && method === 'POST') {
            sendJson(res, 200, await provider.handleOperation(owner, 'operation.release', { id: operationId }));
            return;
          }
        }
        if (segments[2] === 'results' && segments[3] && segments.length === 4 && method === 'GET') {
          const resultId = decodeSegment(segments[3]);
          const offset = requiredOffsetParam(parsed.searchParams.get('offset'));
          sendJson(res, 200, await provider.handleOperation(owner, 'result.read', { id: resultId, offset }));
          return;
        }
      }

      sendJson(res, 404, { error: 'OpenMontage media route not found.' });
    } catch (error) {
      const status =
        typeof (error as { statusCode?: unknown })?.statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : 400;
      sendJson(res, status, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const server: Server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo | null;
      if (!addr || addr.port < 1) {
        reject(new Error('Failed to bind OpenMontage media tunnel server.'));
        return;
      }
      boundHost = `127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  let closing: Promise<void> | undefined;

  return Object.freeze({
    baseUrl: `http://${boundHost}`,
    close: () => {
      closed = true;
      return (closing ??= (async () => {
        try {
          server.closeAllConnections();
        } catch {
          // ignore if already closed
        }
        await new Promise<void>((resolve) => {
          try {
            server.close(() => resolve());
          } catch {
            resolve();
          }
        });
      })());
    },
  });
}

export type RemoteTunnelControllerDeps = Readonly<{
  createProvider: () => Pick<RemoteMediaProvider, 'handleOperation' | 'close'>;
  createServer?: (provider: Pick<RemoteMediaProvider, 'handleOperation'>) => Promise<MediaTunnelServer>;
  startTunnel: (
    server: MediaTunnelServer,
    onClosed: (reason?: unknown) => void,
  ) => Promise<{ close: (reason?: string) => Promise<void> }>;
  onError?: (error: unknown) => void;
}>;

export type RemoteTunnelController = Readonly<{
  start: () => Promise<void>;
  dispose: (reason?: string, options?: { readonly permanent?: boolean }) => Promise<void>;
}>;

type RemoteTunnelResources = {
  provider?: Pick<RemoteMediaProvider, 'handleOperation' | 'close'>;
  server?: MediaTunnelServer;
  tunnel?: { close: (reason?: string) => Promise<void> };
};

async function closeRemoteTunnelResources(
  resources: RemoteTunnelResources,
  reason: string,
): Promise<void> {
  await Promise.all([
    resources.tunnel?.close(reason).catch(() => undefined),
    resources.server?.close().catch(() => undefined),
    resources.provider?.close().catch(() => undefined),
  ]);
}

export function createRemoteTunnelController(
  deps: RemoteTunnelControllerDeps,
): RemoteTunnelController {
  const createServer = deps.createServer ?? createMediaTunnelServer;
  let epoch = 0;
  let permanentlyClosed = false;
  const liveResources = new Set<RemoteTunnelResources>();

  async function disposeAll(reason: string): Promise<void> {
    const snapshot = [...liveResources];
    liveResources.clear();
    await Promise.all(
      snapshot.map((entry) => closeRemoteTunnelResources(entry, reason)),
    );
  }

  return Object.freeze({
    async start(): Promise<void> {
      if (permanentlyClosed) return;
      const myEpoch = ++epoch;
      await disposeAll('Superseded OpenMontage session');
      if (permanentlyClosed || myEpoch !== epoch) return;

      const entry: RemoteTunnelResources = {
        provider: deps.createProvider(),
      };
      liveResources.add(entry);
      try {
        const server = await createServer(entry.provider!);
        entry.server = server;
        if (permanentlyClosed || myEpoch !== epoch) {
          liveResources.delete(entry);
          await closeRemoteTunnelResources(entry, 'Superseded OpenMontage session');
          return;
        }
        const tunnel = await deps.startTunnel(server, () => {
          if (liveResources.delete(entry)) {
            void closeRemoteTunnelResources(entry, 'OpenMontage tunnel closed');
          }
        });
        entry.tunnel = tunnel;
        if (permanentlyClosed || myEpoch !== epoch) {
          liveResources.delete(entry);
          await closeRemoteTunnelResources(entry, 'Superseded OpenMontage session');
          return;
        }
      } catch (error) {
        liveResources.delete(entry);
        await closeRemoteTunnelResources(entry, 'OpenMontage tunnel startup failed');
        if (!permanentlyClosed && myEpoch === epoch) {
          deps.onError?.(error);
        }
      }
    },

    async dispose(
      reason = 'OpenMontage session closed',
      options: { readonly permanent?: boolean } = {},
    ): Promise<void> {
      if (options.permanent) {
        permanentlyClosed = true;
      }
      epoch += 1;
      await disposeAll(reason);
    },
  });
}
