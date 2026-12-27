import { APP_STATIC_DATA } from '../../../common/app-static-data';
import revisions from '../../../local/seed/data/help-center-revisions.json';
import { HelpCenterContentBuilder } from './help-center-content.builder';

describe('Help document description metadata', () => {
  for (const lang of ['en', 'hu'] as const) {
    for (const kind of ['help', 'privacy', 'terms', 'explanation'] as const) {
      it(`retains the ${lang} ${kind} description without a runtime seed dependency`, () => {
        const seed = revisions.find(row => row.documentKind === kind && row.lang === lang
          && (kind !== 'explanation' || row.contextKey === 'home'));
        expect(APP_STATIC_DATA.documentDescriptionsByLang[lang][kind]).toBe(seed?.description);
      });
    }
  }

  it('retains the existing empty English explanation default and Hungarian privacy wording', () => {
    expect(HelpCenterContentBuilder.defaultDescription('explanation', 'en')).toBe('');
    expect(HelpCenterContentBuilder.defaultDescription('privacy', 'hu')).toBe(
      'Folytatás előtt nézd át és fogadd el, hogyan használja az alkalmazás az adataidat.');
  });
});

describe('Help content editor defaults', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('chooses a supported non-English language from browser preferences and falls back without a browser', () => {
    vi.stubGlobal('navigator', { languages: ['en-GB', 'hu-HU'], language: 'en-US' });
    expect(HelpCenterContentBuilder.browserLanguage()).toBe('hu');
    vi.stubGlobal('navigator', { languages: [], language: 'hu' });
    expect(HelpCenterContentBuilder.browserLanguage()).toBe('hu');
    vi.stubGlobal('navigator', undefined);
    expect(HelpCenterContentBuilder.browserLanguage()).toBe('en');
    expect(HelpCenterContentBuilder.normalizeLang('unknown')).toBe('en');
  });

  it('uses the default English label for an unsupported language in a deployment without an English catalog', () => {
    class HungarianHelp extends HelpCenterContentBuilder {
      static override readonly languages = [{ lang: 'hu', label: 'Magyar' }];
    }
    expect(HungarianHelp.languageLabel('hu-HU')).toBe('Magyar');
    expect(HungarianHelp.languageLabel('de-AT')).toBe('English');
  });

  it('renders only the stored illustration for an incomplete migrated help section', () => {
    const section = JSON.parse('{"id":"photo","imageUrls":[null," /help.jpg ","/help.jpg"]}');
    section.imageUrls = HelpCenterContentBuilder.normalizeImageUrls(section.imageUrls);
    expect(section.imageUrls).toEqual(['/help.jpg']);
    const rendered = HelpCenterContentBuilder.dialogSection(section);
    expect(rendered.html).toContain('#lazy-src=%2Fhelp.jpg');
    expect(rendered.html).toContain('alt=""');
    expect(rendered.html).not.toContain('undefined');
    expect(rendered.showIcon).toBe(false);
  });

  it('keeps layout markers independent of the lazy image appended to the section', () => {
    const rendered = HelpCenterContentBuilder.dialogSection({
      id: 'help', title: 'Help & tips', icon: '', blurb: '',
      contentHtml: '   <!-- width: wide --><p>Text</p>  ', imageUrls: ['/help.jpg']
    });
    expect(rendered.layout).toBe('span-2');
    expect(rendered.html).toContain('<p>Text</p><figure');
    expect(rendered.html).toContain('alt="Help &amp; tips"');
    expect(rendered.showIcon).toBe(false);
  });

  it('only accepts an enabled explanation surface and keeps policy documents unscoped', () => {
    const surfaces = [{ key: 'home', enabled: true }, { key: 'edit', enabled: false }];
    expect(HelpCenterContentBuilder.normalizeContextKey(surfaces, 'explanation', ' home ', true)).toBe('home');
    expect(HelpCenterContentBuilder.normalizeContextKey(surfaces, 'privacy', 'home', true)).toBeNull();
    expect(HelpCenterContentBuilder.normalizeContextKey(surfaces, 'explanation', 'edit')).toBeNull();
    expect(() => HelpCenterContentBuilder.normalizeContextKey(surfaces, 'explanation', 'edit', true)).toThrow('canonical');
  });

  it('maps legacy panel widths and trims duplicate photos before applying the editor limit', () => {
    const widths = [['single', 'compact', 'one', '1'], ['double', 'wide', 'two', '2'], ['row', 'full', 'all', '3']];
    widths.forEach((names, index) => {
      for (const name of names) expect(HelpCenterContentBuilder.normalizePanelSpan(name)).toBe('span-' + (index + 1));
    });
    expect(HelpCenterContentBuilder.normalizeImageUrls([' one ', '', 'one', 'two', 'three'], 2)).toEqual(['one', 'two']);
    expect(HelpCenterContentBuilder.normalizeImageUrls(null)).toEqual([]);
  });

  it('provides local titles and document-specific icons for all editor modes', () => {
    const types = [
      ['privacy', 'Privacy', 'Adatvédelmi', 'policy'], ['terms', 'Terms', 'Feltételek', 'rule'],
      ['explanation', 'Explanation', 'Magyarázat', 'tips_and_updates'], ['help', 'Help', 'Súgó', 'help_outline']
    ] as const;
    for (const [kind, english, hungarian, icon] of types) {
      expect(HelpCenterContentBuilder.defaultTitle(kind, 4)).toBe(english + ' revision v4');
      expect(HelpCenterContentBuilder.defaultTitle(kind, 4, 'hu-HU')).toBe(hungarian + ' verzió v4');
      expect(HelpCenterContentBuilder.defaultSectionIcon(kind)).toBe(icon);
      if (kind !== 'explanation') {
        expect(HelpCenterContentBuilder.defaultDescription(kind)).toBe(APP_STATIC_DATA.documentDescriptionsByLang.en[kind]);
      }
      if (kind !== 'privacy') {
        expect(HelpCenterContentBuilder.defaultDescription(kind, 'hu')).toBe(APP_STATIC_DATA.documentDescriptionsByLang.hu[kind]);
      }
    }
  });
});
