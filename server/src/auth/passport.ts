import passport from 'passport';
import { Strategy as LocalStrategy } from 'passport-local';
import { User, type UserDoc } from '../models/User.js';

export function configurePassport(): void {
  passport.use(
    new LocalStrategy({ usernameField: 'username' }, async (username, password, done) => {
      try {
        // JSON bodies can carry any type here.
        if (typeof username !== 'string' || typeof password !== 'string') {
          return done(null, false, { message: 'invalid_credentials' });
        }
        const user = await User.findOne({ username: username.trim() });
        if (!user) return done(null, false, { message: 'invalid_credentials' });
        const ok = await user.verifyPassword(password);
        if (!ok) return done(null, false, { message: 'invalid_credentials' });
        return done(null, user);
      } catch (err) {
        return done(err as Error);
      }
    }),
  );

  passport.serializeUser((user, done) => {
    const u = user as UserDoc;
    done(null, { id: u.id, v: u.authVersion ?? 0 });
  });

  passport.deserializeUser(async (login: { id?: string; v?: number }, done) => {
    try {
      const user = login?.id ? await User.findById(login.id) : null;
      // A login issued before the last password change is no longer valid.
      done(null, user && (user.authVersion ?? 0) === login.v ? user : false);
    } catch (err) {
      done(err as Error);
    }
  });
}
