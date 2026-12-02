const validateMicrophoneActivation = (payload) => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "invalid_payload";
  if (typeof payload.input_id !== "string" || !payload.input_id.trim() || payload.input_id.length > 128) {
    return "invalid_input_id";
  }
  if (typeof payload.wake_text !== "string" || !payload.wake_text.trim() || payload.wake_text.length > 4096) {
    return "invalid_wake_text";
  }
  if (payload.sample_rate !== 16000 || payload.channels !== 1 || payload.encoding !== "pcm_s16le") {
    return "unsupported_audio_format";
  }

  return null;
};

const microphoneReady = (input) => ({
  status: "ok",
  type: "microphone_ready",
  input_id: input.input_id,
  stream_index: input.streamIndex ?? 0,
  playback_epoch: input.readyEpoch ?? 0,
  ...(input.readyRecovery ? { recovery: input.readyRecovery } : {}),
});

const microphoneError = (inputId, errorCode) => ({
  status: "fail",
  type: "microphone_error",
  ...(typeof inputId === "string" ? { input_id: inputId } : {}),
  error_code: errorCode,
  error_text: "Mock microphone request rejected.",
});

const validateMicrophoneBoundary = (input, type, payload) => {
  if (!input || !payload || payload.input_id !== input.input_id || payload.stream_index !== (input.streamIndex ?? 0) || input.muted) return "input_not_ready";
  if (!Number.isSafeInteger(payload.samples_sent) || payload.samples_sent !== input.samplesReceived) return "samples_mismatch";
  if (!Number.isSafeInteger(payload.speech_seq) || payload.speech_seq < 1) return "invalid_speech_seq";
  if (type === "microphone_speech_started") {
    if (typeof payload.interrupt !== "boolean" || !Number.isSafeInteger(payload.playback_epoch) || payload.playback_epoch !== (input.playbackEpoch ?? 0) + (payload.interrupt ? 1 : 0)) return "invalid_playback_epoch";
    if (payload.interrupt && input.bargeGuard) return "barge_guard";
    if (input.speechOpen || payload.speech_seq !== input.speechSeq + 1) return "invalid_speech_order";
  } else {
    if (!input.speechOpen || payload.speech_seq !== input.speechSeq) return "invalid_speech_order";
    if (type === "microphone_interrupt" && (!Number.isSafeInteger(payload.playback_epoch) || payload.playback_epoch !== (input.playbackEpoch ?? 0) + 1)) return "invalid_playback_epoch";
    if (type === "microphone_interrupt" && input.bargeGuard) return "barge_guard";
  }
  return null;
};

module.exports = { validateMicrophoneActivation, validateMicrophoneBoundary, microphoneReady, microphoneError };
