import { inject } from '@platform/runtime';
import { SHARED_ADAPTERS } from '../../adapter-registry';
import type {
  LocationCoordinates,
  UserLocationEligibilityResponseDto,
  UserLogoutRequestDto,
  UserService,
  UserSubmitActionResponseDto
} from '../../../contracts/accounts/user.interface';
import { BaseRouteModeService } from '../platform/base-route-mode.service';
import { RouteDelayService } from '../platform/route-delay.service';
import { AppRuntimeStore } from '../../../../ui/context/stores/app/app-runtime.store';

const HTTP_USERS = `Http${SHARED_ADAPTERS.USERS}` as const;
export const USER_BY_ID_LOAD_CONTEXT_KEY = 'user-by-id';
export const USER_PROFILE_SAVE_CONTEXT_KEY = 'user-profile-save';
export const USER_LOGOUT_CONTEXT_KEY = 'user-logout';

export abstract class AccountActions extends BaseRouteModeService {
  protected abstract readonly transportAdapters: {
    get(key: typeof HTTP_USERS): Promise<Pick<UserService, 'checkLocationEligibility'>>;
  };
  protected abstract readonly localUsersService: Pick<UserService, 'checkLocationEligibility'>;
  protected abstract get userService(): Pick<UserService, 'logoutUser'>;
  protected readonly runtimeStore = inject(AppRuntimeStore);

  protected readonly routeDelay = inject(RouteDelayService);

  get localModeEnabled(): boolean {
    return this.isLocalRouteEnabled('/auth/me');
  }

  realtimePollIntervalMs(): number {
    return this.routeDelay.resolveIntervalMs('/auth/me/realtime/long-poll', 30_000);
  }

  async checkLocationEligibility(coordinates?: LocationCoordinates | null): Promise<UserLocationEligibilityResponseDto> {
    const service = this.isLocalRouteEnabled('/auth/me')
      ? this.localUsersService
      : await this.transportAdapters.get(HTTP_USERS);
    return service.checkLocationEligibility(coordinates);
  }

  async logoutUser(
    userId: string,
    requestTimeoutMs?: number,
    signal?: AbortSignal
  ): Promise<UserSubmitActionResponseDto> {
    const request: UserLogoutRequestDto = {
      userId: userId.trim()
    };
    return this.submitUserAction(
      USER_LOGOUT_CONTEXT_KEY,
      (requestSignal, timeoutMs) => this.userService.logoutUser(request, requestSignal, timeoutMs),
      requestTimeoutMs,
      'Logout request timeout.',
      'Unable to log out.',
      signal
    );
  }

  protected async submitUserAction(
    contextKey: string,
    requestFactory: (
      signal: AbortSignal,
      requestTimeoutMs?: number
    ) => Promise<UserSubmitActionResponseDto>,
    requestTimeoutMs: number | undefined,
    timeoutMessage: string,
    fallbackErrorMessage: string,
    signal?: AbortSignal
  ): Promise<UserSubmitActionResponseDto> {
    const requestAbortController = new AbortController();
    const unbindAbort = this.bindAbort(signal, requestAbortController);
    if (requestAbortController.signal.aborted) {
      this.runtimeStore.resetLoadingState(contextKey);
      return {
        submitted: false,
        message: null
      };
    }

    this.runtimeStore.setStatus(contextKey, 'loading');

    try {
      const response = await requestFactory(requestAbortController.signal, requestTimeoutMs);

      if (!response.submitted) {
        this.runtimeStore.setStatus(contextKey, 'error', response.message ?? fallbackErrorMessage);
        return {
          submitted: false,
          message: response.message ?? fallbackErrorMessage
        };
      }

      this.runtimeStore.setStatus(contextKey, 'success');
      return response;
    } catch (error) {
      if (this.isAbortError(error)) {
        this.runtimeStore.resetLoadingState(contextKey);
        return {
          submitted: false,
          message: null
        };
      }

      if (this.isTimeoutError(error, timeoutMessage)) {
        this.runtimeStore.setStatus(contextKey, 'timeout', timeoutMessage);
        return {
          submitted: false,
          message: timeoutMessage
        };
      }

      this.runtimeStore.setStatus(contextKey, 'error', fallbackErrorMessage);
      return {
        submitted: false,
        message: fallbackErrorMessage
      };
    } finally {
      unbindAbort();
    }
  }

  protected isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
  }

  protected isTimeoutError(error: unknown, message: string): boolean {
    return error instanceof Error && error.message === message;
  }

  protected bindAbort(signal: AbortSignal | undefined, abortController: AbortController): () => void {
    if (!signal) {
      return () => undefined;
    }
    if (signal.aborted) {
      abortController.abort();
      return () => undefined;
    }
    const onAbort = () => abortController.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  }
}
