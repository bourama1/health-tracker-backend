const { PassThrough } = require('stream');
const express = require('express');
const multer = require('multer');
const request = require('supertest');
const cloudinaryStorage = require('../src/utils/cloudinaryStorage');

const appWith = (error) => {
  const uploader = {
    upload_stream: jest.fn((options, done) => {
      const stream = new PassThrough();
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () =>
        error
          ? done(error)
          : done(undefined, {
              secure_url: `https://img/${Buffer.concat(chunks)}`,
              bytes: 5,
              public_id: 'p1',
            })
      );
      return stream;
    }),
  };
  const app = express();
  const storage = cloudinaryStorage({ uploader }, { folder: 'f' });
  app.post('/', multer({ storage }).single('front'), (req, res) =>
    res.json(req.file)
  );
  app.use((err, req, res, next) => res.status(502).json(err.message));
  return { app, uploader };
};

test('streams the photo to Cloudinary and keeps its address', async () => {
  const { app, uploader } = appWith();
  const res = await request(app)
    .post('/')
    .attach('front', Buffer.from('photo'), 'a.jpg');
  expect(res.body).toMatchObject({ path: 'https://img/photo', filename: 'p1' });
  expect(uploader.upload_stream.mock.calls[0][0]).toEqual({ folder: 'f' });
});

test('a failed upload reaches the error handler', async () => {
  const { app } = appWith(new Error('no'));
  const res = await request(app)
    .post('/')
    .attach('front', Buffer.from('photo'), 'a.jpg');
  expect(res.status).toBe(502);
});
