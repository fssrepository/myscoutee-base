import { ChangeDetectionStrategy, Component, inject, Input, output } from '@angular/core';
import {
  AppMenuComponent, DeploymentBrandComponent, IndicatorComponent, I18nPipe,
  type AppMenuItem, UI_BRANDING
} from '@fssrepository/myscoutee-components';

export function deploymentActions(updateAvailable: boolean): AppMenuItem<'updates' | 'configuration'>[] {
  return [{
    id: 'updates', label: 'operator.action.updates',
    detail: updateAvailable ? 'operator.action.updates.available' : 'operator.action.updates.detail',
    icon: 'system_update_alt', palette: 'teal', kind: 'action', layout: 'big',
    counter: updateAvailable ? 1 : null, counterTone: 'alert'
  }, {
    id: 'configuration', label: 'operator.action.configuration',
    detail: 'operator.action.configuration.detail', icon: 'tune', palette: 'blue', kind: 'action', layout: 'big'
  }];
}

@Component({
  selector: 'div[appOperatorHome]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AppMenuComponent, DeploymentBrandComponent, IndicatorComponent, I18nPipe],
  templateUrl: './operator-home.component.html',
  styleUrl: './operator-home.component.scss',
  host: { class: 'operator-page-scroll' }
})
export class OperatorHomeComponent<Action extends string> {
  protected readonly branding = inject(UI_BRANDING);
  @Input({ required: true }) items!: readonly AppMenuItem<Action>[];
  @Input() loading: boolean | null = null;
  readonly actionSelected = output<Action>();
}
