import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntegrationService } from '../../../shared/core/base/services/integrations/integration.service';
import { McpAuthorizationComponent } from './mcp-authorization.component';

describe('Authorization host behavior', () => {
  afterEach(() => TestBed.resetTestingModule());

  it.each([
    { data: { standaloneAuthorization: true }, home: '/home', inline: true },
    { data: { homePath: '/game' }, home: '/game', inline: false }
  ])('rejects duplicate parameters before loading and returns to $home on close', ({ data, home, inline }) => {
    const mcpAuthorization = vi.fn();
    const queryParamMap = convertToParamMap({ client_id: ['first', 'second'] });
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { snapshot: { data, queryParamMap } } },
      { provide: IntegrationService, useValue: { mcpAuthorization } }
    ] });
    const navigateByUrl = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const authorization = TestBed.runInInjectionContext(() => new McpAuthorizationComponent());
    authorization.ngOnInit();
    expect(mcpAuthorization).not.toHaveBeenCalled();
    expect(authorization['error']()).toBe('mcp.authorization.failed');
    const popup = authorization['model']();
    expect(popup.errorMessage).toBe(inline ? undefined : 'mcp.authorization.failed');
    popup.onClose?.(new Event('close'));
    expect(navigateByUrl).toHaveBeenCalledWith(home);
  });
});
