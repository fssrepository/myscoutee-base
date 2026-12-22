import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ACTIVE_PROFILE } from '../../../base/application-services';
import { SessionService } from '../../../base/services/accounts/session.service';
import { HttpChatsService } from './chats.service';

describe('Shared chat HTTP responses', () => {
  it('resolves the active member and keeps the default chat fields and counters', async () => {
    const profile = { activeUserId: () => 'me', getUserProfile: vi.fn(() => null) };
    const get = vi.fn(() => of({
      items: [{ id: 'group', memberIds: ['me'], unread: -1, metrics: { pendingTotal: 2 } }],
      total: 1, chatCounters: { contacts: 3.9, event: 2, supportCases: { pending: -1 } }
    }));
    TestBed.configureTestingModule({ providers: [
      { provide: ACTIVE_PROFILE, useValue: profile }, { provide: SessionService, useValue: {} },
      { provide: HttpClient, useValue: { get } }
    ] });
    const service = TestBed.inject(HttpChatsService);
    const page = await service.queryActivitiesChatPage('me', { page: 0, pageSize: 10 });
    expect(profile.getUserProfile).toHaveBeenCalledWith('me');
    expect(page.items[0]).toMatchObject({ id: 'group', unread: 0, ownerUserId: 'me' });
    expect(page.items[0]).not.toHaveProperty('metrics');
    expect(page.chatCounters).toMatchObject({ contacts: 3, supportCases: { pending: 0 } });
    expect(page.chatCounters).not.toHaveProperty('event');
  });
});
