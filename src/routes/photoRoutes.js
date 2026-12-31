const express = require('express');
const router = express.Router();
const photoController = require('../controllers/photoController');

// Check the login before anything is uploaded to Cloudinary
router.post(
  '/',
  (req, res, next) =>
    req.session?.user
      ? next()
      : res.status(401).json({ error: 'Not authenticated' }),
  photoController.uploadMiddleware,
  photoController.savePhotos
);
router.get('/dates', photoController.getAllPhotoDates);
router.get('/:date', photoController.getPhotosByDate);
router.delete('/:date/:side', photoController.deletePhoto);

module.exports = router;
