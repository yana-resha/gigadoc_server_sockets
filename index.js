const http = require("http");
const { installCameraChannel, closeCamera, handleCameraControl } = require("./lib/camera-channel");

const express = require("express");
const swaggerUi = require("swagger-ui-express");
const { WebSocketServer, WebSocket } = require("ws");

const {
  buildMeasurementSnapshot,
  buildVoiceStateMessage,
  fail,
} = require("./lib/protocol");
const { createOpenApiDocument } = require("./lib/openapi");
const { createScenarioState, transitionScenario } = require("./lib/state-machine");
const { transitionUnrestrictedScenario } = require("./lib/unrestricted-scenario");
const { validateMicrophoneActivation, validateMicrophoneBoundary, microphoneReady, microphoneError } = require("./lib/microphone");

const PORT = Number(process.env.PORT) || 8081;
const HOST = "127.0.0.1";
const WEBSOCKET_PATH = "/ws/frontend/v1";
const SCENARIO_START_DELAY_MS = 1_000;
const SESSION_RESTART_DELAY_MS = 250;
const MOCK_LISTENING_DELAY_MS = 700;
const MOCK_THINKING_DELAY_MS = Number(process.env.MOCK_REPLY_DELAY_MS) || 900;
const MOCK_REPLY_DURATION_MS = Number(process.env.MOCK_REPLY_DURATION_MS) || 400;
const IMMEDIATE_INTENTS = new Set(["start_session", "restart_session", "complete_measurement", "reset_measurement", "show_idle_warning", "end_session"]);

let sessionCounter = 0;
const clients = new Map();

const createSessionId = () => {
  sessionCounter += 1;

  return `vsp-mock-${Date.now()}-${sessionCounter}`;
};

const sendJson = (socket, message) => {
  if (socket.readyState !== WebSocket.OPEN) return false;

  const client = clients.get(socket);
  if (client?.microphoneInput && ["session_start", "session_end", "voice_state_changed", "voice_audio_chunk", "avatar_change", "voice_barge_guard"].includes(message.type)) {
    message = {
      ...message,
      input_id: message.input_id ?? client.microphoneInput.input_id,
      ...(!["session_start", "session_end"].includes(message.type) ? { playback_epoch: message.playback_epoch ?? client.microphoneInput.playbackEpoch ?? 0 } : {}),
    };
  }
  socket.send(JSON.stringify(message));
  if (client && message.type === "session_start") client.frontendSessionActive = true;
  if (client && message.type === "session_end") {
    client.frontendSessionActive = false;
    client.microphoneInput = null;
  }
  if (["camera_start", "camera_state", "camera_access", "measurement_snapshot"].includes(message.type)) return true;
  console.log("➡️ ", message.type === "voice_audio_chunk" ? { type: message.type, input_id: message.input_id, playback_epoch: message.playback_epoch, turn_id: message.turn_id, bytes: Buffer.byteLength(message.data, "base64"), end: message.end }
    : message.type === "voice_reply_error" ? { type: message.type, input_id: message.input_id, playback_epoch: message.playback_epoch, turn_id: message.turn_id, error_code: message.error_code, has_answer_text: !!message.answer_text } : message);

  return true;
};

const sendVoiceState = (socket, state, scope) => sendJson(socket, buildVoiceStateMessage(state,
  scope ? { input_id: scope.input_id, playback_epoch: scope.playback_epoch } : undefined));

const sendEvents = (socket, events) => {
  events.forEach((event) => {
    sendJson(socket, event);
    if (event.type === "session_end") sendVoiceState(socket, "waiting");
  });
};

const clearTimers = (client) => {
  client.timers.forEach(clearTimeout);
  client.timers.clear();
  client.microphoneReply = null;
  client.deferredMicrophoneReply = null;
};

const schedule = (client, callback, delayMs) => {
  const timer = setTimeout(() => {
    client.timers.delete(timer);
    callback();
  }, delayMs);

  client.timers.add(timer);
};

const sendMeasurementSnapshot = (socket, client) => {
  client.snapshotRevision += 1;

  return sendJson(
    socket,
    buildMeasurementSnapshot(
      client.sessionId,
      client.scenario?.completedMeasurements ?? [],
      client.snapshotRevision,
      client.scenario,
    ),
  );
};

const resetClientSession = (socket) => {
  const client = clients.get(socket);
  if (!client) return false;

  clearTimers(client);
  closeCamera(client);
  client.restartVersion += 1;
  client.pendingTurn = false;
  client.sessionId = null;
  client.scenario = null;
  client.snapshotRevision = 0;
  const sent = sendJson(socket, { status: "ok", type: "session_end" });
  sendVoiceState(socket, "waiting");
  return sent;
};

const startCycle = (socket, declineMeasurements = false) => {
  const client = clients.get(socket);
  if (!client || socket.readyState !== WebSocket.OPEN) return null;

  clearTimers(client);
  client.pendingTurn = false;
  closeCamera(client);
  client.sessionId = createSessionId();
  client.scenario = createScenarioState(client.sessionId);
  client.snapshotRevision = 0;

  sendJson(socket, { status: "ok", type: "session_start" });
  sendVoiceState(socket, "waiting");
  sendMeasurementSnapshot(socket, client);
  schedule(client, () => {
    handleMockUserIntent(socket, client, {
      intent: declineMeasurements ? "decline_measurements" : "begin_measurements",
    });
  }, SCENARIO_START_DELAY_MS);

  console.log(`🎬 Cycle запущен для сессии ${client.sessionId}`);

  return client.sessionId;
};

const restartCycle = async (socket, declineMeasurements = false) => {
  const client = clients.get(socket);
  if (!client) return null;

  resetClientSession(socket);
  client.restartVersion += 1;
  const restartVersion = client.restartVersion;

  await new Promise((resolve) => setTimeout(resolve, SESSION_RESTART_DELAY_MS));
  if (client.restartVersion !== restartVersion) return null;

  return startCycle(socket, declineMeasurements);
};

const handleMockUserIntent = (socket, client, payload) => {
  const unrestricted = payload?.unrestricted === true;
  if (unrestricted || ["restart_session", "end_session"].includes(payload?.intent)) {
    clearTimers(client);
    client.pendingTurn = false;
  }

  if (client.pendingTurn) {
    sendJson(socket, fail(client.sessionId, "invalid_transition", "Дождитесь завершения mock-ответа."));

    return;
  }

  const previousSessionId = client.scenario?.sessionId ?? null;
  const transition = unrestricted ? transitionUnrestrictedScenario : transitionScenario;
  const result = transition(client.scenario, payload, { createSessionId });
  if (result.events.some((event) => event.status === "fail")) {
    sendEvents(socket, result.events);
    sendVoiceState(socket, "waiting");

    return;
  }

  const previousCamera = client.scenario?.camera;
  const nextCamera = result.state?.camera;
  if (previousCamera && (previousCamera.step_attempt_id !== nextCamera?.step_attempt_id || nextCamera.analyzing)) {
    closeCamera(client, true);
  }
  client.scenario = result.state;
  client.sessionId = result.state?.sessionId ?? null;
  const createdSession = Boolean(client.sessionId &&
    (client.sessionId !== previousSessionId || !client.frontendSessionActive));
  // A replacement click may reuse a session whose delayed start was never sent.
  if (createdSession && !result.events.some((event) => event.type === "session_start")) {
    result.events.unshift({ status: "ok", type: "session_start" });
  }

  const deliverResult = () => {
    if (unrestricted) {
      if (!result.events.length) return;
      // Start/reset before fixture data and navigation, preserving wire order.
      sendEvents(socket, result.events.filter((event) => ["session_start", "session_end"].includes(event.type)));
      if (client.sessionId) {
        if (createdSession) client.snapshotRevision = 0;
        sendMeasurementSnapshot(socket, client);
      }
      for (const event of result.events) {
        if (event.type === "camera_state") event.snapshot_revision = client.snapshotRevision;
      }
      sendEvents(socket, result.events.filter((event) => !["session_start", "session_end"].includes(event.type)));
    } else {
      if (createdSession) {
        client.snapshotRevision = 0;
        sendEvents(socket, result.events.filter((event) => ["session_start", "session_end"].includes(event.type)));
      }
      if (createdSession || result.events.some((event) => ["measurement_selected", "measurement_started", "measurement_results_ready", "measurement_reset"].includes(event.type))) {
        sendMeasurementSnapshot(socket, client);
      }
      sendEvents(socket, result.events.filter((event) => !createdSession || !["session_start", "session_end"].includes(event.type)));
    }
    sendVoiceState(socket, "waiting");
  };

  if (unrestricted || IMMEDIATE_INTENTS.has(payload.intent)) {
    deliverResult();
    return;
  }

  // Statuses precede the first session_start, just as on the production backend.
  client.pendingTurn = true;
  sendVoiceState(socket, "listening");
  schedule(client, () => {
    sendVoiceState(socket, "thinking");
    schedule(client, () => {
      client.pendingTurn = false;
      deliverResult();
    }, MOCK_THINKING_DELAY_MS);
  }, MOCK_LISTENING_DELAY_MS);
};

// A short silent PCM reply exercises the real playback/eos path; this is not TTS.
const scheduleMicrophoneReply = (socket, client) => {
  const input = client.microphoneInput;
  if (!input) return;
  if (client.avatarState?.inputReady !== true) {
    client.deferredMicrophoneReply = { input_id: input.input_id, playback_epoch: input.playbackEpoch };
    return;
  }
  const epoch = input.playbackEpoch;
  const inputId = input.input_id;
  const version = client.restartVersion;
  const task = { input_id: inputId, playback_epoch: epoch, turn_id: `${inputId}-reply-${++input.replySeq}` };
  client.microphoneReply = task;
  // Processing starts with a real mock task, never just because PCM or a VAD marker arrived.
  sendVoiceState(socket, "thinking", task);
  schedule(client, () => {
    if (client.microphoneInput !== input || !client.frontendSessionActive || input.playbackEpoch !== epoch || client.restartVersion !== version) return;
    if (client.microphoneReply === task) client.microphoneReply = null;
    sendJson(socket, { status: "ok", type: "voice_audio_chunk", input_id: inputId, playback_epoch: epoch,
      turn_id: task.turn_id, sentence_index: 1, chunk_index: 1,
      data: Buffer.alloc(Math.round(24000 * 2 * MOCK_REPLY_DURATION_MS / 1000)).toString("base64"), end: true });
    // The task's original scope also applies to completion; never retag a late callback.
    if (!client.microphoneReply) sendVoiceState(socket, "waiting", task);
  }, MOCK_THINKING_DELAY_MS);
};

const flushDeferredMicrophoneReply = (socket, client) => {
  const pending = client.deferredMicrophoneReply;
  const avatar = client.avatarState;
  if (!pending || !client.frontendSessionActive || !avatar?.inputReady || avatar.isSpeaking || avatar.hasPendingReply || client.microphoneReply) return;
  client.deferredMicrophoneReply = null;
  if (pending.input_id === client.microphoneInput?.input_id && pending.playback_epoch === client.microphoneInput.playbackEpoch)
    scheduleMicrophoneReply(socket, client);
};

// Activation is an intent from frontend, not a frontend-owned session_start.
const handleMicrophoneActivation = (socket, client, payload) => {
  const rejection = validateMicrophoneActivation(payload);
  if (rejection) {
    sendJson(socket, microphoneError(payload?.input_id, rejection));
    return;
  }
  const previous = client.microphoneInput;
  if (previous?.input_id === payload.input_id) {
    if (previous.wake_text !== payload.wake_text) {
      sendJson(socket, microphoneError(payload.input_id, "input_conflict"));
      return;
    }
    // Retries acknowledge the same input without replaying session/greeting.
    if (!previous.muted) sendJson(socket, microphoneReady(previous));
    return;
  }
  if (client.usedMicrophoneInputs.has(payload.input_id)) {
    sendJson(socket, microphoneError(payload.input_id, "input_closed"));
    return;
  }
  if (client.scenario?.sessionId || client.frontendSessionActive) {
    sendJson(socket, microphoneError(payload.input_id, "session_active"));
    return;
  }
  if (client.usedMicrophoneInputs.size >= 1024) {
    sendJson(socket, microphoneError(payload.input_id, "input_limit"));
    return;
  }

  clearTimers(client);
  closeCamera(client);
  client.restartVersion += 1;
  client.pendingTurn = false;
  client.sessionId = createSessionId();
  client.scenario = createScenarioState(client.sessionId);
  client.snapshotRevision = 0;
  client.microphoneInput = { input_id: payload.input_id, wake_text: payload.wake_text, samplesReceived: 0, speechSeq: 0, speechOpen: false, playbackEpoch: 0, replySeq: 0, bargeGuard: false, streamIndex: 0, readyEpoch: 0, finalizedSamples: 0, lastSubmittedSpeechSeq: 0, asrFailed: false, muted: false, muteRequests: new Map() };
  client.usedMicrophoneInputs.add(payload.input_id);
  sendJson(socket, { status: "ok", type: "session_start" });
  // Simulated ASR readiness. No ASR or TTS provider runs in this local stub.
  sendJson(socket, microphoneReady(client.microphoneInput));
  scheduleMicrophoneReply(socket, client);
};

const openApiDocument = createOpenApiDocument({
  host: HOST,
  port: PORT,
  webSocketPath: WEBSOCKET_PATH,
});
const app = express();

app.get("/", (_request, response) => {
  response.json({
    status: "ok",
    websocket: `ws://${HOST}:${PORT}${WEBSOCKET_PATH}`,
    swagger: `http://${HOST}:${PORT}/api-docs`,
  });
});

app.get("/openapi.json", (_request, response) => response.json(openApiDocument));
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openApiDocument));

const getConnectedSockets = () =>
  [...clients.keys()].filter((socket) => socket.readyState === WebSocket.OPEN);

app.get("/cycle", async (_request, response) => {
  const sockets = getConnectedSockets();
  if (sockets.length === 0) {
    response.status(409).json({
      status: "frontend_not_connected",
      message: "Сначала подключите frontend к WebSocket, затем повторно вызовите /cycle.",
    });

    return;
  }

  const sessionIds = (await Promise.all(sockets.map((socket) => restartCycle(socket)))).filter(Boolean);
  response.json({ status: "started", clients: sessionIds.length });
});

app.post("/decline-measurements", async (_request, response) => {
  const sockets = getConnectedSockets();
  if (sockets.length === 0) {
    response.status(409).json({
      status: "frontend_not_connected",
      message: "Сначала подключите frontend к WebSocket, затем повторно вызовите /decline-measurements.",
    });

    return;
  }

  const sessionIds = (
    await Promise.all(sockets.map((socket) => restartCycle(socket, true)))
  ).filter(Boolean);
  response.json({ status: "started", scenario: "measurements_declined", clients: sessionIds.length });
});

// Local fault injection for browser acceptance; never connects a real ASR.
app.post("/mock/asr/fail", (request, response) => {
  let affected = 0;
  for (const [socket, client] of clients) {
    const input = client.microphoneInput;
    if (!input || input.muted || !client.frontendSessionActive) continue;
    input.asrFailed = true;
    input.failNextRecovery = request.query.mode === "retry_error";
    input.silenceNextRecovery = request.query.mode === "timeout";
    sendJson(socket, { ...microphoneError(input.input_id, "asr_disconnected"), stream_index: input.streamIndex, recoverable: true });
    affected++;
  }
  response.json({ affected });
});

// Finish processing without audio, preserving the input/session and shared websocket.
app.post("/mock/reply/fail", (request, response) => {
  const code = request.query.code || "agent_error";
  if (!["agent_error", "agent_timeout", "tts_error"].includes(code)) {
    response.status(400).json({ error: "Unsupported mock reply error code" }); return;
  }
  let affected = 0;
  for (const [socket, client] of clients) {
    const task = client.microphoneReply;
    if (!task || !client.frontendSessionActive ||
        task.input_id !== client.microphoneInput?.input_id ||
        task.playback_epoch !== client.microphoneInput.playbackEpoch) continue;
    const deferred = client.deferredMicrophoneReply;
    clearTimers(client);
    client.deferredMicrophoneReply = deferred;
    sendJson(socket, { status: "fail", type: "voice_reply_error", ...task, error_code: code,
      ...(code === "tts_error" ? { answer_text: "Тестовый ответ: этот текст сохранён, но его не удалось озвучить." } : {}) });
    sendVoiceState(socket, "listening", task);
    flushDeferredMicrophoneReply(socket, client);
    affected++;
  }
  response.json({ affected });
});

app.post("/reset", (_request, response) => {
  const resetClients = getConnectedSockets().filter(resetClientSession).length;
  response.json({ status: "reset", clients: resetClients });
});

const server = http.createServer(app);
const webSocketServer = new WebSocketServer({ noServer: true });
installCameraChannel(server, webSocketServer, WEBSOCKET_PATH, clients);

webSocketServer.on("connection", (socket) => {
  const client = {
    restartVersion: 0,
    sessionId: null,
    scenario: null,
    snapshotRevision: 0,
    pendingTurn: false,
    frontendSessionActive: false,
    microphoneInput: null,
    microphoneReply: null,
    deferredMicrophoneReply: null,
    avatarState: null,
    usedMicrophoneInputs: new Set(),
    timers: new Set(),
  };
  clients.set(socket, client);
  sendVoiceState(socket, "waiting");
  console.log("✅ Frontend подключён и ожидает активации или mock-команды");

  const sendCameraEvent = event => sendJson(socket, event);
  const sendCameraSnapshot = () => sendMeasurementSnapshot(socket, client);
  const endCapture = action => handleMockUserIntent(socket, client, {
    intent: "camera",
    unrestricted: true,
    data: { action, step_attempt_id: client.scenario.camera.step_attempt_id },
  });

  socket.on("message", (rawMessage, isBinary) => {
    if (isBinary) {
      const input = client.microphoneInput;
      if (!input || input.muted || !client.frontendSessionActive) {
        sendJson(socket, microphoneError(input?.input_id, "input_not_ready"));
      } else if (!rawMessage.length || rawMessage.length % 2 || rawMessage.length > 65536) {
        sendJson(socket, microphoneError(input.input_id, "invalid_pcm"));
      } else {
        // Raw PCM is counted, never retained or logged. This stub does not perform ASR.
        if (input.samplesReceived === 0) console.info("🎤 Первый PCM микрофона принят", { input_id: input.input_id, sample_rate: 16000 });
        input.samplesReceived += rawMessage.length / 2;
        if (input.recoveredPending && !input.asrFailed) {
          input.recoveredPending = false;
          input.lastSubmittedSpeechSeq = input.speechSeq;
          // Simulate ASR full for a VAD-end that was queued when the old ASR failed.
          const streamIndex = input.streamIndex, epoch = input.playbackEpoch;
          schedule(client, () => {
            if (client.microphoneInput !== input || input.streamIndex !== streamIndex || input.playbackEpoch !== epoch || input.asrFailed || input.muted) return;
            input.finalizedSamples = input.samplesReceived;
            sendJson(socket, { status: "ok", type: "microphone_checkpoint", input_id: input.input_id, stream_index: input.streamIndex, finalized_samples: input.finalizedSamples });
            scheduleMicrophoneReply(socket, client);
          }, 0);
        }
      }
      return;
    }
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch {
      console.warn("⚠️ Frontend прислал невалидный JSON");

      return;
    }

    if (handleCameraControl(client, message, sendCameraEvent, sendCameraSnapshot, endCapture)) return;
    if (message?.type === "microphone_activate") {
      // Do not log locally recognized user text.
      handleMicrophoneActivation(socket, client, message.payload);
      return;
    }
    if (message?.type === "avatar_state") {
      const p = message.payload;
      if (typeof p?.inputReady === "boolean" && typeof p.hasPendingReply === "boolean" && typeof p.isSpeaking === "boolean") {
        client.avatarState = { inputReady: p.inputReady, hasPendingReply: p.hasPendingReply, isSpeaking: p.isSpeaking };
        flushDeferredMicrophoneReply(socket, client);
      }
      return;
    }
    if (["microphone_speech_started", "microphone_speech_ended", "microphone_interrupt"].includes(message?.type)) {
      const input = client.microphoneInput;
      const rejection = !client.frontendSessionActive ? "input_not_ready" : validateMicrophoneBoundary(input, message.type, message.payload);
      if (rejection) {
        sendJson(socket, microphoneError(message.payload?.input_id, rejection));
        return;
      }
      const interrupt = message.type === "microphone_interrupt" || message.payload.interrupt === true;
      if (interrupt) {
        // The cancelled task keeps its original epoch; never retag an old callback.
        input.playbackEpoch = message.payload.playback_epoch;
        clearTimers(client);
        client.pendingTurn = false;
        input.muteRequests.clear();
        console.info("🛑 Отменены генерация/TTS прежней epoch (mock)", { input_id: input.input_id, playback_epoch: input.playbackEpoch });
      }
      if (message.type === "microphone_interrupt") return;
      input.speechOpen = message.type === "microphone_speech_started";
      input.speechSeq = message.payload.speech_seq;
      console.info(input.speechOpen ? "🎤 Начало речи принято" : "🎤 Конец речи принят; ASR в стабе нет", { ...message.payload });
      if (!input.speechOpen && !input.asrFailed && input.speechSeq > input.lastSubmittedSpeechSeq) {
        input.lastSubmittedSpeechSeq = input.speechSeq;
        input.finalizedSamples = input.samplesReceived;
        sendJson(socket, { status: "ok", type: "microphone_checkpoint", input_id: input.input_id, stream_index: input.streamIndex, finalized_samples: input.finalizedSamples });
        // Simulate processing only after the ordered PCM tail and VAD end.
        if (![...input.muteRequests.values()].some(request => request.has_question && !request.submitted)) {
          if (client.avatarState?.inputReady === true) clearTimers(client);
          scheduleMicrophoneReply(socket, client);
        }
      }
      return;
    }
    if (message?.type === "microphone_resume") {
      const p = message.payload, input = client.microphoneInput;
      if (!input || p?.input_id !== input.input_id || !client.frontendSessionActive) {
        sendJson(socket, microphoneError(p?.input_id, "input_not_ready"));
      } else if (p.stream_index === input.streamIndex && !input.muted && p.playback_epoch === input.readyEpoch) {
        sendJson(socket, microphoneReady(input));
      } else if (p.recovery) {
        const r = p.recovery;
        if (!input.asrFailed || input.muted || p.stream_index !== input.streamIndex + 1 || !Number.isSafeInteger(p.playback_epoch) || p.playback_epoch < input.playbackEpoch ||
            r.previous_stream_index !== input.streamIndex || !Number.isSafeInteger(r.samples_sent) || r.samples_sent > input.samplesReceived || r.samples_sent < input.finalizedSamples ||
            !Number.isSafeInteger(r.speech_seq) || r.speech_seq < input.speechSeq || typeof r.speech_open !== "boolean") {
          sendJson(socket, microphoneError(p.input_id, "invalid_recovery")); return;
        }
        input.readyRecovery = { previous_stream_index: input.streamIndex, finalized_samples: input.finalizedSamples };
        if (p.playback_epoch > input.playbackEpoch) { clearTimers(client); client.pendingTurn = false; input.playbackEpoch = p.playback_epoch; }
        input.streamIndex = p.stream_index; input.readyEpoch = p.playback_epoch;
        input.samplesReceived = 0; input.finalizedSamples = 0; input.speechSeq = r.speech_seq; input.speechOpen = r.speech_open;
        input.recoveredPending = !r.speech_open && r.speech_seq > input.lastSubmittedSpeechSeq;
        if (input.failNextRecovery) {
          input.failNextRecovery = false;
          sendJson(socket, { ...microphoneError(input.input_id, "asr_reconnect_failed"), stream_index: input.streamIndex, recoverable: true });
        } else if (!input.silenceNextRecovery) {
          input.asrFailed = false;
          console.info("🎤 ASR восстановлен; принятые вопросы сохранены (mock)", { input_id: input.input_id, stream_index: input.streamIndex, checkpoint: input.readyRecovery.finalized_samples });
          sendJson(socket, microphoneReady(input));
        }
      } else if (!input.muted || p.stream_index !== input.streamIndex + 1 || p.playback_epoch !== input.playbackEpoch) {
        sendJson(socket, microphoneError(p.input_id, "invalid_resume"));
      } else {
        input.readyRecovery = null; input.asrFailed = false;
        input.streamIndex = p.stream_index; input.readyEpoch = p.playback_epoch;
        input.samplesReceived = 0; input.finalizedSamples = 0; input.lastSubmittedSpeechSeq = 0; input.speechSeq = 0; input.speechOpen = false; input.muted = false;
        console.info("🎤 Открыт свежий mock ASR в прежней сессии", { input_id: input.input_id, stream_index: input.streamIndex });
        sendJson(socket, microphoneReady(input));
      }
      return;
    }
    if (message?.type === "microphone_mute_submit") {
      const p = message.payload, input = client.microphoneInput;
      const request = input?.input_id === p?.input_id ? input.muteRequests.get(p.stream_index) : null;
      if (!request || request.submitted) return; // An already-consumed/superseded question cannot run twice.
      if (!request.has_question || typeof p.interrupt !== "boolean" || !Number.isSafeInteger(p.playback_epoch) || p.playback_epoch !== input.playbackEpoch + (p.interrupt ? 1 : 0)) {
        sendJson(socket, microphoneError(p?.input_id, "invalid_mute_submit"));
      } else {
        // One recognition buffer, including any input deferred while the avatar changes.
        for (const item of input.muteRequests.values()) item.submitted = true;
        if (p.interrupt) { input.playbackEpoch = p.playback_epoch; clearTimers(client); client.pendingTurn = false; }
        scheduleMicrophoneReply(socket, client);
        console.info("🎤 Сохранённый при mute вопрос обработан один раз (mock)", { input_id: input.input_id, playback_epoch: input.playbackEpoch });
      }
      return;
    }
    if (message?.type === "microphone_stop") {
      const p = message.payload, input = client.microphoneInput;
      if (!p || !Number.isSafeInteger(p.stream_index) || !["muted", "stopped", "error"].includes(p.reason)) {
        sendJson(socket, microphoneError(p?.input_id, "invalid_stop"));
      } else if (input?.input_id === p.input_id) {
        if (p.reason === "muted") {
          const old = input.muteRequests.get(p.stream_index);
          if (old) { sendJson(socket, old.message); return; }
          if (p.stream_index !== input.streamIndex || input.muted || p.samples_sent !== input.samplesReceived || p.speech_seq !== input.speechSeq || !Number.isSafeInteger(p.playback_epoch) || p.playback_epoch < input.playbackEpoch) {
            sendJson(socket, microphoneError(p.input_id, "invalid_mute")); return;
          }
          // Real backend snapshots accepted ASR text/candidate, rejects late callbacks, then closes ASR.
          // Stub has no recognizer: an open VAD utterance with PCM stands in for accepted text.
          const hasQuestion = input.speechOpen && input.samplesReceived > 0 && !input.bargeGuard;
          if (p.playback_epoch > input.playbackEpoch) {
            // Mute discarded unsent audio/markers; retain an already-decided local cancellation.
            input.playbackEpoch = p.playback_epoch; clearTimers(client); client.pendingTurn = false;
          }
          input.muted = true; input.speechOpen = false; input.asrFailed = false; input.readyRecovery = null;
          const result = { status: "ok", type: "microphone_muted", input_id: input.input_id, stream_index: input.streamIndex, playback_epoch: input.playbackEpoch, has_question: hasQuestion };
          input.muteRequests.set(input.streamIndex, { message: result, has_question: hasQuestion, submitted: false });
          console.info("🎤 ASR закрыт; сессия и ответ сохранены (mock)", { input_id: input.input_id, has_question: hasQuestion });
          sendJson(socket, result);
        } else {
          if (p.stream_index !== input.streamIndex) return;
          console.info("🎤 Голосовой ввод остановлен фронтом", { input_id: p.input_id, reason: p.reason });
          resetClientSession(socket);
        }
      } else if (!client.usedMicrophoneInputs.has(p.input_id)) {
        sendJson(socket, microphoneError(p.input_id, "input_not_ready"));
      }
      return;
    }
    if (message?.type === "app_switch") {
      resetClientSession(socket);
      return;
    }
    console.log("⬅️ ", message);
    if (message?.type === "mock_user_intent") {
      handleMockUserIntent(socket, client, message.payload);
    }
  });

  socket.on("close", () => {
    clearTimers(client);
    closeCamera(client);
    clients.delete(socket);
  });
  socket.on("error", (error) => console.error("❌ WebSocket:", error));
});

server.listen(PORT, HOST, () => {
  console.log(`🚀 VSP WebSocket stub: ws://${HOST}:${PORT}${WEBSOCKET_PATH}`);
  console.log(`📚 Swagger: http://${HOST}:${PORT}/api-docs`);
});
