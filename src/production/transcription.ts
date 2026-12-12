import type { NimiAppRuntimeClient } from '@nimiplatform/sdk/app';
import type { OpenMontageMedia } from '../../src-electron/media-contract.js';
import { approvedSelection, type SlotRevision, assertConfiguration, completedJob, type SourceMedia, type SourceTranscription } from './generation.js';

export async function transcribeSource(input: {
  media: OpenMontageMedia;
  client: NimiAppRuntimeClient; source: SourceMedia; approvedRevision?: SlotRevision;
  options: Pick<SourceTranscription, 'startSeconds' | 'endSeconds' | 'language' | 'timestamps'>;
  restart?: boolean;
  signal: AbortSignal;
  stopped: () => boolean; onJob: (id: string | null) => void; onPreparation: (id: string | null) => void;
  onChange: (state: SourceTranscription) => Promise<void>; onStatus: (status: string) => void;
}): Promise<void> {
  const { client, options, source } = input;
  const previous = source.transcriptionRequest || source.transcription;
  if (previous?.pendingSubmission) throw new Error('上次转写提交结果不确定，请先在 Nimi 核对任务。');
  const same = !input.restart && previous && (['startSeconds', 'endSeconds', 'language', 'timestamps'] as const).every((key) => previous[key] === options[key]);
  let state: SourceTranscription = same ? { ...previous } : { ...options };
  let job = previous?.jobId ? (await client.ai.scenarioJobs.get(previous.jobId)).job : null;
  if (!same && job && !['completed', 'failed', 'canceled', 'timeout'].includes(job.status)) throw new Error('原转写任务仍在运行，请先继续或取消原任务，再更改范围。');
  if (!same) job = null;
  if (job && ['failed', 'canceled', 'timeout'].includes(job.status)) {
    throw new Error('原转写任务已结束且没有结果。如需新任务，请选择“重新转写”。');
  }
  if (!job) {
    await assertConfiguration(client, { transcribe: input.approvedRevision }, 'audio.transcribe');
    if (input.stopped()) throw new Error('已停止转写。');
    const operationId = crypto.randomUUID(); input.onPreparation(operationId);
    let audio;
    try { audio = await input.media.prepareAudio({ operationId, bytes: source.bytes, mimeType: source.mimeType, startSeconds: options.startSeconds, endSeconds: options.endSeconds }); }
    finally { input.onPreparation(null); }
    if (input.stopped()) throw new Error('已停止转写。');
    await assertConfiguration(client, { transcribe: input.approvedRevision }, 'audio.transcribe');
    const uploaded = await client.ai.artifacts.uploadStream({
      signal: input.signal,
      body: new Uint8Array(audio.bytes),
      mimeType: audio.mimeType,
    });
    input.signal.throwIfAborted();
    state = { ...options, pendingSubmission: true };
    await input.onChange(state);
    if (input.signal.aborted) {
      await input.onChange({ ...state, pendingSubmission: false });
      input.signal.throwIfAborted();
    }
    try {
      job = (
        await client.ai.scenarioJobs.submit(
          {
            type: 'speech-transcribe',
            mimeType: audio.mimeType,
            language: options.language.trim(),
            timestamps: options.timestamps,
            prompt: '',
            responseFormat: options.timestamps ? 'json' : 'text',
            inputs: [
              {
                role: 'source',
                mediaKind: 'audio',
                ref: { artifactId: uploaded.artifactId },
              },
            ],
          },
          { selection: approvedSelection('transcribe', input.approvedRevision) },
        )
      ).job;
    } catch (cause) {
      const reason = cause && typeof cause === 'object' && 'reasonCode' in cause ? String(cause.reasonCode).toLowerCase() : '';
      if (['sdk_local_app_input_invalid', 'ai-input-invalid', 'ai-media-spec-invalid', 'ai-media-option-unsupported'].includes(reason)) await input.onChange({ ...state, pendingSubmission: false });
      throw cause;
    }
    state = { ...options, jobId: job.jobId }; await input.onChange(state);
  }
  input.onJob(job.jobId);
  try {
    if (input.stopped() && !['completed', 'failed', 'canceled', 'timeout'].includes(job.status)) job = (await client.ai.scenarioJobs.cancel(job.jobId, 'User stopped OpenMontage transcription')).job;
    const result = await completedJob(client, job, input.onStatus);
    const transcriptText = result.transcription?.text ?? '';
    if (!transcriptText.trim()) throw new Error('转写任务已结束，但服务没有返回转写文本。请检查原任务结果。');
    const words = options.timestamps ? result.transcription?.words : undefined;
    if (options.timestamps && !words?.length) {
      throw new Error('模型没有返回词语时间。请用侧边的 Nimi 按钮选择支持时间戳的转写模型，再选择“重新转写”。');
    }
    await input.onChange({
      ...state, words, text: same && previous?.edited ? previous.text : transcriptText,
      originalText: transcriptText, edited: same ? previous?.edited : false, error: undefined,
    });
  } finally { input.onJob(null); }
}
