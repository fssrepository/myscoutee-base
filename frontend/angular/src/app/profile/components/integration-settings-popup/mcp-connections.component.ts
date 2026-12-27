import { Component, computed, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { IntegrationSettingsStore } from '@common/app/shared/ui/context/stores/profile/integration-settings.store';
import { IntegrationAccessButtonComponent } from './integration-access-button.component';
import {
  DialogStore,
  CopyLinkComponent,
  AppMenuComponent,
  type AppMenuItem,
  PopupComponent,
  type PopupModel,
  I18nPipe
} from '@fssrepository/myscoutee-components';

@Component({
  selector: 'app-mcp-connections', standalone: true,
  imports: [IntegrationAccessButtonComponent, CommonModule, CopyLinkComponent, AppMenuComponent, PopupComponent, I18nPipe],
  styleUrl: './integration-settings-popup.component.scss',
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `
    <section class="integration-settings-section">
      <div class="integration-section-heading">
        <h3 data-guide-field="mcp-purpose">{{ 'mcp.connections' | i18n }}</h3>
        <app-menu data-guide-field="mcp-advanced" kind="inline" layout="row" [items]="advancedActions()" (itemSelect)="advanced.set(true)"></app-menu>
      </div>
      @if (store.mcp(); as config) {
        <span class="integration-endpoint-label">{{ 'mcp.url' | i18n }}</span>
        <div class="integration-credential-row"><app-copy-link data-guide-field="mcp-url" [value]="config.resource" label="mcp.url" copyLabel="mcp.copy.url"></app-copy-link>
          <app-integration-access-button data-guide-field="mcp-main-access"></app-integration-access-button>
        </div>
        <h4 class="integration-endpoint-label">{{ 'mcp.oauth.permissions' | i18n }}</h4>
        <div class="integration-token-list" data-guide-field="mcp-permissions">
          @for (client of oauthClients(); track client.token.id) {
            <article class="integration-token-row" data-guide-field="mcp-connection">
              <div class="integration-token-main">
                <strong>{{ client.token.name }}</strong>
                <small>{{ 'integration.token.expires' | i18n }} {{ client.token.expiresAt | date:'mediumDate' }}</small>
                @if (client.token.lastUsedAt) { <small>{{ 'mcp.last.used' | i18n }} {{ client.token.lastUsedAt | date:'short' }}</small> }
              </div>
              <app-integration-access-button data-guide-field="mcp-client-access" [clientId]="client.token.id" [clientName]="client.token.name" [mcpClient]="true"></app-integration-access-button>
              <app-menu data-guide-field="mcp-connection-actions" kind="inline" [items]="client.actions" (itemSelect)="$event.id === 'details' ? detailsId.set(client.token.id) : revoke(client.token.id)"></app-menu>
            </article>
          } @empty { <p>{{ 'mcp.empty' | i18n }}</p> }
        </div>
      } @else if (store.busy()) { <p>{{ 'integration.loading' | i18n }}</p> }
    </section>
    @if (advanced()) {
      <app-popup guideContext="profile.mcp-advanced" [model]="advancedModel()" [zIndex]="2510">
        <section class="integration-settings-section" data-guide-field="mcp-manual-keys">
          <div class="integration-section-heading">
            <div>
              <h3>{{ 'integration.client.keys' | i18n }}</h3>
              <small>{{ manualClients().length }} / {{ store.mcp()?.maxClients }} {{ 'integration.token.active' | i18n }}</small>
            </div>
            <app-menu data-guide-field="mcp-generate" class="integration-generate-action" kind="inline" layout="row"
              [items]="createActions()" (itemSelect)="generate()"></app-menu>
          </div>
          <div class="integration-token-list">
            @for (client of manualClients(); track client.token.id) {
              <article class="integration-token-row">
                <div class="integration-token-main">
                  <strong>{{ client.token.name }}</strong>
                  <span class="integration-endpoint-label">{{ 'mcp.client.id' | i18n }}</span>
                  <div class="integration-credential-row"><app-copy-link data-guide-field="mcp-client-id" [value]="client.clientId || client.token.id" label="mcp.client.id" copyLabel="mcp.copy.client"></app-copy-link>
                    <app-integration-access-button data-guide-field="mcp-client-access" [clientId]="client.token.id" [clientName]="client.token.name" [mcpClient]="true"></app-integration-access-button>
                  </div>
                  <small>{{ 'integration.token.expires' | i18n }} {{ client.token.expiresAt | date:'mediumDate' }}</small>
                  @if (client.token.lastUsedAt) { <small>{{ 'mcp.last.used' | i18n }} {{ client.token.lastUsedAt | date:'short' }}</small> }
                  @if (store.secretClientId() === client.token.id && store.secret()) {
                    <span class="integration-endpoint-label">{{ 'mcp.secret' | i18n }}</span>
                    <app-copy-link data-guide-field="mcp-client-secret" [value]="store.secret()" label="mcp.secret" copyLabel="mcp.copy.secret"></app-copy-link>
                    <small>{{ 'integration.token.copy.now' | i18n }}</small>
                  }
                </div>
                <app-menu data-guide-field="mcp-client-revoke" kind="inline" [items]="client.actions" (itemSelect)="revoke(client.token.id)"></app-menu>
              </article>
            } @empty { <p class="integration-empty-state">{{ 'integration.token.empty' | i18n }}</p> }
          </div>
        </section>
      </app-popup>
    }
    @if (details(); as client) {
      <app-popup guideContext="profile.mcp-details" [model]="detailsModel" [zIndex]="2520">
        <div class="integration-settings-body">
          <div class="integration-section-heading"><h3>{{ client.token.name }}</h3></div>
          <div class="integration-credential-field">
            <span class="integration-endpoint-label">{{ 'mcp.client.id' | i18n }}</span>
            <div class="integration-credential-row"><app-copy-link data-guide-field="mcp-client-id" [value]="client.clientId || client.token.id" label="mcp.client.id" copyLabel="mcp.copy.client"></app-copy-link>
                    <app-integration-access-button data-guide-field="mcp-client-access" [clientId]="client.token.id" [clientName]="client.token.name" [mcpClient]="true"></app-integration-access-button>
                  </div>
          </div>
          <div class="integration-credential-field">
            <span class="integration-endpoint-label">{{ 'mcp.callback' | i18n }}</span>
            <app-copy-link data-guide-field="mcp-client-callback" [value]="client.redirectUri" label="mcp.callback" copyLabel="mcp.copy.callback"></app-copy-link>
          </div>
        @if (store.secretClientId() === client.token.id && store.secret()) {
          <div class="integration-credential-field">
            <span class="integration-endpoint-label">{{ 'mcp.secret' | i18n }}</span>
            <app-copy-link data-guide-field="mcp-client-secret" [value]="store.secret()" label="mcp.secret" copyLabel="mcp.copy.secret"></app-copy-link>
          </div>
          <small>{{ 'integration.token.copy.now' | i18n }}</small>
        }
        </div>
      </app-popup>
    }
  `
})
export class McpConnectionsComponent {
  protected readonly store = inject(IntegrationSettingsStore);
  private readonly dialogs = inject(DialogStore);
  protected readonly advanced = signal(false);
  private readonly i18n = inject(I18nService);
  private readonly clientRows = computed(() => {
    const busy = this.store.busy();
    return (this.store.mcp()?.clients ?? []).map(client => {
      const actions: AppMenuItem[] = [];
      if (client.manual === false) {
        actions.push({ id: 'details', icon: 'settings', ariaLabel: 'mcp.technical.details',
          palette: 'neutral', layout: 'icon', disabled: busy });
      }
      actions.push({ id: client.token.id, icon: 'delete', ariaLabel: 'integration.token.revoke',
        palette: 'danger', layout: 'icon', disabled: busy });
      return { ...client, actions };
    });
  });
  protected readonly manualClients = computed(() => this.clientRows().filter(client => client.manual !== false));
  protected readonly oauthClients = computed(() => this.clientRows().filter(client => client.manual === false));
  protected readonly advancedActions = computed<AppMenuItem[]>(() => [{id: 'advanced', icon: 'settings', label: 'mcp.advanced',
    layout: 'pill', palette: 'neutral', compactOnMobile: true, counter: this.manualClients().length}]);
  protected readonly advancedModel = computed<PopupModel>(() => ({errorMessage: this.store.error(), title: 'mcp.advanced', size: 'small', height: 'auto', mobilePresentation: 'fullscreen',
    backdropTone: 'dim', onClose: () => this.advanced.set(false)}));
  protected async generate(): Promise<void> {
    const name = this.i18n.translateParams('integration.token.client.name', {index: this.manualClients().length + 1});
    try { await this.store.create({name}); } catch { /* The shared store exposes the failure for retry. */ }
  }
  protected readonly createActions = computed<AppMenuItem[]>(() => {
    const config = this.store.mcp();
    return [{ id: 'create', icon: 'vpn_key', label: 'integration.token.generate', layout: 'pill',
      palette: 'purple', disabled: this.store.busy() || !config || config.clients.length >= config.maxClients }];
  });
  protected readonly detailsId = signal<string | null>(null);
  protected readonly details = computed(() => {
    const id = this.detailsId();
    return id ? this.store.mcp()?.clients.find(client => client.token.id === id) ?? null : null;
  });
  protected readonly detailsModel: PopupModel = {
    title: 'mcp.technical.details', size: 'small', height: 'auto',
    backdropTone: 'dim', onClose: () => this.detailsId.set(null)
  };
  protected revoke(id: string): void {
    this.dialogs.open({title: 'mcp.revoke.question', message: 'mcp.revoke.message', confirmLabel: 'integration.token.revoke',
      confirmTone: 'danger', failureMessage: 'mcp.failed', onConfirm: () => this.store.revoke(id)});
  }
}
