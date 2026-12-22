import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getNimiShell, type NimiShellEvents } from '@nimiplatform/app-shell';
import type { MediaRenderResult, MediaSceneInput, PipelineCheckpoint, PipelineDefinition, ProductionStage } from '../../src-electron/media-contract.js';
import { useMontagePlatform } from './platform.js';
import { renderInputKey, MediaOperationStateError } from './render-recovery.js';
import {
  approvedSelection, assertConfiguration, sameRevision, OPENMONTAGE_AI_SLOTS, replaceSlotConfigs, type OpenMontageSlotId, CAPABILITY_SLOT_IDS, ConfigurationChangedError, createSlotConfigRefresh,
  confirmNarrationVoice, narrationVoice, generateSceneMedia, measureMediaDuration, musicRequest, parseSlotRevisions, pendingMediaCapabilities,
  planningError, readAllSlotConfigs, type GeneratedMedia, type OpenMontageAIConfig, type SceneGeneration,
  type SourceMedia, type SourceTranscription,
} from './generation.js';
import { transcribeSource } from './transcription.js';
import {
  talkingHeadBrief, talkingHeadCaptions, talkingHeadEdit, talkingHeadRecording, talkingHeadScenePlan, talkingHeadScript,
} from './talking-head.js';
import { narrationCues, validateCues, type SubtitleDraft, type SubtitleTrack } from './subtitles.js';
import { parseStoryboard, storyboardFromScript, storyboardMessages, type StoryScene } from './storyboard.js';
import { newProductionProject, ProductionProjectStore, ProjectConflictError, recordProductionDecision, projectTitle, type ProductionProject, type ProjectSummary } from './project-store.js';
import { approveFinalReview, assetManifest, renderReport, reviewForRender, scenePlanArtifact } from './pipeline.js';
import { approveProposalPacket, nextPipelineStage, parseStageArtifacts, stageMessages, stageNames, storyboardFromArtifacts } from './pipeline-workflow.js';
import { retainSceneAssets } from './scene-revision.js';

type BusyStep = 'planning' | 'assets' | 'rendering' | null;
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function useMediaUrl(media: { bytes: Uint8Array; mimeType: string } | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!media) { setUrl(null); return; }
    const value = URL.createObjectURL(new Blob([new Uint8Array(media.bytes).buffer], { type: media.mimeType }));
    setUrl(value);
    return () => URL.revokeObjectURL(value);
  }, [media]);
  return url;
}

function mediaInput(image: { bytes: Uint8Array; mimeType: string }, narration?: GeneratedMedia, durationSeconds?: number): MediaSceneInput {
  if (!['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm'].includes(image.mimeType)) throw new Error('当前合成器不支持这张图片的格式：' + image.mimeType);
  if (narration && !['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/flac'].includes(narration.mimeType)) throw new Error('当前合成器不支持这段旁白的格式：' + narration.mimeType);
  return { visual: image.bytes, visualMimeType: image.mimeType as MediaSceneInput['visualMimeType'], ...(narration ? { narration: narration.bytes, narrationMimeType: narration.mimeType as MediaSceneInput['narrationMimeType'] } : {}), ...(durationSeconds ? { durationSeconds } : {}) };
}

export function useProductionController() {
  const {kind,client,media,connected,scope}=useMontagePlatform();
  const latestRuntimeRef = useRef({ client, media });
  useLayoutEffect(() => {
    latestRuntimeRef.current = { client, media };
  }, [client, media]);
  const [project, setProject] = useState(newProductionProject);
  const projectRef = useRef(project);
  const projectOpened = useRef(false);
  const saved = useRef<ProductionProjectStore['baseline']>(undefined);
  const clean = useRef(project);
  const activeRepository = useRef<ProductionProjectStore | null>(null);
  const [reload, setReload] = useState(0);
  const repository = useMemo(() => {
    const store: ProductionProjectStore = new ProductionProjectStore(client, saved.current,
      () => activeRepository.current === store && !scope.signal.aborted);
    return store;
  }, [client, scope, connected, reload]);
  const [loadedRepository, setLoadedRepository] = useState<ProductionProjectStore>();
  const [conflict, setConflict] = useState(false);
  const loaded = connected && loadedRepository === repository && !conflict;
  useLayoutEffect(() => {
    activeRepository.current = repository;
    return () => { activeRepository.current = null; };
  }, [repository]);
  const [pipelines, setPipelines] = useState<PipelineDefinition[]>([]);
  const [pipelineError, setPipelineError] = useState('');
  const [workingStage, setWorkingStage] = useState<string | null>(null);
  const pipeline = pipelines.find((item) => item.id === project.pipelineId);
  const originalWorkflow = project.pipelineId !== 'nimi-image-explainer';
  const talkingHead = project.pipelineId === 'talking-head';
  const [library, setLibrary] = useState<ProjectSummary[]>([]);
  const [saveStatus, setSaveStatus] = useState('正在读取项目');
  const [saveError, setSaveError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [voices, setVoices] = useState<readonly { voiceId: string; name: string }[]>([]);
  const [voiceError, setVoiceError] = useState('');
  const [voicesLoaded, setVoicesLoaded] = useState(false);
  const [displayedConfig, setDisplayedConfig] = useState<OpenMontageAIConfig | null>(null);
  const { material, duration, storyboard, assets } = project;
  const plannedScenes = (project.artifacts?.scene_plan?.scenes || []) as { required_assets?: Record<string, unknown>[] }[];
  const plannedMusic = plannedScenes.flatMap(scene => scene.required_assets || []).filter(asset => asset.type === 'music');
  const musicAsset = plannedMusic[0];
  const musicPrompt = project.musicPrompt?.trim() || String(musicAsset?.description || '');
  const generateMusic = !!musicPrompt && !musicAsset?.source_asset_id && !project.musicState?.music && !project.musicState?.musicJobId;
  const required = pendingMediaCapabilities(storyboard?.scenes || [], assets, project.narrationEnabled !== false, generateMusic);
  const approved = parseSlotRevisions(project.checkpoints.scene_plan?.metadata?.ai_config_revision);
  const needsConfirmation = project.needsConfirmation || required.some(cap => {
    const slotId = CAPABILITY_SLOT_IDS[cap]!;
    return !sameRevision(approved?.[slotId], displayedConfig?.slotRevisions[slotId]);
  });
  const [busy, setBusy] = useState<BusyStep>(null);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [video, setVideo] = useState<MediaRenderResult>();
  const videoUrl = useMediaUrl(video);
  const stopRequested = useRef(false);
  const uploadController = useRef<AbortController | null>(null);
  const currentJob = useRef<string | null>(null);
  const currentRender = useRef<string | null>(null);
  const textCancel = useRef<(() => Promise<void>) | null>(null);
  const completeAssets = assets.length > 0 && assets.length === storyboard?.scenes.length && assets.every((scene, index) => (scene.source || (storyboard?.scenes[index]?.visualKind === 'video' ? scene.video : scene.image)) && (project.narrationEnabled === false || !storyboard?.scenes[index]?.narration.trim() || scene.narration));
  const missingSlots = required.filter(capability =>
    !displayedConfig?.effectiveSelections.some(item => item.capabilityContract === capability && item.state === 'ready'),
  ).map(capability => CAPABILITY_SLOT_IDS[capability]);
  const mediaModelsReady = missingSlots.length === 0;
  const openModel = (slotId: OpenMontageSlotId) => getNimiShell()?.openCenter({ section: 'models', slotId });
  const selectedVoice = voicesLoaded ? narrationVoice(voices, project.voiceId) : undefined;
  const unavailableVoice = voicesLoaded && !!project.voiceId && selectedVoice === undefined;
  const voiceReady = !required.includes('audio.synthesize') || selectedVoice !== undefined;

  const updateProject = useCallback((change: Partial<ProductionProject>) => {
    if (activeRepository.current !== repository) return projectRef.current;
    const next = { ...projectRef.current, ...change };
    projectRef.current = next; setProject(next); return next;
  }, [repository]);

  const recordActivity = (title: string, detail?: string) => {
    updateProject({ activity: [...(projectRef.current.activity || []), { id: crypto.randomUUID(), at: new Date().toISOString(), title, ...(detail ? { detail } : {}) }] });
  };

  const saveProject = useCallback(async (value = projectRef.current) => {
    if (activeRepository.current !== repository || !connected) throw new Error('连接已更改，已停止保存。');
    if (value === clean.current) return;
    setSaveStatus('正在保存'); setSaveError('');
    try {
      const projects = await repository.save(value);
      if (activeRepository.current !== repository) throw new Error('连接已更改，已停止保存。');
      saved.current = repository.baseline;
      clean.current = value;
      setSaveStatus('已保存');
      setLibrary(projects);
    } catch (cause) {
      if (activeRepository.current === repository) {
        if (cause instanceof ProjectConflictError) setConflict(true);
        setSaveStatus('保存失败'); setSaveError(errorMessage(cause));
      }
      throw cause;
    }
  }, [repository, connected]);

  const refreshVoices = useMemo(() => createSlotConfigRefresh(async slots => {
    if (activeRepository.current !== repository) return;
    const narration = slots.includes('narration');
    if (narration) { setVoicesLoaded(false); setVoices([]); setVoiceError(''); }
    setDisplayedConfig(current => replaceSlotConfigs(current, slots));
    try {
      const snapshot = await readAllSlotConfigs(client, slots);
      if (activeRepository.current !== repository) return;
      setDisplayedConfig(current => replaceSlotConfigs(current, slots, snapshot));
      if (!narration || !snapshot.effectiveSelections.some(item => item.capabilityContract === 'audio.synthesize' && item.state === 'ready')) return;
      const result = await client.aiConfig.listOptions({ kind: 'preset-voices', slotId: 'narration' });
      if (activeRepository.current !== repository) return;
      if (result.kind !== 'preset-voices') throw new Error('音色列表格式不正确。');
      setVoices(result.options); setVoicesLoaded(true);
    } catch (cause) { if (narration && activeRepository.current === repository) setVoiceError(errorMessage(cause)); }
  }), [client, repository]);

  const refreshPipeline = useCallback(async () => {
    setPipelineError('');
    try {
      const context=await media.pipelineContext({});
      if(context.type!=='catalog')throw new Error('PC 制作工具没有返回管线目录。');
      setPipelines(context.pipelines);
    } catch(cause){setPipelineError(errorMessage(cause));}
  },[media]);

  useEffect(() => {
    if (!connected) return;
    let disposed = false;
    void (async () => {
      const projects = await repository.list();
      if (disposed || activeRepository.current !== repository) return;
      setLibrary(projects);
      setLoadError('');
      const recent = projects[0];
      if (!projectOpened.current && recent?.stages?.some(item => item.stage === 'compose' && item.status === 'in_progress')) {
        // Only an interrupted render needs an immediate recovery action.
        try {
          const pending = await repository.load(recent.id);
          if (!disposed && activeRepository.current === repository && pending.pendingRender) {
            repository.opened(pending);
            saved.current = repository.baseline;
            clean.current = projectRef.current = pending;
            projectOpened.current = true;
            setProject(pending);
          }
        } catch (cause) {
          if (!disposed) setError('无法恢复上次合成：' + errorMessage(cause));
        }
      }
      if (!disposed && activeRepository.current === repository) {
        setLoadedRepository(repository);
        setSaveStatus(projectOpened.current ? '项目已打开' : '已读取项目库');
      }
    })().catch(cause => {
      if (!disposed && activeRepository.current === repository) {
        if (cause instanceof ProjectConflictError) setConflict(true);
        setLoadError('无法读取项目库：' + errorMessage(cause)); setSaveStatus('读取失败');
      }
    });
    void refreshVoices();
    void refreshPipeline();
    const shell = getNimiShell();
    const onSlotChange = (event: NimiShellEvents['nimi:slot-change']) => {
      const slotId = OPENMONTAGE_AI_SLOTS.find(slot => slot === event.detail.slotId);
      if (!disposed && slotId) void refreshVoices(slotId);
    };
    shell?.addEventListener('nimi:slot-change', onSlotChange);
    return () => {
      disposed = true;
      shell?.removeEventListener('nimi:slot-change', onSlotChange);
    };
  }, [repository, connected, refreshPipeline, refreshVoices, updateProject]);

  useEffect(() => {
    if (!projectOpened.current || project === clean.current || !loaded || busy || !connected) return;
    const timer = setTimeout(() => { void saveProject().catch(() => undefined); }, 350);
    return () => clearTimeout(timer);
  }, [project, loaded, busy, connected, saveProject]);

  const updateAssets = useCallback((index: number, change: Partial<SceneGeneration>) => {
    return updateProject({ assets: projectRef.current.assets.map((scene, sceneIndex) => sceneIndex === index ? { ...scene, ...change } : scene) });
  }, [updateProject]);

  const checkpoint = async (stage: ProductionStage, status: PipelineCheckpoint['status'], artifacts: Record<string, unknown>, humanApproved = false, detail?: string) => {
    const current = projectRef.current;
    if (!media?.checkpoint) throw new Error('阶段检查接口尚未加载，请从 Nimi 重开 OpenMontage。');
    const metadata = stage === 'scene_plan' && status === 'completed' && displayedConfig ? { ai_config_revision: displayedConfig.revision } : status === 'failed' && stopRequested.current ? { scheduling_stopped_by_user: true } : undefined;
    const result = await media.checkpoint({ pipelineId: current.pipelineId, projectId: current.id, title: projectTitle(current), stage, status, artifacts, humanApproved, checkpoints: current.checkpoints, ...(metadata ? { metadata } : {}), ...(detail ? { error: detail } : {}) });
    recordActivity((({ scene_plan: '方案与剧本', assets: '素材', compose: '合成' } as Record<string, string>)[stage] || stage) + ' · ' + ({ completed: humanApproved ? '已确认' : '完成', awaiting_human: '等待审阅', in_progress: '开始', failed: stopRequested.current ? '已暂停' : '失败' })[status], detail);
    if (stage === 'scene_plan' && status === 'completed') {
      updateProject({ decisions: recordProductionDecision(projectRef.current, { at: result.timestamp, models: modelSummary, voice: current.voiceId, renderer: 'Remotion', frame: '1280 × 720', scene_count: current.storyboard!.scenes.length }) });
    }
    await saveProject(updateProject({ checkpoints: { ...projectRef.current.checkpoints, [stage]: result } }));
  };
  const recordFailure = async (stage: ProductionStage, cause: unknown) => {
    if (activeRepository.current !== repository) return false;
    const existing = projectRef.current.checkpoints[stage];
    if (existing?.status !== 'in_progress') return existing?.status === 'failed';
    try { await checkpoint(stage, 'failed', existing.artifacts, false, errorMessage(cause)); return true; }
    catch (saveCause) { setSaveError('阶段状态未保存：' + errorMessage(saveCause)); return false; }
  };

  useEffect(() => () => {
    uploadController.current?.abort();
    stopRequested.current = true;
    void textCancel.current?.();
    const { client: activeClient, media: activeMedia } = latestRuntimeRef.current;
    if (currentJob.current) void activeClient.ai.scenarioJobs.cancel(currentJob.current, 'OpenMontage window closed').catch(() => undefined);
    if (currentRender.current) void activeMedia?.cancel(currentRender.current, projectRef.current.pendingRender?.targetRef).catch(() => undefined);
  }, []);

  const splitScript = async () => {
    try {
      const plan = storyboardFromScript(material);
      setBusy('planning');
      setError(null);
      const next = updateProject({
        storyboard: plan, assets: plan.scenes.map(() => ({})), sceneCount: plan.scenes.length,
        needsConfirmation: true, checkpoints: {}, textTraceId: undefined, output: undefined,
      });
      await saveProject(next);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally { setBusy(null); }
  };
  const prepare = async () => {
    if (originalWorkflow) return pipeline ? runOriginalStage(pipeline.stages[0]!.name) : false;
    setError(null); setBusy('planning'); setProgress('正在根据材料准备剧本与分镜'); stopRequested.current = false;
    try {
      await assertConfiguration(client, { main: displayedConfig?.slotRevisions.main }, 'text.generate');
      await saveProject(updateProject({ checkpoints: {}, needsConfirmation: true }));
      await checkpoint('scene_plan', 'in_progress', {});
      if (stopRequested.current) throw new Error('已停止准备方案。');
      const stream = await client.ai.text.streamTurn({ messages: storyboardMessages(material, duration, project.sceneCount), maxTokens: Math.max(3000, (project.sceneCount || 8) * 500), selection: approvedSelection('main', displayedConfig?.slotRevisions.main) });
      textCancel.current = () => stream.cancel();
      let output = ''; let completed = false; let traceId = '';
      try {
        if (stopRequested.current) { await stream.cancel(); throw new Error('已请求停止文字生成。'); }
        for await (const event of stream) {
          if (event.type === 'delta') output += event.text;
          else if (event.type === 'completed') { completed = event.finishReason === 'stop'; traceId = event.traceId; }
          else if (event.type === 'failed') throw planningError(event);
        }
      } finally { textCancel.current = null; await stream.cancel(); }
      if (stopRequested.current) throw new Error('方案准备已停止，当前草稿未被替换。');
      if (!completed) throw new Error('文字服务没有确认完成，当前草稿未被替换。');
      const plan = parseStoryboard(output);
      const next = updateProject({ storyboard: plan, assets: plan.scenes.map(() => ({})), needsConfirmation: true, output: undefined, textTraceId: traceId });
      await checkpoint('scene_plan', 'awaiting_human', { scene_plan: scenePlanArtifact(next) }); setVideo(undefined);
      return true;
    } catch (cause) { setError(errorMessage(cause)); await recordFailure('scene_plan', cause); return false; }
    finally { setBusy(null); setProgress(''); }
  };

  const generateAssets = async () => {
    if (!storyboard) return;
    setError(null); setBusy('assets'); stopRequested.current = false;
    let operation = '素材准备';
    try {
      const plan = parseStoryboard(JSON.stringify(storyboard));
      const revisions = displayedConfig?.slotRevisions || {};
      await assertConfiguration(client, revisions, required);
      const voiceRef = await confirmNarrationVoice(client, required, projectRef.current.voiceId);
      if (stopRequested.current) throw new Error('已停止继续生成。');
      await checkpoint('scene_plan', 'completed', { scene_plan: scenePlanArtifact(projectRef.current) }, true);
      await checkpoint('assets', 'in_progress', {});
      await saveProject(updateProject({ needsConfirmation: false }));
      for (const [index, scene] of plan.scenes.entries()) {
        for (const kind of ['image', 'narration'] as const) {
          if (stopRequested.current) throw new Error('已停止后续生成。已完成素材会保留。');
          operation = '场景 ' + (index + 1) + ' · ' + (kind === 'image' ? '生成配图' : '生成旁白');
          setProgress(operation);
          await generateSceneMedia({ client, scene, kind, existing: projectRef.current.assets[index], approvedRevision: revisions[kind],
            projectId: projectRef.current.id, voiceRef,
            stopped: () => stopRequested.current,
            onChange: async (change) => {
              if (change.imageJobId || change.narrationJobId) recordActivity('场景 ' + (index + 1) + ' · 任务已登记', change.imageJobId || change.narrationJobId);
              if (change.image || change.narration) recordActivity('场景 ' + (index + 1) + ' · ' + (change.image ? '配图' : '旁白') + '已收存');
              await saveProject(updateAssets(index, change));
            },
            onJob: (jobId) => { currentJob.current = jobId; },
            onStatus: (status) => { if (status === 'canceled') setProgress('Nimi 已确认取消当前任务'); },
          });
        }
      }
      await checkpoint('assets', 'awaiting_human', { asset_manifest: assetManifest(projectRef.current) });
    } catch (cause) {
      if (cause instanceof ConfigurationChangedError) { updateProject({ needsConfirmation: true }); await refreshVoices(); }
      const detail = operation + '：' + errorMessage(cause);
      setError(detail); await recordFailure('assets', new Error(detail));
    } finally { setBusy(null); setProgress(''); currentJob.current = null; }
  };

  const clearPendingRender = async () => {
    const pending = projectRef.current.pendingRender;
    if (!pending) return;
    await saveProject({...projectRef.current,pendingRender:undefined});
    updateProject({pendingRender:undefined});
    // Only acknowledged App storage allows the temporary copies to be released.
    void media.releaseRender?.(pending.id,pending.targetRef).catch(()=>undefined);
  };
  const finishRender = async (result: MediaRenderResult, renderId: string, subtitlesApplied: boolean) => {
    const current = projectRef.current;
    if (!(result.bytes instanceof Uint8Array) || !result.bytes.byteLength || !Number.isFinite(result.durationSeconds) || result.durationSeconds <= 0) {
      throw new Error('合成结果不完整，未记录完成状态。');
    }
    if (current.pendingRender && current.pendingRender.inputKey !== renderInputKey(current)) throw new Error('制作输入已改变，原合成不能覆盖当前项目。请先结束这次等待，再明确创建新合成。');
    if (talkingHead && !result.hasAudio) throw new Error('成片没有保留原声，请检查原视频的音轨。');
    if (activeRepository.current !== repository) throw new Error('连接已更改，请重新读取原合成结果。');
    setVideo(result);
    const output = await repository.saveVideo(current, result, subtitlesApplied, renderId);
    await saveProject(updateProject({ output }));
    if (originalWorkflow) {
      const finalReview = reviewForRender(result, output!);
      await workflowCheckpoint('compose', { render_report: renderReport(result, output!), final_review: finalReview }, 'awaiting_human');
    } else await checkpoint('compose', 'completed', { render_report: renderReport(result, output!) });
    await clearPendingRender();
  };
  const recoverRender = async () => {
    const pending = projectRef.current.pendingRender;
    if (!pending || busy || !media.readRenderResult) return;
    setError(null); setBusy('rendering'); setProgress('正在读取原合成结果，不会重新执行制作'); currentRender.current = pending.id;
    try {
      if (pending.inputKey !== renderInputKey(projectRef.current)) throw new Error('制作输入已改变，原合成不能覆盖当前项目。请先结束这次等待。');
      const result = await media.readRenderResult(pending.id, pending.targetRef);
      await finishRender(result, pending.id, pending.subtitlesApplied);
    } catch (cause) {
      setError(errorMessage(cause));
      if (cause instanceof MediaOperationStateError && cause.mediaState === 'failed') {
        if (await recordFailure('compose', cause)) await clearPendingRender().catch(error => setSaveError(errorMessage(error)));
      }
    } finally { currentRender.current = null; setBusy(null); setProgress(''); }
  };
  const abandonRender = async () => {
    const pending = projectRef.current.pendingRender;
    if (!pending || busy) return;
    setBusy('rendering'); setError(null);
    try {
      await checkpoint('compose', 'failed', projectRef.current.checkpoints.compose?.artifacts || {}, false, '用户结束等待；原 PC 合成结果未确认。');
      recordActivity('结束等待原合成（未自动重做）', pending.id);
      await saveProject(updateProject({ pendingRender: undefined }));
    } catch(cause) { setError(errorMessage(cause)); }
    finally { setBusy(null); }
  };
  const render = async () => {
    if (projectRef.current.pendingRender) { setError('请先读取原合成结果或明确结束这次等待。'); return false; }
    setError(null); setBusy('rendering'); setWorkingStage('compose'); setProgress(kind === 'desktop' ? '正在本地混音与合成视频' : '正在向电脑传送素材并等待合成结果'); stopRequested.current = false;
    try {
      if (!media) throw new Error('媒体接口尚未加载，请从 Nimi 重新启动 OpenMontage。');
      const availability = await media.inspect();
      if (!availability.available) throw new Error('本地媒体工具尚未就绪：' + availability.missing.join('、'));
      if (projectRef.current.checkpoints.scene_plan?.status !== 'completed') throw new Error('请先确认当前制作方案，再批准素材合成。');
      if (projectRef.current.checkpoints.assets?.status !== 'completed') await checkpoint('assets', 'completed', { asset_manifest: assetManifest(projectRef.current) }, true);
      await checkpoint('compose', 'in_progress', {});
      await saveProject();
      if (stopRequested.current) throw new Error('已停止合成，未启动媒体工作进程。');
      const scenes = projectRef.current.assets.map((scene) => {
        const visual = scene.source || scene.video || scene.image;
        if (!visual) throw new Error('请先生成并检查全部场景素材。');
        const index = projectRef.current.assets.indexOf(scene);
        const sceneId = projectRef.current.storyboard?.scenes[index]?.id || 'scene-' + (index + 1);
        return { ...mediaInput(visual, projectRef.current.narrationEnabled === false ? undefined : scene.narration, originalWorkflow ? projectRef.current.storyboard?.scenes[index]?.durationSeconds : undefined), visualAssetId: sceneId + '-visual', narrationAssetId: sceneId + '-narration' };
      });
      const renderId = crypto.randomUUID(); currentRender.current = renderId;
      const music = projectRef.current.musicState?.source || projectRef.current.musicState?.music;
      const subtitleConfig = projectRef.current.artifacts?.edit_decisions?.subtitles as { enabled?: boolean } | undefined;
      const subtitles = projectRef.current.subtitleTrack && (!originalWorkflow || subtitleConfig?.enabled === true) ? projectRef.current.subtitleTrack : undefined;
      const inputKey = renderInputKey(projectRef.current);
      const result = await media.render({ renderId, scenes, ...(originalWorkflow ? { editDecisions: projectRef.current.artifacts?.edit_decisions } : {}), ...(music ? { music: { bytes: music.bytes, mimeType: music.mimeType } } : {}), ...(subtitles ? { subtitles: { cues: subtitles.cues, fontSize: subtitles.fontSize, position: subtitles.position } } : {}) }, media.readRenderResult ? async targetRef => {
        await saveProject(updateProject({pendingRender:{id:renderId,targetRef,inputKey,subtitlesApplied:!!subtitles}}));
      } : undefined, kind === 'desktop' ? undefined : () => setProgress('电脑已接收合成，等待原任务结果'));
      if (stopRequested.current) {
        if (!projectRef.current.pendingRender) throw new Error('已停止合成。');
        return false;
      }
      await finishRender(result, renderId, !!subtitles);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      const failed = cause instanceof MediaOperationStateError && cause.mediaState === 'failed';
      if (!projectRef.current.pendingRender || failed) {
        const recorded = await recordFailure('compose', cause);
        if (failed && recorded) await clearPendingRender().catch(error => setSaveError(errorMessage(error)));
      }
      return false;
    }
    finally { currentRender.current = null; setBusy(null); setWorkingStage(null); setProgress(''); }
  };

  const stop = async () => {
    uploadController.current?.abort();
    stopRequested.current = true; setProgress('正在请求停止；等待当前任务的实际结果');
    try {
      await textCancel.current?.();
      if (currentJob.current) await client.ai.scenarioJobs.cancel(currentJob.current, 'User requested stop in OpenMontage');
      if (currentRender.current) await media?.cancel(currentRender.current, projectRef.current.pendingRender?.targetRef);
    } catch (cause) { setError('停止请求未确认：' + errorMessage(cause)); }
  };

  const editScene = (index: number, field: keyof StoryScene, value: string) => {
    const current = projectRef.current.storyboard;
    if (Object.keys(projectRef.current.checkpoints).length) recordActivity('修订场景 ' + (index + 1), '请重新确认分镜，未改动的素材会保留。');
    updateProject({ storyboard: current ? { ...current, scenes: current.scenes.map((scene, sceneIndex) => sceneIndex === index ? { ...scene, [field]: value } : scene) } : null, output: undefined, needsConfirmation: true, checkpoints: {} });
    if (field === 'narration') updateAssets(index, { narration: undefined, narrationJobId: undefined, ...(projectRef.current.assets[index].pendingSubmission === 'narration' ? { pendingSubmission: undefined } : {}) });
    if (field === 'imagePrompt') updateAssets(index, { image: undefined, imageJobId: undefined, ...(projectRef.current.assets[index].pendingSubmission === 'image' ? { pendingSubmission: undefined } : {}) });
    setVideo(undefined);
  };
  const regenerate = async (index: number, kind: 'image' | 'narration') => {
    const scene = projectRef.current.assets[index];
    try {
      if (scene.pendingSubmission) throw new Error('上次提交结果仍不确定。请先在 Nimi 核对任务，确认前无法再次提交。');
      const key = kind === 'image' ? 'imageJobId' : 'narrationJobId';
      if (scene[key] && !scene[kind]) {
        const { job } = await client.ai.scenarioJobs.get(scene[key]!);
        if (!['completed', 'failed', 'canceled', 'timeout'].includes(job.status)) throw new Error('原任务仍在运行，请先继续该任务；运行时可请求停止。');
      }
      recordActivity('重新准备场景 ' + (index + 1) + ' · ' + (kind === 'image' ? '配图' : '旁白'));
      updateAssets(index, { [kind]: undefined, [key]: undefined });
      updateProject({ needsConfirmation: true, output: undefined, checkpoints: {} }); setVideo(undefined); setError(null);
    } catch (cause) { setError(errorMessage(cause)); }
  };
  const openProject = async (id: string, pipelineId = 'nimi-image-explainer') => {
    if (!loaded) return false;
    setError(null); setLoadedRepository(undefined);
    try {
      if (projectOpened.current) await saveProject();
      const selected = id ? await repository.load(id) : newProductionProject(pipelineId);
      const output = selected.output ? await repository.readVideo(selected.output) : undefined;
      if (activeRepository.current !== repository) return false;
      repository.opened(selected);
      saved.current = repository.baseline;
      projectOpened.current = true;
      clean.current = projectRef.current = selected; setProject(selected);
      setVideo(output);
      const failed = Object.values(selected.checkpoints).find(item => item.status === 'failed');
      if (failed?.error) setError('上次制作未完成：' + failed.error);
      setLoadedRepository(repository); setSaveStatus(id ? '项目已打开' : '新项目');
      return true;
    } catch (cause) {
      if (activeRepository.current === repository) {
        setError('无法打开项目：' + errorMessage(cause)); setLoadedRepository(repository);
      }
      return false;
    }
  };
  const reloadLibrary = () => {
    if (conflict) {
      projectOpened.current = false;
      clean.current = projectRef.current = newProductionProject();
      saved.current = undefined;
      setProject(projectRef.current); setVideo(undefined); setConflict(false);
    }
    setLoadError(''); setError(null); setSaveError(''); setReload(value => value + 1);
  };
  const chooseVoice = (voiceId: string) => {
    recordActivity('选择旁白音色', voiceId || '模型默认音色');
    if (unavailableVoice) {
      // Changing the choice for future narration must retain earlier results and job IDs.
      updateProject({ voiceId, needsConfirmation: true });
      return;
    }
    updateProject({ voiceId, needsConfirmation: true, output: undefined, checkpoints: {}, assets: projectRef.current.assets.map((scene) => ({ ...scene, narration: undefined, narrationJobId: undefined, ...(scene.pendingSubmission === 'narration' ? { pendingSubmission: undefined } : {}) })) });
    setVideo(undefined);
  };
  const modelSummary = talkingHead ? '原始画面和原声 · 使用已转写的时间轴' : [
    ...(originalWorkflow || !storyboard ? [['text.generate', '文字']] : []), ['image.generate', '配图'],
    ...(project.narrationEnabled === false ? [] : [['audio.synthesize', '旁白']]),
    ...(originalWorkflow && project.visualMode !== 'image' ? [['video.generate', '视频']] : []),
    ...(generateMusic ? [['music.generate', '音乐']] : []),
  ].map(([capability, label]) => {
    const selection = displayedConfig?.effectiveSelections.find((entry) => entry.capabilityContract === capability);
    const resource = selection?.resource;
    const model = resource?.oneofKind === 'cloud' ? resource.cloud.target.label :
      resource?.oneofKind === 'local' ? resource.local.label :
      resource?.oneofKind === 'external' ? resource.external.target.displayName : null;
    if (!model) return label + '：未选择';
    return label + '：' + model + (selection?.state === 'ready' ? '' : '（未就绪）');
  }).join(' · ');


  const workflowCheckpoint = async (stage: string, artifacts: Record<string, Record<string, unknown>>, status: PipelineCheckpoint['status'], approved = false) => {
    await checkpoint(stage, status, artifacts, approved);
    await saveProject(updateProject({ artifacts: { ...projectRef.current.artifacts, ...artifacts } }));
  };

  const discardFollowingStages = (stage: string) => {
    if (!pipeline) return;
    const index = pipeline.stages.findIndex((entry) => entry.name === stage);
    const following = pipeline.stages.slice(index + 1);
    const staleArtifacts = new Set(following.flatMap((entry) => entry.produces));
    updateProject({
      checkpoints: Object.fromEntries(Object.entries(projectRef.current.checkpoints).filter(([name]) => pipeline.stages.findIndex((entry) => entry.name === name) < index)),
      artifacts: Object.fromEntries(Object.entries(projectRef.current.artifacts || {}).filter(([name]) => !staleArtifacts.has(name))),
      ...(following.some((entry) => entry.name === 'scene_plan') ? { storyboard: null, assets: [] } : {}),
      ...(index <= pipeline.stages.findIndex((entry) => entry.name === 'scene_plan') ? { needsConfirmation: true } : {}),
      ...(talkingHead && following.some(entry => entry.name === 'assets') ? { subtitleTrack: undefined, subtitleDraft: undefined } : {}),
      ...(stage !== 'publish' ? { output: undefined } : {}),
    });
    if (stage !== 'publish') setVideo(undefined);
  };

  const saveSubtitleTrack = async (draft: SubtitleDraft, duration?: number): Promise<SubtitleTrack> => {
    if (!Number.isInteger(draft.fontSize) || draft.fontSize < 12 || draft.fontSize > 96) {
      throw new Error('字幕字号应为 12–96 的整数。');
    }
    const cues = validateCues(draft.cues, duration);
    const files = await media.exportSubtitles({ cues });
    const base = 'projects/' + projectRef.current.id + '/subtitles/' + crypto.randomUUID();
    const srtPath = base + '.srt';
    const vttPath = base + '.vtt';
    await client.storage.assets.write({ relativePath: srtPath, body: new TextEncoder().encode(files.srt), mediaType: 'application/x-subrip' });
    await client.storage.assets.write({ relativePath: vttPath, body: new TextEncoder().encode(files.vtt), mediaType: 'text/vtt' });
    return { ...draft, cues, srtPath, vttPath };
  };

  const prepareRecordingStage = async (stage: string) => {
    const current = projectRef.current;
    switch (stage) {
      case 'idea':
        await workflowCheckpoint(stage, talkingHeadBrief(current), 'awaiting_human');
        break;
      case 'script':
        await workflowCheckpoint(stage, { script: talkingHeadScript(current) }, 'awaiting_human');
        break;
      case 'scene_plan': {
        const scene_plan = talkingHeadScenePlan(current);
        const storyboard = storyboardFromArtifacts({ ...current.artifacts, scene_plan }, projectTitle(current));
        updateProject({ storyboard, assets: [{}], needsConfirmation: true });
        await workflowCheckpoint(stage, { scene_plan }, 'awaiting_human');
        break;
      }
      case 'assets': {
        const draft = talkingHeadCaptions(current, talkingHeadEdit(current));
        const track = await saveSubtitleTrack(draft);
        const { source } = talkingHeadRecording(current);
        updateProject({ assets: [{ source }], subtitleDraft: draft, subtitleTrack: track });
        await workflowCheckpoint(stage, { asset_manifest: assetManifest(projectRef.current) }, 'awaiting_human');
        break;
      }
      case 'edit':
        await workflowCheckpoint(stage, { edit_decisions: talkingHeadEdit(current) }, 'awaiting_human');
        break;
    }
  };

  const runOriginalStage = async (stage: string) => {
    if (!pipeline || busy) return;
    const index = pipeline.stages.findIndex((item) => item.name === stage);
    const definition = pipeline.stages[index];
    if (!definition) return;
    setError(null); stopRequested.current = false; setWorkingStage(stage); setBusy('planning');
    try {
      for (const previous of pipeline.stages.slice(0, index)) if (projectRef.current.checkpoints[previous.name]?.status !== 'completed') throw new Error('请先完成并确认' + (stageNames[previous.name] || previous.name) + '。');
      // Project export copies the reviewed output; it does not consume the changed AI configuration.
      if (stage !== 'publish' && index > pipeline.stages.findIndex((entry) => entry.name === 'scene_plan') && needsConfirmation) throw new Error('制作内容或所选模型有变化，请先重新确认分镜。');
      if (stage === 'research' || !['idea', 'proposal', 'script', 'scene_plan', 'assets', 'edit', 'compose', 'publish'].includes(stage)) throw new Error('“' + (stageNames[stage] || stage) + '”需要当前无法使用的制作工具。');
      if (talkingHead && stage !== 'publish') talkingHeadRecording(projectRef.current);
      discardFollowingStages(stage);
      await saveProject();
      if (talkingHead && ['idea', 'script', 'scene_plan', 'assets', 'edit'].includes(stage)) {
        setProgress('正在整理' + stageNames[stage]);
        await checkpoint(stage, 'in_progress', {});
        await prepareRecordingStage(stage);
        return true;
      }
      if (stage === 'assets') { await generateWorkflowAssets(); return true; }
      if (stage === 'compose') return await render();
      await checkpoint(stage, 'in_progress', {});
      if (stage === 'publish') {
        if (!projectRef.current.output) throw new Error('请先完成成片审阅。');
        await workflowCheckpoint(stage, { publish_log: { version: '1.0', entries: [{ platform: 'local-project', status: 'draft', timestamp: new Date().toISOString(), metadata_used: { title: projectTitle(projectRef.current), description: projectRef.current.material, hashtags: [] } }] } }, 'awaiting_human');
        return true;
      }
      setProgress('正在准备' + (stageNames[stage] || stage));
      const context = await media.pipelineContext({ pipelineId: projectRef.current.pipelineId, stage });
      if (context.type !== 'stage') throw new Error('阶段上下文不完整。');
      if (!displayedConfig) throw new Error('请用侧边的 Nimi 按钮选择文字模型。');
      const mainRevision = { main: displayedConfig.slotRevisions.main };
      let correction: { output: string; validationError: string } | undefined;
      let artifacts: Record<string, Record<string, unknown>> = {};
      let traceId = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        await assertConfiguration(client, mainRevision, 'text.generate');
        const stream = await client.ai.text.streamTurn({ messages: stageMessages(projectRef.current, context, modelSummary, correction), maxTokens: 4096, selection: approvedSelection('main', mainRevision.main) });
        textCancel.current = () => stream.cancel();
        let text = ''; let complete = false;
        try {
          for await (const event of stream) {
            if (stopRequested.current) { await stream.cancel(); throw new Error('已停止阶段准备。'); }
            if (event.type === 'delta') text += event.text;
            else if (event.type === 'completed') { complete = event.finishReason === 'stop'; traceId = event.traceId; }
            else if (event.type === 'failed') throw planningError(event);
          }
        } finally { textCancel.current = null; await stream.cancel(); }
        if (!complete) throw new Error('模型没有完整结束当前阶段，请重试。');
        artifacts = parseStageArtifacts(text, definition.produces);
        try {
          await workflowCheckpoint(stage, artifacts, definition.gated ? 'awaiting_human' : 'completed');
          break;
        } catch (cause) {
        if (attempt > 0 || !/Artifact .+ failed schema validation/.test(errorMessage(cause))) throw cause;
        recordActivity('阶段产物格式修正', errorMessage(cause));
        correction = { output: text, validationError: errorMessage(cause) };
          setProgress('阶段产物格式未通过检查，正在修正一次');
        }
      }
      const documents = { ...projectRef.current.artifacts, ...artifacts };
      if (stage === 'scene_plan') {
        const plan = storyboardFromArtifacts(documents, projectTitle(projectRef.current));
        if (!plan?.scenes.length) throw new Error('分镜产物没有可制作的场景。');
        await saveProject(updateProject({ storyboard: plan, assets: plan.scenes.map(() => ({})), needsConfirmation: true, textTraceId: traceId }));
      }
      return true;
    } catch (cause) { setError(errorMessage(cause)); await recordFailure(stage, cause); return false; }
    finally { setWorkingStage(null); setBusy(null); setProgress(''); }
  };

  const approveOriginalStage = async (stage: string) => {
    const current = projectRef.current;
    const saved = current.checkpoints[stage];
    if (!saved || busy) return;
    setBusy('planning'); setWorkingStage(stage); setError(null);
    try {
      let artifacts = saved.artifacts as Record<string, Record<string, unknown>>;
      if (stage === 'scene_plan') {
        await assertConfiguration(client, displayedConfig?.slotRevisions || {}, required);
        await confirmNarrationVoice(client, required, current.voiceId);
        const plan = storyboardFromArtifacts({ ...current.artifacts, ...artifacts }, projectTitle(current));
        if (!plan?.scenes.length) throw new Error('请先修订可制作的分镜。');
      }
      if (Array.isArray(artifacts.decision_log?.decisions)) {
        artifacts = { ...artifacts, decision_log: { ...artifacts.decision_log, decisions: artifacts.decision_log.decisions.map((entry) => ({ ...entry, user_approved: true })) } };
      }
      if (stage === 'proposal' && artifacts.proposal_packet) {
        artifacts = { ...artifacts, proposal_packet: approveProposalPacket(artifacts.proposal_packet) };
      }
      if (talkingHead && stage === 'edit') {
        const draft = talkingHeadCaptions(current, artifacts.edit_decisions);
        // Reuse the approved files when the cut hasn't changed the cue times.
        if (JSON.stringify(current.subtitleTrack?.cues) !== JSON.stringify(draft.cues)) {
          const track = await saveSubtitleTrack(draft);
          updateProject({ subtitleDraft: draft, subtitleTrack: track });
          await workflowCheckpoint('assets', { asset_manifest: assetManifest(projectRef.current) }, 'completed', true);
        }
      }
      if (stage === 'compose') {
        artifacts = { ...artifacts, final_review: approveFinalReview(artifacts.final_review) };
      }
      if (stage === 'publish') {
        if (!current.output || !repository) throw new Error('没有可导出的成片。');
        const media = video || await repository.readVideo(current.output);
        const destination = 'projects/' + current.id + '/exports/' + current.output.relativePath.split('/').at(-1);
        await client.storage.assets.write({ relativePath: destination, body: media.bytes, mediaType: 'video/mp4', overwrite: true });
        const metadata = { title: projectTitle(current), description: current.material };
        await client.storage.writeJson('production/exports/' + current.id + '.json', metadata);
        artifacts = { publish_log: { version: '1.0', entries: [{ platform: 'local-project', status: 'exported', timestamp: new Date().toISOString(), export_path: destination, metadata_used: metadata }], metadata: { scope: 'Nimi project export; no external platform posting' } } };
      }
      await workflowCheckpoint(stage, artifacts, 'completed', true);
      await saveProject(updateProject({ needsConfirmation: false }));
      return true;
    } catch (cause) { setError(errorMessage(cause)); return false; }
    finally { setBusy(null); setWorkingStage(null); }
  };

  const reviseOriginalArtifact = async (stage: string, artifacts: Record<string, Record<string, unknown>>) => {
    if (!pipeline || busy) return;
    setBusy('planning'); setError(null);
    try {
      if (talkingHead && stage === 'edit') talkingHeadCaptions(projectRef.current, artifacts.edit_decisions);
      if (talkingHead && stage === 'script') {
        const sections = artifacts.script.sections as { text: string }[];
        if (sections.some(section => !section.text.trim())) throw new Error('请补全每个口播段落的字幕。');
      }
      if (stage === 'scene_plan') storyboardFromArtifacts({ ...projectRef.current.artifacts, ...artifacts }, projectTitle(projectRef.current));
      const current = projectRef.current;
      const revision = await media.checkpoint({
        pipelineId: current.pipelineId, projectId: current.id, title: projectTitle(current),
        stage, status: 'awaiting_human', artifacts, humanApproved: false, checkpoints: current.checkpoints,
      });
      discardFollowingStages(stage);
      recordActivity('修订' + (stageNames[stage] || stage), '后续阶段需要重新准备。');
      updateProject({
        artifacts: { ...projectRef.current.artifacts, ...artifacts },
        checkpoints: { ...projectRef.current.checkpoints, [stage]: revision },
      });
      if (stage === 'scene_plan' || stage === 'script') {
        const plan = storyboardFromArtifacts(projectRef.current.artifacts || {}, projectTitle(projectRef.current));
        if (plan) updateProject({ storyboard: plan, assets: retainSceneAssets(current.storyboard, current.assets, plan) });
      }
      await saveProject();
      return true;
    } catch (cause) { setError(errorMessage(cause)); return false; }
    finally { setBusy(null); }
  };

  const generateWorkflowAssets = async () => {
    if (stopRequested.current) throw new Error('已停止继续生成。');
    const controller = new AbortController();
    uploadController.current = controller;
    const current = projectRef.current;
    if (!current.storyboard) throw new Error('请先完成分镜。');
    const approvedRevisions = parseSlotRevisions(current.checkpoints.scene_plan?.metadata?.ai_config_revision) || {};
    if (new Set(plannedMusic.map(asset => asset.source_asset_id || asset.description)).size > 1) {
      throw new Error('当前只能使用一条配乐。请在分镜中选定同一段音乐。');
    }
    const sourceMusic = current.sources?.find(source => source.id === musicAsset?.source_asset_id);
    if (musicAsset && musicAsset.source !== 'generate' && !sourceMusic?.mimeType.startsWith('audio/')) {
      throw new Error('请导入分镜中指定的配乐文件。');
    }
    await assertConfiguration(client, approvedRevisions, required);
    const voiceRef = await confirmNarrationVoice(client, required, current.voiceId);
    const music = generateMusic
      ? musicRequest(displayedConfig?.effectiveSelections.find(s => s.capabilityContract === 'music.generate'), current.musicLyrics, current.duration)
      : undefined;
    let referenceArtifactId: string | undefined;
    if (current.referenceImageId && required.includes('video.generate')) {
      const reference = current.sources?.find((source) => source.id === current.referenceImageId);
      if (!reference || !['image/png', 'image/jpeg', 'image/webp'].includes(reference.mimeType)) throw new Error('首帧参考图不存在，请重新选择。');
      referenceArtifactId = reference.referenceArtifactId;
      if (!referenceArtifactId) {
        const uploaded = await client.ai.artifacts.uploadStream({ body: reference.bytes, signal: controller.signal, mimeType: reference.mimeType as 'image/png' | 'image/jpeg' | 'image/webp' });
        referenceArtifactId = uploaded.artifactId;
        await saveProject(updateProject({ sources: current.sources!.map((source) => source.id === reference.id ? { ...source, referenceArtifactId } : source) }));
      }
    }
    await checkpoint('assets', 'in_progress', {});
    setBusy('assets');
    for (const [index, scene] of current.storyboard.scenes.entries()) {
      if (stopRequested.current) throw new Error('已停止后续生成。');
      if (scene.sourceAssetId) {
        const source = current.sources?.find((item) => item.id === scene.sourceAssetId);
        if (!source) throw new Error('场景引用的源素材不存在：' + scene.sourceAssetId);
        if (!source.mimeType.startsWith(scene.visualKind === 'video' ? 'video/' : 'image/')) throw new Error('场景源素材类型与分镜不符，请修订来源。');
        await saveProject(updateAssets(index, { source }));
      } else {
        const kind = scene.visualKind === 'video' ? 'video' : 'image';
        setProgress('场景 ' + (index + 1) + ' · 生成' + (kind === 'video' ? '视频' : '配图'));
        await generateSceneMedia({ client: client, projectId: current.id, scene, kind, referenceArtifactId, voiceRef: null, existing: projectRef.current.assets[index], approvedRevision: approvedRevisions[kind], stopped: () => stopRequested.current, onJob: (id) => { currentJob.current = id; }, onStatus: (status) => { if (status === 'canceled') setProgress('Nimi 已确认取消'); }, onChange: async (change) => { if (change.imageJobId || change.videoJobId) recordActivity('场景 ' + (index + 1) + ' · 画面任务已登记', change.imageJobId || change.videoJobId); await saveProject(updateAssets(index, change)); } });
      }
      if (current.narrationEnabled !== false && scene.narration.trim()) {
        setProgress('场景 ' + (index + 1) + ' · 生成旁白');
        await generateSceneMedia({ client: client, projectId: current.id, scene, kind: 'narration', voiceRef, existing: projectRef.current.assets[index], approvedRevision: approvedRevisions.narration, stopped: () => stopRequested.current, onJob: (id) => { currentJob.current = id; }, onStatus: () => undefined, onChange: async (change) => { await saveProject(updateAssets(index, change)); } });
      }
    }
    if (sourceMusic) {
      await saveProject(updateProject({ musicState: { source: sourceMusic } }));
    } else if (musicPrompt) {
      setProgress('生成配乐');
      await generateSceneMedia({ client: client, projectId: current.id, scene: { title: '配乐', narration: '', imagePrompt: musicPrompt, durationSeconds: current.duration }, kind: 'music', music, voiceRef: null, existing: projectRef.current.musicState || {}, approvedRevision: approvedRevisions.music, stopped: () => stopRequested.current, onJob: (id) => { currentJob.current = id; }, onStatus: () => undefined, onChange: async (change) => { await saveProject(updateProject({ musicState: { ...projectRef.current.musicState, ...change } })); } });
    }
    await workflowCheckpoint('assets', { asset_manifest: assetManifest(projectRef.current) }, 'awaiting_human');
  };

  const importSource = async (file: File) => {
    if (busy) return;
    setBusy('assets'); setProgress('收存源素材'); setError(null);
    try {
      const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };
      if (!extensions[file.type]) throw new Error('当前素材入口支持 PNG/JPEG/WebP、MP4/WebM 和 MP3/WAV。');
      if (file.size > 128 * 1024 * 1024) throw new Error('文件超过 128 MiB。请截取需要的片段或压缩后再导入。');
      if (talkingHead && file.type !== 'video/mp4' && file.type !== 'video/webm') {
        throw new Error('请选择一段带原声的 MP4 或 WebM 视频。');
      }
      if (talkingHead && file.size > 64 * 1024 * 1024) throw new Error('这段视频超过单次合成的 64 MiB 限制，请先剪短或压缩。');
      const source: SourceMedia = { id: crypto.randomUUID(), name: file.name, relativePath: '', mimeType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) };
      source.relativePath = 'projects/' + projectRef.current.id + '/sources/' + source.id + '.' + extensions[file.type];
      const url = URL.createObjectURL(file);
      try {
        if (file.type.startsWith('image/')) { const bitmap = await createImageBitmap(file); source.width = bitmap.width; source.height = bitmap.height; bitmap.close(); }
        else { const element = document.createElement(file.type.startsWith('video/') ? 'video' : 'audio'); await new Promise<void>((resolve, reject) => { element.onloadedmetadata = () => { source.durationSeconds = element.duration; if (element instanceof HTMLVideoElement) { source.width = element.videoWidth; source.height = element.videoHeight; } resolve(); }; element.onerror = () => reject(new Error('源素材无法解码。')); element.src = url; }); element.removeAttribute('src'); element.load(); }
      } finally { URL.revokeObjectURL(url); }
      if (talkingHead && (!source.durationSeconds || !Number.isFinite(source.durationSeconds) || source.durationSeconds < 1)) {
        throw new Error('请导入时长至少一秒的口播视频。');
      }
      await client.storage.assets.write({ relativePath: source.relativePath, body: file, mediaType: file.type });
      recordActivity('导入源素材', file.name);
      const current = projectRef.current;
      if (talkingHead) {
        await saveProject(updateProject({
          sources: [source], duration: source.durationSeconds!,
          material: current.material && current.material !== current.sources?.[0]?.name ? current.material : file.name,
          needsConfirmation: true, checkpoints: {}, artifacts: {}, assets: [], storyboard: null,
          subtitleDraft: undefined, subtitleTrack: undefined, output: undefined,
        }));
        setVideo(undefined);
      } else {
        await saveProject(updateProject({ sources: [...(current.sources || []), source], needsConfirmation: true }));
      }
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(null); setProgress(''); }
  };

  const transcribeSourceFile = async (sourceId: string, options: Pick<SourceTranscription, 'startSeconds' | 'endSeconds' | 'language' | 'timestamps'>, restart = false) => {
    const source = projectRef.current.sources?.find((item) => item.id === sourceId);
    if (!source || busy) return;
    setBusy('assets'); setError(null); stopRequested.current = false; setProgress('准备并转写 ' + source.name);
    try {
      const controller = new AbortController();
      uploadController.current = controller;
      await transcribeSource({ media, client, source, options, restart, signal: controller.signal, approvedRevision: displayedConfig?.slotRevisions.transcribe,
        stopped: () => stopRequested.current, onJob: (id) => { currentJob.current = id; }, onPreparation: (id) => { currentRender.current = id; }, onStatus: (status) => setProgress('转写 ' + source.name + ' · ' + status),
        onChange: async (transcription) => {
          const previous = projectRef.current.sources?.find((item) => item.id === sourceId);
          if (transcription.jobId && transcription.jobId !== (previous?.transcriptionRequest || previous?.transcription)?.jobId) recordActivity('转写任务已登记', transcription.jobId);
          if (talkingHead && transcription.text !== undefined && previous?.transcription?.jobId !== transcription.jobId) {
            discardFollowingStages('idea');
            updateProject({ duration: transcription.endSeconds - transcription.startSeconds });
          }
          await saveProject(updateProject({
            sources: projectRef.current.sources!.map(item => item.id !== sourceId ? item :
              transcription.text !== undefined ? { ...item, transcription, transcriptionDraft: undefined, transcriptionRequest: undefined } :
                { ...item, transcriptionDraft: undefined, transcriptionRequest: transcription }),
          }));
        },
      });
      recordActivity('源素材转写已收存', source.name);
    } catch (cause) {
      const message = errorMessage(cause); setError(message);
      await saveProject(updateProject({ sources: projectRef.current.sources?.map((item) => item.id === sourceId && item.transcriptionRequest ? { ...item, transcriptionRequest: { ...item.transcriptionRequest, error: message } } : item) })).catch(() => undefined);
    }
    finally { setBusy(null); setProgress(''); currentJob.current = null; currentRender.current = null; }
  };

  const editTranscription = (sourceId: string, text: string) => {
    updateProject({ sources: projectRef.current.sources?.map((source) => source.id === sourceId && source.transcription ? { ...source, transcription: { ...source.transcription, text, edited: text !== source.transcription.originalText } } : source) });
  };

  const keepSavedTranscription = async (sourceId: string) => {
    const source = projectRef.current.sources?.find((item) => item.id === sourceId);
    if (!source?.transcription || busy) return;
    setBusy('planning'); setError(null);
    try {
      const request = source.transcriptionRequest;
      if (request?.pendingSubmission) throw new Error('提交结果仍不确定，请先核对原任务。');
      if (request?.jobId) {
        const { job } = await client.ai.scenarioJobs.get(request.jobId);
        if (!['completed', 'failed', 'canceled', 'timeout'].includes(job.status)) throw new Error('当前转写任务尚未结束，请先停止或继续原任务。');
      }
      recordActivity('保留已保存的转写', source.name);
      await saveProject(updateProject({ sources: projectRef.current.sources!.map((item) => item.id === sourceId ? { ...item, transcriptionDraft: undefined, transcriptionRequest: undefined } : item) }));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(null); }
  };

  const createNarrationSubtitles = async () => {
    if (busy) return;
    setError(null); setBusy('planning');
    try {
      if (talkingHead) {
        await saveProject(updateProject({ subtitleDraft: talkingHeadCaptions(projectRef.current) }));
        return;
      }
      for (const [index, scene] of projectRef.current.assets.entries()) if (scene.narration && !scene.narration.durationSeconds) updateAssets(index, { narration: { ...scene.narration, durationSeconds: await measureMediaDuration(scene.narration) } });
      const cues = validateCues(narrationCues(projectRef.current), video?.durationSeconds);
      await saveProject(updateProject({ subtitleDraft: { cues, origin: 'narration', fontSize: 36, position: 'bottom-center' } }));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(null); }
  };

  const exportSubtitleDraft = async () => {
    const draft = projectRef.current.subtitleDraft;
    if (!draft) throw new Error('请先创建字幕。');
    return media.exportSubtitles({ cues: validateCues(draft.cues, video?.durationSeconds) });
  };

  const applySubtitles = async (remove = false) => {
    const current = projectRef.current; const draft = current.subtitleDraft;
    if ((!draft && !remove) || busy) return;
    setError(null); setBusy('planning'); setProgress(remove ? '正在移除字幕并准备合成' : '正在保存字幕并准备合成');
    try {
      if (current.checkpoints.assets?.status !== 'completed') throw new Error('请先完成素材审阅。');
      if (originalWorkflow && current.checkpoints.edit?.status !== 'completed') throw new Error('请先完成并确认剪辑方案。');
      const track = remove ? undefined : await saveSubtitleTrack(draft!, video?.durationSeconds);
      const checkpoints = Object.fromEntries(Object.entries(current.checkpoints).filter(([name]) => !['compose', 'publish'].includes(name)));
      updateProject({ subtitleTrack: track, checkpoints, output: undefined }); setVideo(undefined);
      await workflowCheckpoint('assets', { asset_manifest: assetManifest(projectRef.current) }, 'completed', true);
      if (originalWorkflow) await workflowCheckpoint('edit', { edit_decisions: { ...current.artifacts!.edit_decisions, subtitles: track ? { enabled: true, source: 'project-subtitles', style: 'sentence', font_size: track.fontSize, position: track.position } : { enabled: false } } }, 'completed', true);
      recordActivity(remove ? '从成片移除字幕' : '字幕已应用到剪辑', track ? track.cues.length + ' 条字幕，使用现有媒体重新合成。' : '保留字幕草稿，使用现有媒体重新合成。');
      await saveProject(); await render();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(null); setProgress(''); }
  };
  const arrangeScenes = (scenes: readonly StoryScene[], nextAssets: SceneGeneration[], action: string) => {
    const current = projectRef.current.storyboard;
    if (!current || scenes.length < 1 || scenes.length > 12 || busy) return;
    recordActivity(action, '请重新确认方案；已完成且仍适用的素材保留。');
    updateProject({ storyboard: { ...current, scenes }, assets: nextAssets, checkpoints: {}, needsConfirmation: true, output: undefined });
    setVideo(undefined);
  };
  const addScene = () => {
    if (!storyboard || storyboard.scenes.length >= 12) return;
    arrangeScenes([...storyboard.scenes, { title: '新场景', narration: '', imagePrompt: '' }], [...assets, {}], '添加场景');
  };
  const removeScene = async (index: number) => {
    if (!storyboard || storyboard.scenes.length <= 1) return;
    try {
      const scene = assets[index];
      if (scene.pendingSubmission) throw new Error('该场景有结果不确定的提交，请先核对原任务。');
      for (const kind of ['image', 'narration'] as const) {
        const jobId = scene[kind === 'image' ? 'imageJobId' : 'narrationJobId'];
        if (jobId && !scene[kind]) {
          const { job } = await client.ai.scenarioJobs.get(jobId);
          if (!['completed', 'failed', 'canceled', 'timeout'].includes(job.status)) throw new Error('该场景任务仍在运行，请先继续或取消原任务。');
        }
      }
      arrangeScenes(storyboard.scenes.filter((_, i) => i !== index), assets.filter((_, i) => i !== index), '移除场景 ' + (index + 1));
    } catch (cause) { setError(errorMessage(cause)); }
  };
  const moveScene = (index: number, delta: number) => {
    if (!storyboard || index + delta < 0 || index + delta >= assets.length) return;
    const scenes = [...storyboard.scenes]; const nextAssets = [...assets];
    [scenes[index], scenes[index + delta]] = [scenes[index + delta], scenes[index]];
    [nextAssets[index], nextAssets[index + delta]] = [nextAssets[index + delta], nextAssets[index]];
    arrangeScenes(scenes, nextAssets, '调整场景顺序');
  };
  return { project, library, loaded, connected, openModel, missingSlots, conflict, loadError, reloadLibrary, refreshVoices, editingLocked: (connected && !loaded) || !!busy || !!project.pendingRender, pendingRender: project.pendingRender, locked: !loaded || !!busy || !!project.pendingRender, recoverRender, abandonRender, saveStatus, saveError, voices, voicesLoaded, unavailableVoice, voiceReady, voiceError, displayedConfig, mediaModelsReady, requiresGeneration: required.length > 0,
    busy, progress, error: error || loadError, video, videoUrl, completeAssets, needsConfirmation, modelSummary,
    updateProject, openProject, chooseVoice, splitScript, prepare, generateAssets, render, stop,
    editScene, regenerate, addScene, removeScene, moveScene, pipelines, pipeline, pipelineError, refreshPipeline, originalWorkflow, talkingHead, workingStage, runOriginalStage, approveOriginalStage, reviseOriginalArtifact, importSource,
    transcribeSourceFile, editTranscription, keepSavedTranscription, createNarrationSubtitles, exportSubtitleDraft, applySubtitles };
}
