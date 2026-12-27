import { ExplanationLauncherComponent } from '../../../shared/ui/components/explanation-popup/explanation-launcher.component';
import { Component, OnInit, computed, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { IntegrationService } from '@common/app/shared/core/base/services/integrations/integration.service';
import type { McpAuthorizationContext, McpAuthorizationRequest } from '@common/app/shared/core/contracts/integrations/integration.interface';
import {
  PopupComponent,
  type PopupModel,
  AppMenuComponent,
  type AppMenuItem,
  I18nPipe
} from '@fssrepository/myscoutee-components';

import { MatIconModule } from '@angular/material/icon';

@Component({
  standalone: true, imports: [ExplanationLauncherComponent, PopupComponent, AppMenuComponent, I18nPipe, MatIconModule],
  styleUrl: './mcp-authorization.component.scss',
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `<app-popup [model]="model()" guideContext="profile.mcp-authorization">
    <div class="authorization-body">
    @if (context(); as value) {
      <div class="authorization-client" data-guide-field="mcp-authorize-client">
        <span class="authorization-client-icon"><mat-icon aria-hidden="true">link</mat-icon></span>
        <strong>{{ value.clientName }}</strong>
      </div>
      <section class="authorization-profile" data-guide-field="mcp-authorize-profile">
        <mat-icon aria-hidden="true">account_circle</mat-icon>
        <div><span class="authorization-label">{{ 'mcp.profile' | i18n }}</span>
          <strong>{{ value.profileName }}</strong>
          <span class="authorization-workspace">{{ value.groupName || ('mcp.base.profile' | i18n) }}</span>
        </div>
      </section>
      <p class="authorization-message">{{ 'mcp.consent.message' | i18n }}</p>
      <p class="authorization-message" data-guide-field="mcp-authorize-access"><strong>{{ ('integration.access.' + value.accessMode) | i18n }}</strong><br>
        {{ ('integration.access.' + value.accessMode + '.description') | i18n }}</p>
      <app-menu class="authorization-actions" data-guide-field="mcp-authorize-actions" kind="inline" layout="row" [items]="actions()" (itemSelect)="decide($event.id === 'approve')"></app-menu>
    } @else if (!error()) { <p class="authorization-message">{{ 'integration.loading' | i18n }}</p> }
    @if (standalone && error()) { <p class="authorization-error" role="alert">{{ error() | i18n }}</p> }
    </div>
  </app-popup>@if (standalone) { <app-explanation-launcher/> }`
})
export class McpAuthorizationComponent implements OnInit {
  private readonly api = inject(IntegrationService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute).snapshot;
  private readonly query = this.route.queryParamMap;
  protected readonly standalone = this.route.data['standaloneAuthorization'] === true;
  protected readonly context = signal<McpAuthorizationContext | null>(null);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  private readonly request: McpAuthorizationRequest = {
    clientId: this.query.get('client_id') ?? '', redirectUri: this.query.get('redirect_uri') ?? '',
    resource: this.query.get('resource') ?? '', scope: this.query.get('scope') ?? '',
    responseType: this.query.get('response_type') ?? '', codeChallenge: this.query.get('code_challenge') ?? '',
    codeChallengeMethod: this.query.get('code_challenge_method') ?? '', state: this.query.get('state')
  };
  ngOnInit(): void { void this.loadAuthorization(); }
  private async loadAuthorization(): Promise<void> {
    if (this.query.keys.some(key => this.query.getAll(key).length !== 1)) { this.error.set('mcp.authorization.failed'); return; }
    try { this.context.set(await this.api.mcpAuthorization(this.request)); }
    catch { this.error.set('mcp.authorization.failed'); }
  }
  protected readonly model = computed<PopupModel>(() => {
    return {
      title: 'mcp.authorize', size: 'small', height: 'auto', backdropTone: 'dim',
      errorMessage: this.standalone ? undefined : this.error(),
      onClose: () => {
        if (this.busy()) return;
        if (this.context()) void this.decide(false);
        else void this.router.navigateByUrl(this.route.data['homePath'] ?? '/home');
      }
    };
  });
  protected readonly actions = computed<AppMenuItem[]>(() => [
    {id: 'cancel', label: 'cancel', palette: 'slate', layout: 'action', disabled: this.busy()},
    {id: 'approve', label: 'mcp.approve', palette: 'blue', layout: 'action', disabled: this.busy() || this.context()?.accessMode === 'blocked',
      progress: this.busy() ? { state: 'loading', shape: 'button' } : null}
  ]);
  protected async decide(approve: boolean): Promise<void> {
    if (this.busy() || !this.context()) return;
    this.busy.set(true); this.error.set('');
    try { const result = await this.api.mcpConsent(this.request, approve, this.context()!.profileId); globalThis.location.assign(result.url); }
    catch { this.error.set('mcp.failed'); this.busy.set(false); }
  }
}
