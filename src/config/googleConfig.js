module.exports = {
  // Google shows no "unverified app" warning for these
  loginScopes: ['openid', 'profile', 'email'],
  // Asked only when the user connects Google Fit
  fitScopes: [
    'openid',
    'email',
    'https://www.googleapis.com/auth/fitness.sleep.read',
    'https://www.googleapis.com/auth/fitness.heart_rate.read',
    'https://www.googleapis.com/auth/fitness.nutrition.read',
  ],
};
