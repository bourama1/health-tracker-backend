// Multer storage that streams each upload straight to Cloudinary
module.exports = (cloudinary, options) => ({
  _handleFile(req, file, callback) {
    const upload = cloudinary.uploader.upload_stream(
      { ...options },
      (err, result) => {
        if (err) return callback(err);
        callback(null, {
          path: `private:${result.public_id}.${result.format}`,
          size: result.bytes,
          filename: result.public_id,
        });
      }
    );
    file.stream.pipe(upload);
  },
  _removeFile(req, file, callback) {
    cloudinary.uploader.destroy(
      file.filename,
      { type: options.type },
      callback
    );
  },
});
