const axios = require('axios');

// Garmin Connect Personal API. Spec:
// https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
const BASE_URL = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH =
  '/personalapitoken-service/personal-api/personal-api-key/token';
const EXERCISES_URL =
  'https://connect.garmin.com/web-data/exercises/Exercises.json';

/** Reads the Garmin data of the person who made this API key. */
const createClient = (apiKey) => {
  let token = null;

  // Garmin tokens live 24 hours, longer than any sync
  const getToken = async () => {
    if (token) return token;
    const { data } = await axios.post(BASE_URL + TOKEN_PATH, null, {
      headers: { Authorization: `ApiKey ${apiKey}` },
      timeout: 30000,
    });
    token =
      typeof data === 'string' ? data.trim() : data.access_token || data.token;
    if (!token) throw new Error('Garmin sent no access token');
    return token;
  };

  const get = async (path, options = {}) => {
    const { data } = await axios.get(BASE_URL + path, {
      ...options,
      headers: { Authorization: `Bearer ${await getToken()}` },
      timeout: 60000,
    });
    return data;
  };

  return { getToken, get };
};

/** What the user can do when Garmin gives no token. */
const tokenProblem = (err) =>
  [401, 403].includes(err.response?.status)
    ? 'Garmin refused the API key. Create a new one in Garmin Connect.'
    : 'Garmin does not answer. Try again later.';

// Which muscles each Garmin exercise trains (public file, no key needed)
const getExerciseCatalogue = async () => {
  const { data } = await axios.get(EXERCISES_URL, { timeout: 30000 });
  return data.categories;
};

module.exports = { createClient, tokenProblem, getExerciseCatalogue };
