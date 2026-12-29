// What the web app needs to work out calorie and macro targets.
const between = (min, max) => (v) => v >= min && v <= max;
const oneOf =
  (...values) =>
  (v) =>
    values.includes(v);

const NUMBERS = {
  birth_year: (v) => {
    const age = new Date().getFullYear() - v;
    return Number.isInteger(v) && age >= 18 && age <= 100;
  },
  height_cm: between(120, 230),
  activity: oneOf(1.2, 1.375, 1.55, 1.725, 1.9),
  goal_kg_week: oneOf(-0.5, -0.25, 0, 0.25, 0.5),
  protein_per_kg: between(0.8, 3.5),
  fat_share: between(0, 100), // % of the calories that protein leaves
};

/** Returns { profile } with only the known fields, or { error }. */
exports.parseProfile = (input) => {
  if (!['male', 'female'].includes(input?.sex)) {
    return { error: 'Choose male or female' };
  }
  const profile = { sex: input.sex };
  for (const [field, isValid] of Object.entries(NUMBERS)) {
    const value = input[field];
    if (typeof value !== 'number' || !isValid(value)) {
      return {
        error:
          field === 'birth_year'
            ? 'Check the birth year. The calculation is for adults (18 to 100).'
            : `Check the value: ${field.replace(/_/g, ' ')}`,
      };
    }
    profile[field] = value;
  }
  return { profile };
};
