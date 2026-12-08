import type { DetailedHTMLProps, HTMLAttributes } from 'react';
import type {
  NimiModelPillIntrinsicProps,
  NimiShellBootstrap,
  NimiShellIntrinsicProps,
  NimiStatusPillIntrinsicProps,
} from '@nimiplatform/app-shell';

declare global {
  const __OM_DESKTOP_BOOTSTRAP__: NimiShellBootstrap;
  const __OM_MOBILE_BOOTSTRAP__: NimiShellBootstrap;
}

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'nimi-shell': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & NimiShellIntrinsicProps;
      'nimi-status-pill': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & NimiStatusPillIntrinsicProps;
      'nimi-model-pill': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & NimiModelPillIntrinsicProps;
    }
  }
}

export {};
