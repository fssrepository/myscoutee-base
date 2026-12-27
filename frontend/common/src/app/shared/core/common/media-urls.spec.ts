import { describe, expect, it } from 'vitest';
import { MYSCOUTEE_IMAGE_URLS } from './image-urls';
import { isPublicMediaUrl } from './public-media';

describe('Media source resolution', () => {
  it('resolves language-specific help illustrations only when all source segments are present', () => {
    const { resolveSourceUrl } = MYSCOUTEE_IMAGE_URLS;
    expect(resolveSourceUrl('help-seeded-image:HU/Chat/Send-Reply'))
      .toBe('assets/help-center/explanations/hu/chat/send-reply.svg');
    for (const url of ['help-seeded-image:hu/chat', 'help-seeded-image:hu/../reply', '/images/profile.webp']) {
      expect(resolveSourceUrl(url)).toBe(url);
    }
  });

  it('keeps missing keys, private uploads and traversal out of public media cache paths', () => {
    const origin = 'https://app.example.test';
    for (const path of ['/media/public', '/api/media/public']) {
      expect(isPublicMediaUrl(new URL(path + '?key=public/branding/logo.webp', origin))).toBe(true);
      for (const query of ['', '?id=logo', '?key=images/profiles/photo', '?key=public/demo/../private']) {
        expect(isPublicMediaUrl(new URL(path + query, origin))).toBe(false);
      }
    }
  });
});
