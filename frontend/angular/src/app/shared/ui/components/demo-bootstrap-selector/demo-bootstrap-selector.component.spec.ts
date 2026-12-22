import { TestBed } from '@angular/core/testing';
import { DEMO_SELECTOR } from '../../context/stores/app/demo-bootstrap-selector.store';
import { DemoBootstrapSelectorComponent } from './demo-bootstrap-selector.component';

describe('Demo selector rows', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('reuses unchanged rows and refreshes status and selection on a new list', () => {
    const isNewProfile = vi.fn(user => user.id === 'new');
    TestBed.configureTestingModule({ providers: [
      { provide: DEMO_SELECTOR, useValue: { users: {}, isNewProfile } }
    ] });
    const fixture = TestBed.createComponent(DemoBootstrapSelectorComponent);
    const user = { id: 'm', name: ' Member ', city: ' City ', gender: 'woman', status: ' b ' };
    fixture.componentRef.setInput('selectedUserId', ' m ');
    fixture.componentRef.setInput('users', [user, { ...user, id: 'new' }]);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const rows = component['visibleUsers'];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Member', city: 'City', statusLabel: 'demo.selector.status.blocked' });
    expect(component['selectedUser']).toBe(rows[0]);
    fixture.detectChanges();
    expect(component['visibleUsers']).toBe(rows);
    expect(isNewProfile).toHaveBeenCalledTimes(2);
    fixture.componentRef.setInput('users', [{ ...user, status: 'D' }]);
    fixture.detectChanges();
    expect(component['selectedUser']?.statusClass).toBe('demo-user-item-deleted');
    fixture.componentRef.setInput('users', []);
    fixture.detectChanges();
    expect(component['selectedUser']).toBeNull();
  });
});
