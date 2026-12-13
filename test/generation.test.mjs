import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const testRoot = path.resolve('.nimi/local/test/generation');
await mkdir(testRoot, { recursive: true });
await build({
  entryPoints: ['src/production/generation.ts', 'src/production/transcription.ts', 'src/production/talking-head.ts'],
  outdir: testRoot,
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  outExtension: { '.js': '.mjs' },
});
const {
  approvedSelection,
  confirmNarrationVoice,
  narrationVoice,
  replaceSlotConfigs,
  assertConfiguration,
  ConfigurationChangedError,
  createSlotConfigRefresh,
  generateSceneMedia,
  musicRequest,
  pendingMediaCapabilities,
  OPENMONTAGE_AI_SLOTS,
  parseSlotRevisions,
  planningError,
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
          return { revision: '17', effectiveSelections: [{ capabilityContract: 'image.generate', state: 'ready' }] };
        },
      },
      ai: { scenarioJobs: { submit: async spec => { submitted = spec; throw new Error('Captured submission'); } } },
    },
    scene: { title: 'scene', narration: 'text', imagePrompt: 'Wide project diagram' }, kind: 'image',
    voiceRef: null, projectId: 'project', existing: {}, approvedRevision: '17',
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
          return { revision: '17', effectiveSelections: [{ capabilityContract: 'audio.synthesize', state: 'ready' }] };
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
    voiceRef: narrationVoice([{ voiceId: 'narrator' }], 'narrator'), projectId: 'project', existing: {}, approvedRevision: '17',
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
  let revision = '17';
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
    scene: { title: 'scene', narration: 'source text', imagePrompt: 'source picture' }, kind: 'image', voiceRef: null, projectId: 'project', existing: {}, approvedRevision: '17',
    stopped: () => false, onJob: () => {}, onStatus: () => {},
    onChange: async (change) => { changes.push(change); if (change.pendingSubmission) revision = '18'; },
  }), ConfigurationChangedError);
  assert.equal(submitted, false);
  assert.deepEqual(changes, [{ pendingSubmission: 'image' }, { pendingSubmission: undefined }]);
});

test('an uncertain persisted submission cannot automatically be submitted again', async () => {
  let called = false;
  await assert.rejects(generateSceneMedia({
    client: { ai: { scenarioJobs: { submit: async () => { called = true; } } } },
    scene: { title: 'scene', narration: 'text', imagePrompt: 'image' }, kind: 'narration', voiceRef: null, projectId: 'project', existing: { pendingSubmission: 'narration' }, approvedRevision: '17',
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
          return { revision: '17', effectiveSelections: [{ capabilityContract: 'video.generate', state: 'ready' }] };
        },
      },
      ai: { scenarioJobs: { submit: async (spec, options) => {
        assert.equal(spec.type, 'video-generate');
        assert.equal(spec.prompt, 'Natural moving water');
        assert.deepEqual(spec.inputs, []);
        assert.equal(spec.options.durationSeconds, 5);
        assert.deepEqual(options?.selection, { slotId: 'video', expectedRevision: '17' });
        throw rejection;
      } } },
    },
    scene: { title: 'scene', narration: '', imagePrompt: 'Natural moving water', durationSeconds: 5 }, kind: 'video', voiceRef: null, projectId: 'project', existing: {}, approvedRevision: '17',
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
    main: '1',
    image: '2',
    narration: '3',
    transcribe: '4',
    video: '5',
    music: '6',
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
          assert.deepEqual(options?.selection, { slotId: 'transcribe', expectedRevision: revisions.transcribe });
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
  revisions.music = '7';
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

test('an unavailable optional music slot does not block an approved image job', async () => {
  const client = { aiConfig: { async get({ slotId }) {
    if (slotId === 'music') throw new Error('offline');
    return { revision: 'ready-' + slotId, effectiveSelections: slotId === 'image'
      ? [{ capabilityContract: 'image.generate', state: 'ready' }] : [] };
  } } };
  const result = await readAllSlotConfigs(client);
  const approved = parseSlotRevisions(result.revision);
  assert.equal(approved.music, undefined);
  await assertConfiguration(client, approved, 'image.generate');
  await assert.rejects(() => assertConfiguration(client, approved, 'music.generate'), ConfigurationChangedError);
});

test('instrumental backing tracks respect the selected model and duration', () => {
  const music = { supportsInstrumental: true, lyricsMode: 'optional', maxDurationSeconds: 240 };
  const model = { capabilityProfile: { detail: { oneofKind: 'music', music } } };
  assert.deepEqual(musicRequest(model, '', 200), { durationSeconds: 200, instrumental: true, lyrics: '' });
  assert.deepEqual(musicRequest(model, 'a verse', 30), { durationSeconds: 30, lyrics: 'a verse' });
  assert.throws(() => musicRequest(model, '', 241), /240/);
  music.lyricsMode = 'required';
  assert.throws(() => musicRequest(model, '', 30), /歌词/);
  music.lyricsMode = 'unsupported';
  assert.throws(() => musicRequest(model, 'a verse', 30), /歌词/);
});

test('imported and finished scenes can be composed without reselecting unrelated models', () => {
  const scenes = [
    { sourceAssetId: 'recording', visualKind: 'video', narration: '' },
    { narration: 'done' },
    { narration: 'new', visualKind: 'video' },
  ];
  const saved = [{}, { image: {}, narration: {} }, {}];
  assert.deepEqual(pendingMediaCapabilities(scenes, saved, true, false), ['video.generate', 'audio.synthesize']);
  saved[2].video = {};
  assert.deepEqual(pendingMediaCapabilities(scenes, saved, false, false), []);
  assert.deepEqual(pendingMediaCapabilities(scenes, saved, false, true), ['music.generate']);
});

test('a saved transcription opens without a new model or a second submission', async () => {
  const options = { startSeconds: 1, endSeconds: 3, language: '', timestamps: false };
  let saved;
  await transcribeSource({
    source: { transcriptionRequest: { ...options, jobId: 'existing' } },
    client: { ai: { scenarioJobs: { get: async id => {
      assert.equal(id, 'existing');
      return { job: { jobId: id, status: 'completed', transcription: { text: '录音内容' } } };
    } } } },
    options, stopped: () => false, onJob() {}, onChange: async result => { saved = result; },
  });
  assert.equal(saved.text, '录音内容');
  assert.equal(saved.jobId, 'existing');
});

test('reading a failed transcription never starts a billable replacement', async () => {
  const options = { startSeconds: 0, endSeconds: 2, language: '', timestamps: false };
  await assert.rejects(transcribeSource({
    source: { transcriptionRequest: { ...options, jobId: 'failed' } }, options,
    client: { ai: { scenarioJobs: { get: async () => ({ job: { status: 'failed' } }) } } },
  }), /重新转写/);
});

const { spokenSections, talkingHeadCaptions, talkingHeadScript, talkingHeadEdit } =
  await import(pathToFileURL(path.join(testRoot, 'talking-head.mjs')));

test('camera subtitles follow the actual words, approved corrections, clip offset and speed', () => {
  const words = [
    { text: '我', startSeconds: 0.5, endSeconds: 0.7 },
    { text: '来。', startSeconds: 0.7, endSeconds: 1.5 },
    { text: 'One', startSeconds: 3, endSeconds: 3.5 },
    { text: 'two.', startSeconds: 3.5, endSeconds: 4 },
  ];
  const project = {
    sources: [{ id: 'video', mimeType: 'video/mp4', transcription: { words, startSeconds: 10, endSeconds: 15 } }],
    artifacts: { brief: { title: 'Demo' } },
  };
  project.artifacts.script = talkingHeadScript(project);
  const edit = talkingHeadEdit(project);
  const sections = project.artifacts.script.sections;
  assert.deepEqual(sections.map(s => s.text), ['我来。', 'One two.']);
  sections[0].text = '我来！';
  Object.assign(edit.cuts[0], { in_seconds: 11, out_seconds: 13.5, speed: 2 });
  assert.deepEqual(talkingHeadCaptions(project, edit).cues, [
    { text: '我来！', start: 0, end: 0.25 },
    { text: 'One two.', start: 1, end: 1.25 },
  ]);
  edit.cuts[0].in_seconds = 9;
  assert.throws(() => talkingHeadCaptions(project, edit), /已转写的范围/);
  assert.equal(spokenSections([
    { text: '你好', startSeconds: 0.1, endSeconds: 0.6 },
    { text: '！', startSeconds: 0.6, endSeconds: 0.6 },
  ])[0].text, '你好！');
  assert.throws(() => spokenSections([]), /时间/);
  assert.throws(() => spokenSections([{ text: 'line', startSeconds: 2, endSeconds: 2 }]), /无效/);
});

test('timestamped transcription keeps word times and never fabricates missing ones', async () => {
  const options = { startSeconds: 8, endSeconds: 12, language: 'zh', timestamps: true };
  const words = [{ text: '字幕', startSeconds: 0.3, endSeconds: 1.1 }];
  const original = { text: '上一个结果' };
  const transcript = { text: '字幕', words };
  let last;
  const input = {
    client: { ai: { scenarioJobs: { get: async () => ({
      job: { jobId: 'known', status: 'completed', transcription: transcript },
    }) } } },
    source: { transcription: original, transcriptionRequest: { jobId: 'known', ...options } },
    options, stopped: () => false, onJob() {}, onChange: async result => { last = result; },
  };
  await transcribeSource(input);
  assert.deepEqual(last.words, words);
  assert.equal(last.startSeconds, 8);
  last = undefined;
  transcript.words = [];
  await assert.rejects(transcribeSource(input), /没有返回词语时间/);
  assert.equal(last, undefined);
  assert.equal(input.source.transcription, original);
});

test('changing only a local loadout invalidates its approval while unrelated slots stay usable', async () => {
  const selected = {
    capabilityContract: 'image.generate', state: 'ready', localLoadoutRevision: 'a',
    resource: { oneofKind: 'local', local: { loadoutRef: 'loadout-1' } },
  };
  const reads = [];
  const client = { aiConfig: { get: async ({ slotId }) => {
    reads.push(slotId);
    return { revision: '7', effectiveSelections: slotId === 'image'
      ? [selected] : [{ capabilityContract: 'text.generate', state: 'ready' }] };
  } } };
  const initial = await readAllSlotConfigs(client, ['main', 'image']);
  const approved = parseSlotRevisions(initial.revision);
  assert.deepEqual(approvedSelection('image', approved.image), {
    slotId: 'image', expectedRevision: '7', expectedLocalLoadoutRef: 'loadout-1', expectedLocalLoadoutRevision: 'a',
  });
  selected.localLoadoutRevision = 'b';
  await assert.rejects(assertConfiguration(client, approved, 'image.generate'), ConfigurationChangedError);
  reads.length = 0;
  const refreshed = replaceSlotConfigs(initial, ['image'], await readAllSlotConfigs(client, ['image']));
  assert.deepEqual(reads, ['image']);
  assert.equal(refreshed.slotRevisions.main, '7');
  assert.equal(refreshed.slotRevisions.image.expectedLocalLoadoutRevision, 'b');
  assert.equal(refreshed.effectiveSelections.length, 2);
});

test('planning distinguishes uncertain charges from a rejected input', () => {
  assert.match(planningError({ reasonCode: 'ai-provider-timeout', actionHint: '' }).message, /核对调用记录和费用/);
  assert.match(planningError({ reasonCode: 'interrupted', actionHint: 'confirm_outcome_and_charges_before_new_request' }).message, /避免重复提交/);
  assert.match(planningError({ reasonCode: 'ai-input-invalid', actionHint: '' }).message, /检查输入.*ai-input-invalid/);
});

test('a rejected image keeps its receipt and tells the user how to review the model before retrying', async () => {
  const existing = {};
  const queries = [];
  const client = {
    aiConfig: { get: async () => ({ revision: '17', effectiveSelections: [{ capabilityContract: 'image.generate', state: 'ready' }] }) },
    ai: { scenarioJobs: {
      submit: async (_spec, options) => {
        queries.push(options.selection.slotId);
        return { job: { jobId: 'image-1', status: 'failed', reasonDetail: 'provider rejected request parameters' } };
      },
    } },
  };
  await assert.rejects(generateSceneMedia({
    client, existing, scene: { imagePrompt: 'Paper boat' }, kind: 'image', approvedRevision: '17',
    stopped: () => false, onChange: async change => Object.assign(existing, change), onJob: () => {}, onStatus: () => {},
  }), /任务失败.*Nimi.*模型.*provider rejected request parameters/);
  assert.deepEqual(queries, ['image']);
  assert.equal(existing.imageJobId, 'image-1');
  assert.equal(existing.pendingSubmission, undefined);
});

test('resuming a registered job reports cancellation or uncertainty without submitting again', async () => {
  for (const [status, message] of [['canceled', /^任务已取消。$/], ['timeout', /核对原任务和费用/]]) {
    const existing = { imageJobId: 'registered' };
    const client = { ai: { scenarioJobs: {
      get: async jobId => ({ job: { jobId, status: 'running' } }),
      subscribe: async () => ({
        async *[Symbol.asyncIterator]() { yield { job: { status, reasonDetail: 'internal reason' } }; },
        cancel: async () => {},
      }),
    } } };
    await assert.rejects(generateSceneMedia({
      client, existing, kind: 'image', stopped: () => false, onJob: () => {}, onStatus: () => {},
    }), error => message.test(error.message));
    assert.equal(existing.imageJobId, 'registered');
  }
});

test('retrieving submitted jobs needs no new approval and failed jobs are never resubmitted implicitly', async () => {
  const scene = { title: 'one', imagePrompt: 'sky', narration: 'Hello' };
  const existing = { imageJobId: 'original', narrationJobId: 'narration' };
  assert.deepEqual(pendingMediaCapabilities([scene], [existing], true, false), []);
  const calls = [];
  await assert.rejects(generateSceneMedia({
    client: { ai: { scenarioJobs: { get: async id => { calls.push(id); return { job: { status: 'failed' } }; } } } },
    existing, kind: 'image', scene, stopped: () => false, onChange: async change => Object.assign(existing, change),
  }), /原任务.*核对费用/);
  assert.deepEqual(calls, ['original']);
  assert.deepEqual(pendingMediaCapabilities([scene], [existing], true, false), ['image.generate']);
});

test('switching to a default-only model requires clearing a stale preset before new narration', async () => {
  let presets = [{ voiceId: 'former' }];
  const calls = [];
  const client = {
    aiConfig: {
      get: async () => ({ revision: 'B', effectiveSelections: [{ capabilityContract: 'audio.synthesize', state: 'ready' }] }),
      listOptions: async query => {
        assert.deepEqual(query, { kind: 'preset-voices', slotId: 'narration' });
        return { kind: 'preset-voices', options: presets };
      },
    },
    ai: { scenarioJobs: { submit: async (spec, options) => {
      calls.push({ voiceRef: spec.voiceRef, selection: options.selection });
      throw new Error('end fixture');
    } } },
  };
  const required = ['audio.synthesize'];
  assert.deepEqual(await confirmNarrationVoice(client, required, 'former'), { type: 'preset', id: 'former' });
  presets = [];
  assert.equal(narrationVoice(presets, 'former'), undefined);
  await assert.rejects(confirmNarrationVoice(client, required, 'former'), /清除/);
  assert.deepEqual(calls, []);
  const voiceRef = await confirmNarrationVoice(client, required, '');
  await assert.rejects(generateSceneMedia({
    client, voiceRef, projectId: 'project', kind: 'narration', approvedRevision: 'B',
    scene: { narration: 'A quiet town.' }, existing: {}, stopped: () => false,
    onChange: async () => {}, onJob: () => {}, onStatus: () => {},
  }), /end fixture/);
  assert.deepEqual(calls, [{ voiceRef: null, selection: { slotId: 'narration', expectedRevision: 'B' } }]);
  await confirmNarrationVoice({}, [], 'former');
});
