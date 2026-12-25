import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import passport from 'passport';

import { config } from './config.js';
import { configurePassport } from './auth/passport.js';
import { authRouter } from './routes/auth.routes.js';
import { usersRouter } from './routes/users.routes.js';
import { uploadsRouter } from './routes/uploads.routes.js';
import { sessionsRouter } from './routes/sessions.routes.js';
import { assetsRouter } from './routes/assets.routes.js';
import { playlistsRouter } from './routes/playlists.routes.js';
import { historyRouter } from './routes/history.routes.js';

export function createApp(): Express {
  const app = express();

  app.set('trust proxy', 1);
  app.use(cors({ origin: config.clientOrigin, credentials: true }));
  // 10mb ceiling accommodates session history payloads, which include full
  // physiological telemetry arrays for long playthroughs.
  app.use(express.json({ limit: '10mb' }));
  app.use(cookieParser());

  app.use(
    session({
      name: config.session.name,
      secret: config.session.secret,
      resave: false,
      saveUninitialized: false,
      // connect-mongo defaults to a collection named `sessions`, which is also
      // where authored content lives. Login rows have no owner or slug, so the
      // second one would violate that collection's unique (owner, slug) index.
      store: MongoStore.create({
        mongoUrl: config.mongodbUri,
        collectionName: 'login_sessions',
      }),
      cookie: config.session.cookie,
    }),
  );

  configurePassport();
  app.use(passport.initialize());
  app.use(passport.session());

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.use('/auth', authRouter);
  app.use('/users', usersRouter);
  app.use('/uploads', uploadsRouter);
  app.use('/sessions', sessionsRouter);
  app.use('/assets', assetsRouter);
  app.use('/playlists', playlistsRouter);
  app.use('/history', historyRouter);

  // 404
  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    // Mongoose rejects malformed input with these; the caller can fix them.
    const { name, message } = (err ?? {}) as { name?: string; message?: string };
    if (name === 'ValidationError' || name === 'CastError') {
      return res.status(400).json({ error: 'invalid_input', detail: message });
    }
    const status = (err as { status?: number })?.status ?? 500;
    if (status >= 500) console.error('[gaze] error', err);
    res.status(status).json({ error: status < 500 && message ? message : 'internal_error' });
  });

  return app;
}
