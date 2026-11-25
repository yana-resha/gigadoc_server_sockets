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

async function connect(t) {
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
  await h.until(items => items.some(item => item.type === "voice_audio_chunk"));
  const audio = h.messages.filter(item => item.type === "voice_audio_chunk");
  assert.equal(audio.length, 1);
  assert.equal(audio[0].playback_epoch, 1);
  assert.equal(audio[0].input_id, "input-one");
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
