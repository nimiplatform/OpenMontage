import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiScopeChangeReason,
  NimiShellElement,
  NimiShellEvents,
} from '@nimiplatform/app-shell';

export const NIMI_SHELL_LIFECYCLE_EVENTS = [
  'nimi:ready',
  'nimi:scope-change',
  'nimi:state-change',
  'nimi:revoked',
] as const;

const EXPLICIT_RETIRE_SCOPE_REASONS = new Set<NimiScopeChangeReason>([
  'manual-disconnect',
  'revoked',
  'signed-out',
]);

export type NimiScopeChangeDetail = NimiShellEvents['nimi:scope-change']['detail'];

export type ShellResolveOptions = Readonly<{
  revoked?: boolean;
  scopeChange?: Partial<NimiScopeChangeDetail>;
}>;

export type DesktopShellState = Readonly<{
  scope: NimiAppScope | null;
  viewKey: string | null;
}>;

export type RemoteShellState = Readonly<{
  scope: NimiAppScope | null;
  connected: boolean;
  viewKey: string | null;
}>;

export const EMPTY_DESKTOP_SHELL_STATE: DesktopShellState = Object.freeze({
  scope: null,
  viewKey: null,
});

export const EMPTY_REMOTE_SHELL_STATE: RemoteShellState = Object.freeze({
  scope: null,
  connected: false,
  viewKey: null,
});

type ShellSnapshotSource = Pick<NimiShellElement, 'snapshot'>;

function isExplicitRetireScopeReason(reason: NimiScopeChangeReason | undefined): boolean {
  return Boolean(reason && EXPLICIT_RETIRE_SCOPE_REASONS.has(reason));
}

function isExplicitRuntimeDisconnect(runtime: NimiAppSessionSnapshot['runtime']): boolean {
  return (
    (runtime.status === 'disconnected' || runtime.status === 'unavailable')
    && (runtime.reason === 'manual-disconnect' || runtime.reason === 'signed-out')
  );
}

export function resolveDesktopShellState(
  shell: ShellSnapshotSource,
  previous: DesktopShellState = EMPTY_DESKTOP_SHELL_STATE,
  options: ShellResolveOptions = {},
): DesktopShellState {
  if (options.revoked || isExplicitRetireScopeReason(options.scopeChange?.reason)) {
    return EMPTY_DESKTOP_SHELL_STATE;
  }
  const { view, identity, revoked } = shell.snapshot;
  if (revoked || !view?.scope || identity.status !== 'signed-in' || identity.signal.aborted) {
    return EMPTY_DESKTOP_SHELL_STATE;
  }
  if (previous.scope === view.scope && previous.viewKey === view.viewKey) return previous;
  return { scope: view.scope, viewKey: view.viewKey };
}

function androidViewKey(identity: string, scope: NimiAppScope) {
  const client = scope.client as NimiAppScope['client'] & {
    primary?: { bindingId?: string };
    sourceRevision?: number | string;
  };
  return JSON.stringify([identity, client.primary?.bindingId, client.sourceRevision]);
}

export function resolveRemoteShellState(
  shell: ShellSnapshotSource,
  previous: RemoteShellState,
  kind: 'web' | 'android',
  options: ShellResolveOptions = {},
): RemoteShellState {
  if (options.revoked || isExplicitRetireScopeReason(options.scopeChange?.reason)) {
    return EMPTY_REMOTE_SHELL_STATE;
  }
  const { snapshot } = shell;
  if (
    snapshot.revoked
    || isExplicitRuntimeDisconnect(snapshot.runtime)
    || snapshot.identity.status !== 'signed-in'
    || snapshot.identity.signal.aborted
  ) {
    return EMPTY_REMOTE_SHELL_STATE;
  }
  if (kind === 'android' && snapshot.issue != null) {
    return EMPTY_REMOTE_SHELL_STATE;
  }
  const identity = JSON.stringify([snapshot.identity.viewKey, snapshot.identity.user?.accountId]);
  if (snapshot.view?.scope) {
    const scope = snapshot.view.scope;
    const viewKey = kind === 'android' ? androidViewKey(identity, scope) : snapshot.view.viewKey;
    if (previous.scope === scope && previous.connected && previous.viewKey === viewKey) {
      return previous;
    }
    return { scope, connected: true, viewKey };
  }
  if (kind === 'web') {
    if (
      snapshot.view !== null
      && previous.scope !== null
      && previous.viewKey === snapshot.view.viewKey
    ) {
      if (!previous.connected) return previous;
      return { scope: previous.scope, connected: false, viewKey: previous.viewKey };
    }
    return EMPTY_REMOTE_SHELL_STATE;
  }
  const androidBackgroundSuspended =
    (snapshot.runtime.status === 'disconnected' && !snapshot.runtime.reason)
    || snapshot.runtime.status === 'connecting'
    || snapshot.runtime.status === 'recovering';
  if (
    androidBackgroundSuspended
    && !snapshot.issue
    && previous.scope !== null
    && previous.viewKey === androidViewKey(identity, previous.scope)
  ) {
    if (!previous.connected) return previous;
    return { scope: previous.scope, connected: false, viewKey: previous.viewKey };
  }
  return EMPTY_REMOTE_SHELL_STATE;
}

export function subscribeNimiShellLifecycle(
  shell: Pick<NimiShellElement, 'addEventListener' | 'removeEventListener'>,
  handlers: {
    onSync: (options?: ShellResolveOptions) => void;
    onRevoked: () => void;
    onScopeChange?: (detail: NimiScopeChangeDetail | undefined) => void;
  },
): () => void {
  const handleReady = () => {
    handlers.onSync();
  };
  const handleScopeChange = (event?: NimiShellEvents['nimi:scope-change']) => {
    const detail = event?.detail;
    if (handlers.onScopeChange) {
      handlers.onScopeChange(detail);
      return;
    }
    handlers.onSync(detail ? { scopeChange: detail } : undefined);
  };
  const handleStateChange = () => {
    handlers.onSync();
  };
  const handleRevoked = () => {
    handlers.onRevoked();
  };
  shell.addEventListener('nimi:ready', handleReady);
  shell.addEventListener('nimi:scope-change', handleScopeChange);
  shell.addEventListener('nimi:state-change', handleStateChange);
  shell.addEventListener('nimi:revoked', handleRevoked);
  return () => {
    shell.removeEventListener('nimi:ready', handleReady);
    shell.removeEventListener('nimi:scope-change', handleScopeChange);
    shell.removeEventListener('nimi:state-change', handleStateChange);
    shell.removeEventListener('nimi:revoked', handleRevoked);
  };
}
