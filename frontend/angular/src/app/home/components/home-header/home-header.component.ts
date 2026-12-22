import { ChangeDetectionStrategy, Component, EventEmitter, inject, Input, Output } from '@angular/core';
import {
  UI_BRANDING,
  DeploymentBrandComponent,
  AppMenuComponent,
  type AppMenuItem,
  type AppMenuItemSelectEvent
} from '@fssrepository/myscoutee-components';

@Component({
  selector: 'app-home-header',
  imports: [DeploymentBrandComponent, AppMenuComponent],
  template: `
    <header class="game-header">
      <a class="game-brand" [attr.aria-label]="branding().productName + ' home'">
        <app-deployment-brand />
      </a>
      @if (showControls && items.length) {
        <div class="game-actions">
          <app-menu class="game-header-menu" kind="inline" layout="row" [model]="{ density: 'compact' }"
            [items]="items" (itemSelect)="itemSelect.emit($event)"></app-menu>
        </div>
      }
    </header>
  `,
  styleUrl: './home-header.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class HomeHeaderComponent<TContext = unknown> {
  protected readonly branding = inject(UI_BRANDING);
  @Input() items: readonly AppMenuItem<string, TContext>[] = [];
  @Input() showControls = true;
  @Output() readonly itemSelect = new EventEmitter<AppMenuItemSelectEvent<string, TContext>>();
}
