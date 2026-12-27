import { Injectable, inject } from '@platform/runtime';
import { UserDto } from '../../../contracts/accounts/user.interface';
import { LocationTracking } from './location-tracking';
import { UserProfileStore } from '../../../../ui/context/stores/profile/user-profile.store';

type HttpUsersServiceInstance = import('../../../http/services/accounts/users.service').HttpUsersService;

@Injectable({
  providedIn: 'root'
})
export class AppLocationService extends LocationTracking<UserDto> {
  protected readonly userProfileStore = inject(UserProfileStore);
  private httpUsersServicePromise: Promise<HttpUsersServiceInstance> | null = null;

  protected buildFirebaseBootstrapUser(userId: string, name: string, initials: string, imageUrl?: string): UserDto {
    return {
      ...new UserDto(),
      id: userId.trim(),
      name: name.trim() || 'Firebase User',
      initials: initials.trim() || 'U',
      images: imageUrl?.trim() ? [imageUrl.trim()] : [],
      profileStatus: 'onboarding'
    };
  }

  protected async localUsersService() {
    return this.injector.get((await import('../../../local/source/services/accounts/users.service')).LocalUsersService);
  }

  protected async httpUsersService(): Promise<HttpUsersServiceInstance> {
    if (!this.httpUsersServicePromise) {
      this.httpUsersServicePromise = import('../../../http/services/accounts/users.service')
        .then(module => this.injector.get(module.HttpUsersService));
    }
    return this.httpUsersServicePromise;
  }
}
