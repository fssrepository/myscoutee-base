export * from '@angular/core/testing';
import { DialogStore } from '@fssrepository/myscoutee-components';
export const currentDialog = (store: DialogStore) => store.dialog();
