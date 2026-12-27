// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExplanationGuideService } from '@shared/core/base/services/help/explanation-guide.service';
import { I18nService } from '@shared/core/base/services/localization/i18n.service';
import { Injector, signal } from './runtime/services';
import { Guide } from './Guide';

let root, host, scope, guide, load;
const state = presentation => ({
  activeRevision: {
    id: 'help', lang: 'en', version: 1, title: 'Help', presentation, headerColor: 'blue',
    sections: [{ id: 'intro', title: 'Start here', contentHtml: '<p>Choose your profile.</p>', guideStepId: 'profile' }]
  },
  guideFields: ['profile', 'chat'].map((id, order) => ({
    id, order, screenKey: 'home', group: 'menus', i18nKey: 'guide.' + id
  }))
});
const click = selector => act(async () => document.querySelector(selector).click());
const launcher = '[data-guide-field="guide-launcher"] button';
const next = '.explanation-guide-overlay__next button';
const settle = () => act(async () => { await vi.dynamicImportSettled(); });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', undefined);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, 100, 100, 40));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  scope = new Injector();
  scope.values.set(I18nService, { currentLanguage: signal('en'), revision: signal(1), translate: key => key });
  load = vi.fn().mockResolvedValue(state('tour'));
  guide = scope.run(() => new ExplanationGuideService({ isExplainableContext: () => true, loadState: load }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  scope.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = (context = 'home') => act(async () => root.render(<>
  <div data-guide-surface={context}>
    <button data-guide-field="profile">Profile</button>
    <button data-guide-field="chat">Chat</button>
  </div>
  <Guide services={{ guide }} context={context}/>
</>));

it('loads the current guide on demand and keeps the selected step and overlay visibility in sync with the service', async () => {
  const request = Promise.withResolvers();
  load.mockReturnValueOnce(request.promise);
  await render();
  expect(load).not.toHaveBeenCalled();
  await click(launcher);
  expect(load).toHaveBeenCalledWith('home', 'en');
  expect(guide.loading()).toBe(true);
  expect(host.querySelector('[role=dialog]')).toBeNull();
  await act(async () => request.resolve(state('tour')));
  await settle();
  expect(host.textContent).toContain('Choose your profile.');
  expect(guide.hasVisiblePopup()).toBe(true);
  await click(next);
  expect(guide.stepIndex()).toBe(1);
  expect(host.textContent).toContain('guide.chat.label');
  await click(next);
  expect(guide.popupOpen()).toBe(false);
  expect(guide.hasVisiblePopup()).toBe(false);
  expect(host.querySelector('[role=dialog]')).toBeNull();
});

it('reports an empty tour when the published guide has no targets on this surface', async () => {
  const value = state('tour');
  load.mockResolvedValueOnce({ ...value, guideFields: [{ ...value.guideFields[0], id: 'missing' }] });
  await render();
  await click(launcher);
  await settle();
  expect(guide.noGuide()).toBe(true);
  expect(host.textContent).toContain('guide.empty.body');
  await click('.explanation-guide-overlay__close');
  expect(guide.popupOpen()).toBe(false);
});

it('renders document guides separately and closes the old guide when its registered surface is replaced', async () => {
  load.mockResolvedValueOnce(state('document'));
  await render();
  await click(launcher);
  await settle();
  expect(host.querySelector('.explanation-popup__body').textContent).toContain('Choose your profile.');
  expect(host.querySelector(next)).toBeNull();
  await render('navigation');
  expect(guide.currentContextKey()).toBe('navigation');
  expect(guide.popupOpen()).toBe(false);
  expect(host.querySelector('.explanation-popup__body')).toBeNull();
});

it('dismisses the launcher for one context without disabling help on the next screen', async () => {
  vi.useFakeTimers();
  await render();
  function pointer(target, type, value) {
    const event = new MouseEvent(type, { bubbles: true, clientX: value, clientY: value, button: 0 });
    Object.assign(event, { pointerId: 1, isPrimary: true, pointerType: 'touch' });
    act(() => { target.dispatchEvent(event); });
  }
  const button = host.querySelector(launcher);
  button.getBoundingClientRect = () => new DOMRect(10, 10, 40, 40);
  pointer(button, 'pointerdown', 30);
  act(() => { vi.advanceTimersByTime(355); });
  host.querySelector('.floating-launcher-dismiss-target').getBoundingClientRect = () => new DOMRect(80, 80, 40, 40);
  pointer(window, 'pointermove', 100);
  pointer(window, 'pointerup', 100);
  expect(guide.enabled()).toBe(true);
  expect(host.querySelector(launcher)).toBeNull();
  expect(load).not.toHaveBeenCalled();
  await render('navigation');
  expect(host.querySelector(launcher)).toBeTruthy();
});
