const { HINTS, CAMERA_ACTIONS, MODES, PROGRESS } = require("./mock-camera");

const MOCK_INTENTS = [
  "start_session",
  "begin_measurements",
  "decline_measurements",
  "begin_profile_questions",
  "continue_with_profile",
  "continue_without_profile",
  "select_measurement",
  "camera",
  "start_measurement",
  "complete_measurement",
  "reset_measurement",
  "finish_measurements",
  "resume_measurements",
  "show_results_overview",
  "open_category",
  "open_category_table",
  "show_all_deviations",
  "show_all_indicators",
  "show_all_checkups",
  "open_checkup_general",
  "open_checkup_heart",
  "open_checkup_skin",
  "open_checkup_vision",
  "save_results",
  "finish_session",
  "restart_session",
  "show_idle_warning",
  "continue_session",
  "end_session",
];

const MEASUREMENTS = ["fpg", "cardio", "derm", "vision"];

const createOpenApiDocument = ({ host, port, webSocketPath }) => ({
  openapi: "3.0.0",
  info: {
    title: "VSP Frontend Stub",
    version: "2.0.0",
    description:
      "Event-driven WebSocket mock VSP. Полный ручной сценарий управляется сообщениями mock_user_intent.",
  },
  servers: [{ url: `http://${host}:${port}` }],
  paths: {
    "/mock/reply/fail": {
      post: {
        tags: ["Voice"],
        summary: "Завершить текущий mock-ответ без аудио",
        description: "Отправляет voice_reply_error и voice_state_changed(listening) с исходными input_id/playback_epoch, без аудио. Сессия, ASR input и WebSocket сохраняются. Без активной задачи ничего не отправляется.",
        parameters: [{ name: "code", in: "query", schema: { type: "string", enum: ["agent_error", "agent_timeout", "tts_error"], default: "agent_error" } }],
        responses: { 200: { description: "Число затронутых клиентов в affected." } },
      },
    },
    "/cycle": {
      get: {
        tags: ["Scenario"],
        summary: "Автоматически запустить mock-сценарий",
        description:
          "Создаёт сессию и переводит её к выбору замера на планшете после короткой задержки.",
        responses: {
          200: { description: "Сценарий запущен." },
          409: { description: "Нет подключённых WebSocket-клиентов." },
        },
      },
    },
    "/decline-measurements": {
      post: {
        tags: ["Scenario"],
        summary: "Автоматически запустить сценарий отказа",
        responses: {
          200: { description: "Сценарий отказа запущен." },
          409: { description: "Нет подключённых WebSocket-клиентов." },
        },
      },
    },
    "/reset": {
      post: {
        tags: ["Scenario"],
        summary: "Сбросить активные mock-сессии",
        responses: {
          200: { description: "Активные сессии сброшены." },
        },
      },
    },
  },
  components: {
    schemas: {
      MicrophoneActivate: {
        type: "object",
        required: ["type", "payload"],
        properties: {
          type: { type: "string", enum: ["microphone_activate"] },
          payload: {
            type: "object",
            required: ["input_id", "wake_text", "sample_rate", "channels", "encoding"],
            properties: {
              input_id: { type: "string", minLength: 1, maxLength: 128 },
              wake_text: { type: "string", minLength: 1, maxLength: 4096 },
              sample_rate: { type: "integer", enum: [16000] },
              channels: { type: "integer", enum: [1] },
              encoding: { type: "string", enum: ["pcm_s16le"] },
            },
          },
        },
      },
      MicrophoneReady: {
        type: "object",
        required: ["status", "type", "input_id", "stream_index", "playback_epoch"],
        properties: {
          status: { type: "string", enum: ["ok"] },
          type: { type: "string", enum: ["microphone_ready"] },
          input_id: { type: "string" },
          stream_index: { type: "integer", minimum: 0 },
          playback_epoch: { type: "integer", minimum: 0 },
        },
      },
      Measurement: { type: "string", enum: MEASUREMENTS },
      MockUserIntent: { type: "string", enum: MOCK_INTENTS },
      MockUserIntentMessage: {
        type: "object",
        required: ["type", "payload"],
        properties: {
          type: { type: "string", enum: ["mock_user_intent"] },
          payload: {
            type: "object",
            required: ["intent"],
            properties: {
              intent: { $ref: "#/components/schemas/MockUserIntent" },
              unrestricted: { type: "boolean", description: "Local debug panel: direct transitions with fixture results, without scenario prerequisites." },
              data: {
                type: "object",
                properties: {
                  action: { type: "string", enum: CAMERA_ACTIONS },
                  mode: { type: "string", enum: Object.keys(MODES) },
                  step_attempt_id: { type: "string", format: "uuid" },
                  hint: { type: "string", nullable: true, enum: [...HINTS, null] },
                  progress: { type: "number", enum: PROGRESS },
                  rejected: { type: "boolean", description: "Отказ качества ЭКГ при complete_measurement" },
                  measurement: { type: "string", enum: ["fpg", "cardio", "derm", "vision"] },
                  category: { $ref: "#/components/schemas/Measurement" },
                },
              },
            },
          },
        },
      },
      ResultsViewReady: {
        type: "object",
        required: ["status", "type", "view"],
        properties: {
          status: { type: "string", enum: ["ok"] },
          type: { type: "string", enum: ["results_view_ready"] },
          view: {
            type: "string",
            enum: [
              "overview",
              "category_cards",
              "category_table",
              "all_deviations",
              "all_indicators",
              "all_checkups",
              "qr",
            ],
          },
          category: { $ref: "#/components/schemas/Measurement" },
        },
      },
      CheckupDetailsReady: {
        type: "object",
        required: ["status", "type"],
        properties: {
          status: { type: "string", enum: ["ok"] },
          type: {
            type: "string",
            enum: ["checkup_general_ready", "checkup_heart_ready", "checkup_skin_ready", "checkup_vision_ready"],
          },
        },
      },
      MeasurementsResumeReady: {
        type: "object",
        required: ["status", "type"],
        properties: {
          status: { type: "string", enum: ["ok"] },
          type: { type: "string", enum: ["measurements_resume_ready"] },
        },
      },
      SessionIdleWarning: {
        type: "object",
        required: ["status", "type"],
        properties: {
          status: { type: "string", enum: ["ok"] },
          type: { type: "string", enum: ["session_idle_warning"] },
          countdown_seconds: { type: "integer", minimum: 0, example: 15 },
        },
      },
      SessionExitWithMeasurements: {
        type: "object",
        required: ["status", "type"],
        properties: {
          status: { type: "string", enum: ["ok"] },
          type: {
            type: "string",
            enum: ["session_exit_with_measurements"],
          },
          countdown_seconds: { type: "integer", minimum: 0, example: 60 },
        },
      },
      VoiceStateChanged: {
        type: "object",
        additionalProperties: false,
        required: ["status", "type", "state"],
        properties: {
          status: { type: "string", enum: ["ok"] },
          type: { type: "string", enum: ["voice_state_changed"] },
          state: { type: "string", enum: ["waiting", "listening", "thinking"] },
          input_id: { type: "string", minLength: 1, maxLength: 128 },
          playback_epoch: { type: "integer", minimum: 0 },
        },
        oneOf: [
          { required: ["input_id", "playback_epoch"] },
          { not: { anyOf: [{ required: ["input_id"] }, { required: ["playback_epoch"] }] } },
        ],
      },
      VoiceReplyError: {
        type: "object",
        required: ["status", "type", "input_id", "playback_epoch", "turn_id", "error_code"],
        properties: {
          status: { type: "string", enum: ["fail"] }, type: { type: "string", enum: ["voice_reply_error"] },
          input_id: { type: "string", minLength: 1, maxLength: 128 }, playback_epoch: { type: "integer", minimum: 0 },
          turn_id: { type: "string", minLength: 1, maxLength: 1024 },
          error_code: { type: "string", enum: ["agent_error", "agent_timeout", "tts_error"] },
          answer_text: { type: "string", description: "Доступный пользовательский текст ответа, без внутренних исключений провайдера." },
        },
      },
      IntentFailure: {
        type: "object",
        required: ["status", "type", "error_code", "error_text"],
        properties: {
          status: { type: "string", enum: ["fail"] },
          type: { type: "string", enum: ["mock_user_intent"] },
          error_code: {
            type: "string",
            enum: [
              "invalid_transition",
              "invalid_payload",
              "unknown_intent",
            ],
          },
          error_text: { type: "string" },
        },
      },
    },
  },
  "x-websocket": {
    url: `ws://${host}:${port}${webSocketPath}`,
    incoming: {
      microphone_activate: {
        schema: { $ref: "#/components/schemas/MicrophoneActivate" },
        description: "Локальная wake-фраза frontend: session_start, microphone_ready и начало mock-приветствия. Повтор input_id не создаёт новую сессию.",
      },
      binary_pcm: "Сырой PCM16 mono 16000 Гц после session_start и microphone_ready. Считается без хранения/распознавания; порядок относительно VAD-событий сохраняется.",
      microphone_speech_started: "payload: input_id, текущий stream_index, speech_seq (от 1), samples_sent (число уже полученных PCM-сэмплов), interrupt boolean, playback_epoch: текущая, при interrupt=true увеличивается на 1. Старые задачи отменяются; обратного voice_interrupt нет. Повторный start без end отклоняется.",
      microphone_speech_ended: "payload: input_id, текущий stream_index, speech_seq текущей реплики, samples_sent после хвоста тишины. Stub проверяет счётчик и запускает ответ после inputReady; thinking сообщает stub, speaking определяется frontend. Настоящих ASR/TTS нет.",
      microphone_interrupt: "payload: input_id, текущий stream_index, speech_seq открытой реплики, samples_sent, новая playback_epoch. Отложенная отмена после готовности аватара, без повторного start/новой реплики и без ACK.",
      microphone_stop: "payload: input_id, текущий stream_index, reason: stopped/error завершает сессию. reason: muted со speech_seq, samples_sent и playback_epoch закрывает только ASR, сохраняет принятый вопрос и возвращает microphone_muted; без нового вопроса озвучка продолжается.",
      microphone_resume: "payload: input_id, следующий stream_index, текущая playback_epoch. Без recovery: свежий ASR после mute со сбросом счётчиков. С recovery: previous_stream_index, samples_sent, speech_seq/speech_open; VAD-состояние и принятые вопросы сохраняются, ready.recovery сообщает finalized_samples. Binary ждёт нового ready.",
      microphone_mute_submit: "payload: input_id, stream_index закрытого при mute потока, interrupt boolean, playback_epoch. Сохранённый вопрос обрабатывается один раз после решения frontend; при отмене epoch увеличивается на 1, обратного interrupt нет.",
      avatar_state:
        "payload: inputReady boolean, hasPendingReply boolean и isSpeaking boolean обязательны для browser input; isStreaming/isRussian сохраняются. До первого корректного snapshot input заблокирован. При inputReady=false вопрос сохраняется без запуска thinking/ответа. После ready ждёт окончания текущего ответа и очереди playback, затем запускается один раз. Готовность не зависит от первого видеокадра.",
      mock_user_intent: {
        schema: { $ref: "#/components/schemas/MockUserIntentMessage" },
        description:
          "Обычная тестовая фраза проходит стадии прослушивания и ожидания. При payload.unrestricted: true переход выполняется сразу из любой фазы, с автоматической сессией и тестовыми результатами при необходимости.",
      },
    },
    outgoing: {
      voice_reply_error: {
        schema: { $ref: "#/components/schemas/VoiceReplyError" },
        description: "Явная ошибка агента/TTS для плашки frontend и доступного текста. Не меняет thinking сама: backend отдельно завершает обработку через voice_state_changed. Не отменяет всю очередь при отказе одного предложения.",
      },
      microphone_ready: {
        schema: { $ref: "#/components/schemas/MicrophoneReady" },
        description: "Имитируемая готовность входа; настоящий ASR не подключается.",
      },
      microphone_muted: "status: ok, input_id, stream_index, playback_epoch, has_question boolean. Подтверждает сохранение принятого текста перед закрытием ASR; в stub текст имитируется открытой VAD-репликой с PCM.",
      microphone_error: "status: fail, input_id, stream_index, recoverable boolean и error_code. Recoverable ASR break сохраняет сессию/озвучку; frontend делает одну попытку resume через 500 мс. Первичная ошибка/ошибка попытки показывается с кнопкой retry.",
      microphone_checkpoint: "status: ok, input_id, stream_index, finalized_samples: граница сохранённого ASR full. PCM до неё не переигрывается. При recovery актуальный checkpoint также возвращается в microphone_ready.recovery.",
      voice_state_changed: {
        description: "Browser input: thinking при запуске обработки, listening/waiting при завершении, включая ошибку без аудио; обязательны input_id/playback_epoch задачи. Нет stream_index или ACK. Speaking и немедленная отмена локальные. Legacy push без input_id: connection-level snapshot до session_start и после session_end.",
        schema: { $ref: "#/components/schemas/VoiceStateChanged" },
      },
      existing:
        "session_start, session_end, camera_start, camera_access, camera_state, session_idle_warning, voice_state_changed, measurement_snapshot, scan_intro_ready, profile_questions_ready, scan_selection_ready, measurements_declined, session_exit_without_measurements, measurement_selected, measurement_started, measurement_results_ready, measurement_reset, results_intro_ready, qr",
      added: [
        { $ref: "#/components/schemas/ResultsViewReady" },
        { $ref: "#/components/schemas/CheckupDetailsReady" },
        { $ref: "#/components/schemas/MeasurementsResumeReady" },
        { $ref: "#/components/schemas/SessionExitWithMeasurements" },
        { $ref: "#/components/schemas/IntentFailure" },
      ],
    },
  },
});

module.exports = { MOCK_INTENTS, createOpenApiDocument };
