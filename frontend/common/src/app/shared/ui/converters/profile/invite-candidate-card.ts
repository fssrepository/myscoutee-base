import type { ImageCardData, ImageCardMediaAction } from '@fssrepository/myscoutee-components';

export function inviteCandidateCard(
  candidate: { id: string; name?: string; avatarUrl?: string | null; initials?: string },
  subtitle: string,
  mediaActions: readonly ImageCardMediaAction[]
): ImageCardData {
  return {
    id: candidate.id,
    title: candidate.name ?? '',
    subtitle,
    imageUrl: candidate.avatarUrl,
    aspectRatio: '3 / 4',
    mediaFit: 'contain',
    placeholderIcon: 'highlight_off',
    placeholderLabel: candidate.initials,
    layout: 'overlay',
    toneClass: 'subevent-member-image-card activity-member-image-card asset-invite-candidate-card',
    mediaActions
  };
}
