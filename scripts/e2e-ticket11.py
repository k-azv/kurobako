#!/usr/bin/env python3
"""Ticket 11 桌面验收：生产驱动四节点全链路与跨重启恢复"""

import argparse
import base64
import hashlib
import importlib.util
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
import threading
import time
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import e2e_harness as harness


ROOT = Path(__file__).resolve().parent.parent
SCREENSHOT_DIR = Path("/tmp/kurobako-ticket11-e2e-screenshots")
SCREENSHOTS = []


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ui = load_module("ticket11_ui", Path(__file__).with_name("e2e-ticket06.py"))
text_ui = load_module("ticket11_text", Path(__file__).with_name("e2e-ticket02.py"))
ticket10_media = load_module(
    "ticket11_media", Path(__file__).with_name("e2e-ticket10.py")
)
media_ui = ui.previous
references = ui.references
make_wav = ticket10_media.make_wav


def make_mp4(path):
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x4d7ea8:s=320x180:r=12",
            "-t",
            "1.5",
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-movflags",
            "+faststart",
            str(path),
        ],
        check=True,
    )
    return path.read_bytes()


def color_for(seed, offset=0):
    digest = hashlib.sha256(seed.encode()).digest()
    return (
        48 + (digest[offset] + digest[0]) % 176,
        48 + (digest[offset + 1] + digest[1]) % 176,
        48 + (digest[offset + 2] + digest[2]) % 176,
    )


class FakeProvider(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, media_dir):
        self.lock = threading.RLock()
        self.media_dir = Path(media_dir)
        self.media_dir.mkdir(parents=True, exist_ok=True)
        self.mp4 = make_mp4(self.media_dir / "generated.mp4")
        self.tts_audio = make_wav(440, 700)
        self.music_audio = make_wav(523, 900)
        self.next_file_id = 1000
        self.next_v1_id = 0
        self.next_v2_id = 0
        self.image_outputs = {}
        self.audio_outputs = {}
        self.image_requests = []
        self.audio_requests = []
        self.text_requests = []
        self.v1_requests = []
        self.v2_requests = []
        self.v1_tasks = {}
        self.v2_tasks = {}
        self.uploads = []
        self.voice_requests = []
        self.delete_requests = []
        self.voice_all_count = 0
        self.voice_refresh_fail = False
        super().__init__(("127.0.0.1", 0), FakeProviderHandler)

    @property
    def base_url(self):
        return f"http://127.0.0.1:{self.server_address[1]}"

    def media_url(self, relative):
        return self.base_url + "/media/" + relative

    def next_file(self):
        with self.lock:
            self.next_file_id += 1
            return self.next_file_id

    def record_image(self, prompt, raw=None):
        with self.lock:
            sequence = len(self.image_requests) + 1
            self.image_requests.append(
                {"prompt": prompt, "raw": raw or "", "sequence": sequence}
            )
            color = color_for(f"{prompt}:{sequence}", sequence % 3)
            width, height = 640, 360
            if "H3" in prompt:
                width, height = 512, 288
            data = media_ui.make_png(width, height, color)
            token = f"H3" if "H3" in prompt else f"image-{sequence}"
            path = f"images/{token}-{sequence}.png"
            (self.media_dir / path).parent.mkdir(parents=True, exist_ok=True)
            (self.media_dir / path).write_bytes(data)
            self.image_outputs[prompt] = data
            return sequence, data, path

    def record_audio(self, kind, marker):
        with self.lock:
            sequence = len(self.audio_requests) + 1
            data = self.tts_audio if kind == "tts" else self.music_audio
            self.audio_outputs[marker] = data
            self.audio_requests.append(
                {
                    "kind": kind,
                    "marker": marker,
                    "prompt": marker,
                    "raw": "",
                    "sequence": sequence,
                }
            )
            return sequence, data

    def record_upload(self, purpose, filename, content_type, data):
        with self.lock:
            file_id = self.next_file()
            self.uploads.append(
                {
                    "file_id": file_id,
                    "purpose": purpose,
                    "filename": filename,
                    "content_type": content_type,
                    "data": data,
                }
            )
            return file_id

    def create_v1_task(self, payload, raw):
        with self.lock:
            self.next_v1_id += 1
            task_id = f"v1-{self.next_v1_id}"
            file_id = self.next_file()
            prompt = str(payload.get("prompt", ""))
            task = {
                "id": task_id,
                "file_id": file_id,
                "prompt": prompt,
                "payload": payload,
                "raw": raw,
                "status": "Success",
                "query_count": 0,
            }
            self.v1_tasks[task_id] = task
            self.v1_requests.append(
                {"task_id": task_id, "prompt": prompt, "payload": payload, "raw": raw}
            )
            return task

    def create_v2_task(self, payload, raw):
        with self.lock:
            self.next_v2_id += 1
            task_id = f"v2-{self.next_v2_id}"
            text = "\n".join(
                str(item.get("text", ""))
                for item in payload.get("content", [])
                if item.get("type") == "text"
            )
            queued = any(
                marker in text
                for marker in ("取消排队", "重启接回", "重启过期")
            )
            task = {
                "id": task_id,
                "prompt": text,
                "payload": payload,
                "raw": raw,
                "status": "queued" if queued else "succeeded",
                "query_count": 0,
                "deleted": False,
            }
            self.v2_tasks[task_id] = task
            self.v2_requests.append(
                {"task_id": task_id, "prompt": text, "payload": payload, "raw": raw}
            )
            return task

    def latest_v2_for(self, marker):
        with self.lock:
            for task in reversed(list(self.v2_tasks.values())):
                if marker in task["prompt"]:
                    return task
        raise AssertionError(f"missing v2 task containing {marker!r}")

    def complete(self, marker):
        task = self.latest_v2_for(marker)
        with self.lock:
            task["status"] = "succeeded"
        return task

    def expire(self, marker):
        task = self.latest_v2_for(marker)
        with self.lock:
            task["status"] = "expired"
        return task

    def v2_create_count(self, marker=None):
        with self.lock:
            if marker is None:
                return len(self.v2_requests)
            return sum(1 for item in self.v2_requests if marker in item["prompt"])

    def v1_create_count(self, marker=None):
        with self.lock:
            if marker is None:
                return len(self.v1_requests)
            return sum(1 for item in self.v1_requests if marker in item["prompt"])

    def latest_request(self, values, marker):
        with self.lock:
            for item in reversed(values):
                if marker in item.get("prompt", ""):
                    return item
        raise AssertionError(f"missing fake request containing {marker!r}")

    def query_count(self, marker):
        task = self.latest_v2_for(marker)
        with self.lock:
            return task["query_count"]

    def last_upload_count(self):
        with self.lock:
            return len(self.uploads)


class FakeProviderHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        return

    def send_json(self, value, status=200):
        payload = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def send_media(self, name, mime):
        path = self.server.media_dir / name
        if not path.is_file():
            self.send_error(404)
            return
        payload = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def read_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        return self.rfile.read(length) if length else b""

    def read_json(self):
        body = self.read_body()
        return json.loads(body) if body else {}, body.decode(errors="replace")

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/v1/get_voice":
            payload, _ = self.read_json()
            with self.server.lock:
                self.server.voice_requests.append(payload)
                if payload.get("voice_type") == "all":
                    self.server.voice_all_count += 1
                    if self.server.voice_refresh_fail:
                        self.send_json(
                            {
                                "base_resp": {
                                    "status_code": 1000,
                                    "status_msg": "E2E voice refresh failed",
                                }
                            }
                        )
                        return
            self.send_json(
                {
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                    "system_voice": [
                        {"voice_id": "e2e-voice-1", "voice_name": "E2E 磁性男声"},
                        {"voice_id": "e2e-voice-2", "voice_name": "E2E 清亮女声"},
                    ],
                    "voice_cloning": [],
                    "voice_generation": [],
                }
            )
            return
        if path == "/v1/image_generation":
            payload, raw = self.read_json()
            prompt = str(payload.get("prompt", ""))
            sequence, data, media_path = self.server.record_image(prompt, raw)
            with self.server.lock:
                self.server.image_requests[-1]["raw"] = raw
            if sequence % 2:
                self.send_json(
                    {
                        "base_resp": {"status_code": 0, "status_msg": "success"},
                        "data": {
                            "image_base64": [
                                base64.b64encode(data).decode()
                            ]
                        },
                    }
                )
            else:
                self.send_json(
                    {
                        "base_resp": {"status_code": 0, "status_msg": "success"},
                        "data": {
                            "image_urls": [self.server.media_url(media_path)]
                        },
                    }
                )
            return
        if path in ("/v1/images/generations", "/v1/images/edits"):
            payload, raw = self.read_json()
            prompt = str(payload.get("prompt", ""))
            _, data, media_path = self.server.record_image(prompt, raw)
            with self.server.lock:
                self.server.image_requests[-1]["raw"] = raw
            if path.endswith("/edits"):
                self.send_json(
                    {
                        "data": [
                            {"b64_json": base64.b64encode(data).decode()}
                        ]
                    }
                )
            else:
                self.send_json(
                    {"data": [{"url": self.server.media_url(media_path)}]}
                )
            return
        if path == "/v1/t2a_v2":
            payload, raw = self.read_json()
            marker = str(payload.get("text", ""))
            _, data = self.server.record_audio("tts", marker)
            with self.server.lock:
                self.server.audio_requests[-1]["raw"] = raw
            self.send_json(
                {
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                    "data": {"audio": data.hex()},
                }
            )
            return
        if path == "/v1/music_generation":
            payload, raw = self.read_json()
            marker = str(payload.get("prompt", ""))
            with self.server.lock:
                self.server.audio_requests.append(
                    {
                        "kind": "music",
                        "marker": marker,
                        "prompt": marker,
                        "raw": raw,
                        "sequence": len(self.server.audio_requests) + 1,
                    }
                )
            if "音乐权限错误" in marker:
                self.send_json(
                    {
                        "base_resp": {
                            "status_code": 2013,
                            "status_msg": "当前账号无该音乐模型使用权限（2026-08-20 后政策限制）",
                        }
                    }
                )
                return
            data = self.server.music_audio
            with self.server.lock:
                self.server.audio_outputs[marker] = data
            self.send_json(
                {
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                    "data": {"audio": data.hex()},
                }
            )
            return
        if path == "/v1/files/upload":
            body = self.read_body()
            message = BytesParser(policy=policy.default).parsebytes(
                b"Content-Type: "
                + self.headers.get("Content-Type", "").encode()
                + b"\r\nMIME-Version: 1.0\r\n\r\n"
                + body
            )
            purpose = ""
            filename = ""
            content_type = ""
            data = b""
            for part in message.iter_parts():
                name = part.get_param("name", header="content-disposition")
                payload = part.get_payload(decode=True) or b""
                if name == "purpose":
                    purpose = payload.decode(errors="replace")
                elif name == "file":
                    filename = part.get_filename() or ""
                    content_type = part.get_content_type()
                    data = payload
            file_id = self.server.record_upload(
                purpose, filename, content_type, data
            )
            self.send_json(
                {
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                    "file": {"file_id": file_id},
                }
            )
            return
        if path == "/v1/video_generation":
            payload, raw = self.read_json()
            task = self.server.create_v1_task(payload, raw)
            self.send_json(
                {
                    "task_id": task["id"],
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                }
            )
            return
        if path == "/v2/video_generation":
            payload, raw = self.read_json()
            task = self.server.create_v2_task(payload, raw)
            self.send_json({"task_id": task["id"]})
            return
        if path == "/v1/chat/completions":
            self.handle_text_stream("openai_chat")
            return
        if path == "/v1/responses":
            self.handle_text_stream("openai_responses")
            return
        if path == "/v1/messages":
            self.handle_text_stream("anthropic_messages")
            return
        if re.fullmatch(
            r"/v1beta/models/.+:streamGenerateContent", path
        ):
            self.handle_text_stream("google_gemini")
            return
        self.send_error(404)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path in ("/v1/models", "/v1beta/models"):
            if path == "/v1beta/models":
                self.send_json(
                    {
                        "models": [
                            {"name": "models/e2e-gemini"},
                            {"name": "models/gemini-2.5-flash"},
                        ]
                    }
                )
            else:
                self.send_json(
                    {
                        "data": [
                            {"id": "e2e-chat"},
                            {"id": "e2e-responses"},
                            {"id": "e2e-anthropic"},
                        ]
                    }
                )
            return
        if path == "/failure/v1/models":
            self.send_json(
                {"error": {"message": "E2E connectivity failure"}}, status=500
            )
            return
        if path == "/v1/query/video_generation":
            task_id = parse_qs(parsed.query).get("task_id", [""])[0]
            task = self.server.v1_tasks.get(task_id)
            if task is None:
                self.send_json(
                    {
                        "base_resp": {
                            "status_code": 2013,
                            "status_msg": "invalid task_id",
                        }
                    },
                    status=404,
                )
                return
            task["query_count"] += 1
            self.send_json(
                {
                    "task_id": task_id,
                    "status": "Success",
                    "file_id": task["file_id"],
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                }
            )
            return
        if path == "/v1/files/retrieve":
            file_id = parse_qs(parsed.query).get("file_id", [""])[0]
            task_id = "-"
            for task in self.server.v1_tasks.values():
                if str(task["file_id"]) == file_id:
                    task_id = task["id"]
                    break
            self.send_json(
                {
                    "file": {
                        "download_url": self.server.media_url(
                            f"videos/{task_id}.mp4"
                        )
                    },
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                }
            )
            return
        match = re.fullmatch(r"/v2/query/video_generation/(.+)", path)
        if match:
            task_id = unquote(match.group(1))
            task = self.server.v2_tasks.get(task_id)
            if task is None or task["status"] == "expired":
                if task is not None:
                    task["query_count"] += 1
                self.send_json(
                    {
                        "error": {
                            "code": "invalid_task_id",
                            "message": "task not found or expired",
                        }
                    },
                    status=404,
                )
                return
            task["query_count"] += 1
            result = {
                "task_id": task_id,
                "status": task["status"],
                "progress": 1 if task["status"] == "succeeded" else 0.2,
            }
            if task["status"] == "succeeded":
                result["content"] = {
                    "url": self.server.media_url(f"videos/{task_id}.mp4")
                }
            self.send_json(result)
            return
        match = re.fullmatch(r"/media/videos/(.+)\.mp4", path)
        if match:
            task_id = unquote(match.group(1))
            target = self.server.media_dir / "videos" / f"{task_id}.mp4"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(self.server.mp4)
            self.send_media(f"videos/{task_id}.mp4", "video/mp4")
            return
        if path.startswith("/media/"):
            self.send_media(path[len("/media/") :], self.mime_for(path))
            return
        self.send_error(404)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        match = re.fullmatch(r"/v2/video_generation/(.+)", parsed.path)
        if not match:
            self.send_error(404)
            return
        task_id = unquote(match.group(1))
        task = self.server.v2_tasks.get(task_id)
        with self.server.lock:
            self.server.delete_requests.append(task_id)
            if task is not None:
                task["status"] = "cancelled"
                task["deleted"] = True
        self.send_json(
            {"task_id": task_id, "status": "cancelled", "action": "cancelled"}
        )

    def mime_for(self, path):
        if path.endswith(".png"):
            return "image/png"
        if path.endswith(".mp4"):
            return "video/mp4"
        if path.endswith(".wav"):
            return "audio/wav"
        return "application/octet-stream"

    def handle_text_stream(self, protocol):
        payload, raw = self.read_json()
        text = text_from_payload(protocol, payload)
        with self.server.lock:
            self.server.text_requests.append(
                {
                    "protocol": protocol,
                    "path": self.path,
                    "headers": dict(self.headers),
                    "body": payload,
                    "raw": raw,
                    "text": text,
                    "prompt": text,
                }
            )
        output = text_response_for(text)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if "失败回滚" in text:
            if protocol == "openai_chat":
                self.wfile.write(
                    b'data: {"choices":[{"delta":{"content":"\\u4e0d\\u5e94\\u63d0\\u4ea4"}}]}\n\n'
                )
            elif protocol == "openai_responses":
                self.wfile.write(
                    b'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"\\u4e0d\\u5e94\\u63d0\\u4ea4"}\n\n'
                )
            elif protocol == "anthropic_messages":
                self.wfile.write(
                    b'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\\u4e0d\\u5e94\\u63d0\\u4ea4"}}\n\n'
                )
            else:
                self.wfile.write(
                    b'data: {"candidates":[{"content":{"parts":[{"text":"\\u4e0d\\u5e94\\u63d0\\u4ea4"}]}}]}\n\n'
                )
            self.wfile.flush()
            self.close_connection = True
            return
        chunks = split_text(output)
        if protocol == "openai_chat":
            for chunk in chunks:
                event = {
                    "choices": [{"delta": {"content": chunk}}],
                }
                self.wfile.write(
                    ("data: " + json.dumps(event, ensure_ascii=False) + "\n\n").encode()
                )
                self.wfile.flush()
            self.wfile.write(
                b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
            )
            self.wfile.write(b"data: [DONE]\n\n")
        elif protocol == "openai_responses":
            for chunk in chunks:
                event = {
                    "type": "response.output_text.delta",
                    "delta": chunk,
                }
                self.wfile.write(
                    (
                        "event: response.output_text.delta\ndata: "
                        + json.dumps(event, ensure_ascii=False)
                        + "\n\n"
                    ).encode()
                )
                self.wfile.flush()
            self.wfile.write(
                b'event: response.completed\ndata: {"type":"response.completed"}\n\n'
            )
        elif protocol == "anthropic_messages":
            for chunk in chunks:
                event = {
                    "type": "content_block_delta",
                    "delta": {"type": "text_delta", "text": chunk},
                }
                self.wfile.write(
                    (
                        "event: content_block_delta\ndata: "
                        + json.dumps(event, ensure_ascii=False)
                        + "\n\n"
                    ).encode()
                )
                self.wfile.flush()
            self.wfile.write(
                b'event: message_stop\ndata: {"type":"message_stop"}\n\n'
            )
        else:
            for index, chunk in enumerate(chunks):
                candidate = {
                    "content": {"parts": [{"text": chunk}]},
                }
                if index == len(chunks) - 1:
                    candidate["finishReason"] = "STOP"
                event = {"candidates": [candidate]}
                self.wfile.write(
                    ("data: " + json.dumps(event, ensure_ascii=False) + "\n\n").encode()
                )
                self.wfile.flush()

    def do_HEAD(self):
        self.send_error(404)


def text_from_payload(protocol, payload):
    parts = []
    if protocol == "openai_chat":
        for message in payload.get("messages", []):
            content = message.get("content", "")
            if isinstance(content, str):
                parts.append(content)
            else:
                for item in content:
                    if item.get("type") == "text":
                        parts.append(str(item.get("text", "")))
    elif protocol == "openai_responses":
        for item in payload.get("input", []):
            for content in item.get("content", []):
                if content.get("type") == "input_text":
                    parts.append(str(content.get("text", "")))
    elif protocol == "anthropic_messages":
        for message in payload.get("messages", []):
            for content in message.get("content", []):
                if content.get("type") == "text":
                    parts.append(str(content.get("text", "")))
    else:
        for content in payload.get("contents", []):
            for part in content.get("parts", []):
                if "text" in part:
                    parts.append(str(part.get("text", "")))
    return "\n".join(parts)


def text_response_for(text):
    if "生成正文一" in text:
        return "第一版正文"
    if "改写正文二" in text:
        return "第二版正文"
    if "改写正文三" in text:
        return "第三版正文"
    if "改写正文四" in text:
        return "第四版正文"
    return "E2E 流式正文"


def split_text(value):
    if len(value) <= 2:
        return [value]
    midpoint = max(1, len(value) // 2)
    return [value[:midpoint], value[midpoint:]]


def screenshot(automation, window_id, name):
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    path = SCREENSHOT_DIR / name
    harness.capture_window(automation, window_id, path)
    SCREENSHOTS.append(path)
    print(f"screenshot: {path.resolve()}")
    return path


def dom_click(automation, selector):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        element.click();
        return true
        """
    )


def node_ids(automation):
    return automation.eval(
        "return [...document.querySelectorAll('.react-flow__node')]"
        ".map(element=>element.dataset.id)"
    )


def get_node(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})"
    )


def get_draft(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(node_id)})"
    )


def node_versions(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.ListNodeVersions',{json.dumps(node_id)})"
    )


def asset_metadata(automation, asset_id):
    return automation.eval(
        f"return await window.mygo.call('Assets.GetAssetMetadata',{json.dumps(asset_id)})"
    )


def upload_for_uri(fake, uri):
    prefix = "mm_file://"
    assert uri.startswith(prefix), uri
    file_id = int(uri[len(prefix) :])
    with fake.lock:
        for upload in fake.uploads:
            if upload["file_id"] == file_id:
                return upload
    raise AssertionError(f"missing upload {file_id}")


def project_tasks(automation, project_id):
    return automation.eval(
        f"return await window.mygo.call("
        f"'Generation.ListProjectTasks',{json.dumps(project_id)})"
    )


def get_task(automation, task_id):
    return automation.eval(
        f"return await window.mygo.call('Generation.GetTask',{json.dumps(task_id)})"
    )


def wait_task(automation, task_id, predicate, label, timeout=60):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            last = get_task(automation, task_id)
        except RuntimeError:
            time.sleep(0.1)
            continue
        if predicate(last):
            return last
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def latest_task_for_node(automation, project_id, node_id):
    values = [
        task for task in project_tasks(automation, project_id)
        if task["node_id"] == node_id
    ]
    if not values:
        return None
    return values[0]


def submit_task(automation, project_id, node_id, label):
    before = {
        value["id"] for value in project_tasks(automation, project_id)
    }
    ui.click(automation, "[aria-label=生成]")
    deadline = time.monotonic() + 20
    last = None
    while time.monotonic() < deadline:
        values = project_tasks(automation, project_id)
        for value in values:
            if value["node_id"] == node_id and value["id"] not in before:
                last = value
                return value
        time.sleep(0.1)
    raise AssertionError(f"timed out creating task for {label}: {last}")


def wait_node(automation, node_id, predicate, label, timeout=45):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            last = get_node(automation, node_id)
        except RuntimeError:
            time.sleep(0.1)
            continue
        if predicate(last):
            return last
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def wait_versions(automation, node_id, count, label, timeout=60):
    deadline = time.monotonic() + timeout
    last = []
    while time.monotonic() < deadline:
        try:
            last = node_versions(automation, node_id)
        except RuntimeError:
            time.sleep(0.1)
            continue
        if len(last) == count and all(
            value.get("media") and value["media"].get("media_url")
            for value in last
        ):
            return last
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def wait_node_unlocked(automation, node_id, timeout=45):
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{node_id}"] .canvas-node');
        return Boolean(node) && node.dataset.taskLocked!=='true'
        """,
        f"unlocked {node_id}",
        deadline=time.monotonic() + timeout,
    )


def generate_version(automation, node_id, expected_count, label):
    ui.click(automation, "[aria-label=生成]")
    deadline = time.monotonic() + 60
    last = None
    last_versions = []
    while time.monotonic() < deadline:
        try:
            last = get_node(automation, node_id)
            last_versions = node_versions(automation, node_id)
        except RuntimeError:
            time.sleep(0.1)
            continue
        if (
            last["version_count"] == expected_count
            and len(last_versions) == expected_count
            and last["current_asset_id"]
            and last["selected_version_id"] == last_versions[-1]["id"]
        ):
            wait_node_unlocked(automation, node_id)
            return last_versions
        time.sleep(0.1)
    raise AssertionError(
        f"timed out generating {label}: node={last} versions={last_versions}"
    )


def open_config(automation, node_id):
    ui.open_config(automation, node_id, click_fraction=(0.82, 0.18))


def close_config(automation):
    if automation.eval(
        "return !!document.querySelector("
        "'[data-testid=node-configuration-dock]')"
    ):
        ui.close_config(automation)


def ensure_version_strip(automation, node_id):
    if automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=version-strip-{node_id}]')"
    ):
        return
    ui.click(automation, f"[data-testid=version-trigger-{node_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=version-strip-{node_id}]')",
        f"version strip {node_id}",
    )


def ensure_audio_drawer(automation, node_id):
    if automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=audio-version-drawer-{node_id}]')"
    ):
        return
    ui.click(automation, f"[data-testid=version-trigger-{node_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=audio-version-drawer-{node_id}]')",
        f"audio drawer {node_id}",
    )


def switch_version(automation, node_id, version, apply_config, label):
    ensure_version_strip(automation, node_id)
    ui.click(
        automation,
        f'[data-version-id="{version["id"]}"] .version-thumbnail-select',
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=version-switch-apply-checkbox]')",
        f"{label} dialog",
    )
    checked = automation.eval(
        "return document.querySelector("
        "'[data-testid=version-switch-apply-checkbox]').checked"
    )
    if apply_config and not checked:
        dom_click(automation, "[data-testid=version-switch-apply-checkbox]")
        harness.wait_for(
            automation,
            "return document.querySelector("
            "'[data-testid=version-switch-apply-checkbox]').checked",
            f"{label} apply checkbox",
        )
    ui.click(automation, "[data-testid=version-switch-confirm]")
    wait_node(
        automation,
        node_id,
        lambda value: value["selected_version_id"] == version["id"]
        and value["current_asset_id"] == version["output_asset_id"],
        f"{label} selected",
    )


def switch_audio_version(automation, node_id, version, apply_config, label):
    ensure_audio_drawer(automation, node_id)
    current = get_node(automation, node_id)
    if current["selected_version_id"] != version["id"]:
        automation.eval(
            f"""
            const track=document.querySelector(
              '.audio-version-track[data-version-id="{version["id"]}"]'
            );
            if(!track)throw new Error('missing audio version track');
            const rect=track.getBoundingClientRect();
            track.dispatchEvent(new MouseEvent('click',{{
              bubbles:true,cancelable:true,view:window,button:0,detail:1,
              clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,
            }}));
            return true
            """
        )
        harness.wait_for(
            automation,
            "return !!document.querySelector("
            "'[data-testid=version-switch-apply-checkbox]')",
            f"{label} dialog",
        )
        checked = automation.eval(
            "return document.querySelector("
            "'[data-testid=version-switch-apply-checkbox]').checked"
        )
        if apply_config and not checked:
            dom_click(
                automation,
                "[data-testid=version-switch-apply-checkbox]",
            )
        ui.click(automation, "[data-testid=version-switch-confirm]")
    wait_node(
        automation,
        node_id,
        lambda value: value["selected_version_id"] == version["id"],
        f"{label} selected",
    )


def open_viewer(automation, node_id):
    point = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        if(!node)throw new Error('missing viewer node');
        const bounds=node.getBoundingClientRect();
        return [bounds.left+bounds.width*0.82,bounds.top+bounds.height*0.18]
        """
    )
    automation.eval(
        f"""
        const [x,y]={json.dumps(point)};
        const node=document.querySelector('[data-id="{node_id}"] .node-main-card');
        const target=document.elementFromPoint(x,y);
        if(!target||!target.closest('[data-id="{node_id}"] .node-main-card')){{
          throw new Error('viewer node obscured');
        }}
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y}};
        const send=(detail)=>{{
          target.dispatchEvent(new PointerEvent('pointerdown',{{...base,detail,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
          target.dispatchEvent(new MouseEvent('mousedown',{{...base,detail,buttons:1}}));
          target.dispatchEvent(new PointerEvent('pointerup',{{...base,detail,pointerId:1,pointerType:'mouse',isPrimary:true}}));
          target.dispatchEvent(new MouseEvent('mouseup',{{...base,detail}}));
          target.dispatchEvent(new MouseEvent('click',{{...base,detail}}));
        }};
        send(1);
        await new Promise(resolve=>setTimeout(resolve,60));
        send(2);
        target.dispatchEvent(new MouseEvent('dblclick',{{...base,detail:2}}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[aria-label=媒体查看器]')",
        "media viewer",
    )


def close_viewer(automation):
    ui.click(automation, ".media-viewer [aria-label=关闭]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[aria-label=媒体查看器]')",
        "media viewer close",
    )


def open_viewer_metadata(automation, node_id):
    open_viewer(automation, node_id)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-toggle]')",
        "viewer metadata toggle",
    )
    ui.click(automation, "[data-testid=viewer-metadata-toggle]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-panel]')",
        "viewer metadata panel",
    )
    return automation.eval(
        "return document.querySelector("
        "'[data-testid=viewer-metadata-panel]').textContent"
    )


def export_viewer_media(automation, target, expected):
    media_ui.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(target)}
    )
    ui.click(automation, ".media-viewer [aria-label=另存为]")
    media_ui.wait_export(target, expected)


def export_node_media(automation, node_id, target, expected):
    media_ui.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(target)}
    )
    media_ui.node_context(automation, node_id, "node-context-export")
    media_ui.wait_export(target, expected)


def open_provider_manager(automation):
    if automation.eval(
        "return !!document.querySelector("
        "'[data-testid=provider-manager-dialog]')"
    ):
        return
    ui.open_provider_manager(automation)


def close_provider_manager(automation):
    ui.close_provider_manager(automation)


def provider_list(automation):
    return automation.eval(
        "return await window.mygo.call('Generation.ListProviders')"
    )


def set_provider_base_url(automation, base_url):
    automation.eval(
        "const details=document.querySelector('.provider-advanced');"
        "details.open=true;return true"
    )
    harness.set_input(automation, "provider-base-url-input", base_url)


def wait_provider_feedback(automation, error, fragment):
    selector = ".provider-feedback.is-error" if error else ".provider-feedback"
    script = (
        f"const values=[...document.querySelectorAll({json.dumps(selector)})];"
        f"return values.some(value=>value.textContent.includes({json.dumps(fragment)}))"
    )
    harness.wait_for(automation, script, fragment)


def create_media_provider(automation, name, site, base_url):
    open_provider_manager(automation)
    ui.click(automation, "[data-testid=provider-new-button]")
    harness.set_input(automation, "provider-name-input", name)
    ui.click(automation, "[data-testid=provider-track-media]")
    ui.click(automation, f"[data-testid=provider-site-{site}]")
    set_provider_base_url(automation, base_url)
    harness.set_input(
        automation, "provider-api-key-input", f"{site}-ticket11-key"
    )
    ui.click(automation, "[data-testid=provider-ping-button]")
    wait_provider_feedback(automation, False, "连通性测试成功")
    ui.click(automation, "[data-testid=provider-save-button]")
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Generation.ListProviders'))"
        f".some(value=>value.name==={json.dumps(name)})",
        f"provider {name} saved",
    )
    return next(
        value for value in provider_list(automation) if value["name"] == name
    )


def create_text_provider(
    automation, name, protocol, base_url, model_id
):
    open_provider_manager(automation)
    ui.click(automation, "[data-testid=provider-new-button]")
    harness.set_input(automation, "provider-name-input", name)
    ui.click(automation, "[data-testid=provider-track-text]")
    ui.click(automation, "[data-testid=provider-custom]")
    ui.set_select(automation, "provider-protocol", protocol)
    set_provider_base_url(automation, base_url)
    harness.set_input(
        automation, "provider-api-key-input", f"{name}-ticket11-key"
    )
    harness.set_input(automation, "provider-manual-model-input", model_id)
    ui.click(automation, "[data-testid=provider-add-manual-model]")
    ui.click(automation, "[data-testid=provider-ping-button]")
    wait_provider_feedback(automation, False, "连通性测试成功")
    ui.click(automation, "[data-testid=provider-save-button]")
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Generation.ListProviders'))"
        f".some(value=>value.name==={json.dumps(name)})",
        f"text provider {name} saved",
    )
    return next(
        value for value in provider_list(automation) if value["name"] == name
    )


def verify_ping_failure(automation, base_url):
    open_provider_manager(automation)
    ui.click(automation, "[data-testid=provider-new-button]")
    harness.set_input(automation, "provider-name-input", "Ticket11 Ping 失败")
    ui.click(automation, "[data-testid=provider-track-text]")
    ui.click(automation, "[data-testid=provider-custom]")
    ui.set_select(automation, "provider-protocol", "openai_chat")
    set_provider_base_url(automation, base_url)
    harness.set_input(automation, "provider-api-key-input", "failure-key")
    ui.click(automation, "[data-testid=provider-ping-button]")
    wait_provider_feedback(automation, True, "HTTP 500")
    assert not any(
        value["name"] == "Ticket11 Ping 失败"
        for value in provider_list(automation)
    )
    close_provider_manager(automation)


def choose_parameter_option(automation, label, option):
    ui.select_option(automation, f"[aria-label={label}]", option)


def set_input_value(automation, selector, value):
    automation.eval(
        f"""
        const input=document.querySelector({json.dumps(selector)});
        if(!input)throw new Error('missing input '+{json.dumps(selector)});
        const prototype=input instanceof HTMLTextAreaElement ?
          HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype,'value').set.call(
          input,{json.dumps(value)}
        );
        input.dispatchEvent(new Event('input',{{bubbles:true}}));
        return true
        """
    )


def select_voice(automation, node_id, fake):
    ui.click(automation, "[data-testid=configuration-dynamic-voice_id]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=dynamic-option-popover]')",
        "voice popover",
    )
    initial = fake.voice_all_count
    ui.click(automation, "[data-testid=refresh-options-button]")
    harness.wait_for(
        automation,
        "return [...document.querySelectorAll("
        "'.configuration-dynamic-options [role=option]')]"
        ".some(value=>value.textContent.includes('E2E 磁性男声'))",
        "voice refresh success",
    )
    assert fake.voice_all_count >= initial + 1
    with fake.lock:
        fake.voice_refresh_fail = True
    ui.click(automation, "[data-testid=refresh-options-button]")
    harness.wait_for(
        automation,
        "const note=document.querySelector('.configuration-option-note');"
        "return Boolean(note) && note.textContent.includes('已使用缓存音色')",
        "voice cache fallback notice",
    )
    with fake.lock:
        fake.voice_refresh_fail = False
    ui.click(automation, "[data-testid=refresh-options-button]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.configuration-option-note')",
        "voice refresh recovery",
    )
    set_input_value(automation, "input[aria-label=搜索音色]", "E2E")
    harness.wait_for(
        automation,
        "const options=[...document.querySelectorAll("
        "'.configuration-dynamic-options [role=option]')];"
        "return options.length===2 && options.every("
        "value=>value.textContent.includes('E2E'))",
        "voice search",
    )
    automation.eval(
        f"""
        const options=[...document.querySelectorAll(
          '.configuration-dynamic-options [role=option]'
        )];
        const option=options.find(value=>
          value.textContent.includes('E2E 磁性男声') &&
          value.textContent.includes('e2e-voice-1')
        );
        if(!option)throw new Error('missing E2E voice option');
        option.click();
        return true
        """
    )
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['params']['voice_id']=='e2e-voice-1'",
        "voice selection",
    )


def set_text_body(automation, node_id, body):
    text_ui.open_node_editor(automation, node_id)
    automation.eval(
        f"""
        const editor=document.querySelector('.text-editor-window .tiptap');
        editor.focus();
        document.execCommand('selectAll');
        document.execCommand('insertText',false,{json.dumps(body)});
        return true
        """
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    text_ui.close_editor(automation)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).text_body.includes({json.dumps(body)})",
        f"text body {body}",
    )


def library_snapshot(automation, project_id):
    return automation.eval(
        f"return await window.mygo.call('Library.ListLibrary','project',{json.dumps(project_id)})"
    )


def save_text_to_library(automation, project_id, node_id, name):
    close_config(automation)
    media_ui.node_context(
        automation, node_id, "node-context-save-library"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=save-library-dialog]')",
        "save text library dialog",
    )
    harness.set_input(automation, "save-library-name", name)
    ui.click(automation, "[data-testid=save-library-submit]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=save-library-dialog]')",
        "save text library dialog close",
    )
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        snapshot = library_snapshot(automation, project_id)
        for item in snapshot["asset_items"]:
            if item["name"] == name and item["kind"] == "text":
                return item
        time.sleep(0.1)
    raise AssertionError(f"timed out saving text library item {name}")


def open_task_list(automation):
    if not automation.eval(
        "return !!document.querySelector('[data-testid=task-list-popover]')"
    ):
        ui.click(automation, "[data-testid=task-list-trigger]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=task-list-popover]')",
        "task list popover",
    )


def close_task_list(automation):
    if automation.eval(
        "return !!document.querySelector('[data-testid=task-list-popover]')"
    ):
        ui.click(automation, "[data-testid=task-list-trigger]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=task-list-popover]')",
        "task list close",
    )


def wait_task_lock_state(automation, node_id, locked):
    expected = "true" if locked else "false"
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{node_id}"] .canvas-node');
        if(!node)return false;
        return (node.dataset.taskLocked==='true')==={expected};
        """,
        f"task lock {locked} for {node_id}",
    )


def flush_pending(automation):
    automation.eval("await window.kurobakoFlushPending();return true")


def configure_providers(automation, window_id, fake):
    media_cn = create_media_provider(
        automation, "MiniMax CN", "cn", fake.base_url
    )
    media_intl = create_media_provider(
        automation, "MiniMax Intl", "intl", fake.base_url
    )
    chat = create_text_provider(
        automation,
        "Ticket11 OpenAI Chat",
        "openai_chat",
        fake.base_url + "/v1",
        "e2e-chat",
    )
    responses = create_text_provider(
        automation,
        "Ticket11 OpenAI Responses",
        "openai_responses",
        fake.base_url + "/v1",
        "e2e-responses",
    )
    anthropic = create_text_provider(
        automation,
        "Ticket11 Anthropic Messages",
        "anthropic_messages",
        fake.base_url + "/v1",
        "e2e-anthropic",
    )
    gemini = create_text_provider(
        automation,
        "Ticket11 Gemini",
        "google_gemini",
        fake.base_url,
        "e2e-gemini",
    )
    verify_ping_failure(automation, fake.base_url + "/failure/v1")
    open_provider_manager(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.provider-list-item').length===6",
        "six saved providers",
    )
    ui.click(
        automation, f"[data-testid=provider-item-{media_cn['id']}]"
    )
    ui.click(automation, "[data-testid=provider-ping-button]")
    wait_provider_feedback(automation, False, "连通性测试成功")
    screenshot(automation, window_id, "01-provider-configuration.png")
    close_provider_manager(automation)
    providers = {
        "media_cn": media_cn,
        "media_intl": media_intl,
        "chat": chat,
        "responses": responses,
        "anthropic": anthropic,
        "gemini": gemini,
    }
    assert media_cn["site_id"] == "cn", media_cn
    assert media_intl["site_id"] == "intl", media_intl
    assert {
        chat["protocol"],
        responses["protocol"],
        anthropic["protocol"],
        gemini["protocol"],
    } == {
        "openai_chat",
        "openai_responses",
        "anthropic_messages",
        "google_gemini",
    }
    return providers


def create_workspace_nodes(automation, artifact_dir):
    positions = {
        "image": (150, 180),
        "image_ref1": (430, 180),
        "image_ref2": (710, 180),
        "tts_audio": (990, 180),
        "music_audio": (150, 360),
        "lyrics_text": (430, 360),
        "text": (710, 360),
        "downstream_image": (990, 360),
        "video": (150, 540),
        "video_motion": (430, 540),
        "restart_a": (710, 540),
        "restart_b": (990, 540),
    }
    kinds = {
        "image": "image",
        "image_ref1": "image",
        "image_ref2": "image",
        "tts_audio": "audio",
        "music_audio": "audio",
        "lyrics_text": "text",
        "text": "text",
        "downstream_image": "image",
        "video": "video",
        "video_motion": "video",
        "restart_a": "video",
        "restart_b": "video",
    }
    nodes = {}
    for name, (x, y) in positions.items():
        nodes[name] = ui.add_node_at(automation, kinds[name], x, y)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===12",
        "twelve workspace nodes",
    )

    ref1 = artifact_dir / "ticket11-reference-first.png"
    ref2 = artifact_dir / "ticket11-reference-last.png"
    ref1.write_bytes(media_ui.make_png(320, 180, (70, 130, 160)))
    ref2.write_bytes(media_ui.make_png(320, 180, (160, 94, 72)))
    nodes["image_ref1_path"] = ref1
    nodes["image_ref2_path"] = ref2
    nodes["image_ref1_asset"] = ui.import_node_media(
        automation, nodes["image_ref1"], ref1
    )
    nodes["image_ref2_asset"] = ui.import_node_media(
        automation, nodes["image_ref2"], ref2
    )
    set_text_body(automation, nodes["lyrics_text"], "夜色像潮水漫过旧站台")
    return nodes


def flow_images(automation, window_id, fake, providers, nodes, artifact_dir):
    node_id = nodes["image"]
    open_config(automation, node_id)
    ui.choose_model(automation, providers["media_cn"]["id"], "image-01")
    ui.set_prompt(automation, "图片文生图 V1")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['prompt']=='图片文生图 V1'",
        "image v1 prompt",
    )
    versions = generate_version(automation, node_id, 1, "image v1")
    image_v1 = versions[0]

    ui.click_text(
        automation, ".configuration-mode-tabs button", "参考生图"
    )
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['input_mode']=='reference'",
        "image reference mode",
    )
    ui.open_reference_picker(automation)
    ui.choose_picker_asset(automation, nodes["image_ref1_asset"])
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['references'].some(reference=>"
        "reference['kind']=='independent_asset'&&"
        f"reference['asset_id']==={json.dumps(nodes['image_ref1_asset'])})",
        "image reference asset",
    )
    ui.set_prompt(automation, "图片参考 V2")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['prompt']=='图片参考 V2'",
        "image v2 prompt",
    )
    versions = generate_version(automation, node_id, 2, "image v2")
    image_v2 = versions[1]

    ui.choose_model(
        automation, providers["media_cn"]["id"], "MiniMax-H3-Image"
    )
    ui.set_prompt(automation, "H3 参考 V3")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['model_id']=='MiniMax-H3-Image' && "
        "value['prompt']=='H3 参考 V3'",
        "H3 image prompt",
    )
    versions = generate_version(automation, node_id, 3, "H3 image v3")
    image_v1, image_v2, image_v3 = versions
    assert [value["version_number"] for value in versions] == [1, 2, 3]
    assert len({value["output_asset_id"] for value in versions}) == 3
    request_v1 = fake.latest_request(
        fake.image_requests, "图片文生图 V1"
    )
    request_v2 = fake.latest_request(fake.image_requests, "图片参考 V2")
    request_v3 = fake.latest_request(fake.image_requests, "H3 参考 V3")
    assert "data:image/png;base64," in request_v2["raw"], request_v2
    assert "127.0.0.1" not in request_v2["raw"], request_v2
    assert "data:image/png;base64," in request_v3["raw"], request_v3
    assert '"images"' in request_v3["raw"], request_v3
    assert request_v1["raw"] != request_v2["raw"]

    ensure_version_strip(automation, node_id)
    screenshot(automation, window_id, "02-image-versions.png")
    switch_version(automation, node_id, image_v1, False, "image v1 browse")
    close_config(automation)
    metadata_text = open_viewer_metadata(automation, node_id)
    assert "图片文生图 V1" in metadata_text, metadata_text
    assert "image-01" in metadata_text, metadata_text
    screenshot(automation, window_id, "03-image-metadata-panel.png")
    ui.click(automation, "[data-testid=viewer-apply-config]")
    harness.wait_for(
        automation,
        "const feedback=document.querySelector("
        "'[data-testid=viewer-apply-feedback]');"
        "return Boolean(feedback) && feedback.textContent.includes('已应用到草稿');",
        "image metadata apply",
    )
    close_viewer(automation)
    open_config(automation, node_id)
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['prompt']=='图片文生图 V1' "
        "&& value['model_id']=='image-01'",
        "image metadata draft restore",
    )
    ensure_version_strip(automation, node_id)
    switch_version(automation, node_id, image_v3, False, "image v3 selected")
    close_config(automation)
    export_path = artifact_dir / "image-v3-export.png"
    export_node_media(
        automation,
        node_id,
        export_path,
        fake.image_outputs["H3 参考 V3"],
    )
    ensure_version_strip(automation, node_id)
    screenshot(automation, window_id, "04-image-filmstrip.png")
    return {
        "node": node_id,
        "versions": [image_v1["id"], image_v2["id"], image_v3["id"]],
        "current_asset": image_v3["output_asset_id"],
        "prompts": ["图片文生图 V1", "图片参考 V2", "H3 参考 V3"],
    }


def flow_tts(automation, window_id, fake, providers, nodes, artifact_dir):
    node_id = nodes["tts_audio"]
    open_config(automation, node_id)
    ui.choose_model(
        automation, providers["media_cn"]["id"], "speech-2.8-turbo"
    )
    select_voice(automation, node_id, fake)
    ui.set_prompt(automation, "语音合成 V1")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['prompt']=='语音合成 V1'",
        "TTS prompt",
    )
    versions = generate_version(automation, node_id, 1, "TTS v1")
    tts_v1 = versions[0]
    request = fake.latest_request(fake.audio_requests, "语音合成 V1")
    body = json.loads(request["raw"])
    assert body["voice_setting"]["voice_id"] == "e2e-voice-1", body
    assert request["kind"] == "tts", request

    close_config(automation)
    ui.click(automation, f"[data-testid=audio-play-{node_id}]")
    harness.wait_for(
        automation,
        f"const audio=document.querySelector("
        f"'[data-id=\"{node_id}\"] audio');"
        "return Boolean(audio) && !audio.paused && audio.currentTime>0",
        "TTS in-place playback",
    )
    ui.click(automation, f"[data-testid=audio-play-{node_id}]")
    harness.wait_for(
        automation,
        f"const audio=document.querySelector("
        f"'[data-id=\"{node_id}\"] audio');"
        "return Boolean(audio) && audio.paused",
        "TTS playback pause",
    )
    open_viewer(automation, node_id)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-audio-waveform]')",
        "TTS viewer waveform",
    )
    export_path = artifact_dir / "tts-v1-export.wav"
    export_viewer_media(
        automation, export_path, fake.audio_outputs["语音合成 V1"]
    )
    screenshot(automation, window_id, "05-tts-viewer-waveform.png")
    close_viewer(automation)
    return {
        "node": node_id,
        "version": tts_v1["id"],
        "asset": tts_v1["output_asset_id"],
    }


def flow_music(automation, window_id, fake, providers, nodes, artifact_dir):
    node_id = nodes["music_audio"]
    open_config(automation, node_id)
    ui.choose_model(automation, providers["media_cn"]["id"], "music-2.0")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=configuration-dynamic-voice_id]')",
        "music voice control hidden",
    )
    close_config(automation)
    references.connect(automation, nodes["lyrics_text"], node_id)
    harness.wait_for(
        automation,
        f"""
        const draft=await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(node_id)});
        return draft.references.some(value=>
          value.kind==='node_reference' &&
          value.source_node_id==={json.dumps(nodes['lyrics_text'])}
        );
        """,
        "music lyrics reference",
    )
    open_config(automation, node_id)
    ui.set_prompt(automation, "音乐第一版")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['prompt']=='音乐第一版'",
        "music v1 prompt",
    )
    versions = generate_version(automation, node_id, 1, "music v1")
    music_v1 = versions[0]
    ui.set_prompt(automation, "音乐第二版")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['prompt']=='音乐第二版'",
        "music v2 prompt",
    )
    versions = generate_version(automation, node_id, 2, "music v2")
    music_v1, music_v2 = versions
    request = fake.latest_request(fake.audio_requests, "音乐第二版")
    music_body = json.loads(request["raw"])
    assert music_body["model"] == "music-2.0", music_body
    assert music_body["prompt"] == "音乐第二版", music_body
    assert "夜色像潮水漫过旧站台" in music_body.get("lyrics", ""), music_body

    close_config(automation)
    ensure_audio_drawer(automation, node_id)
    screenshot(automation, window_id, "06-music-version-drawer.png")
    switch_audio_version(
        automation, node_id, music_v1, False, "music v1 audition"
    )
    ensure_audio_drawer(automation, node_id)
    ui.click(automation, f"[data-testid=version-audio-play-{music_v1['id']}]")
    harness.wait_for(
        automation,
        f"""
        const track=document.querySelector(
          '.audio-version-track[data-version-id="{music_v1["id"]}"]'
        );
        const audio=track?.querySelector('audio');
        return Boolean(audio) && !audio.paused && audio.currentTime>0
        """,
        "music version audition",
    )
    ui.click(automation, f"[data-testid=version-audio-play-{music_v1['id']}]")
    open_viewer(automation, node_id)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-audio-waveform]')",
        "music viewer waveform",
    )
    export_path = artifact_dir / "music-v1-export.wav"
    export_viewer_media(
        automation, export_path, fake.audio_outputs["音乐第一版"]
    )
    close_viewer(automation)

    open_config(automation, node_id)
    ui.set_prompt(automation, "音乐权限错误")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['prompt']=='音乐权限错误'",
        "music permission prompt",
    )
    task = submit_task(automation, nodes["project"], node_id, "music permission")
    failed = wait_task(
        automation,
        task["id"],
        lambda value: value["status"] == "failed",
        "music permission failure",
    )
    assert "2013" in failed["error_message"], failed
    assert "权限" in failed["error_message"], failed
    harness.wait_for(
        automation,
        "const feedback=document.querySelector("
        "'[data-testid=configuration-feedback]');"
        "return Boolean(feedback) && feedback.textContent.includes('权限')",
        "music permission feedback",
    )
    wait_node_unlocked(automation, node_id)
    screenshot(automation, window_id, "07-music-permission-feedback.png")

    ui.choose_model(
        automation, providers["media_cn"]["id"], "speech-2.8-turbo"
    )
    ui.set_prompt(automation, "权限恢复 TTS")
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['model_id']=='speech-2.8-turbo' && "
        "value['prompt']=='权限恢复 TTS'",
        "TTS fallback prompt",
    )
    final_versions = generate_version(
        automation, node_id, 3, "TTS fallback after music permission"
    )
    assert final_versions[-1]["version_number"] == 3, final_versions
    close_config(automation)
    return {
        "node": node_id,
        "versions": [music_v1["id"], music_v2["id"]],
        "assets": [music_v1["output_asset_id"], music_v2["output_asset_id"]],
        "tts_fallback": final_versions[-1]["id"],
    }


def set_prompt_and_wait(automation, node_id, prompt):
    ui.set_prompt(automation, prompt)
    ui.wait_draft(
        automation,
        node_id,
        lambda value: f"value['prompt']==={json.dumps(prompt)}",
        f"prompt {prompt}",
    )


def flow_main_video(
    automation, window_id, fake, providers, nodes, artifact_dir
):
    node_id = nodes["video"]
    open_config(automation, node_id)
    ui.choose_model(
        automation, providers["media_intl"]["id"], "MiniMax-Hailuo-02"
    )
    ui.click_text(
        automation, ".configuration-mode-tabs button", "文生视频"
    )
    choose_parameter_option(automation, "分辨率", "512P")
    choose_parameter_option(automation, "时长", "6 秒")
    set_prompt_and_wait(automation, node_id, "文生视频 V1")
    versions = generate_version(automation, node_id, 1, "video v1")
    video_v1 = versions[0]

    ui.choose_model(
        automation, providers["media_intl"]["id"], "MiniMax-H3-Max"
    )
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['input_mode']=='text-to-video'",
        "preserved text-to-video mode",
    )
    choose_parameter_option(automation, "分辨率", "480P")
    choose_parameter_option(automation, "时长", "5 秒")
    set_prompt_and_wait(automation, node_id, "文生视频 V2")
    versions = generate_version(automation, node_id, 2, "video v2")
    video_v1, video_v2 = versions
    v1_request = fake.latest_request(fake.v1_requests, "文生视频 V1")
    v2_request = fake.latest_request(fake.v2_requests, "文生视频 V2")
    assert v1_request["payload"]["model"] == "MiniMax-Hailuo-02", v1_request
    assert v1_request["payload"]["resolution"] == "512P", v1_request
    assert v1_request["payload"]["duration"] == 6, v1_request
    assert v2_request["payload"]["model"] == "MiniMax-H3-Max", v2_request
    assert v2_request["payload"]["resolution"] == "480P", v2_request
    assert v2_request["payload"]["duration"] == 5, v2_request

    close_config(automation)
    ui.click(automation, f"[data-testid=video-play-{node_id}]")
    harness.wait_for(
        automation,
        f"const video=document.querySelector("
        f"'[data-id=\"{node_id}\"] video');"
        "return Boolean(video) && !video.paused && video.currentTime>0",
        "video in-node playback",
    )
    ui.click(automation, f"[data-testid=video-play-{node_id}]")
    ensure_version_strip(automation, node_id)
    switch_version(automation, node_id, video_v1, False, "video v1 browse")
    screenshot(automation, window_id, "08-video-version-strip.png")
    metadata_text = open_viewer_metadata(automation, node_id)
    assert "文生视频 V1" in metadata_text, metadata_text
    assert "MiniMax-Hailuo-02" in metadata_text, metadata_text
    close_viewer(automation)
    export_path = artifact_dir / "video-v1-export.mp4"
    export_node_media(automation, node_id, export_path, fake.mp4)
    ensure_version_strip(automation, node_id)
    switch_version(automation, node_id, video_v2, False, "video v2 selected")
    close_config(automation)
    return {
        "node": node_id,
        "versions": [video_v1["id"], video_v2["id"]],
        "assets": [video_v1["output_asset_id"], video_v2["output_asset_id"]],
    }


def flow_motion_video(
    automation, window_id, fake, providers, nodes, artifact_dir
):
    node_id = nodes["video_motion"]
    open_config(automation, node_id)
    ui.choose_model(
        automation, providers["media_intl"]["id"], "MiniMax-H3-Max"
    )
    ui.click_text(
        automation, ".configuration-mode-tabs button", "首帧图生视频"
    )
    choose_parameter_option(automation, "分辨率", "480P")
    choose_parameter_option(automation, "时长", "5 秒")
    set_prompt_and_wait(automation, node_id, "首帧驱动 V1")
    close_config(automation)

    creates_before = fake.v2_create_count()
    references.connect(automation, nodes["image_ref1"], node_id)
    open_config(automation, node_id)
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['references'].some(reference=>"
        "reference['kind']=='node_reference'&&"
        f"reference['source_node_id']==={json.dumps(nodes['image_ref1'])}&&"
        "reference['role']=='first_frame')",
        "video first-frame reference",
    )
    flush_pending(automation)
    time.sleep(0.35)
    assert fake.v2_create_count() == creates_before, (
        "AC-04 wiring triggered a video creation"
    )
    uploads_before = fake.last_upload_count()
    versions = generate_version(automation, node_id, 1, "video first-frame")
    first_frame = versions[0]
    assert fake.v2_create_count() == creates_before + 1
    assert fake.last_upload_count() == uploads_before + 1
    request = fake.latest_request(fake.v2_requests, "首帧驱动 V1")
    images = [
        item for item in request["payload"]["content"]
        if item.get("type") == "image_url"
    ]
    assert len(images) == 1 and images[0]["role"] == "first_frame", request
    first_upload = upload_for_uri(fake, images[0]["image_url"]["url"])
    assert first_upload["purpose"] == "video_generation_input", first_upload
    assert (
        first_upload["data"] == nodes["image_ref1_path"].read_bytes()
    ), first_upload

    ui.click_text(
        automation, ".configuration-mode-tabs button", "首尾帧图生视频"
    )
    close_config(automation)
    references.connect(automation, nodes["image_ref2"], node_id)
    open_config(automation, node_id)
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['input_mode']=='first-last-frame' && "
        "value['references'].some(reference=>"
        "reference['source_node_id']=="
        f"{json.dumps(nodes['image_ref2'])}&&"
        "reference['role']=='last_frame')",
        "video last-frame reference",
    )
    set_prompt_and_wait(automation, node_id, "首尾帧驱动 V2")
    uploads_before = fake.last_upload_count()
    versions = generate_version(automation, node_id, 2, "video first-last")
    first_frame, first_last = versions
    assert fake.last_upload_count() == uploads_before + 2
    request = fake.latest_request(fake.v2_requests, "首尾帧驱动 V2")
    roles = [
        item.get("role")
        for item in request["payload"]["content"]
        if item.get("type") == "image_url"
    ]
    assert roles.count("first_frame") == 1, request
    assert roles.count("last_frame") == 1, request
    for item in request["payload"]["content"]:
        if item.get("type") != "image_url":
            continue
        upload = upload_for_uri(fake, item["image_url"]["url"])
        assert upload["purpose"] == "video_generation_input", upload
        expected = (
            nodes["image_ref1_path"].read_bytes()
            if item["role"] == "first_frame"
            else nodes["image_ref2_path"].read_bytes()
        )
        assert upload["data"] == expected, upload

    ui.click_text(
        automation, ".configuration-mode-tabs button", "全能参考"
    )
    close_config(automation)
    references.connect(automation, nodes["tts_audio"], node_id)
    references.connect(automation, nodes["video"], node_id)
    open_config(automation, node_id)
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['input_mode']=='omni-reference' && "
        "value['references'].length>=4",
        "video omni references",
    )
    set_prompt_and_wait(automation, node_id, "全能参考 V3")
    flush_pending(automation)
    creates_before = fake.v2_create_count()
    uploads_before = fake.last_upload_count()
    versions = generate_version(automation, node_id, 3, "video omni")
    omni = versions[2]
    assert fake.v2_create_count() == creates_before + 1
    assert fake.last_upload_count() == uploads_before + 4
    request = fake.latest_request(fake.v2_requests, "全能参考 V3")
    content = request["payload"]["content"]
    assert any(item.get("type") == "text" for item in content), request
    roles = {item.get("role") for item in content}
    assert "reference_image" in roles, request
    assert "reference_video" in roles, request
    assert "reference_audio" in roles, request
    assert all(
        item.get("type") != "image_url"
        or item["image_url"]["url"].startswith("mm_file://")
        for item in content
    ), request
    image_uploads = [
        upload_for_uri(fake, item["image_url"]["url"])
        for item in content
        if item.get("type") == "image_url"
    ]
    assert {
        upload["data"] for upload in image_uploads
    } == {
        nodes["image_ref1_path"].read_bytes(),
        nodes["image_ref2_path"].read_bytes(),
    }, image_uploads
    video_upload = next(
        upload_for_uri(fake, item["video_url"]["url"])
        for item in content
        if item.get("type") == "video_url"
    )
    audio_upload = next(
        upload_for_uri(fake, item["audio_url"]["url"])
        for item in content
        if item.get("type") == "audio_url"
    )
    assert video_upload["data"] == fake.mp4, video_upload
    assert audio_upload["data"] == fake.tts_audio, audio_upload
    assert all(
        upload["purpose"] == "video_generation_input"
        for upload in [*image_uploads, video_upload, audio_upload]
    )

    close_config(automation)
    harness.wait_for(
        automation,
        f"""
        const video=document.querySelector(
          '[data-id="{node_id}"] video'
        );
        return Boolean(video) && video.readyState>=1;
        """,
        "omni archived video ready",
    )
    ui.click(automation, f"[data-testid=video-play-{node_id}]")
    harness.wait_for(
        automation,
        f"const video=document.querySelector("
        f"'[data-id=\"{node_id}\"] video');"
        "return Boolean(video) && !video.paused && video.currentTime>0",
        "omni archived video playback",
    )
    ui.click(automation, f"[data-testid=video-play-{node_id}]")
    ensure_version_strip(automation, node_id)
    screenshot(automation, window_id, "09-video-omni-reference.png")
    return {
        "node": node_id,
        "versions": [first_frame["id"], first_last["id"], omni["id"]],
        "assets": [
            first_frame["output_asset_id"],
            first_last["output_asset_id"],
            omni["output_asset_id"],
        ],
    }


def wait_text_success(
    automation, project_id, node_id, expected_body, label
):
    task = submit_task(automation, project_id, node_id, label)
    task = wait_task(
        automation,
        task["id"],
        lambda value: value["status"] in ("succeeded", "failed"),
        f"{label} terminal",
    )
    assert task["status"] == "succeeded", task
    node = wait_node(
        automation,
        node_id,
        lambda value: value["text_body"] == expected_body,
        f"{label} body",
    )
    wait_node_unlocked(automation, node_id)
    return task, node


def assert_downstream_follow(automation, source_id, downstream_id, asset_id):
    node = get_node(automation, downstream_id)
    references_now = [
        value for value in node["node_references"]
        if value["source_node_id"] == source_id
    ]
    assert len(references_now) == 1, node
    assert references_now[0]["current_asset_id"] == asset_id, references_now[0]
    draft = get_draft(automation, downstream_id)
    draft_refs = [
        value for value in draft["references"]
        if value["kind"] == "node_reference"
        and value["source_node_id"] == source_id
    ]
    assert len(draft_refs) == 1, draft
    assert draft_refs[0]["asset_id"] == asset_id, draft_refs[0]


def select_text_model(automation, node_id, provider, model):
    open_config(automation, node_id)
    ui.choose_model(automation, provider["id"], model)


def flow_text(
    automation, window_id, fake, providers, nodes, artifact_dir, project_id
):
    text_id = nodes["text"]
    downstream = nodes["downstream_image"]
    select_text_model(automation, text_id, providers["chat"], "e2e-chat")
    set_prompt_and_wait(automation, text_id, "生成正文一")
    first_task, first_node = wait_text_success(
        automation, project_id, text_id, "第一版正文", "openai chat"
    )
    first_asset = first_node["current_asset_id"]
    assert first_asset, first_node
    assert node_versions(automation, text_id) == []
    assert asset_metadata(automation, first_asset) is None
    chat_request = fake.latest_request(fake.text_requests, "生成正文一")
    assert chat_request["protocol"] == "openai_chat", chat_request
    assert chat_request["path"].startswith("/v1/chat/completions"), chat_request

    close_config(automation)
    references.connect(automation, text_id, downstream)
    references.connect(automation, nodes["image_ref1"], text_id)
    harness.wait_for(
        automation,
        f"""
        const draft=await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(text_id)});
        return draft.references.some(value=>
          value.kind==='node_reference' &&
          value.source_node_id==={json.dumps(nodes['image_ref1'])}
        );
        """,
        "text image reference",
    )

    open_config(automation, downstream)
    ui.choose_model(automation, providers["media_cn"]["id"], "image-01")
    set_prompt_and_wait(automation, downstream, "历史引用正文")
    downstream_versions = generate_version(
        automation, downstream, 1, "downstream history image"
    )
    downstream_version = downstream_versions[0]
    history = asset_metadata(
        automation, downstream_version["output_asset_id"]
    )
    assert history is not None, history
    assert any(
        value["kind"] == "text"
        and value["input_asset_id"] == first_asset
        for value in history["inputs"]
    ), history

    close_config(automation)
    library_item = save_text_to_library(
        automation, project_id, text_id, "COW 原稿"
    )
    assert library_item["text_body"] == "第一版正文", library_item

    revisions = []
    for label, provider, model, prompt, body in (
        (
            "openai responses",
            providers["responses"],
            "e2e-responses",
            "改写正文二",
            "第二版正文",
        ),
        (
            "anthropic messages",
            providers["anthropic"],
            "e2e-anthropic",
            "改写正文三",
            "第三版正文",
        ),
        (
            "gemini",
            providers["gemini"],
            "e2e-gemini",
            "改写正文四",
            "第四版正文",
        ),
    ):
        select_text_model(automation, text_id, provider, model)
        set_prompt_and_wait(automation, text_id, prompt)
        previous_asset = get_node(automation, text_id)["current_asset_id"]
        task, node = wait_text_success(
            automation, project_id, text_id, body, label
        )
        if label == "openai responses":
            assert node["current_asset_id"] != previous_asset, (label, node)
        assert node_versions(automation, text_id) == [], label
        assert asset_metadata(automation, node["current_asset_id"]) is None, label
        assert_downstream_follow(
            automation, text_id, downstream, node["current_asset_id"]
        )
        request = fake.latest_request(fake.text_requests, prompt)
        assert request["protocol"] in {
            "openai_responses",
            "anthropic_messages",
            "google_gemini",
        }
        if request["protocol"] == "openai_responses":
            assert "data:image/png;base64," in request["raw"], request
        elif request["protocol"] == "anthropic_messages":
            assert '"media_type":"image/png"' in request["raw"], request
            assert '"data":"' in request["raw"], request
        else:
            assert '"mimeType":"image/png"' in request["raw"], request
            assert '"inlineData"' in request["raw"], request
        revisions.append(
            {
                "label": label,
                "asset": node["current_asset_id"],
                "body": body,
                "task": task["id"],
            }
        )
    current = get_node(automation, text_id)
    assert current["text_body"] == "第四版正文", current
    final_asset = current["current_asset_id"]
    assert final_asset != first_asset
    snapshot = library_snapshot(automation, project_id)
    saved_item = next(
        value for value in snapshot["asset_items"]
        if value["id"] == library_item["id"]
    )
    assert saved_item["text_body"] == "第一版正文", saved_item
    old_asset = automation.eval(
        f"return await window.mygo.call('Assets.GetAsset',{json.dumps(first_asset)})"
    )
    assert old_asset["text_body"] == "第一版正文", old_asset
    assert_downstream_follow(automation, text_id, downstream, final_asset)

    screenshot(automation, window_id, "10-text-streaming-cow.png")
    select_text_model(automation, text_id, providers["chat"], "e2e-chat")
    set_prompt_and_wait(automation, text_id, "失败回滚")
    failed_task = submit_task(
        automation, project_id, text_id, "text truncated"
    )
    failed_task = wait_task(
        automation,
        failed_task["id"],
        lambda value: value["status"] == "failed",
        "text stream failure",
    )
    assert "中断" in failed_task["error_message"], failed_task
    wait_node_unlocked(automation, text_id)
    failed_node = get_node(automation, text_id)
    assert failed_node["text_body"] == "第四版正文", failed_node
    assert failed_node["current_asset_id"] == final_asset, failed_node
    assert node_versions(automation, text_id) == []
    assert asset_metadata(automation, final_asset) is None
    assert_downstream_follow(automation, text_id, downstream, final_asset)
    harness.wait_for(
        automation,
        "const feedback=document.querySelector("
        "'[data-testid=configuration-feedback]');"
        "return Boolean(feedback) && feedback.textContent.includes('中断')",
        "text failure feedback",
    )
    screenshot(automation, window_id, "11-text-failure-rollback.png")
    close_config(automation)
    return {
        "node": text_id,
        "downstream": downstream,
        "first_asset": first_asset,
        "final_asset": final_asset,
        "final_body": "第四版正文",
        "library_item": library_item["id"],
        "library_body": "第一版正文",
        "revisions": revisions,
        "first_task": first_task["id"],
        "failed_task": failed_task["id"],
        "downstream_version": downstream_version["id"],
    }


def cancel_queued_video(
    automation, window_id, fake, providers, nodes, project_id
):
    node_id = nodes["video"]
    open_config(automation, node_id)
    ui.choose_model(
        automation, providers["media_intl"]["id"], "MiniMax-H3-Max"
    )
    choose_parameter_option(automation, "分辨率", "480P")
    choose_parameter_option(automation, "时长", "5 秒")
    set_prompt_and_wait(automation, node_id, "取消排队")
    task = submit_task(automation, project_id, node_id, "queued cancel")
    task = wait_task(
        automation,
        task["id"],
        lambda value: value["status"] == "queued"
        and bool(value["remote_task_id"]),
        "queued cancel remote id",
    )
    close_config(automation)
    open_task_list(automation)
    ui.click(
        automation,
        f"[data-testid=task-action-cancel-{task['id']}]",
    )
    cancelled = wait_task(
        automation,
        task["id"],
        lambda value: value["status"] == "cancelled",
        "remote cancel confirmation",
    )
    wait_node_unlocked(automation, node_id)
    assert cancelled["remote_task_id"] == task["remote_task_id"], cancelled
    with fake.lock:
        deletes = list(fake.delete_requests)
    assert task["remote_task_id"] in deletes, deletes
    fake_task = fake.v2_tasks[task["remote_task_id"]]
    assert fake_task["status"] == "cancelled", fake_task
    screenshot(automation, window_id, "12-remote-cancel.png")
    close_task_list(automation)
    return {
        "task": task["id"],
        "remote": task["remote_task_id"],
    }


def queue_restart_video(
    automation,
    fake,
    providers,
    nodes,
    project_id,
    node_key,
    prompt,
    reference_node,
    reference_asset,
):
    node_id = nodes[node_key]
    open_config(automation, node_id)
    ui.choose_model(
        automation, providers["media_intl"]["id"], "MiniMax-H3-Max"
    )
    ui.click_text(
        automation, ".configuration-mode-tabs button", "首帧图生视频"
    )
    choose_parameter_option(automation, "分辨率", "480P")
    choose_parameter_option(automation, "时长", "5 秒")
    set_prompt_and_wait(automation, node_id, prompt)
    close_config(automation)
    references.connect(automation, reference_node, node_id)
    open_config(automation, node_id)
    ui.wait_draft(
        automation,
        node_id,
        lambda value: "value['input_mode']=='first-frame' && "
        "value['references'].some(reference=>"
        f"reference['source_node_id']==={json.dumps(reference_node)}&&"
        "reference['role']=='first_frame')",
        f"{prompt} first-frame reference",
    )
    flush_pending(automation)
    task = submit_task(automation, project_id, node_id, prompt)
    task = wait_task(
        automation,
        task["id"],
        lambda value: value["status"] in ("queued", "running")
        and bool(value["remote_task_id"]),
        f"{prompt} queued",
    )
    close_config(automation)
    fake_task = fake.v2_tasks[task["remote_task_id"]]
    queries_before = fake_task["query_count"]
    return {
        "node": node_id,
        "task": task["id"],
        "remote": task["remote_task_id"],
        "queries_before": queries_before,
        "prompt": prompt,
        "reference_asset": reference_asset,
    }


def queue_restart_tasks(
    automation, window_id, fake, providers, nodes, project_id
):
    first = queue_restart_video(
        automation,
        fake,
        providers,
        nodes,
        project_id,
        "restart_a",
        "重启接回",
        nodes["image_ref1"],
        nodes["image_ref1_asset"],
    )
    second = queue_restart_video(
        automation,
        fake,
        providers,
        nodes,
        project_id,
        "restart_b",
        "重启过期",
        nodes["image_ref1"],
        nodes["image_ref1_asset"],
    )
    assert fake.v2_create_count("重启接回") == 1
    assert fake.v2_create_count("重启过期") == 1
    open_task_list(automation)
    screenshot(automation, window_id, "13-restart-queued-tasks.png")
    close_task_list(automation)
    flush_pending(automation)
    return first, second


def first_flow(automation, window_id, _pid, fake, artifact_dir):
    project_id = harness.create_project(automation, "Ticket 11 生产驱动全链路")
    providers = configure_providers(automation, window_id, fake)
    nodes = create_workspace_nodes(automation, artifact_dir)
    nodes["project"] = project_id

    images = flow_images(
        automation, window_id, fake, providers, nodes, artifact_dir
    )
    tts = flow_tts(
        automation, window_id, fake, providers, nodes, artifact_dir
    )
    music = flow_music(
        automation, window_id, fake, providers, nodes, artifact_dir
    )
    video = flow_main_video(
        automation, window_id, fake, providers, nodes, artifact_dir
    )
    motion = flow_motion_video(
        automation, window_id, fake, providers, nodes, artifact_dir
    )
    text = flow_text(
        automation,
        window_id,
        fake,
        providers,
        nodes,
        artifact_dir,
        project_id,
    )
    cancel = cancel_queued_video(
        automation,
        window_id,
        fake,
        providers,
        nodes,
        project_id,
    )
    restart_a, restart_b = queue_restart_tasks(
        automation, window_id, fake, providers, nodes, project_id
    )

    flush_pending(automation)
    automation.eval(
        "window.__kurobakoE2EConfirmQuit=()=>true;return true"
    )
    automation.menu("文件", "退出 Kurobako")
    return {
        "project": project_id,
        "providers": {
            key: value["id"] for key, value in providers.items()
        },
        "nodes": {
            key: value for key, value in nodes.items()
            if isinstance(value, str)
        },
        "images": images,
        "tts": tts,
        "music": music,
        "video": video,
        "motion": motion,
        "text": text,
        "cancel": cancel,
        "restart_a": restart_a,
        "restart_b": restart_b,
    }


def second_flow(automation, window_id, state, fake, final_screenshot):
    project_id = state["project"]
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=project-card-{project_id}]')",
        "restart project card",
    )
    ui.click(automation, f"[data-testid=project-card-{project_id}]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('.ticket-canvas')",
        "restart workspace",
    )

    first = state["restart_a"]
    second = state["restart_b"]
    recovered = wait_task(
        automation,
        first["task"],
        lambda value: value["status"] == "succeeded",
        "AC-13a restart recovery",
        timeout=90,
    )
    expired = wait_task(
        automation,
        second["task"],
        lambda value: value["status"] == "failed",
        "AC-13b restart expiry",
        timeout=90,
    )
    wait_node_unlocked(automation, first["node"])
    wait_node_unlocked(automation, second["node"])
    versions = wait_versions(
        automation, first["node"], 1, "recovered restart video"
    )
    recovered_node = get_node(automation, first["node"])
    assert recovered_node["selected_version_id"] == versions[0]["id"]
    assert recovered_node["current_asset_id"] == versions[0]["output_asset_id"]
    assert get_draft(automation, first["node"])["prompt"] == "重启接回"
    recovered_metadata = asset_metadata(
        automation, recovered_node["current_asset_id"]
    )
    assert recovered_metadata is not None, recovered_node
    assert recovered_metadata["model_id"] == "MiniMax-H3-Max", recovered_metadata
    assert recovered_metadata["prompt"] == "重启接回", recovered_metadata
    assert recovered_metadata["input_mode"] == "first-frame", recovered_metadata
    inputs = recovered_metadata["inputs"]
    assert len(inputs) == 1, recovered_metadata
    assert inputs[0]["role"] == "first_frame", recovered_metadata
    assert inputs[0]["kind"] == "image", recovered_metadata
    assert inputs[0]["input_asset_id"] == first["reference_asset"], recovered_metadata
    assert not inputs[0]["removed"], recovered_metadata
    expired_node = get_node(automation, second["node"])
    assert expired_node["current_asset_id"] == "", expired_node
    assert expired_node["version_count"] == 0, expired_node
    assert get_draft(automation, second["node"])["prompt"] == "重启过期"
    assert "不存在" in expired["error_message"] or "过期" in expired[
        "error_message"
    ], expired
    with fake.lock:
        first_fake = fake.v2_tasks[first["remote"]]
        second_fake = fake.v2_tasks[second["remote"]]
        first_queries = first_fake["query_count"]
        second_queries = second_fake["query_count"]
    assert first_queries > first["queries_before"], (
        first_queries,
        first["queries_before"],
    )
    assert second_queries > second["queries_before"], (
        second_queries,
        second["queries_before"],
    )
    assert fake.v2_create_count("重启接回") == 1
    assert fake.v2_create_count("重启过期") == 1
    assert recovered["remote_task_id"] == first["remote"]
    assert expired["remote_task_id"] == second["remote"]
    harness.wait_for(
        automation,
        f"""
        const video=document.querySelector(
          '[data-id="{first["node"]}"] video'
        );
        return Boolean(video) && video.readyState>=1;
        """,
        "recovered video ready",
    )
    ui.click(automation, f"[data-testid=video-play-{first['node']}]")
    harness.wait_for(
        automation,
        f"""
        const video=document.querySelector(
          '[data-id="{first["node"]}"] video'
        );
        return Boolean(video) && !video.paused && video.currentTime>0;
        """,
        "recovered video playback",
    )
    ui.click(automation, f"[data-testid=video-play-{first['node']}]")

    text_state = state["text"]
    text_node = get_node(automation, text_state["node"])
    assert text_node["text_body"] == text_state["final_body"], text_node
    assert text_node["current_asset_id"] == text_state["final_asset"], text_node
    assert node_versions(automation, text_state["node"]) == []
    assert asset_metadata(automation, text_state["final_asset"]) is None
    assert_downstream_follow(
        automation,
        text_state["node"],
        text_state["downstream"],
        text_state["final_asset"],
    )
    snapshot = library_snapshot(automation, project_id)
    item = next(
        value for value in snapshot["asset_items"]
        if value["id"] == text_state["library_item"]
    )
    assert item["text_body"] == text_state["library_body"], item

    ui.click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    open_config(automation, second["node"])
    harness.wait_for(
        automation,
        "const feedback=document.querySelector("
        "'[data-testid=configuration-feedback]');"
        "return Boolean(feedback) && "
        "(feedback.textContent.includes('不存在') || "
        "feedback.textContent.includes('过期'));",
        "expired restart feedback",
    )
    screenshot(automation, window_id, "14-restart-recovery.png")
    harness.capture_window(
        automation, window_id, Path(final_screenshot)
    )
    print(f"screenshot: {Path(final_screenshot).resolve()}")
    close_config(automation)
    flush_pending(automation)
    automation.eval(
        "window.__kurobakoE2EConfirmQuit=()=>true;return true"
    )
    automation.menu("文件", "退出 Kurobako")


def main():
    global SCREENSHOT_DIR
    parser = argparse.ArgumentParser(
        description="Run the Ticket 11 production-driver desktop acceptance flow"
    )
    parser.add_argument(
        "app",
        nargs="?",
        help="path to an existing debug build with embedded frontend assets",
    )
    parser.add_argument(
        "--screenshot",
        default=None,
        help="final overview screenshot path",
    )
    parser.add_argument(
        "--screenshot-dir",
        default=str(SCREENSHOT_DIR),
        help="directory for acceptance screenshots",
    )
    parser.add_argument(
        "--headed",
        action="store_true",
        help="run on the active desktop display",
    )
    args = parser.parse_args()
    SCREENSHOT_DIR = Path(args.screenshot_dir)
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    final_screenshot = (
        Path(args.screenshot).resolve()
        if args.screenshot
        else harness.default_screenshot("ticket11")
    )

    with harness.short_temp_dir("kb-t11-") as temp:
        temp_path = Path(temp)
        artifact_dir = temp_path / "artifacts"
        artifact_dir.mkdir()
        if args.app:
            app = Path(args.app).resolve()
            if not app.is_file():
                parser.error(f"app does not exist: {app}")
        else:
            output = temp_path / "build"
            subprocess.run(
                [
                    str(ROOT / "node_modules/.bin/mygo"),
                    "build",
                    "-debug",
                    "-skip-installer",
                    "-o",
                    str(output),
                ],
                cwd=ROOT,
                env={**os.environ, "CGO_ENABLED": "0"},
                check=True,
            )
            arch = {"x86_64": "amd64", "aarch64": "arm64"}[
                platform.machine()
            ]
            app = output / f"linux-{arch}" / "kurobako"

        socket_path = str(temp_path / "automation.sock")
        harness.require_short_unix_socket(socket_path)
        config_home = temp_path / "config"
        config_home.mkdir()
        data_home = temp_path / "data"
        data_home.mkdir()
        fake = FakeProvider(temp_path / "fake-media")
        thread = threading.Thread(
            target=fake.serve_forever, daemon=True
        )
        thread.start()
        env = os.environ.copy()
        for key in (
            "KUROBAKO_E2E_DRIVER",
            "KUROBAKO_E2E_PROVIDER_URL",
            "KUROBAKO_LIVE_MINIMAX",
        ):
            env.pop(key, None)
        env.update(
            {
                "MYGO_AUTOMATION": socket_path,
                "XDG_CONFIG_HOME": str(config_home),
                "XDG_DATA_HOME": str(data_home),
                "KUROBAKO_LOOPBACK_ONLY": "1",
            }
        )
        assert "KUROBAKO_E2E_DRIVER" not in env

        try:
            with harness.isolated_session_bus(temp_path, env):
                with harness.status_notifier_watcher(temp_path, env):
                    with harness.isolated_display(
                        temp_path, env, args.headed
                    ):
                        state = harness.launch_and_run(
                            app,
                            env,
                            socket_path,
                            temp_path / "first.log",
                            lambda automation, window_id, pid: first_flow(
                                automation,
                                window_id,
                                pid,
                                fake,
                                artifact_dir,
                            ),
                        )
                        fake.complete("重启接回")
                        fake.expire("重启过期")
                        harness.launch_and_run(
                            app,
                            env,
                            socket_path,
                            temp_path / "second.log",
                            lambda automation, window_id, _pid: second_flow(
                                automation,
                                window_id,
                                state,
                                fake,
                                final_screenshot,
                            ),
                        )
        finally:
            fake.shutdown()
            fake.server_close()
            thread.join(timeout=2)

    for path in SCREENSHOTS:
        print(f"screenshot: {path.resolve()}")
    print(f"screenshot: {final_screenshot.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())





