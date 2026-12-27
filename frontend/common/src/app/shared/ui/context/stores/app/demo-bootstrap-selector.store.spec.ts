import { TestBed } from '@platform/testing';
import { DEMO_SELECTOR, DemoBootstrapSelectorStore } from './demo-bootstrap-selector.store';

describe('Demo selector request lifecycle', () => {
  function selector() {
    class Selector {}
    TestBed.configureTestingModule({ providers: [
      { provide: DEMO_SELECTOR, useValue: { loadComponent: async () => Selector } }
    ] });
    return TestBed.inject(DemoBootstrapSelectorStore);
  }

  afterEach(() => TestBed.resetTestingModule());

  it('keeps the replacement open if a previous selection succeeds after the request changed', async () => {
    const store = selector();
    let finish!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    store.openDemoBootstrapSelector({ mode: 'member', onSelect: () => pending });
    const selecting = store.demoBootstrapSelector()!.onSelect('alice', 'member');
    store.openDemoBootstrapSelector({ mode: 'operator', onSelect: () => true });
    const operator = store.demoBootstrapSelector()!;
    finish(true);
    expect(await selecting).toBe(true);
    expect(store.demoBootstrapSelector()).toBe(operator);
    await operator.onSelect('bob', 'operator');
    expect(store.demoBootstrapSelector()).toBeNull();
  });

  it('leaves a replacement opened by the close handler active and allows it to close independently', () => {
    const store = selector();
    const onClose = vi.fn();
    store.openDemoBootstrapSelector({
      mode: 'member', onSelect: () => false,
      onClose: () => store.openDemoBootstrapSelector({ mode: 'admin', onSelect: () => true, onClose })
    });
    store.demoBootstrapSelector()!.onClose!();
    expect(store.demoBootstrapSelector()?.mode).toBe('admin');
    expect(onClose).not.toHaveBeenCalled();
    store.demoBootstrapSelector()!.onClose!();
    expect(onClose).toHaveBeenCalledOnce();
    expect(store.demoBootstrapSelector()).toBeNull();
  });

  it('keeps retryable results open and clears only the active request if its close handler throws', async () => {
    const store = selector();
    store.openDemoBootstrapSelector({
      mode: 'operator', selectableModes: ['admin', 'admin'], title: ' Choose ', subtitle: ' ', autoSelectUserId: ' bob ',
      onSelect: id => id === 'bob' ? 'Unavailable' : false,
      onClose: () => { throw new Error('Close failed'); }
    });
    const current = store.demoBootstrapSelector()!;
    expect(current).toMatchObject({
      selectableModes: ['operator', 'admin'], title: 'Choose', subtitle: undefined, autoSelectUserId: 'bob'
    });
    expect(await current.onSelect('bob', 'operator')).toBe('Unavailable');
    expect(store.demoBootstrapSelector()).toBe(current);
    expect(await current.onSelect('alice', 'admin')).toBe(false);
    expect(store.demoBootstrapSelector()).toBe(current);
    expect(current.onClose).toThrow('Close failed');
    expect(store.demoBootstrapSelector()).toBeNull();
  });
});
