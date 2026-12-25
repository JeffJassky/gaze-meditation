import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Runs the real Express app against a throwaway `mongod` (must be on PATH) and
 * an in-memory stand-in for S3. Nothing here reads `.env` or leaves localhost.
 */

async function freePort(): Promise<number> {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

export type Client = ReturnType<Awaited<ReturnType<typeof startApp>>['client']>;

export async function startApp() {
  const objects = new Map<string, { type: string; body: Buffer }>();
  const s3 = http.createServer((req, res) => {
    const key = decodeURIComponent(req.url!.split('?')[0]!).replace(/^\/bucket\//, '');
    const obj = objects.get(key);
    if (!obj) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': obj.type, 'Content-Length': obj.body.length });
    res.end(req.method === 'HEAD' ? undefined : obj.body);
  });
  await new Promise<void>((r) => s3.listen(0, '127.0.0.1', r));

  const dbPort = await freePort();
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gaze-test-'));
  const mongod = spawn(
    'mongod',
    ['--port', String(dbPort), '--dbpath', dbPath, '--bind_ip', '127.0.0.1'],
    { stdio: 'ignore' },
  );
  // Runs however the process ends, so a failed setup never strands a database.
  process.once('exit', () => {
    mongod.kill('SIGKILL');
    fs.rmSync(dbPath, { recursive: true, force: true });
  });
  const mongoFailed = new Promise<never>((_, reject) => mongod.once('error', reject));

  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGODB_URI: `mongodb://127.0.0.1:${dbPort}/gaze_test`,
    SESSION_SECRET: 'test',
    S3_ENDPOINT: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`,
    S3_BUCKET: 'bucket',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    S3_FORCE_PATH_STYLE: 'true',
    SENDGRID_API_KEY: '',
  });

  const { default: mongoose } = await import('mongoose');
  await Promise.race([mongoose.connect(process.env.MONGODB_URI!), mongoFailed]);
  const { createApp } = await import('../src/app.js');
  const { User } = await import('../src/models/User.js');
  const { Session } = await import('../src/models/Session.js');
  const { Asset } = await import('../src/models/Asset.js');
  await Promise.all([User.init(), Session.init(), Asset.init()]);

  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** A browser: keeps its own cookie. */
  function client() {
    let cookie = '';
    async function call(method: string, url: string, body?: unknown) {
      const res = await fetch(base + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0]!;
      const text = await res.text();
      let data: any = text;
      try {
        data = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, data, headers: res.headers };
    }
    return {
      get: (u: string) => call('GET', u),
      post: (u: string, b: unknown = {}) => call('POST', u, b),
      patch: (u: string, b: unknown) => call('PATCH', u, b),
      delete: (u: string) => call('DELETE', u),
    };
  }

  /**
   * connect-mongo and the HTTP servers hold the process open, so end it. The
   * test runner has already recorded results by the time `after` hooks finish.
   */
  async function stop() {
    await mongoose.disconnect();
    setImmediate(() => process.exit());
  }

  return { base, client, objects, stop, User, Session, Asset, mongoose };
}
