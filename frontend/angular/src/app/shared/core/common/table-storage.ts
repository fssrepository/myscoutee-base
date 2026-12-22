import { HELP_CENTER_TABLE_NAME, type HelpCenterMemorySchema } from '../local/source/entity/content/content.entity';
import { signal } from '@angular/core';
import { USERS_TABLE_NAME } from '../local/source/entity/accounts/user.entity';
import type { LocalDatabase } from '../local/common/memory.schema';
import {
  type AppStorageScope, APP_STORAGE_SCOPE, APP_SCOPED_INDEXED_DB_VERSION, APP_I18N_BUNDLES_STORE,
  APP_TABLES_STORE, appMemoryDbStorageKey, appScopedIndexedDbName,
  createAppScopedObjectStores, removeScopedStorageEntries
} from './storage-scope';

type StoredTables = HelpCenterMemorySchema & { [USERS_TABLE_NAME]: { ids: readonly string[] } };

export abstract class TableStorage<State extends StoredTables> implements LocalDatabase<State> {
  protected abstract get schemaKeys(): readonly (keyof State & string)[];
  protected abstract createEmptyState(): State;
  protected abstract normalizeState(value: unknown, fallback?: State): State;
  protected abstract shouldPersistIndexedDbTable(key: string, value: unknown): boolean;
  protected abstract stateForLocalStoragePersistence(state: State): Partial<State>;

  protected indexedDbEntryForPersistence(_key: string, value: unknown): unknown {
    return this.indexedDbPlainValue(value);
  }

  protected restoreStoredState(value: unknown, fallback = this.createEmptyState()): State {
    return this.normalizeState(value, fallback);
  }

  protected hydrateState(snapshot: State): State {
    return this.normalizeState(snapshot);
  }

  protected prepareWrite(updated: State, _previous: State): State {
    return this.normalizeState(updated);
  }

  protected readonly _tables = signal<State>(this.loadInitialState());

  private pendingPersistState: State | null = null;

  private persistTimerId: ReturnType<typeof setTimeout> | null = null;

  private resetStoragePromise: Promise<void> | null = null;

  private storageResetComplete = false;

  private hydrationComplete = false;

  private readonly hydrationReady: Promise<void>;

  protected get storageScope(): AppStorageScope {
    return APP_STORAGE_SCOPE;
  }

  protected get storageEnabled(): boolean {
    return this.storageScope === APP_STORAGE_SCOPE;
  }

  readonly tables = this._tables.asReadonly();

  constructor() {
    this.hydrationReady = this.storageEnabled // NOSONAR S7059: eager hydration is retained in hydrationReady and awaited by whenReady().
      ? this.hydrateFromIndexedDb()
      : this.completeInactiveHydration();
  }

  read(): State {
    return this._tables();
  }

  async whenReady(): Promise<void> {
    try {
      await this.hydrationReady;
    } catch {
      // Keep callers unblocked if IndexedDB hydration fails.
    }
  }

  async flushToIndexedDb(): Promise<void> {
    await this.whenReady();
    if (this.persistTimerId !== null) {
      clearTimeout(this.persistTimerId);
      this.persistTimerId = null;
    }
    const pendingState = this.pendingPersistState ?? this._tables();
    this.pendingPersistState = null;
    if (this.storageEnabled) {
      this.persist(pendingState);
    }
    await this.persistToIndexedDb(pendingState, true);
  }

  async resetStorage(): Promise<void> {
    await this.resetStoragePreservingTables([]);
  }

  async resetStoragePreservingTables(preservedTableNames: readonly string[]): Promise<void> {
    await this.whenReady();
    const preservedTableNameSet = new Set(preservedTableNames.map(tableName => tableName.trim()).filter(Boolean));
    const fullReset = preservedTableNameSet.size === 0;
    const currentState = this._tables();
    const nextState = this.createEmptyState();
    for (const tableName of this.schemaKeys) {
      if (preservedTableNameSet.has(tableName)) {
        nextState[tableName] = currentState[tableName];
      }
    }

    if (this.persistTimerId !== null) {
      clearTimeout(this.persistTimerId);
      this.persistTimerId = null;
    }
    this.pendingPersistState = null;
    this._tables.set(nextState);

    if (typeof localStorage !== 'undefined') {
      try {
        if (fullReset) {
          removeScopedStorageEntries(localStorage, this.storageScope);
        } else {
          localStorage.removeItem(this.storageKey);
        }
      } catch {
        // A blocked localStorage should not break demo bootstrap.
      }
    }
    if (fullReset && typeof sessionStorage !== 'undefined') {
      try {
        removeScopedStorageEntries(sessionStorage, this.storageScope);
      } catch {
        // A blocked sessionStorage should not break demo bootstrap.
      }
    }

    const db = await this.openIndexedDb(true);
    if (!db) {
      return;
    }
    await new Promise<void>(resolve => {
      const tx = db.transaction(APP_TABLES_STORE, 'readwrite');
      tx.objectStore(APP_TABLES_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
    if (fullReset && db.objectStoreNames.contains(APP_I18N_BUNDLES_STORE)) {
      await new Promise<void>(resolve => {
        const tx = db.transaction(APP_I18N_BUNDLES_STORE, 'readwrite');
        tx.objectStore(APP_I18N_BUNDLES_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    }
  }

  async resetStorageOnce(): Promise<void> {
    if (this.storageResetComplete) {
      return;
    }
    if (!this.resetStoragePromise) {
      this.resetStoragePromise = this.resetStorage()
        .finally(() => {
          this.storageResetComplete = true;
          this.resetStoragePromise = null;
        });
    }
    await this.resetStoragePromise;
  }

  async readIndexedDbTableEntry<T = unknown>(key: string): Promise<T | null> {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      return null;
    }
    const db = await this.openIndexedDb(true);
    if (!db) {
      return null;
    }
    return await this.readIndexedDbEntry(db, normalizedKey) as T | null;
  }

  async writeIndexedDbTableEntry(key: string, value: unknown): Promise<void> {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      return;
    }
    const db = await this.openIndexedDb(true);
    if (!db) {
      return;
    }
    await this.putIndexedDbEntry(db, normalizedKey, this.indexedDbEntryForPersistence(normalizedKey, value));
  }

  /** Atomic, small-entry update without serializing the application memory snapshot. */
  async updateIndexedDbTableEntry<T>(key: string, update: (value: T | null) => T): Promise<T> {
    const db = await this.openIndexedDb(true);
    if (!db) throw new Error('IndexedDB unavailable');
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(APP_TABLES_STORE, 'readwrite');
      const table = transaction.objectStore(APP_TABLES_STORE);
      const request = table.get(key);
      let next: T;
      request.onsuccess = () => {
        try { next = update((request.result ?? null) as T | null); table.put(next, key); }
        catch (error) { transaction.abort(); reject(error); }
      };
      transaction.oncomplete = () => resolve(next!);
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
  }

  async deleteIndexedDbTableEntry(key: string): Promise<void> {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      return;
    }
    const db = await this.openIndexedDb(true);
    if (!db) {
      return;
    }
    await new Promise<void>(resolve => {
      const tx = db.transaction(APP_TABLES_STORE, 'readwrite');
      tx.objectStore(APP_TABLES_STORE).delete(normalizedKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  }

  private loadInitialState(): State {
    const fallback = this.createEmptyState();
    if (!this.canUseStorage()) {
      return fallback;
    }
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) {
        return fallback;
      }
      const parsed = JSON.parse(raw) as unknown;
      return this.restoreStoredState(parsed, fallback);
    } catch {
      return fallback;
    }
  }

  private persist(state: State): void {
    if (!this.canUseStorage()) {
      return;
    }
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(this.stateForLocalStoragePersistence(state)));
    } catch {
      // Ignore quota/private-mode write failures in demo mode.
    }
  }

  private schedulePersist(state: State): void {
    this.pendingPersistState = state;
    if (this.persistTimerId !== null) {
      clearTimeout(this.persistTimerId);
    }
    this.persistTimerId = setTimeout(() => {
      this.persistTimerId = null;
      const pendingState = this.pendingPersistState;
      this.pendingPersistState = null;
      if (!pendingState) {
        return;
      }
      this.persist(pendingState);
      void this.persistToIndexedDb(pendingState);
    }, 32);
  }

  private async completeInactiveHydration(): Promise<void> {
    this.hydrationComplete = true;
  }

  private mergeHydratedStateWithCurrent(incoming: State, current: State): State {
    const currentHelpCenter = current[HELP_CENTER_TABLE_NAME];
    const incomingHelpCenter = incoming[HELP_CENTER_TABLE_NAME];
    const currentPrivacyConsentsById = currentHelpCenter.privacyConsentsById ?? {};
    const incomingPrivacyConsentsById = incomingHelpCenter.privacyConsentsById ?? {};
    const mergedPrivacyConsentsById = {
      ...currentPrivacyConsentsById,
      ...incomingPrivacyConsentsById
    };
    const mergedPrivacyConsentIds = [
      ...(currentHelpCenter.privacyConsentIds ?? []),
      ...(incomingHelpCenter.privacyConsentIds ?? [])
    ];
    return {
      ...incoming,
      [HELP_CENTER_TABLE_NAME]: {
        ...incomingHelpCenter,
        privacyConsentsById: mergedPrivacyConsentsById,
        privacyConsentIds: [...new Set([
          ...mergedPrivacyConsentIds,
          ...Object.keys(mergedPrivacyConsentsById)
        ])],
        guideFieldsById: {
          ...(currentHelpCenter.guideFieldsById ?? {}),
          ...(incomingHelpCenter.guideFieldsById ?? {})
        },
        guideFieldIds: [...new Set([
          ...(currentHelpCenter.guideFieldIds ?? []),
          ...(incomingHelpCenter.guideFieldIds ?? [])
        ])]
      }
    };
  }

  private async hydrateFromIndexedDb(): Promise<void> {
    try {
      const snapshot = await this.readFromIndexedDb();
      if (!snapshot) {
        return;
      }
      const current = this._tables();
      const normalized = this.mergeHydratedStateWithCurrent(this.hydrateState(snapshot), current);
      const currentHasUsers = current[USERS_TABLE_NAME].ids.length > 0;
      const incomingHasUsers = normalized[USERS_TABLE_NAME].ids.length > 0;
      if (currentHasUsers && !incomingHasUsers) {
        return;
      }
      this._tables.set(normalized);
    } finally {
      if (this.persistTimerId !== null) {
        clearTimeout(this.persistTimerId);
        this.persistTimerId = null;
      }
      this.pendingPersistState = null;
      this.hydrationComplete = true;
    }
  }

  private async readFromIndexedDb(): Promise<State | null> {
    const primaryDb = await this.openIndexedDb();
    if (primaryDb) {
      const primarySnapshot = await this.readStateFromIndexedDb(primaryDb);
      if (primarySnapshot) {
        return primarySnapshot;
      }
    }
    return null;
  }

  private async readStateFromIndexedDb(db: IDBDatabase): Promise<State | null> {
    const partialState: Record<string, unknown> = {};
    let hasStoredTable = false;
    await Promise.all(this.schemaKeys.map(async key => {
      const entry = await this.readIndexedDbEntry(db, key);
      if (entry === null) {
        return;
      }
      partialState[key] = entry;
      hasStoredTable = true;
    }));

    if (!hasStoredTable) {
      return null;
    }

    return this.restoreStoredState(partialState);
  }

  private async persistToIndexedDb(state: State, force = false): Promise<void> {
    const db = await this.openIndexedDb(force);
    if (!db) {
      return;
    }
    await Promise.all(this.schemaKeys.map(key => {
      const value = this.indexedDbEntryForPersistence(key, state[key]);
      return this.shouldPersistIndexedDbTable(key, value)
        ? this.putIndexedDbEntry(db, key, value)
        : this.deleteIndexedDbEntry(db, key);
    }));
  }

  protected indexedDbPlainValue(value: unknown): unknown {
    return this.toIndexedDbPlainValue(value, new WeakSet<object>());
  }

  protected hasEntries(value: unknown): boolean {
    return Array.isArray(value) && value.length > 0;
  }

  private toIndexedDbPlainValue(value: unknown, seen: WeakSet<object>): unknown {
    if (
      value === null
      || typeof value === 'string'
      || typeof value === 'number'
      || typeof value === 'boolean'
    ) {
      return value;
    }
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
      return null;
    }
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(item => this.toIndexedDbPlainValue(item, seen));
    }
    if (typeof value !== 'object') {
      return null;
    }
    if (seen.has(value)) {
      return null;
    }
    seen.add(value);
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
        continue;
      }
      next[key] = this.toIndexedDbPlainValue(entry, seen);
    }
    seen.delete(value);
    return next;
  }

  private readIndexedDbEntry(db: IDBDatabase, key: string): Promise<unknown | null> {
    return new Promise<unknown | null>(resolve => {
      const tx = db.transaction(APP_TABLES_STORE, 'readonly');
      const store = tx.objectStore(APP_TABLES_STORE);
      const request = store.get(key);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => resolve(null);
    });
  }

  private putIndexedDbEntry(db: IDBDatabase, key: string, value: unknown): Promise<void> {
    return new Promise<void>(resolve => {
      const tx = db.transaction(APP_TABLES_STORE, 'readwrite');
      tx.objectStore(APP_TABLES_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  }

  private deleteIndexedDbEntry(db: IDBDatabase, key: string): Promise<void> {
    return new Promise<void>(resolve => {
      const tx = db.transaction(APP_TABLES_STORE, 'readwrite');
      tx.objectStore(APP_TABLES_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  }

  private openIndexedDb(force = false): Promise<IDBDatabase | null> {
    if ((!force && !this.storageEnabled) || typeof indexedDB === 'undefined') {
      return Promise.resolve(null);
    }
    return new Promise<IDBDatabase | null>(resolve => {
      const request = indexedDB.open(this.indexedDbName, APP_SCOPED_INDEXED_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        createAppScopedObjectStores(db);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
  }

  private canUseStorage(): boolean {
    return this.storageEnabled && typeof localStorage !== 'undefined';
  }

  private get storageKey(): string {
    return appMemoryDbStorageKey(this.storageScope);
  }

  private get indexedDbName(): string {
    return appScopedIndexedDbName(this.storageScope);
  }

  write(updater: (current: State) => State): void {
    const previous = this._tables();
    const next = this.prepareWrite(updater(previous), previous);
    this._tables.set(next);
    if (!this.hydrationComplete || !this.storageEnabled) {
      return;
    }
    this.schedulePersist(next);
  }
}
