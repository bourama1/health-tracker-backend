// The user's own date; the server clock may be a day off
module.exports = (req) =>
  /^\d{4}-\d{2}-\d{2}$/.test(req.query.today)
    ? req.query.today
    : new Date().toISOString().split('T')[0];
