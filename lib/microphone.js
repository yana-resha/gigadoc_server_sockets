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
  stream_index: 0,
  playback_epoch: 0,
});

const microphoneError = (inputId, errorCode) => ({
  status: "fail",
  type: "microphone_error",
  ...(typeof inputId === "string" ? { input_id: inputId } : {}),
  error_code: errorCode,
  error_text: "Mock microphone request rejected.",
});

module.exports = { validateMicrophoneActivation, microphoneReady, microphoneError };
