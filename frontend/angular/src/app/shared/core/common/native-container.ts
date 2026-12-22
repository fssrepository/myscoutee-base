export interface NativeAuthBridge {
  checkAppUpdate?(): void;
  signIn(provider: string, configJson: string, requestId: string): void;
  signOut(): void;
  logAuthStage(stage: string): void;
  getNotificationPermission(requestId: string): void;
  requestNotificationPermission(requestId: string): void;
  getPushProvider?(): 'firebase' | 'huawei';
  isPushConfigured?(): boolean;
  getMessagingToken(requestId: string): void;
}

export interface NativeShareBridge {
  share(title: string, text: string, url: string): void;
}

declare global {
  interface Window {
    MyScouteeNativeAuth?: NativeAuthBridge;
    MyScouteeNativeShare?: NativeShareBridge;
  }
}

export function isAndroidNativeContainer(): boolean {
  return typeof navigator !== 'undefined'
    && /(?:^|\s)MyScouteeMobile\/Android(?:\s|$)/.test(navigator.userAgent);
}

export function isIOSNativeContainer(): boolean {
  return typeof navigator !== 'undefined'
    && /(?:^|\s)MyScouteeMobile\/iOS(?:\s|$)/.test(navigator.userAgent);
}

export function isNativeMobileContainer(): boolean {
  return isAndroidNativeContainer() || isIOSNativeContainer();
}
