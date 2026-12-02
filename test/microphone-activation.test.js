const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { spawn } = require("node:child_process");
const { createServer } = require("node:net");
const path = require("node:path");
const { WebSocket } = require("ws");
const { validateMicrophoneActivation } = require("../lib/microphone");

const activation = (inputId = "input-one", overrides = {}) => ({
  type: "microphone_activate",
  payload: {
    input_id: inputId,
    wake_text: "Помощник привет, хочу измериться",
    sample_rate: 16000,
    channels: 1,
    encoding: "pcm_s16le",
    ...overrides,
  },
});

let server, port;
before(async () => {
  const reservation = createServer();
  await new Promise((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  server = spawn(process.execPath, ["index.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("stub startup timeout")), 5000);
    server.stdout.on("data", data => {
      if (data.toString().includes("VSP WebSocket stub:")) { clearTimeout(timeout); resolve(); }
    });
    server.once("exit", code => { clearTimeout(timeout); reject(new Error(`stub exited: ${code}`)); });
    server.once("error", reject);
  });
});
after(async () => {
  if (server && server.exitCode === null) {
    await new Promise(resolve => { server.once("exit", resolve); server.kill(); });
  }
});

async function connect(t, avatarReady = true) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/frontend/v1`);
  const messages = [], waiters = new Set();
  socket.on("message", raw => {
    messages.push(JSON.parse(raw));
    for (const check of waiters) check();
  });
  const until = predicate => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { waiters.delete(check); reject(new Error("messages timed out")); }, 5000);
    const check = () => {
      if (!predicate(messages)) return;
      clearTimeout(timeout); waiters.delete(check); resolve();
    };
    waiters.add(check); check();
  });
  t.after(() => new Promise(resolve => { socket.once("close", resolve); socket.close(); }));
  await until(items => items.length > 0);
  if (avatarReady) socket.send(JSON.stringify({ type: "avatar_state", payload: { inputReady: true, hasPendingReply: false, isSpeaking: false } }));
  return { socket, messages, until, send: value => socket.send(JSON.stringify(value)) };
}

test("activation validates fixed audio format and bounded nonempty identifiers/text", () => {
  assert.equal(validateMicrophoneActivation(activation().payload), null);
  for (const payload of [null, [], {},
    activation(" ").payload,
    activation("x".repeat(129)).payload,
    activation("id", { wake_text: " " }).payload,
    activation("id", { wake_text: "x".repeat(4097) }).payload,
    activation("id", { sample_rate: 48000 }).payload,
    activation("id", { channels: 2 }).payload,
    activation("id", { encoding: "wav" }).payload,
  ]) assert.notEqual(validateMicrophoneActivation(payload), null);
});

test("wake starts a backend session before readiness/greeting and does not navigate to measurements", async t => {
  const h = await connect(t);
  assert.deepEqual(h.messages.map(item => item.type), ["voice_state_changed"]);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready") && items.at(-1).state === "waiting");
  assert.deepEqual(h.messages.map(item => item.type), [
    "voice_state_changed", "session_start", "microphone_ready", "voice_state_changed", "voice_audio_chunk", "voice_state_changed",
  ]);
  assert.equal(h.messages[1].input_id, "input-one");
  assert.deepEqual(h.messages[2], {
    status: "ok", type: "microphone_ready", input_id: "input-one", stream_index: 0, playback_epoch: 0,
  });
  assert.equal(h.messages[3].state, "thinking");
  assert.deepEqual(h.messages.slice(3).filter(item => item.type === "voice_state_changed"), [
    { status: "ok", type: "voice_state_changed", state: "thinking", input_id: "input-one", playback_epoch: 0 },
    { status: "ok", type: "voice_state_changed", state: "waiting", input_id: "input-one", playback_epoch: 0 },
  ]);
  assert.equal(h.messages.some(item => item.type === "voice_interrupt"), false);
});

test("a retry acknowledges the same input without a second session or greeting", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send(activation());
  await h.until(items => items.filter(item => item.type === "microphone_ready").length === 2);
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
  assert.equal(h.messages.filter(item => item.state === "thinking").length, 1);
  h.send(activation("input-one", { wake_text: "different text" }));
  await h.until(items => items.some(item => item.error_code === "input_conflict"));
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
});

test("another input cannot silently replace an active session", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send(activation("input-two"));
  await h.until(items => items.some(item => item.error_code === "session_active"));
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
  assert.equal(h.messages.at(-1).input_id, "input-two");
});

test("invalid activation produces an error without creating a session", async t => {
  const h = await connect(t);
  h.send(activation("invalid", { sample_rate: 24000 }));
  await h.until(items => items.some(item => item.type === "microphone_error"));
  assert.equal(h.messages.at(-1).error_code, "unsupported_audio_format");
  assert.equal(h.messages.some(item => item.type === "session_start"), false);
  h.send(activation("valid"));
  await h.until(items => items.some(item => item.type === "session_start"));
});

test("binary PCM is accepted only after activation and malformed frames are rejected", async t => {
  const h = await connect(t);
  h.socket.send(Buffer.alloc(1024));
  await h.until(items => items.some(item => item.error_code === "input_not_ready"));
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  const afterReady = h.messages.length;
  h.socket.send(Buffer.alloc(1024));
  h.socket.send(Buffer.alloc(3));
  await h.until(items => items.some(item => item.error_code === "invalid_pcm"));
  assert.equal(h.messages.slice(afterReady).filter(item => item.type === "microphone_error").length, 1);
});

test("reset closes the input; an old retry cannot revive it, and a fresh wake can start again", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  await fetch(`http://127.0.0.1:${port}/reset`, { method: "POST" });
  await h.until(items => items.some(item => item.type === "session_end"));
  assert.equal(h.messages.find(item => item.type === "session_end").input_id, "input-one");
  h.send(activation());
  await h.until(items => items.some(item => item.error_code === "input_closed"));
  h.send(activation("fresh-input", { wake_text: "Доктор здравствуйте" }));
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.input_id === "fresh-input"));
  assert.equal(h.messages.filter(item => item.type === "microphone_ready").at(-1).input_id, "fresh-input");
});

const boundary = (type, speechSeq, samplesSent, inputId = "input-one") => ({
  type, payload: { input_id: inputId, stream_index: 0, speech_seq: speechSeq, samples_sent: samplesSent,
    ...(type === "microphone_speech_started" ? { interrupt: false, playback_epoch: 0 } : {}),
  },
});

test("ordered PCM/start/tail/end validates sample counters and simulates processing only at the end", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready") && items.at(-1).state === "waiting");
  const startCount = h.messages.length;
  h.socket.send(Buffer.alloc(1024));
  h.send(boundary("microphone_speech_started", 1, 512));
  h.socket.send(Buffer.alloc(1024));
  h.send(boundary("microphone_speech_ended", 1, 1024));
  await h.until(items => items.slice(startCount).some(item => item.state === "thinking") && items.at(-1).state === "waiting");
  assert.equal(h.messages.some(item => item.type === "microphone_error"), false);
  h.socket.send(Buffer.alloc(1024));
  h.send(boundary("microphone_speech_started", 2, 1536));
  h.send(boundary("microphone_speech_ended", 2, 1536));
  await h.until(items => items.filter(item => item.state === "thinking").length === 3);
  assert.equal(h.messages.some(item => item.type === "voice_interrupt"), false);
});

test("stale input, incorrect counters and invalid VAD ordering cannot finalize a question", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send(boundary("microphone_speech_started", 1, 0, "old-input"));
  await h.until(items => items.some(item => item.error_code === "input_not_ready"));
  h.send(boundary("microphone_speech_ended", 1, 0));
  await h.until(items => items.some(item => item.error_code === "invalid_speech_order"));
  h.send(boundary("microphone_speech_started", 1, 512));
  await h.until(items => items.some(item => item.error_code === "samples_mismatch"));
  h.send({ ...boundary("microphone_speech_started", 1, 0), payload: { ...boundary("microphone_speech_started", 1, 0).payload, interrupt: true } });
  await h.until(items => items.some(item => item.error_code === "invalid_playback_epoch"));
});

test("microphone_stop closes ASR input and session and rejects old PCM before a fresh activation", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  const stop = { type: "microphone_stop", payload: { input_id: "input-one", stream_index: 0, reason: "stopped" } };
  h.send(stop);
  await h.until(items => items.some(item => item.type === "session_end"));
  assert.equal(h.messages.find(item => item.type === "session_end").input_id, "input-one");
  h.send(stop);
  h.socket.send(Buffer.alloc(1024));
  await h.until(items => items.some(item => item.error_code === "input_not_ready"));
  h.send(activation("fresh-input"));
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.input_id === "fresh-input"));
  h.send(boundary("microphone_speech_started", 1, 0, "fresh-input"));
  h.send(boundary("microphone_speech_ended", 1, 0, "fresh-input"));
  await h.until(items => items.some(item => item.state === "thinking" && item.input_id === "fresh-input"));
  assert.equal(h.messages.some(item => item.error_code === "samples_mismatch"), false);
});

test("interrupt during thinking cancels the old callback before any turn ID and keeps the session/input", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send({ ...boundary("microphone_speech_started", 1, 0), payload: { ...boundary("microphone_speech_started", 1, 0).payload, interrupt: true, playback_epoch: 1 } });
  h.send(boundary("microphone_speech_ended", 1, 0));
  await h.until(items => items.some(item => item.type === "voice_audio_chunk") && items.at(-1).state === "waiting");
  const audio = h.messages.filter(item => item.type === "voice_audio_chunk");
  assert.equal(audio.length, 1);
  assert.equal(audio[0].playback_epoch, 1);
  assert.equal(audio[0].input_id, "input-one");
  const states = h.messages.filter(item => item.type === "voice_state_changed" && item.input_id);
  assert.deepEqual(states.map(item => [item.state, item.playback_epoch]), [["thinking", 0], ["thinking", 1], ["waiting", 1]]);
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
  assert.equal(h.messages.some(item => item.type === "voice_interrupt"), false);
});

test("deferred interruption updates epoch inside the current utterance without a second speech_started", async t => {
  const h = await connect(t);
  h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send(boundary("microphone_speech_started", 1, 0));
  h.send({ type: "microphone_interrupt", payload: { input_id: "input-one", stream_index: 0, speech_seq: 1, samples_sent: 0, playback_epoch: 1 } });
  h.send(boundary("microphone_speech_ended", 1, 0));
  await h.until(items => items.some(item => item.type === "voice_audio_chunk"));
  assert.equal(h.messages.find(item => item.type === "voice_audio_chunk").playback_epoch, 1);
  assert.equal(h.messages.some(item => item.type === "microphone_error"), false);
});


const mute = (overrides = {}) => ({ type: "microphone_stop", payload: { input_id: "input-one", stream_index: 0, reason: "muted", speech_seq: 0, samples_sent: 0, playback_epoch: 0, ...overrides } });
const resume = (overrides = {}) => ({ type: "microphone_resume", payload: { input_id: "input-one", stream_index: 1, playback_epoch: 0, ...overrides } });
const submitMute = (overrides = {}) => ({ type: "microphone_mute_submit", payload: { input_id: "input-one", stream_index: 0, interrupt: true, playback_epoch: 1, ...overrides } });

test("mute with no new question keeps greeting/session alive, and unmute starts a fresh stream without another session", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send(mute());
  await h.until(items => items.some(item => item.type === "microphone_muted"));
  assert.equal(h.messages.find(item => item.type === "microphone_muted").has_question, false);
  await h.until(items => items.some(item => item.type === "voice_audio_chunk"));
  assert.equal(h.messages.some(item => item.type === "session_end" || item.type === "voice_interrupt"), false);
  h.send(resume());
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  h.socket.send(Buffer.alloc(1024));
  const start = boundary("microphone_speech_started", 1, 512); start.payload.stream_index = 1;
  const end = boundary("microphone_speech_ended", 1, 512); end.payload.stream_index = 1;
  h.send(start); h.send(end);
  await h.until(items => items.filter(item => item.type === "voice_audio_chunk").length === 2);
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
  assert.equal(h.messages.some(item => item.type === "microphone_error"), false);
});

test("mute snapshots mock accepted input without VAD end; frontend submission cancels exactly once in the same session", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.socket.send(Buffer.alloc(1024)); h.send(boundary("microphone_speech_started", 1, 512));
  const request = mute({ speech_seq: 1, samples_sent: 512 });
  h.send(request);
  await h.until(items => items.some(item => item.type === "microphone_muted"));
  assert.equal(h.messages.find(item => item.type === "microphone_muted").has_question, true);
  h.send(request); // Idempotent retry cannot generate a reply.
  await h.until(items => items.filter(item => item.type === "microphone_muted").length === 2);
  h.send(submitMute()); h.send(submitMute());
  await h.until(items => items.some(item => item.type === "voice_audio_chunk"));
  const audio = h.messages.filter(item => item.type === "voice_audio_chunk");
  assert.equal(audio.length, 1); assert.equal(audio[0].playback_epoch, 1);
  h.send(resume({ playback_epoch: 1 }));
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
  assert.equal(h.messages.some(item => item.type === "microphone_error" || item.type === "voice_interrupt"), false);
});

test("mute rejects PCM until unmute and validates old/new streams and counters", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send(mute({ samples_sent: 512 }));
  await h.until(items => items.some(item => item.error_code === "invalid_mute"));
  h.send(mute());
  await h.until(items => items.some(item => item.type === "microphone_muted"));
  h.socket.send(Buffer.alloc(1024));
  await h.until(items => items.some(item => item.error_code === "input_not_ready"));
  h.send(resume({ stream_index: 2 }));
  await h.until(items => items.some(item => item.error_code === "invalid_resume"));
  h.send(resume());
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  h.send(boundary("microphone_speech_started", 1, 0));
  await h.until(items => items.filter(item => item.error_code === "input_not_ready").length === 2);
});

test("mute carries a cancellation whose VAD marker was still unsent; discarded markers cannot revive the old greeting", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.send(mute({ playback_epoch: 1 }));
  await h.until(items => items.some(item => item.type === "microphone_muted"));
  assert.equal(h.messages.find(item => item.type === "microphone_muted").playback_epoch, 1);
  h.send(resume({ playback_epoch: 1 }));
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  const start = boundary("microphone_speech_started", 1, 0); start.payload.stream_index = 1; start.payload.playback_epoch = 1;
  const end = boundary("microphone_speech_ended", 1, 0); end.payload.stream_index = 1;
  h.send(start); h.send(end);
  await h.until(items => items.some(item => item.type === "voice_audio_chunk"));
  assert.deepEqual(h.messages.filter(item => item.type === "voice_audio_chunk").map(item => item.playback_epoch), [1]);
});

const recover = (overrides = {}) => ({ type: "microphone_resume", payload: { input_id: "input-one", stream_index: 1, playback_epoch: 0,
  recovery: { previous_stream_index: 0, samples_sent: 512, speech_seq: 1, speech_open: true }, ...overrides } });

test("ASR reconnect preserves session, reports finalized checkpoint and continues the current VAD sequence", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.socket.send(Buffer.alloc(1024)); h.send(boundary("microphone_speech_started", 1, 512));
  const fault = await fetch(`http://127.0.0.1:${port}/mock/asr/fail`, { method: "POST" }); assert.equal(fault.status, 200);
  await h.until(items => items.some(item => item.recoverable === true));
  h.send(recover());
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  assert.deepEqual(h.messages.find(item => item.type === "microphone_ready" && item.stream_index === 1).recovery, { previous_stream_index: 0, finalized_samples: 0 });
  h.socket.send(Buffer.alloc(1024));
  const end = boundary("microphone_speech_ended", 1, 512); end.payload.stream_index = 1; h.send(end);
  await h.until(items => items.some(item => item.type === "microphone_checkpoint" && item.stream_index === 1));
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
  assert.equal(h.messages.some(item => item.error_code === "invalid_speech_order" || item.error_code === "invalid_recovery" || item.type === "session_end"), false);
});

test("recovery keeps already-submitted question and late ready retry cannot generate it twice", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.socket.send(Buffer.alloc(1024)); h.send(boundary("microphone_speech_started", 1, 512)); h.send(boundary("microphone_speech_ended", 1, 512));
  await h.until(items => items.some(item => item.type === "microphone_checkpoint"));
  await fetch(`http://127.0.0.1:${port}/mock/asr/fail`, { method: "POST" });
  await h.until(items => items.some(item => item.recoverable));
  const request = recover({ recovery: { previous_stream_index: 0, samples_sent: 512, speech_seq: 1, speech_open: false } });
  h.send(request);
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  assert.equal(h.messages.find(item => item.type === "microphone_ready" && item.stream_index === 1).recovery.finalized_samples, 512);
  h.send(request);
  await h.until(items => items.filter(item => item.type === "microphone_ready" && item.stream_index === 1).length === 2);
  await h.until(items => items.some(item => item.type === "voice_audio_chunk"));
  assert.equal(h.messages.filter(item => item.type === "voice_audio_chunk").length, 1);
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
});

test("stub fault injection can fail the replacement ASR without closing the shared websocket", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  await fetch(`http://127.0.0.1:${port}/mock/asr/fail?mode=retry_error`, { method: "POST" });
  await h.until(items => items.some(item => item.recoverable));
  h.send(recover({ recovery: { previous_stream_index: 0, samples_sent: 0, speech_seq: 0, speech_open: false } }));
  await h.until(items => items.some(item => item.error_code === "asr_reconnect_failed"));
  assert.equal(h.socket.readyState, 1);
  assert.equal(h.messages.at(-1).stream_index, 1);
});

test("recovery finalizes an unsent VAD-end from the snapshot after replay, without waiting for another utterance", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready"));
  h.socket.send(Buffer.alloc(1024)); h.send(boundary("microphone_speech_started", 1, 512));
  await fetch(`http://127.0.0.1:${port}/mock/asr/fail`, { method: "POST" });
  await h.until(items => items.some(item => item.recoverable));
  h.send(recover({ recovery: { previous_stream_index: 0, samples_sent: 512, speech_seq: 1, speech_open: false } }));
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  h.socket.send(Buffer.alloc(1024));
  await h.until(items => items.some(item => item.type === "microphone_checkpoint" && item.stream_index === 1));
  await h.until(items => items.filter(item => item.state === "thinking").length === 2);
  assert.equal(h.messages.at(-1).type, "voice_state_changed");
  assert.equal(h.messages.at(-1).state, "thinking", "the recovered question starts a processing task");
  assert.equal(h.messages.at(-1).input_id, "input-one");
  assert.equal(h.messages.at(-1).playback_epoch, 0);
  assert.equal(h.messages.some(item => item.error_code === "invalid_recovery"), false);
});

test("raw PCM and speech-start do not begin another thinking; accepted VAD-end does", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.type === "microphone_ready") && items.at(-1).state === "waiting");
  const before = h.messages.length;
  h.socket.send(Buffer.alloc(1024)); h.send(boundary("microphone_speech_started", 1, 512));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.messages.length, before);
  h.send(boundary("microphone_speech_ended", 1, 512));
  await h.until(items => items.slice(before).some(item => item.state === "thinking"));
  assert.equal(h.messages.at(-1).playback_epoch, 0);
});

test("deferred mute question does not create thinking or cancel the current reply before submit", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.state === "thinking"));
  h.socket.send(Buffer.alloc(1024)); h.send(boundary("microphone_speech_started", 1, 512));
  h.send(mute({ speech_seq: 1, samples_sent: 512 }));
  await h.until(items => items.some(item => item.type === "microphone_muted"));
  h.send(resume());
  await h.until(items => items.some(item => item.type === "microphone_ready" && item.stream_index === 1));
  for (const type of ["microphone_speech_started", "microphone_speech_ended"]) {
    const marker = boundary(type, 1, 0); marker.payload.stream_index = 1; h.send(marker);
  }
  await h.until(items => items.some(item => item.type === "microphone_checkpoint" && item.stream_index === 1));
  assert.equal(h.messages.filter(item => item.state === "thinking").length, 1);
  await h.until(items => items.some(item => item.type === "voice_audio_chunk") && items.at(-1).state === "waiting");
  h.send(submitMute({ interrupt: false, playback_epoch: 0 }));
  await h.until(items => items.filter(item => item.type === "voice_audio_chunk").length === 2 && items.at(-1).state === "waiting");
  assert.equal(h.messages.filter(item => item.state === "thinking").length, 2);
  assert.equal(h.messages.some(item => item.type === "microphone_error"), false);
});

test("reply failure completes thinking without audio or session reset and permits another question", async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.state === "thinking"));
  const result = await fetch(`http://127.0.0.1:${port}/mock/reply/fail`, { method: "POST" });
  assert.equal(result.status, 200); assert.equal((await result.json()).affected, 1);
  await h.until(items => items.at(-1).state === "listening");
  assert.deepEqual(h.messages.at(-1), { status: "ok", type: "voice_state_changed", state: "listening", input_id: "input-one", playback_epoch: 0 });
  await new Promise(resolve => setTimeout(resolve, 950));
  assert.equal(h.messages.some(item => item.type === "voice_audio_chunk" || item.type === "session_end"), false);
  assert.equal(h.socket.readyState, WebSocket.OPEN);
  const idle = await fetch(`http://127.0.0.1:${port}/mock/reply/fail`, { method: "POST" });
  assert.equal((await idle.json()).affected, 0, "completed processing cannot fail twice");
  h.send(boundary("microphone_speech_started", 1, 0)); h.send(boundary("microphone_speech_ended", 1, 0));
  await h.until(items => items.some(item => item.type === "voice_audio_chunk") && items.at(-1).state === "waiting");
  assert.equal(h.messages.filter(item => item.state === "thinking").length, 2);
  assert.equal(h.messages.filter(item => item.type === "session_start").length, 1);
});

test("mute and ASR recovery preserve processing scope without stream_index", async t => {
  for (const action of ["mute", "recovery"]) {
    const h = await connect(t); h.send(activation());
    await h.until(items => items.some(item => item.state === "thinking"));
    if (action === "mute") h.send(mute());
    else {
      await fetch(`http://127.0.0.1:${port}/mock/asr/fail`, { method: "POST" });
      await h.until(items => items.some(item => item.recoverable));
      h.send(recover({ recovery: { previous_stream_index: 0, samples_sent: 0, speech_seq: 0, speech_open: false } }));
    }
    await h.until(items => items.some(item => item.type === "voice_audio_chunk") && items.at(-1).state === "waiting");
    const states = h.messages.filter(item => item.type === "voice_state_changed" && item.input_id);
    assert.deepEqual(states.map(item => [item.state, item.playback_epoch]), [["thinking", 0], ["waiting", 0]]);
    assert.equal(states.some(item => "stream_index" in item), false);
  }
});

test("OpenAPI describes browser processing scope and silent completion injection", async () => {
  const schema = await (await fetch(`http://127.0.0.1:${port}/openapi.json`)).json();
  assert.ok(schema.paths["/mock/reply/fail"].post);
  const state = schema.components.schemas.VoiceStateChanged;
  assert.equal(state.properties.input_id.maxLength, 128);
  assert.equal(state.properties.playback_epoch.minimum, 0);
  assert.deepEqual(state.oneOf[0].required, ["input_id", "playback_epoch"]);
});

const avatarGate = (inputReady, hasPendingReply = false, isSpeaking = false) => ({ type: 'avatar_state', payload: { inputReady, hasPendingReply, isSpeaking } });

test('unknown renderer readiness holds activation until a complete ready and idle snapshot', async t => {
  const h = await connect(t, false); h.send(activation());
  await h.until(items => items.some(item => item.type === 'microphone_ready'));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.messages.some(item => item.state === 'thinking'), false);
  h.send({type:'avatar_state',payload:{isStreaming:true,isSpeaking:false}});
  h.send(avatarGate(false)); h.send(avatarGate(true, true));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.messages.some(item => item.state === 'thinking'), false);
  h.send(avatarGate(true)); h.send(avatarGate(true));
  await h.until(items => items.some(item => item.type === 'voice_audio_chunk') && items.at(-1).state === 'waiting');
  assert.equal(h.messages.filter(item => item.state === 'thinking').length, 1);
  assert.equal(h.messages.filter(item => item.type === 'voice_audio_chunk').length, 1);
});

test('question during avatar change preserves the old answer and waits for ready plus playback completion', async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.state === 'thinking'));
  h.send(avatarGate(false));
  h.socket.send(Buffer.alloc(1024)); h.send(boundary('microphone_speech_started',1,512)); h.send(boundary('microphone_speech_ended',1,512));
  await h.until(items => items.some(item => item.type === 'microphone_checkpoint'));
  assert.equal(h.messages.filter(item => item.state === 'thinking').length, 1);
  await h.until(items => items.some(item => item.type === 'voice_audio_chunk') && items.at(-1).state === 'waiting');
  h.send(avatarGate(true, true)); h.send(avatarGate(true, false, true));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.messages.filter(item => item.state === 'thinking').length, 1);
  h.send(avatarGate(true)); h.send(avatarGate(true));
  await h.until(items => items.filter(item => item.type === 'voice_audio_chunk').length === 2 && items.at(-1).state === 'waiting');
  assert.equal(h.messages.filter(item => item.state === 'thinking').length, 2);
  assert.equal(h.messages.filter(item => item.type === 'session_start').length, 1);
});

test('end discards deferred input so readiness cannot revive a closed question', async t => {
  const h = await connect(t, false); h.send(activation());
  await h.until(items => items.some(item => item.type === 'microphone_ready'));
  h.send({type:'microphone_stop',payload:{input_id:'input-one',stream_index:0,reason:'stopped'}});
  await h.until(items => items.some(item => item.type === 'session_end'));
  h.send(avatarGate(true)); h.send(activation('input-two'));
  await h.until(items => items.some(item => item.type === 'voice_audio_chunk'));
  assert.deepEqual(h.messages.filter(item => item.state === 'thinking').map(item => item.input_id), ['input-two']);
});

test('TTS failure reports available text explicitly without resetting the session', async t => {
  const h = await connect(t); h.send(activation());
  await h.until(items => items.some(item => item.state === 'thinking'));
  const result=await fetch(`http://127.0.0.1:${port}/mock/reply/fail?code=tts_error`,{method:'POST'});
  assert.equal((await result.json()).affected,1);
  await h.until(items => items.at(-1).state === 'listening');
  const error=h.messages.find(item => item.type === 'voice_reply_error');
  assert.equal(error.status,'fail'); assert.equal(error.error_code,'tts_error'); assert.equal(error.input_id,'input-one'); assert.equal(error.playback_epoch,0);
  assert.ok(error.turn_id); assert.match(error.answer_text,/Тестовый ответ/);
  assert.equal(h.messages.some(item => item.type === 'session_end' || item.type === 'voice_audio_chunk'),false);
});
