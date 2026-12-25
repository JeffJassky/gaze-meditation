import { Router } from 'express';
import { requireAuth } from '../auth/middleware.js';
import {
  EMAIL_PATTERN,
  MIN_PASSWORD_LENGTH,
  User,
  USERNAME_PATTERN,
  publicProfile,
  publicUser,
  redactSettings,
  replacePassword,
  takenError,
  withCurrentStreak,
  type UserDoc,
} from '../models/User.js';
import { Playlist, publicPlaylists } from '../models/Playlist.js';
import { Asset } from '../models/Asset.js';
import { getObject } from '../services/storage.js';
import { trySendMail } from '../services/mail.js';
import { config } from '../config.js';
import { EMAIL_VERIFY_TTL_MS, newToken } from '../lib/tokens.js';
import { ownerOfKey } from '../lib/mediaAccess.js';

export const usersRouter = Router();

/** GET /users/me */
usersRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    res.json(publicUser(await withCurrentStreak(req.user as UserDoc)));
  } catch (err) {
    next(err);
  }
});

/** PATCH /users/me — update username, bio, avatarAssetKey */
usersRouter.patch('/me', requireAuth, async (req, res, next) => {
  try {
    const user = req.user as UserDoc;
    const { username, bio, avatarAssetKey } = req.body ?? {};

    if (typeof username === 'string' && username.trim() && username.trim() !== user.username) {
      const clean = username.trim();
      if (!USERNAME_PATTERN.test(clean)) {
        return res.status(400).json({ error: 'invalid_username' });
      }
      if (await User.findOne({ username: clean, _id: { $ne: user._id } })) {
        return res.status(409).json({ error: 'username_taken' });
      }
      user.username = clean;
    }

    if (typeof bio === 'string') {
      user.bio = bio.trim().slice(0, 500);
    }

    if (avatarAssetKey !== undefined) {
      if (avatarAssetKey === null) {
        user.avatarAssetKey = null;
      } else if (typeof avatarAssetKey === 'string') {
        const asset = await Asset.findOne({
          owner: user._id,
          key: avatarAssetKey,
          kind: 'profile-image',
        });
        if (!asset || ownerOfKey(avatarAssetKey) !== user.id) return res.status(400).json({ error: 'invalid_avatar_asset' });
        user.avatarAssetKey = avatarAssetKey;
      }
    }

    await user.save();
    res.json(publicUser(user));
  } catch (err) {
    const taken = takenError(err);
    if (taken) return res.status(409).json({ error: taken });
    next(err);
  }
});

/**
 * POST /users/me/email — request an email change (or set initial email).
 * Sends a verification link to the *new* address. Email is not live until verified.
 */
usersRouter.post('/me/email', requireAuth, async (req, res, next) => {
  try {
    const user = req.user as UserDoc;
    const { email } = req.body ?? {};
    if (!email) return res.status(400).json({ error: 'email_required' });
    const clean = String(email).toLowerCase().trim();
    if (!EMAIL_PATTERN.test(clean)) {
      return res.status(400).json({ error: 'invalid_email' });
    }

    const taken = await User.findOne({ email: clean, _id: { $ne: user._id } });
    if (taken) return res.status(409).json({ error: 'email_taken' });

    const token = newToken();
    // An address that was never confirmed is simply replaced, which also lets
    // people ask for a new link once the first has expired.
    const isChange = !!user.email && !!user.emailVerifiedAt;

    // Send first, so an address nobody can confirm is never saved.
    const sent = await trySendMail({
      to: clean,
      subject: `Verify your ${config.mail.appName} email`,
      template: 'transactional',
      data: {
        heading: 'Confirm your email',
        body: `Confirm this address to ${isChange ? 'complete your email change' : 'verify your account'}.`,
        ctaLabel: 'Verify email',
        ctaUrl: `${config.mail.appUrl}/verify-email?token=${token}`,
      },
    });
    if (!sent) return res.status(502).json({ error: 'verification_email_not_sent' });

    if (!isChange) {
      // Store directly but unverified, use emailVerificationToken path.
      user.email = clean;
      user.emailVerifiedAt = null;
      user.emailVerificationToken = token;
      user.emailVerificationExpiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS);
    } else {
      // Change flow: hold in pendingEmail until confirmed.
      user.pendingEmail = clean;
      user.pendingEmailToken = token;
      user.pendingEmailExpiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS);
    }
    await user.save();

    res.json(publicUser(user));
  } catch (err) {
    const taken = takenError(err);
    if (taken) return res.status(409).json({ error: taken });
    next(err);
  }
});

/** DELETE /users/me/email/pending — cancel a pending email change */
usersRouter.delete('/me/email/pending', requireAuth, async (req, res, next) => {
  try {
    const user = req.user as UserDoc;
    user.pendingEmail = null;
    user.pendingEmailToken = null;
    user.pendingEmailExpiresAt = null;
    await user.save();
    res.json(publicUser(user));
  } catch (err) {
    next(err);
  }
});

/** POST /users/me/password — change password (requires currentPassword) */
usersRouter.post('/me/password', requireAuth, async (req, res, next) => {
  try {
    const user = req.user as UserDoc;
    const { currentPassword, newPassword } = req.body ?? {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'current_and_new_password_required' });
    }
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'current_and_new_password_required' });
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: 'password_too_short' });
    }
    const ok = await user.verifyPassword(currentPassword);
    if (!ok) return res.status(401).json({ error: 'invalid_current_password' });

    const updated = await replacePassword(user, newPassword);
    if (!updated) return res.status(409).json({ error: 'password_changed_elsewhere' });
    // Every login is now void, including this one, so sign this browser back in.
    req.login(updated, (err) => {
      if (err) return next(err);
      res.json({ ok: true });
    });
  } catch (err) {
    next(err);
  }
});

/** GET /users/me/settings */
usersRouter.get('/me/settings', requireAuth, (req, res) => {
  const user = req.user as UserDoc;
  res.json(redactSettings(user.settings as Record<string, unknown> | null));
});

/**
 * PATCH /users/me/settings — dot-notation merge.
 * Body: { "notifications.email": true, "ui.theme": "dark" }
 * A value of `null` deletes the key (Mongo $unset).
 */
usersRouter.patch('/me/settings', requireAuth, async (req, res, next) => {
  try {
    const user = req.user as UserDoc;
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'body_must_be_object' });
    }

    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};

    for (const [key, value] of Object.entries(body)) {
      // Safety: restrict to word chars + dots; prevents Mongo operator injection.
      if (!/^[a-zA-Z0-9_.-]+$/.test(key)) {
        return res.status(400).json({ error: `invalid_key:${key}` });
      }
      const path = `settings.${key}`;
      if (value === null) $unset[path] = '';
      else $set[path] = value;
    }

    const update: Record<string, unknown> = {};
    if (Object.keys($set).length) update.$set = $set;
    if (Object.keys($unset).length) update.$unset = $unset;

    if (Object.keys(update).length) {
      await User.updateOne({ _id: user._id }, update);
    }

    const fresh = await User.findById(user._id);
    res.json(redactSettings(fresh?.settings as Record<string, unknown> | null));
  } catch (err) {
    next(err);
  }
});

/** GET /users/me/stats — own cached stats for nav badge */
usersRouter.get('/me/stats', requireAuth, async (req, res, next) => {
  try {
    const { xp, level, levelProgress, currentStreak, totalSessions, totalMinutes } = publicUser(
      await withCurrentStreak(req.user as UserDoc),
    );
    res.json({ xp, level, levelProgress, currentStreak, totalSessions, totalMinutes });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /users/leaderboard — public, paginated by totalMinutes desc.
 * Query: ?page=1 (100 per page)
 */
usersRouter.get('/leaderboard', async (req, res, next) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 100;
    const skip = (page - 1) * limit;

    // Only include users who have at least one completed session.
    const filter = { totalSessions: { $gt: 0 } };

    const [items, total] = await Promise.all([
      User.find(filter)
        .sort({ totalMinutes: -1 })
        .skip(skip)
        .limit(limit)
        .select('username totalMinutes level avatarAssetKey'),
      User.countDocuments(filter),
    ]);

    res.json({
      items: items.map((u, i) => ({
        rank: skip + i + 1,
        username: u.username,
        totalMinutes: u.totalMinutes ?? 0,
        level: u.level ?? 0,
        avatarAssetKey: u.avatarAssetKey ?? null,
      })),
      page,
      limit,
      total,
      hasMore: page * limit < total,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /users/:username/profile — public profile page data.
 * No auth required.
 */
usersRouter.get('/:username/profile', async (req, res, next) => {
  try {
    const user = await User.findOne({ username: req.params.username });
    if (!user) return res.status(404).json({ error: 'not_found' });

    const playlists = await Playlist.find({ owner: user._id, visibility: 'public' })
      .sort({ updatedAt: -1 })
      .limit(20);

    res.json({
      user: publicProfile(await withCurrentStreak(user)),
      playlists: await publicPlaylists(playlists, (req.user as UserDoc | undefined)?.id ?? null),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /users/:username/avatar — public avatar proxy.
 * Streams the user's avatar from S3 with public cache headers.
 */
usersRouter.get('/:username/avatar', async (req, res, next) => {
  try {
    const user = await User.findOne({ username: req.params.username });
    if (!user?.avatarAssetKey) return res.status(404).json({ error: 'no_avatar' });
    // This route is public, so never serve a file the user didn't upload.
    if (ownerOfKey(user.avatarAssetKey) !== user.id) {
      return res.status(404).json({ error: 'no_avatar' });
    }

    const result = await getObject(user.avatarAssetKey);
    if (!result.body || !result.contentType?.startsWith('image/')) return res.status(404).json({ error: 'not_found' });

    res.setHeader('Content-Type', result.contentType);
    if (result.contentLength) res.setHeader('Content-Length', result.contentLength);
    res.setHeader('Cache-Control', 'public, max-age=3600');

    const bytes = await (result.body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
    res.end(Buffer.from(bytes));
  } catch (e: unknown) {
    const code = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (code === 404 || (e as { name?: string }).name === 'NoSuchKey') {
      return res.status(404).json({ error: 'not_found' });
    }
    next(e);
  }
});

/**
 * GET /users/me/elevenlabs/voices
 *
 * Proxies the ElevenLabs voices list using the caller's stored API key.
 * The key never leaves the server. Returns a compact shape suitable for
 * populating a voice picker in the UI.
 */
usersRouter.get('/me/elevenlabs/voices', requireAuth, async (req, res, next) => {
  try {
    const user = req.user as UserDoc;
    const apiKey = (user.settings as Record<string, any> | null)?.studio
      ?.elevenlabsApiKey as string | undefined;
    if (!apiKey) {
      return res.status(400).json({ error: 'elevenlabs_key_missing' });
    }
    const r = await fetch('https://api.elevenlabs.io/v1/voices', {
      headers: { 'xi-api-key': apiKey, Accept: 'application/json' },
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      return res.status(r.status === 401 ? 401 : 502).json({
        error: r.status === 401 ? 'elevenlabs_key_invalid' : 'elevenlabs_upstream_error',
        detail: text.slice(0, 300),
      });
    }
    const data = (await r.json()) as { voices?: Array<Record<string, unknown>> };
    const voices = (data.voices ?? []).map((v) => ({
      voice_id: v.voice_id,
      name: v.name,
      category: v.category,
      description: v.description ?? null,
      labels: v.labels ?? null,
      preview_url: v.preview_url ?? null,
    }));
    res.json({ voices });
  } catch (err) {
    next(err);
  }
});
