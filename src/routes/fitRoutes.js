const express = require('express');
const router = express.Router();
const {
  syncGoogleFitSleep,
  syncGoogleFitFood,
} = require('../controllers/fitSyncController');

// POST /api/fit/sync-sleep?days=30
router.post('/sync-sleep', syncGoogleFitSleep);

// POST /api/fit/sync-food?days=30
router.post('/sync-food', syncGoogleFitFood);

module.exports = router;
