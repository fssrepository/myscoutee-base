import { By } from '@angular/platform-browser';
import { AccordionComponent, AppMenuComponent, OverlayNavigationStore, PopupComponent, UI_BRANDING } from '@fssrepository/myscoutee-components';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';

import { HelpCenterService } from '@common/app/shared/core';
import { FIREBASE_DEPLOYMENT } from '@common/app/shared/core/base/application-services';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import {
  DEFAULT_DEPLOYMENT_BRANDING,
  type DeploymentPrivacyContactDto
} from '@common/app/shared/core/contracts/platform/deployment-configuration.interface';
import { DocumentViewerComponent } from './document-viewer.component';
import type { DocumentViewerConfig } from '@common/app/shared/ui/components/document-viewer/document-viewer.types';
import enBundle from './document-viewer.en.json';

describe('DocumentViewerComponent deployment privacy tokens', () => {
  const branding = signal({ ...DEFAULT_DEPLOYMENT_BRANDING });
  const privacyContact = signal<DeploymentPrivacyContactDto>(
    unconfiguredPrivacyContact()
  );
  const i18nRevision = signal(0);
  const translations: Readonly<Record<string, string>> = {
    ...enBundle,
    'deployment.privacy.data.controller': 'Data controller',
    'deployment.privacy.contact.email': 'Privacy contact',
    'deployment.privacy.contact.not.published':
      'No privacy contact has been published.',
    'deployment.privacy.deletion.email.prefix':
      'You can also send a deletion request to',
    'deployment.privacy.deletion.email.suffix': '.',
    'document.terms.description':
      'Review the terms that apply when you use {productName}.'
  };

  beforeEach(() => {
    branding.set({ ...DEFAULT_DEPLOYMENT_BRANDING });
    privacyContact.set(unconfiguredPrivacyContact());
    i18nRevision.set(0);
    TestBed.configureTestingModule({
      imports: [DocumentViewerComponent],
      providers: [
        { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
        { provide: UI_BRANDING, useValue: branding.asReadonly() },
        {
          provide: FIREBASE_DEPLOYMENT,
          useValue: {
            branding: branding.asReadonly(),
            privacyContact: privacyContact.asReadonly()
          }
        },
        {
          provide: I18nService,
          useValue: {
            revision: i18nRevision.asReadonly(),
            currentLanguage: () => 'en',
            translate: (key: string) => translations[key] ?? key,
            translateParams: (
              key: string,
              values: Readonly<Record<string, string | number>>
            ) => interpolate(translations[key] ?? key, values)
          }
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { data: {} } }
        },
        {
          provide: HelpCenterService,
          useValue: {}
        }
      ]
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('renders the loaded route document without another user interaction', async () => {
    let complete!: () => void;
    const preload = new Promise<void>(resolve => { complete = resolve; });
    TestBed.overrideProvider(ActivatedRoute, { useValue: { snapshot: { data: { documentKind: 'privacy' } } } });
    TestBed.overrideProvider(HelpCenterService, { useValue: {
      preload: () => preload,
      activePrivacyRevision: () => ({ summary: 'Loaded privacy', description: 'Loaded content', version: 2, sections: [] })
    } });
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Loading privacy content');
    complete();
    await preload;
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Loaded privacy');
    expect(fixture.nativeElement.textContent).not.toContain('Loading privacy content');
  });

  it('renders the unavailable state when a route document fails to load', async () => {
    let fail!: (error: Error) => void;
    const preload = new Promise<void>((_resolve, reject) => { fail = reject; });
    TestBed.overrideProvider(ActivatedRoute, { useValue: { snapshot: { data: { documentKind: 'privacy' } } } });
    TestBed.overrideProvider(HelpCenterService, { useValue: { preload: () => preload } });
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    fixture.detectChanges();
    fail(new Error('Unavailable'));
    await preload.catch(() => undefined);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.document-viewer-status-loading')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Privacy is not available');
  });

  it('escapes and renders a configured contact without creating injected HTML', () => {
    privacyContact.set({
      configured: true,
      dataControllerName: '<Demo & Company>',
      privacyContactEmail: 'PRIVACY@EXAMPLE.TEST'
    });
    const fixture = createViewer(
      '{{deployment.privacy.contactDetails}}'
        + '{{deployment.privacy.deletionEmailRoute}}'
    );

    const rendered = privacyHtml(fixture.nativeElement);
    const emailLinks = rendered.querySelectorAll<HTMLAnchorElement>(
      'a[href="mailto:privacy@example.test"]'
    );

    expect(rendered.innerHTML).toContain(
      '&lt;Demo &amp; Company&gt;'
    );
    expect(rendered.textContent).toContain('<Demo & Company>');
    expect(rendered.querySelector('demo')).toBeNull();
    expect(emailLinks).toHaveLength(2);
  });

  it('renders the localized unconfigured message without a mailto link', () => {
    const fixture = createViewer(
      '{{deployment.privacy.contactDetails}}'
        + '{{deployment.privacy.deletionEmailRoute}}'
    );

    const rendered = privacyHtml(fixture.nativeElement);

    expect(rendered.textContent?.trim())
      .toBe('No privacy contact has been published.');
    expect(rendered.querySelector('a[href^="mailto:"]')).toBeNull();
  });

  it('removes unknown deployment tokens before rendering', () => {
    const fixture = createViewer(
      'Before {{deployment.privacy.unknown}} after'
    );

    const rendered = privacyHtml(fixture.nativeElement);

    expect(rendered.textContent).toBe('Before  after');
    expect(rendered.innerHTML).not.toContain('{{');
  });

  it('interpolates deployment branding in an i18n-backed description', () => {
    branding.set({
      ...DEFAULT_DEPLOYMENT_BRANDING,
      productName: 'Community Hub',
      revision: 3
    });
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    fixture.componentRef.setInput('config', {
      ...viewerConfig('<p>Terms</p>'),
      title: 'Usage terms',
      description: 'document.terms.description'
    });
    fixture.detectChanges();

    expect(
      fixture.nativeElement
        .querySelector('.document-viewer-title-wrap p')
        ?.textContent
        ?.trim()
    ).toBe('Review the terms that apply when you use Community Hub.');
  });

  it('keeps unchanged accordion rows and refreshes translated content on language changes', () => {
    const fixture = createViewer('{{deployment.privacy.contactDetails}}');
    const read = fixture.componentInstance['documentAccordionModel'];
    const first = read();
    fixture.detectChanges();
    fixture.detectChanges();
    expect(read()).toBe(first);
    i18nRevision.update(value => value + 1);
    fixture.detectChanges();
    expect(read()).not.toBe(first);
    expect(read().items[0].context?.id).toBe('contact-details');
  });

  it.each([
    { kind: 'terms', getter: 'activeTermsRevision', title: 'Usage terms', palette: 'amber', label: 'Terms of service' },
    { kind: 'help', getter: 'activeRevision', title: 'help', palette: 'teal', label: 'help' }
  ])('loads the $kind document, its version, and the published sections on the corresponding route', async route => {
    const preload = vi.fn().mockResolvedValue(undefined);
    const revision = { summary: 'Updated document', version: 5, headerColor: 'amber', sections: [
      { id: 'notice', title: 'Notice', blurb: 'Changed in this revision', points: ['First point'], details: ['Details'] }
    ] };
    TestBed.overrideProvider(ActivatedRoute, { useValue: { snapshot: { data: { documentKind: route.kind } } } });
    TestBed.overrideProvider(HelpCenterService, { useValue: { preload, [route.getter]: () => revision } });
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(preload).toHaveBeenCalledExactlyOnceWith(route.kind);
    expect(host.querySelector('h2')?.textContent?.trim()).toBe(route.title);
    expect(host.querySelector('.document-viewer-page')?.getAttribute('aria-label')).toBe(route.label);
    expect(host.querySelector('.document-viewer-status-loading')).not.toBeNull();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.querySelector('h2')?.textContent).toContain('Updated document');
    expect(host.querySelector('.document-viewer-version')?.textContent).toBe('v5');
    expect(host.querySelector('.document-viewer-head')?.classList.contains('document-viewer-header-' + route.palette)).toBe(true);
    expect(host.querySelector('.document-viewer-lead')?.textContent).toBe('Changed in this revision');
    expect(Array.from(host.querySelectorAll('li'), item => item.textContent?.trim())).toEqual(['First point', 'Details']);
  });

  it.each([
    ['terms', 'terms', 'rule', 'Terms are not available', 'Terms content is not available right now.'],
    ['unknown', 'help', 'help_outline', 'help.document.unavailable.title', 'help.document.unavailable.description']
  ])('uses the correct fallback content when the requested %s route cannot be loaded', async (documentKind, kind, icon, title, description) => {
    const preload = vi.fn().mockRejectedValue(new Error('offline'));
    TestBed.overrideProvider(ActivatedRoute, { useValue: { snapshot: { data: { documentKind } } } });
    TestBed.overrideProvider(HelpCenterService, { useValue: { preload } });
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(preload).toHaveBeenCalledWith(kind);
    const state = fixture.nativeElement.querySelector('.document-viewer-status') as HTMLElement;
    expect(state.querySelector('mat-icon')?.textContent).toBe(icon);
    expect(state.querySelector('h4')?.textContent).toBe(title);
    expect(state.querySelector('p')?.textContent).toBe(description);
  });

  function choices() {
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    const config: DocumentViewerConfig = {
      title: 'Choose settings', showBrand: false,
      sections: [
        { id: 'notice', title: 'Notice', tone: 'mandatory', blurb: 'Read this first' },
        { id: 'z', title: 'Offers', tone: 'optional', toggleable: true, selected: true, blurb: 'About offers' },
        { id: 'a', title: 'Research', tone: 'optional', toggleable: true, blurb: 'About research' }
      ],
      actions: [
        { id: 'save', label: 'Save changes', visible: 'dirty' },
        { id: 'archived', label: 'Archived', visible: false }
      ]
    };
    const host = fixture.nativeElement as HTMLElement;
    const change = (values: Partial<DocumentViewerConfig> = {}) => {
      fixture.componentRef.setInput('config', { ...config, ...values });
      fixture.detectChanges();
    };
    const emitted = vi.fn();
    fixture.componentInstance.action.subscribe(emitted);
    change();
    const click = (element: HTMLElement) => { element.click(); fixture.detectChanges(); };
    const toggle = (index: number) => click(host.querySelectorAll<HTMLButtonElement>('.ui-accordion__select')[index]);
    const expand = (index: number) => click(host.querySelectorAll<HTMLElement>('.ui-accordion__header')[index]);
    const save = () => host.querySelector<HTMLButtonElement>('.document-viewer-action-menu button');
    return { fixture, host, config, change, toggle, expand, emitted, save, click };
  }

  it('supplies a named event for a programmatic save without a pointer event', () => {
    const { fixture, toggle, config, emitted } = choices();
    toggle(1);
    fixture.componentInstance['emitDocumentAction'](config.actions![0]);
    expect(emitted).toHaveBeenCalledWith(expect.objectContaining({
      id: 'save', sourceEvent: expect.objectContaining({ type: 'save' })
    }));
  });

  it('distinguishes expansion from opt-in changes, retains edits across status changes, and emits sorted IDs', () => {
    const { host, toggle, expand, emitted, save, click, change } = choices();
    const lead = () => host.querySelector('.document-viewer-lead')?.textContent;
    expect(lead()).toBe('Read this first');
    expect(host.querySelector('.ui-accordion__item .ui-accordion__header')?.querySelector('button.ui-accordion__select')).toBeNull();
    expect(save()).toBeNull();
    expand(1);
    expect(lead()).toBe('About offers');
    expand(1);
    expect(lead()).toBeUndefined();
    toggle(0);
    toggle(1);
    expect(lead()).toBeUndefined();
    expect(save()).not.toBeNull();
    change({ statusMessage: 'Try again', statusTone: 'error' });
    expect(host.querySelector('[role=status]')?.textContent?.trim()).toBe('Try again');
    click(save()!);
    expect(emitted).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'save', selectedSectionIds: ['a'] }));
    toggle(0);
    click(save()!);
    expect(emitted).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'save', selectedSectionIds: ['a', 'z'] }));
    toggle(1);
    expect(save()).toBeNull();
    expect(emitted).toHaveBeenCalledTimes(2);
  });

  it('resets the dirty baseline on new saved selections and moves focus to the first surviving section', () => {
    const { host, config, change, toggle, save, expand } = choices();
    expand(2);
    toggle(1);
    expect(save()).not.toBeNull();
    change({ selectedSectionIds: [' a ', 'z', ''] });
    expect(save()).toBeNull();
    expect(host.querySelector('.document-viewer-lead')?.textContent).toBe('About research');
    change({ sections: [config.sections[1]], selectedSectionIds: [] });
    expect(host.querySelector('.document-viewer-lead')?.textContent).toBe('About offers');
    expect(host.querySelector('.ui-accordion__select')?.getAttribute('aria-pressed')).toBe('false');
    change({ sections: [], title: '', loading: true });
    expect(host.querySelector('.document-viewer-status-loading')?.textContent).toContain('Loading document');
    change({ sections: [] });
    expect(host.querySelector('h4')?.textContent).toBe('Document is not available');
    change({ open: false });
    expect(host.querySelector('.document-viewer-page')).toBeNull();
  });

  it('drops the previous selection and expanded section while a replacement document is absent', () => {
    const { fixture, host, config, change, toggle, expand, save } = choices();
    expand(2);
    toggle(1);
    expect(save()).not.toBeNull();
    fixture.componentRef.setInput('config', null);
    fixture.detectChanges();
    expect(fixture.componentInstance['documentAccordionModel']().items).toEqual([]);
    expect(host.querySelector('.document-viewer-lead')).toBeNull();
    change({ ...config, selectedSectionIds: [null as unknown as string, ' z '] });
    expect(save()).toBeNull();
    expect(host.querySelector('.document-viewer-lead')?.textContent).toBe('Read this first');
    expect(host.querySelector('.ui-accordion__select')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('ignores retired, mandatory and disabled actions delivered by a stale child menu', () => {
    const { fixture, config, change, emitted, save } = choices();
    const accordion = fixture.debugElement.query(By.directive(AccordionComponent)).componentInstance as AccordionComponent;
    for (const id of ['notice', 'retired']) {
      accordion.itemSelectionToggle.emit({ id, item: { id, title: 'Notice' }, selected: true, sourceEvent: new Event('click') });
    }
    fixture.detectChanges();
    expect(save()).toBeNull();
    accordion.itemSelectionToggle.emit({ id: 'a', item: { id: 'a', title: 'Research' }, selected: true, sourceEvent: new Event('click') });
    fixture.detectChanges();
    expect(save()).not.toBeNull();
    change({ actions: [{ ...config.actions![0], disabled: true }] });
    const menu = fixture.debugElement.query(By.directive(AppMenuComponent)).componentInstance as AppMenuComponent;
    for (const id of ['archived', 'save']) {
      menu.itemSelect.emit({ id, item: { id }, sourceEvent: new Event('click') });
    }
    expect(emitted).not.toHaveBeenCalled();
  });

  it('forwards a document popup close once without bubbling the event to the host', () => {
    const { fixture, change } = choices();
    const onClose = vi.fn();
    change({ shell: 'popup', closeOnBackdrop: false, onClose, closeAriaLabel: 'Leave document' });
    const popup = fixture.debugElement.query(By.directive(PopupComponent)).componentInstance as PopupComponent;
    expect(popup.model).toMatchObject({ closeOnBackdrop: false, closeAriaLabel: 'Leave document' });
    const event = new Event('click');
    const stop = vi.spyOn(event, 'stopPropagation');
    popup.model!.onClose!(event);
    expect(stop).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('renders the child-safety title and introductory paragraph once while retaining the rest of the guidance', () => {
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    fixture.componentRef.setInput('config', {
      title: 'Usage terms', sections: [{
        id: 'child-safety', title: 'Child safety', icon: 'shield', blurb: 'Keep children safe.',
        contentHtml: '<p>Keep children safe.</p><p>Tell a trusted adult.</p><p>Report concerns to the operator.</p>'
      }]
    } satisfies DocumentViewerConfig);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('.ui-accordion__header strong')?.textContent?.trim()).toBe('Child safety');
    const body = host.querySelector('.document-viewer-section-body')!;
    expect(Array.from(body.querySelectorAll('p'), paragraph => paragraph.textContent?.trim())).toEqual([
      'Keep children safe.', 'Tell a trusted adult.', 'Report concerns to the operator.'
    ]);
  });

  function createViewer(contentHtml: string) {
    const fixture = TestBed.createComponent(DocumentViewerComponent);
    fixture.componentRef.setInput('config', viewerConfig(contentHtml));
    fixture.detectChanges();
    return fixture;
  }

  function viewerConfig(contentHtml: string): DocumentViewerConfig {
    return {
      shell: 'page',
      open: true,
      showBrand: false,
      title: 'Privacy',
      sections: [{
        id: 'contact-details',
        title: 'Contact details',
        contentHtml
      }]
    };
  }

  function privacyHtml(host: HTMLElement): HTMLElement {
    const rendered = host.querySelector<HTMLElement>(
      '.document-viewer-html'
    );
    expect(rendered).not.toBeNull();
    return rendered!;
  }

  it('uses a generic accessible selection label when a translated optional heading is blank', () => {
    const { host, config, change, toggle } = choices();
    change({ sections: [{ ...config.sections[2], title: '   ' }] });
    const button = host.querySelector<HTMLButtonElement>('.ui-accordion__select')!;
    expect(button.getAttribute('aria-label')).toBe('Select Section');
    toggle(0);
    expect(button.getAttribute('aria-label')).toBe('Section selected');
  });

  it('restores the first visible section after a toggle from a previously rendered revision arrives late', () => {
    const { fixture, host, config, change } = choices();
    const [notice, offers] = config.sections;
    const accordion = fixture.debugElement.query(By.directive(AccordionComponent)).componentInstance as AccordionComponent;
    const retained = { sections: [notice] };
    change(retained);
    accordion.itemToggle.emit({ id: offers.id, item: { id: offers.id, title: offers.title }, open: true,
      sourceEvent: new MouseEvent('click') });
    change({ ...retained, statusMessage: 'Revision updated' });
    expect(host.querySelector('.document-viewer-lead')?.textContent).toBe('Read this first');
    expect(host.querySelectorAll('.ui-accordion__item')).toHaveLength(1);
  });

});

function unconfiguredPrivacyContact(): DeploymentPrivacyContactDto {
  return {
    configured: false,
    dataControllerName: '',
    privacyContactEmail: ''
  };
}

function interpolate(
  value: string,
  values: Readonly<Record<string, string | number>>
): string {
  return Object.entries(values).reduce(
    (result, [key, item]) => result.replaceAll(`{${key}}`, `${item}`),
    value
  );
}
