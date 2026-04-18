/* NEXUS Voice Agent frontend. */

const $ = (id) => document.getElementById(id);

const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 1024;

const els = {
  bridgeStatus: $("bridgeStatus"),
  wsStatus: $("wsStatus"),
  robotIndicator: $("robotIndicator"),
  robotVisible: $("robotVisible"),
  robotLastAction: $("robotLastAction"),
  robotLastSource: $("robotLastSource"),
  robotLastMessage: $("robotLastMessage"),
  logList: $("logList"),
  refreshLogsBtn: $("refreshLogsBtn"),
  voiceOrb: $("voiceOrb"),
  voiceStateText: $("voiceStateText"),
  asrText: $("asrText"),
  llmText: $("llmText"),
  captionToggle: $("captionToggle"),
  micBtn: $("micBtn"),
  hangupBtn: $("hangupBtn"),
  interruptBtn: $("interruptBtn"),
  queryForm: $("queryForm"),
  queryInput: $("queryInput"),
  queryAnswer: $("queryAnswer"),
  ueEventList: $("ueEventList"),
};

/* ------------------------------- UI state ------------------------------- */

const state = {
  ws: null,
  audioCtx: null,
  micStream: null,
  micSource: null,
  micProcessor: null,
  ttsAudioCtx: null,
  ttsSchedule: 0,
  voiceState: "idle",
  asrFinal: "",
  asrPartial: "",
  llmBuffer: "",
  speechActive: false,
  ueEvents: [],
};

function setBridgeStatus(text, variant = "ok") {
  els.bridgeStatus.textContent = `桥接: ${text}`;
  els.bridgeStatus.className = `status-chip ${
    variant === "ok" ? "status-chip--ok" : variant === "error" ? "status-chip--error" : ""
  }`;
}

function setWsStatus(text, variant = "muted") {
  els.wsStatus.textContent = `语音: ${text}`;
  els.wsStatus.className = `status-chip ${
    variant === "ok"
      ? "status-chip--ok"
      : variant === "error"
      ? "status-chip--error"
      : "status-chip--muted"
  }`;
}

function setVoiceState(next, label) {
  state.voiceState = next;
  els.voiceOrb.className = `voice-orb voice-orb--${next}`;
  els.voiceStateText.textContent = label;
}

function renderAsr() {
  const caption = els.captionToggle.checked;
  if (!caption) {
    els.asrText.textContent = "(字幕已关闭)";
    els.asrText.className = "transcript-text transcript-text--partial";
    return;
  }
  if (state.asrFinal || state.asrPartial) {
    const partial = state.asrPartial && !state.asrFinal.endsWith(state.asrPartial)
      ? state.asrPartial
      : "";
    els.asrText.textContent = `${state.asrFinal}${partial ? ` ${partial}` : ""}` || "—";
    els.asrText.className = partial
      ? "transcript-text transcript-text--partial"
      : "transcript-text";
  } else {
    els.asrText.textContent = "—";
    els.asrText.className = "transcript-text";
  }
}

function renderLlm() {
  els.llmText.textContent = state.llmBuffer || "—";
  els.llmText.className = state.llmBuffer
    ? "transcript-text"
    : "transcript-text";
}

/* ------------------------- Robot control (HTTP) ------------------------- */

async function fetchJson(url, init) {
  const resp = await fetch(url, init);
  if (!resp.ok) {
    throw new Error(`${resp.status} ${resp.statusText}`);
  }
  return resp.json();
}

function formatAction(action) {
  if (action === "show") return "显示";
  if (action === "hide") return "隐藏";
  if (action === "toggle") return "切换";
  return "—";
}

function formatSource(src) {
  if (src === "manual") return "手动按钮";
  if (src === "voice") return "语音";
  if (src === "query") return "文本问答";
  return "—";
}

function applyRobotSnapshot(snap) {
  els.robotVisible.textContent = snap.robot_visible ? "可见" : "隐藏";
  els.robotLastAction.textContent = formatAction(snap.last_action);
  els.robotLastSource.textContent = formatSource(snap.last_source);
  els.robotLastMessage.textContent = snap.last_message || snap.message || "—";
  els.robotIndicator.className = `robot-indicator robot-indicator--${
    snap.robot_visible ? "visible" : "hidden"
  }`;
}

function renderLogs(logs) {
  if (!logs.length) {
    els.logList.innerHTML = '<li class="log-empty">暂无事件</li>';
    return;
  }
  els.logList.innerHTML = logs
    .map(
      (log) => `
      <li>
        <span class="log-time">${new Date(log.timestamp).toLocaleTimeString()}</span>
        <span class="log-action log-action--${log.action}">${formatAction(log.action)}</span>
        <span class="log-source">${formatSource(log.source)}</span>
        <span style="flex:1;">${log.message}</span>
      </li>
    `,
    )
    .join("");
}

async function refreshState() {
  try {
    const [snap, logs] = await Promise.all([
      fetchJson("/api/control/state"),
      fetchJson("/api/control/logs?limit=20"),
    ]);
    applyRobotSnapshot(snap);
    renderLogs(logs.logs || []);
    setBridgeStatus("已连接", "ok");
  } catch (err) {
    setBridgeStatus(`失败 (${err.message})`, "error");
  }
}

async function controlRobot(action) {
  try {
    const result = await fetchJson(`/api/control/robot/${action}`, { method: "POST" });
    applyRobotSnapshot({
      robot_visible: result.robot_visible,
      last_action: result.action,
      last_source: "manual",
      last_message: result.message,
    });
    pushUeEvent({
      action: result.action,
      source: "manual",
      ok: result.ok,
      message: result.message,
      robot_visible: result.robot_visible,
      timestamp: result.timestamp,
    });
    const logs = await fetchJson("/api/control/logs?limit=20");
    renderLogs(logs.logs || []);
  } catch (err) {
    setBridgeStatus(`动作失败 (${err.message})`, "error");
  }
}

document.querySelectorAll("[data-action]").forEach((btn) => {
  btn.addEventListener("click", () => controlRobot(btn.dataset.action));
});

els.refreshLogsBtn.addEventListener("click", refreshState);
els.captionToggle.addEventListener("change", renderAsr);

/* --------------------------- Text query form --------------------------- */

els.queryForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = els.queryInput.value.trim();
  if (!text) return;
  els.queryAnswer.textContent = "正在思考…";
  try {
    const result = await fetchJson("/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    els.queryAnswer.textContent = result.answer;
    applyRobotSnapshot({
      robot_visible: result.robot_visible,
      last_action: result.last_action,
      last_source: result.ue_action ? "query" : null,
      last_message: result.message,
    });
    if (result.ue_action) {
      pushUeEvent({
        action: result.ue_action,
        source: "query",
        ok: true,
        message: result.message,
        robot_visible: result.robot_visible,
        timestamp: new Date().toISOString(),
      });
      const logs = await fetchJson("/api/control/logs?limit=20");
      renderLogs(logs.logs || []);
    }
    els.queryInput.value = "";
  } catch (err) {
    els.queryAnswer.textContent = `请求失败: ${err.message}`;
  }
});

/* ------------------------------ UE events ------------------------------ */

function pushUeEvent(evt) {
  state.ueEvents.unshift(evt);
  state.ueEvents = state.ueEvents.slice(0, 10);
  renderUeEvents();
}

function renderUeEvents() {
  if (!state.ueEvents.length) {
    els.ueEventList.innerHTML = '<div class="ue-empty">尚未触发 UE 事件</div>';
    return;
  }
  els.ueEventList.innerHTML = state.ueEvents
    .map(
      (evt, idx) => `
      <div class="ue-event ${idx === 0 ? "ue-event--latest" : ""}">
        <div class="ue-event-top">
          <span>${formatAction(evt.action)} · ${formatSource(evt.source)}</span>
          <span>${new Date(evt.timestamp).toLocaleTimeString()}</span>
        </div>
        <div class="ue-event-message">${evt.message} (可见: ${evt.robot_visible ? "是" : "否"})</div>
      </div>
    `,
    )
    .join("");
}

/* ------------------------------ Voice WS ------------------------------ */

function wsUrl(path) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}${path}`;
}

async function startVoice() {
  if (state.ws) return;

  try {
    state.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    setVoiceState("error", "麦克风被拒绝");
    setWsStatus("麦克风错误", "error");
    return;
  }

  setVoiceState("idle", "连接中…");
  setWsStatus("连接中", "muted");

  state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  state.micSource = state.audioCtx.createMediaStreamSource(state.micStream);
  state.micProcessor = state.audioCtx.createScriptProcessor(FRAME_SAMPLES, 1, 1);
  state.micSource.connect(state.micProcessor);
  state.micProcessor.connect(state.audioCtx.destination);

  state.ws = new WebSocket(wsUrl("/ws/voice"));
  state.ws.binaryType = "arraybuffer";

  state.ws.onopen = () => {
    setWsStatus("已连接", "ok");
    sendJson({
      type: "profile",
      sample_rate: TARGET_SAMPLE_RATE,
      source_sample_rate: state.audioCtx.sampleRate,
      channels: 1,
      format: "pcm_s16le",
      frame_samples: FRAME_SAMPLES,
    });
    sendJson({ type: "speech_start" });
    state.speechActive = true;
    setVoiceState("listening", "正在听…");
    els.hangupBtn.disabled = false;
    els.interruptBtn.disabled = false;
    els.micBtn.classList.add("btn-mic--active");
  };

  state.ws.onmessage = (event) => {
    if (typeof event.data === "string") {
      handleServerEvent(event.data);
    } else {
      handleTtsAudio(event.data);
    }
  };

  state.ws.onerror = () => {
    setWsStatus("错误", "error");
    setVoiceState("error", "连接异常");
  };

  state.ws.onclose = () => {
    cleanupVoice();
  };

  state.micProcessor.onaudioprocess = (e) => {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    if (!state.speechActive) return;
    const input = e.inputBuffer.getChannelData(0);
    const pcm = downsampleAndEncode(
      input,
      state.audioCtx.sampleRate,
      TARGET_SAMPLE_RATE,
    );
    if (pcm.byteLength) state.ws.send(pcm);
  };
}

function sendJson(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

function handleServerEvent(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  switch (msg.type) {
    case "state":
      handleState(msg);
      break;
    case "asr_partial":
      state.asrPartial = msg.text || "";
      renderAsr();
      break;
    case "asr":
      if (msg.is_final !== false) {
        state.asrFinal = (state.asrFinal ? state.asrFinal + " " : "") + (msg.text || "");
        state.asrPartial = "";
        setVoiceState("thinking", "正在思考…");
      } else {
        state.asrPartial = msg.text || "";
      }
      renderAsr();
      break;
    case "llm_delta":
      state.llmBuffer += msg.text || msg.delta || "";
      setVoiceState("speaking", "正在回答…");
      renderLlm();
      break;
    case "llm_done":
      setVoiceState("listening", "正在听…");
      break;
    case "tts_audio":
      /* transported as binary; json path ignored */
      break;
    case "ue_event":
      pushUeEvent(msg);
      applyRobotSnapshot({
        robot_visible: msg.robot_visible,
        last_action: msg.action,
        last_source: msg.source,
        last_message: msg.message,
      });
      refreshLogsOnly();
      break;
    case "error":
      setVoiceState("error", msg.message || "错误");
      setWsStatus("错误", "error");
      break;
    case "audio_profile":
    case "audio_profile_check":
      /* informational */
      break;
    default:
      break;
  }
}

function handleState(msg) {
  const s = msg.state || msg.status;
  if (s === "listening") setVoiceState("listening", "正在听…");
  else if (s === "thinking") setVoiceState("thinking", "正在思考…");
  else if (s === "speaking") setVoiceState("speaking", "正在回答…");
  else if (s === "idle") setVoiceState("idle", "空闲");
  else if (s === "connected") setVoiceState("listening", "已连接");
}

async function refreshLogsOnly() {
  try {
    const logs = await fetchJson("/api/control/logs?limit=20");
    renderLogs(logs.logs || []);
  } catch {
    /* ignore */
  }
}

function handleTtsAudio(buffer) {
  if (!state.ttsAudioCtx) {
    state.ttsAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    state.ttsSchedule = state.ttsAudioCtx.currentTime;
  }
  const ctx = state.ttsAudioCtx;
  const samples = new Int16Array(buffer);
  if (!samples.length) return;
  const float = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) float[i] = samples[i] / 32768;
  const audioBuffer = ctx.createBuffer(1, float.length, TARGET_SAMPLE_RATE);
  audioBuffer.copyToChannel(float, 0);
  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(ctx.destination);
  const now = ctx.currentTime;
  const startAt = Math.max(now, state.ttsSchedule);
  source.start(startAt);
  state.ttsSchedule = startAt + audioBuffer.duration;
  setVoiceState("speaking", "正在回答…");
}

function downsampleAndEncode(buffer, inRate, outRate) {
  let resampled = buffer;
  if (inRate !== outRate) {
    const ratio = inRate / outRate;
    const outLen = Math.floor(buffer.length / ratio);
    resampled = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(buffer.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += buffer[j];
      resampled[i] = sum / Math.max(1, end - start);
    }
  }
  const pcm = new Int16Array(resampled.length);
  for (let i = 0; i < resampled.length; i++) {
    const s = Math.max(-1, Math.min(1, resampled[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return pcm.buffer;
}

function cleanupVoice() {
  if (state.micProcessor) {
    try { state.micProcessor.disconnect(); } catch {}
    state.micProcessor.onaudioprocess = null;
  }
  if (state.micSource) {
    try { state.micSource.disconnect(); } catch {}
  }
  if (state.audioCtx) {
    try { state.audioCtx.close(); } catch {}
  }
  if (state.micStream) {
    state.micStream.getTracks().forEach((t) => t.stop());
  }
  state.ws = null;
  state.micStream = null;
  state.micSource = null;
  state.micProcessor = null;
  state.audioCtx = null;
  state.speechActive = false;
  setVoiceState("idle", "未连接");
  setWsStatus("未连接", "muted");
  els.hangupBtn.disabled = true;
  els.interruptBtn.disabled = true;
  els.micBtn.classList.remove("btn-mic--active");
}

function stopVoice() {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendJson({ type: "speech_end" });
    state.ws.close();
  } else {
    cleanupVoice();
  }
}

els.micBtn.addEventListener("click", () => {
  if (state.ws) stopVoice();
  else startVoice();
});

els.hangupBtn.addEventListener("click", stopVoice);

els.interruptBtn.addEventListener("click", () => {
  sendJson({ type: "interrupt" });
  state.llmBuffer = "";
  renderLlm();
  setVoiceState("listening", "正在听…");
});

/* ------------------------------ Bootstrap ------------------------------ */

refreshState();
setInterval(refreshState, 8000);
