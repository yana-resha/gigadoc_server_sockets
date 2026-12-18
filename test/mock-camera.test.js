const assert = require("node:assert/strict");
const test = require("node:test");
const { mockCamera, feedback, HINTS } = require("../lib/mock-camera");
const { createScenarioState } = require("../lib/state-machine");
const { handleCameraControl } = require("../lib/camera-channel");

const initial = () => mockCamera(createScenarioState("mock")).state;
const apply = (state, action, data) =>
  mockCamera(state, { action, step_attempt_id: state.camera.step_attempt_id, ...data });

test("both flags and all Derm hints are independent of FPG progress", () => {
  let state = apply(initial(), "start").state;
  for (const hint of [...HINTS, null]) {
    const result = apply(state, "hint", { hint });
    assert.deepEqual(result.events, []);
    state = result.state;
    const frame = feedback(state.camera, 1);
    assert.equal(frame.fpg.ok, true);
    assert.equal(frame.derm.ok, false);
    assert.equal(frame.derm.hint, hint);
  }
  const photo = apply(state, "photo").state;
  assert.equal(feedback(photo.camera, 2).derm.ok, true);
  assert.equal(feedback(photo.camera, 3).fpg.progress, 0.75);
  assert.equal(apply(photo, "hint", { hint: "MOVE_LEFT" }).events[0].status, "fail");
});

test("after FPG finishes its last progress is acknowledged once, then retry preserves success", () => {
  const state = apply(initial(), "progress", { progress: 1 }).state;
  const first = feedback(state.camera, 1);
  assert.equal(first.fpg.progress, 1);
  assert.equal(first.stop_capture, false);
  assert.equal(feedback(state.camera, 2).fpg, null);
  const partial = apply(state, "failure");
  assert.deepEqual(partial.events[0].retry_zones, ["derm"]);
  const retry = mockCamera(partial.state, { mode: "derm" }).state;
  assert.notEqual(retry.camera.step_attempt_id, state.camera.step_attempt_id);
  assert.equal(feedback(retry.camera, 1).fpg, null);
  const analysis = apply(retry, "analysis");
  assert.equal(analysis.events[0].phase, "awaiting_result");
  assert.deepEqual(apply(analysis.state, "success").state.completedZones, ["fpg", "derm"]);
});

test("controls and tickets are scoped to one attempt", () => {
  const client = { scenario: initial() };
  const events = [];
  const ready = (payload) =>
    handleCameraControl(client, { type: "camera_ready", payload }, (event) => events.push(event));
  const target = {
    session_id: client.scenario.cameraSessionId,
    step_attempt_id: client.scenario.camera.step_attempt_id,
  };
  ready({ ...target, step_attempt_id: "old" });
  assert.equal(events.length, 0);
  ready(target);
  ready(target);
  assert.equal(events[0].stream.ticket, events[1].stream.ticket);
  assert.equal(events[0].stream.path, "/ws/camera/fpg/v1");
  client.access.expires = 0;
  ready(target);
  assert.notEqual(events[0].stream.ticket, events[2].stream.ticket);
});

test("video acknowledges arbitrary binary without decoding, rejects replay and closes independently", async (t) => {
  const { once } = require("node:events");
  const { createServer } = require("node:http");
  const { WebSocket, WebSocketServer } = require("ws");
  const { installCameraChannel, closeCamera } = require("../lib/camera-channel");
  const server = createServer();
  const client = { scenario: mockCamera(createScenarioState("mock"), { mode: "derm" }).state };
  const clients = new Map([["main", client]]);
  installCameraChannel(server, new WebSocketServer({ noServer: true }), "/ws/frontend/v1", clients);
  const sockets = [];
  t.after(() => {
    sockets.forEach((socket) => socket.terminate());
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let access;
  const step_attempt_id = client.scenario.camera.step_attempt_id;
  handleCameraControl(
    client,
    {
      type: "camera_ready",
      payload: {
        session_id: client.scenario.cameraSessionId,
        step_attempt_id,
      },
    },
    (event) => {
      access = event.stream;
    },
  );
  async function connect() {
    const socket = new WebSocket("ws://127.0.0.1:" + server.address().port + access.path);
    sockets.push(socket);
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "fpg_attach", step_attempt_id, ticket: access.ticket }));
    return socket;
  }
  const socket = await connect();
  const receive = async () => JSON.parse((await once(socket, "message"))[0].toString());
  assert.equal((await receive()).type, "derm_ready");
  const replay = await connect();
  await once(replay, "close");
  for (const n of [1, 2]) {
    socket.send(Buffer.of(n));
    const reply = await receive();
    assert.equal(reply.type, "camera_feedback");
    assert.equal(reply.frame_no, n);
    assert.equal(reply.fpg, null);
    assert.equal(reply.step_attempt_id, step_attempt_id);
  }
  closeCamera(client);
  await once(socket, "close");
  assert.ok(client.scenario.sessionId);
});

test("late controls cannot alter a replacement attempt, including a retry of the same mode", () => {
  const previous = initial();
  const next = apply(previous, "open", { mode: "both" }).state;
  const stale = apply(next, "failure", { step_attempt_id: previous.camera.step_attempt_id });
  assert.equal(stale.events[0].status, "fail");
  assert.deepEqual(stale.state, next);
  const canceled = apply(next, "cancel");
  assert.equal(canceled.events[0].outcome, "canceled");
  assert.equal(canceled.state.camera, null);
  assert.deepEqual(canceled.state.completedZones, []);
});

test("after a partial Derm success only FPG needs to be retried", () => {
  const partial = apply(initial(), "partial_derm");
  assert.deepEqual(partial.events[0].retry_zones, ["fpg"]);
  const retry = mockCamera(partial.state, { mode: "fpg" }).state;
  assert.equal(feedback(retry.camera, 1).derm, null);
  assert.deepEqual(apply(retry, "success").state.completedZones, ["derm", "fpg"]);
});
