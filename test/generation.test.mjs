import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const testRoot = path.resolve('.nimi/local/test/generation');
await mkdir(testRoot, { recursive: true });
await build({
  entryPoints: ['src/production/generation.ts', 'src/production/transcription.ts'],
  outdir: testRoot,
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  outExtension: { '.js': '.mjs' },
});
const {
  assertConfiguration,
  ConfigurationChangedError,
  createSlotConfigRefresh,
  generateSceneMedia,
  OPENMONTAGE_AI_SLOTS,
  parseSlotRevisions,
  readAllSlotConfigs,
} = await import(pathToFileURL(path.join(testRoot, 'generation.mjs')));
const { transcribeSource } = await import(pathToFileURL(path.join(testRoot, 'transcription.mjs')));

test('overlapping slot notifications share a read and pick up the latest configuration', async () => {
  const firstRead = Promise.withResolvers();
  let revision = 0;
  const reads = [];
  const refresh = createSlotConfigRefresh(async () => {
    reads.push(revision);
    if (reads.length === 1) await firstRead.promise;
  });

  const initial = refresh();
  const changes = OPENMONTAGE_AI_SLOTS.map(() => {
    revision++;
    return refresh();
  });
  assert.deepEqual(reads, [0]);
  firstRead.resolve();
  await Promise.all([initial, ...changes]);
  assert.deepEqual(reads, [0, revision]);

  revision++;
  await refresh();
  assert.deepEqual(reads, [0, revision - 1, revision]);
});

test('image generation queries the image slot and leaves source geometry to Nimi configuration', async () => {
  let submitted;
  const queriedSlots = [];
  await assert.rejects(generateSceneMedia({
    client: {
      aiConfig: {
        get: async (query) => {
          queriedSlots.push(query);
          assert.deepEqual(query, { slotId: 'image' });
          return { revision: 'approved', effectiveSelections: [{ capabilityContract: 'image.generate', state: 'ready' }] };
        },
      },
      ai: { scenarioJobs: { submit: async spec => { submitted = spec; throw new Error('Captured submission'); } } },
    },
    scene: { title: 'scene', narration: 'text', imagePrompt: 'Wide project diagram' }, kind: 'image',
    voiceId: '', projectId: 'project', existing: {}, approvedRevision: 'approved',
    stopped: () => false, onChange: async () => {}, onJob: () => {}, onStatus: () => {},
  }), /Captured submission/);
  assert.deepEqual(queriedSlots, [{ slotId: 'image' }]);
  assert.equal(submitted.type, 'image-generate');
  assert.equal(submitted.prompt, 'Wide project diagram');
  assert.equal(submitted.n, 1);
  assert.equal(submitted.size, '');
  assert.equal(submitted.aspectRatio, '');
});

test('narration queries the narration slot, accepts the selected model native audio format, and stores the returned WAV', async () => {
  const bytes = new Uint8Array([82, 73, 70, 70]);
  const changes = [];
  const adopted = [];
  const queriedSlots = [];
  const media = await generateSceneMedia({
    client: {
      aiConfig: {
        get: async (query) => {
          queriedSlots.push(query);
          assert.deepEqual(query, { slotId: 'narration' });
          return { revision: 'approved', effectiveSelections: [{ capabilityContract: 'audio.synthesize', state: 'ready' }] };
        },
      },
      ai: { scenarioJobs: { submit: async spec => {
        assert.equal(spec.type, 'speech-synthesize');
        assert.equal(spec.text, 'A quiet rainy town.');
        assert.deepEqual(spec.voiceRef, { type: 'preset', id: 'narrator' });
        assert.equal(spec.audioFormat, '', 'Do not force a format the selected model may not support');
        return { job: { jobId: 'speech-job', status: 'completed', artifacts: [{ artifactId: 'speech-artifact', mimeType: 'audio/wav', durationMs: 2000 }] } };
      } } },
      storage: { assets: {
        adoptArtifact: async input => { adopted.push(input); },
        read: async ({ relativePath }) => {
          assert.equal(relativePath, 'projects/project/assets/speech-job.wav');
          return { range: { length: bytes.length }, body: (async function* () { yield bytes; })() };
        },
      } },
    },
    scene: { title: 'scene', narration: 'A quiet rainy town.', imagePrompt: 'Rainy town' }, kind: 'narration',
    voiceId: 'narrator', projectId: 'project', existing: {}, approvedRevision: 'approved',
    stopped: () => false, onChange: async change => { changes.push(change); }, onJob: () => {}, onStatus: () => {},
  });
  assert.deepEqual(queriedSlots, [{ slotId: 'narration' }]);
  assert.deepEqual(adopted, [{ artifactId: 'speech-artifact', relativePath: 'projects/project/assets/speech-job.wav', overwrite: true }]);
  assert.equal(media.mimeType, 'audio/wav');
  assert.equal(media.durationSeconds, 2);
  assert.deepEqual(media.bytes, bytes);
  assert.deepEqual(changes.at(-1), { narration: media });
});

test('a configuration change during the durable pre-submit save prevents consumption', async () => {
  let revision = 'approved';
  let submitted = false;
  const changes = [];
  await assert.rejects(generateSceneMedia({
    client: {
      aiConfig: {
        get: async (query) => {
          assert.deepEqual(query, { slotId: 'image' });
          return { revision, effectiveSelections: [] };
        },
      },
      ai: { scenarioJobs: { submit: async () => { submitted = true; throw new Error('Must not submit'); } } },
    },
    scene: { title: 'scene', narration: 'source text', imagePrompt: 'source picture' }, kind: 'image', voiceId: '', projectId: 'project', existing: {}, approvedRevision: 'approved',
    stopped: () => false, onJob: () => {}, onStatus: () => {},
    onChange: async (change) => { changes.push(change); if (change.pendingSubmission) revision = 'changed'; },
  }), ConfigurationChangedError);
  assert.equal(submitted, false);
  assert.deepEqual(changes, [{ pendingSubmission: 'image' }, { pendingSubmission: undefined }]);
});

test('an uncertain persisted submission cannot automatically be submitted again', async () => {
  let called = false;
  await assert.rejects(generateSceneMedia({
    client: { ai: { scenarioJobs: { submit: async () => { called = true; } } } },
    scene: { title: 'scene', narration: 'text', imagePrompt: 'image' }, kind: 'narration', voiceId: '', projectId: 'project', existing: { pendingSubmission: 'narration' }, approvedRevision: 'approved',
    stopped: () => false, onChange: async () => {}, onJob: () => {}, onStatus: () => {},
  }), /结果不确定/);
  assert.equal(called, false);
});

test('video prompts query the video slot and explicit input rejection permits correction', async () => {
  const changes = [];
  const queriedSlots = [];
  const rejection = Object.assign(new Error('ai-media-spec-invalid'), { reasonCode: 'ai-media-spec-invalid' });
  await assert.rejects(generateSceneMedia({
    client: {
      aiConfig: {
        get: async (query) => {
          queriedSlots.push(query);
          assert.deepEqual(query, { slotId: 'video' });
          return { revision: 'approved', effectiveSelections: [{ capabilityContract: 'video.generate', state: 'ready' }] };
        },
      },
      ai: { scenarioJobs: { submit: async (spec, options) => {
        assert.equal(spec.type, 'video-generate');
        assert.equal(spec.prompt, 'Natural moving water');
        assert.deepEqual(spec.inputs, []);
        assert.equal(spec.options.durationSeconds, 5);
        assert.deepEqual(options?.selection, { slotId: 'video' });
        throw rejection;
      } } },
    },
    scene: { title: 'scene', narration: '', imagePrompt: 'Natural moving water', durationSeconds: 5 }, kind: 'video', voiceId: '', projectId: 'project', existing: {}, approvedRevision: 'approved',
    stopped: () => false, onChange: async (change) => { changes.push(change); }, onJob: () => {}, onStatus: () => {},
  }), rejection);
  assert.deepEqual(queriedSlots, [{ slotId: 'video' }]);
  assert.deepEqual(changes, [{ pendingSubmission: 'video' }, { pendingSubmission: undefined }]);
});

test('readAllSlotConfigs, assertConfiguration, and transcribeSource query per-slot aiConfig and track per-slot revisions', async () => {
  const slotCapabilities = {
    main: 'text.generate',
    image: 'image.generate',
    narration: 'audio.synthesize',
    transcribe: 'audio.transcribe',
    video: 'video.generate',
    music: 'music.generate',
  };
  const revisions = {
    main: 'rev-main-1',
    image: 'rev-image-1',
    narration: 'rev-narration-1',
    transcribe: 'rev-transcribe-1',
    video: 'rev-video-1',
    music: 'rev-music-1',
  };
  const queriedSlots = [];
  const client = {
    aiConfig: {
      get: async (query) => {
        assert.ok(query && typeof query.slotId === 'string', 'aiConfig.get must always receive an explicit slotId');
        queriedSlots.push(query.slotId);
        const cap = slotCapabilities[query.slotId];
        assert.ok(cap, 'unexpected slotId: ' + query.slotId);
        return {
          revision: revisions[query.slotId],
          config: query.slotId === 'main' ? { capabilities: [{ capabilityContract: 'text.generate' }] } : null,
          effectiveSelections: [{ capabilityContract: cap, state: 'ready', resource: { oneofKind: 'local', local: { label: 'model-' + query.slotId } } }],
        };
      },
    },
    ai: {
      artifacts: { uploadStream: async ({ body, signal }) => { assert.deepEqual(body, new Uint8Array([1, 2, 3])); signal.throwIfAborted(); return { artifactId: 'audio-art-1' }; } },
      scenarioJobs: {
        submit: async (_spec, options) => {
          assert.deepEqual(options?.selection, { slotId: 'transcribe' });
          return { job: { jobId: 'stt-job-1', status: 'completed', transcription: { text: 'Hello world' } } };
        },
      },
    },
  };

  const merged = await readAllSlotConfigs(client);
  assert.deepEqual(queriedSlots, [...OPENMONTAGE_AI_SLOTS]);
  assert.deepEqual(parseSlotRevisions(merged.revision), revisions);
  assert.deepEqual(
    merged.effectiveSelections.map((selection) => selection.capabilityContract),
    ['text.generate', 'image.generate', 'audio.synthesize', 'audio.transcribe', 'video.generate', 'music.generate'],
  );

  queriedSlots.length = 0;
  await assertConfiguration(client, merged.slotRevisions, ['music.generate', 'video.generate']);
  assert.deepEqual(queriedSlots, ['music', 'video']);

  // Changing only the music slot revision fails assertConfiguration for music without requiring main to change.
  revisions.music = 'rev-music-2';
  await assert.rejects(
    assertConfiguration(client, merged.slotRevisions, 'music.generate'),
    ConfigurationChangedError,
  );
  // Other slots whose revisions did not change still validate cleanly.
  await assertConfiguration(client, merged.slotRevisions, 'video.generate');

  // transcribeSource queries the declared transcribe slot directly.
  queriedSlots.length = 0;
  const savedStates = [];
  await transcribeSource({
    signal: new AbortController().signal,
    media: { prepareAudio: async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/wav', durationSeconds: 1, sourceOffsetSeconds: 0 }) },
    client,
    source: { id: 'src-1', name: 'clip.wav', relativePath: 'sources/clip.wav', mimeType: 'audio/wav', bytes: new Uint8Array([1, 2, 3]) },
    approvedRevision: merged.slotRevisions.transcribe,
    options: { startSeconds: 0, endSeconds: 1, language: 'en', timestamps: false },
    stopped: () => false,
    onJob: () => {},
    onPreparation: () => {},
    onChange: async (state) => { savedStates.push(state); },
    onStatus: () => {},
  });
  assert.deepEqual(queriedSlots, ['transcribe', 'transcribe']);
  assert.equal(savedStates.at(-1).text, 'Hello world');
});
