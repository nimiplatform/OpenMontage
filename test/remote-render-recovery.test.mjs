import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { build } from 'esbuild';
import { mkdir, mkdtemp, access, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

const testRoot = path.resolve('.nimi/local/test/remote-render-recovery');
await mkdir(testRoot, { recursive: true });
await build({
  entryPoints: [
    'src/production/remote-media.ts',
    'src-electron/remote-media.ts',
    'src-electron/media-tunnel.ts',
  ],
  outdir: testRoot,
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  outExtension: { '.js': '.mjs' },
});
const { createRemoteMedia } = await import(
  pathToFileURL(path.join(testRoot, 'src/production/remote-media.mjs'))
);
const { RemoteMediaProvider } = await import(
  pathToFileURL(path.join(testRoot, 'src-electron/remote-media.mjs'))
);
const {
  OPENMONTAGE_MANIFEST_TUNNEL_ROUTES,
  createMediaTunnelServer,
  createRemoteTunnelController,
} = await import(
  pathToFileURL(path.join(testRoot, 'src-electron/media-tunnel.mjs'))
);

function createLoopbackTunnelFetch() {
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const headers = {};
    if (init.headers) {
      for (const [key, value] of Object.entries(init.headers)) {
        if (value !== undefined) headers[key] = String(value);
      }
    }
    return await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: init.method ?? 'GET',
          headers,
          signal: init.signal,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 500,
                headers: res.headers,
              }),
            );
          });
        },
      );
      req.on('error', reject);
      if (init.body !== undefined && init.body !== null) {
        req.write(typeof init.body === 'string' ? init.body : Buffer.from(init.body));
      }
      req.end();
    });
  };
}

test('manifest declares single-track pc-app-tunnel routes 1:1 with tunnel server and no integration.provide/consume', async () => {
  const manifest = parseYaml(await readFile(path.resolve('nimi.app.yaml'), 'utf8'));
  assert.equal(manifest.access_mode, 'auth-required');
  assert.deepEqual(manifest.app_access, ['runtime.consume', 'remote.tunnel']);
  assert.equal(manifest.remote_access?.mode, 'pc-app-tunnel');
  assert.deepEqual(manifest.remote_access?.routes, OPENMONTAGE_MANIFEST_TUNNEL_ROUTES);
});

test('recovery reads the original operation over pc-app-tunnel and never submits, uploads or creates a new render', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const digest =
    'sha256:'
    + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (v) =>
      v.toString(16).padStart(2, '0'),
    ).join('');
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    requests.push(`${method} ${url.pathname}${url.search}`);
    assert.equal(init.headers?.['x-om-client'], 'original-client');
    if (method === 'GET' && url.pathname === '/api/media/operations/original-render') {
      return new Response(
        JSON.stringify({
          state: 'completed',
          result: {
            blobId: 'original-result',
            width: 1280,
            height: 720,
            durationSeconds: 1,
            mimeType: 'video/mp4',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'GET' && url.pathname === '/api/media/results/original-result') {
      assert.equal(url.searchParams.get('offset'), '0');
      return new Response(
        JSON.stringify({
          offset: 0,
          nextOffset: 3,
          size: 3,
          digest,
          mimeType: 'video/mp4',
          data: Buffer.from(bytes).toString('base64'),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    assert.fail(`recovery must not invoke unexpected route: ${method} ${url.pathname}`);
  };

  const media = createRemoteMedia(
    { signal: new AbortController().signal, client: {} },
    { baseUrl: 'http://127.0.0.1:4123', fetchImpl, clientId: 'other-client' },
  );
  const result = await media.readRenderResult('original-render', 'original-client');
  assert.deepEqual(result.bytes, bytes);
  assert.deepEqual(requests, [
    'GET /api/media/operations/original-render',
    'GET /api/media/results/original-result?offset=0',
  ]);
});

test('recovery rejects when the PC reports unknown for the original operation and never resubmits', async () => {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push(`${init.method ?? 'GET'} ${url.pathname}`);
    return new Response(JSON.stringify({ state: 'unknown' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const media = createRemoteMedia(
    { signal: new AbortController().signal, client: {} },
    { baseUrl: 'http://127.0.0.1:4123', fetchImpl, clientId: 'original-client' },
  );
  await assert.rejects(media.readRenderResult('original-render', 'original-client'), /原合成记录/);
  assert.deepEqual(requests, ['GET /api/media/operations/original-render']);
});

test('pc-app-tunnel media server blocks disallowed paths/browser headers and isolates owners end-to-end', async () => {
  const root = await mkdtemp(path.join(testRoot, 'openmontage-remote-'));
  const renderedBytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
  const provider = new RemoteMediaProvider(
    {
      inspect: async () => ({ available: true, missing: [] }),
      render: async () => ({
        bytes: renderedBytes,
        width: 1280,
        height: 720,
        durationSeconds: 3.5,
        mimeType: 'video/mp4',
        hasAudio: true,
      }),
      dispose: async () => {},
    },
    root,
  );
  const server = await createMediaTunnelServer(provider);
  const tunnelFetch = createLoopbackTunnelFetch();
  try {
    const forbiddenRoute = await tunnelFetch(`${server.baseUrl}/api/system/config`);
    assert.equal(forbiddenRoute.status, 403);
    const forbiddenOrigin = await tunnelFetch(`${server.baseUrl}/api/media/inspect`, {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(forbiddenOrigin.status, 403);
    const forbiddenSecFetch = await tunnelFetch(`${server.baseUrl}/api/media/inspect`, {
      headers: { 'sec-fetch-mode': 'cors' },
    });
    assert.equal(forbiddenSecFetch.status, 403);

    const mediaA = createRemoteMedia(
      { signal: new AbortController().signal, client: {} },
      { baseUrl: server.baseUrl, fetchImpl: tunnelFetch, clientId: 'client-a' },
    );
    const mediaB = createRemoteMedia(
      { signal: new AbortController().signal, client: {} },
      { baseUrl: server.baseUrl, fetchImpl: tunnelFetch, clientId: 'client-b' },
    );

    const availability = await mediaA.inspect();
    assert.equal(availability.available, true);

    let pinnedRef = '';
    const output = await mediaA.render(
      {
        renderId: 'render-e2e-1',
        scenes: [{ visual: new Uint8Array([137, 80, 78, 71]), visualMimeType: 'image/png' }],
      },
      async (targetRef) => {
        pinnedRef = targetRef;
      },
    );
    assert.equal(pinnedRef, 'client-a');
    assert.deepEqual(output.bytes, renderedBytes);
    assert.equal(output.durationSeconds, 3.5);

    // Another client cannot read client-a's render operation.
    await assert.rejects(mediaB.readRenderResult('render-e2e-1', 'client-b'), /原合成记录/);

    // Original owner can recover and then release cleanly.
    const recovered = await mediaA.readRenderResult('render-e2e-1', pinnedRef);
    assert.deepEqual(recovered.bytes, renderedBytes);
    await mediaA.releaseRender('render-e2e-1', pinnedRef);
  } finally {
    await server.close();
    await provider.close();
  }
  await assert.rejects(access(root));
});

test('remote tunnel controller closes mediaTunnelServer and provider when startLocalAppTunnel throws', async () => {
  let providerClosed = 0;
  let serverClosed = 0;
  let reportedError = null;
  const controller = createRemoteTunnelController({
    createProvider: () => ({
      handleOperation: async () => ({}),
      close: async () => {
        providerClosed += 1;
      },
    }),
    createServer: async () => ({
      baseUrl: 'http://127.0.0.1:49999',
      close: async () => {
        serverClosed += 1;
      },
    }),
    startTunnel: async () => {
      throw new Error('tunnel registration rejected');
    },
    onError: (error) => {
      reportedError = error;
    },
  });

  await controller.start();
  assert.equal(serverClosed, 1);
  assert.equal(providerClosed, 1);
  assert.match(String(reportedError), /tunnel registration rejected/);
});

test('remote tunnel controller handles stale-session races and permanent shutdown without leaking resources', async () => {
  let providerCounter = 0;
  const closedProviders = [];
  const closedServers = [];
  const closedTunnels = [];
  let resolveFirstTunnel;
  let tunnelStartCalls = 0;

  const controller = createRemoteTunnelController({
    createProvider: () => {
      const id = ++providerCounter;
      return {
        handleOperation: async () => ({ id }),
        close: async () => {
          closedProviders.push(id);
        },
      };
    },
    createServer: async () => {
      const id = providerCounter;
      return {
        baseUrl: `http://127.0.0.1:${49000 + id}`,
        close: async () => {
          closedServers.push(id);
        },
      };
    },
    startTunnel: async () => {
      const id = ++tunnelStartCalls;
      if (id === 1) {
        return await new Promise((resolve) => {
          resolveFirstTunnel = () =>
            resolve({
              close: async () => {
                closedTunnels.push(1);
              },
            });
        });
      }
      return {
        close: async () => {
          closedTunnels.push(id);
        },
      };
    },
  });

  const firstStart = controller.start();
  while (!resolveFirstTunnel) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  // Session invalidation / supersede arrives while start #1 is still awaiting startTunnel.
  await controller.start();
  assert.ok(closedServers.includes(1));
  assert.ok(closedProviders.includes(1));

  // Late tunnel #1 resolution must close immediately without affecting session #2.
  resolveFirstTunnel();
  await firstStart;
  assert.deepEqual(closedTunnels, [1]);
  assert.ok(!closedServers.includes(2));
  assert.ok(!closedProviders.includes(2));

  // Permanent dispose on quit closes session #2 and prevents subsequent starts.
  await controller.dispose('quitting', { permanent: true });
  assert.ok(closedTunnels.includes(2));
  assert.ok(closedServers.includes(2));
  assert.ok(closedProviders.includes(2));

  const countBefore = providerCounter;
  await controller.start();
  assert.equal(providerCounter, countBefore);
});
