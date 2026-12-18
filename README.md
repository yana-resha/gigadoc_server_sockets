# VSP WebSocket Stub

Локальный WebSocket mock backend для VSP Client. Он отправляет снимки голосового состояния, события сценария, `measurement_snapshot` и QR. В browser input отправляет короткий PCM тишины для проверки playback; настоящий ASR/TTS не запускается.

## Запуск

```bash
npm install
npm start
npm test
```

- WebSocket: `ws://127.0.0.1:8081/ws/frontend/v1`
- Swagger UI: `http://127.0.0.1:8081/api-docs`
- OpenAPI JSON: `GET http://127.0.0.1:8081/openapi.json`
- Автоматический старт сценария: `GET http://127.0.0.1:8081/cycle`
- Автоматический отказ от замеров: `POST http://127.0.0.1:8081/decline-measurements`
- Сброс: `POST http://127.0.0.1:8081/reset`

Порт задаётся переменной `PORT`. `/cycle` и `/decline-measurements` отправляют `session_start`, затем `voice_state_changed(waiting)` и snapshot, а после mock-стадий прослушивания и ожидания ответа — выбор замера на планшете или отказ. `/reset` отменяет таймеры и отправляет `session_end`, затем свежий `voice_state_changed(waiting)`, не закрывая WebSocket.

## Активация браузерным микрофоном

Ветка `microphone` создана от `vsp` для миграции микрофона. До активации
новое WS-подключение получает только waiting, без сессии. Frontend после
законченной локально распознанной фразы отправляет:

```json
{
  "type": "microphone_activate",
  "payload": {
    "input_id": "input-uuid",
    "wake_text": "Помощник привет, хочу измериться",
    "sample_rate": 16000,
    "channels": 1,
    "encoding": "pcm_s16le"
  }
}
```

Stub проверяет payload, создаёт сессию и последовательно отправляет
`session_start` с тем же `input_id`, `microphone_ready` с `stream_index: 0`
и `playback_epoch: 0`, затем thinking/waiting для имитации приветствия.
Сразу к замерам не переходит. Повтор input_id возвращает только ready;
другой ID при активной сессии отклоняется. После end/reset старый ID закрыт,
а новое приветствие использует новый ID. Ошибки имеют `status: "fail"`,
`type: "microphone_error"`, `input_id`, `error_code` и `error_text`.

Фраза настраивается в env frontend: `VITE_MICROPHONE_WAKE_PHRASE`, по умолчанию
«Помощник привет». В env stub её дублировать не нужно: это уже распознанный
на frontend запрос активации, а не аудио для поиска ключевого слова сервером.
Frontend Worker уже вызывает активацию голосом; кнопка «Начать сессию» посылает тот же запрос для отладки.

Настоящих ASR/TTS в stub нет. После mock-задержки он отправляет PCM тишины
24 кГц с end=true для проверки playback/eos; это не произнесённое приветствие.
Thinking browser input подтверждает stub через voice_state_changed с текущими input_id/playback_epoch; speaking и немедленное VAD-перебивание определяет frontend. Суффикс wake_text не обрабатывается агентом.
После ready stub принимает сырой бинарный PCM16 mono 16 кГц, проверяет длину
и считает сэмплы без хранения/логирования/распознавания. `app_switch` завершает
сессию и очищает input.

`microphone_speech_started` / `microphone_speech_ended` проверяют текущие
input/stream, возрастающий `speech_seq` и точное совпадение `samples_sent`
с числом PCM-сэмплов, уже полученных перед JSON. Start сейчас принимает только
boolean interrupt и playback_epoch: при отмене поколение увеличивается
ровно на один, при обычном start сохраняется. Отложенный microphone_interrupt
использует speech_seq уже открытой реплики. После корректного end планируется
mock-PCM ответа; отмена удаляет старый таймер, callback хранит исходную epoch.
Backend voice_interrupt и ACK отмены не отправляются. Это не распознавание
или ответ агента. Логи показывают первый
PCM и границы одним сообщением с объектом; отдельные кадры не печатаются.
`microphone_stop` с reason `stopped`/`error` освобождает вход и завершает
сессию. Повторный stop закрытого ID безопасен. Mute/unmute также поддерживается; обратный `voice_interrupt` в этом сценарии не отправляется.

## Готовность аватара и отложенный вопрос

Browser frontend присылает avatar_state с inputReady, hasPendingReply и
isSpeaking. До первого такого snapshot активация подтверждается session_start/
microphone_ready, но mock-ответ и thinking ждут готовность. inputReady означает
готовность командного канала без смены/восстановления, а не первый видеокадр.

При inputReady=false ASR/PCM остаются открытыми, вопрос откладывается.
После ready отложенный вопрос ждёт также окончания текущей mock-задачи,
isSpeaking=false и hasPendingReply=false. Повторный snapshot не повторяет
ответ. Смена эпохи/end/reset удаляет старый pending; это один mock-вопрос,
а не реализация RecognitionBuffer. Реальные ASR-фильтры проверяются отдельно.

Frontend снимает pending playback после отправки последнего PCM и затихания
возвращённой дорожки, как в референсе; служебный renderer eos очередь не
переключает. Формат mock-PCM и end всего ответа сохраняются, новых сообщений
для этого нет. input gate по-прежнему ждёт актуальный avatar_state.

## Thinking browser input: серверный статус обработки

ASR-текст и запуск агента принадлежат backend. Поэтому VAD-end означает
паузу, а не факт принятого вопроса; echo/дубликат/пустое распознавание может
вообще не создать ответ. Frontend не включает thinking по активации, PCM,
VAD-end или mute-submit и не скрывает его локальным таймером. Через 90 секунд frontend только
однократно пишет диагностику в консоль, без изменения UI/session.

Stub отправляет thinking при создании mock-задачи ответа, после session_start:

```json
{ "status": "ok", "type": "voice_state_changed", "state": "thinking", "input_id": "input-uuid", "playback_epoch": 0 }
```

По окончании задачи отправляется waiting, после PCM при обычном mock-ответе.
Состояния и PCM принадлежат исходным input_id/epoch задачи. Interrupt удаляет
задачу и не публикует её запоздалое завершение с новым поколением. Статусы
не имеют stream_index: mute/unmute и ASR recovery не отменяют ответ. Фактический
speaking и немедленная остановка playback остаются на frontend.

`POST /mock/reply/fail` отменяет текущую mock-задачу, присылает voice_reply_error и тегированный
listening **без аудио**, сохраняя сессию и ASR input. Ответ HTTP содержит affected.
Без активной задачи affected равен 0 и новых WS-сообщений нет. Это проверка
завершения обработки при ошибке, а не настоящая ошибка агента/TTS. Query code
принимает agent_error (по умолчанию), agent_timeout или tts_error. Для tts_error
уведомление содержит тестовый answer_text для плашки frontend. Текст не логируется.
В production backend озвучивает понятную ошибку при доступном TTS; явное
уведомление служит подстраховкой, если озвучка невозможна. Следующий вопрос работает
в той же сессии. До активации и после end нетегированный waiting остаётся
снимком legacy-соединения; browser input его не применяет.

В стабе ASR нет: VAD-end имитирует принятый вопрос, а открытая VAD-реплика с
PCM имитирует текст при mute. Реальные фильтры распознавания и их соответствие
референсу эта имитация не подтверждает. При отложенном mute-вопросе новый
thinking появляется только на его фактический submit, а не на промежуточный end.

## Ручной mock-сценарий (остальные действия)

Описанные ниже нетегированные статусы до session_start относятся к legacy
push-сценарию. Для активированного browser input действует раздел выше:
thinking сообщает stub с input_id/epoch, speaking определяется playback.

В результатах сердца `fatigue` использует категориальный формат реального backend:
`value: "middle"`, `label: "Средний"`, `status: "deviation"`, `step_values: []`.
Посмотреть его можно кнопками «Покажи сердце и сосуды» и «Покажи сердце и сосуды таблицей».

Тестовая панель frontend всегда показывает все действия и отправляет
`mock_user_intent` с `payload.unrestricted: true`. Этот режим предназначен
для просмотра макетов: переходы из любой фазы отправляются сразу, при
необходимости создаётся сессия. Для экранов результатов
stub заполняет все зоны тестовыми данными и отправляет snapshot перед
экранной командой. Нажатие отменяет отложенный ответ обычной тестовой фразы.
Завершённый замер можно выбрать повторно. Для старта/завершения замера
используется выбранная зона, а если её нет — FPG. Обычные сообщения без флага
сохраняют последовательные проверки сценария.
Повторные `end_session` и `finish_session` без активной сессии отправляют
`session_end` и свежий снимок waiting, без создания новой сессии и промежуточного `session_start`.

Пример обычного `mock_user_intent`:

```json
{
  "type": "mock_user_intent",
  "payload": {
    "intent": "select_measurement",
    "data": { "measurement": "skin" }
  }
}
```

При подключении первое сообщение — `voice_state_changed(waiting)`, без создания
сессии. Обычная тестовая фраза без `unrestricted: true` отправляет `listening`
на 700 мс, затем `thinking` на 900 мс, затем сценарное событие и `waiting`.
При первой такой фразе listening/thinking приходят до session_start.
Frontend сохраняет их, но показывает надписи только внутри активной сессии.
При нажатии кнопки панели frontend сам показывает listening/thinking/speaking
после получения экранной команды.

Формат снимка: `{ "status": "ok", "type": "voice_state_changed", "state": "listening" }`.
Допустимы waiting/listening/thinking; speaking определяет локальный mock-плеер
frontend по смене экрана. Waiting убирает текст, hint отсутствует. `tech` больше
не используется для голосовых статусов. Технические команды и start_session
выполняются сразу, после session_end всегда отправляется свежий waiting.
Restart передаёт end → waiting → start → waiting. При неверной фазе или payload
stub возвращает `status: "fail"` и снимает имитацию обдумывания.

Доступные intents:

- `start_session` («Начать сессию») → только `session_start`, без навигации. Mock-аватар frontend имитирует приветствие 8 секунд; через 5 секунд frontend сам открывает вводную, продолжая ту же имитацию. Stub не отправляет аудио.

- `begin_measurements` («Хочу измериться») → `scan_selection_ready`: сразу экран выбора замера на планшете, с возможностью выбрать замер без вопросов о профиле.
- `decline_measurements` → `measurements_declined`
- `begin_profile_questions` → `profile_questions_ready`, доступен после получения замеров
- `continue_with_profile`, `continue_without_profile` → `results_intro_ready`, затем можно раскрыть категорию
- `select_measurement` с `data.measurement: fpg | cardio | derm | vision` → `measurement_selected` с той же зоной в measurement.
- `start_measurement` → `measurement_started`
- `complete_measurement` имитирует ответ прибора. Stub отправляет обновлённый `measurement_snapshot` и сводку `measurement_results_ready`. Для ЭКГ `data.measurement = "cardio"` и `data.rejected = true` дают отказ качества в сводке, без отдельного события. Новый выбор и старт ЭКГ позволяют повторить запись. Успех снимает отказ. Для отмены или таймаута используйте `reset_measurement`.
- В результатах успешных попыток камеры и ЭКГ stub передаёт `source = "simulated"`, `step_id` и `step_attempt_id`. Для сверки шкал с каталогом Core в тестах можно указать путь к JSON через `MEASUREMENT_CATALOG_PATH`.
- `reset_measurement` → `measurement_reset` с конкретной активной зоной в `measurement` (`fpg`, `cardio`, `derm`, `vision`) и обновлённый snapshot; сбрасывает выбор/сканирование, сохраняет полученные результаты. Без data.measurement мок использует активную зону
- `finish_measurements` → `profile_questions_ready` перед первым просмотром результатов. После ответа или пропуска профиля открывается `results_intro_ready`; при повторном завершении замеров профиль не запрашивается снова.
- `resume_measurements` → `measurements_resume_ready`
- `show_results_overview` → `results_view_ready` (`overview`)
- `open_category` с `data.category` → `results_view_ready` (`category_cards`)
- `open_category_table` с `data.category` → `results_view_ready` (`category_table`)
- `show_all_deviations` → `results_view_ready` (`all_deviations`)
- `show_all_indicators` → `results_view_ready` (`all_indicators`)
- `open_checkup_general`, `open_checkup_heart`, `open_checkup_skin`, `open_checkup_vision` → отдельные плоские события `checkup_general_ready`, `checkup_heart_ready`, `checkup_skin_ready`, `checkup_vision_ready`. Доступны в активной сессии без замеров; назад к каталогу — `show_all_checkups`.
- `show_all_checkups` → `results_view_ready` (`all_checkups`); доступен в любой активной сессии, без замеров. Показывает каталог чекапов, из него можно перейти к замерам или вернуться к полученным результатам.
- `save_results` → `qr`, затем `results_view_ready` (`qr`)
- `finish_session` → выход с замерами или без них; `session_exit_with_measurements` содержит `countdown_seconds: 60`
- `restart_session` → новая сессия
- `show_idle_warning` → `session_idle_warning` с `countdown_seconds: 15`, сохраняет фазу и данные текущего сценария
- `continue_session` → повторяет прежнюю экранную команду после предупреждения; сразу после приветствия открывает `scan_intro_ready`
- `end_session` → явный `session_end` без финального экрана

В активной сессии mock-панель предлагает «Показать „Вы ещё здесь?“». На экране предупреждения доступны продолжение и завершение. Локальный frontend-отсчёт останавливается на `00:00`; stub не запускает автоматическое завершение.

Поддерживаемые категории: `skin`, `heart_and_vessels`, `vision`. Snapshot использует зоны SberMedAI: `fpg` и `cardio` для сердца, `derm` для кожи и `vision` для зрения. Ветка отказа не отправляет QR.

Параметры берутся из `fixtures/measurement-parameters.json`, подготовленного по текущему
каталогу и правилам выдачи backend. Версия каталога и контрольная сумма записаны
в `source` fixture. Значения синтетические; строковый `value`, типы, nullable
`status`/`label` и все ступени `step_values` соответствуют backend. У кожи сохранена
точечная ступень `[0,0]`; оценка и подпись выбраны до округления отображаемого значения.
Числовые строки зрения, цветовые ответы, Амслер и контраст используют текущий контракт.
Для проверки frontend-подписей цветовосприятия все три цвета сейчас передаются
со `status: "deviation"` и `label: null`: в таблицах каждый цвет должен показывать
«обратите внимание». Остальные показатели сохраняют свои оценки и подписи.

Из обычного набора убраны искусственные `test_skin_N`/`test_vision_N`, липиды,
морщины и показатели, предназначенные только для QR либо исключённые backend.
После ЭКГ `heart_rate` и `stress_index` подавляют дубли `hr` и `stress` из FPG;
до ЭКГ они остаются доступны. Сводка отклонений считается по тому же snapshot,
а не по фиксированным числам. Тесты сверяют fixture с каталогом, если соседний
`vsp-backend` доступен. Для просмотра изменений перезапустите stub и начните новую сессию.

Stub не синтезирует речь: browser input получает mock voice_audio_chunk с PCM тишины. Настоящая озвучка и работа рендера проверяются с production backend; обратного voice_interrupt в browser input нет.

FPG и cardio проходят независимо. Stub хранит активную и завершённые зоны и отправляет snapshot до `measurement_selected` / `measurement_started`, со статусами `created` / `started`. Завершение отдельной зоны обновляет только её результаты. Категория сердца завершена после обеих зон; повторный выбор завершённой зоны отклоняется. Завершение списка замеров и профиль доступны даже после одной зоны.

`measurement_selected` и `measurement_started` содержат конкретную зону в measurement, без отдельного zone_id. Snapshot не нужен для выбора подписи экрана.

`measurement_results_ready` и `results_intro_ready` передают полный массив четырёх зон (`results[].type`: fpg, cardio, derm, vision), включая непройденные с completed: false. Во вводной каждая зона содержит deviations_count. `results_view_ready.category` и mock intent data.category тоже принимают зоны; fpg/cardio открывают общий раздел сердца.

`countdown_seconds` — необязательное неотрицательное целое число секунд для `session_idle_warning` и `session_exit_with_measurements`. При отсутствии или некорректном значении frontend принимает экран без ошибки и выбирает случайную длительность: 10–20 секунд для предупреждения, 45–75 для финала с QR. Истечение локального отсчёта не завершает сессию: для этого backend отправляет `session_end`.

Для проверки длинного ответа: MOCK_REPLY_DELAY_MS задаёт задержку mock-задачи,
MOCK_REPLY_DURATION_MS — длительность PCM тишины. Эти переменные не включают
ASR/TTS. Голосовые логи содержат только metadata/bytes, без base64.


## Mute/unmute браузерного ввода

`microphone_stop` с reason `muted` получает текущие input_id/stream_index,
позицию уже отправленного потока speech_seq/samples_sent и playback_epoch.
Закрывается только ASR: сессия и ответ продолжаются. Stub возвращает
`microphone_muted` с has_question. Без ASR этот флаг имитируется открытой
VAD-репликой, для которой уже пришёл PCM, а не настоящим распознаванием.
Принятый реальным ASR текст, candidate, фильтры эха/повторов проверяются
на настоящем backend. PCM не хранится и не печатается.

При наличии нового вопроса frontend после готовности аватара отправляет
`microphone_mute_submit` с тем же закрытым stream, interrupt и epoch.
Stub отменяет прежний таймер при interrupt и отвечает один раз; повторный
submit не создаёт новую генерацию. При отложенном вопросе VAD-end не
запускает тот же текст второй раз. Backend не присылает voice_interrupt.
Более новая epoch из mute сохраняет локальную отмену, чей VAD-маркер
мог остаться в удалённой при mute очереди.

`microphone_resume` использует тот же input_id, следующий stream_index и
текущую epoch. Новый microphone_ready повторяет эти поля. Счётчики нового
потока начинаются с нуля, speech_seq первого start — 1. Повтор session_start
и приветствие не отправляются. Ввод до ready и PCM во время mute запрещены.
Обычный stop reason stopped/error по-прежнему завершает всю сессию.


## Восстановление ASR и ошибки

Для приёмки frontend `POST /mock/asr/fail` имитирует обрыв готового ASR,
сохраняя общий WebSocket, сессию и текущий mock-ответ. `?mode=retry_error`
отказывает следующему recovery-resume, `?mode=timeout` не отдаёт ready.
В production backend такой диагностической ручки не требуется.

`microphone_error` получает stream_index и recoverable: true. Frontend
пытается восстановиться один раз через 500 мс; источник — установленный ASR.
`microphone_resume.payload.recovery` содержит previous_stream_index,
samples_sent, speech_seq, speech_open старого потока. Stub переносит VAD-состояние
и lastSubmittedSpeechSeq, а новый ready.recovery сообщает актуальную границу
finalized_samples прежнего потока. Сэмплы нового потока считаются с 0,
VAD sequence продолжается. Повтор resume не создаёт вопрос или сессию заново.

Для реального ASR checkpoint соответствует сохранённому full, не простому
приёму PCM. Stub имитирует full/checkpoint на VAD-end; если end оставался
в snapshot отказавшего потока, первый replay имитирует завершение ASR.
Это не проверка качества распознавания или фактической стыковки final/partial.
Незавершённый partial реальный backend заменяет новым, final-сегменты и ID
уже отправленного агенту вопроса сохраняет. Кнопка frontend «Повторить запуск»
после окончательной ошибки освобождает старый capture/Worker и возвращает
к локальному приветствию без reload.

## Камера в dev:mock

Запустите здесь `npm start`, затем `npm run dev:mock` в репозитории фронта.
Откройте фронт на localhost и разрешите видео либо подключите виртуальную камеру.
В «Сканировании» доступны совместный замер, только кожа и только ФПГ.
Можно повторить любую попытку или перейти на другой экран.

**Браузер отправляет JPEG на локальный stub.** Сокет `ws://127.0.0.1:8081/ws/camera/fpg/v1`
сразу отбрасывает содержимое бинарных сообщений без декодирования, анализа,
журналирования, записи или пересылки. Размеры кадра и рамки в ответах синтетические.
Данные не зависят от того, что попало в объектив. Реальные сервисы обработки не нужны.

- Основной WS выдаёт снимок и `camera_start`. В ответ на `camera_ready` приходит
  `camera_access`. Одноразовый билет передаётся только в первом сообщении
  `fpg_attach` на видеосокете. После `fpg_ready` или `derm_ready` каждый кадр
  получает один `camera_feedback`. Без потока кадров подсказки и прогресс не обновляются.
- В панели выберите подсказку кожи и процент ФПГ. Проверьте сброс на ноль.
  «Кожа снята первой» отключает подсказки, ФПГ продолжает работать.
  «ФПГ готова первой» сохраняет полное кольцо и оставляет подсказки кожи.
- «Ожидание анализа» выключает видео. «Замер завершён» подтверждает успех.
  Проверьте ошибку, частичный результат и повтор только недостающей зоны.
  Для одной кожи кольцо остаётся пустым до успеха, заполняется перед галочкой.
  «К замерам» возвращает к списку. Прямые кнопки просмотра результатов по-прежнему
  открывают полный набор демонстрационных данных.
- Отдельный `mock_user_intent` с `unrestricted: true`, `intent: "camera"` управляет
  только симулятором. Для открытия передайте `data: {action: "open", mode: "both"}`.
  Дальнейшие действия привязаны к `data.step_attempt_id`.
  [Сценарии](lib/mock-camera.js) и [видеоканал](lib/camera-channel.js) работают в этом репозитории.
  Команды и режимы описаны в локальном Swagger.
