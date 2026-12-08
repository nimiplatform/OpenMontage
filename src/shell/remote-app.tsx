import { StrictMode, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { waitForNimiShell } from '@nimiplatform/app-shell';
import { BacklotWorkspace } from '../production/backlot-workspace.js';
import { MontagePlatformProvider, downloadFile } from '../production/platform.js';
import { createRemoteMedia } from '../production/remote-media.js';
import {
  EMPTY_REMOTE_SHELL_STATE,
  resolveRemoteShellState,
  subscribeNimiShellLifecycle,
  type RemoteShellState,
} from './shell-state.js';
import '../styles.css';
import './remote.css';

function RemoteWorkspace({ kind }: { kind: 'web' | 'android' }) {
  const [shellState, setShellState] = useState<RemoteShellState>(EMPTY_REMOTE_SHELL_STATE);
  const [deliveryStatus, setDeliveryStatus] = useState('');

  useEffect(() => {
    let active = true;
    let cleanup: (() => void) | undefined;

    void waitForNimiShell().then((shell) => {
      if (!active) return;
      const sync = () => {
        if (!active) return;
        setShellState((previous) => resolveRemoteShellState(shell, previous, kind));
      };
      const handleRevoked = () => {
        if (!active) return;
        setDeliveryStatus('');
        setShellState(EMPTY_REMOTE_SHELL_STATE);
      };
      sync();
      cleanup = subscribeNimiShellLifecycle(shell, {
        onSync: sync,
        onRevoked: handleRevoked,
      });
    });

    return () => {
      active = false;
      cleanup?.();
    };
  }, [kind]);

  useEffect(() => {
    if (!shellState.scope) {
      setDeliveryStatus('');
    }
  }, [shellState.scope]);

  const { scope, connected, viewKey } = shellState;
  const media = useMemo(() => (scope ? createRemoteMedia(scope) : undefined), [scope]);

  const platform = useMemo(
    () =>
      scope && media
        ? {
            kind,
            connected,
            scope,
            client: scope.client,
            media,
            deliverFile: async (blob: Blob, name: string) => {
              scope.signal.throwIfAborted();
              if (kind === 'android') {
                setDeliveryStatus('正在准备保存到设备的文件…');
                try {
                  const { deliverAndroidMedia } = await import('./android-media.js');
                  await deliverAndroidMedia(blob, name, scope.signal);
                  setDeliveryStatus('文件已保存到所选位置。');
                } catch (cause) {
                  setDeliveryStatus('');
                  throw cause;
                }
              } else {
                await downloadFile(blob, name);
              }
            },
          }
        : undefined,
    [scope, media, kind, connected],
  );

  if (!platform || !viewKey) {
    return null;
  }

  return (
    <>
      {deliveryStatus && (
        <p className="montage-workspace-note" role="status">
          {deliveryStatus}
        </p>
      )}
      {!connected && (
        <section className="montage-connect" role="status">
          <p>
            {kind === 'web'
              ? '正在等待电脑连接。当前草稿会保留，连接后可以继续生成与保存。'
              : '请连接运行 OpenMontage 的电脑。当前草稿会保留，连接后可以继续制作。'}
          </p>
        </section>
      )}
      <MontagePlatformProvider key={viewKey} platform={platform}>
        <BacklotWorkspace connectionControl={<nimi-status-pill variant="pill" align="end" />} />
      </MontagePlatformProvider>
    </>
  );
}

export function mountRemoteMontage(kind: 'web' | 'android') {
  document.body.classList.add('montage-remote');
  const root = createRoot(document.getElementById('root')!);
  root.render(
    <StrictMode>
      <RemoteWorkspace kind={kind} />
    </StrictMode>,
  );
  return () => {
    root.unmount();
  };
}
