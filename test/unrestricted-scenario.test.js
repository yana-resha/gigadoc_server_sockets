const assert = require("node:assert/strict");
const test = require("node:test");
const { createOpenApiDocument } = require("../lib/openapi");
const { PHASES, createScenarioState, transitionScenario } = require("../lib/state-machine");
const { transitionUnrestrictedScenario } = require("../lib/unrestricted-scenario");
const { buildMeasurementSnapshot } = require("../lib/protocol");

const intents = createOpenApiDocument({ host: "127.0.0.1", port: 8081, webSocketPath: "/ws/frontend/v1" })
  .components.schemas.MockUserIntent.enum;
const dataFor = (intent) => intent === "select_measurement"
  ? { measurement: "vision" }
  : ["open_category", "open_category_table"].includes(intent) ? { category: "vision" } : undefined;
const apply = (state, intent, data = dataFor(intent)) => transitionUnrestrictedScenario(state,
  { intent, unrestricted: true, data }, { createSessionId: () => "new-debug-session" });

test("all panel intents work from every phase and without a session, without mutating source state", () => {
  for (const phase of [null, ...Object.values(PHASES)]) {
    for (const intent of intents) {
      const state = phase ? { ...createScenarioState("existing-debug-session"), phase } : null;
      const before = structuredClone(state);
      const result = apply(state, intent);
      assert.ok(result.events.length > 0);
      assert.ok(result.events.every((event) => event.status === "ok"), `${phase}: ${intent}`);
      assert.deepEqual(state, before);
      if (!state && !["restart_session", "end_session", "finish_session"].includes(intent)) {
        assert.equal(result.events[0].type, "session_start");
      }
    }
  }
});

test("direct category transitions have fixture data for each category before navigation", () => {
  for (const intent of ["open_category", "open_category_table", "show_all_indicators", "show_all_deviations", "show_results_overview"]) {
    for (const category of ["fpg", "cardio", "derm", "vision"]) {
      const result = apply(null, intent, { category });
      const snapshot = buildMeasurementSnapshot(result.state.sessionId, result.state.completedMeasurements, 1, result.state);
      assert.equal(snapshot.data.zones.length, 4);
      for (const zone of snapshot.data.zones) {
        assert.equal(zone.status, "completed");
        assert.ok(zone.checkups.length > 0);
      }
      assert.equal(result.events.at(-1).type, "results_view_ready");
    }
  }
});

test("completed zones can be selected again and reset establishes the frontend active zone", () => {
  const full = apply(null, "show_all_indicators").state;
  for (const zone of ["fpg", "cardio", "derm", "vision"]) {
    const selected = apply(full, "select_measurement", { measurement: zone });
    assert.equal(selected.state.activeZone, zone);
    assert.equal(selected.state.completedZones.includes(zone), false);
    const started = apply(selected.state, "start_measurement");
    assert.equal(started.events.at(-1).measurement, zone);
    const completed = apply(started.state, "complete_measurement");
    assert.ok(completed.state.completedZones.includes(zone));
    const reset = apply(full, "reset_measurement", { measurement: zone });
    assert.deepEqual(reset.events.map(event => event.type), ["measurement_selected", "measurement_reset"]);
    assert.ok(reset.events.every(event => event.measurement === zone));
  }
});

test("normal scenario transitions retain their phase and measurement prerequisites", () => {
  const state = createScenarioState("strict-session");
  for (const intent of ["open_category", "open_category_table", "show_all_indicators", "show_all_deviations", "complete_measurement"]) {
    assert.equal(transitionScenario(state, { intent, data: dataFor(intent) }).events[0].status, "fail");
  }
  assert.equal(apply(state, "open_category", { category: "invalid" }).events[0].status, "fail");
  assert.equal(apply(state, "select_measurement", { measurement: "invalid" }).events[0].status, "fail");
});

test("repeated end actions do not create a session or emit a transient session_start", () => {
  const initial = createScenarioState("completed-session");
  const ended = apply(initial, "end_session");
  assert.equal(ended.state, null);
  for (const intent of ["end_session", "finish_session"]) {
    const result = transitionUnrestrictedScenario(ended.state, { intent, unrestricted: true }, {
      createSessionId: () => assert.fail("an end action must not create a new session"),
    });
    assert.equal(result.state, null);
    assert.deepEqual(result.events, [{ status: "ok", type: "session_end" }]);
  }
});

function runCamera(state, mode, action) {
  const opened = apply(state, "camera", { action: "open", mode }).state;
  const { step_attempt_id } = opened.camera;
  const result = apply(opened, "camera", { action, step_attempt_id });
  assert.equal(result.events.at(-1).status, "ok");
  return { state: result.state, attempt: step_attempt_id };
}

function readResult(state, zone, revision = 1) {
  return buildMeasurementSnapshot(state.sessionId, [], revision, state)
    .data.zones.find(z => z.zone_id === zone).checkups[0]?.results[0];
}

test("a skin retry after partial success keeps the original FPG attempt", () => {
  const first = runCamera(null, "both", "partial_fpg");
  assert.equal(readResult(first.state, "derm"), undefined);
  const retry = runCamera(first.state, "derm", "success");
  assert.notEqual(first.attempt, retry.attempt);
  assert.equal(readResult(retry.state, "fpg").step_attempt_id, first.attempt);
  assert.equal(readResult(retry.state, "derm").step_attempt_id, retry.attempt);
  assert.deepEqual(retry.state.completedMeasurements, ["skin"]);
});

test("ECG rejection, reset and successful retry preserve camera results and attempt IDs", () => {
  const data = { measurement: "cardio" };
  const { state: initial, attempt } = runCamera(null, "both", "success");
  const start = (state) => apply(apply(state, "select_measurement", data).state, "start_measurement", data).state;
  const rejected = apply(start(initial), "complete_measurement", { ...data, rejected: true });
  assert.deepEqual(rejected.events.map(e => e.type), ["measurement_results_ready"]);
  assert.deepEqual(rejected.events[0].results.find(r => r.type === "cardio"),
    { type: "cardio", completed: false, rejected: true });
  assert.deepEqual(rejected.state.completedZones, initial.completedZones);
  const reset = apply(start(rejected.state), "reset_measurement", data);
  assert.deepEqual(reset.events.map(e => e.type), ["measurement_reset"]);
  assert.deepEqual(reset.state.completedZones, initial.completedZones);
  const success = apply(start(reset.state), "complete_measurement", data);
  assert.deepEqual(success.events[0].results.find(r => r.type === "cardio"), { type: "cardio", completed: true });
  for (const { state } of [rejected, reset, success]) {
    for (const zone of ["derm", "fpg"]) {
      assert.equal(readResult(state, zone).step_attempt_id, attempt);
      assert.equal(readResult(state, zone).step_id, "camera");
    }
  }
  const result = (revision) => readResult(success.state, "cardio", revision);
  assert.equal(result(1).source, "simulated");
  assert.equal(result(1).step_id, "ecg");
  assert.match(result(1).step_attempt_id, /^[0-9a-f-]{36}$/);
  assert.equal(result(2).step_attempt_id, result(1).step_attempt_id);
  const retry = start(success.state);
  assert.equal(retry.resultAttempts.cardio, undefined);
  assert.equal(transitionScenario(retry, { intent: "complete_measurement", data: { measurement: "fpg" } }).events[0].status, "fail");
  const completed = apply(retry, "complete_measurement", data);
  assert.notEqual(readResult(completed.state, "cardio").step_attempt_id, result(1).step_attempt_id);
  assert.equal(apply(initial, "complete_measurement", { measurement: "fpg", rejected: true }).events[0].status, "fail");
});
