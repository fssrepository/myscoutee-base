import { UiDateUtils } from '@fssrepository/myscoutee-components';

/** Legacy chat and notification rows may not carry a usable date. */
export function listDayLabel(iso: string | null | undefined): string {
  const date = new Date(iso ?? '');
  return Number.isNaN(date.getTime()) ? 'Date unavailable' : UiDateUtils.smartListDayLabel(date);
}
