import { secureRandomUuid } from '../../../../common/secure-random';
import { LocalOperatorTlsMapper } from '../../mappers/operator/operator-tls.mapper';
import { OperatorConfigurationMapper } from '../../../../base/mappers/operator/operator-configuration.mapper';
import { DEFAULT_DEPLOYMENT_BRANDING } from '../../../../contracts/platform/deployment-configuration.interface';
import type {
  OperatorConfigurationSaveRequestDto, OperatorConfigurationTestRequestDto, OperatorConfigurationTestResultDto,
  OperatorTlsConfigurationDto, OperatorTlsConfigurationUpdateDto, OperatorTlsTestRequestDto, OperatorTlsJobDto
} from '../../../../contracts/operator/operator.interface';
import type {
  OperatorDeploymentUpdatePhase, OperatorDeploymentUpdateProgressDto, OperatorDeploymentUpdateProgressHandler, OperatorDeploymentUpdateDto
} from '../../../../contracts/operator/operator-update.interface';
import type { OperatorDeploymentStateRecord } from '../../entity/operator/operator.entity';
import type { RoleNotificationPublisher } from '../notifications/role-notifications.service';
import { LocalRouteDelayService } from '../platform/route-delay.service';

const OPERATOR_UPDATE_ROUTE = '/operator/updates';
const OPERATOR_UPDATE_APPLY_ROUTE = '/operator/updates/apply';
const OPERATOR_CONFIGURATION_ROUTE = '/operator/configuration';
const OPERATOR_CONFIGURATION_TEST_ROUTE = '/operator/configuration/test';

type UpdateState<State> = State & { deploymentUpdate: OperatorDeploymentUpdateDto };
type DeploymentAction = 'UPDATE' | 'CONFIGURATION_SAVE' | 'CONFIGURATION_TEST' | 'CONFIGURATION_ACTIVATE';

export abstract class LocalDeploymentActions<
  State extends OperatorDeploymentStateRecord, Request extends OperatorConfigurationSaveRequestDto
> extends LocalRouteDelayService {
  protected abstract readonly repository: {
    read(): Promise<State | null>;
    write(record: State): Promise<void>;
  };
  protected abstract readonly roleNotifications: Pick<RoleNotificationPublisher, 'publish'>;

  protected configurationFields(_current: State, _request: Request): Partial<State['configuration']> {
    return {};
  }

  protected appendAudit(record: State, _kind: DeploymentAction, _detail: string): State {
    return record;
  }

  protected async readStored(): Promise<State> {
    const stored = await this.repository.read();
    if (!stored) throw new Error('operator.workspace.error.unavailable');
    return stored;
  }

  private async readUpdateState(): Promise<UpdateState<State>> {
    const stored = await this.readStored();
    if (!stored.deploymentUpdate) throw new Error('operator.workspace.error.unavailable');
    return stored as UpdateState<State>;
  }

  async loadDeploymentUpdate(): Promise<OperatorDeploymentUpdateDto> {
    const [, response] = await Promise.all([
      this.waitForOperatorRouteDelay(OPERATOR_UPDATE_ROUTE),
      (async (): Promise<OperatorDeploymentUpdateDto> => {
        const update = structuredClone((await this.readUpdateState()).deploymentUpdate);
        if (update.updateAvailable) await this.roleNotifications.publish('release-available', update.availableVersion,
          { releaseVersion: update.availableVersion });
        return update;
      })()
    ]);
    return response;
  }

  async applyDeploymentUpdate(
    onProgress?: OperatorDeploymentUpdateProgressHandler
  ): Promise<OperatorDeploymentUpdateDto> {
    await this.waitForOperatorRouteDelay(OPERATOR_UPDATE_APPLY_ROUTE);
    let current = await this.readUpdateState();
    const totalBytes = Math.max(0, current.deploymentUpdate.progress.bytesTotal);
    try {
      const steps: readonly [
        OperatorDeploymentUpdatePhase,
        number,
        number
      ][] = [
        ['CHECKING', 0, 0],
        ['DOWNLOADING', 0, 0],
        ['DOWNLOADING', Math.round(totalBytes * 0.35), 35],
        ['DOWNLOADING', Math.round(totalBytes * 0.78), 78],
        ['DOWNLOADING', totalBytes, 100],
        ['VERIFYING', totalBytes, 100],
        ['INSTALLING', totalBytes, 100]
      ];
      for (const [phase, bytesDownloaded, percent] of steps) {
        current = await this.publishUpdateProgress(
          current,
          {
            phase,
            bytesDownloaded,
            bytesTotal: totalBytes,
            percent,
            message: null,
            updatedAt: new Date().toISOString()
          },
          onProgress
        );
        await this.waitForDelay(70);
      }

      const nowIso = new Date().toISOString();
      const deploymentUpdate: OperatorDeploymentUpdateDto = {
        ...current.deploymentUpdate,
        currentVersion: current.deploymentUpdate.availableVersion,
        updateAvailable: false,
        lastCheckedAt: nowIso,
        lastUpdatedAt: nowIso,
        progress: {
          phase: 'COMPLETED',
          bytesDownloaded: totalBytes,
          bytesTotal: totalBytes,
          percent: 100,
          message: null,
          updatedAt: nowIso
        }
      };
      const completed = this.appendAudit({
        ...structuredClone(current),
        deploymentUpdate
      }, 'UPDATE', `Deployment updated to ${deploymentUpdate.currentVersion}.`);
      await this.repository.write(completed);
      onProgress?.(structuredClone(deploymentUpdate.progress));
      return structuredClone(deploymentUpdate);
    } catch (error) {
      const failedAt = new Date().toISOString();
      const progress: OperatorDeploymentUpdateProgressDto = {
        ...current.deploymentUpdate.progress,
        phase: 'FAILED',
        message: error instanceof Error ? error.message : 'operator.update.error.failed',
        updatedAt: failedAt
      };
      onProgress?.(structuredClone(progress));
      try {
        await this.repository.write({
          ...structuredClone(current),
          deploymentUpdate: {
            ...current.deploymentUpdate,
            progress
          }
        });
      } catch {
        // The original update error remains authoritative.
      }
      throw error;
    }
  }

  async rollbackDeploymentUpdate(_onProgress?: OperatorDeploymentUpdateProgressHandler): Promise<OperatorDeploymentUpdateDto> {
    throw new Error('operator.update.error.rollback.unavailable');
  }

  async loadConfiguration(): Promise<State['configuration']> {
    const [, response] = await Promise.all([
      this.waitForOperatorRouteDelay(OPERATOR_CONFIGURATION_ROUTE),
      (async (): Promise<State['configuration']> => {
        return structuredClone((await this.readStored()).configuration);
      })()
    ]);
    return response;
  }

  async loadTlsConfiguration(): Promise<OperatorTlsConfigurationDto> {
    const [, response] = await Promise.all([
      this.waitForOperatorRouteDelay(OPERATOR_CONFIGURATION_ROUTE),
      (async (): Promise<OperatorTlsConfigurationDto> => {
        const current = await this.readStored();
        return LocalOperatorTlsMapper.configuration(current.tlsConfiguration);
      })()
    ]);
    return response;
  }

  async saveTlsConfiguration(
    request: OperatorTlsConfigurationUpdateDto
  ): Promise<OperatorTlsJobDto> {
    await this.waitForOperatorRouteDelay(OPERATOR_CONFIGURATION_ROUTE);
    const updatedAt = new Date().toISOString();
    const current = await this.readStored();
    const tlsConfiguration = LocalOperatorTlsMapper.updated(
      current.tlsConfiguration,
      request,
      updatedAt
    );
    await this.repository.write({
      ...structuredClone(current),
      tlsConfiguration
    });
    return {
      jobId: this.createToken('tls'),
      phase: 'COMPLETED',
      percent: 100,
      message: 'operator.configuration.tls.saved',
      updatedAt,
      configuration: structuredClone(tlsConfiguration)
    };
  }

  async testTlsConfiguration(
    request: OperatorTlsTestRequestDto
  ): Promise<OperatorTlsJobDto> {
    await this.waitForOperatorRouteDelay(OPERATOR_CONFIGURATION_TEST_ROUTE);
    const updatedAt = new Date().toISOString();
    const configured = request.kind === 'DOMAIN'
      ? Boolean(request.configuration.domain.trim())
      : request.configuration.mode === 'AUTOMATIC'
        || Boolean(
          request.configuration.certificate.trim()
          && request.configuration.privateKey.trim()
        )
        || LocalOperatorTlsMapper.configuration(
          (await this.readStored()).tlsConfiguration
        ).certificateConfigured;
    if (!configured) {
      throw new Error(
        request.kind === 'DOMAIN'
          ? 'operator.configuration.tls.domain.invalid'
          : 'operator.configuration.tls.certificate.required'
      );
    }
    return {
      jobId: this.createToken('tls'),
      phase: 'COMPLETED',
      percent: 100,
      message: request.kind === 'DOMAIN'
        ? 'operator.configuration.tls.test.domain.success'
        : 'operator.configuration.tls.test.certificate.success',
      updatedAt,
      configuration: null
    };
  }

  async saveConfiguration(
    request: Request
  ): Promise<State['configuration']> {
    await this.waitForOperatorRouteDelay(OPERATOR_CONFIGURATION_ROUTE);
    const current = await this.readStored();
    const adminEmailValidationKey =
      OperatorConfigurationMapper.adminEmailValidationKey(request.adminEmails);
    if (adminEmailValidationKey) {
      throw new Error(adminEmailValidationKey);
    }
    const adminEmails = OperatorConfigurationMapper.adminEmails(
      request.adminEmails
    );
    const privacyContactValidationKey =
      OperatorConfigurationMapper.privacyContactValidationKey(
        request.privacyContact
      );
    if (privacyContactValidationKey) {
      throw new Error(privacyContactValidationKey);
    }
    const privacyContact = OperatorConfigurationMapper.privacyContact(
      request.privacyContact
    );
    const socialLinkValidationKey =
      OperatorConfigurationMapper.socialLinksValidationKey(request.socialLinks);
    if (socialLinkValidationKey) {
      throw new Error(socialLinkValidationKey);
    }
    const socialLinks = OperatorConfigurationMapper.socialLinks(
      request.socialLinks
    );
    const integrationValidationKey =
      OperatorConfigurationMapper.integrationValidationKey(
        request.integration
      );
    if (request.integration && integrationValidationKey) {
      throw new Error(integrationValidationKey);
    }
    const integrationPublicBaseUrl = request.integration
      ? OperatorConfigurationMapper.publicBaseUrl(
          request.integration.publicBaseUrl
        )
      : current.configuration.integration?.publicBaseUrl ?? null;
    const productName = `${request.branding.productName ?? ''}`.trim().slice(0, 80);
    const logoUrl = `${request.branding.logoUrl ?? ''}`.trim();
    if (!productName) {
      throw new Error('operator.configuration.branding.label.required');
    }
    const logoCharacterIndex =
      request.branding.logoCharacterIndex
      ?? DEFAULT_DEPLOYMENT_BRANDING.logoCharacterIndex;
    if (
      logoCharacterIndex !== null
      && (
        !Number.isInteger(logoCharacterIndex)
        || logoCharacterIndex < -1
        || logoCharacterIndex >= Array.from(productName).length
      )
    ) {
      throw new Error('operator.configuration.branding.logo.character.index.invalid');
    }
    const additionalFields = this.configurationFields(current, request);
    const projectId = `${request.firebase.projectId ?? ''}`.trim().slice(0, 160);
    const authenticationCredentialConfigured =
      Boolean(`${request.firebase.authenticationCredential ?? ''}`.trim())
      || current.configuration.firebase.authenticationCredentialConfigured;
    const messagingCredentialConfigured =
      Boolean(`${request.firebase.messagingCredential ?? ''}`.trim())
      || current.configuration.firebase.messagingCredentialConfigured;
    const publicConfigurationFields = {
      apiKey: `${request.firebase.apiKey ?? ''}`.trim().slice(0, 256),
      authDomain: `${request.firebase.authDomain ?? ''}`.trim().slice(0, 253),
      projectId,
      storageBucket: `${request.firebase.storageBucket ?? ''}`.trim().slice(0, 512),
      messagingSenderId:
        `${request.firebase.messagingSenderId ?? ''}`.trim().slice(0, 64),
      appId: `${request.firebase.appId ?? ''}`.trim().slice(0, 256),
      measurementId:
        `${request.firebase.measurementId ?? ''}`.trim().slice(0, 64) || null,
      vapidKey: `${request.firebase.vapidKey ?? ''}`.trim().slice(0, 512) || null
    };
    const currentPublicConfiguration =
      current.configuration.firebase.publicConfiguration;
    const currentPublicConfigurationFields = {
      apiKey: currentPublicConfiguration.apiKey,
      authDomain: currentPublicConfiguration.authDomain,
      projectId: currentPublicConfiguration.projectId,
      storageBucket: currentPublicConfiguration.storageBucket,
      messagingSenderId: currentPublicConfiguration.messagingSenderId,
      appId: currentPublicConfiguration.appId,
      measurementId: currentPublicConfiguration.measurementId,
      vapidKey: currentPublicConfiguration.vapidKey
    };
    const firebaseChanged =
      projectId !== current.configuration.firebase.projectId
      || JSON.stringify(publicConfigurationFields)
        !== JSON.stringify(currentPublicConfigurationFields)
      || Boolean(`${request.firebase.authenticationCredential ?? ''}`.trim())
      || Boolean(`${request.firebase.messagingCredential ?? ''}`.trim());
    if (
      firebaseChanged
      && current.configuration.firebase.publicConfiguration.revision
        >= Number.MAX_SAFE_INTEGER
    ) {
      throw new Error('operator.request.failed');
    }
    const publicConfiguration = {
      revision: firebaseChanged
        ? current.configuration.firebase.publicConfiguration.revision + 1
        : current.configuration.firebase.publicConfiguration.revision,
      ...publicConfigurationFields
    };
    const updatedAt = new Date().toISOString();
    const configuration = {
      capability: 'AVAILABLE' as const,
      unavailableReason: null,
      adminEmails,
      privacyContact,
      socialLinks,
      branding: {
        productName,
        homeLabel: current.configuration.branding.homeLabel,
        logoUrl,
        logoCharacterIndex,
        revision: current.configuration.branding.revision + 1
      },
      integration: {
        publicBaseUrl: integrationPublicBaseUrl
      },
      ...additionalFields,
      firebase: {
        projectId,
        authenticationCredentialConfigured,
        messagingCredentialConfigured,
        publicConfiguration,
        active: firebaseChanged
          ? false
          : current.configuration.firebase.active,
        readyToActivate: firebaseChanged
          ? false
          : current.configuration.firebase.readyToActivate,
        authenticationTestedAt: firebaseChanged
          ? null
          : current.configuration.firebase.authenticationTestedAt,
        messagingTestedAt: firebaseChanged
          ? null
          : current.configuration.firebase.messagingTestedAt,
        activatedAt: firebaseChanged
          ? null
          : current.configuration.firebase.activatedAt
      },
      updatedAt
    };
    const updated = { ...structuredClone(current), configuration };
    await this.repository.write(this.appendAudit(updated, 'CONFIGURATION_SAVE', 'Operator configuration updated.'));
    return structuredClone(updated.configuration);
  }

  async testConfiguration(
    request: OperatorConfigurationTestRequestDto
  ): Promise<OperatorConfigurationTestResultDto> {
    await this.waitForOperatorRouteDelay(OPERATOR_CONFIGURATION_TEST_ROUTE);
    const current = await this.readStored();
    const configured = request.kind === 'FIREBASE_AUTHENTICATION'
      ? Boolean(
          current.configuration.firebase.projectId.trim()
          && current.configuration.firebase.authenticationCredentialConfigured
        )
      : Boolean(
          current.configuration.firebase.projectId.trim()
          && current.configuration.firebase.messagingCredentialConfigured
          && request.browserReadinessToken?.trim()
          && request.browserConfigurationRevision
            === current.configuration.firebase.publicConfiguration.revision
          && request.browserAppId?.trim()
            === current.configuration.firebase.publicConfiguration.appId.trim()
        );
    const testedAt = new Date().toISOString();
    const firebase = structuredClone(current.configuration.firebase);
    if (request.kind === 'FIREBASE_AUTHENTICATION') {
      firebase.authenticationTestedAt = configured ? testedAt : null;
    }
    if (request.kind === 'FIREBASE_MESSAGING') {
      firebase.messagingTestedAt = configured ? testedAt : null;
    }
    if (!configured) {
      firebase.active = false;
      firebase.activatedAt = null;
    }
    firebase.readyToActivate = Boolean(
      firebase.authenticationTestedAt
      && firebase.messagingTestedAt
      && firebase.authenticationCredentialConfigured
      && firebase.messagingCredentialConfigured
      && firebase.publicConfiguration.apiKey.trim()
      && firebase.publicConfiguration.authDomain.trim()
      && firebase.publicConfiguration.projectId.trim()
      && firebase.publicConfiguration.messagingSenderId.trim()
      && firebase.publicConfiguration.appId.trim()
      && firebase.publicConfiguration.vapidKey?.trim()
    );
    await this.repository.write(this.appendAudit({
      ...structuredClone(current),
      configuration: {
        ...structuredClone(current.configuration),
        firebase,
        updatedAt: testedAt
      }
    }, 'CONFIGURATION_TEST', `Configuration test completed: ${request.kind}.`));
    return {
      kind: request.kind,
      success: configured,
      message: configured
        ? 'operator.configuration.test.success'
        : 'operator.configuration.test.failed',
      testedAt,
      firebase: structuredClone(firebase)
    };
  }

  async activateFirebase(): Promise<State['configuration']> {
    await this.waitForOperatorRouteDelay(
      `${OPERATOR_CONFIGURATION_ROUTE}/firebase/activate`
    );
    const current = await this.readStored();
    if (!current.configuration.firebase.readyToActivate) {
      throw new Error('operator.configuration.firebase.activation.not.ready');
    }
    const activatedAt = new Date().toISOString();
    const configuration = {
      ...structuredClone(current.configuration),
      firebase: {
        ...structuredClone(current.configuration.firebase),
        active: true,
        activatedAt
      },
      updatedAt: activatedAt
    };
    await this.repository.write(this.appendAudit({
      ...structuredClone(current),
      configuration
    }, 'CONFIGURATION_ACTIVATE', 'Firebase configuration activated.'));
    return structuredClone(configuration);
  }

  private async publishUpdateProgress(
    record: UpdateState<State>,
    progress: OperatorDeploymentUpdateProgressDto,
    onProgress?: OperatorDeploymentUpdateProgressHandler
  ): Promise<UpdateState<State>> {
    const next: UpdateState<State> = {
      ...structuredClone(record),
      deploymentUpdate: {
        ...record.deploymentUpdate,
        progress: structuredClone(progress)
      }
    };
    await this.repository.write(next);
    onProgress?.(structuredClone(progress));
    return next;
  }

  protected async waitForOperatorRouteDelay(
    route: string,
    signal?: AbortSignal
  ): Promise<void> {
    await this.waitForRouteDelay(route, signal, 'operator.request.aborted');
  }

  protected createToken(prefix: string): string {
    const random = secureRandomUuid().replaceAll('-', '');
    return `${prefix}_${random}`;
  }
}
