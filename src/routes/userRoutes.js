const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { parseProfile } = require('../utils/nutritionProfile');
const { seal } = require('../utils/secretBox');
const { createClient, tokenProblem } = require('../utils/garminClient');

router.use((req, res, next) =>
  req.session?.user
    ? next()
    : res.status(401).json({ error: 'Not authenticated' })
);

// The Garmin key itself never leaves the server
const getSettings = async (userId) => {
  const row = await db.get(
    'SELECT mfp_username, google_fit, google_fit_food, refresh_token, garmin_key, nutrition_profile FROM users WHERE id = ?',
    [userId]
  );
  const fitAccess = !!row?.refresh_token;
  return {
    mfp_username: row?.mfp_username || '',
    google_fit_access: fitAccess,
    google_fit: fitAccess && !!row.google_fit,
    google_fit_food: fitAccess && !!row.google_fit_food,
    garmin: !!row?.garmin_key,
    nutrition_profile: JSON.parse(row?.nutrition_profile || 'null'),
  };
};

router.get('/settings', async (req, res) => {
  try {
    res.json(await getSettings(req.session.user.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Changes only what is sent. An empty garmin_key or mfp_username disconnects.
router.patch('/settings', async (req, res) => {
  const userId = req.session.user.id;
  const {
    mfp_username,
    google_fit,
    google_fit_food,
    garmin_key,
    nutrition_profile,
  } = req.body || {};
  const changes = {};

  if (typeof mfp_username === 'string') {
    changes.mfp_username = mfp_username.trim() || null;
  }
  if (typeof google_fit === 'boolean') changes.google_fit = google_fit ? 1 : 0;
  if (typeof google_fit_food === 'boolean') {
    changes.google_fit_food = google_fit_food ? 1 : 0;
  }
  if (nutrition_profile === null) changes.nutrition_profile = null;
  else if (nutrition_profile !== undefined) {
    const { profile, error } = parseProfile(nutrition_profile);
    if (error) return res.status(400).json({ error });
    changes.nutrition_profile = JSON.stringify(profile);
  }
  if (typeof garmin_key === 'string') {
    const key = garmin_key.trim();
    if (key && !/^[\x21-\x7e]{1,1000}$/.test(key)) {
      return res.status(400).json({ error: 'This is not a Garmin API key' });
    }
    if (key) {
      try {
        await createClient(key).getToken();
      } catch (err) {
        console.error('[Garmin] Key test:', err.message);
        return res.status(400).json({ error: tokenProblem(err) });
      }
    }
    changes.garmin_key = key ? seal(key, userId) : null;
  }

  const cols = Object.keys(changes);
  if (!cols.length) return res.status(400).json({ error: 'Nothing to change' });
  try {
    const result = await db.run(
      `UPDATE users SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`,
      [...Object.values(changes), userId]
    );
    if (!result.changes) {
      return res.status(404).json({ error: 'Log out and log in again' });
    }
    res.json(await getSettings(userId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
