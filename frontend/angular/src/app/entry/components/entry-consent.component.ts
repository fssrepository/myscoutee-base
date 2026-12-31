import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { I18nPipe, PopupComponent } from '@fssrepository/myscoutee-components';
import type { HelpCenterRevisionDto } from '@common/app/shared/core/contracts/content/content.interface';

@Component({
  selector: 'app-entry-consent',
  imports: [I18nPipe, NgTemplateOutlet, PopupComponent],
  templateUrl: './entry-consent.component.html',
  styleUrl: './entry-consent.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class EntryConsentComponent {
  readonly revision = input.required<HelpCenterRevisionDto>();
  readonly version = input.required<string>();
  readonly updated = input(false);
  readonly setup = input(false);
  readonly covered = input(false);
  readonly error = input('');
  readonly optionsRequested = output<void>();
  readonly acceptAll = output<void>();
  readonly rejectAll = output<void>();
  readonly closeRequested = output<void>();
}
