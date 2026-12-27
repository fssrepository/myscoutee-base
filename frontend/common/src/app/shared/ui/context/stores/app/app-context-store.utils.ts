import type { HelpCenterRevisionDto, HelpCenterStateDto } from '../../../../core/contracts/content/content.interface';

// The privacy store supplies empty lists for its view. Editable documents retain omitted fields.
type CloneOptions = { preserveOptionalLists?: boolean };

export function cloneHelpCenterState(state: HelpCenterStateDto, options?: CloneOptions): HelpCenterStateDto {
  return {
    activeRevision: state.activeRevision ? cloneHelpCenterRevision(state.activeRevision, options) : null,
    revisions: state.revisions.map(revision => cloneHelpCenterRevision(revision, options)),
    auditTrail: state.auditTrail.map(entry => ({ ...entry })),
    availableLanguages: state.availableLanguages.map(language => ({ ...language })),
    guideFields: state.guideFields.map(field => ({ ...field }))
  };
}

export function cloneHelpCenterRevision(revision: HelpCenterRevisionDto, options?: CloneOptions): HelpCenterRevisionDto {
  return {
    ...revision,
    sections: revision.sections.map(section => ({
      ...section,
      imageUrls: [...(section.imageUrls ?? [])],
      ...(options?.preserveOptionalLists && !section.details ? {} : { details: [...(section.details ?? [])] }),
      ...(options?.preserveOptionalLists && !section.points ? {} : { points: [...(section.points ?? [])] })
    }))
  };
}
