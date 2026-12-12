import type {
  NimiAppScope,
  NimiAppSessionIssue,
  NimiAppSessionSnapshot,
  NimiShellElement,
} from '@nimiplatform/app-shell';

export const NIMI_SHELL_LIFECYCLE_EVENTS = [
  'nimi:ready',
  'nimi:scope-change',
  'nimi:state-change',
  'nimi:revoked',
] as const;

const REVOCATION_REASON_CODES = new Set([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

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

type ShellSnapshotSource = Pick<NimiShellElement, 'scope' | 'snapshot'>;

function isRevocationIssue(issue: NimiAppSessionIssue | null | undefined): boolean {
  return Boolean(issue?.reasonCode && REVOCATION_REASON_CODES.has(issue.reasonCode));
}

export function resolveDesktopShellState(
  shell: ShellSnapshotSource,
  previous: DesktopShellState = EMPTY_DESKTOP_SHELL_STATE,
  options: { revoked?: boolean } = {},
): DesktopShellState {
  if (options.revoked) {
    return EMPTY_DESKTOP_SHELL_STATE;
  }
  const snapshot: NimiAppSessionSnapshot | undefined = shell.snapshot;
  if (!snapshot) {
    if (!shell.scope) return EMPTY_DESKTOP_SHELL_STATE;
    if (previous.scope === shell.scope && previous.viewKey === shell.scope.viewKey) {
      return previous;
    }
    return { scope: shell.scope, viewKey: shell.scope.viewKey };
  }
  if (
    snapshot.pendingRevocation
    || isRevocationIssue(snapshot.issue)
    || snapshot.identity.status !== 'signed-in'
    || snapshot.identity.signal.aborted
    || snapshot.runtime.status !== 'connected'
  ) {
    return EMPTY_DESKTOP_SHELL_STATE;
  }
  const scope = shell.scope ?? snapshot.runtime.scope;
  if (!scope) {
    return EMPTY_DESKTOP_SHELL_STATE;
  }
  if (previous.scope === scope && previous.viewKey === scope.viewKey) {
    return previous;
  }
  return { scope, viewKey: scope.viewKey };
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
  options: { revoked?: boolean } = {},
): RemoteShellState {
  if (options.revoked) {
    return EMPTY_REMOTE_SHELL_STATE;
  }
  const snapshot: NimiAppSessionSnapshot | undefined = shell.snapshot;
  if (!snapshot) {
    if (!shell.scope) return EMPTY_REMOTE_SHELL_STATE;
    if (
      previous.scope === shell.scope
      && previous.connected
      && previous.viewKey === shell.scope.viewKey
    ) {
      return previous;
    }
    return { scope: shell.scope, connected: true, viewKey: shell.scope.viewKey };
  }
  if (
    snapshot.pendingRevocation
    || isRevocationIssue(snapshot.issue)
    || snapshot.identity.status !== 'signed-in'
    || snapshot.identity.signal.aborted
  ) {
    return EMPTY_REMOTE_SHELL_STATE;
  }
  const identity = JSON.stringify([snapshot.identity.viewKey, snapshot.identity.user?.accountId]);
  if (snapshot.runtime.status === 'connected') {
    const scope = snapshot.runtime.scope;
    const viewKey = kind === 'android' ? androidViewKey(identity, scope) : snapshot.webView?.viewKey ?? scope.viewKey;
    if (previous.scope === scope && previous.connected && previous.viewKey === viewKey) {
      return previous;
    }
    return { scope, connected: true, viewKey };
  }
  if (kind === 'web') {
    if (
      snapshot.webView !== null
      && previous.scope !== null
      && previous.viewKey === snapshot.webView.viewKey
    ) {
      if (!previous.connected) return previous;
      return { scope: previous.scope, connected: false, viewKey: previous.viewKey };
    }
    return EMPTY_REMOTE_SHELL_STATE;
  }
  if (
    snapshot.runtime.status !== 'unavailable'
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
    onSync: () => void;
    onRevoked: () => void;
  },
): () => void {
  shell.addEventListener('nimi:ready', handlers.onSync);
  shell.addEventListener('nimi:scope-change', handlers.onSync);
  shell.addEventListener('nimi:state-change', handlers.onSync);
  shell.addEventListener('nimi:revoked', handlers.onRevoked);
  return () => {
    shell.removeEventListener('nimi:ready', handlers.onSync);
    shell.removeEventListener('nimi:scope-change', handlers.onSync);
    shell.removeEventListener('nimi:state-change', handlers.onSync);
    shell.removeEventListener('nimi:revoked', handlers.onRevoked);
  };
}
