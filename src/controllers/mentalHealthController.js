const db = require('../config/db');

// The web form sends '' for a metric that was not picked
const metric = (value) => (value === '' ? null : (value ?? null));

exports.getAllEntries = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const query = `SELECT * FROM mental_health WHERE user_id = ? ORDER BY date DESC`;
  db.all(query, [req.session.user.id], (err, rows) => {
    if (err) return res.status(400).json({ error: err.message });
    res.json(rows);
  });
};

exports.createEntry = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const { date, energy, mood, composure, physicality, connectivity, notes } =
    req.body;

  if (!date) {
    return res.status(400).json({ error: 'Date is required' });
  }

  const query = `
    INSERT INTO mental_health (user_id, date, energy, mood, composure, physicality, connectivity, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, date) DO UPDATE SET
      energy = COALESCE(excluded.energy, mental_health.energy),
      mood = COALESCE(excluded.mood, mental_health.mood),
      composure = COALESCE(excluded.composure, mental_health.composure),
      physicality = COALESCE(excluded.physicality, mental_health.physicality),
      connectivity = COALESCE(excluded.connectivity, mental_health.connectivity),
      notes = COALESCE(excluded.notes, mental_health.notes)
  `;
  const params = [
    req.session.user.id,
    date,
    metric(energy),
    metric(mood),
    metric(composure),
    metric(physicality),
    metric(connectivity),
    notes ?? null,
  ];

  db.run(query, params, function (err) {
    if (err) {
      console.error('[MentalHealth] Error saving:', err.message);
      return res.status(400).json({ error: err.message });
    }
    res.json({
      id: this.lastID || null,
      message: 'Mental health entry saved successfully',
    });
  });
};

exports.saveCheckin = async (req, res) => {
  if (!req.session.user)
    return res.status(401).json({ error: 'Not authenticated' });

  const {
    date,
    energy,
    mood,
    composure,
    physicality,
    connectivity,
    notes,
    prompt1,
    prompt2,
    prompt3,
    prompt4,
  } = req.body;
  if (!date) return res.status(400).json({ error: 'Date is required' });

  const userId = req.session.user.id;

  const mentalQuery = `
    INSERT INTO mental_health (user_id, date, energy, mood, composure, physicality, connectivity, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, date) DO UPDATE SET
      energy = COALESCE(excluded.energy, mental_health.energy),
      mood = COALESCE(excluded.mood, mental_health.mood),
      composure = COALESCE(excluded.composure, mental_health.composure),
      physicality = COALESCE(excluded.physicality, mental_health.physicality),
      connectivity = COALESCE(excluded.connectivity, mental_health.connectivity),
      notes = COALESCE(excluded.notes, mental_health.notes)
  `;
  const mentalParams = [
    userId,
    date,
    metric(energy),
    metric(mood),
    metric(composure),
    metric(physicality),
    metric(connectivity),
    notes ?? null,
  ];

  const journalQuery = `
    INSERT INTO journal_entries (user_id, date, prompt1, prompt2, prompt3, prompt4)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, date) DO UPDATE SET
      prompt1 = COALESCE(excluded.prompt1, journal_entries.prompt1),
      prompt2 = COALESCE(excluded.prompt2, journal_entries.prompt2),
      prompt3 = COALESCE(excluded.prompt3, journal_entries.prompt3),
      prompt4 = COALESCE(excluded.prompt4, journal_entries.prompt4),
      updated_at = CURRENT_TIMESTAMP
  `;
  const journalParams = [
    userId,
    date,
    prompt1 ?? null,
    prompt2 ?? null,
    prompt3 ?? null,
    prompt4 ?? null,
  ];

  try {
    await db.transaction(async (tx) => {
      await tx.run(mentalQuery, mentalParams);
      await tx.run(journalQuery, journalParams);
    });
    res.json({ message: 'Check-in saved successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getCheckin = (req, res) => {
  if (!req.session.user)
    return res.status(401).json({ error: 'Not authenticated' });
  const { date } = req.params;
  const userId = req.session.user.id;
  db.get(
    `SELECT * FROM mental_health WHERE user_id = ? AND date = ?`,
    [userId, date],
    (err, mental) => {
      if (err) return res.status(400).json({ error: err.message });
      db.get(
        `SELECT * FROM journal_entries WHERE user_id = ? AND date = ?`,
        [userId, date],
        (err, journal) => {
          if (err) return res.status(400).json({ error: err.message });
          res.json({ mental: mental || null, journal: journal || null });
        }
      );
    }
  );
};

exports.deleteEntry = (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const { id } = req.params;
  const query = `DELETE FROM mental_health WHERE id = ? AND user_id = ?`;
  db.run(query, [id, req.session.user.id], function (err) {
    if (err) return res.status(400).json({ error: err.message });
    res.json({ message: 'Mental health entry deleted successfully' });
  });
};
