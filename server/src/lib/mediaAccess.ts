import { Types } from 'mongoose';
import { Asset } from '../models/Asset.js';
import { Session, referencedMedia } from '../models/Session.js';

/**
 * Uploaded files are keyed `u/<userId>/<name>`, and `/uploads/sign` only ever
 * issues keys under the caller's own prefix. That prefix, not an Asset row, is
 * what proves who a file belongs to.
 */
export function ownerOfKey(key: string): string | null {
  return /^u\/([a-f0-9]{24})\/[^/]+$/.exec(key)?.[1] ?? null;
}

/**
 * Files from before the `u/<userId>/` layout have no owner in their path, so
 * their Asset row says who they belong to. That is safe only because assets
 * can't be registered under such a key any more: `POST /assets` requires the
 * caller's own prefix.
 */
async function legacyOwner(key: string): Promise<string | null> {
  if (key.startsWith('u/')) return null;
  const owners = await Asset.distinct('owner', { key });
  return owners.length === 1 ? String(owners[0]) : null;
}

/**
 * The single access decision for stored files. A key is readable by:
 *   - the user who uploaded it
 *   - everyone, if it is a platform-provided system asset
 *   - everyone, while its uploader has a published, public session using it
 *
 * Only the uploader's own sessions count. Otherwise anyone could expose a
 * private file by naming its key in a public session of their own.
 */
export async function canReadMedia(key: string, userId: string | null): Promise<boolean> {
  const owner = ownerOfKey(key) ?? (await legacyOwner(key));
  if (owner && owner === userId) return true;
  if (await Asset.exists({ key, isSystem: true })) return true;
  if (!owner) return false;

  const sessions = await Session.find({
    owner: new Types.ObjectId(owner),
    status: 'published',
    visibility: 'public',
  });
  return sessions.some((s) => referencedMedia(s).keys.has(key));
}
