import { application } from '../../../../../../../application';

import {SeedOperatorConfigurationRepository} from '../../repositories/operator/operator-configuration-seed.repository';
import { SeedNotificationsRepository } from '../../repositories/notifications/notifications-seed.repository';
import { SeedChatsRepository } from '../../repositories/chat/chats-seed.repository';
import type { BootstrapProcessListener } from '../../../../base/services/platform/bootstrap.service';
import { Injectable, Injector, inject } from '@angular/core';
import { LocalMemoryDb } from '../../../../common/app.db';
import { SeedUsersRepository } from '../../repositories/accounts/users-seed.repository';
import { SeedStaticContentService } from './static-content.service';
import { DemoSeedStep, type SeedDemoBootstrapMode } from './demo-seed-step';
@Injectable({ providedIn: 'root' })
export class SeedDemoBootstrapService {
 private readonly operatorConfiguration=inject(SeedOperatorConfigurationRepository);
 private readonly memoryDb = inject(LocalMemoryDb);
 private readonly users = inject(SeedUsersRepository);
 private readonly notifications = inject(SeedNotificationsRepository);
 private readonly chats = inject(SeedChatsRepository);
 private readonly injector = inject(Injector);
 private readonly content = inject(SeedStaticContentService);
 private readonly selector = new DemoSeedStep(() => this.runBootstrap());
 async ensureDemoSelectorReady(_mode: SeedDemoBootstrapMode = 'member', onProgress?: BootstrapProcessListener): Promise<void> {
  if (this.selector.ready) return;
  await this.selector.run();
  onProgress?.({ percent: 100, label: 'Demo data ready', stage: 'ready' });
 }
 async ensureUserReady(userId: string, mode: SeedDemoBootstrapMode = 'member', onProgress?: BootstrapProcessListener): Promise<void> {
  await this.ensureDemoSelectorReady(mode);
  if (!this.memoryDb.read().users.byId[userId]) throw new Error('Demo user not found.');
  onProgress?.({ percent: 100, label: 'Demo session ready', stage: 'sessionReady' });
 }
 private async runBootstrap(): Promise<void> {
  await this.memoryDb.whenReady();
  this.users.seedDefaults();
  await application.seed?.(this.injector);
  this.chats.seedDefaults();
  for (const userId of this.memoryDb.read().users.ids) this.notifications.seedForUser(userId);
  await this.content.ensureReady();
  await this.operatorConfiguration.seedDefaults();
  await this.memoryDb.flushToIndexedDb();
 }
}
