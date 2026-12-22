import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { mkdir, mkdtemp, access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

await mkdir('.nimi/local/test', { recursive: true });
await build({
  entryPoints: ['src-electron/remote-media.ts'],
  outfile: '.nimi/local/test/remote-media.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
});
const { RemoteMediaProvider } = await import(
  pathToFileURL(path.resolve('.nimi/local/test/remote-media.mjs'))
);

// A protocol/ownership regression over Mode-2 pc-app-tunnel operations.
// No fixture worker output is product evidence.
test('staged media and operation IDs stay with their real caller; uncertain work is never repeated', async () => {
  const root = await mkdtemp(path.resolve('.nimi/local/test/openmontage-remote-'));
  let renderCount = 0;
  const provider = new RemoteMediaProvider(
    {
      render: async () => {
        renderCount++;
        throw new Error('fixture: media worker failed');
      },
      dispose: async () => {},
    },
    root,
  );
  const call = (owner, operation, input) => provider.handleOperation(owner, operation, input);
  try {
    const { id } = await call('owner-a', 'upload', { action: 'begin', size: 4, mimeType: 'image/png' });
    await assert.rejects(call('owner-b', 'upload', { action: 'append', id, offset: 0, data: 'dGVzdA==' }));
    await assert.rejects(call('owner-a', 'upload', { action: 'finish', id }));
    await assert.rejects(call('owner-a', 'upload', { action: 'append', id, offset: 1, data: 'dGVzdA==' }));
    await call('owner-a', 'upload', { action: 'append', id, offset: 0, data: 'dGVzdA==' });
    await call('owner-a', 'upload', { action: 'finish', id });
    const chunk = await call('owner-a', 'result.read', { id, offset: 0 });
    assert.equal(Buffer.from(chunk.data, 'base64').toString(), 'test');
    assert.equal(chunk.nextOffset, 4);
    assert.match(chunk.digest, /^sha256:[a-f0-9]{64}$/);
    await assert.rejects(call('owner-b', 'result.read', { id, offset: 0 }));

    const request = { renderId: 'render-original', scenes: [{ visual: id }] };
    await call('owner-a', 'render.start', request);
    let state = await call('owner-a', 'operation.read', { id: request.renderId });
    while (state.state === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 10));
      state = await call('owner-a', 'operation.read', { id: request.renderId });
    }
    assert.equal(state.state, 'failed');
    assert.match(state.error, /media worker failed/);

    const other = await call('owner-b', 'operation.read', { id: request.renderId });
    const missing = await call('owner-a', 'operation.read', { id: 'missing-operation' });
    assert.deepEqual(other, { state: 'unknown' });
    assert.deepEqual(other, missing);
    await assert.rejects(call('owner-a', 'render.start', request));
    assert.equal(renderCount, 1);
  } finally {
    await provider.close();
  }
  await assert.rejects(access(root));
});

test('canceling a running render or receiving empty bytes never emits a fake completion', async () => {
  const root = await mkdtemp(path.resolve('.nimi/local/test/openmontage-remote-'));
  let resolveRender;
  let canceledId;
  const provider = new RemoteMediaProvider(
    {
      render: async (input) => {
        if (input.renderId === 'render-empty') {
          return { bytes: new Uint8Array(0), width: 1280, height: 720, durationSeconds: 2, mimeType: 'video/mp4' };
        }
        return await new Promise((resolve) => {
          resolveRender = () => resolve({
            bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
            width: 1280,
            height: 720,
            durationSeconds: 2,
            mimeType: 'video/mp4',
          });
        });
      },
      cancel: async (id) => {
        canceledId = id;
      },
      dispose: async () => {},
    },
    root,
  );
  const call = (owner, operation, input) => provider.handleOperation(owner, operation, input);
  try {
    const { id } = await call('owner-a', 'upload', { action: 'begin', size: 4, mimeType: 'image/png' });
    await call('owner-a', 'upload', { action: 'append', id, offset: 0, data: 'dGVzdA==' });
    await call('owner-a', 'upload', { action: 'finish', id });

    await call('owner-a', 'render.start', { renderId: 'render-cancel', scenes: [{ visual: id }] });
    while (!resolveRender) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await call('owner-a', 'operation.stop', { id: 'render-cancel' });
    assert.equal(canceledId, 'render-cancel');
    // Even if the worker resolves late after stop was requested, the job must fail, never complete.
    resolveRender();
    let state = await call('owner-a', 'operation.read', { id: 'render-cancel' });
    while (state.state === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state = await call('owner-a', 'operation.read', { id: 'render-cancel' });
    }
    assert.equal(state.state, 'failed');
    assert.equal(state.result, undefined);
    assert.match(state.error, /canceled/);

    await call('owner-a', 'render.start', { renderId: 'render-empty', scenes: [{ visual: id }] });
    let emptyState = await call('owner-a', 'operation.read', { id: 'render-empty' });
    while (emptyState.state === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 5));
      emptyState = await call('owner-a', 'operation.read', { id: 'render-empty' });
    }
    assert.equal(emptyState.state, 'failed');
    assert.equal(emptyState.result, undefined);
    assert.match(emptyState.error, /empty output/);
  } finally {
    await provider.close();
  }
  await assert.rejects(access(root));
});
