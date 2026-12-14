"""并发安全的统一 Fake Provider HTTP 服务端

合并 MiniMax V1/V2 全媒体路由、文件上传/下载、模型与音色发现及断网故障、
4 种文本协议 SSE 流式响应与中断注入、远端状态推进及可选 /e2e/* 路由
"""

from __future__ import annotations

import base64
from collections import Counter
from email import policy
from email.parser import BytesParser
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import tempfile
import threading
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlparse

from .media_fixtures import color_for_seed, make_mp4, make_png, make_wav


DEFAULT_MODELS = ("e2e-chat", "e2e-responses", "e2e-anthropic", "remote-e2e-model", "manual-e2e-model")
DEFAULT_GEMINI_MODELS = ("e2e-gemini", "gemini-2.5-flash")
DEFAULT_VOICES = (
    {"voice_id": "e2e-voice-1", "voice_name": "E2E 磁性男声"},
    {"voice_id": "e2e-voice-2", "voice_name": "E2E 清亮女声"},
)


def text_from_payload(protocol: str, payload: dict[str, Any]) -> str:
    parts: list[str] = []
    if protocol == "openai_chat":
        for msg in payload.get("messages", []):
            c = msg.get("content", "")
            parts.extend([c] if isinstance(c, str) else [str(i.get("text", "")) for i in c if i.get("type") == "text"])
    elif protocol == "openai_responses":
        for item in payload.get("input", []):
            parts.extend(str(c.get("text", "")) for c in item.get("content", []) if c.get("type") == "input_text")
    elif protocol == "anthropic_messages":
        for msg in payload.get("messages", []):
            c = msg.get("content", [])
            parts.extend([c] if isinstance(c, str) else [str(i.get("text", "")) for i in c if i.get("type") == "text"])
    else:
        for item in payload.get("contents", []):
            parts.extend(str(p.get("text", "")) for p in item.get("parts", []) if "text" in p)
    return "\n".join(parts)


def default_text_response(text: str) -> str:
    for marker, reply in (("生成正文一", "第一版正文"), ("改写正文二", "第二版正文"), ("改写正文三", "第三版正文"), ("改写正文四", "第四版正文")):
        if marker in text:
            return reply
    return "E2E 流式正文"


class FakeProviderServer(ThreadingHTTPServer):
    """线程安全、可跨应用进程重启存活的本地回环 Fake Provider"""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self, media_dir: Path | None = None, *, models: list[str] | tuple[str, ...] | None = None,
        gemini_models: list[str] | tuple[str, ...] | None = None, voices: list[dict[str, str]] | tuple[dict[str, str], ...] | None = None,
        enable_loopback_routes: bool = True, e2e_mode: str = "async_media",
        queued_markers: tuple[str, ...] = ("取消排队", "重启接回", "重启过期"),
        stream_abort_markers: tuple[str, ...] = ("失败回滚",), text_resolver: Callable[[str], str] = default_text_response,
    ):
        self.lock = threading.RLock()
        self._owned_temp = tempfile.TemporaryDirectory(prefix="kb-e2e-fake-") if media_dir is None else None
        self.media_dir = Path(self._owned_temp.name) if self._owned_temp else Path(media_dir)  # type: ignore[arg-type]
        self.media_dir.mkdir(parents=True, exist_ok=True)

        self.models = list(DEFAULT_MODELS if models is None else models)
        self.gemini_models = list(DEFAULT_GEMINI_MODELS if gemini_models is None else gemini_models)
        self.voices = [dict(v) for v in (DEFAULT_VOICES if voices is None else voices)]
        self.enable_loopback_routes, self.e2e_mode = enable_loopback_routes, e2e_mode
        self.queued_markers, self.stream_abort_markers, self.text_resolver = queued_markers, stream_abort_markers, text_resolver

        self.voice_refresh_fail = self.voice_network_fail = self.music_permission_error = self.abort_next_text_stream = False
        self._mp4_bytes: bytes | None = None
        self.tts_audio, self.music_audio, self.default_png = make_wav(440, 700), make_wav(523, 900), make_png(320, 180, (77, 126, 168))

        self.next_file_id, self.next_v1_id, self.next_v2_id, self.next_e2e_id = 1000, 0, 0, 0
        self.requests: list[dict[str, Any]] = []
        self.image_requests: list[dict[str, Any]] = []
        self.audio_requests: list[dict[str, Any]] = []
        self.text_requests: list[dict[str, Any]] = []
        self.v1_requests: list[dict[str, Any]] = []
        self.v2_requests: list[dict[str, Any]] = []
        self.uploads: list[dict[str, Any]] = []
        self.voice_requests: list[dict[str, Any]] = []
        self.delete_requests: list[str] = []
        self.e2e_submits: list[dict[str, Any]] = []
        self.image_outputs: dict[str, bytes] = {}
        self.audio_outputs: dict[str, bytes] = {}
        self.v1_tasks: dict[str, dict[str, Any]] = {}
        self.v2_tasks: dict[str, dict[str, Any]] = {}
        self.e2e_tasks: dict[str, dict[str, Any]] = {}
        self.voice_refreshes = self.voice_all_count = 0
        self.submit_counts: Counter[str] = Counter()
        self.status_hits: Counter[str] = Counter()
        self.download_hits: Counter[str] = Counter()
        self.cancel_hits: Counter[str] = Counter()
        self._thread: threading.Thread | None = None
        super().__init__(("127.0.0.1", 0), _FakeProviderHandler)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"

    def media_url(self, relative: str) -> str:
        return f"{self.base_url}/media/{relative}"

    def start(self) -> FakeProviderServer:
        if self._thread is None:
            self._thread = threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True, name="kurobako-fake-provider")
            self._thread.start()
        return self

    def stop(self) -> None:
        if self._thread is not None:
            self.shutdown()
            self._thread.join(timeout=5)
            self._thread = None
        self.server_close()
        if self._owned_temp is not None:
            self._owned_temp.cleanup()
            self._owned_temp = None

    def __enter__(self) -> FakeProviderServer:
        return self.start()

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.stop()

    @property
    def mp4(self) -> bytes:
        with self.lock:
            if self._mp4_bytes is None:
                self._mp4_bytes = make_mp4(self.media_dir / "generated.mp4")
            return self._mp4_bytes

    def _next_file(self) -> int:
        with self.lock:
            self.next_file_id += 1
            return self.next_file_id

    def record_http_request(self, method: str, path: str, query: str, headers: dict[str, str], body: str = "") -> None:
        with self.lock:
            self.requests.append({"method": method, "path": path, "query": query, "authorization": headers.get("Authorization", ""), "headers": headers, "body": body})

    def get_requests(self, *, method: str | None = None, path_contains: str | None = None, exact_path: str | None = None) -> list[dict[str, Any]]:
        with self.lock:
            return [
                dict(e) for e in self.requests
                if (method is None or e["method"] == method)
                and (path_contains is None or path_contains in e["path"])
                and (exact_path is None or e["path"] == exact_path)
            ]

    def record_image(self, prompt: str, raw: str = "") -> tuple[int, bytes, str]:
        with self.lock:
            seq = len(self.image_requests) + 1
            self.image_requests.append({"prompt": prompt, "raw": raw, "sequence": seq})
            w, h = (512, 288) if "H3" in prompt else (640, 360)
            data = make_png(w, h, color_for_seed(f"{prompt}:{seq}", seq % 3))
            rel = f"images/{'H3' if 'H3' in prompt else f'image-{seq}'}-{seq}.png"
            target = self.media_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            self.image_outputs[prompt] = data
            return seq, data, rel

    def record_audio(self, kind: str, marker: str, raw: str = "") -> tuple[int, bytes]:
        with self.lock:
            seq = len(self.audio_requests) + 1
            data = make_wav(signature=f"{kind}:{marker}:{seq}") if marker else (self.tts_audio if kind == "tts" else self.music_audio)
            self.audio_outputs[marker] = data
            self.audio_requests.append({"kind": kind, "marker": marker, "prompt": marker, "raw": raw, "sequence": seq})
            return seq, data

    def record_upload(self, purpose: str, filename: str, content_type: str, data: bytes) -> int:
        with self.lock:
            fid = self._next_file()
            self.uploads.append({"file_id": fid, "purpose": purpose, "filename": filename, "content_type": content_type, "data": data})
            return fid

    def create_v1_task(self, payload: dict[str, Any], raw: str) -> dict[str, Any]:
        with self.lock:
            self.next_v1_id += 1
            tid, fid, prompt = f"v1-{self.next_v1_id}", self._next_file(), str(payload.get("prompt", ""))
            task = {"id": tid, "file_id": fid, "prompt": prompt, "payload": payload, "raw": raw, "status": "Success", "query_count": 0}
            self.v1_tasks[tid] = task
            self.v1_requests.append({"task_id": tid, "prompt": prompt, "payload": payload, "raw": raw})
            return task

    def create_v2_task(self, payload: dict[str, Any], raw: str) -> dict[str, Any]:
        with self.lock:
            self.next_v2_id += 1
            tid = f"v2-{self.next_v2_id}"
            text = "\n".join(str(i.get("text", "")) for i in payload.get("content", []) if i.get("type") == "text")
            status = "queued" if any(m in text for m in self.queued_markers) else "succeeded"
            task = {"id": tid, "prompt": text, "payload": payload, "raw": raw, "status": status, "query_count": 0, "deleted": False}
            self.v2_tasks[tid] = task
            self.v2_requests.append({"task_id": tid, "prompt": text, "payload": payload, "raw": raw})
            return task

    def latest_v2_for(self, marker_or_id: str) -> dict[str, Any]:
        with self.lock:
            if marker_or_id in self.v2_tasks:
                return self.v2_tasks[marker_or_id]
            for task in reversed(list(self.v2_tasks.values())):
                if marker_or_id in task["prompt"]:
                    return task
        raise AssertionError(f"missing v2 task matching {marker_or_id!r}")

    def set_v2_status(self, marker_or_id: str, status: str) -> dict[str, Any]:
        with self.lock:
            task = self.latest_v2_for(marker_or_id)
            task["status"] = status
            return task

    def complete_v2(self, marker_or_id: str) -> dict[str, Any]:
        return self.set_v2_status(marker_or_id, "succeeded")

    def expire_v2(self, marker_or_id: str) -> dict[str, Any]:
        return self.set_v2_status(marker_or_id, "expired")

    def cancel_v2(self, marker_or_id: str) -> dict[str, Any]:
        return self.set_v2_status(marker_or_id, "cancelled")

    def v1_create_count(self, marker: str | None = None) -> int:
        with self.lock:
            return len(self.v1_requests) if marker is None else sum(1 for i in self.v1_requests if marker in i["prompt"])

    def v2_create_count(self, marker: str | None = None) -> int:
        with self.lock:
            return len(self.v2_requests) if marker is None else sum(1 for i in self.v2_requests if marker in i["prompt"])

    def v2_query_count(self, marker_or_id: str) -> int:
        with self.lock:
            return int(self.latest_v2_for(marker_or_id)["query_count"])

    def latest_request(self, records: list[dict[str, Any]], marker: str) -> dict[str, Any]:
        with self.lock:
            for item in reversed(records):
                if marker in item.get("prompt", ""):
                    return dict(item)
        raise AssertionError(f"missing request matching {marker!r}")

    def submit_e2e(self, payload: dict[str, Any]) -> dict[str, Any]:
        kind, prompt = str(payload.get("node_kind", "image")), str(payload.get("prompt", ""))
        with self.lock:
            self.e2e_submits.append(json.loads(json.dumps(payload)))
            self.submit_counts[prompt] += 1
            attempt = self.submit_counts[prompt]
            self.next_e2e_id += 1
            rid = f"remote-{self.next_e2e_id}"
            if self.e2e_mode == "sync_media":
                seed = hashlib.sha256(f"{kind}\0{prompt}\0{attempt}".encode()).digest()
                if kind == "image":
                    body = make_png(320, 180, (40 + seed[0] % 180, 40 + seed[1] % 180, 40 + seed[2] % 180))
                    return {"mode": "sync_media", "media_base64": base64.b64encode(body).decode(), "media_mime": "image/png", "media_name": f"image-{attempt:02d}.png"}
                if kind == "audio":
                    body = make_wav(signature=f"{prompt}:{attempt}")
                    return {"mode": "sync_media", "media_base64": base64.b64encode(body).decode(), "media_mime": "audio/wav", "media_name": f"audio-{attempt:02d}.wav"}
                raise ValueError(f"unsupported sync_media node_kind: {kind}")

            err, out = None, None
            if prompt == "失败重试" and attempt == 1:
                status, prog, err = "failed", 0.0, {
                    "code": "remote_business_error_detail",
                    "params": {"detail": "测试服务商拒绝了本次生成"},
                    "retryable": False,
                }
            elif prompt in {"重启接回", "重启过期"} and attempt == 1:
                status, prog = "queued", 0.0
            elif prompt in {"锁定测试", "取消退出", "保存失败恢复", "恢复后任务"}:
                status, prog = "running", 0.35
            else:
                status, prog = "completed", 1.0
            if status == "completed":
                out = {"id": f"output-{rid}", "name": f"{rid}.png", "mime_type": "image/png"}
            self.e2e_tasks[rid] = {"remote_id": rid, "prompt": prompt, "status": status, "progress": prog, "error": err, "output": out}
            return {"mode": "async_media", "remote_task_id": rid, "status": status, "progress": prog, "error": err, "output": out}

    def status_e2e(self, remote_id: str) -> tuple[int, dict[str, Any]]:
        with self.lock:
            task = self.e2e_tasks.get(remote_id)
            if task is None or task["status"] == "not_found":
                return 404, {"error": {"code": "task_expired_or_not_found", "retryable": False}}
            self.status_hits[remote_id] += 1
            if task["status"] == "running":
                task["progress"] = min(0.82, task["progress"] + 0.07)
            return 200, {"remote_task_id": remote_id, "status": task["status"], "progress": task["progress"], "output": task["output"], "error": task["error"]}

    def cancel_e2e(self, remote_id: str) -> tuple[int, dict[str, Any]]:
        with self.lock:
            self.cancel_hits[remote_id] += 1
            if remote_id in self.e2e_tasks:
                self.e2e_tasks[remote_id]["status"] = "cancelled"
            return 200, {"accepted": True, "status": "cancelled", "progress": 0.0, "error": None}

    def latest_e2e_for(self, marker_or_id: str) -> dict[str, Any]:
        with self.lock:
            if marker_or_id in self.e2e_tasks:
                return self.e2e_tasks[marker_or_id]
            for task in reversed(list(self.e2e_tasks.values())):
                if marker_or_id in task["prompt"]:
                    return task
        raise AssertionError(f"missing /e2e task matching {marker_or_id!r}")

    def complete_e2e(self, marker_or_id: str) -> dict[str, Any]:
        with self.lock:
            t = self.latest_e2e_for(marker_or_id)
            t.update({"status": "completed", "progress": 1.0, "error": None, "output": {"id": f"output-{t['remote_id']}", "name": f"{t['remote_id']}.png", "mime_type": "image/png"}})
            return t

    def expire_e2e(self, marker_or_id: str) -> dict[str, Any]:
        with self.lock:
            t = self.latest_e2e_for(marker_or_id)
            t.update({"status": "not_found", "progress": 0.0, "error": {"code": "task_expired_or_not_found", "retryable": False}})
            return t


class _FakeProviderHandler(BaseHTTPRequestHandler):
    server: FakeProviderServer

    def log_message(self, _format: str, *_args: Any) -> None:
        return

    def _send_json(self, value: Any, status: int = 200) -> None:
        payload = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _send_bytes(self, body: bytes, mime: str, extra: dict[str, str] | None = None) -> None:
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0"))
        return self.rfile.read(length) if length > 0 else b""

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path, qs = parsed.path, parse_qs(parsed.query)
        self.server.record_http_request("GET", path, parsed.query, dict(self.headers))

        if path == "/failure/v1/models":
            return self._send_json({"error": {"message": "E2E connectivity failure"}}, status=500)
        if path == "/v1beta/models":
            return self._send_json({"models": [{"name": f"models/{m}"} for m in self.server.gemini_models]})
        if path.endswith("/models"):
            return self._send_json({"data": [{"id": m} for m in self.server.models]})
        if path == "/v1/query/video_generation":
            tid = qs.get("task_id", [""])[0]
            with self.server.lock:
                task = self.server.v1_tasks.get(tid)
                if task is None:
                    return self._send_json({"base_resp": {"status_code": 2013, "status_msg": "invalid task_id"}}, status=404)
                task["query_count"] += 1
                fid = task["file_id"]
            return self._send_json({"task_id": tid, "status": "Success", "file_id": fid, "base_resp": {"status_code": 0, "status_msg": "success"}})
        if path == "/v1/files/retrieve":
            fid = qs.get("file_id", [""])[0]
            with self.server.lock:
                tid = next((t["id"] for t in self.server.v1_tasks.values() if str(t["file_id"]) == fid), "-")
            return self._send_json({"file": {"download_url": self.server.media_url(f"videos/{tid}.mp4")}, "base_resp": {"status_code": 0, "status_msg": "success"}})
        if m := re.fullmatch(r"/v2/query/video_generation/(.+)", path):
            tid = unquote(m.group(1))
            with self.server.lock:
                task = self.server.v2_tasks.get(tid)
                if task is None or task["status"] == "expired":
                    if task is not None:
                        task["query_count"] += 1
                    return self._send_json({"error": {"code": "invalid_task_id", "message": "task not found or expired"}}, status=404)
                task["query_count"] += 1
                st = task["status"]
            res: dict[str, Any] = {"task_id": tid, "status": st, "progress": 1 if st == "succeeded" else 0.2}
            if st == "succeeded":
                res["content"] = {"url": self.server.media_url(f"videos/{tid}.mp4")}
            return self._send_json(res)
        if re.fullmatch(r"/media/videos/(.+)\.mp4", path):
            return self._send_bytes(self.server.mp4, "video/mp4")
        if path.startswith("/media/"):
            rel = unquote(path[len("/media/") :])
            target = (self.server.media_dir / rel).resolve()
            if not target.is_file() or self.server.media_dir.resolve() not in target.parents:
                return self.send_error(404)
            mime = {".png": "image/png", ".mp4": "video/mp4", ".wav": "audio/wav"}.get(target.suffix.lower(), "application/octet-stream")
            return self._send_bytes(target.read_bytes(), mime)
        if self.server.enable_loopback_routes and path == "/e2e/status":
            code, body = self.server.status_e2e(qs.get("id", [""])[0])
            return self._send_json(body, status=code)
        if self.server.enable_loopback_routes and path == "/e2e/download":
            with self.server.lock:
                self.server.download_hits[qs.get("id", [""])[0]] += 1
            return self._send_bytes(self.server.default_png, "image/png", {"X-Media-Name": "recovered.png"})
        self.send_error(404)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path, qs = parsed.path, parse_qs(parsed.query)
        if path == "/v1/files/upload":
            raw_bytes = self._read_body()
            self.server.record_http_request("POST", path, parsed.query, dict(self.headers))
            msg = BytesParser(policy=policy.default).parsebytes(
                b"Content-Type: " + self.headers.get("Content-Type", "").encode() + b"\r\nMIME-Version: 1.0\r\n\r\n" + raw_bytes
            )
            purpose = filename = ctype = ""
            file_bytes = b""
            for part in msg.iter_parts():
                name, data = part.get_param("name", header="content-disposition"), part.get_payload(decode=True) or b""
                if name == "purpose":
                    purpose = data.decode(errors="replace")
                elif name == "file":
                    filename, ctype, file_bytes = part.get_filename() or "", part.get_content_type(), data
            fid = self.server.record_upload(purpose, filename, ctype, file_bytes)
            return self._send_json({"base_resp": {"status_code": 0, "status_msg": "success"}, "file": {"file_id": fid}})

        raw = self._read_body().decode(errors="replace")
        payload = json.loads(raw) if raw else {}
        self.server.record_http_request("POST", path, parsed.query, dict(self.headers), raw)

        if path.endswith("/get_voice"):
            with self.server.lock:
                self.server.voice_requests.append(payload)
                self.server.voice_refreshes += 1
                if payload.get("voice_type") == "all":
                    self.server.voice_all_count += 1
                if self.server.voice_network_fail:
                    return self.send_error(503, "E2E voice network failure")
                if self.server.voice_refresh_fail and payload.get("voice_type") == "all":
                    return self._send_json({"base_resp": {"status_code": 1000, "status_msg": "E2E voice refresh failed"}})
                voices = [dict(v) for v in self.server.voices]
            return self._send_json({"base_resp": {"status_code": 0, "status_msg": "success"}, "system_voice": voices, "voice_cloning": [], "voice_generation": []})
        if path == "/v1/image_generation":
            seq, data, rel = self.server.record_image(str(payload.get("prompt", "")), raw)
            out = {"image_base64": [base64.b64encode(data).decode()]} if seq % 2 else {"image_urls": [self.server.media_url(rel)]}
            return self._send_json({"base_resp": {"status_code": 0, "status_msg": "success"}, "data": out})
        if path in ("/v1/images/generations", "/v1/images/edits"):
            _, data, rel = self.server.record_image(str(payload.get("prompt", "")), raw)
            return self._send_json({"data": [{"b64_json": base64.b64encode(data).decode()} if path.endswith("/edits") else {"url": self.server.media_url(rel)}]})
        if path == "/v1/t2a_v2":
            _, data = self.server.record_audio("tts", str(payload.get("text", "")), raw)
            return self._send_json({"base_resp": {"status_code": 0, "status_msg": "success"}, "data": {"audio": data.hex()}})
        if path == "/v1/music_generation":
            marker = str(payload.get("prompt", ""))
            with self.server.lock:
                fail = self.server.music_permission_error or ("音乐权限错误" in marker)
            if fail:
                with self.server.lock:
                    self.server.audio_requests.append({"kind": "music", "marker": marker, "prompt": marker, "raw": raw, "sequence": len(self.server.audio_requests) + 1})
                return self._send_json({"base_resp": {"status_code": 2013, "status_msg": "当前账号无该音乐模型使用权限（2026-08-20 后政策限制）"}})
            _, data = self.server.record_audio("music", marker, raw)
            return self._send_json({"base_resp": {"status_code": 0, "status_msg": "success"}, "data": {"audio": data.hex()}})
        if path == "/v1/video_generation":
            return self._send_json({"task_id": self.server.create_v1_task(payload, raw)["id"], "base_resp": {"status_code": 0, "status_msg": "success"}})
        if path == "/v2/video_generation":
            return self._send_json({"task_id": self.server.create_v2_task(payload, raw)["id"]})
        if path in ("/v1/chat/completions", "/v1/responses", "/v1/messages"):
            return self._handle_text_stream({"/v1/chat/completions": "openai_chat", "/v1/responses": "openai_responses", "/v1/messages": "anthropic_messages"}[path], payload, raw)
        if re.fullmatch(r"/v1beta/models/.+:streamGenerateContent", path):
            return self._handle_text_stream("google_gemini", payload, raw)
        if self.server.enable_loopback_routes and path == "/e2e/submit":
            try:
                return self._send_json(self.server.submit_e2e(payload))
            except ValueError as cause:
                return self._send_json({"error": str(cause)}, status=400)
        if self.server.enable_loopback_routes and path == "/e2e/cancel":
            code, body = self.server.cancel_e2e(qs.get("id", [""])[0])
            return self._send_json(body, status=code)
        self.send_error(404)

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        self.server.record_http_request("DELETE", parsed.path, parsed.query, dict(self.headers))
        m = re.fullmatch(r"/v2/video_generation/(.+)", parsed.path)
        if not m:
            return self.send_error(404)
        tid = unquote(m.group(1))
        with self.server.lock:
            self.server.delete_requests.append(tid)
            if tid in self.server.v2_tasks:
                self.server.v2_tasks[tid].update({"status": "cancelled", "deleted": True})
        self._send_json({"task_id": tid, "status": "cancelled", "action": "cancelled"})

    def _emit_sse(self, protocol: str, text: str, *, finish: bool = False) -> None:
        if protocol == "openai_chat":
            chunk = f"data: {json.dumps({'choices': [{'delta': {'content': text}}]}, ensure_ascii=False)}\n\n"
        elif protocol == "openai_responses":
            chunk = f"event: response.output_text.delta\ndata: {json.dumps({'type': 'response.output_text.delta', 'delta': text}, ensure_ascii=False)}\n\n"
        elif protocol == "anthropic_messages":
            chunk = f"event: content_block_delta\ndata: {json.dumps({'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': text}}, ensure_ascii=False)}\n\n"
        else:
            cand: dict[str, Any] = {"content": {"parts": [{"text": text}]}}
            if finish:
                cand["finishReason"] = "STOP"
            chunk = f"data: {json.dumps({'candidates': [cand]}, ensure_ascii=False)}\n\n"
        self.wfile.write(chunk.encode())
        self.wfile.flush()

    def _handle_text_stream(self, protocol: str, payload: dict[str, Any], raw: str) -> None:
        text = text_from_payload(protocol, payload)
        with self.server.lock:
            self.server.text_requests.append({"protocol": protocol, "path": self.path, "headers": dict(self.headers), "body": payload, "raw": raw, "text": text, "prompt": text})
            abort = self.server.abort_next_text_stream or any(m in text for m in self.server.stream_abort_markers)
            self.server.abort_next_text_stream = False

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if abort:
            self._emit_sse(protocol, "不应提交")
            self.close_connection = True
            return

        reply = self.server.text_resolver(text)
        chunks = [reply] if len(reply) <= 2 else [reply[: len(reply) // 2], reply[len(reply) // 2 :]]
        for idx, piece in enumerate(chunks):
            self._emit_sse(protocol, piece, finish=(idx == len(chunks) - 1))
        tail = {
            "openai_chat": b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            "openai_responses": b'event: response.completed\ndata: {"type":"response.completed"}\n\n',
            "anthropic_messages": b'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        }.get(protocol, b"")
        if tail:
            self.wfile.write(tail)
            self.wfile.flush()
