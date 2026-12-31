const db = require('../config/db');
const multer = require('multer');
const cloudinaryStorage = require('../utils/cloudinaryStorage');
const {
  cloudinary,
  SIDES,
  temporaryLink,
  removePhoto,
} = require('../utils/privatePhotos');

// Configure Multer Storage for Cloudinary
const storage = cloudinaryStorage(cloudinary, {
  type: 'authenticated', // no public address
  folder: 'health-tracker-photos',
  allowed_formats: ['jpg', 'png', 'jpeg'],
  transformation: [{ width: 1000, height: 1000, crop: 'limit' }],
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 20 * 1024 * 1024 },
});

exports.uploadMiddleware = upload.fields([
  { name: 'front', maxCount: 1 },
  { name: 'side', maxCount: 1 },
  { name: 'back', maxCount: 1 },
]);

// The answer does not wait for this and does not depend on it
const cleanUp = (paths) =>
  Promise.all(
    paths.map((path) =>
      removePhoto(path).catch((err) =>
        console.error('[Photos] A photo stayed in Cloudinary:', err.message)
      )
    )
  );

exports.savePhotos = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const paths = SIDES.map((side) => req.files?.[side]?.[0].path || null);
  const { date } = req.body || {};
  if (!date) {
    cleanUp(paths);
    return res.status(400).json({ error: 'Date is required' });
  }

  const userId = req.session.user.id;
  try {
    const row = await db.get(
      'SELECT * FROM photos WHERE user_id = ? AND date = ?',
      [userId, date]
    );
    if (!row) {
      await db.run(
        `INSERT INTO photos (user_id, date, front_path, side_path, back_path)
         VALUES (?, ?, ?, ?, ?)`,
        [userId, date, ...paths]
      );
      return res.json({ message: 'Photos saved successfully' });
    }
    await db.run(
      `UPDATE photos
       SET front_path = COALESCE(?, front_path),
           side_path = COALESCE(?, side_path),
           back_path = COALESCE(?, back_path)
       WHERE user_id = ? AND date = ?`,
      [...paths, userId, date]
    );
    cleanUp(SIDES.map((side, i) => paths[i] && row[`${side}_path`]));
    res.json({ message: 'Photos updated successfully' });
  } catch (err) {
    cleanUp(paths);
    res.status(400).json({ error: err.message });
  }
};

exports.deletePhoto = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const { date, side } = req.params;
  if (!SIDES.includes(side)) {
    return res.status(400).json({ error: 'Unknown photo' });
  }
  const where = [req.session.user.id, date];
  try {
    const row = await db.get(
      'SELECT * FROM photos WHERE user_id = ? AND date = ?',
      where
    );
    if (!row?.[`${side}_path`]) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    // The file goes first: if that fails, the photo stays visible to try again
    await removePhoto(row[`${side}_path`]);
    await db.run(
      `UPDATE photos SET ${side}_path = NULL WHERE user_id = ? AND date = ?`,
      where
    );
    await db.run(
      `DELETE FROM photos WHERE user_id = ? AND date = ?
       AND front_path IS NULL AND side_path IS NULL AND back_path IS NULL`,
      where
    );
    res.json({ message: 'Photo deleted' });
  } catch (err) {
    console.error('[Photos] Delete:', err.message);
    res.status(502).json({ error: 'Could not delete the photo' });
  }
};

exports.getPhotosByDate = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const { date } = req.params;
  const query = `SELECT * FROM photos WHERE user_id = ? AND date = ?`;

  db.get(query, [req.session.user.id, date], (err, row) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!row) return res.json({});
    for (const side of SIDES) {
      row[`${side}_path`] = temporaryLink(row[`${side}_path`]);
    }
    // The links stop working, so nothing may keep this answer
    res.set('Cache-Control', 'no-store').json(row);
  });
};

exports.getAllPhotoDates = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const query = `SELECT date FROM photos WHERE user_id = ? ORDER BY date DESC`;
  db.all(query, [req.session.user.id], (err, rows) => {
    if (err) return res.status(400).json({ error: err.message });
    res.json(rows);
  });
};
