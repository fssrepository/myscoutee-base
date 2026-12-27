import type { LocalMemoryDb } from '../../../../common/app.db';
import type { DeploymentConfigurationDto } from '../../../../contracts/platform/deployment-configuration.interface';
import type { OperatorDeploymentStateRecord } from '../../entity/operator/operator.entity';

export abstract class DeploymentStore<State extends OperatorDeploymentStateRecord, Public extends DeploymentConfigurationDto> {
  protected abstract readonly memoryDb: Pick<LocalMemoryDb,
    'whenReady' | 'readIndexedDbTableEntry' | 'writeIndexedDbTableEntry' | 'deleteIndexedDbTableEntry'>;
  protected abstract readonly tableKey: string;
  protected abstract defaultConfiguration(): Promise<Public>;
  protected abstract project(configuration: State['configuration']): Public;

  protected branding(configuration: State['configuration']): DeploymentConfigurationDto {
    return {
      ...configuration.branding,
      firebaseMessagingConfigured: configuration.firebase.messagingCredentialConfigured,
      socialLinks: configuration.socialLinks,
      privacyContact: configuration.privacyContact
    };
  }

  private hydrationPromise: Promise<void> | null = null;
  private hydrated = false;
  private cachedRecord: State | null = null;

  async whenReady(): Promise<void> {
    if (this.hydrated) {
      return;
    }
    if (!this.hydrationPromise) {
      this.hydrationPromise = this.hydrate();
    }
    await this.hydrationPromise;
  }

  async read(): Promise<State | null> {
    await this.whenReady();
    return this.cloneRecord(this.cachedRecord);
  }

  async readPublicConfiguration(): Promise<Public> {
    await this.whenReady();
    // Public entry must not create an operator or registry record.
    const value = this.cachedRecord
      ? this.project(this.cachedRecord.configuration)
      : await this.defaultConfiguration();
    return structuredClone(value);
  }

  async write(record: State | null): Promise<void> {
    await this.whenReady();
    const saved = this.cloneRecord(record);
    if (!saved) {
      return;
    }
    this.cachedRecord = saved;
    await this.memoryDb.writeIndexedDbTableEntry(
      this.tableKey,
      this.cloneRecord(saved)
    );
  }

  async clear(): Promise<void> {
    await this.whenReady();
    this.cachedRecord = null;
    await this.memoryDb.deleteIndexedDbTableEntry(this.tableKey);
  }

  private async hydrate(): Promise<void> {
    await this.memoryDb.whenReady();
    this.cachedRecord = this.cloneRecord(
      await this.memoryDb.readIndexedDbTableEntry<State>(
        this.tableKey
      )
    );
    this.hydrated = true;
  }

  private cloneRecord(
    record: State | null | undefined
  ): State | null {
    return record ? structuredClone(record) : null;
  }
}
