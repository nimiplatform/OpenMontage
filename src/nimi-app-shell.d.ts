import type { DetailedHTMLProps, HTMLAttributes } from 'react';
import type {
  NimiShellBootstrap,
  NimiShellIntrinsicProps,
} from '@nimiplatform/app-shell';

declare global {
  const __OM_DESKTOP_BOOTSTRAP__: NimiShellBootstrap;
  const __OM_MOBILE_BOOTSTRAP__: NimiShellBootstrap;
}

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'nimi-shell': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & NimiShellIntrinsicProps;
    }
  }
}

export {};
