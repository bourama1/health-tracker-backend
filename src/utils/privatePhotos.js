const cloudinary = require('cloudinary').v2;
const db = require('../config/db');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const LINK_SECONDS = 60 * 60;
const SIDES = ['front', 'side', 'back'];

// Stored as "private:<public id>.<format>". Photos from before that are stored
// as their public address, until lockOldPhotos has moved them.
const parse = (stored) => {
  const [, id, format] = stored?.match(/^private:(.+)\.(\w+)$/) || [];
  if (id) return { id, format, type: 'authenticated' };
  const [, oldId, oldFormat] =
    stored?.match(
      /^https:\/\/res\.cloudinary\.com\/.+?\/upload\/(?:v\d+\/)?(.+)\.(\w+)$/
    ) || [];
  return oldId ? { id: oldId, format: oldFormat, type: 'upload' } : null;
};

// An address that opens the photo without a login, but only for an hour
const temporaryLink = (stored) => {
  const photo = parse(stored);
  if (photo?.type !== 'authenticated') return stored;
  return cloudinary.utils.private_download_url(photo.id, photo.format, {
    type: photo.type,
    expires_at: Math.floor(Date.now() / 1000) + LINK_SECONDS,
  });
};

const removePhoto = async (stored) => {
  const photo = parse(stored);
  if (!photo) return;
  const { result } = await cloudinary.uploader.destroy(photo.id, {
    type: photo.type,
    invalidate: true,
  });
  if (result !== 'ok' && result !== 'not found') {
    throw new Error(`Cloudinary did not delete the photo: ${result}`);
  }
};

// Moves photos that still have a public address. Safe to run again: what
// failed is tried at the next start.
const lockOldPhotos = async () => {
  for (const side of SIDES) {
    const column = `${side}_path`;
    const rows = await db.all(
      `SELECT id, ${column} AS stored FROM photos WHERE ${column} LIKE 'https://res.cloudinary.com/%'`
    );
    for (const { id, stored } of rows) {
      const photo = parse(stored);
      if (!photo) continue;
      try {
        await cloudinary.uploader.rename(photo.id, photo.id, {
          type: 'upload',
          to_type: 'authenticated',
          invalidate: true,
        });
      } catch (err) {
        // 404: moved earlier, but the server stopped before saving that
        if (err.http_code !== 404) {
          console.error(
            '[Photos] Could not make a photo private:',
            err.message
          );
          continue;
        }
      }
      await db.run(
        `UPDATE photos SET ${column} = ? WHERE id = ? AND ${column} = ?`,
        [`private:${photo.id}.${photo.format}`, id, stored]
      );
    }
  }
};

module.exports = {
  cloudinary,
  SIDES,
  temporaryLink,
  removePhoto,
  lockOldPhotos,
};
