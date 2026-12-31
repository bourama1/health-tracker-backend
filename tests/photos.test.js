const request = require('supertest');
const { PassThrough } = require('stream');
const cloudinary = require('cloudinary').v2;
const app = require('../src/app');
const db = require('../src/config/db');
const { lockOldPhotos } = require('../src/utils/privatePhotos');

const OLD =
  'https://res.cloudinary.com/demo/image/upload/v17/health-tracker-photos/old.jpg';
const api = request(app);
const add = (columns, user = 'test-user-id') =>
  db.run(
    'INSERT INTO photos (user_id, date, front_path, side_path) VALUES (?, ?, ?, ?)',
    [user, '2026-01-01', columns.front || null, columns.side || null]
  );
const stored = () => db.get('SELECT front_path, side_path FROM photos');

let destroy, rename, upload;
beforeEach(async () => {
  await db.ready;
  await db.run('DELETE FROM photos');
  cloudinary.config({ cloud_name: 'demo', api_key: 'k', api_secret: 's' });
  destroy = jest
    .spyOn(cloudinary.uploader, 'destroy')
    .mockResolvedValue({ result: 'ok' });
  rename = jest.spyOn(cloudinary.uploader, 'rename').mockResolvedValue({});
  upload = jest
    .spyOn(cloudinary.uploader, 'upload_stream')
    .mockImplementation((options, done) => {
      const stream = new PassThrough();
      stream.on('end', () => done(null, { public_id: 'f/new', format: 'jpg' }));
      return stream.resume();
    });
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => new Promise((resolve) => db.close(resolve)));

test('photos are uploaded private and shown through a link that expires', async () => {
  await api
    .post('/api/photos')
    .field('date', '2026-01-01')
    .attach('front', Buffer.from('x'), 'a.jpg');
  expect(upload.mock.calls[0][0].type).toBe('authenticated');
  expect((await stored()).front_path).toBe('private:f/new.jpg');

  const { body } = await api.get('/api/photos/2026-01-01');
  const link = new URL(body.front_path);
  expect(link.searchParams.get('type')).toBe('authenticated');
  expect(link.searchParams.get('signature')).toBeTruthy();
  const seconds = link.searchParams.get('expires_at') - Date.now() / 1000;
  expect(seconds).toBeGreaterThan(3500);
  expect(seconds).toBeLessThanOrEqual(3600);
});

test('a replaced photo is removed, the others stay', async () => {
  await add({ front: 'private:f/a.jpg', side: 'private:f/b.jpg' });
  await api
    .post('/api/photos')
    .field('date', '2026-01-01')
    .attach('front', Buffer.from('x'), 'a.jpg');
  expect(destroy.mock.calls.map(([id]) => id)).toEqual(['f/a']);
  expect(await stored()).toEqual({
    front_path: 'private:f/new.jpg',
    side_path: 'private:f/b.jpg',
  });
});

test('deletes one photo, and the day with the last one', async () => {
  await add({ front: 'private:f/a.jpg', side: 'private:f/b.jpg' });
  const remove = (side) => api.delete(`/api/photos/2026-01-01/${side}`);

  destroy.mockResolvedValueOnce({ result: 'error' });
  expect((await remove('front')).status).toBe(502);
  expect((await stored()).front_path).toBe('private:f/a.jpg');

  expect((await remove('front')).status).toBe(200);
  expect(destroy).toHaveBeenLastCalledWith('f/a', {
    type: 'authenticated',
    invalidate: true,
  });
  expect((await remove('front')).status).toBe(404);
  expect((await remove('user_id')).status).toBe(400);
  expect((await remove('side')).status).toBe(200);
  expect(await stored()).toBeUndefined();
});

test("another user's photo cannot be deleted", async () => {
  await add({ front: 'private:f/a.jpg' }, 'someone-else');
  expect((await api.delete('/api/photos/2026-01-01/front')).status).toBe(404);
  expect(destroy).not.toHaveBeenCalled();
});

test('old public photos become private, a failed one is tried again', async () => {
  await add({ front: OLD });
  rename.mockRejectedValueOnce({ http_code: 500, message: 'down' });
  await lockOldPhotos();
  expect((await stored()).front_path).toBe(OLD);

  await lockOldPhotos();
  expect(rename).toHaveBeenLastCalledWith(
    'health-tracker-photos/old',
    'health-tracker-photos/old',
    { type: 'upload', to_type: 'authenticated', invalidate: true }
  );
  expect((await stored()).front_path).toBe(
    'private:health-tracker-photos/old.jpg'
  );

  await lockOldPhotos();
  expect(rename).toHaveBeenCalledTimes(2);
});
