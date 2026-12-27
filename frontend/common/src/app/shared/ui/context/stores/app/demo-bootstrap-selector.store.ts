import type { Router } from '@platform/router';
import type { LocationCoordinates } from '../../../../core/contracts/accounts/user.interface';
import type { AccountActions } from '../../../../core/base/services/accounts/account-actions';
import {
  Injectable,
  InjectionToken,
  Injector,
  inject,
  Type,
  signal
} from '@platform/runtime';

import type { UserSelectorListItemDto } from '../../../../core/contracts/accounts/user.interface';
import type { BootstrapProcessListener } from '../../../../core/base/services/platform/bootstrap.service';

// Undefined means manual selection. Null means the requested account was not found.
export function demoAutoSelection(
  users: readonly UserSelectorListItemDto[],
  mode: DemoBootstrapSelectorMode,
  request: Pick<DemoBootstrapSelectorState, 'mode' | 'autoSelectUserId'>
): UserSelectorListItemDto | null | undefined {
  const id = request.autoSelectUserId?.trim();
  if (!id || mode !== request.mode) return undefined;
  return users.find(user => user.id.trim() === id) ?? null;
}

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

export function demoSelectionAccepted(result: boolean | string | void): boolean {
  return result !== false && typeof result !== 'string';
}

export function demoSelectorModes(
  selectableModes: readonly DemoBootstrapSelectorMode[] | null | undefined,
  fallbackMode: DemoBootstrapSelectorMode
): readonly DemoBootstrapSelectorMode[] {
  const modes = (selectableModes ?? [fallbackMode])
    .map(normalizeMode);
  const uniqueModes = [...new Set(modes)];
  return uniqueModes.includes(fallbackMode)
    ? uniqueModes
    : [fallbackMode, ...uniqueModes];
}

function normalizeMode(mode: DemoBootstrapSelectorMode): DemoBootstrapSelectorMode {
  return mode === 'admin' || mode === 'operator' ? mode : 'member';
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
    const mode = normalizeMode(payload.mode);
    const selectableModes = demoSelectorModes(payload.selectableModes, mode);
    const closeIfCurrent = () => {
      if (this.demoBootstrapSelectorRef() === request) {
        this.closeDemoBootstrapSelector();
      }
    };
    const request: DemoBootstrapSelectorState = {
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
        if (demoSelectionAccepted(result)) {
          closeIfCurrent();
        }
        return result;
      },
      onNewProfile: payload.onNewProfile,
      onClose: () => {
        try {
          payload.onClose?.();
        } finally {
          closeIfCurrent();
        }
      }
    };
    this.demoBootstrapSelectorRef.set(request);
  }

  closeDemoBootstrapSelector(): void {
    this.demoBootstrapSelectorRef.set(null);
  }

  async ensureDemoBootstrapSelectorLoaded(): Promise<void> {
    if (this.demoBootstrapSelectorComponentRef()) {
      return;
    }
    const component = await this.injector.get(DEMO_SELECTOR).loadComponent();
    this.demoBootstrapSelectorComponentRef.set(component);
  }
}
