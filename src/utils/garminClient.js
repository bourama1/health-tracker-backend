const axios = require('axios');

// Garmin Connect Personal API. Spec:
// https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
const BASE_URL = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH =
  '/personalapitoken-service/personal-api/personal-api-key/token';
const EXERCISES_URL =
  'https://connect.garmin.com/web-data/exercises/Exercises.json';

let token = null;

const getToken = async () => {
  if (token && Date.now() < token.expires) return token.value;
  const { data } = await axios.post(BASE_URL + TOKEN_PATH, null, {
    headers: { Authorization: `ApiKey ${process.env.GARMIN_API_KEY.trim()}` },
    timeout: 30000,
  });
  const value =
    typeof data === 'string' ? data.trim() : data.access_token || data.token;
  if (!value) throw new Error('Garmin sent no access token');
  // Garmin tokens live 24 hours
  token = { value, expires: Date.now() + 23 * 3600 * 1000 };
  return value;
};

const get = async (path, options = {}, retried = false) => {
  const value = await getToken();
  try {
    const { data } = await axios.get(BASE_URL + path, {
      ...options,
      headers: { Authorization: `Bearer ${value}` },
      timeout: 60000,
    });
    return data;
  } catch (err) {
    if (err.response?.status !== 401 || retried) throw err;
    token = null;
    return get(path, options, true);
  }
};

// Which muscles each Garmin exercise trains (public file, no key needed)
const getExerciseCatalogue = async () => {
  const { data } = await axios.get(EXERCISES_URL, { timeout: 30000 });
  return data.categories;
};

module.exports = { getToken, get, getExerciseCatalogue };
