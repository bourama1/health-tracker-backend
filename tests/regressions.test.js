const request = require('supertest');
const app = require('../src/app');
const db = require('../src/config/db');

const api = request(app);
const DATE = '2026-01-01';
const quest = { title: 'q', rewards: [{ stat_name: 'strength', bonus: 1 }] };

beforeAll(async () => {
  await db.ready;
  await db.run("INSERT INTO exercises (id, name) VALUES ('squat', 'Squat')");
});
afterAll(() => new Promise((resolve) => db.close(resolve)));

test('a quest works without a Stat Builder profile and pays out once', async () => {
  const { id } = (await api.post('/api/todo/tasks').send(quest)).body;
  const complete = () => api.post(`/api/todo/tasks/${id}/complete`);

  const taps = await Promise.all([complete(), complete()]);
  expect(taps.map((r) => r.status).sort()).toEqual([200, 400]);
  expect(taps.find((r) => r.status === 200).body).toMatchObject({
    xpGained: 5,
    leveledUp: false,
    profile: { total_xp: 5 },
  });

  const undo = await api.post(`/api/todo/tasks/${id}/uncomplete`);
  expect(undo.body.profile.total_xp).toBe(0);
  expect(undo.body.stats.find((s) => s.stat_name === 'strength').value).toBe(1);
});

test("a quest is marked done on the user's own date", async () => {
  const { id } = (await api.post('/api/todo/tasks').send(quest)).body;
  const done = await api.post(
    `/api/todo/tasks/${id}/complete?today=2026-03-05`
  );
  expect(done.body.task.completed_date).toBe('2026-03-05');
});

test('workouts saved at the same moment are all kept', async () => {
  const save = () =>
    api.post('/api/workouts/sessions').send({
      date: DATE,
      logs: [1, 2, 3].map((n) => ({
        exercise_id: 'squat',
        set_number: n,
        weight: 50,
        reps: 5,
      })),
    });
  const saves = await Promise.all([save(), save(), save()]);
  expect(saves.map((r) => r.status)).toEqual([200, 200, 200]);

  const { body } = await api.get('/api/workouts/sessions');
  expect(body.map((s) => s.logs.length)).toEqual([3, 3, 3]);
});

test('a failed transaction does not undo writes from other requests', async () => {
  const failing = db.transaction(async (tx) => {
    await tx.run("INSERT INTO exercises (id, name) VALUES ('lost', 'Lost')");
    await new Promise((resolve) => setTimeout(resolve, 20));
    throw new Error('boom');
  });
  const other = db.run("INSERT INTO exercises (id, name) VALUES ('kept', 'K')");
  await expect(failing).rejects.toThrow('boom');
  await other;
  const rows = await db.all(
    "SELECT id FROM exercises WHERE id IN ('lost', 'kept')"
  );
  expect(rows).toEqual([{ id: 'kept' }]);
});

test('check-in fields that are not sent keep their value', async () => {
  const save = (data) =>
    api.post('/api/mental-health/checkin').send({ date: DATE, ...data });
  await save({ mood: 1, energy: '', prompt1: 'long text' });
  await save({ mood: 0 });

  let { body } = await api.get(`/api/mental-health/checkin/${DATE}`);
  expect(body.mental).toMatchObject({ mood: 0, energy: null });
  expect(body.journal.prompt1).toBe('long text');

  await save({ prompt1: '' });
  ({ body } = await api.get(`/api/mental-health/checkin/${DATE}`));
  expect(body.journal.prompt1).toBe('');
});

test('editing sleep keeps fields that are not sent and stores blanks as null', async () => {
  await api
    .post('/api/sleep')
    .send({ date: DATE, recovery_index: 80, hrv: 60 });
  await api.post('/api/sleep').send({ date: DATE, bedtime: '22:00', hrv: '' });
  const { body } = await api.get('/api/sleep');
  expect(body[0]).toMatchObject({
    recovery_index: 80,
    bedtime: '22:00',
    hrv: null,
  });
});

test('streaks count the date the user is on', async () => {
  const { id } = (
    await api
      .post('/api/stat-builder/skills')
      .send({ stat_name: 'wisdom', name: 'read' })
  ).body;
  for (const date of ['2026-03-28', '2026-03-29', '2026-03-30']) {
    await api.post('/api/stat-builder/log').send({ skill_id: id, date });
  }
  const { body } = await api.get('/api/stat-builder/data?today=2026-03-30');
  expect(body.skills[0]).toMatchObject({
    current_streak: 3,
    longest_streak: 3,
  });
});

test('search ignores case, blank plan fields and decimal metrics are accepted', async () => {
  const found = await api.get('/api/workouts/exercises?search=SQUAT');
  expect(found.body.map((e) => e.id)).toContain('squat');

  const exercises = [{ exercise_id: 'squat', sets: '', reps: '' }];
  const plan = await api
    .post('/api/workouts/plans')
    .send({ name: 'Blank', days: [{ name: 'D', exercises }] });
  expect(plan.status).toBe(200);
  await api.delete(`/api/workouts/plans/${plan.body.id}`);

  const sleep = { date: '2026-03-01', rhr: 51.5, recovery_index: 80.5 };
  expect((await api.post('/api/sleep').send(sleep)).status).toBe(200);
  await db.run("DELETE FROM sleep WHERE date = '2026-03-01'");
});

test('only the owner can change an exercise', async () => {
  const mine = (
    await api.post('/api/workouts/exercises').send({ name: 'Mine' })
  ).body;
  expect(mine.is_mine).toBe(true);
  expect(mine).not.toHaveProperty('user_id');

  await db.run(
    "INSERT INTO exercises (id, name, user_id) VALUES ('custom-x', 'X', 'other')"
  );
  for (const id of ['squat', 'custom-x']) {
    const url = `/api/workouts/exercises/${id}`;
    expect((await api.get(url)).body.is_mine).toBe(false);
    expect((await api.put(url).send({ name: 'hacked' })).status).toBe(403);
    expect((await api.delete(url)).status).toBe(403);
  }

  const url = `/api/workouts/exercises/${mine.id}`;
  expect((await api.put(url).send({ name: 'Better' })).body.name).toBe(
    'Better'
  );
  expect((await api.delete(url)).status).toBe(200);
});

test('deleting a plan removes its days but keeps logged workouts', async () => {
  const days = [{ name: 'Leg day', exercises: [{ exercise_id: 'squat' }] }];
  const { id } = (
    await api.post('/api/workouts/plans').send({ name: 'P', days })
  ).body;
  const day = await db.get('SELECT id FROM workout_days WHERE plan_id = ?', [
    id,
  ]);
  await api
    .post('/api/workouts/sessions')
    .send({ day_id: day.id, date: '2026-02-01', logs: [] });

  expect((await api.delete(`/api/workouts/plans/${id}`)).status).toBe(200);
  expect(await db.all('SELECT * FROM workout_days')).toEqual([]);
  expect(await db.all('SELECT * FROM workout_day_exercises')).toEqual([]);
  const { body } = await api.get('/api/workouts/sessions');
  expect(body[0]).toMatchObject({ date: '2026-02-01', day_name: 'Leg day' });
});

test('editing a workout corrects its sets and the records after it', async () => {
  await db.run(
    "INSERT INTO exercises (id, name) VALUES ('press', 'Press'), ('curl', 'Curl')"
  );
  const save = async (date, weight) =>
    (
      await api.post('/api/workouts/sessions').send({
        date,
        logs: [{ exercise_id: 'press', set_number: 1, weight, reps: 5 }],
      })
    ).body.id;
  const typo = await save('2026-03-01', 500);
  await save('2026-03-08', 55);
  const records = async () =>
    (
      await db.all(
        "SELECT weight FROM workout_session_logs WHERE is_pr = 1 AND exercise_id = 'press' ORDER BY id"
      )
    ).map((r) => r.weight);
  expect(await records()).toEqual([500]);

  const edit = (id, body) =>
    api
      .put(`/api/workouts/sessions/${id}`)
      .send({ date: '2026-03-01', ...body });
  const press = { exercise_id: 'press', set_number: 1, weight: 50, reps: 5 };
  const curl = { exercise_id: 'curl', set_number: 1, weight: 15, reps: 12 };
  expect(
    (await edit(typo, { name: 'Push', notes: 'ok', logs: [press, curl] }))
      .status
  ).toBe(200);
  expect((await records()).sort()).toEqual([50, 55]);

  // The exercise is gone from the workout: the next one still is a record
  await edit(typo, { logs: [curl] });
  expect(await records()).toEqual([55]);

  // Nothing is lost when the request is wrong
  expect((await edit(typo, {})).status).toBe(400);
  expect((await edit(typo, { date: 'x', logs: [] })).status).toBe(400);
  expect(
    (await edit(typo, { logs: [{ ...press, exercise_id: 'no' }] })).status
  ).toBe(400);
  const { lastID: other } = await db.run(
    "INSERT INTO workout_sessions (user_id, date) VALUES ('someone-else', '2026-03-01')"
  );
  expect((await edit(other, { logs: [press] })).status).toBe(404);
  const { body } = await api.get('/api/workouts/sessions');
  expect(body.find((s) => s.id === typo).logs).toMatchObject([curl]);
});

test('photos are not uploaded without a login', () => {
  const [login, upload] = require('../src/routes/photoRoutes').stack[0].route
    .stack;
  const next = jest.fn();
  const res = { status: jest.fn(() => res), json: jest.fn() };
  login.handle({ session: {} }, res, next);
  expect(res.status).toHaveBeenCalledWith(401);
  expect(next).not.toHaveBeenCalled();
  expect(upload.handle).toBe(
    require('../src/controllers/photoController').uploadMiddleware
  );
});
