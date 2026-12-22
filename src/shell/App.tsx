import { useEffect, useMemo, useState } from 'react';
import { waitForNimiShell } from '@nimiplatform/app-shell';
import { BacklotWorkspace } from '../production/backlot-workspace.js';
import { MontagePlatformProvider, downloadFile } from '../production/platform.js';
import {
  EMPTY_DESKTOP_SHELL_STATE,
  resolveDesktopShellState,
  subscribeNimiShellLifecycle,
  type DesktopShellState,
  type ShellResolveOptions,
} from './shell-state.js';

export function App() {
  const [shellState, setShellState] = useState<DesktopShellState>(EMPTY_DESKTOP_SHELL_STATE);

  useEffect(() => {
    let active = true;
    let cleanup: (() => void) | undefined;

    void waitForNimiShell().then((shell) => {
      if (!active) return;
      const sync = (options?: ShellResolveOptions) => {
        if (!active) return;
        setShellState((previous) => resolveDesktopShellState(shell, previous, options));
      };
      const handleRevoked = () => {
        if (!active) return;
        setShellState(EMPTY_DESKTOP_SHELL_STATE);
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
  }, []);

  const platform = useMemo(() => {
    if (!shellState.scope || !window.openMontageMedia) return null;
    return {
      kind: 'desktop' as const,
      connected: true,
      scope: shellState.scope,
      client: shellState.scope.client,
      media: window.openMontageMedia,
      deliverFile: downloadFile,
    };
  }, [shellState.scope]);

  if (!platform || !shellState.viewKey) {
    return null;
  }

  return (
    <MontagePlatformProvider key={shellState.viewKey} platform={platform}>
      <BacklotWorkspace />
    </MontagePlatformProvider>
  );
}
