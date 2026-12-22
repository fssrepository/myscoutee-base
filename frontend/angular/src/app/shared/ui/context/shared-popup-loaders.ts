// These paths are also the logical module IDs in the startup bundle manifest.
export const SHARED_POPUPS = {
  DEMO_BOOTSTRAP_SELECTOR: 'src/app/shared/ui/components/demo-bootstrap-selector/demo-bootstrap-selector.component.ts',
  ENTRY_AUTH: 'src/app/entry/components/entry-firebase-auth-popup/entry-firebase-auth-popup.component.ts',
  APP_SETUP: 'src/app/shared/ui/components/app-setup-popup/app-setup-popup.component.ts',
  DOCUMENT_VIEWER: 'src/app/shared/ui/components/document-viewer/document-viewer.component.ts'
} as const;

export const SHARED_POPUP_LOADERS = {
  [SHARED_POPUPS.DEMO_BOOTSTRAP_SELECTOR]: () => import('../components/demo-bootstrap-selector/demo-bootstrap-selector.component'),
  [SHARED_POPUPS.ENTRY_AUTH]: () => import('../../../entry/components/entry-firebase-auth-popup/entry-firebase-auth-popup.component'),
  [SHARED_POPUPS.APP_SETUP]: () => import('../components/app-setup-popup/app-setup-popup.component'),
  [SHARED_POPUPS.DOCUMENT_VIEWER]: () => import('../components/document-viewer/document-viewer.component')
};
