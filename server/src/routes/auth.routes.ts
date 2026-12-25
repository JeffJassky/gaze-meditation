import { Router } from 'express';
import passport from 'passport';
import {
  EMAIL_PATTERN,
  MIN_PASSWORD_LENGTH,
  User,
  USERNAME_PATTERN,
  atAuthVersion,
  hashPassword,
  publicUser,
  replacePassword,
  takenError,
  withCurrentStreak,
  type UserDoc,
} from '../models/User.js';
import { trySendMail } from '../services/mail.js';
import { config } from '../config.js';
import { EMAIL_VERIFY_TTL_MS, RESET_TOKEN_TTL_MS, newToken, parseToken } from '../lib/tokens.js';

export const authRouter = Router();

/** POST /auth/register — username + password; email optional */
authRouter.post('/register', async (req, res, next) => {
  try {
    const { username, password, email } = req.body ?? {};
    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'username_and_password_required' });
    }

    const cleanUsername = username.trim();
    const cleanEmail = email ? String(email).toLowerCase().trim() : undefined;
    if (!USERNAME_PATTERN.test(cleanUsername)) {
      return res.status(400).json({ error: 'invalid_username' });
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: 'password_too_short' });
    }
    if (cleanEmail && !EMAIL_PATTERN.test(cleanEmail)) {
      return res.status(400).json({ error: 'invalid_email' });
    }

    if (await User.findOne({ username: cleanUsername })) {
      return res.status(409).json({ error: 'username_taken' });
    }
    if (cleanEmail && (await User.findOne({ email: cleanEmail }))) {
      return res.status(409).json({ error: 'email_taken' });
    }

    const user = await User.create({
      username: cleanUsername,
      email: cleanEmail,
      passwordHash: await hashPassword(password),
    });

    // If email was provided, send a verification email (non-blocking to sign-in).
    if (cleanEmail) {
      const token = newToken();
      user.emailVerificationToken = token;
      user.emailVerificationExpiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS);
      await user.save();
      // The account exists by now, so a mail failure must not fail sign-up.
      await trySendMail({
        to: cleanEmail,
        subject: `Verify your ${config.mail.appName} email`,
        template: 'transactional',
        data: {
          heading: `Welcome, ${cleanUsername}`,
          body: 'Confirm your email address so we can reach you for account-related notices.',
          ctaLabel: 'Verify email',
          ctaUrl: `${config.mail.appUrl}/verify-email?token=${token}`,
        },
      });
    }

    // Auto sign-in after registration
    req.login(user, (err) => {
      if (err) return next(err);
      res.status(201).json(publicUser(user));
    });
  } catch (err) {
    const taken = takenError(err);
    if (taken) return res.status(409).json({ error: taken });
    next(err);
  }
});

/** POST /auth/login */
authRouter.post('/login', (req, res, next) => {
  passport.authenticate(
    'local',
    (err: Error | null, user: UserDoc | false, info?: { message?: string }) => {
      if (err) return next(err);
      if (!user) return res.status(401).json({ error: info?.message || 'invalid_credentials' });
      req.login(user, (loginErr) => {
        if (loginErr) return next(loginErr);
        res.json(publicUser(user));
      });
    },
  )(req, res, next);
});

/** POST /auth/logout */
authRouter.post('/logout', (req, res, next) => {
  req.logout((err) => {
    if (err) return next(err);
    req.session.destroy(() => {
      res.clearCookie(config.session.name);
      res.json({ ok: true });
    });
  });
});

/** GET /auth/me */
authRouter.get('/me', async (req, res, next) => {
  try {
    if (!req.isAuthenticated()) return res.status(401).json({ error: 'unauthorized' });
    res.json(publicUser(await withCurrentStreak(req.user as UserDoc)));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /auth/verify-email — confirms a token for either:
 *   (a) initial email verification (user.emailVerificationToken)
 *   (b) a pending email change   (user.pendingEmailToken)
 */
authRouter.post('/verify-email', async (req, res, next) => {
  try {
    if (!req.body?.token) return res.status(400).json({ error: 'token_required' });
    const token = parseToken(req.body.token);
    if (!token) return res.status(400).json({ error: 'invalid_or_expired_token' });

    // Pending change takes priority (more specific match)
    const pendingUser = await User.findOne({
      pendingEmailToken: token,
      pendingEmailExpiresAt: { $gt: new Date() },
    });
    if (pendingUser) {
      const email = pendingUser.pendingEmail;
      try {
        // Matching on the token again means a newer request for a different
        // address wins over this link. Links mailed to the old address die here.
        const updated = await User.findOneAndUpdate(
          { _id: pendingUser._id, pendingEmailToken: token, pendingEmail: email },
          {
            $set: {
              email,
              emailVerifiedAt: new Date(),
              emailVerificationToken: null,
              emailVerificationExpiresAt: null,
              pendingEmail: null,
              pendingEmailToken: null,
              pendingEmailExpiresAt: null,
              passwordResetToken: null,
              passwordResetExpiresAt: null,
              passwordResetEmail: null,
            },
          },
          { new: true },
        );
        if (!updated) return res.status(400).json({ error: 'invalid_or_expired_token' });
        return res.json({ ok: true, email: updated.email });
      } catch (err) {
        // Someone else claimed the address after this change was requested.
        if ((err as { code?: number }).code === 11000) {
          return res.status(409).json({ error: 'email_taken' });
        }
        throw err;
      }
    }

    const user = await User.findOneAndUpdate(
      { emailVerificationToken: token, emailVerificationExpiresAt: { $gt: new Date() } },
      {
        $set: {
          emailVerifiedAt: new Date(),
          emailVerificationToken: null,
          emailVerificationExpiresAt: null,
        },
      },
      { new: true },
    );
    if (!user) return res.status(400).json({ error: 'invalid_or_expired_token' });
    res.json({ ok: true, email: user.email });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /auth/password/forgot — accepts { username } or { email }
 * Always responds 200 to avoid account enumeration. Mail only goes to a
 * verified address: an unverified one may belong to somebody else.
 */
authRouter.post('/password/forgot', async (req, res, next) => {
  try {
    const { username, email } = req.body ?? {};
    const query = username
      ? { username: String(username).trim() }
      : email
        ? { email: String(email).toLowerCase().trim() }
        : null;
    if (!query) return res.status(400).json({ error: 'username_or_email_required' });

    const user = await User.findOne(query);
    const token = newToken();
    // Conditional write: if the address or password changes while this request
    // is in flight, no token is stored and no mail is sent.
    const issued =
      user?.email && user.emailVerifiedAt
        ? await User.updateOne(
            { ...atAuthVersion(user), email: user.email },
            {
              $set: {
                passwordResetToken: token,
                passwordResetExpiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
                passwordResetEmail: user.email,
              },
            },
          )
        : null;
    if (user?.email && issued?.matchedCount) {
      // Reporting a failure would reveal that the account exists.
      await trySendMail({
        to: user.email,
        subject: `Reset your ${config.mail.appName} password`,
        template: 'transactional',
        data: {
          heading: 'Password reset',
          body: 'We received a request to reset your password. This link expires in 30 minutes. If this wasn’t you, you can safely ignore this email.',
          ctaLabel: 'Reset password',
          ctaUrl: `${config.mail.appUrl}/reset-password?token=${token}`,
        },
      });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** POST /auth/password/reset */
authRouter.post('/password/reset', async (req, res, next) => {
  try {
    const { password } = req.body ?? {};
    if (!req.body?.token || !password || typeof password !== 'string') {
      return res.status(400).json({ error: 'token_and_password_required' });
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: 'password_too_short' });
    }
    const token = parseToken(req.body.token);
    if (!token) return res.status(400).json({ error: 'invalid_or_expired_token' });
    const user = await User.findOne({
      passwordResetToken: token,
      passwordResetExpiresAt: { $gt: new Date() },
    });
    if (!user?.email || user.passwordResetEmail !== user.email) {
      return res.status(400).json({ error: 'invalid_or_expired_token' });
    }
    const updated = await replacePassword(user, password, {
      passwordResetToken: token,
      email: user.email,
    });
    if (!updated) return res.status(400).json({ error: 'invalid_or_expired_token' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
