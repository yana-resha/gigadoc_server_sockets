const { randomUUID } = require("node:crypto");
const { fail, ok } = require("./protocol");
const { updateResults } = require("./measurement-results");
const { PHASES } = require("./state-machine");

const problems = {
  SHOW_FACE: ["face", "NO_FACE"],
  MORE_LIGHT: ["exposure", "TOO_DARK"],
  LESS_LIGHT: ["exposure", "OVEREXPOSED"],
  MOVE_LEFT: ["visible", "OUT_OF_FRAME"],
  MOVE_RIGHT: ["visible", "OUT_OF_FRAME"],
  MOVE_UP: ["visible", "OUT_OF_FRAME"],
  MOVE_DOWN: ["visible", "OUT_OF_FRAME"],
  CENTER_FACE: ["visible", "OUT_OF_FRAME"],
  MOVE_BACK: ["size", "TOO_CLOSE"],
  MOVE_CLOSER: ["size", "TOO_FAR"],
  FACE_FORWARD: ["yaw", "YAW"],
  LEVEL_CHIN: ["pitch", "PITCH"],
  LEVEL_HEAD: ["roll", "ROLL"],
  OPEN_EYES: ["eyes", "EYES_CLOSED"],
  RELAX_FACE: ["calm", "EXPRESSION"],
  REMOVE_GLARE: ["glare_free", "GLARE"],
  HOLD_STILL: ["calm_stable", "EXPRESSION"],
};

const HINTS = Object.keys(problems);
const MODES = { both: ["fpg", "derm"], fpg: ["fpg"], derm: ["derm"] };
const PROGRESS = [0, 0.25, 0.5, 0.75, 1];
const RESULTS = ["success", "failure", "partial_fpg", "partial_derm"];
const CAMERA_ACTIONS = ["open", "start", "hint", "photo", "progress", "analysis", ...RESULTS];
const ATTEMPT_MS = 120000;

function invalid(state) {
  return {
    state,
    events: [fail(state.sessionId, "invalid_camera_action", "Проверьте попытку и действие камеры.")],
  };
}

function openCamera(state, mode) {
  if (typeof mode !== "string" || !Object.hasOwn(MODES, mode)) return invalid(state);
  const session_id = state.cameraSessionId ?? randomUUID();
  const zones = MODES[mode];
  const step_attempt_id = randomUUID();
  const camera = { step_attempt_id, zones, seq: 0, progress: 0, photo: false, hint: null };
  return {
    state: {
      ...state,
      camera,
      cameraSessionId: session_id,
      phase: PHASES.MEASUREMENT_SELECTED,
      activeZone: null,
      activeMeasurement: null,
      lastScreenEvent: null,
    },
    events: [
      ok(session_id, "camera_start", {
        session_id,
        step_attempt_id,
        step_id: "camera",
        zones,
        deadline_at: new Date(Date.now() + ATTEMPT_MS).toISOString(),
      }),
    ],
  };
}

function zoneResult(zone, action, completed) {
  if (completed) return { state: "completed" };
  if (action === "analysis") return { state: "processing" };
  if (action === "cancel") return { state: "canceled" };
  return {
    state: "failed",
    code: zone === "derm" ? "ANALYSIS_FAILED" : "INVALID_FRAME",
    action: "retry_" + zone,
  };
}

function outcomeFor(action, completed, retry) {
  if (action === "analysis") return null;
  if (!retry.length) return "completed";
  if (completed.length) return "partial";
  return action === "cancel" ? "canceled" : "failed";
}

function resolveCamera(state, camera, action) {
  const { zones, step_attempt_id } = camera;
  const analyzing = action === "analysis";
  if (analyzing && (camera.analyzing || !zones.includes("derm"))) return invalid(state);
  if (action.startsWith("partial_") && zones.length !== 2) return invalid(state);
  if (action === "partial_derm" && camera.progress === 1) return invalid(state);

  if (analyzing && zones.includes("fpg")) camera.progress = 1;
  const completed = zones.filter(
    (zone) =>
      action === "success" || action === "partial_" + zone || (zone === "fpg" && camera.progress === 1),
  );
  const retry = analyzing ? [] : zones.filter((zone) => !completed.includes(zone));
  const results = Object.fromEntries(
    zones.map((zone) => [zone, zoneResult(zone, action, completed.includes(zone))]),
  );
  const session_id = state.cameraSessionId;
  camera.analyzing = analyzing;
  camera.seq++;
  return {
    state: {
      ...state,
      camera: analyzing ? camera : null,
      ...updateResults(state, { completed, attemptId: step_attempt_id }),
    },
    events: [
      ok(session_id, "camera_state", {
        session_id,
        step_attempt_id,
        seq: camera.seq,
        phase: analyzing ? "awaiting_result" : "finished",
        zones: results,
        outcome: outcomeFor(action, completed, retry),
        retry_zones: retry,
      }),
    ],
  };
}

// Adjust only the next ACK. These controls must not generate extra snapshots.
function changeFeedback(camera, data) {
  const { action } = data;
  const fpg = camera.zones.includes("fpg");
  const derm = camera.zones.includes("derm");
  if (camera.analyzing) return false;
  const wasComplete = camera.progress === 1;
  switch (action) {
    case "start":
      if (wasComplete) return false;
      camera.progress = fpg ? 0.75 : 0;
      camera.hint = null;
      break;
    case "hint":
      if (!derm || camera.photo || !(data.hint === null || HINTS.includes(data.hint))) return false;
      camera.hint = data.hint;
      break;
    case "progress":
      if (!fpg || wasComplete || !PROGRESS.includes(data.progress)) return false;
      if (data.progress === 1 && (!derm || camera.photo)) return false;
      camera.progress = data.progress;
      break;
    case "photo":
      if (!derm || !fpg || wasComplete || camera.photo) return false;
      camera.photo = true;
      camera.hint = null;
      break;
    default:
      return false;
  }
  return true;
}

function mockCamera(state, data = {}) {
  const { action = "open", mode = "both" } = data ?? {};
  if (action === "open") return openCamera(state, mode);
  if (!state.camera || data.step_attempt_id !== state.camera.step_attempt_id) return invalid(state);

  const camera = { ...state.camera };
  if (action === "analysis" || action === "cancel" || RESULTS.includes(action))
    return resolveCamera(state, camera, action);
  if (!changeFeedback(camera, data)) return invalid(state);
  return { state: { ...state, camera, phase: PHASES.MEASUREMENT_IN_PROGRESS }, events: [] };
}

function dermFeedback(hint, photo) {
  const box = { x1: 502, y1: 151, x2: 790, y2: 565 };
  const checks = {
    face: true,
    visible: true,
    size: true,
    proportions: true,
    yaw: true,
    pitch: true,
    roll: true,
    eyes: true,
    calm: true,
    calm_stable: true,
    exposure: true,
    glare_free: true,
  };
  const reasons = [];
  if (!photo) {
    const [check, reason] = problems[hint] ?? problems.HOLD_STILL;
    if (check === "face") for (const key of Object.keys(checks)) checks[key] = null;
    checks[check] = false;
    reasons.push(reason);
  }
  return { ok: photo, hint, face_box: checks.face ? box : null, checks, reasons };
}

// Fixed geometry and distinct boxes let the panel exercise both sources without decoding JPEGs.
function feedback(camera, frame_no) {
  const { zones, step_attempt_id, progress, hint, photo } = camera;
  const fpg = zones.includes("fpg") && !camera.fpgAcknowledged;
  if (progress === 1) camera.fpgAcknowledged = true;
  return {
    type: "camera_feedback",
    step_attempt_id,
    frame_no,
    frame_width: 1280,
    frame_height: 720,
    stop_capture: false,
    fpg: fpg ? { ok: progress > 0, progress, face_box: { x1: 500, y1: 144, x2: 780, y2: 562 } } : null,
    derm: zones.includes("derm") ? dermFeedback(hint, photo) : null,
  };
}

module.exports = { mockCamera, feedback, HINTS, CAMERA_ACTIONS, MODES, PROGRESS };
