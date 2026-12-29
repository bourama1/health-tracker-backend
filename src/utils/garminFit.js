const { unzipSync } = require('fflate');

const ACTIVE = 1;
const UNKNOWN = 'Unknown exercise';

/** inclineBenchPress -> "Incline Bench Press", 3WayCalfRaise -> "3 Way Calf Raise" */
const words = (camel) =>
  camel
    .replace(/([a-z])([A-Z0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());

const unzip = (bytes) => {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return bytes;
  const files = unzipSync(bytes, {
    filter: (f) => f.name.toLowerCase().endsWith('.fit'),
  });
  const [fit] = Object.values(files);
  if (!fit) throw new Error('No .fit file in the Garmin download');
  return fit;
};

/** The strength sets of a Garmin activity file, in the order they were done. */
const readSets = async (download) => {
  // The SDK is an ES module, so it cannot be loaded with require()
  const { Decoder, Profile, Stream } = await import('@garmin/fitsdk');
  const { messages, errors } = new Decoder(
    Stream.fromByteArray(unzip(new Uint8Array(download)))
  ).read({ convertTypesToStrings: false });
  if (errors.length) throw errors[0];

  // Custom exercises have no known category, only the name of the workout step
  const stepNames = {};
  for (const t of messages.exerciseTitleMesgs || []) {
    stepNames[`${t.exerciseCategory}/${t.exerciseName}`] = [t.wktStepName]
      .flat()
      .join('');
  }

  return (messages.setMesgs || [])
    .filter((s) => s.setType === ACTIVE)
    .map((s) => {
      const category = [s.category].flat()[0];
      const subtype = [s.categorySubtype].flat()[0];
      const type = Profile.types.exerciseCategory[category];
      const known = type && type !== 'unknown';
      const exercise =
        known && (Profile.types[`${type}ExerciseName`]?.[subtype] || type);
      return {
        category: known ? words(type) : null,
        name: known
          ? words(exercise)
          : stepNames[`${category}/${subtype}`] || UNKNOWN,
        reps: s.repetitions || null,
        weight: s.weight > 0 ? Math.round(s.weight * 100) / 100 : null,
        seconds: s.duration ? Math.round(s.duration) : null,
      };
    })
    .filter((s) => s.name !== UNKNOWN || s.reps || s.weight);
};

module.exports = { readSets };
