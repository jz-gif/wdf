# wdf · NEXUS 语音问答与 UE 联动

统一桥接后端 + `VoiceAgent` 风格前端,把 `Web 语音 -> LLM -> UE 事件` 联成一个可演示的闭环。

## 结构

| 路径 | 说明 |
| --- | --- |
| `main.py` | FastAPI 桥接后端 (静态托管 + 控制 API + 语音 WS 代理 + 文本问答) |
| `static/index.html` | 主页面 (Robot Control / Voice Agent / UE Event Status) |
| `static/style.css` | 科幻风样式 |
| `static/app.js` | 前端逻辑 (麦克风采集 / WS / TTS 播放 / UE 事件) |
| `requirements.txt` | 运行依赖 |

## 运行

```bash
python -m pip install -r requirements.txt
python main.py
```

或:

```bash
uvicorn main:app --host 127.0.0.1 --port 8002
```

浏览器打开 <http://127.0.0.1:8002/> 即可。**不要**再用 `file://` 直接打开 HTML。

语音链路的下游实时服务需要监听 `ws://127.0.0.1:8001/ws/simple`;当它不可达时,
页面会展示错误提示,但机器人控制与文本问答仍可正常使用。

## 事件协议

桥接 WS 到浏览器 (全部 JSON):

- `state` / `asr_partial` / `asr` / `llm_delta` / `llm_done` / `tts_audio` / `error`
- `audio_profile` / `audio_profile_check`
- `ue_event` — 由桥接层合成:

  ```json
  {
    "type": "ue_event",
    "action": "show | hide | toggle",
    "source": "voice | query | manual",
    "ok": true,
    "message": "机器人已显示",
    "robot_visible": true,
    "timestamp": "2026-04-18T07:00:00+00:00"
  }
  ```

二进制帧 (`ArrayBuffer`) 作为 TTS 的 16-bit PCM 音频流,采样率 16000。

浏览器到桥接:

- JSON: `{type:"profile"}` / `{type:"speech_start"}` / `{type:"speech_end"}` / `{type:"interrupt"}`
- 二进制: 16-bit PCM 麦克风帧 (已在前端重采样至 16kHz 单声道)

## UE 动作接入点

`main.py` 中的 `dispatch_ue_action()` 是集中扩展点。v1 只更新内存状态;
后续接真实 UE (HTTP / MQTT / Pixel Streaming) 时,只需在这个函数里追加调用。

## 手动测试

1. `python main.py` 启动桥接。
2. 打开 <http://127.0.0.1:8002/>。
3. 点击 `Robot Control` 里 `显示 / 隐藏 / 切换` — 状态与日志立即刷新。
4. 展开 `Voice Agent` 下的 `手动提问`,输入"隐藏机器人" — 右侧 UE 面板弹出事件,机器人状态随之变化。
5. 启动下游语音服务后,点击麦克风按钮并说"切换机器人" — 整条链路贯通。
