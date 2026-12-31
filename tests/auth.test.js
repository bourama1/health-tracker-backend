const request = require('supertest');

const mockClient = {
  setCredentials: jest.fn(),
  generateAuthUrl: jest.fn(() => 'https://accounts.google.com/'),
  getToken: jest.fn(async () => ({ tokens: { access_token: 'secret' } })),
  getTokenInfo: jest.fn(),
};
jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: jest.fn(() => mockClient) },
    oauth2: () => ({
      userinfo: { get: async () => ({ data: { id: 'u1', email: 'a@b.c' } }) },
    }),
  },
}));

process.env.GOOGLE_CLIENT_ID = 'our-client';
const app = require('../src/app');
const db = require('../src/config/db');

afterAll(() => new Promise((resolve) => db.close(resolve)));

const callback = (redirect) =>
  request(app)
    .get('/api/auth/google/callback')
    .query({
      code: 'x',
      state: JSON.stringify({ platform: 'mobile', redirect }),
    });

test.each([
  'https://evil.example/x',
  'exp://evil.example',
  'healthtracker.evil.example',
  ['healthtracker://'],
])('the token is never sent to %s', async (redirect) => {
  const res = await callback(redirect);
  expect(res.headers.location).toBe(
    'healthtracker://?status=success&token=secret'
  );
});

test('the app keeps its own redirect', async () => {
  const res = await callback('healthtracker:///');
  expect(res.headers.location).toMatch(/^healthtracker:\/\/\/\?status=success/);
});

test('only tokens issued to this app can log in', async () => {
  const verify = () =>
    request(app).post('/api/auth/google/verify').send({ access_token: 't' });

  mockClient.getTokenInfo.mockResolvedValueOnce({ aud: 'other-app' });
  expect((await verify()).status).toBe(401);

  mockClient.getTokenInfo.mockResolvedValueOnce({ aud: 'our-client' });
  expect((await verify()).status).toBe(200);
});

describe('Google Fit access', () => {
  const FIT = 'https://www.googleapis.com/auth/fitness.sleep.read';
  const saved = () =>
    db.get(
      "SELECT name, access_token, refresh_token FROM users WHERE id = 'u1'"
    );
  const connect = (fit, tokens) => {
    mockClient.getToken.mockResolvedValueOnce({ tokens });
    return request(app)
      .get('/api/auth/google/callback')
      .query({ code: 'x', state: JSON.stringify({ fit }) });
  };

  test('is asked for only when connecting Fit', async () => {
    await request(app).get('/api/auth/google');
    const login = mockClient.generateAuthUrl.mock.lastCall[0];
    expect(login.scope).toEqual(['openid', 'profile', 'email']);

    await request(app).get('/api/auth/google/fit');
    const fit = mockClient.generateAuthUrl.mock.lastCall[0];
    expect(fit.scope).toContain(FIT);
    expect(JSON.parse(fit.state)).toEqual({ fit: 'test-user-id' });
  });

  test('is saved when allowed, and survives a later login', async () => {
    const res = await connect('u1', {
      access_token: 'fit',
      refresh_token: 'refresh',
      scope: FIT,
    });
    expect(res.headers.location).toMatch(/\?fit=connected#\/connections$/);
    await callback('healthtracker://');
    expect(await saved()).toMatchObject({
      access_token: 'fit',
      refresh_token: 'refresh',
    });
  });

  test('is not saved for another account or without permission', async () => {
    const other = { access_token: 'no', refresh_token: 'no', scope: FIT };
    expect((await connect('u2', other)).headers.location).toMatch(
      /fit=other-account/
    );
    expect(
      (await connect('u1', { ...other, scope: 'openid' })).headers.location
    ).toMatch(/fit=denied/);
    expect((await saved()).refresh_token).toBe('refresh');
  });
});

test('the server refuses to start without SESSION_SECRET', () => {
  const env = { ...process.env };
  // An empty value also stops dotenv from filling it in from a local .env
  Object.assign(process.env, { NODE_ENV: 'development', SESSION_SECRET: '' });
  try {
    jest.isolateModules(() => {
      expect(() => require('../src/app')).toThrow(/SESSION_SECRET/);
    });
  } finally {
    process.env = env;
  }
});
