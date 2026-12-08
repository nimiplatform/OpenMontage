import { useEffect, useRef } from 'react';
import { getNimiShell } from '@nimiplatform/app-shell';
import { X } from 'lucide-react';
import { useMontagePlatform } from './platform.js';

export function AIConfigPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { connected } = useMontagePlatform();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  if (!open) return null;

  const openSlot = (slotId: string) => {
    dialogRef.current?.close();
    onClose();
    getNimiShell()?.openModelDrawer(slotId);
  };

  return (
    <dialog
      ref={dialogRef}
      className="om-ai-dialog"
      aria-label="AI 设置"
      onClickCapture={(event) => {
        const target = event.target;
        const slotId = target instanceof Element ? target.closest('nimi-model-pill')?.getAttribute('slot-id') : null;
        if (slotId) {
          event.stopPropagation();
          openSlot(slotId);
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="om-ai-dialog-head">
        <h2>AI 设置 · 模型槽位</h2>
        <button type="button" className="bl-button" aria-label="关闭 AI 设置" onClick={onClose}>
          <X size={16} />
          关闭
        </button>
      </div>
      <div className="om-ai-dialog-body">
        {!connected ? (
          <p role="status" className="om-ai-dialog-lead">
            连接电脑后可以继续设置模型。
          </p>
        ) : (
          <>
            <p className="om-ai-dialog-lead">
              选择剧本、配图、旁白、转写、视频和配乐所使用的 Nimi 模型槽位。点击任意槽位将打开 Nimi 模型抽屉。
            </p>
            <div className="om-ai-slot-grid">
              <div className="om-ai-slot-card">
                <div className="om-ai-slot-card-head">
                  <strong>剧本与分镜规划</strong>
                  <code>text.generate</code>
                </div>
                <p>编写并修订剧本、分镜方案和制作阶段产物。</p>
                <div className="om-ai-slot-card-actions">
                  <nimi-model-pill slot-id="main" />
                  <button type="button" className="bl-button" onClick={() => openSlot('main')}>
                    配置槽位
                  </button>
                </div>
              </div>

              <div className="om-ai-slot-card">
                <div className="om-ai-slot-card-head">
                  <strong>分镜配图</strong>
                  <code>image.generate</code>
                </div>
                <p>为每个分镜生成配图素材。</p>
                <div className="om-ai-slot-card-actions">
                  <nimi-model-pill slot-id="image" />
                  <button type="button" className="bl-button" onClick={() => openSlot('image')}>
                    配置槽位
                  </button>
                </div>
              </div>

              <div className="om-ai-slot-card">
                <div className="om-ai-slot-card-head">
                  <strong>场景旁白</strong>
                  <code>audio.synthesize</code>
                </div>
                <p>为每个场景合成旁白配音。</p>
                <div className="om-ai-slot-card-actions">
                  <nimi-model-pill slot-id="narration" />
                  <button type="button" className="bl-button" onClick={() => openSlot('narration')}>
                    配置槽位
                  </button>
                </div>
              </div>

              <div className="om-ai-slot-card">
                <div className="om-ai-slot-card-head">
                  <strong>源素材转写</strong>
                  <code>audio.transcribe</code>
                </div>
                <p>将导入的视频与音频转写为文字供方案规划使用。</p>
                <div className="om-ai-slot-card-actions">
                  <nimi-model-pill slot-id="transcribe" />
                  <button type="button" className="bl-button" onClick={() => openSlot('transcribe')}>
                    配置槽位
                  </button>
                </div>
              </div>

              <div className="om-ai-slot-card">
                <div className="om-ai-slot-card-head">
                  <strong>场景视频生成</strong>
                  <code>video.generate</code>
                </div>
                <p>按分镜描述或首帧参考图生成视频片段。</p>
                <div className="om-ai-slot-card-actions">
                  <nimi-model-pill slot-id="video" />
                  <button type="button" className="bl-button" onClick={() => openSlot('video')}>
                    配置槽位
                  </button>
                </div>
              </div>

              <div className="om-ai-slot-card">
                <div className="om-ai-slot-card-head">
                  <strong>配乐生成</strong>
                  <code>music.generate</code>
                </div>
                <p>为短片生成背景配乐。</p>
                <div className="om-ai-slot-card-actions">
                  <nimi-model-pill slot-id="music" />
                  <button type="button" className="bl-button" onClick={() => openSlot('music')}>
                    配置槽位
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
