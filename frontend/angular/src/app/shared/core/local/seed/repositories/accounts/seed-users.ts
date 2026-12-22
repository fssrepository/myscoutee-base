import { DEMO_MEDIA_ROOT } from '../../../../common/public-media';
import type { UserRecord, UsersRecordCollection } from '../../../source/entity/accounts/user.entity';

// Only old bundled demo photos move. Keep uploads, removed photos and edits intact.
export function storedPortraitUrl(url: string): string {
  return /^assets\/demo-profiles\/[a-f0-9]{24}\/photo-\d{2}\/(small|medium|large)\.webp$/.test(url)
    ? DEMO_MEDIA_ROOT + url.replace('assets/', 'images/')
    : url;
}

export function mergeSeedUsers<T extends UserRecord>(
  current: UsersRecordCollection<T>,
  incoming: readonly T[],
  migrate?: (existing: T, seed: T) => T
): UsersRecordCollection<T> {
  const byId = { ...current.byId };
  const ids = new Set(current.ids);
  let changed = false;
  for (const seed of incoming) {
    const id = seed.id.trim();
    if (!id) continue;
    const existing = Object.hasOwn(byId, id) ? byId[id] : undefined;
    const user = existing ? migrate?.(existing, seed) ?? existing : seed;
    if (user === existing) continue;
    byId[id] = user;
    ids.add(id);
    changed = true;
  }
  return changed ? { byId, ids: [...ids] } : current;
}
