import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
async function signUp() {
  const c = app.client();
  const username = `user${++n}`;
  const email = `${username}@example.test`;
  const res = await c.post('/auth/register', { username, password: 'password-1', email });
  assert.equal(res.status, 201);
  return { c, username, email, id: res.data.id as string };
}
async function signUpVerified() {
  const u = await signUp();
  const doc = await app.User.findById(u.id);
  const res = await app.client().post('/auth/verify-email', { token: doc!.emailVerificationToken });
  assert.equal(res.status, 200);
  return u;
}
async function requestReset(username: string) {
  await app.client().post('/auth/password/forgot', { username });
  return (await app.User.findOne({ username }))!.passwordResetToken;
}
function putFile(userId: string, name: string, type = 'image/png') {
  const key = `u/${userId}/${name}`;
  app.objects.set(key, { type, body: Buffer.from(name) });
  return key;
}
const scene = { id: 'one', type: 'scene', config: {} };
const publish = (c: any, s: any) =>
  c.post(`/sessions/${s.id}/publish`, { updatedAt: s.updatedAt, visibility: s.visibility });

test('operator objects are not accepted as emailed tokens', async () => {
  const victim = await signUpVerified();
  assert.ok(await requestReset(victim.username));
  for (const token of [{ $ne: null }, { $gt: '' }, ['x'], 'short']) {
    const reset = await app.client().post('/auth/password/reset', { token, password: 'attacker-1' });
    assert.equal(reset.status, 400);
  }
  await signUp(); // leaves an outstanding verification token to match
  assert.equal((await app.client().post('/auth/verify-email', { token: { $ne: null } })).status, 400);
  const login = await app.client().post('/auth/login', { username: victim.username, password: 'password-1' });
  assert.equal(login.status, 200);
});

test('01: many people and devices stay signed in independently', async () => {
  const people = await Promise.all([signUp(), signUp(), signUp()]);
  for (const p of people) assert.equal((await p.c.get('/auth/me')).data.id, p.id);

  const [a] = people;
  const second = app.client();
  assert.equal((await second.post('/auth/login', { username: a!.username, password: 'password-1' })).status, 200);
  const authored = await a!.c.post('/sessions', { scenes: [scene], title: 'Mine' });
  await a!.c.post('/auth/logout');
  assert.equal((await a!.c.get('/auth/me')).status, 401);
  assert.equal((await second.get('/auth/me')).status, 200);
  assert.equal((await second.get(`/sessions/${authored.data.id}`)).status, 200);
  assert.equal(await app.mongoose.connection.collection('sessions').countDocuments({ owner: null }), 0);
});

test('03: publish releases only the named revision and audience', async () => {
  const { c } = await signUp();
  const draft = (await c.post('/sessions', { scenes: [scene], title: 'Draft', visibility: 'public' })).data;
  assert.equal((await c.post(`/sessions/${draft.id}/publish`)).status, 400);
  assert.equal((await publish(c, { ...draft, visibility: 'private' })).status, 409);

  const saved = (await c.patch(`/sessions/${draft.id}`, { visibility: 'private' })).data;
  assert.equal((await publish(c, draft)).status, 409);
  assert.equal((await c.get(`/sessions/${draft.id}`)).data.status, 'draft');

  const live = await publish(c, saved);
  assert.equal(live.data.status, 'published');
  assert.equal(live.data.visibility, 'private');
  assert.equal((await app.client().get(`/sessions/${draft.id}`)).status, 403);
  assert.equal((await publish((await signUp()).c, live.data)).status, 403);
});

test('04: same titles never open the wrong session', async () => {
  const a = await signUp();
  const b = await signUp();
  const guest = app.client();
  const make = async (u: typeof a) =>
    (await u.c.post('/sessions', { scenes: [scene], title: 'Hello-world1', visibility: 'public' })).data; // 12-char slug
  const sa = await make(a);
  const sb = await make(b);
  assert.equal(sa.slug, sb.slug);
  assert.equal(sa.slug.length, 12);

  assert.equal((await b.c.get(`/sessions/${sb.slug}`)).data.id, sb.id);
  assert.equal((await guest.get(`/sessions/${sb.slug}`)).status, 404);
  await publish(a.c, sa);
  assert.equal((await guest.get(`/sessions/${sa.slug}`)).data.id, sa.id);
  assert.equal((await b.c.get(`/sessions/${sb.slug}`)).status, 409);
  await publish(b.c, sb);
  assert.equal((await guest.get(`/sessions/${sa.slug}`)).data.error, 'ambiguous_link');
  assert.equal((await guest.get(`/sessions/${sa.id}`)).data.id, sa.id);
  assert.equal((await guest.get(`/sessions/${sb.id}`)).data.id, sb.id);

  await app.Session.deleteOne({ _id: sa.id });
  assert.equal((await guest.get(`/sessions/${sa.slug}`)).data.id, sb.id);

  const hex = (await a.c.post('/sessions', { scenes: [scene], title: 'abcdefabcdefabcdefabcdef' })).data;
  assert.equal((await a.c.get(`/sessions/${hex.slug}`)).data.id, hex.id);
});

test('05: files follow the session that uses them', async () => {
  const a = await signUp();
  const b = await signUp();
  const guest = app.client();
  const file = (c: any, key: string) => c.get(`/assets/file/${key}`).then((r: any) => r.status);
  const music = putFile(a.id, 'music.mp3', 'audio/mpeg');
  const cover = putFile(a.id, 'cover.png');
  const discarded = putFile(a.id, 'discarded.png');
  const all = [music, cover, discarded];

  const s = (
    await a.c.post('/sessions', {
      scenes: [scene],
      title: 'Files',
      visibility: 'public',
      audio: { musicTrack: music },
      coverAssetId: 'cover',
      assets: [
        { id: 'cover', kind: 'image', key: cover },
        { id: 'old', kind: 'image', key: discarded },
      ],
    })
  ).data;
  for (const key of all) {
    assert.equal(await file(a.c, key), 200);
    assert.equal(await file(b.c, key), 404);
    assert.equal(await file(guest, key), 404);
  }

  await publish(a.c, s);
  assert.deepEqual(await Promise.all(all.map((k) => file(guest, k))), [200, 200, 404]);
  assert.deepEqual((await guest.get(`/sessions/${s.id}`)).data.assets.map((x: any) => x.id), ['cover']);
  const listed = (await guest.get(`/sessions?owner=${a.id}`)).data.items[0];
  assert.deepEqual(listed.assets.map((x: any) => x.id), ['cover']);
  assert.equal((await a.c.get(`/sessions/${s.id}`)).data.assets.length, 2);

  // Naming someone else's file in your own public session does not expose it.
  const thief = (
    await b.c.post('/sessions', { scenes: [scene], title: 'x', visibility: 'public', audio: { musicTrack: discarded } })
  ).data;
  await publish(b.c, thief);
  assert.equal(await file(guest, discarded), 404);

  await a.c.post(`/sessions/${s.id}/unpublish`);
  assert.equal(await file(guest, music), 404);

  await app.Asset.create({ owner: a.id, kind: 'image', key: discarded, isSystem: true });
  assert.equal(await file(guest, discarded), 200);
});

test('05: files stored before per-user paths follow their owner', async () => {
  const [a, b] = [await signUp(), await signUp()];
  const guest = app.client();
  const key = 'sessions/old_program/audio/fx/line.mp3';
  app.objects.set(key, { type: 'audio/mpeg', body: Buffer.from('line') });
  const read = (c: any) => c.get(`/assets/file/${key}`).then((r: any) => r.status);
  const useIn = async (who: typeof a, title: string) => {
    const s = (await who.c.post('/sessions', { scenes: [scene], title, visibility: 'public', audio: { musicTrack: key }, assets: [{ kind: 'music', key }] })).data;
    assert.equal((await publish(who.c, s)).status, 200);
    return s;
  };

  assert.equal(await read(a.c), 404); // no record, so nobody's
  await app.Asset.create({ owner: a.id, kind: 'music', key });
  assert.equal(await read(a.c), 200);
  assert.equal(await read(guest), 404);

  // Someone else can neither claim it nor expose it through their own session.
  assert.equal((await b.c.post('/assets', { kind: 'music', key })).status, 403);
  await useIn(b, 'Theirs');
  assert.equal(await read(b.c), 404);
  assert.equal(await read(guest), 404);

  const mine = await useIn(a, 'Mine');
  assert.equal(await read(guest), 200);
  assert.equal((await a.c.post(`/sessions/${mine.id}/unpublish`)).status, 200);
  assert.equal(await read(guest), 404);
});

test('10: visitors can play the saved narration of public sessions only', async () => {
  const [a, b] = [await signUp(), await signUp()];
  const guest = app.client();
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  const record = async (text: string, name: string) => {
    const key = putFile(a.id, name, 'audio/mpeg');
    await app.Asset.create({ owner: a.id, kind: 'voice', key, meta: { voiceHash: sha(text), text } });
    return key;
  };
  const spoken = await record('Breathe in. And out.', 'spoken.mp3');
  const cut = await record('A line that was cut.', 'cut.mp3');
  const find = (c: any, text: string, session?: string) =>
    c.get(`/assets/voice/${sha(text)}${session ? `?session=${session}` : ''}`);
  const file = (c: any, key: string) => c.get(`/assets/file/${key}`).then((r: any) => r.status);

  const s = (
    await a.c.post('/sessions', {
      scenes: [scene],
      title: 'Narrated',
      visibility: 'public',
      scenes: [{ id: '1', type: 'scene', config: { voice: ['Breathe in.', 'And out.'] } }],
    })
  ).data;
  const line = 'Breathe in. And out.';
  assert.equal((await find(guest, line, s.id)).status, 404); // still a draft
  assert.equal(await file(guest, spoken), 404);

  await publish(a.c, s);
  for (const c of [guest, b.c]) {
    assert.deepEqual((await find(c, line, s.id)).data, { key: spoken });
    assert.equal(await file(c, spoken), 200);
    assert.equal((await find(c, 'A line that was cut.', s.id)).status, 404);
    assert.equal(await file(c, cut), 404);
  }
  assert.equal((await find(guest, line)).status, 401);
  assert.equal((await find(guest, line, 'default')).status, 404);
  assert.equal((await find(a.c, 'A line that was cut.')).data.key, cut);

  // Speaking the same words doesn't open up someone else's recording.
  const copy = (
    await b.c.post('/sessions', {
      scenes: [scene],
      title: 'Copy',
      visibility: 'public',
      scenes: [{ id: '1', type: 'scene', config: { voice: 'A line that was cut.' } }],
    })
  ).data;
  await publish(b.c, copy);
  assert.equal((await find(guest, 'A line that was cut.', copy.id)).status, 404);
  assert.equal(await file(guest, cut), 404);

  await a.c.post(`/sessions/${s.id}/unpublish`);
  assert.equal((await find(guest, line, s.id)).status, 404);
  assert.equal(await file(guest, spoken), 404);
});

test('05: registration and avatars require your own uploaded image', async () => {
  const a = await signUp();
  const b = await signUp();
  const secret = putFile(a.id, 'secret.png');
  const reg = (c: any, kind: string, key: string) => c.post('/assets', { kind, key, contentType: 'image/png' });

  assert.equal((await reg(b.c, 'profile-image', secret)).status, 403);
  assert.equal((await reg(a.c, 'image', `u/${a.id}/never-uploaded.png`)).data.error, 'upload_not_found');
  const audio = putFile(a.id, 'actually-audio.png', 'audio/mpeg');
  assert.equal((await reg(a.c, 'image', audio)).data.error, 'invalid_content_type');

  assert.equal((await reg(a.c, 'image', secret)).status, 201);
  assert.equal((await a.c.patch('/users/me', { avatarAssetKey: secret })).status, 400);
  const face = putFile(a.id, 'face.png');
  assert.equal((await reg(a.c, 'profile-image', face)).status, 201);
  assert.equal((await a.c.patch('/users/me', { avatarAssetKey: face })).status, 200);
  assert.equal((await app.client().get(`/users/${a.username}/avatar`)).status, 200);

  // A borrowed avatar saved before this rule existed is not served.
  await app.User.updateOne({ _id: b.id }, { avatarAssetKey: secret });
  assert.equal((await app.client().get(`/users/${b.username}/avatar`)).status, 404);
});

test('06: a password change voids reset links and other logins', async () => {
  const u = await signUpVerified();
  const other = app.client();
  await other.post('/auth/login', { username: u.username, password: 'password-1' });
  const token = await requestReset(u.username);
  assert.ok(token);

  const change = await u.c.post('/users/me/password', { currentPassword: 'password-1', newPassword: 'password-2' });
  assert.equal(change.status, 200);
  assert.equal((await u.c.get('/auth/me')).status, 200);
  assert.equal((await other.get('/auth/me')).status, 401);
  const reset = () => app.client().post('/auth/password/reset', { token, password: 'password-3' });
  assert.equal((await reset()).status, 400);

  // Reset mail in flight across a password change: the late write must miss.
  const { atAuthVersion, replacePassword } = await import('../src/models/User.js');
  const stale = (await app.User.findById(u.id))!;
  await u.c.post('/users/me/password', { currentPassword: 'password-2', newPassword: 'password-4' });
  assert.equal((await app.User.updateOne(atAuthVersion(stale), { passwordResetToken: token })).matchedCount, 0);
  assert.equal(await replacePassword(stale, 'password-5'), null);

  const fresh = await requestReset(u.username);
  assert.equal((await app.client().post('/auth/password/reset', { token: fresh, password: 'password-6' })).status, 200);
  assert.equal((await u.c.get('/auth/me')).status, 401);
  assert.equal((await app.client().post('/auth/password/reset', { token: fresh, password: 'password-7' })).status, 400);
  assert.equal((await app.client().post('/auth/login', { username: u.username, password: 'password-6' })).status, 200);
});

test('06: accounts from before authVersion existed still work', async () => {
  const u = await signUpVerified();
  await app.User.collection.updateOne({ username: u.username }, { $unset: { authVersion: '' } });
  assert.equal((await u.c.get('/auth/me')).status, 200);
  const token = await requestReset(u.username);
  assert.equal((await app.client().post('/auth/password/reset', { token, password: 'password-2' })).status, 200);
  assert.equal((await u.c.get('/auth/me')).status, 401);
});

test('06: links die with the address they were sent to', async () => {
  const unverified = await signUp();
  assert.equal(await requestReset(unverified.username), null);
  const doc = (await app.User.findById(unverified.id))!;
  await app.User.updateOne({ _id: doc._id }, { emailVerificationExpiresAt: new Date(0) });
  const verify = (token: unknown) => app.client().post('/auth/verify-email', { token });
  assert.equal((await verify(doc.emailVerificationToken)).status, 400);

  const u = await signUpVerified();
  const pending = async (email: string) => {
    assert.equal((await u.c.post('/users/me/email', { email })).status, 200);
    return (await app.User.findById(u.id))!.pendingEmailToken;
  };
  const first = await pending('first@example.test');
  const second = await pending('second@example.test');
  const reset = await requestReset(u.username);
  assert.equal((await verify(first)).status, 400);
  assert.equal((await verify(second)).data.email, 'second@example.test');
  assert.equal((await app.client().post('/auth/password/reset', { token: reset, password: 'password-9' })).status, 400);

  const contested = await pending('contested@example.test');
  await app.client().post('/auth/register', { username: 'claimer', password: 'password-1', email: 'contested@example.test' });
  assert.equal((await verify(contested)).status, 409);
});
