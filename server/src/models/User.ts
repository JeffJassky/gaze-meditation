import { Schema, model, Types, type InferSchemaType, type HydratedDocument } from 'mongoose';
import bcrypt from 'bcrypt';
import { computeLevel } from '@shared/lib/leveling.js';
import { computeStreak } from '../lib/streak.js';

const userSchema = new Schema(
  {
    username: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      minlength: 2,
      maxlength: 32,
      match: /^[a-zA-Z0-9_.-]+$/,
      index: true,
    },
    email: {
      type: String,
      // Left unset, not null: the sparse unique index counts null as a value,
      // so only one account without an email could exist.
      default: undefined,
      lowercase: true,
      trim: true,
      index: { unique: true, sparse: true },
    },
    emailVerifiedAt: { type: Date, default: null },
    emailVerificationToken: { type: String, default: null },
    emailVerificationExpiresAt: { type: Date, default: null },

    // Pending email change (not yet confirmed)
    pendingEmail: { type: String, default: null, lowercase: true, trim: true },
    pendingEmailToken: { type: String, default: null },
    pendingEmailExpiresAt: { type: Date, default: null },

    passwordHash: { type: String, required: true },
    passwordResetToken: { type: String, default: null },
    passwordResetExpiresAt: { type: Date, default: null },
    // The address the reset link was sent to; it is void once that changes.
    passwordResetEmail: { type: String, default: null },

    // Incremented whenever the password changes. Logins and reset links carry
    // the version they were issued under and stop working when it moves on.
    authVersion: { type: Number, default: 0 },

    // Free-form user preferences — updated via dot-notation PATCH
    settings: { type: Schema.Types.Mixed, default: {} },

    // Profile fields (user-editable)
    bio: { type: String, default: '', maxlength: 500, trim: true },
    avatarAssetKey: { type: String, default: null },

    // Cached stats (computed — NOT user-editable)
    xp: { type: Number, default: 0 },
    level: { type: Number, default: 0 },
    levelProgress: { type: Number, default: 0 },
    currentStreak: { type: Number, default: 0 },
    totalSessions: { type: Number, default: 0 },
    totalMinutes: { type: Number, default: 0 },
  },
  { timestamps: true },
);

userSchema.methods.verifyPassword = function (password: string): Promise<boolean> {
  return bcrypt.compare(password, this.passwordHash);
};

/**
 * Recompute cached XP, level, streak, totalSessions, totalMinutes from
 * SessionRun history and persist. Call after a session run completes.
 */
userSchema.methods.recalculateStats = async function (): Promise<void> {
  // Inline import to avoid circular dependency (SessionRun → User)
  const { SessionRun } = await import('./SessionRun.js');

  const [agg] = await SessionRun.aggregate([
    { $match: { owner: new Types.ObjectId(this.id), endTime: { $ne: null } } },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        totalMs: { $sum: '$durationMs' },
      },
    },
  ]);

  const totalSessions = agg?.count ?? 0;
  const totalMinutes = Math.round((agg?.totalMs ?? 0) / 60000);

  const { level, progress, xp } = computeLevel(totalSessions, totalMinutes);
  const currentStreak = await computeStreak(this.id);

  this.xp = xp;
  this.level = level;
  this.levelProgress = progress;
  this.currentStreak = currentStreak;
  this.totalSessions = totalSessions;
  this.totalMinutes = totalMinutes;

  await this.save();
};

export type UserDoc = HydratedDocument<InferSchemaType<typeof userSchema>> & {
  verifyPassword(password: string): Promise<boolean>;
  recalculateStats(): Promise<void>;
};

export const User = model<UserDoc>('User', userSchema);

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export const MIN_PASSWORD_LENGTH = 8;
export const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{2,32}$/;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The API error for a write that lost a race for a unique field, if it did. */
export function takenError(err: unknown): string | null {
  const e = err as { code?: number; keyPattern?: Record<string, unknown> } | null;
  if (e?.code !== 11000) return null;
  return e.keyPattern && 'email' in e.keyPattern ? 'email_taken' : 'username_taken';
}

/**
 * Recalculate a user's stats after their history changes. The history write has
 * already succeeded, so a failure here is logged and not reported.
 */
export async function refreshStats(userId: unknown): Promise<void> {
  try {
    const user = await User.findById(userId);
    await user?.recalculateStats();
  } catch (err) {
    console.error('[stats] recalculation failed:', err);
  }
}

/** The stored streak goes stale once a day passes without a session. */
export async function withCurrentStreak(user: UserDoc): Promise<UserDoc> {
  if (user.currentStreak) user.currentStreak = await computeStreak(user.id);
  return user;
}

/**
 * Filter matching a user only while their credentials are unchanged since
 * `user` was loaded. Accounts created before `authVersion` existed lack it.
 */
export function atAuthVersion(user: UserDoc) {
  const v = user.authVersion ?? 0;
  return { _id: user._id, authVersion: v === 0 ? { $in: [0, null] } : v };
}

/**
 * Set a new password, invalidating every existing login and reset link.
 * Returns the updated user, or null if the credentials changed (or `extra`
 * stopped matching) in the meantime.
 */
export async function replacePassword(
  user: UserDoc,
  password: string,
  extra: Record<string, unknown> = {},
): Promise<UserDoc | null> {
  const passwordHash = await hashPassword(password);
  return User.findOneAndUpdate(
    { ...extra, ...atAuthVersion(user) },
    {
      $set: {
        passwordHash,
        passwordResetToken: null,
        passwordResetExpiresAt: null,
        passwordResetEmail: null,
      },
      $inc: { authVersion: 1 },
    },
    { new: true },
  );
}

/**
 * Scrub sensitive fields out of a user's freeform settings blob before it
 * leaves the server. Currently strips the ElevenLabs API key and replaces
 * it with a `hasElevenlabsApiKey` boolean so the client can still render
 * "configured/not configured" UI without ever seeing the raw key.
 */
export function redactSettings(
  settings: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const clone: Record<string, unknown> = settings
    ? JSON.parse(JSON.stringify(settings))
    : {};
  const studio =
    (clone.studio && typeof clone.studio === 'object'
      ? (clone.studio as Record<string, unknown>)
      : {});
  const rawKey = studio.elevenlabsApiKey;
  delete studio.elevenlabsApiKey;
  studio.hasElevenlabsApiKey = typeof rawKey === 'string' && rawKey.length > 0;
  clone.studio = studio;
  return clone;
}

/**
 * Public-safe projection of a user for API responses.
 * Email is only surfaced here — callers choose whether to expose it to the client.
 * Settings are always redacted so sensitive keys never leak.
 */
export function publicUser(user: UserDoc) {
  return {
    id: user.id,
    username: user.username,
    email: user.email ?? null,
    emailVerifiedAt: user.emailVerifiedAt,
    pendingEmail: user.pendingEmail,
    settings: redactSettings(user.settings as Record<string, unknown> | null),
    bio: user.bio ?? '',
    avatarAssetKey: user.avatarAssetKey ?? null,
    xp: user.xp ?? 0,
    level: user.level ?? 0,
    levelProgress: user.levelProgress ?? 0,
    currentStreak: user.currentStreak ?? 0,
    totalSessions: user.totalSessions ?? 0,
    totalMinutes: user.totalMinutes ?? 0,
  };
}

/**
 * Stranger-safe projection — no email, settings, or sensitive fields.
 * Used for public profile pages.
 */
export function publicProfile(user: UserDoc) {
  return {
    id: user.id,
    username: user.username,
    bio: user.bio ?? '',
    avatarAssetKey: user.avatarAssetKey ?? null,
    xp: user.xp ?? 0,
    level: user.level ?? 0,
    levelProgress: user.levelProgress ?? 0,
    currentStreak: user.currentStreak ?? 0,
    totalSessions: user.totalSessions ?? 0,
    totalMinutes: user.totalMinutes ?? 0,
    memberSince: user.createdAt,
  };
}
