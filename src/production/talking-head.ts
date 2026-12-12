import type { NimiLocalAppSpeechTranscript } from '@nimiplatform/sdk/app';
import type { ProductionProject } from './project-store.js';
import type { SubtitleDraft } from './subtitles.js';
import { validateCues } from './subtitles.js';

type SpokenSection = { id: string; text: string; start_seconds: number; end_seconds: number };
type SourceCut = { in_seconds: number; out_seconds: number; speed: number };

// The prepared WAV starts at zero. The edit locates the same words in the original video.
// Join words into readable lines without inventing timings in pauses.
export function spokenSections(words: NimiLocalAppSpeechTranscript['words']): SpokenSection[] {
  const sections: SpokenSection[] = [];
  for (const word of words) {
    const text = word.text.trim();
    const last = sections.at(-1);
    // Some transcribers emit a punctuation mark with no duration of its own.
    if (last && word.startSeconds === word.endSeconds && /^\p{P}+$/u.test(text)) {
      last.text += text;
      continue;
    }
    if (!last || word.startSeconds - last.end_seconds >= 0.65 || word.endSeconds - last.start_seconds > 5 ||
        last.text.length + text.length > 42 || /[。！？.!?]$/u.test(last.text)) {
      sections.push({ id: 'line-' + (sections.length + 1), text, start_seconds: word.startSeconds, end_seconds: word.endSeconds });
      continue;
    }
    const space = /[\p{L}\p{N},;:]$/u.test(last.text) && /^[\p{L}\p{N}]/u.test(text) &&
      !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(last.text);
    last.text += (space ? ' ' : '') + text;
    last.end_seconds = Math.max(last.end_seconds, word.endSeconds);
  }
  if (sections.some(section => section.end_seconds <= section.start_seconds)) {
    throw new Error('转写中有无效的段落时间，请重新转写。');
  }
  if (!sections.length) throw new Error('这份转写没有词语时间，请选择支持时间戳的转写模型后重新转写。');
  return sections;
}

export function talkingHeadRecording(project: ProductionProject) {
  const source = project.sources?.[0];
  if (!source?.mimeType.startsWith('video/')) throw new Error('请先导入口播视频。');
  if (source.transcriptionRequest) throw new Error('请完成当前转写，或保留上次的转写再继续。');
  const transcript = source.transcription;
  if (!transcript?.words?.length) throw new Error('请先为选定的口播片段生成带时间的转写。');
  const duration = transcript.endSeconds - transcript.startSeconds;
  if (duration < 1) throw new Error('请至少选择一秒视频。');
  return { source, start: transcript.startSeconds, end: transcript.endSeconds, duration, words: transcript.words };
}

export function talkingHeadBrief(project: ProductionProject) {
  const { source, start, end, duration, words } = talkingHeadRecording(project);
  const lines = project.material.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const title = lines[0] || source.name;
  return {
    brief: {
      version: '1.0', title, hook: spokenSections(words)[0]!.text,
      key_points: lines.length > 1 ? lines.slice(1) : [source.name],
      reference_material: [source.name], target_duration_seconds: duration,
      tone: '保留原声', style: '单机位口播', target_platform: 'generic',
      metadata: { source_asset_id: source.id, source_in_seconds: start, source_out_seconds: end },
    },
    // This is a user-authored brief. No scored model or tool choices were made.
    decision_log: { version: '1.0', project_id: project.id, decisions: [] },
  };
}

export function talkingHeadScript(project: ProductionProject) {
  const { source, words, duration } = talkingHeadRecording(project);
  return {
    version: '1.0', title: String(project.artifacts!.brief.title), total_duration_seconds: duration,
    sections: spokenSections(words).map((section, i) => ({
      ...section, label: '口播 ' + (i + 1), source_ref: source.id,
    })),
  };
}

export function talkingHeadScenePlan(project: ProductionProject) {
  const { source, duration } = talkingHeadRecording(project);
  return {
    version: '1.0',
    scenes: [{
      id: 'camera', type: 'talking_head', description: source.name, start_seconds: 0, end_seconds: duration,
      required_assets: [{ type: 'video', source: 'provided', source_asset_id: source.id, description: source.name }],
    }],
  };
}

export function talkingHeadEdit(project: ProductionProject) {
  const { start, end } = talkingHeadRecording(project);
  return {
    version: '1.0', render_runtime: 'remotion', renderer_family: 'presenter', composition_mode: 'templated',
    cuts: [{ id: 'camera', source: 'camera-visual', in_seconds: start, out_seconds: end, speed: 1 }],
    audio: { narration: { segments: [{ asset_id: 'camera-visual', start_seconds: 0 }] } },
    subtitles: { enabled: true, source: 'project-subtitles', style: 'sentence' },
  };
}

export function talkingHeadCaptions(project: ProductionProject, edit = project.artifacts?.edit_decisions): SubtitleDraft {
  const { start, end } = talkingHeadRecording(project);
  const cut = edit ? (edit.cuts as SourceCut[])[0]! : { in_seconds: start, out_seconds: end, speed: 1 };
  if (!(cut.in_seconds >= start && cut.out_seconds <= end && cut.out_seconds > cut.in_seconds)) {
    throw new Error('请在已转写的范围内选择入点和出点。');
  }
  if (!(cut.speed >= 0.5 && cut.speed <= 2)) throw new Error('原声口播支持 0.5 到 2 倍速。');
  const sections = project.artifacts!.script.sections as SpokenSection[];
  const cues = sections.flatMap(section => {
    const from = Math.max(cut.in_seconds, start + section.start_seconds);
    const to = Math.min(cut.out_seconds, start + section.end_seconds);
    if (to <= from) return [];
    return [{
      start: (from - cut.in_seconds) / cut.speed,
      end: (to - cut.in_seconds) / cut.speed,
      text: section.text,
    }];
  });
  if (!cues.length) throw new Error('这段视频没有口播字幕，请调整裁切时间。');
  return {
    cues: validateCues(cues, (cut.out_seconds - cut.in_seconds) / cut.speed),
    origin: 'transcription',
    fontSize: project.subtitleDraft?.fontSize ?? 36,
    position: project.subtitleDraft?.position ?? 'bottom-center',
  };
}
