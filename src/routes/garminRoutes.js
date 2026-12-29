const express = require('express');
const router = express.Router();
const garminSyncController = require('../controllers/garminSyncController');

router.post('/sync', garminSyncController.syncGarmin);

module.exports = router;
