const request = require('supertest');
const axios = require('axios');
const app = require('../src/app');
const db = require('../src/config/db');

jest.mock('axios');

const api = request(app);
const DATE = '2026-12-20';
const sync = () => api.post('/api/garmin/sync?days=3&tz=Europe/Prague');

const strength = (activityId, startTimeLocal) => ({
  activityId,
  activityName: 'Strength',
  activityType: { typeKey: 'strength_training' },
  startTimeLocal,
  duration: 3120,
  calories: 320,
  averageHR: 118,
  maxHR: 160,
  activeSets: 5,
});

let activities;
let fitFile;

/** A real activity file, as the watch writes it. */
const makeFit = async () => {
  const { Encoder, Profile } = await import('@garmin/fitsdk');
  const { FILE_ID, SET } = Profile.MesgNum;
  const id = (type, name) =>
    Number(
      Object.entries(Profile.types[type]).find(([, value]) => value === name)[0]
    );
  const set = (category, exercise, values) => ({
    timestamp: new Date(),
    startTime: new Date(),
    setType: 1,
    category: [id('exerciseCategory', category)],
    categorySubtype: [id(`${category}ExerciseName`, exercise)],
    duration: 40,
    ...values,
  });
  const encoder = new Encoder();
  encoder.onMesg(FILE_ID, {
    type: 'activity',
    manufacturer: 'garmin',
    product: 1,
    timeCreated: new Date(),
  });
  [
    set('benchPress', 'barbellBenchPress', { repetitions: 8, weight: 80 }),
    { ...set('benchPress', 'barbellBenchPress'), setType: 0 }, // rest
    set('benchPress', 'barbellBenchPress', { repetitions: 6, weight: 82.5 }),
    set('row', 'seatedCableRow', { repetitions: 10, weight: 60 }),
    set('pullUp', 'latPulldown', { repetitions: 12, weight: 55 }),
    set('plank', 'plank', { duration: 60 }),
  ].forEach((mesg) => encoder.onMesg(SET, mesg));
  return Buffer.from(encoder.close());
};

const answers = {
  '/usersummary-service/v2/dailysummaries': () => ({
    data: [
      {
        calendarDate: DATE,
        movement: {
          steps: { value: 6000, goal: 8000 },
          floorsAscended: { value: 9 },
        },
        intensityMinutes: { moderate: 20, vigorous: 15 },
        calories: { burnedTotal: 2500 },
        heartRate: { restingValue: 49 },
        stress: { avgLevel: -1 },
        bodyBattery: { maxValue: 88, minValue: 12 },
      },
    ],
  }),
  '/sleep-service/sleep/dailySleepSummariesByDate': () => [
    { calendarDate: null, sleepNeed: { calendarDate: '2026-12-19' } },
    {
      calendarDate: DATE,
      sleepTimeSeconds: 27000,
      sleepStartTimestampLocal: Date.parse('2026-12-19T23:10:00Z'),
      sleepEndTimestampLocal: Date.parse('2026-12-20T07:05:00Z'),
      deepSleepSeconds: 5400,
      remSleepSeconds: 6300,
      lightSleepSeconds: 15300,
      awakeSleepSeconds: 900,
      averageSpO2Value: 95,
      averageRespirationValue: 14.2,
      sleepScores: { overall: { value: 82 } },
    },
  ],
  '/hrv-service/hrv/daily/': () => ({
    hrvSummaries: [{ calendarDate: DATE, lastNightAvg: 61 }],
  }),
  '/weight-service/weight/range/': () => ({
    dailyWeightSummaries: [
      { summaryDate: DATE, latestWeight: { weight: 81250, bodyFat: 15.5 } },
    ],
  }),
  '/metrics-service/metrics/maxmet/daily/': () => [
    { generic: { calendarDate: DATE, vo2MaxPreciseValue: 48.3 } },
  ],
  '/activitylist-service/activities/search/activities': () => activities,
  '/download-service/files/activity/': () => fitFile,
  'https://connect.garmin.com/web-data/exercises/Exercises.json': () => ({
    categories: {
      PULL_UP: {
        exercises: {
          LAT_PULLDOWN: { primaryMuscles: ['LATS'], secondaryMuscles: ['ABS'] },
        },
      },
    },
  }),
};

const USER = 'test-user-id'; // the user every test request is logged in as
const connect = (garmin_key) =>
  api.patch('/api/user/settings').send({ garmin_key });
const storedKey = async () =>
  (await db.get('SELECT garmin_key FROM users WHERE id = ?', [USER]))
    .garmin_key;

beforeAll(async () => {
  await db.ready;
  await db.run(
    "INSERT INTO users (id, email, refresh_token) VALUES ('test-user-id', 'a@b.c', 'fit')"
  );
  fitFile = await makeFit();
  await db.run(`INSERT INTO exercises (id, name) VALUES
    ('bench', 'Barbell Bench Press - Medium Grip'),
    ('row', 'Seated Cable Rows'),
    ('plank', 'Plank')`);
});

beforeEach(async () => {
  activities = [];
  axios.post.mockResolvedValue({ data: { access_token: 'token' } });
  axios.get.mockImplementation(async (url) => {
    const path = url.replace('https://personal.connectapi.garmin.com', '');
    const [, answer] = Object.entries(answers).find(([p]) =>
      path.startsWith(p)
    );
    return { data: answer() };
  });
  await connect('my-key');
  axios.post.mockClear();
});

afterAll(() => new Promise((resolve) => db.close(resolve)));

test('each user syncs with their own key, which stays secret', async () => {
  const settings = (await api.get('/api/user/settings')).body;
  expect(settings).toEqual({
    mfp_username: '',
    google_fit_access: true,
    google_fit: true,
    google_fit_food: false,
    garmin: true,
    nutrition_profile: null,
  });
  expect(await storedKey()).not.toContain('my-key');

  expect((await sync()).status).toBe(200);
  expect(axios.post.mock.calls[0][2].headers.Authorization).toBe(
    'ApiKey my-key'
  );

  // Someone else's stored key is useless in this account
  const { seal } = require('../src/utils/secretBox');
  await db.run('UPDATE users SET garmin_key = ? WHERE id = ?', [
    seal('other-key', 'other-user'),
    USER,
  ]);
  const res = await sync();
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/Connect Garmin again/);
});

test('a refused key is explained and does not replace the good one', async () => {
  const before = await storedKey();
  axios.post.mockRejectedValue({ message: 'x', response: { status: 401 } });
  const saved = await connect('wrong-key');
  expect(saved.status).toBe(400);
  expect(saved.body.error).toMatch(/refused the API key/);
  expect(await storedKey()).toBe(before);

  const res = await sync();
  expect(res.status).toBe(502);
  expect(res.body.error).toMatch(/refused the API key/);
});

test('waits and tries again when Garmin limits requests', async () => {
  const { retryWaits } = require('../src/utils/garminClient');
  const waits = [...retryWaits];
  retryWaits.fill(1);
  try {
    const limited = (headers = {}) => ({
      message: 'x',
      response: { status: 429, headers },
    });
    axios.post
      .mockRejectedValueOnce(limited())
      .mockRejectedValueOnce(limited());
    expect((await connect('my-key')).status).toBe(200);
    expect(axios.post).toHaveBeenCalledTimes(3);

    // Gives up in the end, and at once when asked to wait for long
    axios.post.mockClear();
    axios.post.mockRejectedValue(limited());
    expect((await connect('my-key')).body.error).toMatch(/limiting requests/);
    expect(axios.post).toHaveBeenCalledTimes(waits.length + 1);
    axios.post.mockClear();
    axios.post.mockRejectedValue(limited({ 'retry-after': '3600' }));
    expect((await connect('my-key')).status).toBe(400);
    expect(axios.post).toHaveBeenCalledTimes(1);
  } finally {
    retryWaits.splice(0, waits.length, ...waits);
  }
});

test('sends every request through the proxy when there is one', async () => {
  axios.get.mockClear(); // forget what earlier tests sent
  const works = axios.get.getMockImplementation();
  axios.get.mockImplementation((url, options) => {
    const sent = new URL(url);
    return url.startsWith('https://web.app/')
      ? works(sent.searchParams.get('path'), options)
      : works(url, options);
  });
  process.env.GARMIN_PROXY_URL = 'https://web.app/api/garmin-proxy';
  try {
    expect((await sync()).body.failed).toEqual([]);
  } finally {
    delete process.env.GARMIN_PROXY_URL;
  }
  const urls = [...axios.post.mock.calls, ...axios.get.mock.calls].map(
    ([url]) => url
  );
  expect(urls.filter((u) => u.includes('personal.connectapi'))).toEqual([]);
  expect(decodeURIComponent(urls.join())).toMatch(
    /dailysummaries\?startDate=\d{4}-\d\d-\d\d&endDate=/
  );
});

test('sources can be turned off one by one', async () => {
  const change = async (body) =>
    (await api.patch('/api/user/settings').send(body)).body;
  await change({ mfp_username: ' eater ' });
  expect(await change({ google_fit: false })).toEqual({
    mfp_username: 'eater',
    google_fit_access: true,
    google_fit: false,
    google_fit_food: false,
    garmin: true,
    nutrition_profile: null,
  });
  expect(await change({ garmin_key: '', mfp_username: '' })).toEqual({
    mfp_username: '',
    google_fit_access: true,
    google_fit: false,
    google_fit_food: false,
    garmin: false,
    nutrition_profile: null,
  });

  await db.run('UPDATE users SET refresh_token = NULL');
  expect(await change({ google_fit: true })).toMatchObject({
    google_fit_access: false,
    google_fit: false,
  });
  const res = await sync();
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/Connect Garmin first/);
});

test('daily data fills sleep, activity and measurements', async () => {
  const res = await sync();
  expect(res.body).toMatchObject({ workouts: 0, failed: [] });

  expect((await api.get('/api/sleep')).body).toEqual([
    expect.objectContaining({
      date: DATE,
      bedtime: '23:10',
      wake_time: '07:05',
      rhr: 49,
      hrv: 61,
      sleep_score: 82,
      recovery_index: 88,
      deep_sleep_minutes: 90,
      rem_sleep_minutes: 105,
      light_minutes: 255,
      awake_minutes: 15,
      restorative_sleep_percentage: 43,
      spo2: 95,
      respiration: 14.2,
    }),
  ]);
  expect((await api.get('/api/activity')).body).toEqual([
    expect.objectContaining({
      steps: 6000,
      active_minutes: 35,
      movement_index: 75,
      calories: 2500,
      floors: 9,
      stress: null,
      body_battery_low: 12,
    }),
  ]);
  expect((await api.get('/api/measurements')).body).toEqual([
    expect.objectContaining({
      bodyweight: 81.3,
      body_fat: 15.5,
      vo2_max: 48.3,
    }),
  ]);
});

test('workouts are imported once, with their sets, into the right plan day', async () => {
  await api.post('/api/workouts/plans').send({
    name: 'Plan',
    days: [
      { name: 'Legs', exercises: [{ exercise_id: 'plank' }] },
      {
        name: 'Push',
        exercises: [{ exercise_id: 'bench' }, { exercise_id: 'row' }],
      },
    ],
  });
  activities = [
    strength(2, `${DATE} 18:00:00`),
    {
      activityId: 1,
      activityName: 'Morning Run',
      activityType: { typeKey: 'running' },
      startTimeLocal: '2026-12-19 07:00:00',
      distance: 5000,
      duration: 1500,
    },
  ];

  const both = await Promise.all([sync(), sync()]);
  expect(both.map((r) => r.body.workouts).sort()).toEqual([0, 2]);

  const [gym, run] = (await api.get('/api/workouts/sessions')).body;
  expect(run).toMatchObject({
    day_name: 'Morning Run',
    notes: 'Garmin running · 5.00 km · 25 min',
    logs: [],
  });
  expect(gym).toMatchObject({ date: DATE, day_name: 'Push' });
  const sets = gym.logs.map((l) => [
    l.exercise_id,
    l.set_number,
    l.weight,
    l.reps,
    l.duration_seconds,
  ]);
  expect(sets).toEqual([
    ['bench', 1, 80, 8, null],
    ['bench', 2, 82.5, 6, null],
    ['garmin-lat-pulldown', 1, 55, 12, null],
    ['plank', 1, null, null, 60],
    ['row', 1, 60, 10, null],
  ]);
  expect(gym.logs[2]).toMatchObject({
    exercise_name: 'Lat Pulldown',
    primary_muscles: 'lats',
    secondary_muscles: 'abdominals',
  });
});

test('a workout already logged in the app is linked, not doubled', async () => {
  await api.post('/api/workouts/sessions').send({
    date: '2026-12-18',
    notes: 'felt strong',
    logs: [{ exercise_id: 'bench', set_number: 1, weight: 100, reps: 1 }],
  });
  activities = [strength(3, '2026-12-18 18:00:00')];
  await sync();

  const { body } = await api.get('/api/workouts/sessions');
  const day = body.filter((s) => s.date === '2026-12-18');
  expect(day).toHaveLength(1);
  expect(day[0].logs).toHaveLength(1);
  expect(day[0].notes).toMatch(
    /^felt strong\nGarmin strength training · 52 min/
  );

  // Saved last but older: the newest workout by date stays the last performance
  const last = await api.get(
    '/api/workouts/sessions/last-performance?exercise_ids=bench'
  );
  expect(last.body.bench.map((l) => l.weight)).toEqual([80, 82.5]);
});

test('an edited workout stays edited after the next sync', async () => {
  activities = [strength(4, '2026-12-17 18:00:00')];
  await sync();
  const find = async () =>
    (await api.get('/api/workouts/sessions')).body.filter(
      (s) => s.date === '2026-12-17'
    );
  const [{ id }] = await find();
  const edited = await api.put(`/api/workouts/sessions/${id}`).send({
    date: '2026-12-17',
    logs: [{ exercise_id: 'row', set_number: 1, weight: 70, reps: 9 }],
  });
  expect(edited.status).toBe(200);

  expect((await sync()).body.workouts).toBe(0);
  const after = await find();
  expect(after).toHaveLength(1);
  expect(after[0].logs).toMatchObject([
    { exercise_id: 'row', weight: 70, reps: 9 },
  ]);
});

test('one failing part does not stop the others', async () => {
  const works = axios.get.getMockImplementation();
  axios.get.mockImplementation((url) =>
    url.includes('/hrv-service/')
      ? Promise.reject(new Error('down'))
      : works(url)
  );
  const { body } = await sync();
  expect(body.failed).toEqual(['sleep']);
});
