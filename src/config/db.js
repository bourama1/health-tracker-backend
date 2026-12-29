const path = require('path');
require('dotenv').config();

// Tests delete data, so they must never reach the DATABASE_URL in a local .env
const isProduction =
  process.env.NODE_ENV !== 'test' &&
  (process.env.RENDER === 'true' ||
    !!process.env.RENDER ||
    process.env.NODE_ENV === 'production' ||
    (process.env.DATABASE_URL &&
      (process.env.DATABASE_URL.startsWith('postgres://') ||
        process.env.DATABASE_URL.startsWith('postgresql://'))));

console.error(
  `[DB] Detected environment: ${
    isProduction ? 'Production (PostgreSQL)' : 'Local (SQLite)'
  }`
);
if (!isProduction) {
  console.error(`[DB] RENDER env: ${process.env.RENDER}`);
  console.error(`[DB] NODE_ENV: ${process.env.NODE_ENV}`);
  console.error(`[DB] DATABASE_URL exists: ${!!process.env.DATABASE_URL}`);
}

const getDatabase = () => {
  if (isProduction) {
    console.error('[DB] Initializing PostgreSQL connection pool...');
    const { Pool, types } = require('pg');
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
    });
    // Hosts like Neon drop idle connections. Without a listener that would crash
    // the server; the pool replaces the connection by itself.
    pool.on('error', (err) =>
      console.error('[DB] Idle connection lost:', err.message)
    );

    // COUNT(*) comes back as a string by default
    types.setTypeParser(types.builtins.INT8, Number);

    const toPgSql = (sql) => {
      let i = 1;
      return sql
        .replace(/\?/g, () => `$${i++}`)
        .replace(/ LIKE /g, ' ILIKE ') // SQLite ignores case
        .replace(/\bMAX\((\d+), /g, 'GREATEST($1, ');
    };

    const makeApi = (client) => {
      const query = (sql, params, callback, pick) => {
        if (typeof params === 'function') {
          callback = params;
          params = [];
        }
        const promise = client.query(toPgSql(sql), params || []).then(pick);
        if (callback) {
          promise.then(
            (result) => callback.call(result, null, result),
            (err) => callback(err)
          );
        }
        return promise;
      };
      return {
        run: (sql, params, callback) =>
          query(
            /^\s*INSERT/i.test(sql) && !/RETURNING/i.test(sql)
              ? `${sql} RETURNING *`
              : sql,
            params,
            callback,
            (res) => ({
              lastID: res.rows[0]?.id ?? null,
              changes: res.rowCount,
            })
          ),
        all: (sql, params, callback) =>
          query(sql, params, callback, (res) => res.rows),
        get: (sql, params, callback) =>
          query(sql, params, callback, (res) => res.rows[0] ?? null),
      };
    };

    return {
      ...makeApi(pool),
      serialize: (callback) => callback(),
      transaction: async (work) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await work(makeApi(client));
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
    };
  } else {
    try {
      console.error('[DB] Initializing SQLite connection...');
      const sqlite3 = require('sqlite3').verbose();
      const dbName = process.env.DATABASE_NAME || 'health_tracker.db';
      const dbPath = process.env.DATABASE_PATH
        ? process.env.DATABASE_PATH
        : dbName === ':memory:'
          ? dbName
          : path.resolve(__dirname, '../../', dbName);

      const db = new sqlite3.Database(dbPath, (err) => {
        if (err) {
          console.error('Error opening database:', err.message);
        } else {
          if (process.env.NODE_ENV !== 'test') {
            console.error(`Connected to SQLite database at: ${dbPath}`);
          }
        }
      });

      // One statement at a time, in the order they were issued
      db.serialize();
      db.run('PRAGMA foreign_keys = ON');

      // All requests share this connection, so everything else waits while a
      // transaction runs. Otherwise it would join, and roll back with, that
      // transaction.
      let activeTransaction = null;
      const whenIdle = async (fn) => {
        while (activeTransaction) await activeTransaction;
        fn();
      };

      const tx = Object.fromEntries(
        ['run', 'all', 'get'].map((method) => [
          method,
          (sql, params = []) =>
            new Promise((resolve, reject) => {
              db[method](sql, params, function (err, result) {
                if (err) reject(err);
                else resolve(method === 'run' ? this : result);
              });
            }),
        ])
      );

      const transaction = async (work) => {
        while (activeTransaction) await activeTransaction;
        let finish;
        activeTransaction = new Promise((resolve) => (finish = resolve));
        try {
          await tx.run('BEGIN');
          const result = await work(tx);
          await tx.run('COMMIT');
          return result;
        } catch (err) {
          await tx.run('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          activeTransaction = null;
          finish();
        }
      };

      // Wrap SQLite to support both promises and callbacks to match PG implementation
      const wrapper = {
        run: (sql, params = [], callback) => {
          if (typeof params === 'function') {
            callback = params;
            params = [];
          }
          const promise = new Promise((resolve, reject) => {
            whenIdle(() =>
              db.run(sql, params, function (err) {
                if (err) {
                  if (callback) {
                    callback(err);
                    resolve(); // Resolve anyway if callback handled it to avoid unhandled rejection
                  } else {
                    reject(err);
                  }
                } else {
                  const result = { lastID: this.lastID, changes: this.changes };
                  if (callback) callback.call(this, null);
                  resolve(result);
                }
              })
            );
          });
          return promise;
        },
        all: (sql, params = [], callback) => {
          if (typeof params === 'function') {
            callback = params;
            params = [];
          }
          const promise = new Promise((resolve, reject) => {
            whenIdle(() =>
              db.all(sql, params, (err, rows) => {
                if (err) {
                  if (callback) {
                    callback(err);
                    resolve();
                  } else {
                    reject(err);
                  }
                } else {
                  if (callback) callback(null, rows);
                  resolve(rows);
                }
              })
            );
          });
          return promise;
        },
        get: (sql, params = [], callback) => {
          if (typeof params === 'function') {
            callback = params;
            params = [];
          }
          const promise = new Promise((resolve, reject) => {
            whenIdle(() =>
              db.get(sql, params, (err, row) => {
                if (err) {
                  if (callback) {
                    callback(err);
                    resolve();
                  } else {
                    reject(err);
                  }
                } else {
                  if (callback) callback(null, row);
                  resolve(row);
                }
              })
            );
          });
          return promise;
        },
        serialize: (callback) => callback(),
        transaction,
        close: (callback) => db.close(callback),
        on: (event, callback) => db.on(event, callback),
      };
      return wrapper;
    } catch (err) {
      console.error(
        '[DB] CRITICAL: Failed to load SQLite driver:',
        err.message
      );
      if (process.env.RENDER) {
        throw new Error(
          'Environment detection failed on Render. Check DATABASE_URL.'
        );
      }
      throw err;
    }
  }
};

const db = getDatabase();

const translateSql = (sql) => {
  if (!isProduction) return sql;
  return sql
    .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/gi, 'SERIAL PRIMARY KEY')
    .replace(/REAL/gi, 'DOUBLE PRECISION')
    .replace(
      /DATETIME DEFAULT CURRENT_TIMESTAMP/gi,
      'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    )
    .replace(
      /CREATE UNIQUE INDEX IF NOT EXISTS (.*) ON (.*)\((.*)\)/gi,
      'CREATE UNIQUE INDEX IF NOT EXISTS $1 ON $2($3)'
    );
};

// PostgreSQL uses a pool, so the setup statements must wait for each other.
let setup = Promise.resolve();

const safeRun = (sql, params = []) => {
  const finalSql = translateSql(sql);
  const run = () => db.run(finalSql, params);
  const result = isProduction ? setup.then(run) : run();
  setup = result.catch((err) => {
    if (
      err &&
      !err.message.includes('already exists') &&
      !err.message.includes('duplicate column name') &&
      !err.message.includes('no such table')
    ) {
      console.error(`[DB] safeRun error for SQL: ${finalSql}`, err.message);
    }
  });
  return setup;
};

// Table initialization
db.serialize(() => {
  safeRun(`CREATE TABLE IF NOT EXISTS measurements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      bodyweight REAL,
      body_fat REAL,
      chest REAL,
      waist REAL,
      biceps REAL,
      forearm REAL,
      calf REAL,
      thigh REAL
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      front_path TEXT,
      side_path TEXT,
      back_path TEXT,
      front_google_id TEXT,
      side_google_id TEXT,
      back_google_id TEXT,
      UNIQUE(user_id, date)
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS sleep (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      bedtime TEXT,
      wake_time TEXT,
      rhr REAL,
      deep_sleep_minutes REAL,
      rem_sleep_minutes REAL,
      restorative_sleep_percentage REAL,
      movements REAL,
      tosses_and_turns REAL,
      UNIQUE(user_id, date)
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      steps REAL,
      active_minutes REAL,
      movement_index REAL,
      UNIQUE(user_id, date)
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS mental_health (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      energy INTEGER,
      mood INTEGER,
      composure INTEGER,
      physicality INTEGER,
      connectivity INTEGER,
      notes TEXT,
      UNIQUE(user_id, date)
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS nutrition_diaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      calories REAL DEFAULT 0,
      protein REAL DEFAULT 0,
      carbohydrates REAL DEFAULT 0,
      fat REAL DEFAULT 0,
      fiber REAL DEFAULT 0,
      sugar REAL DEFAULT 0,
      saturated_fat REAL DEFAULT 0,
      cholesterol REAL DEFAULT 0,
      sodium REAL DEFAULT 0,
      potassium REAL DEFAULT 0,
      vitamin_a REAL DEFAULT 0,
      vitamin_c REAL DEFAULT 0,
      calcium REAL DEFAULT 0,
      iron REAL DEFAULT 0,
      water_cups REAL DEFAULT 0,
      water_ml REAL DEFAULT 0,
      UNIQUE(user_id, date)
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS nutrition_meals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      meal_name TEXT,
      food_name TEXT,
      energy_value REAL DEFAULT 0,
      energy_unit TEXT DEFAULT 'calories',
      protein REAL DEFAULT 0,
      carbohydrates REAL DEFAULT 0,
      fat REAL DEFAULT 0,
      fiber REAL DEFAULT 0,
      sugar REAL DEFAULT 0,
      saturated_fat REAL DEFAULT 0,
      cholesterol REAL DEFAULT 0,
      sodium REAL DEFAULT 0,
      potassium REAL DEFAULT 0,
      vitamin_a REAL DEFAULT 0,
      vitamin_c REAL DEFAULT 0,
      calcium REAL DEFAULT 0,
      iron REAL DEFAULT 0,
      serving_size REAL DEFAULT 0,
      serving_unit TEXT DEFAULT ''
    )`);

  const addCol = (table, col, type) => {
    const finalType = isProduction
      ? type.replace(/REAL/gi, 'DOUBLE PRECISION')
      : type;
    safeRun(`ALTER TABLE ${table} ADD COLUMN ${col} ${finalType}`);
  };

  addCol('measurements', 'user_id', 'TEXT');
  addCol('photos', 'user_id', 'TEXT');
  addCol('sleep', 'user_id', 'TEXT');
  addCol('workout_plans', 'user_id', 'TEXT');
  addCol('workout_sessions', 'user_id', 'TEXT');

  addCol('measurements', 'forearm', 'REAL');
  addCol('measurements', 'calf', 'REAL');
  addCol('measurements', 'thigh', 'REAL');
  addCol('measurements', 'vo2_max', 'REAL');
  addCol('photos', 'front_path', 'TEXT');
  addCol('photos', 'side_path', 'TEXT');
  addCol('photos', 'back_path', 'TEXT');
  addCol('photos', 'front_google_id', 'TEXT');
  addCol('photos', 'side_google_id', 'TEXT');
  addCol('photos', 'back_google_id', 'TEXT');
  addCol('sleep', 'wake_time', 'TEXT');
  addCol('sleep', 'awake_minutes', 'REAL');
  addCol('sleep', 'light_minutes', 'REAL');
  addCol('sleep', 'hrv', 'REAL');
  addCol('sleep', 'sleep_score', 'REAL');
  addCol('sleep', 'temp_dev', 'REAL');
  addCol('sleep', 'recovery_index', 'REAL');
  addCol('sleep', 'restorative_sleep_percentage', 'REAL');
  addCol('sleep', 'movements', 'REAL');
  addCol('sleep', 'tosses_and_turns', 'REAL');
  addCol('sleep', 'spo2', 'REAL');
  addCol('sleep', 'respiration', 'REAL');
  addCol('activity', 'calories', 'REAL');
  addCol('activity', 'floors', 'REAL');
  addCol('activity', 'stress', 'REAL');
  addCol('activity', 'body_battery_low', 'REAL');

  // Ensure unique indexes exist for ON CONFLICT to work in PostgreSQL
  safeRun(`DROP INDEX IF EXISTS idx_sleep_date`);
  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sleep_user_date ON sleep(user_id, date)`
  );
  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_measurements_user_date ON measurements(user_id, date)`
  );
  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_user_date ON photos(user_id, date)`
  );
  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_mental_health_user_date ON mental_health(user_id, date)`
  );
  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_nutrition_diaries_user_date ON nutrition_diaries(user_id, date)`
  );

  safeRun(`CREATE TABLE IF NOT EXISTS exercises (
      id TEXT PRIMARY KEY,
      name TEXT,
      category TEXT,
      equipment TEXT,
      primary_muscles TEXT,
      secondary_muscles TEXT,
      force TEXT,
      level TEXT,
      mechanic TEXT,
      instructions TEXT
    )`);

  addCol('exercises', 'secondary_muscles', 'TEXT');
  addCol('exercises', 'force', 'TEXT');
  addCol('exercises', 'level', 'TEXT');
  addCol('exercises', 'mechanic', 'TEXT');
  addCol('exercises', 'instructions', 'TEXT');

  safeRun(`CREATE TABLE IF NOT EXISTS workout_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      name TEXT,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS workout_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER,
      name TEXT,
      day_order INTEGER,
      scheduled_days TEXT,
      FOREIGN KEY (plan_id) REFERENCES workout_plans(id) ON DELETE CASCADE
    )`);

  addCol('workout_days', 'scheduled_days', 'TEXT');

  safeRun(`CREATE TABLE IF NOT EXISTS workout_day_exercises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day_id INTEGER,
      exercise_id TEXT,
      default_sets INTEGER,
      default_reps INTEGER,
      default_weight REAL,
      exercise_order INTEGER,
      target_rpe REAL,
      reps_min INTEGER,
      reps_max INTEGER,
      exercise_type TEXT DEFAULT 'weighted',
      notes TEXT,
      rest_seconds INTEGER,
      tempo TEXT,
      FOREIGN KEY (day_id) REFERENCES workout_days(id) ON DELETE CASCADE,
      FOREIGN KEY (exercise_id) REFERENCES exercises(id)
    )`);

  addCol('workout_day_exercises', 'target_rpe', 'REAL');
  addCol('workout_day_exercises', 'reps_min', 'INTEGER');
  addCol('workout_day_exercises', 'reps_max', 'INTEGER');
  addCol('workout_day_exercises', 'exercise_type', "TEXT DEFAULT 'weighted'");
  addCol('workout_day_exercises', 'notes', 'TEXT');
  addCol('workout_day_exercises', 'rest_seconds', 'INTEGER');
  addCol('workout_day_exercises', 'tempo', 'TEXT');

  safeRun(`CREATE TABLE IF NOT EXISTS workout_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      day_id INTEGER,
      date TEXT,
      notes TEXT,
      name TEXT,
      FOREIGN KEY (day_id) REFERENCES workout_days(id)
    )`);

  addCol('workout_sessions', 'notes', 'TEXT');
  addCol('workout_sessions', 'name', 'TEXT');
  addCol('workout_sessions', 'garmin_activity_id', 'TEXT');
  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_workout_sessions_garmin ON workout_sessions(user_id, garmin_activity_id)`
  );

  addCol('nutrition_meals', 'mfp_entry_id', 'TEXT');
  addCol('nutrition_meals', 'fit_meal_id', 'TEXT');
  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_nutrition_meals_fit ON nutrition_meals(user_id, fit_meal_id)`
  );

  safeRun(`CREATE TABLE IF NOT EXISTS workout_session_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER,
      exercise_id TEXT,
      set_number INTEGER,
      weight REAL,
      reps INTEGER,
      rpe REAL,
      notes TEXT,
      duration_seconds INTEGER,
      is_pr INTEGER DEFAULT 0,
      tempo TEXT,
      FOREIGN KEY (session_id) REFERENCES workout_sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (exercise_id) REFERENCES exercises(id)
    )`);

  addCol('workout_session_logs', 'tempo', 'TEXT');

  safeRun(`CREATE TABLE IF NOT EXISTS stat_builder_profile (
      user_id TEXT PRIMARY KEY,
      level INTEGER DEFAULT 1,
      total_xp INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS stat_builder_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      stat_name TEXT,
      value INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, stat_name)
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS stat_builder_skills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      stat_name TEXT,
      name TEXT,
      difficulty INTEGER DEFAULT 1,
      order_index INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS stat_builder_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      skill_id INTEGER,
      date TEXT,
      completed INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(skill_id, date)
    )`);

  addCol(
    'stat_builder_skills',
    'updated_at',
    isProduction ? 'TIMESTAMP' : 'DATETIME'
  );
  addCol('stat_builder_logs', 'frozen', 'INTEGER DEFAULT 0');

  safeRun(`CREATE TABLE IF NOT EXISTS stat_builder_unlocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      xp_threshold INTEGER DEFAULT 150,
      reward_text TEXT DEFAULT '',
      achieved INTEGER DEFAULT 0,
      achieved_date TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS todo_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      xp_reward INTEGER DEFAULT 5,
      priority INTEGER DEFAULT 1,
      start_date TEXT,
      due_date TEXT,
      completed INTEGER DEFAULT 0,
      completed_date TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS todo_task_rewards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER,
      stat_name TEXT NOT NULL,
      bonus INTEGER DEFAULT 1,
      FOREIGN KEY (task_id) REFERENCES todo_tasks(id) ON DELETE CASCADE
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      date TEXT,
      prompt1 TEXT DEFAULT '',
      prompt2 TEXT DEFAULT '',
      prompt3 TEXT DEFAULT '',
      prompt4 TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, date)
    )`);

  safeRun(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      name TEXT,
      picture TEXT,
      access_token TEXT,
      refresh_token TEXT,
      expiry_date REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_stat_builder_stats_user_stat ON stat_builder_stats(user_id, stat_name)`
  );

  safeRun(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_stat_builder_logs_skill_date ON stat_builder_logs(skill_id, date)`
  );

  addCol('users', 'mfp_username', 'TEXT');
  addCol('users', 'google_fit', 'INTEGER DEFAULT 1');
  addCol('users', 'google_fit_food', 'INTEGER DEFAULT 0');
  addCol('users', 'nutrition_profile', 'TEXT'); // JSON, see utils/nutritionProfile
  addCol('users', 'garmin_key', 'TEXT'); // encrypted, see utils/secretBox
  if (isProduction) {
    // Millisecond timestamps do not fit in a PostgreSQL INTEGER
    safeRun(`ALTER TABLE users ALTER COLUMN expiry_date TYPE REAL`);
  }

  // Custom exercises made before ownership existed go to the only user, if
  // there is exactly one. Otherwise they stay read-only.
  addCol('exercises', 'user_id', 'TEXT');
  safeRun(`UPDATE exercises SET user_id = (SELECT MIN(id) FROM users)
    WHERE id LIKE 'custom-%' AND user_id IS NULL
      AND (SELECT COUNT(*) FROM users) = 1`);

  // Rows left behind while SQLite foreign keys were off. Workouts are kept,
  // under the name of the deleted day.
  const orphanDays = `SELECT id FROM workout_days
    WHERE plan_id NOT IN (SELECT id FROM workout_plans)`;
  safeRun(`UPDATE workout_sessions
    SET name = COALESCE(name, (SELECT d.name FROM workout_days d WHERE d.id = day_id)),
        day_id = NULL
    WHERE day_id IN (${orphanDays})`);
  safeRun(`DELETE FROM workout_day_exercises
    WHERE day_id IN (${orphanDays})
      OR day_id NOT IN (SELECT id FROM workout_days)`);
  safeRun(`DELETE FROM workout_days WHERE id IN (${orphanDays})`);
  safeRun(
    `DELETE FROM todo_task_rewards WHERE task_id NOT IN (SELECT id FROM todo_tasks)`
  );
});

db.ready = setup;

module.exports = db;
