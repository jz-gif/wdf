"""NEXUS 桥接后端.

统一桥接服务:
    - 托管前端页面 static/index.html
    - 机器人控制 HTTP 接口 (show / hide / toggle)
    - 文本问答接口 /query
    - 浏览器 WebSocket /ws/voice -> 下游语音服务 ws://127.0.0.1:8001/ws/simple
    - 在语音/文本链路中统一识别控制意图并下发 UE 动作

运行:
    uvicorn main:app --host 127.0.0.1 --port 8002
或:
    python main.py
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Deque, Dict, Literal, Optional

import websockets
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s - %(message)s",
)
logger = logging.getLogger("nexus.bridge")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

UPSTREAM_VOICE_WS = "ws://127.0.0.1:8001/ws/simple"
MAX_LOGS = 200

RobotAction = Literal["show", "hide", "toggle"]
EventSource = Literal["manual", "voice", "query"]


# -----------------------------------------------------------------------------
# 内存状态
# -----------------------------------------------------------------------------


class RobotState:
    """机器人显隐与事件日志的内存存储."""

    def __init__(self) -> None:
        self.visible: bool = True
        self.last_action: Optional[RobotAction] = None
        self.last_source: Optional[EventSource] = None
        self.last_message: str = "等待指令"
        self.updated_at: str = _now_iso()
        self.logs: Deque[Dict[str, Any]] = deque(maxlen=MAX_LOGS)
        self._lock = asyncio.Lock()

    async def apply(
        self,
        action: RobotAction,
        source: EventSource,
    ) -> Dict[str, Any]:
        async with self._lock:
            if action == "show":
                self.visible = True
                message = "机器人已显示"
            elif action == "hide":
                self.visible = False
                message = "机器人已隐藏"
            else:
                self.visible = not self.visible
                message = "机器人已切换为可见" if self.visible else "机器人已切换为隐藏"

            self.last_action = action
            self.last_source = source
            self.last_message = message
            self.updated_at = _now_iso()

            entry = {
                "action": action,
                "source": source,
                "message": message,
                "robot_visible": self.visible,
                "timestamp": self.updated_at,
            }
            self.logs.appendleft(entry)
            logger.info("robot action=%s source=%s visible=%s", action, source, self.visible)
            return entry

    def snapshot(self) -> Dict[str, Any]:
        return {
            "robot_visible": self.visible,
            "last_action": self.last_action,
            "last_source": self.last_source,
            "last_message": self.last_message,
            "updated_at": self.updated_at,
        }

    def recent_logs(self, limit: int = 20) -> list[Dict[str, Any]]:
        return list(self.logs)[:limit]


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


state = RobotState()


# -----------------------------------------------------------------------------
# 意图识别
# -----------------------------------------------------------------------------


_SHOW_PATTERNS = [
    r"显示(一下)?(机器人|小机器人|nexus)?",
    r"(把)?机器人(显示|显出|召唤|出来|出现|显现)",
    r"召唤机器人",
    r"让机器人(出来|出现|显示)",
    r"show( the)? robot",
    r"\bshow\b",
]

_HIDE_PATTERNS = [
    r"隐藏(一下)?(机器人|小机器人|nexus)?",
    r"(把)?机器人(隐藏|隐掉|收起来|藏起来|消失|关掉)",
    r"让机器人(消失|隐藏|离开)",
    r"hide( the)? robot",
    r"\bhide\b",
]

_TOGGLE_PATTERNS = [
    r"切换(一下)?(机器人|显示)?",
    r"机器人(切换|反转)",
    r"toggle( the)? robot",
    r"\btoggle\b",
]


def detect_action(text: str) -> Optional[RobotAction]:
    if not text:
        return None
    lowered = text.strip().lower()
    for pat in _SHOW_PATTERNS:
        if re.search(pat, lowered):
            return "show"
    for pat in _HIDE_PATTERNS:
        if re.search(pat, lowered):
            return "hide"
    for pat in _TOGGLE_PATTERNS:
        if re.search(pat, lowered):
            return "toggle"
    return None


def compose_answer(text: str, action: Optional[RobotAction], visible: bool) -> str:
    """根据识别文本与命中的动作生成回答文案 (v1 模板)."""
    cleaned = (text or "").strip()
    if action == "show":
        return f"好的，正在让机器人显示。当前可见状态: {'可见' if visible else '隐藏'}。"
    if action == "hide":
        return f"已把机器人隐藏。当前可见状态: {'可见' if visible else '隐藏'}。"
    if action == "toggle":
        return f"已切换机器人显隐状态为 {'可见' if visible else '隐藏'}。"
    if not cleaned:
        return "我在听，请说出你的指令。"
    return (
        f"我听到你说: “{cleaned}”。当前 v1 仅支持显示 / 隐藏 / 切换机器人三类控制意图，"
        "你可以试试说“显示机器人”“隐藏机器人”“切换机器人”。"
    )


# -----------------------------------------------------------------------------
# UE 动作下发 (扩展点)
# -----------------------------------------------------------------------------


async def dispatch_ue_action(action: RobotAction, source: EventSource) -> Dict[str, Any]:
    """集中下发 UE 动作.

    当前仅更新内存状态;后续接入真实 UE (HTTP / MQTT / Pixel Streaming) 时,
    只需在这里追加调用即可,上层协议不变.
    """
    entry = await state.apply(action, source)
    return entry


# -----------------------------------------------------------------------------
# FastAPI 应用
# -----------------------------------------------------------------------------


app = FastAPI(title="NEXUS Voice Bridge", version="1.0.0")


class QueryBody(BaseModel):
    text: str


class QueryResponse(BaseModel):
    answer: str
    ue_action: Optional[RobotAction]
    robot_visible: bool
    last_action: Optional[RobotAction]
    message: str


@app.get("/api/control/state")
async def api_state() -> JSONResponse:
    return JSONResponse(state.snapshot())


@app.get("/api/control/logs")
async def api_logs(limit: int = 20) -> JSONResponse:
    limit = max(1, min(limit, MAX_LOGS))
    return JSONResponse({"logs": state.recent_logs(limit)})


@app.post("/api/control/robot/{action}")
async def api_control_robot(action: str) -> JSONResponse:
    if action not in ("show", "hide", "toggle"):
        raise HTTPException(status_code=400, detail=f"unsupported action: {action}")
    entry = await dispatch_ue_action(action, "manual")  # type: ignore[arg-type]
    return JSONResponse(
        {
            "ok": True,
            "action": entry["action"],
            "robot_visible": entry["robot_visible"],
            "message": entry["message"],
            "timestamp": entry["timestamp"],
        }
    )


@app.post("/query", response_model=QueryResponse)
async def api_query(body: QueryBody) -> QueryResponse:
    text = (body.text or "").strip()
    action = detect_action(text)
    if action is not None:
        entry = await dispatch_ue_action(action, "query")
        answer = compose_answer(text, action, entry["robot_visible"])
        return QueryResponse(
            answer=answer,
            ue_action=action,
            robot_visible=entry["robot_visible"],
            last_action=entry["action"],
            message=entry["message"],
        )
    snap = state.snapshot()
    return QueryResponse(
        answer=compose_answer(text, None, snap["robot_visible"]),
        ue_action=None,
        robot_visible=snap["robot_visible"],
        last_action=snap["last_action"],
        message=snap["last_message"],
    )


# -----------------------------------------------------------------------------
# WebSocket 语音桥接
# -----------------------------------------------------------------------------


def _ue_event_payload(entry: Dict[str, Any], source: EventSource) -> Dict[str, Any]:
    return {
        "type": "ue_event",
        "action": entry["action"],
        "source": source,
        "ok": True,
        "message": entry["message"],
        "robot_visible": entry["robot_visible"],
        "timestamp": entry["timestamp"],
    }


async def _bridge_client_to_upstream(
    client_ws: WebSocket,
    upstream_ws: websockets.WebSocketClientProtocol,
) -> None:
    try:
        while True:
            message = await client_ws.receive()
            if message["type"] == "websocket.disconnect":
                break
            if (data := message.get("bytes")) is not None:
                await upstream_ws.send(data)
            elif (text := message.get("text")) is not None:
                await upstream_ws.send(text)
    except WebSocketDisconnect:
        pass
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning("client->upstream error: %s", exc)
    finally:
        try:
            await upstream_ws.close()
        except Exception:
            pass


async def _bridge_upstream_to_client(
    client_ws: WebSocket,
    upstream_ws: websockets.WebSocketClientProtocol,
) -> None:
    try:
        async for raw in upstream_ws:
            if isinstance(raw, bytes):
                await client_ws.send_bytes(raw)
                continue

            # 透传
            await client_ws.send_text(raw)

            # 尝试解析,触发 UE 事件
            try:
                payload = json.loads(raw)
            except (TypeError, ValueError):
                continue

            if not isinstance(payload, dict):
                continue
            if payload.get("type") != "asr":
                continue
            if not payload.get("is_final", True):
                continue
            text = str(payload.get("text") or "").strip()
            action = detect_action(text)
            if action is None:
                continue
            entry = await dispatch_ue_action(action, "voice")
            await client_ws.send_text(json.dumps(_ue_event_payload(entry, "voice")))
    except websockets.ConnectionClosed:
        pass
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning("upstream->client error: %s", exc)


@app.websocket("/ws/voice")
async def ws_voice(client_ws: WebSocket) -> None:
    await client_ws.accept()
    try:
        upstream_ws = await websockets.connect(
            UPSTREAM_VOICE_WS,
            max_size=None,
            ping_interval=20,
            ping_timeout=20,
        )
    except Exception as exc:
        logger.warning("upstream connect failed: %s", exc)
        await client_ws.send_text(
            json.dumps(
                {
                    "type": "error",
                    "code": "upstream_unreachable",
                    "message": f"无法连接下游语音服务 {UPSTREAM_VOICE_WS}: {exc}",
                }
            )
        )
        await client_ws.close()
        return

    await client_ws.send_text(
        json.dumps(
            {
                "type": "state",
                "state": "connected",
                "upstream": UPSTREAM_VOICE_WS,
            }
        )
    )

    tasks = [
        asyncio.create_task(_bridge_client_to_upstream(client_ws, upstream_ws)),
        asyncio.create_task(_bridge_upstream_to_client(client_ws, upstream_ws)),
    ]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        for task in pending:
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
    finally:
        try:
            await upstream_ws.close()
        except Exception:
            pass
        try:
            await client_ws.close()
        except Exception:
            pass


# -----------------------------------------------------------------------------
# 静态资源 (必须放在路由注册之后以避免遮蔽)
# -----------------------------------------------------------------------------

if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
else:
    logger.warning("static dir missing: %s", STATIC_DIR)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8002, reload=False)
