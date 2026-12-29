const axios = require('axios');

// Garmin Connect Personal API. Spec:
// https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
const BASE_URL = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH =
  '/personalapitoken-service/personal-api/personal-api-key/token';
const EXERCISES_URL =
  'https://connect.garmin.com/web-data/exercises/Exercises.json';

// With GARMIN_PROXY_URL, requests go out through api/garmin-proxy.js of the web app
const garminUrl = (path, params) => {
  const full = params ? `${path}?${new URLSearchParams(params)}` : path;
  const proxy = process.env.GARMIN_PROXY_URL;
  return proxy ? `${proxy}?path=${encodeURIComponent(full)}` : BASE_URL + full;
};

// Garmin limits requests per address, and Render's addresses are shared with
// other customers, so a refusal is often over after a short wait.
const retryWaits = [1000, 3000, 8000, 15000];
const MAX_WAIT_MS = 20000;

const withRetry = async (request) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (err) {
      const status = err.response?.status;
      if (status !== 429 && !(status >= 500)) throw err;
      const headers = err.response.headers || {};
      const asked = Number(headers['retry-after']) * 1000 || 0;
      console.warn(
        `[Garmin] ${status}, try ${attempt + 1}, retry-after ${headers['retry-after']}, server ${headers.server}, cf-mitigated ${headers['cf-mitigated']}`
      );
      if (attempt >= retryWaits.length || asked > MAX_WAIT_MS) throw err;
      const wait = Math.max(retryWaits[attempt], asked);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
};

/** Reads the Garmin data of the person who made this API key. */
const createClient = (apiKey) => {
  let token = null;

  // Garmin tokens live 24 hours, longer than any sync
  const getToken = async () => {
    if (token) return token;
    const { data } = await withRetry(() =>
      axios.post(garminUrl(TOKEN_PATH), null, {
        headers: { Authorization: `ApiKey ${apiKey}` },
        timeout: 30000,
      })
    );
    token =
      typeof data === 'string' ? data.trim() : data.access_token || data.token;
    if (!token) throw new Error('Garmin sent no access token');
    return token;
  };

  const get = async (path, { params, ...options } = {}) => {
    const headers = { Authorization: `Bearer ${await getToken()}` };
    const { data } = await withRetry(() =>
      axios.get(garminUrl(path, params), {
        ...options,
        headers,
        timeout: 60000,
      })
    );
    return data;
  };

  return { getToken, get };
};

/** What the user can do when Garmin gives no token. */
const tokenProblem = (err) => {
  const status = err.response?.status;
  if ([401, 403].includes(status)) {
    return 'Garmin refused the API key. Create a new one in Garmin Connect.';
  }
  return status === 429
    ? 'Garmin is limiting requests from our server. Your key may be fine. Try again in a few minutes.'
    : 'Garmin does not answer. Try again later.';
};

// Which muscles each Garmin exercise trains (public file, no key needed)
const getExerciseCatalogue = async () => {
  const { data } = await axios.get(EXERCISES_URL, { timeout: 30000 });
  return data.categories;
};

module.exports = {
  createClient,
  tokenProblem,
  getExerciseCatalogue,
  retryWaits,
};
