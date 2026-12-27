import type { NotificationsMemorySchema } from '../source/entity/notifications/notification.entity';
import type { UsersMemorySchema } from '../source/entity/accounts/user.entity';
import type { HelpCenterMemorySchema } from '../source/entity/content/content.entity';
import type { ChatsMemorySchema } from '../source/entity/chat/chat.entity';
import type { ContactsMemorySchema } from '../source/entity/accounts/profile.entity';
export interface LocalDatabase<State> {
  read(): State;
  write(updater: (state: State) => State): void;
  whenReady(): Promise<void>;
  flushToIndexedDb(): Promise<void>;
}

export type SharedMemorySchema = NotificationsMemorySchema & HelpCenterMemorySchema & ChatsMemorySchema;

// Applications augment this interface alongside their table normalizers.
export interface ApplicationTables {}
export interface AppMemorySchema extends ApplicationTables, SharedMemorySchema, UsersMemorySchema, ContactsMemorySchema {}
