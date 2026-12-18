const { randomUUID } = require("node:crypto");
const { WebSocketServer } = require("ws");
const { feedback } = require("./mock-camera");

const ATTACH_TTL_MS = 15_000;
const CAMERA_PATH = "/ws/camera/fpg/v1";
const MAX_FRAME_BYTES = 1024 * 1024;

function closeCamera(client, transitioning = false) {
  client.access = null;
  const video = client.video;
  client.video = null;
  if (!video) return;
  // Detach immediately. Let the client receive the main-channel state and close first.
  if (transitioning) setTimeout(() => video.close(), 1000).unref();
  else video.close();
}

function handleCameraControl(client, message, send, snapshot, failCapture) {
  if (!["camera_ready", "camera_error", "camera_cancel", "camera_sync"].includes(message?.type)) return false;
  const camera = client.scenario?.camera;
  const session_id = client.scenario?.cameraSessionId;
  if (
    !camera ||
    message.payload?.session_id !== session_id ||
    message.payload.step_attempt_id !== camera.step_attempt_id
  )
    return true;
  const target = { status: "ok", session_id, step_attempt_id: camera.step_attempt_id };
  if (message.type === "camera_ready") {
    if (camera.analyzing || client.video) return true;
    const now = Date.now();
    if (!client.access || client.access.expires <= now) {
      client.access = { ticket: randomUUID(), expires: now + ATTACH_TTL_MS };
    }
    send({
      ...target,
      type: "camera_access",
      stream: { path: CAMERA_PATH, ticket: client.access.ticket, attach_ttl_ms: client.access.expires - now },
    });
  } else if (message.type === "camera_sync") {
    const zones = {};
    if (camera.zones.includes("fpg"))
      zones.fpg = { state: camera.progress === 1 ? "completed" : "streaming" };
    if (camera.zones.includes("derm"))
      zones.derm = { state: camera.analyzing || camera.photo ? "processing" : "waiting_frame" };
    send({
      ...target,
      type: "camera_state",
      seq: ++camera.seq,
      snapshot_revision: client.snapshotRevision,
      phase: camera.analyzing ? "awaiting_result" : "running",
      zones,
      outcome: null,
      retry_zones: [],
    });
    snapshot();
  } else failCapture(message.type === "camera_cancel" ? "cancel" : "failure");
  return true;
}

function installCameraChannel(server, main, mainPath, clients) {
  const video = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  server.on("upgrade", (request, socket, head) => {
    const channel =
      request.url === CAMERA_PATH ? video : request.url?.split("?")[0] === mainPath ? main : null;
    if (!channel) return socket.destroy();
    channel.handleUpgrade(request, socket, head, (ws) => channel.emit("connection", ws, request));
  });
  video.on("connection", (socket) => bindCamera(socket, clients));
}

function consumeTicket(clients, attach) {
  if (attach?.type !== "fpg_attach" || typeof attach.ticket !== "string") return;
  for (const client of clients.values()) {
    if (
      !client.access ||
      client.access.ticket !== attach.ticket ||
      client.access.expires <= Date.now() ||
      client.scenario?.camera?.step_attempt_id !== attach.step_attempt_id
    )
      continue;
    client.access = null;
    return client;
  }
}

function bindCamera(socket, clients) {
  let owner;
  let frame = 0;
  const timeout = setTimeout(() => socket.close(), ATTACH_TTL_MS);
  socket.on("error", () => socket.close());
  socket.on("close", () => {
    clearTimeout(timeout);
    if (owner?.video === socket) owner.video = null;
  });
  socket.on("message", (data, binary) => {
    if (owner) {
      if (owner.video !== socket) return;
      if (!binary || !owner.scenario?.camera) return socket.close();
      // Ignore the entire binary payload. No decoding, forwarding, logging or storage.
      socket.send(JSON.stringify(feedback(owner.scenario.camera, ++frame)));
      return;
    }
    if (binary) return socket.close();
    let attach;
    try {
      attach = JSON.parse(data.toString());
    } catch {
      return socket.close();
    }
    owner = consumeTicket(clients, attach);
    if (!owner) return socket.close();
    clearTimeout(timeout);
    owner.video = socket;
    socket.send(
      JSON.stringify({
        type: owner.scenario.camera.zones.includes("fpg") ? "fpg_ready" : "derm_ready",
        step_attempt_id: attach.step_attempt_id,
        frame_scale: 1,
        jpeg_quality: 0.95,
        max_fps: 30,
        max_frame_bytes: MAX_FRAME_BYTES,
        max_in_flight: 1,
      }),
    );
  });
}

module.exports = { installCameraChannel, closeCamera, handleCameraControl };
