import type { NimiRemoteAppConfig } from '@nimiplatform/app-shell';
import {
  createMobileNimiAppSession,
  ensureNimiShellMounted,
  installNimiShellPreload,
} from '@nimiplatform/app-shell/mobile';
import { mountRemoteMontage } from './shell/remote-app.js';

declare const __NIMI_APP_MOBILE_CONFIG__: Omit<NimiRemoteAppConfig, 'fetch' | 'credentialMode'>;

if (typeof document !== 'undefined' && !document.getElementById('nimi-shell-bootstrap')) {
  const script = document.createElement('script');
  script.type = 'application/json';
  script.id = 'nimi-shell-bootstrap';
  script.textContent = JSON.stringify(__OM_MOBILE_BOOTSTRAP__);
  document.head.appendChild(script);
}

const preload = installNimiShellPreload(window, { bootstrap: __OM_MOBILE_BOOTSTRAP__ });
const shell = ensureNimiShellMounted(document);
const session = createMobileNimiAppSession({
  ...__NIMI_APP_MOBILE_CONFIG__,
  enableTunnel: true,
  remoteAccess: __OM_MOBILE_BOOTSTRAP__.remoteAccess,
});
shell?.attachSession(session, { autoStart: true });

const dispose = mountRemoteMontage('android');
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    dispose();
    session.dispose();
    preload.uninstall();
  });
}
