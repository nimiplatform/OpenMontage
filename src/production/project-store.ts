import type { NimiAppRuntimeClient } from '@nimiplatform/sdk/app';
import { extractNimiErrorFields } from '@nimiplatform/sdk/types';
import type { PendingRender } from './render-recovery.js';
import type { MediaRenderResult, PipelineCheckpoint, ProductionStage } from '../../src-electron/media-contract.js';
import type { SceneGeneration, SourceMedia } from './generation.js';
import type { Storyboard } from './storyboard.js';
import type { SubtitleDraft, SubtitleTrack } from './subtitles.js';

export type ProductionDecision = { at: string; models: string; voice: string; renderer: string; frame: string; scene_count: number };

export type ProductionProject = {
  pendingRender?: PendingRender;
  id: string;
  pipelineId: string;
  artifacts?: Record<string, Record<string, unknown>>;
  visualMode?: 'image' | 'video' | 'mixed';
  clipDurationSeconds?: number;
  narrationEnabled?: boolean;
  sources?: SourceMedia[];
  referenceImageId?: string;
  musicPrompt?: string;
  musicLyrics?: string;
  musicState?: SceneGeneration;
  subtitleDraft?: SubtitleDraft;
  subtitleTrack?: SubtitleTrack;
  material: string;
  duration: number;
  sceneCount?: number;
  activity?: { id: string; at: string; title: string; detail?: string }[];
  decisions?: ProductionDecision[];
  voiceId: string;
  storyboard: Storyboard | null;
  assets: SceneGeneration[];
  needsConfirmation: boolean;
  checkpoints: Record<ProductionStage, PipelineCheckpoint>;
  textTraceId?: string;
  output?: { relativePath: string; width: number; height: number; durationSeconds: number; subtitlesApplied?: boolean };
};
export function recordProductionDecision(project: ProductionProject, decision: ProductionDecision): ProductionDecision[] {
  const decisions = project.decisions || [];
  const previous = decisions.at(-1);
  const fields = ['models', 'voice', 'renderer', 'frame', 'scene_count'] as const;
  return previous && fields.every((field) => previous[field] === decision[field]) ? decisions : [...decisions, decision];
}
export type ProjectSummary = { id: string; pipelineId: string; title: string; updatedAt: string; posterPath?: string; sceneCount?: number; hasOutput?: boolean; stages?: { stage: string; status: string }[] };
export function projectTitle(project: ProductionProject): string {
  const title = project.storyboard?.title || project.artifacts?.script?.title || project.artifacts?.brief?.title || project.artifacts?.proposal_packet?.title;
  return typeof title === 'string' && title.trim() ? title : project.material.trim().split(/\r?\n/)[0]?.slice(0, 80) || '未命名制作';
}
export function summarizeProject(project: ProductionProject): ProjectSummary {
  const posterPath = project.assets.find(asset => asset.image)?.image?.relativePath ??
    project.assets.find(asset => asset.source?.mimeType.startsWith('image/'))?.source?.relativePath;
  return { id: project.id, pipelineId: project.pipelineId, title: projectTitle(project), updatedAt: new Date().toISOString(), ...(posterPath ? { posterPath } : {}), sceneCount: project.storyboard?.scenes.length || 0, hasOutput: !!project.output, stages: Object.values(project.checkpoints).map((cp) => ({ stage: cp.stage, status: cp.status })) };
}

export function newProductionProject(pipelineId = 'nimi-image-explainer'): ProductionProject {
  return {
    id: crypto.randomUUID(), pipelineId, material: '', duration: 45, voiceId: '',
    storyboard: null, assets: [], needsConfirmation: true, checkpoints: {},
    ...(pipelineId === 'talking-head' && { narrationEnabled: false }),
  };
}

export function serializeProject(project: ProductionProject) {
  return JSON.parse(JSON.stringify(project, (key, value: unknown) => key === 'bytes' ? undefined : value));
}

function notFound(error: unknown): boolean {
  const fields = extractNimiErrorFields(error);
  return fields.reasonCode === 'APP_STORAGE_ENTRY_NOT_FOUND' || fields.reasonCode === 'not-found' || fields.code === 'not-found';
}

export async function readAsset(client: NimiAppRuntimeClient, relativePath: string) {
  const result = await client.storage.assets.read({ relativePath });
  if (result.asset.sizeBytes > 128 * 1024 * 1024) throw new Error('该素材超过当前预览支持的大小。');
  const bytes = new Uint8Array(result.range.length);
  let offset = 0;
  for await (const chunk of result.body) { bytes.set(chunk, offset); offset += chunk.length; }
  if (offset !== bytes.length) throw new Error('素材读取不完整，请重试打开项目。');
  return { bytes, mimeType: result.asset.mediaType };
}

export class ProjectConflictError extends Error {
  constructor() { super('该项目已在其他位置更新。当前草稿已保留，未覆盖其他修改。'); }
}

type SavedProject = { project: ProductionProject; updatedAt: string };

// The storage service can reorder JSON object keys when returning a document.
function documentKey(value: unknown) {
  return JSON.stringify(value, (key, item) => key === 'bytes' ? undefined :
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
}

export class ProductionProjectStore {
  private writes: Promise<void> = Promise.resolve();
  private library?: ProjectSummary[];
  private readonly client: NimiAppRuntimeClient;
  private readonly isCurrent: () => boolean;
  private saved?: SavedProject;

  constructor(client: NimiAppRuntimeClient, retained?: SavedProject, isCurrent = () => true) {
    this.client = client;
    this.saved = retained;
    this.isCurrent = isCurrent;
  }

  get baseline() { return this.saved; }

  private checkCurrent() {
    if (!this.isCurrent()) throw new Error('连接已更改，已停止保存。');
  }

  private async readLibrary(): Promise<ProjectSummary[]> {
    try {
      const document = await this.client.storage.readJson('production/library.json');
      if (!Array.isArray(document.value) || document.value.some((entry) => !entry || typeof entry !== 'object' || !('id' in entry) || typeof entry.id !== 'string' || !('title' in entry) || typeof entry.title !== 'string')) {
        throw new Error('项目列表无法读取，未覆盖原有内容。');
      }
      return document.value as ProjectSummary[];
    } catch (error) { if (!notFound(error)) throw error; return []; }
  }

  private checkSummary(library: ProjectSummary[], id: string) {
    const entry = library.find(item => item.id === id);
    const saved = this.saved?.project.id === id ? this.saved : undefined;
    if (saved ? !entry || entry.updatedAt !== saved.updatedAt : entry) throw new ProjectConflictError();
  }

  async list(): Promise<ProjectSummary[]> {
    this.library = undefined;
    const library = await this.readLibrary();
    this.checkCurrent();
    if (this.saved) this.checkSummary(library, this.saved.project.id);
    this.library = library;
    return library;
  }

  // Only accept the project once its assets and output have also loaded.
  opened(project: ProductionProject) {
    this.checkCurrent();
    const summary = this.library?.find(item => item.id === project.id);
    this.saved = summary ? { project: serializeProject(project), updatedAt: summary.updatedAt } : undefined;
  }

  changed(project: ProductionProject) {
    return !this.saved || documentKey(project) !== documentKey(this.saved.project);
  }

  async load(id: string): Promise<ProductionProject> {
    const { value } = await this.client.storage.readJson('production/projects/' + id + '.json');
    const project = value as unknown as ProductionProject;
    if (!project || project.id !== id || typeof project.pipelineId !== 'string' || typeof project.material !== 'string' || !Number.isFinite(project.duration) || project.duration <= 0 || !Array.isArray(project.assets) || (project.storyboard ? project.assets.length !== project.storyboard.scenes.length || project.assets.length < 1 : project.assets.length !== 0) || !project.checkpoints || typeof project.checkpoints !== 'object') throw new Error('项目内容不完整，未覆盖原有内容。');
    if (project.pendingRender && (typeof project.pendingRender.id !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(project.pendingRender.id)
      || typeof project.pendingRender.targetRef !== 'string' || !project.pendingRender.targetRef || project.pendingRender.targetRef.length > 1024
      || typeof project.pendingRender.inputKey !== 'string' || project.pendingRender.inputKey.length > 512 * 1024
      || typeof project.pendingRender.subtitlesApplied !== 'boolean')) throw new Error('未确认的合成记录不完整，未覆盖原项目。');
    // One imported file can be used by multiple scenes and the soundtrack.
    const loaded = new Map<string, Uint8Array>();
    const restore = async (media: { relativePath: string; bytes: Uint8Array }) => {
      let bytes = loaded.get(media.relativePath);
      if (!bytes) {
        bytes = (await readAsset(this.client, media.relativePath)).bytes;
        loaded.set(media.relativePath, bytes);
      }
      media.bytes = bytes;
    };
    for (const scene of [...project.assets, project.musicState]) {
      if (!scene) continue;
      for (const kind of ['image', 'video', 'narration', 'music', 'source'] as const) {
        const media = scene[kind];
        if (media) await restore(media);
      }
    }
    for (const source of project.sources || []) await restore(source);
    return project;
  }

  save(project: ProductionProject): Promise<ProjectSummary[]> {
    if (!this.library) return Promise.reject(new Error('项目库尚未读取，已停止保存。'));
    const snapshot = serializeProject(project);
    const save = this.writes.then(async () => {
      this.checkCurrent();
      if (!this.library) throw new Error('项目库尚未读取，已停止保存。');
      if (!this.changed(snapshot)) return this.library;
      const previousProject = this.saved?.project.id === project.id ? this.saved.project : undefined;
      const library = await this.readLibrary();
      this.checkSummary(library, project.id);
      const path = 'production/projects/' + project.id + '.json';
      if (previousProject) {
        const { value } = await this.client.storage.readJson(path);
        if (documentKey(value) !== documentKey(previousProject)) throw new ProjectConflictError();
      }
      for (const previous of Object.values(previousProject?.checkpoints || {})) {
        if (previous.status !== 'in_progress' && previous.timestamp !== snapshot.checkpoints[previous.stage]?.timestamp) {
          const stamp = previous.timestamp.replace(/[^A-Za-z0-9]/g, '');
          this.checkCurrent();
          await this.client.storage.writeJson('production/history/' + project.id + '/checkpoint_' + previous.stage + '_' + stamp + '.json', JSON.parse(JSON.stringify(previous)));
        }
      }
      this.checkCurrent();
      await this.client.storage.writeJson(path, snapshot);
      const summary = summarizeProject(project);
      const latest = await this.readLibrary();
      this.checkSummary(latest, project.id);
      const next = [summary, ...latest.filter((entry) => entry.id !== project.id)];
      this.checkCurrent();
      await this.client.storage.writeJson('production/library.json', next);
      this.checkCurrent();
      this.saved = { project: snapshot, updatedAt: summary.updatedAt };
      this.library = next;
      return next;
    });
    this.writes = save.then(() => undefined, () => undefined);
    return save;
  }

  async saveVideo(project: ProductionProject, video: MediaRenderResult, subtitlesApplied = false, renderId: string = crypto.randomUUID()): Promise<ProductionProject['output']> {
    if (!/^[a-zA-Z0-9-]{8,80}$/.test(renderId)) throw new Error('合成编号无效。');
    const relativePath = 'projects/' + project.id + '/renders/' + renderId + '.mp4';
    try { await this.client.storage.assets.write({ relativePath, body: video.bytes, mediaType: 'video/mp4' }); }
    catch (cause) {
      const fields = extractNimiErrorFields(cause);
      if (fields.reasonCode !== 'APP_STORAGE_ENTRY_ALREADY_EXISTS' && fields.reasonCode !== 'already-exists' && fields.code !== 'already-exists') throw cause;
      const existing = await this.client.storage.assets.stat(relativePath);
      const digest = 'sha256:' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(video.bytes).buffer)), byte => byte.toString(16).padStart(2, '0')).join('');
      if (existing.sha256 !== digest || existing.sizeBytes !== video.bytes.byteLength || existing.mediaType !== 'video/mp4') throw new Error('原合成文件与本次结果不一致，未覆盖。');
    }
    return { relativePath, width: video.width, height: video.height, durationSeconds: video.durationSeconds, subtitlesApplied };
  }

  async readVideo(output: NonNullable<ProductionProject['output']>): Promise<MediaRenderResult> {
    return { ...output, bytes: (await readAsset(this.client, output.relativePath)).bytes, mimeType: 'video/mp4' };
  }
}
