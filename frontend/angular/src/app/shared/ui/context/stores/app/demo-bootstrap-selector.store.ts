import type { Router } from '@angular/router';
import type { LocationCoordinates } from '../../../../core/contracts/accounts/user.interface';
import type { AccountActions } from '../../../../core/base/services/accounts/account-actions';
import {
  Injectable,
  InjectionToken,
  Injector,
  inject,
  Type,
  signal
} from '@angular/core';

import type { UserSelectorListItemDto } from '../../../../core/contracts/accounts/user.interface';
import type { BootstrapProcessListener } from '../../../../core/base/services/platform/bootstrap.service';

// A demo uses its own sample coordinates, never the visitor's location.
export function checkDemoLocation(users: Pick<AccountActions, 'checkLocationEligibility'>, point?: LocationCoordinates | null) {
  return point && Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
    ? users.checkLocationEligibility(point) : null;
}

export function navigateDemoMember(router: Router, destination: string, local: boolean): Promise<boolean> {
  return local ? router.navigateByUrl(destination)
    : router.navigateByUrl(destination, { state: { avatarLoading: true } });
}

export type DemoBootstrapSelectorMode = 'member' | 'operator' | 'admin';

export interface DemoBootstrapSelectorState {
  updatedMs: number;
  mode: DemoBootstrapSelectorMode;
  selectableModes: readonly DemoBootstrapSelectorMode[];
  acceptsUser?: (user: UserSelectorListItemDto, mode: DemoBootstrapSelectorMode) => boolean;
  title?: string;
  subtitle?: string;
  autoSelectUserId?: string;
  users?: readonly UserSelectorListItemDto[];
  onSelect: (
    userId: string,
    mode: DemoBootstrapSelectorMode,
    user?: UserSelectorListItemDto
  ) => boolean | string | void | Promise<boolean | string | void>;
  onNewProfile?: () => boolean | Promise<boolean>;
  onClose?: () => void;
}

type DemoSelectorRequest = Omit<DemoBootstrapSelectorState, 'updatedMs' | 'selectableModes'> & {
  selectableModes?: readonly DemoBootstrapSelectorMode[];
};

type Progress = BootstrapProcessListener<string>;

export interface DemoSelectorServices {
  loadComponent(): Promise<Type<unknown>>;
  isNewProfile(user: UserSelectorListItemDto): boolean;
  users: {
    readonly localModeEnabled: boolean;
    loadAvailableDemoUsers(mode: DemoBootstrapSelectorMode): Promise<UserSelectorListItemDto[]>;
    prepareDemoUserSession(userId: string, onProgress: Progress): Promise<void>;
  };
  seed(): Promise<{
    ensureDemoSelectorReady(mode: DemoBootstrapSelectorMode | 'union', onProgress?: Progress): Promise<void>;
    ensureUserReady(userId: string, mode: DemoBootstrapSelectorMode, onProgress: Progress): Promise<void>;
  }>;
}

export const DEMO_SELECTOR = new InjectionToken<DemoSelectorServices>('Demo selector');

@Injectable({
  providedIn: 'root'
})
export class DemoBootstrapSelectorStore {
  private readonly injector = inject(Injector);
  private readonly demoBootstrapSelectorRef = signal<DemoBootstrapSelectorState | null>(null);
  private readonly demoBootstrapSelectorComponentRef = signal<Type<unknown> | null>(null);

  readonly demoBootstrapSelector = this.demoBootstrapSelectorRef.asReadonly();
  readonly demoBootstrapSelectorComponent = this.demoBootstrapSelectorComponentRef.asReadonly();

  openDemoBootstrapSelector(payload: DemoSelectorRequest): void {
    void this.ensureDemoBootstrapSelectorLoaded();
    const mode = this.normalizeMode(payload.mode);
    const selectableModes = this.normalizeSelectableModes(payload.selectableModes, mode);
    this.demoBootstrapSelectorRef.set({
      updatedMs: Date.now(),
      mode,
      selectableModes,
      acceptsUser: payload.acceptsUser,
      title: payload.title?.trim() || undefined,
      subtitle: payload.subtitle?.trim() || undefined,
      autoSelectUserId: payload.autoSelectUserId?.trim() || undefined,
      users: payload.users?.map(user => ({ ...user })),
      onSelect: async (userId, selectedMode, user) => {
        const result = await payload.onSelect(userId, selectedMode, user);
        if (result !== false && typeof result !== 'string') {
          this.closeDemoBootstrapSelector();
        }
        return result;
      },
      onNewProfile: payload.onNewProfile,
      onClose: () => {
        try {
          payload.onClose?.();
        } finally {
          this.closeDemoBootstrapSelector();
        }
      }
    });
  }

  closeDemoBootstrapSelector(): void {
    this.demoBootstrapSelectorRef.set(null);
  }

  private normalizeSelectableModes(
    selectableModes: readonly DemoBootstrapSelectorMode[] | null | undefined,
    fallbackMode: DemoBootstrapSelectorMode
  ): readonly DemoBootstrapSelectorMode[] {
    const modes = (selectableModes ?? [fallbackMode])
      .map(mode => this.normalizeMode(mode));
    const uniqueModes = [...new Set(modes)];
    return uniqueModes.includes(fallbackMode)
      ? uniqueModes
      : [fallbackMode, ...uniqueModes];
  }

  private normalizeMode(mode: DemoBootstrapSelectorMode): DemoBootstrapSelectorMode {
    return mode === 'admin' || mode === 'operator' ? mode : 'member';
  }

  async ensureDemoBootstrapSelectorLoaded(): Promise<void> {
    if (this.demoBootstrapSelectorComponentRef()) {
      return;
    }
    const component = await this.injector.get(DEMO_SELECTOR).loadComponent();
    this.demoBootstrapSelectorComponentRef.set(component);
  }
}
