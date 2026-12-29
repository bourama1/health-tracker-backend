const request = require('supertest');
const app = require('../src/app');
const db = require('../src/config/db');

const api = request(app);
const save = (nutrition_profile) =>
  api.patch('/api/user/settings').send({ nutrition_profile });
const saved = async () =>
  (await api.get('/api/user/settings')).body.nutrition_profile;

const profile = {
  sex: 'male',
  birth_year: 1990,
  height_cm: 180,
  activity: 1.55,
  goal_kg_week: -0.5,
  protein_per_kg: 2,
  fat_share: 60,
};

beforeAll(async () => {
  await db.ready;
  await db.run(
    "INSERT INTO users (id, email) VALUES ('test-user-id', 'a@b.c'), ('other', 'o@b.c')"
  );
});

afterAll(() => new Promise((resolve) => db.close(resolve)));

test('saves the profile for this user only and can clear it', async () => {
  expect(await saved()).toBeNull();
  const res = await save({ ...profile, extra: 'x' });
  expect(res.status).toBe(200);
  expect(res.body.nutrition_profile).toEqual(profile);
  expect(await saved()).toEqual(profile);
  const other = await db.get(
    "SELECT nutrition_profile FROM users WHERE id = 'other'"
  );
  expect(other.nutrition_profile).toBeNull();
  await save(null);
  expect(await saved()).toBeNull();
});

test('refuses values it cannot calculate with', async () => {
  await save(profile);
  const year = new Date().getFullYear();
  for (const wrong of [
    { sex: 'x' },
    { birth_year: year - 17 },
    { height_cm: '180' },
    { height_cm: 18 },
    { activity: 3 },
    { goal_kg_week: -2 },
    { protein_per_kg: 20 },
    { fat_share: 101 },
  ]) {
    const res = await save({ ...profile, ...wrong });
    expect([wrong, res.status]).toEqual([wrong, 400]);
  }
  expect((await save('text')).status).toBe(400);
  expect(await saved()).toEqual(profile);
});
