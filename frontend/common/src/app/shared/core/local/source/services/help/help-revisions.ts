import type { HelpCenterDocumentKind, HelpCenterHeaderColor, HelpCenterRevisionDto } from '../../../../contracts/content/content.interface';
import type { HelpCenterContentBuilder } from '../../../../base/builders/help/help-center-content.builder';
import type { HelpCenterRevisionRecord, HelpCenterTable } from '../../entity/content/content.entity';
import { LocalHelpCenterMapper } from '../../mappers/help/help-center.mapper';

export interface HelpCatalog {
  readonly contentLanguages: readonly { lang: string; label: string }[];
  readonly helpCenterHeaderColors: readonly HelpCenterHeaderColor[];
  readonly explainableSurfaces: readonly { key: string; enabled: boolean }[];
}

export abstract class HelpRevisions {
  protected abstract get content(): typeof HelpCenterContentBuilder;
  protected abstract get catalog(): HelpCatalog;

  protected revisionKind(revision: Pick<HelpCenterRevisionRecord, 'documentKind'> | null | undefined): HelpCenterDocumentKind {
    return this.normalizeKind(revision?.documentKind);
  }

  protected revisionLang(revision: Pick<HelpCenterRevisionRecord, 'lang'> | null | undefined): string {
    return this.normalizeLang(revision?.lang);
  }

  protected normalizeKind(kind: string | null | undefined): HelpCenterDocumentKind {
    if (kind === 'privacy' || kind === 'terms' || kind === 'explanation') {
      return kind;
    }
    return 'help';
  }

  protected normalizeContextKey(kind: HelpCenterDocumentKind, contextKey: string | null | undefined, required = false): string | null {
    return this.content.normalizeContextKey(this.catalog.explainableSurfaces, kind, contextKey, required);
  }

  protected revisionContextKey(revision: Pick<HelpCenterRevisionRecord, 'documentKind' | 'contextKey'> | null | undefined): string | null {
    return this.normalizeContextKey(this.revisionKind(revision), revision?.contextKey, false);
  }

  protected normalizeLang(lang: string | null | undefined): string {
    return this.content.normalizeLang(lang);
  }

  protected languageLabel(lang: string | null | undefined): string { return this.content.languageLabel(lang); }

  protected availableLanguages(): Array<{ lang: string; label: string }> { return this.content.availableLanguages(this.catalog.contentLanguages); }

  protected activeRevisionKey(kind: HelpCenterDocumentKind, lang: string, contextKey?: string | null): string {
    const context = this.normalizeContextKey(kind, contextKey, false);
    return context ? `${kind}:${this.normalizeLang(lang)}:${context}` : `${kind}:${this.normalizeLang(lang)}`;
  }

  protected revisionsForKind(
    table: HelpCenterTable,
    kind: HelpCenterDocumentKind,
    lang = 'en',
    contextKey?: string | null
  ): HelpCenterRevisionDto[] {
    const language = this.normalizeLang(lang);
    const context = this.normalizeContextKey(kind, contextKey);
    return table.revisionIds
      .map(id => table.revisionsById[id])
      .filter((revision): revision is HelpCenterRevisionRecord => Boolean(revision))
      .filter(revision => this.content.storedDocumentKind(revision.documentKind) === kind && this.revisionLang(revision) === language)
      .filter(revision => kind !== 'explanation' || !context || this.revisionContextKey(revision) === context)
      .map(revision => LocalHelpCenterMapper.toDto(revision));
  }

  protected normalizedRevisionsById(table: HelpCenterTable): Record<string, HelpCenterRevisionRecord> {
    return Object.fromEntries(
      table.revisionIds
        .filter(id => Boolean(table.revisionsById[id]))
        .map(id => {
          const record = table.revisionsById[id]!;
          const documentKind = this.content.storedDocumentKind(record.documentKind);
          const lang = this.revisionLang(record);
          const contextKey = this.revisionContextKey(record);
          const languageLabel = this.languageLabel(lang);
          // Keep current guide sections instead of copying them for every seed insertion.
          if (record.documentKind === documentKind && record.lang === lang
            && record.contextKey === contextKey && record.languageLabel === languageLabel) return [id, record];
          return [id, LocalHelpCenterMapper.toRecord({
            ...LocalHelpCenterMapper.toDto(record), documentKind, contextKey, lang, languageLabel
          })];
        })
    ) as Record<string, HelpCenterRevisionRecord>;
  }
}
