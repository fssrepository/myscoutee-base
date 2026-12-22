import { SHARED_POPUPS, SHARED_POPUP_LOADERS } from './shared-popup-loaders';
import { InjectionToken } from '@angular/core';
import { PopupAdapterProxyService } from './popup-adapter-proxy.service';

export const POPUP_ADAPTER = {
  ...SHARED_POPUPS,
  PROFILE_EDITOR_HOST: 'src/app/shared/ui/components/profile-editor-host/profile-editor-host.component.ts',
} as const;

export const POPUP_ADAPTER_LOADERS = {
  ...SHARED_POPUP_LOADERS,
  [POPUP_ADAPTER.PROFILE_EDITOR_HOST]: () => import('../components/profile-editor-host/profile-editor-host.component'),
};

export type PopupAdapterKey = keyof typeof POPUP_ADAPTER_LOADERS;
export type PopupAdapterModule<K extends PopupAdapterKey> = Awaited<ReturnType<(typeof POPUP_ADAPTER_LOADERS)[K]>>;

export const POPUP_ADAPTERS = new InjectionToken<PopupAdapterProxyService<typeof POPUP_ADAPTER_LOADERS>>('Popup adapters', {
  providedIn: 'root',
  factory: () => new PopupAdapterProxyService(POPUP_ADAPTER_LOADERS)
});
