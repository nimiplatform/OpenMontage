import type { NimiAIConfigSnapshot } from '@nimiplatform/sdk';
import type { NimiAppRuntimeClient, NimiLocalAppScenarioJob, NimiLocalAppScenarioJobSpec, NimiLocalAppSpeechTranscript } from '@nimiplatform/sdk/app';
import type { StoryScene } from './storyboard.js';

export type OpenMontageSlotId = 'main' | 'image' | 'narration' | 'transcribe' | 'video' | 'music';
export const OPENMONTAGE_AI_SLOTS: readonly OpenMontageSlotId[] = ['main', 'image', 'narration', 'transcribe', 'video', 'music'];
export const CAPABILITY_SLOT_IDS: Readonly<Record<string, OpenMontageSlotId>> = {
  'text.generate': 'main',
  'image.generate': 'image',
  'audio.synthesize': 'narration',
  'audio.transcribe': 'transcribe',
  'video.generate': 'video',
  'music.generate': 'music',
};
type LocalRevision = {
  expectedRevision: string;
  expectedLocalLoadoutRef: string;
  expectedLocalLoadoutRevision: string;
};
export type SlotRevision = string | LocalRevision;
export type ApprovedSlotRevisions = Readonly<Partial<Record<OpenMontageSlotId, SlotRevision>>>;
export const slotNames = { main: '文字', image: '配图', narration: '旁白', transcribe: '转写', video: '视频', music: '配乐' };

function captureRevision(slotId: OpenMontageSlotId, snapshot: NimiAIConfigSnapshot): SlotRevision {
  const item = snapshot.effectiveSelections.find(entry => CAPABILITY_SLOT_IDS[entry.capabilityContract] === slotId);
  if (item?.resource?.oneofKind !== 'local' || !item.localLoadoutRevision) return snapshot.revision;
  return {
    expectedRevision: snapshot.revision,
    expectedLocalLoadoutRef: item.resource.local.loadoutRef,
    expectedLocalLoadoutRevision: item.localLoadoutRevision,
  };
}

export function sameRevision(a?: SlotRevision, b?: SlotRevision) {
  if (!a || !b) return false;
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.expectedRevision === b.expectedRevision
    && a.expectedLocalLoadoutRef === b.expectedLocalLoadoutRef
    && a.expectedLocalLoadoutRevision === b.expectedLocalLoadoutRevision;
}

export function approvedSelection(slotId: OpenMontageSlotId, revision?: SlotRevision) {
  if (!revision) throw new ConfigurationChangedError('请先确认' + slotNames[slotId] + '模型。');
  return typeof revision === 'string' ? { slotId, expectedRevision: revision } : { slotId, ...revision };
}
export type OpenMontageAIConfig = {
  readonly revision: string;
  readonly slotRevisions: ApprovedSlotRevisions;
  readonly effectiveSelections: NimiAIConfigSnapshot['effectiveSelections'];
};

export function formatSlotRevisions(slotRevisions: ApprovedSlotRevisions): string {
  return JSON.stringify(Object.fromEntries(OPENMONTAGE_AI_SLOTS.map((slotId) => [slotId, slotRevisions[slotId]])));
}

export function parseSlotRevisions(value: unknown): ApprovedSlotRevisions | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const decoded = JSON.parse(value);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const revisions = Object.entries(decoded);
    if (!revisions.length || revisions.some(([key, revision]) =>
      !OPENMONTAGE_AI_SLOTS.includes(key as OpenMontageSlotId) ||
      !(typeof revision === 'string' ? revision : revision && typeof revision === 'object'
        && Object.keys(revision).length === 3
        && ['expectedRevision', 'expectedLocalLoadoutRef', 'expectedLocalLoadoutRevision'].every(name =>
          typeof Reflect.get(revision, name) === 'string' && Reflect.get(revision, name))),
    )) return null;
    return decoded;
  } catch {
    return null;
  }
}

// The shell announces slots individually. A change during a group read needs one fresh read.
export function createSlotConfigRefresh(read: (slots: readonly OpenMontageSlotId[]) => Promise<void>): (slotId?: OpenMontageSlotId) => Promise<void> {
  let active: Promise<void> | undefined;
  const requested = new Set<OpenMontageSlotId>();

  async function run() {
    try {
      do {
        const slots = [...requested];
        requested.clear();
        await read(slots);
      } while (requested.size);
    } finally {
      active = undefined;
    }
  }

  return slotId => {
    if (slotId) requested.add(slotId);
    else OPENMONTAGE_AI_SLOTS.forEach(slot => requested.add(slot));
    if (!active) active = run();
    return active;
  };
}

export async function readAllSlotConfigs(client: NimiAppRuntimeClient, slots = OPENMONTAGE_AI_SLOTS): Promise<OpenMontageAIConfig> {
  const results = await Promise.allSettled(
    slots.map(async slotId => [slotId, await client.aiConfig.get({ slotId })] as const),
  );
  const entries = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  if (!entries.length) throw new Error('暂时无法读取模型，请检查侧边的 Nimi 按钮。');
  const slotRevisions: ApprovedSlotRevisions = Object.fromEntries(
    entries.map(([slotId, snapshot]) => [slotId, captureRevision(slotId, snapshot)]),
  );
  return {
    revision: formatSlotRevisions(slotRevisions),
    slotRevisions,
    effectiveSelections: entries.flatMap(([slotId, snapshot]) =>
      snapshot.effectiveSelections.filter(item => CAPABILITY_SLOT_IDS[item.capabilityContract] === slotId),
    ),
  };
}

export function replaceSlotConfigs(current: OpenMontageAIConfig | null, slots: readonly OpenMontageSlotId[], next?: OpenMontageAIConfig): OpenMontageAIConfig {
  const slotRevisions = { ...current?.slotRevisions };
  for (const slot of slots) delete slotRevisions[slot];
  Object.assign(slotRevisions, next?.slotRevisions);
  return {
    revision: formatSlotRevisions(slotRevisions),
    slotRevisions,
    effectiveSelections: [
      ...(current?.effectiveSelections || []).filter(item => !slots.includes(CAPABILITY_SLOT_IDS[item.capabilityContract])),
      ...(next?.effectiveSelections || []),
    ],
  };
}

export function selectionProfile(selection: NimiAIConfigSnapshot['effectiveSelections'][number] | undefined) {
  const resource = selection?.resource;
  return selection?.capabilityProfile ?? (
    resource?.oneofKind === 'local' ? resource.local.capabilityProfile :
    resource?.oneofKind === 'cloud' ? resource.cloud.target.capabilityProfile :
    resource?.oneofKind === 'external' ? resource.external.target.capabilityProfile : undefined
  );
}

export function musicRequest(
  selection: NimiAIConfigSnapshot['effectiveSelections'][number] | undefined,
  lyrics: string | undefined,
  duration: number,
) {
  const profile = selectionProfile(selection);
  const music = profile?.detail?.oneofKind === 'music' ? profile.detail.music : undefined;
  const durationSeconds = Math.ceil(duration);
  const words = lyrics?.trim() || '';
  if (!words && (!music?.supportsInstrumental || music.lyricsMode === 'required')) {
    throw new Error('请填写歌词，或用侧边的 Nimi 按钮选择支持纯音乐的模型。');
  }
  if (words && music?.lyricsMode === 'unsupported') {
    throw new Error('所选配乐模型不支持歌词。请更换模型或清空歌词制作纯音乐。');
  }
  if (music?.maxDurationSeconds && durationSeconds > music.maxDurationSeconds) {
    throw new Error('这段配乐最长可生成 ' + music.maxDurationSeconds + ' 秒。请缩短时长或换用支持更长配乐的模型。');
  }
  return { lyrics: words, durationSeconds, ...(!words && { instrumental: true }) };
}

export type GeneratedMedia = { readonly artifactId: string; readonly relativePath: string; bytes: Uint8Array; readonly mimeType: string; durationSeconds?: number };
export type SourceTranscription = { words?: NimiLocalAppSpeechTranscript['words']; jobId?: string; pendingSubmission?: boolean; startSeconds: number; endSeconds: number; language: string; timestamps: boolean; text?: string; originalText?: string; edited?: boolean; error?: string };
export type TranscriptionDraft = Pick<SourceTranscription, 'startSeconds' | 'endSeconds' | 'language'>;
export type SourceMedia = { id: string; name: string; relativePath: string; mimeType: string; bytes: Uint8Array; durationSeconds?: number; width?: number; height?: number; referenceArtifactId?: string; transcriptionDraft?: TranscriptionDraft; transcription?: SourceTranscription; transcriptionRequest?: SourceTranscription };
export type MediaKind = 'image' | 'video' | 'narration' | 'music';
export type SceneGeneration = { imageJobId?: string; videoJobId?: string; narrationJobId?: string; musicJobId?: string; image?: GeneratedMedia; video?: GeneratedMedia; narration?: GeneratedMedia; music?: GeneratedMedia; source?: SourceMedia; pendingSubmission?: MediaKind };

export class ConfigurationChangedError extends Error {}

export async function measureMediaDuration(media: { bytes: Uint8Array; mimeType: string }): Promise<number> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(media.bytes).buffer], { type: media.mimeType }));
  const player = document.createElement(media.mimeType.startsWith('video/') ? 'video' : 'audio');
  try {
    return await new Promise<number>((resolve, reject) => {
      player.onloadedmetadata = () => Number.isFinite(player.duration) && player.duration > 0 ? resolve(player.duration) : reject(new Error('媒体时长无效，请重新读取。'));
      player.onerror = () => reject(new Error('媒体无法解码，请重新读取。'));
      player.preload = 'metadata'; player.src = url;
    });
  } finally { player.removeAttribute('src'); player.load(); URL.revokeObjectURL(url); }
}

type NarrationVoice = { type: 'preset'; id: string } | null;

export function narrationVoice(voices: readonly { voiceId: string }[], voiceId: string): NarrationVoice | undefined {
  if (!voiceId) return voices.length ? undefined : null;
  return voices.some(voice => voice.voiceId === voiceId) ? { type: 'preset', id: voiceId } : undefined;
}

export async function confirmNarrationVoice(
  client: NimiAppRuntimeClient, required: readonly string[], voiceId: string,
): Promise<NarrationVoice> {
  if (!required.includes('audio.synthesize')) return null;
  const options = await client.aiConfig.listOptions({ kind: 'preset-voices', slotId: 'narration' });
  if (options.kind !== 'preset-voices') throw new Error('音色列表格式不正确。');
  const voice = narrationVoice(options.options, voiceId);
  if (voice === undefined) throw new Error('请先选择当前配音模型可用的音色，或清除已失效的音色。');
  return voice;
}

export function pendingMediaCapabilities(
  scenes: readonly StoryScene[],
  assets: readonly SceneGeneration[],
  narration: boolean,
  generateMusic: boolean,
): string[] {
  const pending = new Set<string>();
  for (const [i, scene] of scenes.entries()) {
    const visual = scene.visualKind === 'video' ? 'video' : 'image';
    if (!scene.sourceAssetId && !assets[i]?.[visual] && !assets[i]?.[visual === 'video' ? 'videoJobId' : 'imageJobId']) pending.add(visual + '.generate');
    if (narration && scene.narration.trim() && !assets[i]?.narration && !assets[i]?.narrationJobId) pending.add('audio.synthesize');
  }
  if (generateMusic) pending.add('music.generate');
  return [...pending];
}

export async function assertConfiguration(
  client: NimiAppRuntimeClient,
  approvedRevisions: ApprovedSlotRevisions,
  capability: string | readonly string[],
): Promise<void> {
  const required = typeof capability === 'string' ? [capability] : capability;
  await Promise.all(required.map(async cap => {
    const slotId = CAPABILITY_SLOT_IDS[cap];
    if (!slotId) throw new Error('未声明的能力：' + cap);
    const name = slotNames[slotId];
    const expected = approvedRevisions[slotId];
    if (!expected) throw new ConfigurationChangedError('缺少' + name + '模型。请用侧边的 Nimi 按钮选择模型后再确认方案。');
    const snapshot = await client.aiConfig.get({ slotId });
    if (!sameRevision(captureRevision(slotId, snapshot), expected)) throw new ConfigurationChangedError(name + '模型已更改，请重新确认方案。已完成的素材会保留。');
    if (!snapshot.effectiveSelections.some(item => item.capabilityContract === cap && item.state === 'ready')) {
      throw new Error(name + '模型尚未就绪。请用侧边的 Nimi 按钮检查设置。');
    }
  }));
}

export function planningError({ reasonCode, actionHint }: { reasonCode: string; actionHint: string }): Error {
  if (reasonCode === 'ai-provider-timeout' || actionHint === 'confirm_outcome_and_charges_before_new_request') {
    return new Error('未能确认文字生成结果。请先在 Nimi 核对调用记录和费用，避免重复提交。');
  }
  return new Error('文字生成失败。请检查输入和所选模型。（' + reasonCode + '）');
}

function terminal(job: NimiLocalAppScenarioJob): boolean {
  return ['completed', 'failed', 'canceled', 'timeout'].includes(job.status);
}

export async function completedJob(client: NimiAppRuntimeClient, job: NimiLocalAppScenarioJob, onStatus: (status: string) => void): Promise<NimiLocalAppScenarioJob> {
  let current = job;
  if (!terminal(current)) {
    const stream = await client.ai.scenarioJobs.subscribe(current.jobId);
    try {
      for await (const event of stream) {
        current = event.job;
        onStatus(current.status);
        if (terminal(current)) break;
      }
    } finally { await stream.cancel(); }
  }
  if (!terminal(current)) current = (await client.ai.scenarioJobs.get(current.jobId)).job;
  if (current.status !== 'completed') {
    if (current.status === 'canceled') throw new Error('任务已取消。');
    const detail = current.reasonDetail || current.reasonCode;
    const message = current.status === 'failed'
      ? '任务失败。请检查输入和侧边 Nimi 中选择的模型，再决定是否重试。'
      : '未能确认任务结果。请先核对原任务和费用，避免重复提交。';
    throw new Error(detail ? message + '（' + detail + '）' : message);
  }
  return current;
}

export async function generateSceneMedia(input: {
  client: NimiAppRuntimeClient;
  scene: StoryScene;
  kind: MediaKind;
  referenceArtifactId?: string;
  music?: ReturnType<typeof musicRequest>;
  voiceRef: NarrationVoice;
  projectId: string;
  existing: SceneGeneration;
  approvedRevision: SlotRevision | undefined;
  stopped: () => boolean;
  onChange: (change: Partial<SceneGeneration>) => Promise<void>;
  onJob: (jobId: string | null) => void;
  onStatus: (status: string) => void;
}): Promise<GeneratedMedia> {
  const { client, scene, kind, existing, onChange } = input;
  const retained = existing[kind];
  if (retained) return retained;
  if (existing.pendingSubmission) throw new Error('上次提交结果不确定，已暂停这一步，避免重复生成和计费。请先在 Nimi 中核对任务；修改该项会开始一次新生成。');
  if (input.stopped()) throw new Error('已停止继续生成。');
  const slotId = ({ image: 'image', video: 'video', narration: 'narration', music: 'music' } as const)[kind];
  const jobKey = ({ image: 'imageJobId', video: 'videoJobId', narration: 'narrationJobId', music: 'musicJobId' } as const)[kind];
  let job = existing[jobKey] ? (await client.ai.scenarioJobs.get(existing[jobKey]!)).job : null;
  if (job && ['failed', 'canceled', 'timeout'].includes(job.status)) {
    await onChange({ [jobKey]: undefined });
    throw new Error('原任务已结束，未取到素材。请先核对费用和当前模型，再决定是否重新生成。');
  }
  if (!job) {
    if (input.stopped()) throw new Error('已停止继续生成。');
    if (kind === 'music' && !input.music) throw new Error('请先确认配乐要求。');
    const spec: NimiLocalAppScenarioJobSpec = kind === 'image'
      // The final composition owns the 720p canvas. Source images use the
      // selected Nimi model's native geometry and configured defaults.
      ? { type: 'image-generate', prompt: scene.imagePrompt, negativePrompt: '', n: 1, size: '', aspectRatio: '', quality: '', style: '' }
      : kind === 'video'
        ? {
            type: 'video-generate',
            prompt: scene.imagePrompt,
            negativePrompt: '',
            mode: input.referenceArtifactId ? 'i2v-first-frame' : 't2v',
            inputs: input.referenceArtifactId
              ? [{ role: 'first_frame', mediaKind: 'image', ref: { artifactId: input.referenceArtifactId } }]
              : [],
            options: {
              resolution: '720p',
              ratio: input.referenceArtifactId ? '' : '16:9',
              durationSeconds: Math.round(scene.durationSeconds || 5),
            },
          }
        : kind === 'music'
          ? { type: 'music-generate', prompt: scene.imagePrompt, ...input.music! }
          // As with source images, use the configured model's native output.
          // Storage and composition consume the artifact's actual MIME type.
          : { type: 'speech-synthesize', text: scene.narration, language: '', audioFormat: '', emotion: '', voiceRef: input.voiceRef, timingMode: 'none', voiceRenderHints: null };
    // Persist uncertainty before submitting: a lost response must not silently cause a second paid job.
    await onChange({ pendingSubmission: kind });
    try {
      await assertConfiguration(client, { [slotId]: input.approvedRevision }, ({ image: 'image.generate', video: 'video.generate', narration: 'audio.synthesize', music: 'music.generate' })[kind]);
      if (input.stopped()) throw new Error('已停止继续生成。');
    } catch (error) {
      await onChange({ pendingSubmission: undefined });
      throw error;
    }
    try {
      job = (await client.ai.scenarioJobs.submit(spec, { selection: approvedSelection(slotId, input.approvedRevision) })).job;
    } catch (cause) {
      // These exact input rejections happen before the owner creates a Job.
      // Transport loss and output/projection failures remain uncertain.
      const reason = cause && typeof cause === 'object' && 'reasonCode' in cause ? String(cause.reasonCode).toLowerCase() : '';
      if (['sdk_local_app_input_invalid', 'ai-input-invalid', 'ai-media-spec-invalid', 'ai-media-option-unsupported'].includes(reason)) await onChange({ pendingSubmission: undefined });
      throw cause;
    }
    await onChange({ [jobKey]: job.jobId, pendingSubmission: undefined });
  }
  input.onJob(job.jobId);
  try {
    if (input.stopped() && !terminal(job)) job = (await client.ai.scenarioJobs.cancel(job.jobId, 'User requested stop in OpenMontage')).job;
    const completed = await completedJob(client, job, input.onStatus);
    const artifact = completed.artifacts.find((entry) => entry.mimeType.startsWith(kind === 'image' ? 'image/' : kind === 'video' ? 'video/' : 'audio/'));
    if (!artifact) throw new Error('任务已结束，但没有返回需要的' + (kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频') + '产物。');
    const extension = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac' } as Record<string, string>)[artifact.mimeType];
    if (!extension) throw new Error('生成服务返回了当前合成器不支持的素材格式：' + artifact.mimeType);
    const relativePath = 'projects/' + input.projectId + '/assets/' + job.jobId + '.' + extension;
    await client.storage.assets.adoptArtifact({ artifactId: artifact.artifactId, relativePath, overwrite: true });
    const data = await client.storage.assets.read({ relativePath });
    const bytes = new Uint8Array(data.range.length);
    let offset = 0;
    for await (const chunk of data.body) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    if (offset !== bytes.byteLength) throw new Error('生成素材读取不完整，请继续原任务。');
    const media = { artifactId: artifact.artifactId, relativePath, bytes, mimeType: artifact.mimeType === 'audio/x-wav' ? 'audio/wav' : artifact.mimeType, ...(artifact.durationMs > 0 ? { durationSeconds: artifact.durationMs / 1000 } : {}) };
    if (kind !== 'image' && !media.durationSeconds) {
      media.durationSeconds = await measureMediaDuration(media);
    }
    await onChange({ [kind]: media });
    return media;
  } finally { input.onJob(null); }
}
