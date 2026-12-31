import { TestBed } from '@platform/testing';
import { DEVICE_DATABASE } from '../base/application-services';
import { LocalMediaRepository, type LocalMediaImageRecord } from '../local/source/repositories/media/media.repository';
import { IDBFactory } from 'fake-indexeddb';
import {
  APP_I18N_BUNDLES_STORE, APP_SCOPED_INDEXED_DB_NAME, APP_SCOPED_INDEXED_DB_VERSION, APP_STORAGE_KEYS, APP_STORAGE_SCOPE, APP_TABLES_STORE, appMemoryDbStorageKey,
  chatVoiceClipTableKey, createAppScopedObjectStores, demoActiveUserStorageKey, profileOnboardingDraftStorageKey,
  removeScopedStorageEntries, scopedStorageKey
} from './storage-scope';
import { AppMemoryDb, HttpMemoryDb, LocalMemoryDb } from './app.db';
import { TableStorage } from './table-storage';
import type { AppMemorySchema } from '../local/common/memory.schema';
import { HELP_CENTER_TABLE_NAME } from '../local/source/entity/content/content.entity';

describe('TableStorage hydration', () => {
  it.each([true, false])('upgrades a version 2 connection with stored users=%s', async populated => {
    const factory = new IDBFactory();
    const open = (version: number) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open('profiles', version);
      request.onupgradeneeded = event => createAppScopedObjectStores(request.result, request.transaction, event.oldVersion);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const old = await open(2);
    if (populated) old.transaction(APP_TABLES_STORE, 'readwrite').objectStore(APP_TABLES_STORE).put({ byId: {
      host: { status: 'H', profileStatus: 'host only' },
      member: { profileStatus: 'friends only' },
      deleted: { status: 'D', profileStatus: 'deleted', previousProfileStatus: 'host only' }
    } }, 'users');
    old.close();
    const db = await open(APP_SCOPED_INDEXED_DB_VERSION);
    const read = db.transaction(APP_TABLES_STORE).objectStore(APP_TABLES_STORE).get('users');
    await new Promise<void>((resolve, reject) => {
      read.onsuccess = () => resolve();
      read.onerror = () => reject(read.error);
    });
    expect(read.result?.byId).toEqual(populated ? {
      host: { gameSettings: { enabled: false, newContacts: true, met: false }, profileStatus: 'public', status: 'A' },
      member: { profileStatus: 'friends only' },
      deleted: { gameSettings: { enabled: false, newContacts: true, met: false }, status: 'D', profileStatus: 'deleted', previousProfileStatus: 'public' }
    } : undefined);
    db.close();
  });

  afterEach(() => vi.restoreAllMocks());

  it('keeps consent and guide changes made while IndexedDB was loading', async () => {
    const read = vi.spyOn(TableStorage.prototype as unknown as { readFromIndexedDb(): Promise<unknown> }, 'readFromIndexedDb');
    const consent = (id: string) => ({
      id, userId: id, revisionId: 'policy', revisionVersion: 1, source: 'entry',
      approvedOptionalSectionIds: [], acceptedAtIso: '', updatedAtIso: ''
    });
    const field = (id: string) => ({ id, screenKey: 'entry', group: 'entry', i18nKey: id, order: 0 });
    read.mockResolvedValue({
      [HELP_CENTER_TABLE_NAME]: {
        privacyConsentsById: { saved: consent('saved') }, privacyConsentIds: ['saved'],
        guideFieldsById: { saved: field('saved') }, guideFieldIds: ['saved']
      }
    });
    const db = new AppMemoryDb();
    db.write(state => ({
      ...state,
      [HELP_CENTER_TABLE_NAME]: {
        ...state[HELP_CENTER_TABLE_NAME],
        privacyConsentsById: { local: consent('local') }, privacyConsentIds: ['local'],
        guideFieldsById: { local: field('local') }, guideFieldIds: ['local']
      }
    }));
    await db.whenReady();
    const table = db.read()[HELP_CENTER_TABLE_NAME];
    expect(table.privacyConsentIds).toEqual(['local', 'saved']);
    expect(table.privacyConsentsById).toEqual({ saved: consent('saved'), local: consent('local') });
    expect(table.guideFieldIds).toEqual(['local', 'saved']);
    expect(table.guideFieldsById).toEqual({ saved: field('saved'), local: field('local') });
  });
});

describe('Scoped IndexedDB persistence', () => {
  const snapshotKey = appMemoryDbStorageKey();
  const preference = scopedStorageKey('preferences');
  const otherScope = APP_STORAGE_SCOPE === 'demo' ? 'http' : 'demo';
  const unrelated = scopedStorageKey('preferences', otherScope);
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const storage of [localStorage, sessionStorage]) {
      for (const key of [snapshotKey, preference, unrelated]) storage.removeItem(key);
    }
  });

  async function readyDb() {
    const db = new AppMemoryDb();
    await db.whenReady();
    return db;
  }

  function openScopedDatabase(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(APP_SCOPED_INDEXED_DB_NAME);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
  }

  async function translation(write = false): Promise<unknown> {
    const connection = await openScopedDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const tx = connection.transaction(APP_I18N_BUNDLES_STORE, write ? 'readwrite' : 'readonly');
        const store = tx.objectStore(APP_I18N_BUNDLES_STORE);
        const request = write ? store.put({ version: 3 }, 'en') : store.get('en');
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
      });
    } finally { connection.close(); }
  }

  it('clears only the selected deployment’s active profile and onboarding drafts', () => {
    const active = demoActiveUserStorageKey();
    const draft = profileOnboardingDraftStorageKey(' user-1 ');
    const otherDraft = profileOnboardingDraftStorageKey('user-1', otherScope);
    expect(active).toBe(APP_STORAGE_KEYS.demoActiveUser);
    expect(draft).toBe(profileOnboardingDraftStorageKey('user-1'));
    expect(draft).not.toBe(profileOnboardingDraftStorageKey('user-2'));
    const entries = new Map([[active, 'user-1'], [draft, 'draft'], [otherDraft, 'other draft']]);
    const storage: Storage = {
      get length() { return entries.size; },
      getItem: key => entries.get(key) ?? null,
      setItem: (key, value) => { entries.set(key, value); },
      removeItem: key => { entries.delete(key); },
      key: index => [...entries.keys()][index] ?? null,
      clear: () => entries.clear()
    };
    removeScopedStorageEntries(undefined, APP_STORAGE_SCOPE);
    removeScopedStorageEntries(storage, APP_STORAGE_SCOPE);
    expect([...entries.entries()]).toEqual([[otherDraft, 'other draft']]);
  });

  it('reopens database stores without recreating them and keeps voice clips apart from unrelated entries', async () => {
    const db = await readyDb();
    const clip = chatVoiceClipTableKey(' sample ');
    await db.writeIndexedDbTableEntry(clip, { duration: 10 });
    await db.writeIndexedDbTableEntry('sample', { name: 'other' });
    expect(await db.readIndexedDbTableEntry(chatVoiceClipTableKey('sample'))).toEqual({ duration: 10 });
    const connection = await openScopedDatabase();
    try {
      const stores = Array.from(connection.objectStoreNames);
      createAppScopedObjectStores(connection);
      expect(Array.from(connection.objectStoreNames)).toEqual(stores);
    } finally { connection.close(); }
  });

  it('rejects a conflicting atomic write without replacing the existing entry or losing the old value', async () => {
    // An application can add unique indexes when provisioning its scoped store.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(APP_SCOPED_INDEXED_DB_NAME, APP_SCOPED_INDEXED_DB_VERSION);
      request.onupgradeneeded = () => {
        createAppScopedObjectStores(request.result);
        request.transaction!.objectStore(APP_TABLES_STORE).createIndex('byPath', 'path', { unique: true });
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
    const db = await readyDb();
    await db.writeIndexedDbTableEntry('cover', { path: '/cover.jpg' });
    await db.writeIndexedDbTableEntry('avatar', { path: '/avatar.jpg' });
    await expect(db.updateIndexedDbTableEntry('avatar', () => ({ path: '/cover.jpg' }))).rejects.toBeDefined();
    expect(await db.readIndexedDbTableEntry('cover')).toEqual({ path: '/cover.jpg' });
    expect(await db.readIndexedDbTableEntry('avatar')).toEqual({ path: '/avatar.jpg' });
    await expect(db.updateIndexedDbTableEntry('avatar', () => ({ path: '/updated.jpg' })))
      .resolves.toEqual({ path: '/updated.jpg' });
  });

  it('serializes competing updates against the committed value and rolls back an exception', async () => {
    const db = await readyDb();
    const increment = () => db.updateIndexedDbTableEntry<number>('counter', previous => (previous ?? 0) + 1);
    const results = await Promise.all([increment(), increment(), increment()]);
    expect(results.sort()).toEqual([1, 2, 3]);
    const problem = new Error('Rejected update');
    await expect(db.updateIndexedDbTableEntry('counter', () => { throw problem; })).rejects.toBe(problem);
    expect(await db.readIndexedDbTableEntry(' counter ')).toBe(3);
    await db.deleteIndexedDbTableEntry(' counter ');
    expect(await db.readIndexedDbTableEntry('counter')).toBeNull();
    expect(await increment()).toBe(1);
  });

  it('round-trips cloneable values while removing callbacks, cycles and unsupported entries', async () => {
    const db = await readyDb();
    const nested = { title: 'value' };
    const source: Record<string, unknown> = {
      created: new Date('2026-03-16T08:30:00Z'), amount: 9007199254740993n, nested, copy: nested,
      callback: () => true, symbol: Symbol('field'), missing: undefined, values: [undefined, Symbol('x'), () => true, false, 0, null]
    };
    source['self'] = source;
    await db.writeIndexedDbTableEntry(' draft ', source);
    nested.title = 'changed';
    expect(await db.readIndexedDbTableEntry('draft')).toEqual({
      created: '2026-03-16T08:30:00.000Z', amount: '9007199254740993', nested: { title: 'value' }, copy: { title: 'value' },
      self: null, values: [null, null, null, false, 0, null]
    });
    await db.writeIndexedDbTableEntry(' ', 4);
    await db.deleteIndexedDbTableEntry('');
    expect(await db.readIndexedDbTableEntry(' ')).toBeNull();
  });

  it('preserves selected in-memory tables and translation bundles and cancels pending snapshot writes on partial reset', async () => {
    const db = await readyDb();
    await translation(true);
    await db.writeIndexedDbTableEntry('obsolete', 8);
    localStorage.setItem(snapshotKey, '{}');
    localStorage.setItem(preference, 'kept');
    sessionStorage.setItem(preference, 'also kept');
    db.write(state => ({ ...state, users: { ids: ['user'], byId: {} },
      helpCenter: { ...state.helpCenter, revisionIds: ['revision'], activeRevisionId: 'revision' } }));
    await db.resetStoragePreservingTables([' helpCenter ', ' ', 'helpCenter']);
    expect(db.read().helpCenter.revisionIds).toEqual(['revision']);
    expect(db.read().users.ids).toEqual([]);
    expect(localStorage.getItem(snapshotKey)).toBeNull();
    expect(localStorage.getItem(preference)).toBe('kept');
    expect(sessionStorage.getItem(preference)).toBe('also kept');
    expect(await db.readIndexedDbTableEntry('obsolete')).toBeNull();
    expect(await translation()).toEqual({ version: 3 });
    await db.flushToIndexedDb();
    expect((await readyDb()).read().helpCenter.revisionIds).toEqual(['revision']);
  });

  it('coalesces resets, clears only the active deployment scope and never repeats a completed reset', async () => {
    const db = await readyDb();
    await translation(true);
    await db.writeIndexedDbTableEntry('temporary', 'draft');
    for (const storage of [localStorage, sessionStorage]) {
      storage.setItem(preference, 'remove');
      storage.setItem(unrelated, 'keep');
    }
    const reset = vi.spyOn(db, 'resetStorage');
    await Promise.all([db.resetStorageOnce(), db.resetStorageOnce()]);
    expect(reset).toHaveBeenCalledOnce();
    expect(await translation()).toBeUndefined();
    expect(await db.readIndexedDbTableEntry('temporary')).toBeNull();
    for (const storage of [localStorage, sessionStorage]) {
      expect(storage.getItem(preference)).toBeNull();
      expect(storage.getItem(unrelated)).toBe('keep');
    }
    await db.writeIndexedDbTableEntry('temporary', 'rebuilt');
    await db.resetStorageOnce();
    expect(await db.readIndexedDbTableEntry('temporary')).toBe('rebuilt');
    expect(reset).toHaveBeenCalledOnce();
  });

  it('reads and checkpoints a complete schema in one transaction each', async () => {
    const db = await readyDb();
    const connection = await openScopedDatabase();
    const transactions = vi.spyOn(Object.getPrototypeOf(connection) as IDBDatabase, 'transaction');
    connection.close();
    db.write(state => ({ ...state, users: { ids: ['one'], byId: {} } }));
    await db.flushToIndexedDb();
    expect(transactions.mock.calls).toEqual([[APP_TABLES_STORE, 'readwrite']]);
    transactions.mockClear();
    const restored = await readyDb();
    expect(restored.read().users.ids).toEqual(['one']);
    expect(transactions.mock.calls).toEqual([[APP_TABLES_STORE, 'readonly']]);
  });

  it('keeps the later checkpoint when two saves overlap', async () => {
    const first = await readyDb();
    const second = await readyDb();
    first.write(state => ({ ...state, users: { ids: ['old'], byId: {} }, chats: { ids: ['old-chat'], byId: {} } }));
    second.write(state => ({ ...state, users: { ids: ['new'], byId: {} } }));
    await Promise.all([first.flushToIndexedDb(), second.flushToIndexedDb()]);
    const restored = await readyDb();
    expect(restored.read().users.ids).toEqual(['new']);
    expect(restored.read().chats.ids).toEqual([]);
  });

  it('rolls back earlier table writes when a later table cannot be cloned', async () => {
    const db = await readyDb();
    await db.writeIndexedDbTableEntry('users', { ids: ['saved'], byId: {} });
    db.write(state => ({ ...state, users: { ids: ['partial'], byId: {} }, chats: { ids: ['room'], byId: {} } }));
    const storage = db as unknown as { indexedDbEntryForPersistence(key: string, value: unknown): unknown };
    vi.spyOn(storage, 'indexedDbEntryForPersistence').mockImplementation((key, value) =>
      key === 'chats' ? { ids: ['room'], invalid: () => true } : value);
    await expect(db.flushToIndexedDb()).rejects.toMatchObject({ name: 'DataCloneError' });
    expect(await db.readIndexedDbTableEntry('users')).toMatchObject({ ids: ['saved'] });
  });

  it('persists the latest queued snapshot, removes emptied tables and hydrates only the active scope', async () => {
    const db = await readyDb();
    db.write(state => ({ ...state, users: { ids: ['old'], byId: {} } }));
    db.write(state => ({ ...state, users: { ids: ['latest'], byId: {} } }));
    await vi.waitFor(async () => expect(await db.readIndexedDbTableEntry('users')).toMatchObject({ ids: ['latest'] }));
    expect((await readyDb()).read().users.ids).toEqual(['latest']);
    const inactive = APP_STORAGE_SCOPE === 'http' ? new LocalMemoryDb() : new HttpMemoryDb();
    await inactive.whenReady();
    expect(inactive.read().users.ids).toEqual([]);
    const activeSnapshot = localStorage.getItem(snapshotKey);
    inactive.write(state => ({ ...state, users: { ids: ['offline-user'], byId: {} } }));
    await inactive.flushToIndexedDb();
    expect(await inactive.readIndexedDbTableEntry('users')).toMatchObject({ ids: ['offline-user'] });
    expect(localStorage.getItem(snapshotKey)).toBe(activeSnapshot);
    expect(await db.readIndexedDbTableEntry('users')).toMatchObject({ ids: ['latest'] });
    await inactive.writeIndexedDbTableEntry('private', 'isolated');
    expect(await db.readIndexedDbTableEntry('private')).toBeNull();
    db.write(state => ({ ...state, users: { ids: [], byId: {} } }));
    await db.flushToIndexedDb();
    expect(await db.readIndexedDbTableEntry('users')).toBeNull();
  });

  it('checks a legacy snapshot before restoring tables, including optional contact indexes', async () => {
    class SnapshotDatabase extends AppMemoryDb {
      tablesWithRecords(snapshot: Record<string, unknown>) {
        return this.schemaKeys.filter(key => this.shouldPersistIndexedDbTable(key, snapshot[key]));
      }
    }
    const db = new SnapshotDatabase();
    await db.whenReady();
    expect(db.tablesWithRecords({
      users: { ids: ['user'] }, contacts: {}, chats: 'obsolete', chatMessages: null
    })).toEqual(['users']);
    expect(db.tablesWithRecords({
      users: { ids: [] }, contacts: { chatAccessById: { request: { id: 'request' } } }
    })).toEqual(['contacts']);
  });

  it('checkpoints the current tables even when a previous manual flush already consumed the pending write', async () => {
    const db = await readyDb();
    db.write(state => ({ ...state, users: { ids: ['kept'], byId: {} } }));
    await db.flushToIndexedDb();
    expect(await db.readIndexedDbTableEntry('users')).toMatchObject({ ids: ['kept'] });
    await db.deleteIndexedDbTableEntry('users');
    expect(await db.readIndexedDbTableEntry('users')).toBeNull();
    await db.flushToIndexedDb();
    expect(await db.readIndexedDbTableEntry('users')).toMatchObject({ ids: ['kept'] });
  });

  it('recovers a revision-only application schema from a non-record local snapshot and upgrades its help indexes', async () => {
    class RevisionDatabase extends AppMemoryDb {
      protected override createEmptyState(): AppMemorySchema {
        return {
          ...super.createEmptyState(),
          helpCenter: {
            seeded: false, activeRevisionId: null, revisionsById: {}, revisionIds: [], auditById: {}, auditIds: []
          }
        };
      }
    }
    const original = await readyDb();
    await original.writeIndexedDbTableEntry('helpCenter', {
      seeded: true, activeRevisionId: 'published', revisionIds: ['published'], auditIds: ['accepted']
    });
    localStorage.setItem(snapshotKey, 'null');
    const restored = new RevisionDatabase();
    expect(restored.read().users.ids).toEqual([]);
    await restored.whenReady();
    expect(restored.read().helpCenter).toMatchObject({
      activeRevisionId: 'published', revisionIds: ['published'], auditIds: ['accepted'],
      seededKinds: {}, activeRevisionIdsByKind: {}, guideFieldsById: {}, guideFieldIds: [],
      privacyConsentsById: {}, privacyConsentIds: []
    });
    await restored.flushToIndexedDb();
    expect((await readyDb()).read().helpCenter).toEqual(restored.read().helpCenter);
  });

  it('merges a minimal document store without requiring consent or guide columns on either side', async () => {
    type Documents = Pick<AppMemorySchema, 'users' | 'helpCenter'>;
    class DocumentStore extends TableStorage<Documents> {
      protected get schemaKeys() { return ['users', 'helpCenter'] as const; }
      protected createEmptyState(): Documents {
        return {
          users: { ids: [], byId: {} },
          helpCenter: { seeded: false, activeRevisionId: null, revisionsById: {}, revisionIds: [], auditById: {}, auditIds: [] }
        };
      }
      protected normalizeState(value: unknown, fallback = this.createEmptyState()): Documents {
        return value && typeof value === 'object' ? { ...fallback, ...value } : fallback;
      }
      protected shouldPersistIndexedDbTable() { return true; }
      protected stateForLocalStoragePersistence() { return {}; }
    }
    const original = new DocumentStore();
    await original.whenReady();
    original.write(state => ({ ...state, helpCenter: {
      ...state.helpCenter, activeRevisionId: 'policy', revisionIds: ['policy']
    } }));
    await original.flushToIndexedDb();
    const next = new DocumentStore();
    await next.whenReady();
    expect(next.read().helpCenter).toEqual({
      ...original.read().helpCenter,
      privacyConsentsById: {}, privacyConsentIds: [], guideFieldsById: {}, guideFieldIds: []
    });
  });

  it('merges a new consent with an older help table lacking consent and guide columns on disk', async () => {
    const db = await readyDb();
    await db.writeIndexedDbTableEntry(HELP_CENTER_TABLE_NAME, {
      activeRevisionId: 'policy', revisionIds: ['policy'], seeded: true
    });
    const consent = {
      id: 'approval', userId: 'member', revisionId: 'policy', revisionVersion: 1, source: 'entry',
      approvedOptionalSectionIds: ['statistics'], acceptedAtIso: '2026-03-16T08:30:00Z', updatedAtIso: '2026-03-16T08:30:00Z'
    };
    const reopened = new AppMemoryDb();
    reopened.write(state => ({
      ...state, helpCenter: { ...state.helpCenter, privacyConsentsById: { approval: consent } }
    }));
    await reopened.whenReady();
    expect(reopened.read().helpCenter).toMatchObject({
      activeRevisionId: 'policy', guideFieldIds: [], guideFieldsById: {},
      privacyConsentIds: ['approval'], privacyConsentsById: { approval: consent }
    });
    await reopened.flushToIndexedDb();
    expect((await readyDb()).read().helpCenter.privacyConsentsById).toEqual({ approval: consent });
  });

  it('does not replace fresh users with a late, incomplete IndexedDB snapshot', async () => {
    const first = await readyDb();
    await first.writeIndexedDbTableEntry(HELP_CENTER_TABLE_NAME, { revisionIds: ['stale'] });
    const db = new AppMemoryDb();
    db.write(state => ({ ...state, users: { ids: ['current'], byId: {} } }));
    await db.whenReady();
    expect(db.read().users.ids).toEqual(['current']);
    expect(db.read().helpCenter.revisionIds).toEqual([]);
  });

  it('keeps in-memory data usable when browser storage is missing or corrupt and fails atomic writes explicitly', async () => {
    vi.stubGlobal('indexedDB', undefined);
    localStorage.setItem(snapshotKey, '{');
    const db = await readyDb();
    expect(db.read().users.ids).toEqual([]);
    await db.writeIndexedDbTableEntry('missing', 'value');
    await db.deleteIndexedDbTableEntry('missing');
    expect(await db.readIndexedDbTableEntry('missing')).toBeNull();
    await expect(db.updateIndexedDbTableEntry('missing', () => 'value')).rejects.toThrow('IndexedDB unavailable');
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('sessionStorage', undefined);
    db.write(state => ({ ...state, users: { ids: ['still-here'], byId: {} } }));
    await db.flushToIndexedDb();
    expect(db.read().users.ids).toEqual(['still-here']);
    await db.resetStorage();
    expect(db.read().users.ids).toEqual([]);
  });

  it('stores concurrent image uploads as separate media entries with normalized owners and entities', async () => {
    const db = await readyDb();
    TestBed.configureTestingModule({ providers: [{ provide: DEVICE_DATABASE, useValue: db }] });
    const blob = new Blob(['image'], { type: 'image/png' });
    const record = {
      fileName: 'avatar.png', contentType: blob.type, size: blob.size,
      imageUrl: '/avatar.png', blob, createdAtIso: '2026-03-16T08:30:00Z'
    };
    try {
      const repository = TestBed.inject(LocalMediaRepository);
      await Promise.all([
        repository.saveImage({ ...record, ownerId: ' alice ', entityId: ' profile ' }),
        repository.saveImage({ ...record, ownerId: ' ', entityId: '', fileName: 'logo.png' })
      ]);
    } finally { TestBed.resetTestingModule(); }
    const connection = await openScopedDatabase();
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const tx = connection.transaction(APP_TABLES_STORE, 'readonly');
      const request = tx.objectStore(APP_TABLES_STORE).getAllKeys();
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
    }).finally(() => connection.close());
    const mediaKeys = keys.map(String).filter(key => key.startsWith('mediaImage:'));
    expect(mediaKeys).toHaveLength(2);
    const entries = await Promise.all(mediaKeys.map(key => db.readIndexedDbTableEntry<LocalMediaImageRecord>(key)));
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ fileName: 'avatar.png', ownerId: 'alice', entityId: 'profile', size: blob.size }),
      expect.objectContaining({ fileName: 'logo.png', ownerId: 'admin', entityId: 'shared', contentType: blob.type })
    ]));
  });
});
