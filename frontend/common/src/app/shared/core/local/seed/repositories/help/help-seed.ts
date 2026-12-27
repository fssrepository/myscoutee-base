import type { LocalDatabase } from '../../../common/memory.schema';
import type { HelpCenterMemorySchema } from '../../../source/entity/content/content.entity';
import { HelpRevisions } from '../../../source/services/help/help-revisions';
import type { HelpCenterDocumentKind } from '../../../../contracts/content/content.interface';
import type { HelpCenterRevisionDto } from '../../../../contracts/content/content.interface';
import { HELP_CENTER_TABLE_NAME } from '../../../source/entity/content/content.entity';
import type { HelpCenterGuideFieldRecord, HelpCenterTable } from '../../../source/entity/content/content.entity';
import { inject } from '@platform/runtime';

import type { HelpCenterAuditEntryDto } from '../../../../contracts';
import { LocalHelpCenterMapper } from '../../../source/mappers/help/help-center.mapper';
import { SeedHelpCenterContentBuilder } from '../../builders/help/help-center-content-seed.builder';
import { I18nService } from '../../../../base/services/localization/i18n.service';

export abstract class HelpCenterSeed<State extends HelpCenterMemorySchema> extends HelpRevisions {
  protected abstract readonly memoryDb: LocalDatabase<State>;
  protected abstract get seedBuilder(): typeof SeedHelpCenterContentBuilder;
  protected abstract guideFields(): HelpCenterGuideFieldRecord[];

  protected seedAdditionalGroups(_language?: string): boolean { return false; }

  protected legacyRevision(_kind: HelpCenterDocumentKind, _language: string, _context: string | null): HelpCenterRevisionDto | null {
    return null;
  }

  protected readonly i18n = inject(I18nService);

  protected ensureGuideFields(): boolean {
    const table = this.memoryDb.read()[HELP_CENTER_TABLE_NAME];
    const fields = this.guideFields();
    const nextById = Object.fromEntries(fields.map(field => {
      const id = `${field.screenKey}:${field.id}`;
      const record: HelpCenterGuideFieldRecord = { ...field };
      return [id, record];
    }));
    const nextIds = fields.map(field => `${field.screenKey}:${field.id}`);
    if (JSON.stringify(table.guideFieldIds ?? []) === JSON.stringify(nextIds)
      && JSON.stringify(table.guideFieldsById ?? {}) === JSON.stringify(nextById)) {
      return false;
    }
    this.memoryDb.write(state => ({
      ...state,
      [HELP_CENTER_TABLE_NAME]: {
        ...state[HELP_CENTER_TABLE_NAME],
        guideFieldsById: nextById,
        guideFieldIds: nextIds
      }
    }));
    return true;
  }

  protected async ensureSeeded(kind: HelpCenterDocumentKind, lang = 'en', contextKey?: string | null): Promise<boolean> {
    const table = this.memoryDb.read()[HELP_CENTER_TABLE_NAME];
    const language = this.normalizeLang(lang);
    const context = this.normalizeContextKey(kind, contextKey);
    const existingRevisions = this.revisionsForKind(table, kind, language, context);
    // Identity/version checks do not need translation catalogs or translated sections.
    let revision = this.cloneRevision(this.seedBuilder.defaultRevision(kind, language, context), kind);
    const upgradeSystemRevision = kind === 'help' && existingRevisions.length > 0
      && existingRevisions.every(value => value.version < revision.version
        && value.createdByUserId === 'system' && value.updatedByUserId === 'system');
    const activeKey = this.activeRevisionKey(kind, language, context);
    const activeExisting = existingRevisions.find(value => value.active)
      ?? existingRevisions.find(value => value.id === (table.activeRevisionIdsByKind?.[activeKey] ?? ''));
    const shouldSeedExplanationTour = kind === 'explanation'
      && !existingRevisions.some(value => value.id === revision.id || value.version === revision.version);
    const activeExistingIsSystemSeed = activeExisting?.createdByUserId === 'system'
      && activeExisting.updatedByUserId === 'system';
    const shouldActivateExplanationTour = shouldSeedExplanationTour
      && (!activeExisting || activeExistingIsSystemSeed);
    if (existingRevisions.length > 0 && !upgradeSystemRevision && !shouldSeedExplanationTour) {
      return this.ensureActiveRevision(table, kind, language, context, existingRevisions);
    }

    await this.i18n.ensureLanguageLoaded(language);
    revision = this.cloneRevision(this.seedBuilder.defaultRevision(
      kind, language, context, key => this.i18n.translateForLanguage(key, language)
    ), kind);

    const legacy = existingRevisions.length === 0 ? this.legacyRevision(kind, language, context) : null;
    if (legacy) legacy.active = false;
    if (kind === 'explanation') revision.active = shouldActivateExplanationTour || existingRevisions.length === 0;
    const shouldSetActiveRevision = shouldActivateExplanationTour || existingRevisions.length === 0
      || upgradeSystemRevision;
    const activeRevisionIdToSet = revision.id;

    const revisionContextKey = this.revisionContextKey(revision);
    const audit = this.auditEntry({
      action: 'seed',
      actorUserId: 'system',
      revision,
      message: `Seeded default ${this.seedBuilder.documentLabel(kind).toLowerCase()} revision v${revision.version}.`
    });

    this.memoryDb.write(state => {
      const current = state[HELP_CENTER_TABLE_NAME];
      return {
        ...state,
        [HELP_CENTER_TABLE_NAME]: {
          ...current,
          seeded: current.seeded || kind === 'help',
          seededKinds: { ...(current.seededKinds ?? {}), [kind]: true },
          activeRevisionId: kind === 'help' && language === 'en' ? revision.id : current.activeRevisionId,
          activeRevisionIdsByKind: shouldSetActiveRevision
            ? { ...(current.activeRevisionIdsByKind ?? {}), [this.activeRevisionKey(kind, language, revisionContextKey)]: activeRevisionIdToSet }
            : { ...(current.activeRevisionIdsByKind ?? {}) },
          revisionsById: {
            ...this.normalizedRevisionsById(current),
            ...Object.fromEntries(upgradeSystemRevision
              ? existingRevisions.map(value => [value.id, LocalHelpCenterMapper.toRecord({ ...value, active: false })])
              : []),
            ...Object.fromEntries(shouldActivateExplanationTour && activeExistingIsSystemSeed
              ? [[activeExisting.id, LocalHelpCenterMapper.toRecord({ ...activeExisting, active: false })]]
              : []),
            ...(legacy ? { [legacy.id]: LocalHelpCenterMapper.toRecord(legacy) } : {}),
            [revision.id]: LocalHelpCenterMapper.toRecord(revision)
          },
          revisionIds: [...current.revisionIds.filter(id => id !== revision.id), ...(legacy ? [legacy.id] : []), revision.id],
          auditById: {
            ...current.auditById,
            [audit.id]: LocalHelpCenterMapper.toRecord(audit)
          },
          auditIds: [...current.auditIds, audit.id]
        }
      };
    });
    return true;
  }

  protected ensureActiveRevision(
    table: HelpCenterTable,
    kind: HelpCenterDocumentKind,
    lang: string,
    contextKey: string | null,
    revisions: readonly HelpCenterRevisionDto[]
  ): boolean {
    const activeKey = this.activeRevisionKey(kind, lang, contextKey);
    const activeRevisionId = table.activeRevisionIdsByKind?.[activeKey] ?? null;
    if (activeRevisionId && table.revisionsById[activeRevisionId]) {
      return false;
    }
    const activeRevision = revisions.find(revision => revision.active) ?? revisions[0] ?? null;
    if (!activeRevision) {
      return false;
    }
    this.memoryDb.write(state => {
      const current = state[HELP_CENTER_TABLE_NAME];
      return {
        ...state,
        [HELP_CENTER_TABLE_NAME]: {
          ...current,
          seeded: current.seeded || kind === 'help',
          seededKinds: { ...(current.seededKinds ?? {}), [kind]: true },
          activeRevisionId: kind === 'help' && lang === 'en' ? activeRevision.id : current.activeRevisionId,
          activeRevisionIdsByKind: {
            ...(current.activeRevisionIdsByKind ?? {}),
            [activeKey]: activeRevision.id
          }
        }
      };
    });
    return true;
  }

  protected auditEntry(options: {
    action: HelpCenterAuditEntryDto['action'];
    actorUserId: string;
    revision: HelpCenterRevisionDto;
    message: string;
  }): HelpCenterAuditEntryDto {
    const documentKind = this.revisionKind(options.revision);
    return {
      id: `${documentKind}-audit-${options.revision.id}`,
      documentKind,
      lang: this.revisionLang(options.revision),
      languageLabel: this.languageLabel(this.revisionLang(options.revision)),
      revisionId: options.revision.id,
      version: options.revision.version,
      action: options.action,
      actorUserId: options.actorUserId.trim() || 'system',
      createdAtIso: new Date().toISOString(),
      message: options.message
    };
  }

  protected cloneRevision(revision: HelpCenterRevisionDto, kind = this.revisionKind(revision)): HelpCenterRevisionDto {
    const lang = this.revisionLang(revision);
    return {
      ...revision,
      documentKind: kind,
      contextKey: this.revisionContextKey(revision),
      lang,
      languageLabel: this.languageLabel(lang),
      sections: (revision.sections ?? []).map(section => ({
        ...section,
        imageUrls: [...(section.imageUrls ?? [])],
        details: [...(section.details ?? [])],
        points: [...(section.points ?? [])]
      }))
    };
  }

  async seedDefaults(requestedLanguage?: string): Promise<boolean> {
    await this.memoryDb.whenReady();
    let changed = false;
    const language = requestedLanguage === undefined ? undefined : this.normalizeLang(requestedLanguage);
    for (const option of this.availableLanguages().filter(option => !language || option.lang === language)) {
      for (const kind of ['help', 'privacy', 'terms'] as const) {
        changed = await this.ensureSeeded(kind, option.lang) || changed;
      }
      for (const context of this.seedBuilder.explanationBootstrapContextKeys()) {
        changed = await this.ensureSeeded('explanation', option.lang, context) || changed;
      }
    }
    changed = this.ensureGuideFields() || changed;
    changed = this.seedAdditionalGroups(language) || changed;
    if (changed) await this.memoryDb.flushToIndexedDb();
    return changed;
  }
}
