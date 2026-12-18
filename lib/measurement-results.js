const CATEGORY_BY_ZONE = {
  fpg: "heart_and_vessels",
  cardio: "heart_and_vessels",
  derm: "skin",
  vision: "vision",
};
const ZONE_PLAN = Object.keys(CATEGORY_BY_ZONE);
const MEASUREMENT_PLAN = ["skin", "heart_and_vessels", "vision"];
const categoryFor = (zone) => ZONE_PLAN.includes(zone) ? CATEGORY_BY_ZONE[zone] : undefined;
const zonesFor = (category) => ZONE_PLAN.filter((zone) => CATEGORY_BY_ZONE[zone] === category);

// Keep successful attempts for unrelated zones, including the other half of a camera retry.
function updateResults(state, { completed = [], cleared = [], attemptId } = {}) {
  const zones = new Set(state.completedZones);
  const resultAttempts = { ...state.resultAttempts };
  for (const zone of cleared) {
    zones.delete(zone);
    delete resultAttempts[zone];
  }
  for (const zone of completed) {
    zones.add(zone);
    if (attemptId) resultAttempts[zone] = attemptId;
    else delete resultAttempts[zone];
  }
  return {
    completedZones: [...zones],
    completedMeasurements: MEASUREMENT_PLAN.filter((category) =>
      zonesFor(category).every((zone) => zones.has(zone))),
    resultAttempts,
  };
}

module.exports = { MEASUREMENT_PLAN, ZONE_PLAN, categoryFor, zonesFor, updateResults };
