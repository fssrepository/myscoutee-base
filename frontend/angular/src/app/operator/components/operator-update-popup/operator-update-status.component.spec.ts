import { TestBed } from '@angular/core/testing';
import { provideUiTranslations } from '@fssrepository/myscoutee-components';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import type { OperatorDeploymentUpdateDto } from '@common/app/shared/core/contracts/operator/operator-update.interface';
import { OperatorUpdateStatusComponent } from './operator-update-status.component';

describe('OperatorUpdateStatusComponent', () => {
  it('displays the deployment versions and replaces download progress with the failure message', () => {
    TestBed.configureTestingModule({
      providers: [
        provideUiTranslations(I18nService),
        { provide: I18nService, useValue: {
          formatBytes: I18nService.prototype.formatBytes,
          formatLocalDateTime: I18nService.prototype.formatLocalDateTime,
          currentLanguage: () => 'en', revision: () => 0, translate: (key: string) => key
        } }
      ]
    });
    const fixture = TestBed.createComponent(OperatorUpdateStatusComponent);
    const root = fixture.nativeElement as HTMLElement;
    const update: OperatorDeploymentUpdateDto = {
      currentVersion: '1.5.0', availableVersion: '1.6.0', updateAvailable: true,
      lastCheckedAt: null, lastUpdatedAt: null,
      progress: {
        phase: 'DOWNLOADING', percent: 25, bytesDownloaded: 1024, bytesTotal: 4096,
        message: null, updatedAt: null
      }
    };
    fixture.componentRef.setInput('update', update);
    fixture.detectChanges();
    expect(root.querySelector('.operator-action-popup__hint')).toBeNull();
    expect(root.textContent).toContain(update.currentVersion);
    expect(root.textContent).toContain(update.availableVersion);
    expect(root.querySelector('progress')?.value).toBe(25);
    expect(root.querySelector('progress')?.getAttribute('aria-label')).toBe('operator.update.phase.downloading');
    expect(root.textContent).toMatch(/1 KB\s*\/\s*4 KB/);

    const lastUpdatedAt = '2026-07-28T18:40:00.000Z';
    fixture.componentRef.setInput('update', { ...update, lastUpdatedAt });
    fixture.detectChanges();
    const hint = root.querySelector('.operator-action-popup__hint');
    expect(hint?.textContent).toContain('operator.update.last.updated');
    expect(hint?.textContent).toContain(TestBed.inject(I18nService).formatLocalDateTime(lastUpdatedAt));

    fixture.componentRef.setInput('update', {
      ...update, progress: { ...update.progress, phase: 'FAILED', message: 'operator.update.error.failed' }
    });
    fixture.detectChanges();
    expect(root.querySelector('.operator-action-popup__hint')).toBeNull();
    expect(root.querySelector('progress')).toBeNull();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('operator.update.error.failed');
  });

  it('reports progress without a byte estimate and clears it again at idle', () => {
    const formatBytes = vi.fn();
    TestBed.configureTestingModule({ providers: [
      provideUiTranslations(I18nService),
      { provide: I18nService, useValue: { formatBytes, currentLanguage: () => 'en', revision: () => 0, translate: (key: string) => key } }
    ] });
    const fixture = TestBed.createComponent(OperatorUpdateStatusComponent);
    const host: HTMLElement = fixture.nativeElement;
    const show = (phase: string, percent: number, message: string | null = null) => {
      fixture.componentRef.setInput('update', {
        currentVersion: '1.0', availableVersion: '1.1', lastUpdatedAt: null, lastCheckedAt: null,
        progress: { phase, percent, message, bytesTotal: 0, bytesDownloaded: 0 }
      });
      fixture.detectChanges();
    };
    show('INSTALLING', 70, 'Installing release');
    expect(host.querySelector('[role=status]')?.textContent).toContain('Installing release');
    expect(host.querySelector('progress')?.value).toBe(70);
    expect(host.querySelector('[role=status] small')).toBeNull();
    show('COMPLETED', 100);
    expect(host.querySelector('[role=status] mat-icon')?.textContent).toContain('check_circle');
    show('FAILED', 0);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('operator.update.error.failed');
    show('IDLE', 0);
    expect(host.querySelector('[role=status], [role=alert]')).toBeNull();
    expect(formatBytes).not.toHaveBeenCalled();
  });

});
