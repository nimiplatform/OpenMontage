import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { MediaRenderer, resolveMediaRuntimePaths } from '../../src-electron/media-runtime.ts';
import { packagedResources } from './packaged-paths.mjs';

const bundle = await build({
  stdin: {
    contents: [
      "export * from './talking-head.ts';",
      "export * from './pipeline.ts';",
      "export { storyboardFromArtifacts } from './pipeline-workflow.ts';",
    ].join('\n'),
    resolveDir: path.resolve('src/production'),
  },
  bundle: true, write: false, platform: 'node', format: 'esm',
});
const flow = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

test('talking-head stages keep camera audio, cuts, subtitle gaps and review in sync', { timeout: 240000 }, async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'openmontage-camera-test-'));
  const paths = resolveMediaRuntimePaths({
    appRoot: process.cwd(), scratchRoot: path.join(scratch, 'renders'), packaged: true,
    resourcesPath: packagedResources(process.cwd()),
  });
  const renderer = new MediaRenderer(paths);
  const ffmpeg = (...args) => {
    const result = spawnSync(paths.ffmpeg, ['-v', 'error', ...args], { windowsHide: true });
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  try {
    // The time-coded colors and tones are media fixtures. Timings are supplied
    // at the SDK result boundary, so this does not claim live transcription.
    const input = path.join(scratch, 'source.mp4');
    const sources = [['red', 262, 1], ['blue', 660, 1.5], ['lime', 880, 1.5]];
    ffmpeg(...sources.flatMap(([color, hz, d]) => [
      '-f', 'lavfi', '-i', 'color=c=' + color + ':s=320x180:d=' + d + ':r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=' + hz + ':duration=' + d,
    ]), '-filter_complex', '[0:v][1:a][2:v][3:a][4:v][5:a]concat=n=3:v=1:a=1[v][a]',
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input);
    const id = 'camera-integration-test';
    const video = new Uint8Array(await readFile(input));
    const source = {
      id: 'recording', name: 'Example.mp4', relativePath: 'projects/' + id + '/sources/example.mp4',
      bytes: video, mimeType: 'video/mp4', durationSeconds: 4,
      transcription: { startSeconds: 0.6, endSeconds: 3.9, timestamps: true, words: [
        { text: 'First.', startSeconds: 0.6, endSeconds: 1.4 },
        { text: 'Second.', startSeconds: 2.15, endSeconds: 2.9 },
      ] },
    };
    const prepared = await renderer.prepareAudio({ operationId: 'prepare-camera-audio', mimeType: 'video/mp4',
      bytes: video, startSeconds: 0.6, endSeconds: 3.9 });
    assert.ok(Math.abs(prepared.durationSeconds - 3.3) < 0.05);
    const project = { id, pipelineId: 'talking-head', sources: [source], material: 'Demo', artifacts: {},
      checkpoints: {}, narrationEnabled: false, assets: [] };
    const stages = (await renderer.pipelineContext({})).pipelines.find(p => p.id === project.pipelineId).stages;
    const confirm = async (stage, artifacts) => {
      const input = { projectId: id, pipelineId: project.pipelineId, title: project.material, stage, artifacts, checkpoints: project.checkpoints };
      const checkpoint = await renderer.checkpoint({ ...input, status: 'completed', humanApproved: true });
      assert.equal(checkpoint.status, 'completed');
      project.checkpoints[stage] = checkpoint;
      Object.assign(project.artifacts, artifacts);
    };
    await confirm('idea', flow.talkingHeadBrief(project));
    const script = flow.talkingHeadScript(project);
    script.sections[0].text = 'Opening.';
    await confirm('script', { script });
    await confirm('scene_plan', { scene_plan: flow.talkingHeadScenePlan(project) });
    project.storyboard = flow.storyboardFromArtifacts(project.artifacts, project.material);
    assert.equal(project.storyboard.scenes[0].sourceAssetId, source.id);
    project.assets = [{ source }];
    const edit = flow.talkingHeadEdit(project);
    Object.assign(edit.cuts[0], { in_seconds: 1, out_seconds: 3.7, speed: 1.5 });
    const draft = flow.talkingHeadCaptions(project, edit);
    const files = await renderer.exportSubtitles({ cues: draft.cues });
    assert.match(files.srt, /Opening\./);
    assert.match(files.vtt, /Second\./);
    project.subtitleTrack = { ...draft, srtPath: 'projects/' + id + '/subtitles/camera.srt' };
    const manifest = flow.assetManifest(project);
    assert.deepEqual(manifest.assets.map(item => item.type), ['video', 'subtitle']);
    await confirm('assets', { asset_manifest: manifest });
    await confirm('edit', { edit_decisions: edit });
    const render = await renderer.render({
      renderId: 'recording-trim', scenes: [{ visual: video, visualMimeType: 'video/mp4', visualAssetId: manifest.assets[0].id }],
      editDecisions: edit, subtitles: draft,
    });
    assert.equal(render.hasAudio, true);
    assert.ok(Math.abs(render.durationSeconds - 1.8) < 0.08, String(render.durationSeconds));
    const output = path.join(scratch, 'result.mp4');
    await writeFile(output, render.bytes);
    const frame = (t, filter) => ffmpeg('-ss', String(t), '-i', output, '-frames:v', '1',
      '-vf', filter, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
    const tone = t => {
      const samples = ffmpeg('-ss', String(t), '-i', output, '-t', '0.2', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1');
      let crossings = 0;
      for (let i = 2; i < samples.length; i += 2) {
        if (samples.readInt16LE(i - 2) <= 0 && samples.readInt16LE(i) > 0) crossings++;
      }
      return crossings / (samples.length / 2 / 16000);
    };
    const bright = t => {
      const rgb = frame(t, 'crop=1000:200:140:520');
      let count = 0;
      for (let i = 0; i < rgb.length; i += 3) if (Math.min(rgb[i], rgb[i + 1], rgb[i + 2]) > 200) count++;
      return count;
    };
    assert.ok(frame(0.88, 'scale=1:1')[2] > 180, 'blue before the cut');
    assert.ok(frame(1.12, 'scale=1:1')[1] > 180, 'green after the cut');
    const before = tone(0.65), after = tone(1.15);
    assert.ok(Math.abs(before - 660) < 20 && Math.abs(after - 880) < 20, 'original pitch: ' + before + ', ' + after);
    assert.ok(bright(0.4) > 60 && bright(0.9) < 10 && bright(1.35) > 60, 'captions follow word times and preserve silence');
    const file = { relativePath: 'result.mp4', subtitlesApplied: true };
    const review = flow.reviewForRender(render, file);
    assert.equal(review.status, 'revise');
    const approved = flow.approveFinalReview(review);
    assert.equal(approved.checks.subtitle_check.subtitles_present, true);
    await confirm('compose', { render_report: flow.renderReport(render, file), final_review: approved });
    await confirm('publish', { publish_log: { version: '1.0', entries: [{
      platform: 'local-project', status: 'exported', timestamp: new Date().toISOString(), export_path: file.relativePath,
      metadata_used: { title: project.material, description: 'Local media fixture' },
    }] } });
    assert.deepEqual(Object.keys(project.checkpoints), stages.map(stage => stage.name));
    assert.deepEqual(await readdir(paths.scratchRoot), []);
  } finally {
    await renderer.dispose();
    assert.equal(path.dirname(scratch), path.resolve(os.tmpdir()));
    await rm(scratch, { recursive: true, force: true });
  }
});
