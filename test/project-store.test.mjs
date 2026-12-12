import assert from 'node:assert/strict';
import test from 'node:test';
import { createNimiError } from '@nimiplatform/sdk/types';
import { newProductionProject, ProductionProjectStore, recordProductionDecision, serializeProject, summarizeProject } from '../src/production/project-store.ts';
import { renderInputKey } from '../src/production/render-recovery.ts';

test('reading the same completed render cannot duplicate or overwrite its saved media', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const digest = 'sha256:' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), value => value.toString(16).padStart(2, '0')).join('');
  const files = new Map();
  const repository = new ProductionProjectStore({storage:{assets:{
    write: async input => { if(files.has(input.relativePath))throw createNimiError({reasonCode:'APP_STORAGE_ENTRY_ALREADY_EXISTS',message:'exists',source:'runtime'}); files.set(input.relativePath,{sha256:digest,sizeBytes:bytes.length,mediaType:'video/mp4'}); },
    stat: async file => files.get(file),
  }}});
  const project = newProductionProject();
  const video = {bytes,mimeType:'video/mp4',width:1280,height:720,durationSeconds:1};
  const first = await repository.saveVideo(project,video,false,'render-identity');
  assert.deepEqual(await repository.saveVideo(project,video,false,'render-identity'),first);
  assert.equal(files.size,1);
  await assert.rejects(repository.saveVideo(project,{...video,bytes:new Uint8Array([4])},false,'render-identity'),/不一致/);
  assert.equal(files.size,1);
});

test('recovery distinguishes changed production inputs from progress-only updates', () => {
  const project = newProductionProject();
  project.storyboard = {title:'Original',scenes:[{title:'Scene',narration:'Hello',imagePrompt:'A library'}]};
  const inputKey = renderInputKey(project);
  project.activity = [{id:'activity',at:'2026-11-14T00:00:00Z',title:'Progress'}];
  assert.equal(renderInputKey(project),inputKey);
  project.storyboard.scenes[0].imagePrompt = 'A different scene';
  assert.notEqual(renderInputKey(project),inputKey);
  project.pendingRender = {id:'render-identity',targetRef:'original-pc',inputKey,subtitlesApplied:false};
  assert.deepEqual(serializeProject(project).pendingRender,project.pendingRender);
});

test('render recovery input key survives Runtime JSON storage alphabetical key reordering on first reload', () => {
  const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sortKeys(value[k])])) : value;
  const inMemory = newProductionProject();
  inMemory.storyboard = { title: 'Lighthouse', scenes: [{ title: 'Misty Sea', narration: 'Light crosses the mist.', imagePrompt: 'Coastal lighthouse at night' }] };
  inMemory.subtitleTrack = { cues: [{ start: 0, end: 4, text: 'Light crosses the mist.' }], origin: 'narration', fontSize: 36, position: 'bottom-center', srtPath: 'sub.srt', vttPath: 'sub.vtt' };
  const beforeReloadKey = renderInputKey(inMemory);
  const reloadedFromRuntimeStorage = sortKeys(serializeProject(inMemory));
  assert.equal(renderInputKey(reloadedFromRuntimeStorage), beforeReloadKey);
});

test('a new registered workspace handles canonical missing-index reasons from remote and desktop carriers as empty', async () => {
  const missingRemote = new ProductionProjectStore({ storage: { readJson: async () => { throw createNimiError({ reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND', message: 'local app storage operation failed', source: 'runtime' }); } } });
  assert.deepEqual(await missingRemote.list(), []);
  const missingDesktop = new ProductionProjectStore({ storage: { readJson: async () => { throw createNimiError({ reasonCode: 'not-found', message: 'not-found', source: 'sdk' }); } } });
  assert.deepEqual(await missingDesktop.list(), []);
  const unavailable = new ProductionProjectStore({ storage: { readJson: async () => { throw createNimiError({ reasonCode: 'APP_STORAGE_UNAVAILABLE', message: 'local app storage operation failed', source: 'runtime' }); } } });
  await assert.rejects(unavailable.list(), error => error.reasonCode === 'APP_STORAGE_UNAVAILABLE');
});

test('confirmed decision changes append history while reconfirming identical choices preserves it', () => {
  const choice = { at: '2026-09-12T00:00:00Z', models: 'Selected by the user', voice: 'voice-a', renderer: 'Remotion', frame: '1280 × 720', scene_count: 4 };
  const project = { ...newProductionProject(), decisions: [choice] };
  assert.equal(recordProductionDecision(project, { ...choice, at: '2026-09-12T01:00:00Z' }), project.decisions);
  const revised = recordProductionDecision(project, { ...choice, at: '2026-09-12T02:00:00Z', scene_count: 5 });
  assert.equal(revised.length, 2);
  assert.deepEqual(revised[0], choice);
  assert.equal(project.decisions.length, 1);
});

test('an empty project library entry contains only JSON values accepted by storage', () => {
  const summary = summarizeProject(newProductionProject());
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), summary);
  assert.equal(summary.sceneCount, 0);
  assert.equal(summary.hasOutput, false);
});

test('project persistence keeps job references and submission uncertainty, excluding binary previews', () => {
  const project = newProductionProject();
  project.assets[0] = {
    imageJobId: 'image-job', pendingSubmission: 'narration',
    image: { artifactId: 'artifact', relativePath: 'projects/project/assets/image.png', mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
  };
  const saved = serializeProject(project);
  assert.equal(saved.assets[0].imageJobId, 'image-job');
  assert.equal(saved.assets[0].pendingSubmission, 'narration');
  assert.equal(saved.assets[0].image.relativePath, 'projects/project/assets/image.png');
  assert.equal('bytes' in saved.assets[0].image, false);
});

test('queued saves preserve accepted stage order and stop the caller on a failed write', async () => {
  const writes = [];
  let rejectNext = true;
  const storage = projectStorage();
  const repository = new ProductionProjectStore({ storage: { ...storage, writeJson: async (path, value) => {
    if (rejectNext) { rejectNext = false; throw new Error('storage unavailable'); }
    writes.push({ path, value });
    await storage.writeJson(path, value);
  } } });
  await repository.list();
  const initial = newProductionProject();
  await assert.rejects(repository.save(initial), /storage unavailable/);
  await Promise.all([repository.save({ ...initial, voiceId: 'first' }), repository.save({ ...initial, voiceId: 'second' })]);
  assert.deepEqual(writes.filter((entry) => entry.path.includes('/projects/')).map((entry) => entry.value.voiceId), ['first', 'second']);
});

test('the library identifies a camera draft without loading a recording, and opening it reads each asset once', async () => {
  const project = newProductionProject('talking-head');
  project.material = 'Camera diary\nRetain the original sound';
  const source = {
    id: 'camera', relativePath: 'projects/demo/clip.mp4', mimeType: 'video/mp4', durationSeconds: 30,
    transcriptionDraft: { startSeconds: 1, endSeconds: 4, language: 'en' },
    transcription: { startSeconds: 0, endSeconds: 20, language: 'en', timestamps: true, text: 'Original' },
  };
  project.sources = [source];
  project.storyboard = { title: '', scenes: [{}, {}] };
  project.assets = [{ source }, { source }];
  const summary = summarizeProject(project);
  assert.equal(summary.title, 'Camera diary');
  assert.equal(summary.pipelineId, 'talking-head');
  assert.equal(summary.posterPath, undefined);
  const reads = [];
  const store = new ProductionProjectStore({ storage: {
    async readJson(path) {
      reads.push(path);
      return { value: path === 'production/library.json' ? [summary] : serializeProject(project) };
    },
    assets: { async read({ relativePath }) {
      reads.push(relativePath);
      return { asset: { sizeBytes: 3, mediaType: 'video/mp4' }, range: { length: 3 }, body: [new Uint8Array([4, 5, 6])] };
    } },
  } });
  assert.deepEqual(await store.list(), [summary]);
  assert.deepEqual(reads, ['production/library.json']);
  const opened = await store.load(project.id);
  assert.deepEqual(reads, ['production/library.json', 'production/projects/' + project.id + '.json', source.relativePath]);
  assert.deepEqual(opened.sources[0].transcriptionDraft, source.transcriptionDraft);
  assert.deepEqual(opened.sources[0].transcription, source.transcription);
  assert.equal(opened.sources[0].transcriptionRequest, undefined);
  assert.equal(opened.sources[0].bytes, opened.assets[0].source.bytes);
  assert.equal(opened.sources[0].bytes, opened.assets[1].source.bytes);
  assert.deepEqual(Array.from(opened.sources[0].bytes), [4, 5, 6]);
});

function projectStorage(...projects) {
  const data = new Map([['production/library.json', projects.map(summarizeProject)]]);
  for (const project of projects) data.set('production/projects/' + project.id + '.json', serializeProject(project));
  return {
    data, writes: [],
    async readJson(path) { return { value: structuredClone(data.get(path)) }; },
    async writeJson(path, value) { this.writes.push(path); data.set(path, structuredClone(value)); },
  };
}

test('a slow or failed library read cannot authorize a save, including on reconnect', async () => {
  const project = newProductionProject();
  const storage = projectStorage(project, newProductionProject());
  const first = new ProductionProjectStore({ storage });
  await first.list();
  first.opened(project);
  const gate = Promise.withResolvers();
  const reconnected = new ProductionProjectStore({ storage: { ...storage, readJson: () => gate.promise } }, first.baseline);
  const pending = reconnected.list();
  await assert.rejects(reconnected.save({ ...project, material: 'edit' }), /尚未读取/);
  gate.reject(new Error('offline'));
  await assert.rejects(pending, /offline/);
  await assert.rejects(reconnected.save({ ...project, material: 'edit' }), /尚未读取/);
  assert.deepEqual(storage.writes, []);
});

test('clean opens and reconnects do not write and edited drafts preserve other indexed projects', async () => {
  const [first, other, newest] = Array.from({ length: 3 }, () => newProductionProject());
  const storage = projectStorage(first, other);
  const store = new ProductionProjectStore({ storage });
  await store.list();
  const project = await store.load(first.id);
  store.opened(project);
  await store.save(project);
  const next = new ProductionProjectStore({ storage }, store.baseline);
  await next.list();
  await next.save({ ...project });
  assert.deepEqual(storage.writes, []);
  storage.data.get('production/library.json').unshift(summarizeProject(newest));
  const library = await next.save({ ...project, material: 'edited' });
  assert.deepEqual(library.map(item => item.id), [first.id, newest.id, other.id]);
  assert.equal(library[0].title, 'edited');
});

test('a changed project or summary blocks a retained draft without overwriting either document', async () => {
  const project = newProductionProject();
  const storage = projectStorage(project);
  const store = new ProductionProjectStore({ storage });
  await store.list();
  store.opened(project);
  const next = new ProductionProjectStore({ storage }, store.baseline);
  await next.list();
  storage.data.get('production/projects/' + project.id + '.json').material = 'external edit';
  await assert.rejects(next.save({ ...project, material: 'local' }), /其他位置/);
  storage.data.get('production/library.json')[0].updatedAt = 'later';
  await assert.rejects(next.list(), /其他位置/);
  assert.deepEqual(storage.writes, []);
});

test('a superseded connection cannot finish its queued writes or replace the project index', async () => {
  const project = newProductionProject();
  const storage = projectStorage(project);
  let active = true;
  const store = new ProductionProjectStore({ storage: {
    ...storage, async writeJson(path, value) { await storage.writeJson(path, value); active = false; },
  } }, undefined, () => active);
  await store.list();
  store.opened(project);
  const first = store.save({ ...project, material: 'edit' });
  const second = store.save({ ...project, material: 'stale' });
  await Promise.all([assert.rejects(first, /连接已更改/), assert.rejects(second, /连接已更改/)]);
  assert.deepEqual(storage.writes, ['production/projects/' + project.id + '.json']);
});
