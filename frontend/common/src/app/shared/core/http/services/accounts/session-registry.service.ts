import {
  HttpBackend,
  HttpClient,
  HttpHeaders
} from '@platform/http';
import { Injectable, inject } from '@platform/runtime';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import { configuredApiBaseUrl } from '../../../../../../environments/api-base-url';
import type {
  UserSessionLoginRequestDto,
  UserSessionLoginResponseDto
} from '../../../contracts/accounts/user.interface';

@Injectable({
  providedIn: 'root'
})
export class HttpSessionRegistryService {
  static readonly SESSION_ID_HEADER = 'X-App-Session-Id';

  private readonly http = new HttpClient(inject(HttpBackend));
  private readonly apiBaseUrl = configuredApiBaseUrl(environment.apiBaseUrl);

  registerLogin(
    sessionId: string,
    token: string,
    request: UserSessionLoginRequestDto
  ): Promise<UserSessionLoginResponseDto> {
    return firstValueFrom(this.http.post<UserSessionLoginResponseDto>(
      `${this.apiBaseUrl}/auth/session/login`,
      request,
      {
        headers: new HttpHeaders({
          Authorization: `Bearer ${token}`,
          [HttpSessionRegistryService.SESSION_ID_HEADER]: sessionId
        })
      }
    ));
  }

  registerPasswordLogin(sessionId: string, request: UserSessionLoginRequestDto): Promise<UserSessionLoginResponseDto> {
    return firstValueFrom(this.http.post<UserSessionLoginResponseDto>(
      `${this.apiBaseUrl}/auth/session/login`, request,
      { headers: new HttpHeaders({ [HttpSessionRegistryService.SESSION_ID_HEADER]: sessionId }) }
    ));
  }

  registerDemoLogin(
    sessionId: string,
    userId: string,
    request: UserSessionLoginRequestDto
  ): Promise<UserSessionLoginResponseDto> {
    return firstValueFrom(this.http.post<UserSessionLoginResponseDto>(
      `${this.apiBaseUrl}/auth/session/login`,
      request,
      {
        headers: new HttpHeaders({
          [HttpSessionRegistryService.SESSION_ID_HEADER]: sessionId,
          'X-App-Session-Kind': 'demo',
          'X-Demo-User-Id': userId
        })
      }
    ));
  }

  revokeDemoSession(sessionId: string, userId: string): Promise<void> {
    return firstValueFrom(this.http.post<void>(
      `${this.apiBaseUrl}/auth/me/logout`,
      { userId },
      {
        headers: new HttpHeaders({
          [HttpSessionRegistryService.SESSION_ID_HEADER]: sessionId,
          'X-App-Session-Kind': 'demo',
          'X-Demo-User-Id': userId
        })
      }
    ));
  }

  revokeSession(sessionId: string, userId: string, token: string): Promise<void> {
    return firstValueFrom(this.http.post<void>(
      `${this.apiBaseUrl}/auth/me/logout`,
      { userId },
      {
        headers: new HttpHeaders({
          Authorization: `Bearer ${token}`,
          [HttpSessionRegistryService.SESSION_ID_HEADER]: sessionId
        })
      }
    ));
  }
}
