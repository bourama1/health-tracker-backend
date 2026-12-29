const crypto = require('crypto');

// Encrypts what users entrust to the app, so a copy of the database alone does
// not give it away. The key comes from SESSION_SECRET: when that changes,
// open() fails and users have to connect again.
const key = () =>
  Buffer.from(
    crypto.hkdfSync(
      'sha256',
      process.env.SESSION_SECRET || 'test-secret',
      '',
      'health-tracker stored secrets',
      32
    )
  );

// The user id is sealed in: a value copied to another user does not open
const seal = (text, userId) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(userId));
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
};

const open = (sealed, userId) => {
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key(),
    bytes.subarray(0, 12)
  );
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return decipher.update(bytes.subarray(28), null, 'utf8') + decipher.final();
};

module.exports = { seal, open };
