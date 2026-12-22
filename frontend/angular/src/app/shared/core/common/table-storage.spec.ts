import { AppMemoryDb } from './app.db';
import { TableStorage } from './table-storage';
import { HELP_CENTER_TABLE_NAME } from '../local/source/entity/content/content.entity';

describe('TableStorage hydration', () => {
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
