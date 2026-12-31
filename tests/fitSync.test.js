const request = require('supertest');
const app = require('../src/app');
const db = require('../src/config/db');

// Mock googleapis
jest.mock('googleapis', () => {
  const mFitness = {
    users: {
      sessions: {
        list: jest.fn().mockResolvedValue({
          data: {
            session: [
              {
                startTimeMillis: '1698357600000', // 2023-10-26 22:00 UTC
                endTimeMillis: '1698386400000', // 2023-10-27 06:00 UTC
                activityType: 72,
              },
            ],
          },
        }),
      },
      dataSources: {
        datasets: {
          get: jest.fn().mockImplementation(({ dataSourceId }) => {
            if (dataSourceId.includes('sleep.segment')) {
              return Promise.resolve({
                data: {
                  point: [
                    {
                      startTimeNanos: '1698357600000000000',
                      endTimeNanos: '1698361200000000000',
                      value: [{ intVal: 5 }], // Deep sleep (1 hour)
                    },
                    {
                      startTimeNanos: '1698361200000000000',
                      endTimeNanos: '1698364800000000000',
                      value: [{ intVal: 6 }], // REM sleep (1 hour)
                    },
                  ],
                },
              });
            } else if (dataSourceId.includes('resting_heart_rate')) {
              return Promise.resolve({
                data: {
                  point: [
                    {
                      startTimeNanos: '1698386400000000000', // Match session end time (wake date)
                      value: [{ fpVal: 52.0 }],
                    },
                  ],
                },
              });
            }
            return Promise.resolve({ data: { point: [] } });
          }),
        },
      },
    },
  };

  const mAuth = {
    OAuth2: jest.fn().mockImplementation(() => ({
      setCredentials: jest.fn(),
      generateAuthUrl: jest.fn(),
      getToken: jest.fn(),
      on: jest.fn(),
      refreshToken: jest.fn().mockResolvedValue({
        tokens: {
          access_token: 'new-access-token',
          expiry_date: Date.now() + 3600000,
        },
      }),
    })),
  };

  return {
    google: {
      fitness: jest.fn(() => mFitness),
      auth: mAuth,
    },
  };
});

describe('Google Fit Sync API', () => {
  beforeAll(() => db.ready);

  beforeEach(async () => {
    await db.run('DELETE FROM sleep');
    await db.run('DELETE FROM users');
    await db.run(
      `INSERT INTO users (id, email, access_token, refresh_token, expiry_date) 
         VALUES (?, ?, ?, ?, ?)`,
      [
        'test-user-id',
        'test@example.com',
        'mock-access-token',
        'mock-refresh-token',
        Date.now() + 3600000,
      ]
    );
  });

  test('POST /api/fit/sync-sleep should sync sleep data from Google Fit', async () => {
    const response = await request(app)
      .post('/api/fit/sync-sleep')
      .query({ days: 1, tz: 'UTC' });

    expect(response.status).toBe(200);
    expect(response.body.synced).toBe(1);

    const sleepData = await db.all('SELECT * FROM sleep WHERE user_id = ?', [
      'test-user-id',
    ]);

    expect(sleepData.length).toBe(1);
    expect(sleepData[0].date).toBe('2023-10-27');
    expect(sleepData[0].bedtime).toBe('22:00');
    expect(sleepData[0].wake_time).toBe('06:00');
    expect(sleepData[0].rhr).toBe(52);
    expect(sleepData[0].deep_sleep_minutes).toBe(60);
    expect(sleepData[0].rem_sleep_minutes).toBe(60);
  });
});

describe('Google Fit food', () => {
  const { google } = require('googleapis');
  const getDataset = google.fitness().users.dataSources.datasets.get;
  const FITIA =
    'raw:com.google.nutrition:com.nutrition.technologies.Fitia:health_platform';
  const day = (ago) =>
    new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
  const point = (date, time, type, amounts, origin = FITIA, item) => ({
    startTimeNanos: `${Date.parse(`${date}T${time}Z`)}000000`,
    originDataSourceId: origin,
    value: [
      {
        mapVal: Object.entries(amounts).map(([key, fpVal]) => ({
          key,
          value: { fpVal },
        })),
      },
      { mapVal: [], intVal: type },
      { mapVal: [], ...(item && { stringVal: item }) },
    ],
  });
  const sync = (points, days = 7) => {
    getDataset.mockResolvedValueOnce({ data: { point: points } });
    return request(app).post('/api/fit/sync-food').query({ days, tz: 'UTC' });
  };
  const meals = () =>
    db.all(
      'SELECT date, meal_name, food_name, energy_value, protein FROM nutrition_meals ORDER BY date, meal_name, food_name'
    );

  beforeEach(async () => {
    getDataset.mockClear();
    await db.run('DELETE FROM nutrition_meals');
    await db.run('DELETE FROM nutrition_diaries');
    await db.run('UPDATE users SET google_fit_food = 1');
  });

  test('saves the meals with the right names and day totals', async () => {
    const res = await sync([
      point(day(1), '10:29:59.999', 4, { calories: 395.75, protein: 43.582 }),
      point(day(1), '12:59:59.999', 2, { calories: 817.2655, protein: 68.8 }),
      point(day(1), '19:16:22.291', 3, { calories: 0, protein: 0 }),
      point(
        day(2),
        '08:00:00',
        2,
        { calories: 300 },
        'raw:com.google.nutrition:com.other.app:diary',
        'Porridge'
      ),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe(
      `Synced 3 meals from Google Fit, the last one from ${day(1)}`
    );
    expect(await meals()).toMatchObject([
      { date: day(2), meal_name: 'Breakfast', food_name: 'Porridge' },
      {
        meal_name: 'Lunch',
        food_name: 'Meal from Fitia',
        energy_value: 817.27,
      },
      { meal_name: 'Snacks', energy_value: 395.75, protein: 43.58 },
    ]);
    const total = await db.get(
      'SELECT calories FROM nutrition_diaries WHERE date = ?',
      [day(1)]
    );
    expect(total.calories).toBeCloseTo(1213.02);
  });

  test('follows changes, and keeps other days and own entries', async () => {
    await sync([
      point(day(1), '12:00:00', 2, { calories: 500 }),
      point(day(1), '18:00:00', 3, { calories: 700 }),
      point(day(3), '12:00:00', 2, { calories: 600 }),
    ]);
    await db.run(
      "INSERT INTO nutrition_meals (user_id, date, meal_name, food_name, energy_value) VALUES ('test-user-id', ?, 'Snacks', 'Apple', 80)",
      [day(1)]
    );
    await sync([point(day(1), '12:05:00', 2, { calories: 550 })]);

    expect((await meals()).map((m) => [m.date, m.energy_value])).toEqual([
      [day(3), 600],
      [day(1), 550],
      [day(1), 80],
    ]);
    // An empty answer removes nothing
    expect((await sync([])).body.message).toMatch(/has no meals/);
    expect(await meals()).toHaveLength(3);
  });

  test('ignores the first day, of which only a part is read', async () => {
    await sync([point(day(7), '23:59:59', 3, { calories: 700 })]);
    expect(await meals()).toEqual([]);
  });

  test('explains what is missing', async () => {
    getDataset.mockRejectedValueOnce(
      new Error('Request had insufficient authentication scopes.')
    );
    const denied = await request(app).post('/api/fit/sync-food');
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/connect Google Fit again/);

    await db.run('UPDATE users SET google_fit_food = 0');
    const off = await request(app).post('/api/fit/sync-food');
    expect(off.status).toBe(400);
    expect(getDataset).toHaveBeenCalledTimes(1);
  });
});
