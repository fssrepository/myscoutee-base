import { TestBed } from '@platform/testing';
import { HttpClient } from '@platform/http';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { HttpContactsService } from './contacts.service';

describe('chat access transport', () => {
  afterEach(() => TestBed.resetTestingModule());
  it('uses the existing snapshot and versioned action routes with no extra reads', async () => {
    const snapshot = { records: [], pendingCount: 0, contacts: [] };
    const http = { get: vi.fn(() => of(snapshot)), put: vi.fn(() => of(snapshot)) };
    TestBed.configureTestingModule({ providers: [{ provide: HttpClient, useValue: http }] });
    const service = TestBed.inject(HttpContactsService);
    expect(await service.loadChatAccess()).toBe(snapshot);
    expect(await service.changeChatAccess('peer/a', 'approve', 4)).toBe(snapshot);
    expect(http.get).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/navigator\/contacts\/chat-access$/));
    expect(http.put).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/navigator\/contacts\/peer%2Fa\/chat-access$/), { action: 'approve', version: 4 });
  });
});
