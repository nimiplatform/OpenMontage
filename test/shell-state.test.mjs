import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const testRoot = path.resolve('.nimi/local/test/shell-state');
await mkdir(testRoot, { recursive: true });
await build({
  entryPoints: ['src/shell/shell-state.ts'],
  outdir: testRoot,
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  outExtension: { '.js': '.mjs' },
});
const {
  EMPTY_DESKTOP_SHELL_STATE,
  EMPTY_REMOTE_SHELL_STATE,
  NIMI_SHELL_LIFECYCLE_EVENTS,
  resolveDesktopShellState,
  resolveRemoteShellState,
  subscribeNimiShellLifecycle,
} = await import(pathToFileURL(path.join(testRoot, 'shell-state.mjs')));

function makeScope(viewKey) {
  return {
    client: {},
    signal: new AbortController().signal,
    viewKey,
  };
}

test('subscribeNimiShellLifecycle binds only canonical @nimiplatform/app-shell events and cleans them up', () => {
  const added = [];
  const removed = [];
  const listeners = new Map();
  const fakeShell = {
    addEventListener(type, fn) {
      added.push(type);
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      removed.push(type);
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };

  let syncCount = 0;
  let revokedCount = 0;
  const dispose = subscribeNimiShellLifecycle(fakeShell, {
    onSync: () => {
      syncCount += 1;
    },
    onRevoked: () => {
      revokedCount += 1;
    },
  });

  assert.deepEqual(added, [...NIMI_SHELL_LIFECYCLE_EVENTS]);
  assert.deepEqual(added, [
    'nimi:ready',
    'nimi:scope-change',
    'nimi:state-change',
    'nimi:revoked',
  ]);

  listeners.get('nimi:ready')();
  listeners.get('nimi:scope-change')();
  listeners.get('nimi:state-change')();
  listeners.get('nimi:revoked')();
  assert.equal(syncCount, 3);
  assert.equal(revokedCount, 1);

  dispose();
  assert.deepEqual(removed, added);
  assert.equal(listeners.size, 0);
});

test('desktop shell state mounts when signed-in & connected and unmounts on sign-out, disconnect, or revoke', () => {
  const scope1 = makeScope('connection-1');
  const scope2 = makeScope('connection-2');

  const signedOut = resolveDesktopShellState({
    scope: null,
    snapshot: {
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      pendingRevocation: false,
      revoked: false,
      view: null,
      webView: null,
    },
  });
  assert.deepEqual(signedOut, EMPTY_DESKTOP_SHELL_STATE);

  const connected = resolveDesktopShellState({
    scope: scope1,
    snapshot: {
      identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
      runtime: { status: 'connected', scope: scope1 },
      busy: 'none',
      issue: null,
      pendingRevocation: false,
      revoked: false,
      view: { viewKey: scope1.viewKey, scope: scope1 },
      webView: null,
    },
  });
  assert.equal(connected.scope, scope1);
  assert.equal(connected.viewKey, 'connection-1');

  const rebound = resolveDesktopShellState(
    {
      scope: scope2,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-2', signal: scope2.signal },
        runtime: { status: 'connected', scope: scope2 },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: scope2.viewKey, scope: scope2 },
        webView: null,
      },
    },
    connected,
  );
  assert.equal(rebound.scope, scope2);
  assert.equal(rebound.viewKey, 'connection-2');

  const revoked = resolveDesktopShellState(
    {
      scope: scope2,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-2', signal: scope2.signal },
        runtime: { status: 'connected', scope: scope2 },
        busy: 'none',
        issue: { area: 'runtime', message: 'Paused', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
        pendingRevocation: false,
        revoked: true,
        view: null,
        webView: null,
      },
    },
    rebound,
  );
  assert.deepEqual(revoked, EMPTY_DESKTOP_SHELL_STATE);
});

test('remote web shell state retains transient disconnects for same webView but clears on sign-out, manual disconnect, and revoke', () => {
  const scope1 = makeScope('connection-1');
  const scope2 = makeScope('connection-2');

  const connected = resolveRemoteShellState(
    {
      scope: scope1,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'connected', scope: scope1 },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: 'web-1-1', scope: scope1 },
        webView: { viewKey: 'web-1-1', scope: scope1 },
      },
    },
    EMPTY_REMOTE_SHELL_STATE,
    'web',
  );
  assert.equal(connected.scope, scope1);
  assert.equal(connected.connected, true);
  assert.equal(connected.viewKey, 'web-1-1');

  // Transient disconnect keeps retained draft with same webView.viewKey.
  const recovering = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'recovering' },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: 'web-1-1', scope: null },
        webView: { viewKey: 'web-1-1', scope: null },
      },
    },
    connected,
    'web',
  );
  assert.equal(recovering.scope, scope1);
  assert.equal(recovering.connected, false);
  assert.equal(recovering.viewKey, 'web-1-1');

  // Reconnect on same webView updates scope without resetting viewKey.
  const reconnected = resolveRemoteShellState(
    {
      scope: scope2,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'connected', scope: scope2 },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: 'web-1-1', scope: scope2 },
        webView: { viewKey: 'web-1-1', scope: scope2 },
      },
    },
    recovering,
    'web',
  );
  assert.equal(reconnected.scope, scope2);
  assert.equal(reconnected.connected, true);
  assert.equal(reconnected.viewKey, 'web-1-1');

  // Manual disconnect drops webView -> must unmount and clear scope.
  const manualDisconnect = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
      },
    },
    reconnected,
    'web',
  );
  assert.deepEqual(manualDisconnect, EMPTY_REMOTE_SHELL_STATE);

  // Sign-out -> must unmount and clear scope.
  const signedOut = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
      },
    },
    reconnected,
    'web',
  );
  assert.deepEqual(signedOut, EMPTY_REMOTE_SHELL_STATE);

  // Revocation -> must unmount and clear scope even if webView wasn't cleared yet.
  const revoked = resolveRemoteShellState(
    {
      scope: scope2,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'connected', scope: scope2 },
        busy: 'none',
        issue: null,
        pendingRevocation: true,
        revoked: true,
        view: null,
        webView: null,
      },
    },
    reconnected,
    'web',
  );
  assert.deepEqual(revoked, EMPTY_REMOTE_SHELL_STATE);
});

test('remote android shell state retains background pause for same identity but clears on sign-out, unavailable, or revoke', () => {
  const scope1 = makeScope('connection-1');
  const connected = resolveRemoteShellState(
    {
      scope: scope1,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'connected', scope: scope1 },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: scope1.viewKey, scope: scope1 },
        webView: null,
      },
    },
    EMPTY_REMOTE_SHELL_STATE,
    'android',
  );
  assert.equal(connected.scope, scope1);
  assert.equal(connected.connected, true);
  assert.ok(connected.viewKey);

  const backgroundPaused = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
      },
    },
    connected,
    'android',
  );
  assert.equal(backgroundPaused.scope, scope1);
  assert.equal(backgroundPaused.connected, false);
  assert.equal(backgroundPaused.viewKey, connected.viewKey);

  const unavailable = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: null, viewKey: 'identity-1', signal: scope1.signal },
        runtime: { status: 'unavailable' },
        busy: 'none',
        issue: { area: 'runtime', message: 'Not admitted', reasonCode: 'RUNTIME_CLIENT_NOT_ADMITTED' },
        pendingRevocation: false,
        revoked: true,
        view: null,
        webView: null,
      },
    },
    backgroundPaused,
    'android',
  );
  assert.deepEqual(unavailable, EMPTY_REMOTE_SHELL_STATE);
});

test('Android retains drafts only for the same account, PC and source revision', () => {
  const signal = new AbortController().signal;
  const resolve = (previous, bindingId, sourceRevision, accountId = 'one') => {
    const scope = { ...makeScope(crypto.randomUUID()), client: { primary: { bindingId }, sourceRevision } };
    return resolveRemoteShellState({ scope, snapshot: {
      identity: { status: 'signed-in', viewKey: 'identity', user: { accountId }, signal },
      runtime: { status: 'connected', scope }, revoked: false, view: { viewKey: scope.viewKey, scope }, webView: null,
    } }, previous, 'android');
  };
  const first = resolve(EMPTY_REMOTE_SHELL_STATE, 'pc-a', 1);
  assert.equal(resolve(first, 'pc-a', 1).viewKey, first.viewKey);
  assert.notEqual(resolve(first, 'pc-b', 1).viewKey, first.viewKey);
  assert.notEqual(resolve(first, 'pc-a', 2).viewKey, first.viewKey);
  assert.notEqual(resolve(first, 'pc-a', 1, 'two').viewKey, first.viewKey);
});

test('Android manual-disconnect clears workspace immediately and does not retain aborted scope', () => {
  const identitySignal = new AbortController().signal;
  const scopeController = new AbortController();
  const scope1 = {
    client: { primary: { bindingId: 'pc-a' }, sourceRevision: 1 },
    signal: scopeController.signal,
    viewKey: 'connection-1',
  };
  const connected = resolveRemoteShellState(
    {
      scope: scope1,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'connected', scope: scope1 },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: scope1.viewKey, scope: scope1 },
        webView: null,
      },
    },
    EMPTY_REMOTE_SHELL_STATE,
    'android',
  );
  assert.equal(connected.scope, scope1);
  assert.equal(connected.connected, true);

  // Explicit manual disconnect aborts the peer scope and sets runtime.reason = 'manual-disconnect'.
  scopeController.abort();
  const manualDisconnected = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'disconnected', reason: 'manual-disconnect' },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
      },
    },
    connected,
    'android',
  );
  assert.deepEqual(manualDisconnected, EMPTY_REMOTE_SHELL_STATE);

  // Explicit runtime.reason = 'signed-out' also clears immediately.
  const explicitSignedOutReason = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
      },
    },
    connected,
    'android',
  );
  assert.deepEqual(explicitSignedOutReason, EMPTY_REMOTE_SHELL_STATE);

  // Even via nimi:scope-change detail alone, manual-disconnect / revoked / signed-out retire immediately.
  for (const reason of ['manual-disconnect', 'revoked', 'signed-out']) {
    const retired = resolveRemoteShellState(
      {
        scope: null,
        snapshot: {
          identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
          runtime: { status: 'disconnected' },
          busy: 'none',
          issue: null,
          pendingRevocation: false,
          revoked: false,
          view: null,
          webView: null,
        },
      },
      connected,
      'android',
      { scopeChange: { scope: null, viewKey: null, retained: false, reason } },
    );
    assert.deepEqual(retired, EMPTY_REMOTE_SHELL_STATE);
  }
});

test('Android background suspend retains workspace with connected=false across session-changed, connecting, and recovering', () => {
  const identitySignal = new AbortController().signal;
  const scopeController = new AbortController();
  const scope1 = {
    client: { primary: { bindingId: 'pc-a' }, sourceRevision: 1 },
    signal: scopeController.signal,
    viewKey: 'connection-1',
  };
  const connected = resolveRemoteShellState(
    {
      scope: scope1,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'connected', scope: scope1 },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: scope1.viewKey, scope: scope1 },
        webView: null,
      },
    },
    EMPTY_REMOTE_SHELL_STATE,
    'android',
  );

  // App backgrounding suspends the runtime peer without setting runtime.reason or issue.
  // @nimiplatform/app-shell dispatches nimi:scope-change with reason='session-changed' when webView is null.
  scopeController.abort();
  const suspended = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
      },
    },
    connected,
    'android',
    { scopeChange: { scope: null, viewKey: null, retained: false, reason: 'session-changed' } },
  );
  assert.equal(suspended.scope, scope1);
  assert.equal(suspended.connected, false);
  assert.equal(suspended.viewKey, connected.viewKey);

  for (const status of ['connecting', 'recovering']) {
    const resuming = resolveRemoteShellState(
      {
        scope: null,
        snapshot: {
          identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
          runtime: { status },
          busy: 'none',
          issue: null,
          pendingRevocation: false,
          revoked: false,
          view: null,
          webView: null,
        },
      },
      suspended,
      'android',
    );
    assert.equal(resuming.scope, scope1);
    assert.equal(resuming.connected, false);
    assert.equal(resuming.viewKey, connected.viewKey);
  }
});

test('Android clears workspace whenever snapshot.issue is non-null or pendingRevocation/revoked occurs', () => {
  const identitySignal = new AbortController().signal;
  const scope1 = {
    client: { primary: { bindingId: 'pc-a' }, sourceRevision: 1 },
    signal: new AbortController().signal,
    viewKey: 'connection-1',
  };
  const connected = resolveRemoteShellState(
    {
      scope: scope1,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'connected', scope: scope1 },
        busy: 'none',
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: { viewKey: scope1.viewKey, scope: scope1 },
        webView: null,
      },
    },
    EMPTY_REMOTE_SHELL_STATE,
    'android',
  );

  // Non-revocation runtime issue (e.g. DIRECT_CONNECTION_UNAVAILABLE) must NOT retain on Android.
  const disconnectedWithIssue = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: { area: 'runtime', message: 'Could not reconnect to the primary PC.', reasonCode: 'DIRECT_CONNECTION_UNAVAILABLE' },
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
      },
    },
    connected,
    'android',
  );
  assert.deepEqual(disconnectedWithIssue, EMPTY_REMOTE_SHELL_STATE);

  // pendingRevocation clears immediately even if runtime has not disconnected yet.
  const pendingRevoke = resolveRemoteShellState(
    {
      scope: scope1,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'connected', scope: scope1 },
        busy: 'none',
        issue: null,
        pendingRevocation: true,
        revoked: true,
        view: null,
        webView: null,
      },
    },
    connected,
    'android',
  );
  assert.deepEqual(pendingRevoke, EMPTY_REMOTE_SHELL_STATE);

  // Revocation issue clears immediately.
  const revokedIssue = resolveRemoteShellState(
    {
      scope: null,
      snapshot: {
        identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identitySignal },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: { area: 'runtime', message: 'Source paused', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
        pendingRevocation: false,
        revoked: true,
        view: null,
        webView: null,
      },
    },
    connected,
    'android',
  );
  assert.deepEqual(revokedIssue, EMPTY_REMOTE_SHELL_STATE);
});

test('subscribeNimiShellLifecycle threads nimi:scope-change detail and handles state-change-only signed-out after manual-disconnect or revoke', () => {
  const identityController = new AbortController();
  const scope1 = {
    client: { primary: { bindingId: 'pc-a' }, sourceRevision: 1 },
    signal: new AbortController().signal,
    viewKey: 'connection-1',
  };
  const listeners = new Map();
  const shell = {
    scope: scope1,
    snapshot: {
      identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-1', signal: identityController.signal },
      runtime: { status: 'connected', scope: scope1 },
      busy: 'none',
      issue: null,
      pendingRevocation: false,
      revoked: false,
      view: { viewKey: scope1.viewKey, scope: scope1 },
      webView: null,
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };

  let state = EMPTY_REMOTE_SHELL_STATE;
  const dispose = subscribeNimiShellLifecycle(shell, {
    onSync: (options) => {
      state = resolveRemoteShellState(shell, state, 'android', options);
    },
    onRevoked: () => {
      state = EMPTY_REMOTE_SHELL_STATE;
    },
  });

  // Initial sync connects.
  listeners.get('nimi:ready')();
  assert.equal(state.scope, scope1);
  assert.equal(state.connected, true);

  // 1) Explicit manual-disconnect via nimi:scope-change + nimi:state-change.
  shell.scope = null;
  shell.snapshot = {
    ...shell.snapshot,
    runtime: { status: 'disconnected', reason: 'manual-disconnect' },
    view: null,
  };
  listeners.get('nimi:scope-change')({
    detail: { scope: null, viewKey: null, retained: false, reason: 'manual-disconnect' },
  });
  assert.deepEqual(state, EMPTY_REMOTE_SHELL_STATE);
  listeners.get('nimi:state-change')({ detail: { snapshot: shell.snapshot } });
  assert.deepEqual(state, EMPTY_REMOTE_SHELL_STATE);

  // 2) Subsequent explicit signed-out fires ONLY nimi:state-change (scope was already null).
  identityController.abort();
  shell.snapshot = {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected', reason: 'signed-out' },
    busy: 'sign-out',
    issue: null,
    pendingRevocation: false,
    webView: null,
  };
  listeners.get('nimi:state-change')({ detail: { snapshot: shell.snapshot } });
  assert.deepEqual(state, EMPTY_REMOTE_SHELL_STATE);

  // 3) Reconnect, revoke, then nimi:state-change-only signed-out -> remains cleanly EMPTY_REMOTE_SHELL_STATE.
  const identityController2 = new AbortController();
  const scope2 = {
    client: { primary: { bindingId: 'pc-a' }, sourceRevision: 1 },
    signal: new AbortController().signal,
    viewKey: 'connection-2',
  };
  shell.scope = scope2;
  shell.snapshot = {
    identity: { status: 'signed-in', user: { accountId: 'acct-1' }, viewKey: 'identity-2', signal: identityController2.signal },
    runtime: { status: 'connected', scope: scope2 },
    busy: 'none',
    issue: null,
    pendingRevocation: false,
    revoked: false,
    view: { viewKey: scope2.viewKey, scope: scope2 },
    webView: null,
  };
  listeners.get('nimi:scope-change')({
    detail: { scope: scope2, viewKey: scope2.viewKey, retained: false, reason: 'connected' },
  });
  assert.equal(state.scope, scope2);
  assert.equal(state.connected, true);

  shell.scope = null;
  shell.snapshot = {
    ...shell.snapshot,
    runtime: { status: 'unavailable' },
    issue: null, revoked: true, view: null,
  };
  listeners.get('nimi:revoked')({ detail: { reasonCode: 'RUNTIME_CLIENT_NOT_ADMITTED' } });
  assert.deepEqual(state, EMPTY_REMOTE_SHELL_STATE);

  // Follow-up nimi:state-change-only explicit signed-out.
  identityController2.abort();
  shell.snapshot = {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected', reason: 'signed-out' },
    busy: 'none',
    issue: null,
    pendingRevocation: false,
    revoked: false,
    view: null,
    webView: null,
  };
  listeners.get('nimi:state-change')({ detail: { snapshot: shell.snapshot } });
  assert.deepEqual(state, EMPTY_REMOTE_SHELL_STATE);

  dispose();
});
