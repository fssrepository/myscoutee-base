import { AppUtils } from './app-utils';
import { DEMO_MEDIA_ROOT } from '../common/public-media';

describe('Chat composition', () => {
  it('converts whole emoticons beside punctuation without rewriting urls, times or inline fragments', () => {
    expect(AppUtils.convertAsciiEmojis('O:-) (:D) <:3 https://host/ 12:00 ok:) >:)! </3'))
      .toBe('😇 (😄) <:3 https://host/ 12:00 ok:) 😈! 💔');
    expect(AppUtils.convertAsciiEmojis(undefined)).toBe('');
    for (const { token, emoji } of AppUtils.asciiEmojiConversions()) {
      expect(AppUtils.convertAsciiEmojis(token)).toBe(emoji);
    }
  });

  it('matches case-insensitively, gives shorter completions priority and respects the suggestion count', () => {
    const suggestions = (prefix: string, limit: number) =>
      AppUtils.asciiEmojiSuggestionsForToken(prefix, limit).map(item => item.token);
    expect(suggestions(' : ', 3.8)).toEqual([':)', ':D', ':(']);
    expect(suggestions(':P', 2)).toEqual([':P', ':p']);
    expect(suggestions('x', 0)).toEqual(['xD']);
    expect(AppUtils.asciiEmojiSuggestionsForToken(null)).toEqual([]);
  });

  it('suggests the same tokens in brackets that sending the message would convert', () => {
    expect(AppUtils.replaceTrailingAsciiEmojiToken('hello [:-', '😄')).toBe('hello [😄');
    expect(AppUtils.trailingAsciiEmojiToken('(:(')).toBe(':(');
    expect(AppUtils.replaceTrailingAsciiEmojiToken('{:(', '🙁')).toBe('{🙁');
    expect(AppUtils.convertAsciiEmojis('hello [:-D] {:(}')).toBe('hello [😄] {🙁}');
  });

  it('replaces only the unfinished token under the caret and leaves completed input intact', () => {
    expect(AppUtils.replaceTrailingAsciiEmojiToken('hello :-', '😄')).toBe('hello 😄');
    for (const text of ['hello :-) ', 'hello', 'https://example.test/:', '123456789:']) {
      expect(AppUtils.replaceTrailingAsciiEmojiToken(text, '😄')).toBe(text);
    }
    expect(AppUtils.trailingAsciiEmojiToken(null)).toBe('');
    expect(AppUtils.replaceTrailingAsciiEmojiToken(undefined, '😄')).toBe('');
  });
});

describe('Profile and media values', () => {
  it('uses the requested image size without altering non-key parameters, fragments or the media source', () => {
    expect(AppUtils.mediaImageVariantUrl('/api/media?preview=1&key=private%2Fimages%2Fa%2Fsmall.webp#photo', 'large'))
      .toBe('/api/media?preview=1&key=private%2Fimages%2Fa%2Flarge.webp#photo');
    expect(AppUtils.mediaImageVariantUrl(DEMO_MEDIA_ROOT + 'public/branding/images/p/large.webp', 'medium'))
      .toBe(DEMO_MEDIA_ROOT + 'public/branding/images/p/medium.webp');
  });

  it.each([
    '/api/media?key=images%EE',
    '/api/media?key=attachments%2Fa%2Fsmall.webp',
    '/api/media?key=images%2Fexample%2F',
    '/api/media?key=images%2Fa%2Foriginal.jpg',
    DEMO_MEDIA_ROOT + 'public/demo/images/a/small.png'
  ])('preserves %s when there is no supported image variant', url => {
    expect(AppUtils.mediaImageVariantUrl(' ' + url + ' ', 'medium')).toBe(url);
  });

  it('falls back to a generic avatar and uses the first two name components when available', () => {
    expect(AppUtils.initialsFromText('  \t ')).toBe('U');
    expect(AppUtils.initialsFromText('  áron ')).toBe('ÁR');
    expect(AppUtils.initialsFromText(' nagy  éva  anna ')).toBe('NÉ');
  });

  it('keeps normalized profile values in their original order and ignores missing or duplicate values', () => {
    const photos = ['', '  ', ' b ', 'a', ' b'];
    expect(AppUtils.firstImageUrl(photos)).toBe('b');
    expect(AppUtils.uniqueTrimmedStrings([undefined, ...photos, null])).toEqual(['b', 'a']);
    expect(AppUtils.normalizeMessages({ ' name ': ' Név ', empty: ' ', ' ': 'ignored' }, key => key.trim()))
      .toEqual({ name: 'Név' });
    expect(AppUtils.normalizeLanguage(' HU-hu;q=1.0, en-US')).toBe('hu');
    expect(['Ő', 'O', 'Z', 'O'].sort(AppUtils.compareCodeUnits)).toEqual(['O', 'O', 'Z', 'Ő']);
    expect(AppUtils.compareCodeUnits('user', 'user')).toBe(0);
  });

  it('ignores a missing language or unavailable image slots in an incomplete profile', () => {
    expect(AppUtils.normalizeLanguage(undefined)).toBe('');
    expect(AppUtils.normalizeLanguage(null)).toBe('');
    expect(AppUtils.firstImageUrl([null, ' ', undefined, ' /photo.webp '])).toBe('/photo.webp');
    expect(AppUtils.firstImageUrl([undefined, null])).toBe('');
  });
});
