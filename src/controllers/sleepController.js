const db = require('../config/db');

const SLEEP_FIELDS = [
  'bedtime',
  'wake_time',
  'rhr',
  'hrv',
  'sleep_score',
  'temp_dev',
  'recovery_index',
  'deep_sleep_minutes',
  'rem_sleep_minutes',
  'light_minutes',
  'awake_minutes',
  'restorative_sleep_percentage',
  'movements',
  'tosses_and_turns',
];

exports.getAllSleep = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const query = `SELECT * FROM sleep WHERE user_id = ? ORDER BY date DESC`;
  db.all(query, [req.session.user.id], (err, rows) => {
    if (err) return res.status(400).json({ error: err.message });
    res.json(rows);
  });
};

exports.createSleep = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const { date } = req.body;

  if (!date) {
    return res.status(400).json({ error: 'Date is required' });
  }

  // Fields that were not sent keep their stored value
  const fields = SLEEP_FIELDS.filter((f) => req.body[f] !== undefined);
  const columns = ['user_id', 'date', ...fields];
  const query = `INSERT INTO sleep (${columns.join(', ')})
    VALUES (${columns.map(() => '?').join(', ')})
    ON CONFLICT(user_id, date) DO UPDATE SET
      ${['date', ...fields].map((f) => `${f} = excluded.${f}`).join(', ')}`;
  const params = [
    req.session.user.id,
    date,
    ...fields.map((f) => (req.body[f] === '' ? null : req.body[f])),
  ];

  db.run(query, params, function (err) {
    if (err) return res.status(400).json({ error: err.message });
    res.json({ id: this.lastID, message: 'Sleep data saved successfully' });
  });
};

exports.deleteSleep = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const { id } = req.params;
  const query = `DELETE FROM sleep WHERE id = ? AND user_id = ?`;

  db.run(query, [id, req.session.user.id], function (err) {
    if (err) return res.status(400).json({ error: err.message });
    if (this.changes === 0)
      return res.status(404).json({ error: 'Entry not found' });
    res.json({ message: 'Sleep entry deleted successfully' });
  });
};
