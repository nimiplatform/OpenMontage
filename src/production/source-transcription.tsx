import { selectionProfile } from './generation.js';
import { useState } from 'react';
import {useMontagePlatform} from './platform.js';
import type { SourceMedia, TranscriptionDraft } from './generation.js';
import type { useProductionController } from './use-production.js';

export function SourceTranscriptionCard({ source, c }: { source: SourceMedia; c: ReturnType<typeof useProductionController> }) {
  const platform=useMontagePlatform();
  const [deliveryError,setDeliveryError]=useState('');
  const result = source.transcription; const request = source.transcriptionRequest;
  const saved = request || result;
  const { startSeconds: start, endSeconds: end, language } = source.transcriptionDraft ?? saved ?? {
    startSeconds: 0, endSeconds: source.durationSeconds ?? 0, language: '',
  };
  function editRange(change: Partial<TranscriptionDraft>) {
    const transcriptionDraft = { startSeconds: start, endSeconds: end, language, ...change };
    c.updateProject({
      sources: c.project.sources?.map(item => item.id === source.id ? { ...item, transcriptionDraft } : item),
    });
  }
  const timestamps = c.project.pipelineId === 'talking-head';
  const sameRange = saved && saved.timestamps === timestamps && start === saved.startSeconds && end === saved.endSeconds && language === saved.language;
  const canResume = Boolean(saved?.jobId && sameRange);
  const selection = c.displayedConfig?.effectiveSelections.find((item) => item.capabilityContract === 'audio.transcribe');
  const detail = selectionProfile(selection)?.detail;
  const speech = detail?.oneofKind === 'speech' ? detail.speech : null;
  const unsupported = timestamps && speech && !speech.supportsTimestamps;
  const overLimit = speech?.maxSourceDurationSeconds && end - start > speech.maxSourceDurationSeconds;
  const invalidRange = !(start >= 0 && end - start >= (timestamps ? 1 : 0) && end > start && end <= (source.durationSeconds ?? 0));
  const canStart = selection?.state === 'ready' && !unsupported && !overLimit && !invalidRange;
  const resource = selection?.resource;
  const model = resource?.oneofKind === 'cloud' ? resource.cloud.target.label :
    resource?.oneofKind === 'local' ? resource.local.label :
    resource?.oneofKind === 'external' ? resource.external.target.displayName : null;
  const transcribe = (restart = false) => {
    if (timestamps && c.project.checkpoints.idea && (!canResume || restart) &&
        !window.confirm('新转写成功后需要重新校对剧本、剪辑和字幕。继续吗？')) return;
    void c.transcribeSourceFile(source.id, { startSeconds: start, endSeconds: end, language, timestamps }, restart);
  };
  const downloadText = async () => {
    if(result?.text===undefined)return;
    setDeliveryError('');
    try {await platform.deliverFile(new Blob([result.text],{type:'text/plain;charset=utf-8'}),source.name.replace(/\.[^.]+$/,'')+'.txt');}
    catch(cause){setDeliveryError(cause instanceof Error?cause.message:String(cause));}
  };
  return <section className="bl-source-transcript bl-artifact-item" aria-label={source.name + ' 转写'}>
    <h4>{source.name}</h4>{deliveryError&&<p role="alert" className="bl-error">{deliveryError}</p>}<p className="bl-muted">{source.durationSeconds?.toFixed(2)} 秒{model && ' · 新转写使用' + model}</p>
    <div className="bl-fields">
      <label>开始（秒）<input type="number" min={0} step={0.01} value={start} disabled={c.locked}
        onChange={(e) => editRange({ startSeconds: Number(e.target.value) })} /></label>
      <label>结束（秒）<input type="number" min={0} step={0.01} value={end} disabled={c.locked}
        onChange={(e) => editRange({ endSeconds: Number(e.target.value) })} /></label>
      <label>语言<input value={language} disabled={c.locked} placeholder="留空自动识别"
        onChange={(e) => editRange({ language: e.target.value })} /></label>
    </div>
    <p className="bl-muted">{timestamps
      ? '使用带时间戳的转写。校对时可以逐句修改文字，视频保留原声。'
      : '转写完成后可以编辑和导出文字。请到字幕页添加段落并校对时间。'}</p>
    {invalidRange && <p className="bl-error" role="alert">请在原素材时长内选择{timestamps ? '至少 1 秒的' : '有效的'}片段。</p>}
    {Boolean(overLimit) && <p className="bl-error" role="alert">所选模型每次最多转写 {speech?.maxSourceDurationSeconds} 秒，请缩短范围。</p>}
    {unsupported && <p className="bl-error" role="alert">此转写需要模型支持词语时间戳。</p>}
    <div className="bl-actions">
      <button className="bl-button" disabled={c.locked || !!saved?.pendingSubmission || (!canResume && !canStart)}
        onClick={() => transcribe()}>
        {canResume ? '读取或继续原转写任务' : saved ? '转写此范围（新任务）' : '转写此范围'}
      </button>
      {canResume && <button className="bl-button" disabled={c.locked || !canStart} onClick={() => transcribe(true)}>重新转写（新任务）</button>}
      {(unsupported || selection?.state !== 'ready') && <button className="bl-button" onClick={() => c.openModel('transcribe')}>选择转写模型</button>}
    </div>
    {saved?.pendingSubmission && <p className="bl-error">提交结果待核对，已暂停重复提交。</p>}
    {request && result && <button className="bl-button" disabled={c.locked || !!request.pendingSubmission} onClick={() => void c.keepSavedTranscription(source.id)}>保留已保存的转写</button>}
    {request?.error && <p className="bl-error">本次转写未完成：{request.error}。已保存的文字保留。</p>}
    {result?.text !== undefined && <><label>{request ? '已保存的转写（上一次结果）' : '转写文字'}{result.edited ? ' · 已修订' : ''}<textarea rows={5} value={result.text} disabled={c.locked} readOnly={timestamps} onChange={(e) => c.editTranscription(source.id, e.target.value)} /></label><p className="bl-muted">{timestamps ? '这是录音的原始识别结果。到剧本页校对每句字幕。' : '下次准备方案时会用到这份文字，已确认的剧本会保持原样。'}</p></>}
    {result?.text !== undefined && <div className="bl-actions"><button className="bl-button" onClick={downloadText}>下载转写文本</button>{result.edited && result.originalText !== undefined && <button className="bl-button" disabled={c.locked} onClick={() => c.editTranscription(source.id, result.originalText!)}>还原识别文本</button>}</div>}
    {saved?.jobId && <details className="bl-job-details"><summary>任务与来源</summary><p>任务编号：{saved.jobId}</p><p>源素材范围：{saved.startSeconds}–{saved.endSeconds} 秒</p></details>}
  </section>;
}
