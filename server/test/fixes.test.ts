import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startApp } from './harness.js';

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => {
  app = await startApp().catch((err) => {
    console.error(err);
    process.exit(1);
  });
});
after(() => app.stop());

let n = 0;
async function signUp(extra: Record<string, unknown> = {}) {
  const c = app.client();
  const username = `person${++n}`;
  const res = await c.post('/auth/register', { username, password: 'password-1', ...extra });
  assert.equal(res.status, 201);
  return { c, username, id: res.data.id as string };
}
const scene = { id: 'one', type: 'scene', config: { text: 'Hello' } };
const publish = (c: any, s: any) =>
  c.post(`/sessions/${s.id}/publish`, { updatedAt: s.updatedAt, visibility: s.visibility });
async function published(c: any, body: Record<string, unknown> = {}) {
  const s = await c.post('/sessions', { title: 'S', visibility: 'public', scenes: [scene], ...body });
  const res = await publish(c, s.data);
  assert.equal(res.status, 200);
  return res.data;
}

test('several people can sign up without an email address', async () => {
  await signUp();
  await signUp();
});

test('sign-up refuses bad input with a reason, never a server error', async () => {
  const { username } = await signUp({ email: 'taken@example.test' });
  const cases: [Record<string, unknown>, number, string][] = [
    [{ username: 'x1', password: 'short' }, 400, 'password_too_short'],
    [{ username: 'no spaces', password: 'password-1' }, 400, 'invalid_username'],
    [{ username: 'x2', password: 'password-1', email: 'nope' }, 400, 'invalid_email'],
    [{ username, password: 'password-1' }, 409, 'username_taken'],
    [{ username: 'x3', password: 'password-1', email: 'taken@example.test' }, 409, 'email_taken'],
  ];
  for (const [body, status, error] of cases) {
    const res = await app.client().post('/auth/register', body);
    assert.deepEqual([res.status, res.data.error], [status, error]);
  }
  const odd = await app.client().post('/auth/register', { username: { a: 1 }, password: ['x'] });
  assert.equal(odd.status, 400);
  assert.equal((await app.client().post('/auth/login', { username: { $ne: null }, password: 'x' })).status, 401);
});

test('two sign-ups racing for one name: one wins, the other is told why', async () => {
  const both = await Promise.all(
    [1, 2].map(() => app.client().post('/auth/register', { username: 'racer', password: 'password-1' })),
  );
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
});

test('sessions keep haptics, empty settings and cleared voice choices', async () => {
  const { c } = await signUp();
  const haptics = { patterns: [{ id: 'p', intensity: 0.5 }] };
  const s = (
    await c.post('/sessions', {
      title: 'S',
      haptics,
      voiceOrigin: 'human',
      voiceStructure: 'session',
      masterAudio: { key: 'k' },
      scenes: [{ ...scene, config: {} }],
    })
  ).data;
  const read = (await c.get(`/sessions/${s.id}`)).data;
  assert.equal(read.haptics.patterns[0].id, 'p');
  assert.deepEqual(read.scenes[0].config, {});

  const cleared = { voiceOrigin: null, voiceStructure: null, masterAudio: null };
  assert.equal((await c.patch(`/sessions/${s.id}`, cleared)).status, 200);
  const after = (await c.get(`/sessions/${s.id}`)).data;
  for (const k of Object.keys(cleared)) assert.ok(!after[k], k);
});

test('an empty session cannot go live, nor a live one be emptied', async () => {
  const { c } = await signUp();
  const empty = (await c.post('/sessions', { title: 'E', visibility: 'public' })).data;
  assert.equal((await publish(c, empty)).data.error, 'session_empty');
  const live = await published(c);
  assert.equal((await c.patch(`/sessions/${live.id}`, { scenes: [] })).data.error, 'session_empty');
  assert.equal((await c.patch(`/sessions/${live.id}`, { title: '  ' })).data.error, 'title_required');
});

test('history: totals follow every change and lists leave out measurements', async () => {
  const { c } = await signUp();
  const run = (
    await c.post('/history', {
      programId: 'p',
      startTime: new Date().toISOString(),
      endTime: new Date().toISOString(),
      durationMs: 600_000,
      completeness: 100,
      totalScore: 50,
      metrics: [{ sceneId: 'one', success: true }],
      physiologicalData: [{ t: 1 }],
    })
  ).data;
  assert.equal((await c.get('/auth/me')).data.totalSessions, 1);

  const [listed] = (await c.get('/history')).data.items;
  assert.ok(!listed.physiologicalData?.length && !listed.metrics?.length);
  const full = (await c.get(`/history/${run.id}`)).data;
  assert.equal(full.physiologicalData.length, 1);
  assert.equal(full.metrics.length, 1);

  assert.notEqual((await (await signUp()).c.delete(`/history/${run.id}`)).status, 200);
  assert.equal((await c.delete(`/history/${run.id}`)).status, 200);
  assert.equal((await c.get('/auth/me')).data.totalSessions, 0);
});

test('public playlists hide drafts and private sessions from other people', async () => {
  const a = await signUp();
  const live = await published(a.c);
  const draft = (await a.c.post('/sessions', { title: 'Secret draft', scenes: [scene] })).data;
  const list = await a.c.post('/playlists', {
    title: 'L',
    visibility: 'public',
    sessions: [live.id, draft.id],
  });
  assert.equal(list.status, 201);
  const seen = async (c: any) => (await c.get(`/playlists/${list.data.id}?populate=1`)).data;
  assert.equal((await seen(a.c)).sessions.length, 2);
  for (const c of [app.client(), (await signUp()).c]) {
    const res = await seen(c);
    assert.deepEqual(res.sessions, [live.id]);
    assert.ok(!JSON.stringify(res).includes('Secret draft'));
  }
  assert.equal((await a.c.patch(`/playlists/${list.data.id}`, { title: '' })).data.error, 'title_required');
});
