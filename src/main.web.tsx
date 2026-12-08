import { mountRemoteMontage } from './shell/remote-app.js';

const dispose = mountRemoteMontage('web');
if (import.meta.hot) {
  import.meta.hot.dispose(dispose);
}
