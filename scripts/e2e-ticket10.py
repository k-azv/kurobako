#!/usr/bin/env python3
"""Ticket 10 桌面验收：多版本选择器、元数据应用与分域撤销"""

import argparse
import base64
import hashlib
import importlib.util
import io
import json
import math
import os
import platform
import struct
import subprocess
import tempfile
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import e2e_harness as harness


ROOT = Path(__file__).resolve().parent.parent
SCREENSHOT_DIR = Path("/tmp/kurobako-ticket10-e2e-screenshots")
SCREENSHOTS = []
GAPS = []


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ui = load_module("ticket10_ui", Path(__file__).with_name("e2e-ticket06.py"))
references = ui.references
text_ui = load_module("ticket10_text", Path(__file__).with_name("e2e-ticket02.py"))


def make_wav(frequency, duration_ms):
    rate = 8000
    frames = max(1, int(rate * duration_ms / 1000))
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(rate)
        samples = bytearray()
        for index in range(frames):
            carrier = math.sin(2 * math.pi * frequency * index / rate)
            overtone = 0.35 * math.sin(4 * math.pi * frequency * index / rate)
            samples.extend(struct.pack("<h", int(11000 * (carrier + overtone))))
        output.writeframes(bytes(samples))
    return buffer.getvalue()


def prompt_seed(prompt, node_kind, attempt):
    return hashlib.sha256(
        f"{node_kind}\0{prompt}\0{attempt}".encode()
    ).digest()


class FakeProvider(ThreadingHTTPServer):
    def __init__(self):
        self.lock = threading.RLock()
        self.submit_count = 0
        self.submits = []
        super().__init__(("127.0.0.1", 0), FakeProviderHandler)

    @property
    def base_url(self):
        return f"http://127.0.0.1:{self.server_address[1]}"

    def submit(self, payload):
        node_kind = str(payload.get("node_kind", ""))
        prompt = str(payload.get("prompt", ""))
        with self.lock:
            self.submit_count += 1
            attempt = self.submit_count
            self.submits.append(json.loads(json.dumps(payload)))
        seed = prompt_seed(prompt, node_kind, attempt)
        if node_kind == "image":
            color = (
                40 + seed[0] % 180,
                40 + seed[1] % 180,
                40 + seed[2] % 180,
            )
            body = ui.previous.make_png(320, 180, color)
            return {
                "mode": "sync_media",
                "media_base64": base64.b64encode(body).decode(),
                "media_mime": "image/png",
                "media_name": f"image-{attempt:02d}.png",
            }
        if node_kind == "audio":
            frequency = 320 + int.from_bytes(seed[:2], "big") % 620
            duration_ms = 360 + int.from_bytes(seed[2:4], "big") % 360
            body = make_wav(frequency, duration_ms)
            return {
                "mode": "sync_media",
                "media_base64": base64.b64encode(body).decode(),
                "media_mime": "audio/wav",
                "media_name": f"audio-{attempt:02d}.wav",
            }
        raise AssertionError(f"unsupported node kind: {node_kind}")

    def requests_for(self, prompt):
        with self.lock:
            return [
                value
                for value in self.submits
                if str(value.get("prompt", "")) == prompt
            ]


class FakeProviderHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        return

    def send_json(self, value, status=200):
        payload = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        if self.path != "/e2e/submit":
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length)) if length else {}
        try:
            result = self.server.submit(payload)
        except AssertionError as cause:
            self.send_json({"error": str(cause)}, 400)
            return
        self.send_json(result)

    def do_GET(self):
        self.send_error(404)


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


def canvas_key(automation, key, control=False):
    automation.eval(
        f"""
        const canvas=document.querySelector('.ticket-canvas');
        if(!canvas)throw new Error('missing canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},
          ctrlKey:{str(control).lower()},
          bubbles:true,
          cancelable:true,
        }}));
        return true
        """
    )


def dock_key(automation, key, control=False):
    automation.eval(
        f"""
        const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        );
        if(!dock)throw new Error('missing configuration dock');
        dock.focus();
        dock.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},
          ctrlKey:{str(control).lower()},
          bubbles:true,
          cancelable:true,
        }}));
        return true
        """
    )


def node_ids(automation):
    return ui.node_ids(automation)


def node_record(automation, node_id):
    return ui.get_node(automation, node_id)


def node_versions(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.ListNodeVersions',{json.dumps(node_id)})"
    )


def node_draft(automation, node_id):
    return ui.get_draft(automation, node_id)


def canvas_nodes(automation, project_id):
    return automation.eval(
        f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project_id)})).nodes"
    )


def canvas_edges(automation):
    return automation.eval(
        "return [...document.querySelectorAll('.react-flow__edge')]"
        ".map(edge=>edge.getAttribute('data-id'))"
    )


def wait_node(automation, node_id, predicate, label, timeout=30):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            last = node_record(automation, node_id)
        except RuntimeError:
            time.sleep(0.1)
            continue
        if predicate(last):
            return last
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def wait_versions(automation, node_id, count, label, timeout=40):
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


def wait_node_unlocked(automation, node_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        unlocked = automation.eval(
            f"""
            const node=document.querySelector('[data-id="{node_id}"] .canvas-node');
            return Boolean(node) && node.dataset.taskLocked!=='true'
            """
        )
        if unlocked:
            return
        time.sleep(0.1)
    raise AssertionError(f"node {node_id} stayed task-locked")


def draft_overwrite_dialog_state(automation):
    return automation.eval(
        """
        const dialog=document.querySelector('[data-testid=draft-overwrite-dialog]');
        if(!dialog)return null;
        const promptRows=[...dialog.querySelectorAll('.draft-overwrite-prompt-pair p')];
        return {
          title:dialog.querySelector('.draft-overwrite-title')?.textContent?.trim() ?? '',
          description:dialog.querySelector('.draft-overwrite-description')?.textContent?.trim() ?? '',
          source:dialog.querySelector('.draft-overwrite-source')?.textContent?.trim() ?? '',
          summary:dialog.querySelector('.draft-overwrite-summary')?.textContent ?? '',
          promptBefore:promptRows[0]?.textContent?.trim() ?? '',
          promptAfter:promptRows[1]?.textContent?.trim() ?? '',
          wires:dialog.querySelector('.draft-overwrite-wires')?.textContent?.trim() ?? '',
          activeTestID:document.activeElement?.getAttribute('data-testid') ?? '',
          confirmDisabled:document.querySelector('[data-testid=draft-overwrite-confirm]')?.disabled ?? true,
        }
        """
    )


def assert_draft_overwrite(automation, source_label, label, fragments=()):
    harness.wait_for(
        automation,
        """
        const dialog=document.querySelector('[data-testid=draft-overwrite-dialog]');
        const confirm=document.querySelector('[data-testid=draft-overwrite-confirm]');
        return Boolean(dialog) && dialog.contains(document.activeElement) &&
          Boolean(confirm) && !confirm.disabled;
        """,
        label,
        deadline=time.monotonic() + 20,
    )
    state = draft_overwrite_dialog_state(automation)
    assert state["title"] == "覆盖当前草稿？", state
    assert state["description"], state
    assert state["activeTestID"] == "draft-overwrite-cancel", state
    assert source_label in state["source"], state
    assert "保留当前画布连线" in state["wires"], state
    for fragment in fragments:
        assert fragment in state["summary"], (fragment, state)
    return state


def accept_draft_overwrite(automation, source_label, label, fragments=()):
    state = assert_draft_overwrite(automation, source_label, label, fragments)
    ui.click(automation, "[data-testid=draft-overwrite-confirm]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=draft-overwrite-dialog]')",
        f"{label} confirm",
    )
    return state


def cancel_draft_overwrite(automation, source_label, label, fragments=()):
    state = assert_draft_overwrite(automation, source_label, label, fragments)
    ui.click(automation, "[data-testid=draft-overwrite-cancel]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=draft-overwrite-dialog]')",
        f"{label} cancel",
    )
    return state


def wait_draft_apply_notice(automation, label):
    harness.wait_for(
        automation,
        """
        const notice=document.querySelector('[data-testid=draft-apply-notice]');
        return Boolean(notice) && notice.textContent.includes('已应用生成版本配置');
        """,
        label,
    )


def generate_version(automation, node_id, expected_count, label):
    ui.click(automation, "[aria-label=生成]")
    deadline = time.monotonic() + 40
    last = None
    last_versions = []
    while time.monotonic() < deadline:
        try:
            last = node_record(automation, node_id)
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
        f"return !!document.querySelector('"
        f"[data-testid=version-strip-{node_id}]')"
    ):
        return
    ui.click(automation, f"[data-testid=version-trigger-{node_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=version-strip-{node_id}]')",
        f"version strip {node_id}",
    )


def switch_version(
    automation,
    node_id,
    version,
    apply_config,
    label,
    preview_fragments=(),
):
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
    dialog_state = automation.eval(
        f"""
        const dialog=document.querySelector('[data-testid=version-switch-dialog]');
        const viewport=dialog.closest('.version-dialog-viewport');
        const backdrop=document.querySelector(
          '.ui-dialog-backdrop.version-dialog-backdrop'
        );
        const backdropStyle=backdrop ? getComputedStyle(backdrop) : null;
        const backdropRect=backdrop?.getBoundingClientRect();
        const selector=document.querySelector(
          '[data-id="{node_id}"] [data-version-selector]'
        );
        const rect=dialog.getBoundingClientRect();
        const anchor=selector.getBoundingClientRect();
        return {{
          role:dialog.getAttribute('role'),
          labelledBy:dialog.getAttribute('aria-labelledby'),
          title:dialog.querySelector('.version-dialog-title')?.textContent ?? '',
          viewport:!!viewport,
          focusGuardCount:viewport.querySelectorAll(
            '[data-base-ui-focus-guard]'
          ).length,
          dialogContainsActive:Boolean(dialog.contains(document.activeElement)),
          backdrop:Boolean(backdrop),
          backdropClass:backdrop?.className ?? '',
          backdropBackground:backdropStyle?.backgroundColor ?? '',
          backdropFilter:backdropStyle?.backdropFilter ?? '',
          backdropPointerEvents:backdropStyle?.pointerEvents ?? '',
          backdropRect:backdropRect ? {{
            left:backdropRect.left,
            top:backdropRect.top,
            right:backdropRect.right,
            bottom:backdropRect.bottom,
          }} : null,
          width:rect.width,
          left:rect.left,
          top:rect.top,
          right:rect.right,
          bottom:rect.bottom,
          viewportWidth:window.innerWidth,
          viewportHeight:window.innerHeight,
          anchorDistance:Math.min(
            Math.abs(rect.top-anchor.bottom),
            Math.abs(anchor.top-rect.bottom)
          ),
        }}
        """
    )
    assert dialog_state["role"] == "dialog", dialog_state
    assert dialog_state["labelledBy"], dialog_state
    assert dialog_state["title"] == f"切换至版本 V{version['version_number']}", dialog_state
    assert dialog_state["viewport"], dialog_state
    assert dialog_state["focusGuardCount"] == 2, dialog_state
    assert dialog_state["dialogContainsActive"], dialog_state
    assert dialog_state["backdrop"], dialog_state
    assert dialog_state["backdropClass"] == "ui-dialog-backdrop version-dialog-backdrop", dialog_state
    assert dialog_state["backdropBackground"] == "rgba(0, 0, 0, 0)", dialog_state
    assert dialog_state["backdropFilter"] in ("none", ""), dialog_state
    assert dialog_state["backdropPointerEvents"] == "auto", dialog_state
    assert dialog_state["backdropRect"] == {
        "left": 0,
        "top": 0,
        "right": dialog_state["viewportWidth"],
        "bottom": dialog_state["viewportHeight"],
    }, dialog_state
    assert dialog_state["width"] <= 360, dialog_state
    assert dialog_state["left"] >= 0 and dialog_state["top"] >= 0, dialog_state
    assert dialog_state["right"] <= dialog_state["viewportWidth"], dialog_state
    assert dialog_state["bottom"] <= dialog_state["viewportHeight"], dialog_state
    assert dialog_state["anchorDistance"] <= 24, dialog_state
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
    if not apply_config and checked:
        raise AssertionError(f"{label} dialog unexpectedly defaults to applying config")
    if apply_config:
        harness.wait_for(
            automation,
            """
            const dialog=document.querySelector('[data-testid=version-switch-dialog]');
            const summary=dialog?.querySelector('.draft-overwrite-summary');
            const confirm=document.querySelector('[data-testid=version-switch-confirm]');
            return Boolean(summary) && Boolean(confirm) && !confirm.disabled &&
              !document.querySelector('[data-testid=draft-overwrite-dialog]');
            """,
            f"{label} inline draft preview",
            deadline=time.monotonic() + 20,
        )
        preview = automation.eval(
            """
            const dialog=document.querySelector('[data-testid=version-switch-dialog]');
            const summary=dialog.querySelector('.draft-overwrite-summary');
            return {
              source:summary.querySelector('.draft-overwrite-source')?.textContent?.trim() ?? '',
              text:summary.textContent ?? '',
              wires:summary.querySelector('.draft-overwrite-wires')?.textContent?.trim() ?? '',
            }
            """
        )
        assert f"版本 V{version['version_number']}" in preview["source"], preview
        assert "当前" in preview["text"] and "应用后" in preview["text"], preview
        assert "保留当前画布连线" in preview["wires"], preview
        for fragment in preview_fragments:
            assert fragment in preview["text"], (fragment, preview)
    ui.click(automation, "[data-testid=version-switch-confirm]")
    harness.wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=version-switch-apply-checkbox]')",
        f"{label} confirm",
    )
    wait_node(
        automation,
        node_id,
        lambda value: value["selected_version_id"] == version["id"]
        and value["current_asset_id"] == version["output_asset_id"],
        f"{label} selected",
    )


def apply_version_to_draft(automation, version, label, fragments=()):
    dom_click(automation, f"[data-testid=version-apply-{version['id']}]")
    accept_draft_overwrite(
        automation,
        f"版本 V{version['version_number']}",
        label,
        fragments,
    )


def toggle_configuration_parameter(automation, label):
    selector = f"[aria-label={label}]"
    opened_popover = False
    if not automation.eval(
        f"return !!document.querySelector({json.dumps(selector)})"
    ):
        ui.click(automation, "[data-testid=configuration-more-trigger]")
        harness.wait_for(
            automation,
            f"return !!document.querySelector({json.dumps(selector)})",
            f"parameter {label} in more popover",
        )
        opened_popover = True
    ui.click(automation, selector)
    if opened_popover:
        ui.click(automation, "[data-testid=configuration-more-trigger]")
        harness.wait_for(
            automation,
            "return !document.querySelector("
            "'[data-testid=configuration-more-popover]')",
            "more parameter popover close",
        )


def project_assets(automation, project_id):
    return automation.eval(
        f"return await window.mygo.call('Assets.ListProjectAssets',{json.dumps(project_id)})"
    )


def wait_project_asset(automation, project_id, asset_id, present, label):
    deadline = time.monotonic() + 20
    last = []
    while time.monotonic() < deadline:
        last = project_assets(automation, project_id)
        found = any(value["id"] == asset_id for value in last)
        if found == present:
            return last
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def element_rect(automation, selector):
    return automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const rect=element.getBoundingClientRect();
        return {{
          left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,
          width:rect.width,height:rect.height,
        }}
        """
    )


def wait_canvas_notice(automation, fragment, label):
    harness.wait_for(
        automation,
        "const notice=document.querySelector('[data-testid=canvas-notice]');"
        f"return Boolean(notice) && notice.textContent.includes({json.dumps(fragment)})",
        label,
    )


def record_gap(label, detail):
    message = f"{label}: {detail}"
    GAPS.append(message)
    print(f"acceptance gap: {message}")


def import_reference_node(automation, node_id, path):
    return ui.import_node_media(automation, node_id, path)


def open_library(automation):
    ui.click(automation, "[data-testid=toolbar-library]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=library-modal]')",
        "library modal",
    )


def open_project_assets(automation):
    open_library(automation)
    ui.click(automation, "[data-testid=library-tab-assets]")
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'[data-testid=library-tab-assets]')?.hasAttribute('data-active')",
        "project assets tab",
    )


def close_library(automation):
    if automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    ):
        ui.click(automation, "[aria-label=关闭资源库]")
        harness.wait_for(
            automation,
            "return !document.querySelector('[data-testid=library-modal]')",
            "library close",
        )


def delete_project_asset_from_library(automation, asset_id, confirm_detach=False):
    open_project_assets(automation)
    ui.click(automation, "[data-testid=library-filter-image]")
    selector = f"[data-testid=library-asset-{asset_id}]"
    harness.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(selector)})",
        "library asset card",
    )
    ui.click(automation, f"{selector} .library-asset-delete")
    if confirm_detach:
        harness.wait_for(
            automation,
            "return document.querySelector("
            "'[data-testid=asset-usage-dialog]')?.dataset.tier==='2'",
            "tier two deletion dialog",
        )
        ui.click(automation, "[data-testid=confirm-detach-delete]")
    harness.wait_for(
        automation,
        f"return !document.querySelector({json.dumps(selector)})",
        "library asset deletion",
    )
    close_library(automation)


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


def create_project(automation, name):
    return harness.create_project(automation, name)


def first_flow(automation, window_id, pid, fake):
    project_id = create_project(automation, "Ticket 10 多版本验收")
    provider_id = ui.ensure_minimax_provider(automation)
    ui.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "return Math.abs(Number(document.querySelector("
        "'[data-testid=workspace]').dataset.viewportZoom)-1)<0.01",
        "canvas zoom reset",
    )

    # 音频底部版本抽屉
    audio_id = ui.add_node_at(automation, "audio", 620, 150)
    open_config(automation, audio_id)
    ui.choose_model(automation, provider_id, "speech-2.8-turbo")
    ui.set_prompt(automation, "音频版本一")
    ui.wait_draft(
        automation,
        audio_id,
        lambda value: "value['prompt']=='音频版本一'",
        "audio v1 prompt",
    )
    audio_v1_list = generate_version(automation, audio_id, 1, "audio v1")
    audio_v1 = audio_v1_list[0]
    assert audio_v1["version_number"] == 1, audio_v1
    assert audio_v1["media"]["mime_type"] == "audio/wav", audio_v1
    ui.set_prompt(automation, "音频版本二")
    ui.wait_draft(
        automation,
        audio_id,
        lambda value: "value['prompt']=='音频版本二'",
        "audio v2 prompt",
    )
    audio_versions = generate_version(automation, audio_id, 2, "audio v2")
    audio_v1, audio_v2 = audio_versions
    assert [value["version_number"] for value in audio_versions] == [1, 2]
    assert audio_v1["output_asset_id"] != audio_v2["output_asset_id"]
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=version-trigger-{audio_id}]')",
        "audio version trigger",
    )
    audio_card_before = element_rect(
        automation, f'[data-id="{audio_id}"] .node-main-card'
    )
    audio_collapsed = automation.eval(
        f"""
        const card=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card'
        );
        const selector=document.querySelector(
          '[data-id="{audio_id}"] .audio-version-selector'
        );
        const back=selector.querySelector('.audio-version-lip.is-back');
        const front=selector.querySelector('.audio-version-lip.is-front');
        const grip=front.querySelector('.audio-version-grip');
        const cardRect=card.getBoundingClientRect();
        const backRect=back.getBoundingClientRect();
        const frontRect=front.getBoundingClientRect();
        return {{
          cardZ:Number(getComputedStyle(card).zIndex),
          selectorZ:Number(getComputedStyle(selector).zIndex),
          backZ:Number(getComputedStyle(back).zIndex),
          frontZ:Number(getComputedStyle(front).zIndex),
          cardBottom:cardRect.bottom,
          backTop:backRect.top,
          backBottom:backRect.bottom,
          frontTop:frontRect.top,
          frontBottom:frontRect.bottom,
          gripWidth:grip.getBoundingClientRect().width,
        }}
        """
    )
    assert audio_collapsed["cardZ"] == 6, audio_collapsed
    assert audio_collapsed["selectorZ"] == 4, audio_collapsed
    assert audio_collapsed["selectorZ"] < audio_collapsed["cardZ"], audio_collapsed
    assert audio_collapsed["backZ"] == 4, audio_collapsed
    assert audio_collapsed["frontZ"] == 3, audio_collapsed
    assert abs(
        audio_collapsed["backBottom"] - audio_collapsed["cardBottom"]
    ) <= 1, audio_collapsed
    assert audio_collapsed["frontTop"] > audio_collapsed["backTop"], audio_collapsed
    assert audio_collapsed["frontBottom"] > audio_collapsed["backBottom"] + 2, (
        audio_collapsed
    )
    assert abs(audio_collapsed["gripWidth"] - 28) <= 1.5, audio_collapsed
    ui.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=audio-version-drawer-{audio_id}]')",
        "audio version drawer",
    )
    time.sleep(0.45)
    audio_geometry = automation.eval(
        f"""
        const card=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card'
        ).getBoundingClientRect();
        const drawer=document.querySelector(
          '[data-testid=audio-version-drawer-{audio_id}]'
        ).getBoundingClientRect();
        const tracks=[...document.querySelectorAll(
          '[data-testid=audio-version-drawer-{audio_id}] .audio-version-track'
        )];
        return {{
          card:{{
            top:card.top,bottom:card.bottom,left:card.left,right:card.right,
            width:card.width,height:card.height,
          }},
          drawer:{{top:drawer.top,bottom:drawer.bottom,left:drawer.left,right:drawer.right}},
          tracks:tracks.map(track=>{{
            const rect=track.getBoundingClientRect();
            const wave=track.querySelector('.audio-version-wave')?.getBoundingClientRect();
            const play=track.querySelector('.audio-version-play')?.getBoundingClientRect();
            return {{
              top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right,
              waveWidth:wave?.width??0,playWidth:play?.width??0,
              versionID:track.dataset.versionId,
            }};
          }}),
          plays:[...document.querySelectorAll(
            '[data-testid=audio-version-drawer-{audio_id}] [data-testid^=version-audio-play-]'
          )].map(value=>value.dataset.testid),
        }}
        """
    )
    assert len(audio_geometry["tracks"]) == 2, audio_geometry
    assert len(audio_geometry["plays"]) == 2, audio_geometry
    for key in ("left", "top", "width", "height"):
        assert abs(
            audio_geometry["card"][key] - audio_card_before[key]
        ) < 0.5, (key, audio_card_before, audio_geometry["card"])
    assert audio_geometry["drawer"]["top"] >= audio_geometry["card"]["bottom"] - 1, (
        audio_geometry
    )
    for track in audio_geometry["tracks"]:
        assert track["waveWidth"] > 24, track
        assert track["playWidth"] > 18, track
        assert track["top"] >= audio_geometry["card"]["bottom"] - 1, track
    audio_drawer_style = automation.eval(
        f"""
        const selector=document.querySelector(
          '[data-id="{audio_id}"] .audio-version-selector'
        );
        const drawer=document.querySelector(
          '[data-testid=audio-version-drawer-{audio_id}]'
        );
        const tracks=[...drawer.querySelectorAll('.audio-version-track')];
        const collapse=drawer.querySelector('.audio-version-collapse');
        const drawerStyle=getComputedStyle(drawer);
        const collapseStyle=getComputedStyle(collapse);
        const collapseRect=collapse.getBoundingClientRect();
        return {{
          selectorZ:Number(getComputedStyle(selector).zIndex),
          expanded:selector.classList.contains('is-expanded'),
          background:drawerStyle.backgroundColor,
          borderWidth:drawerStyle.borderTopWidth,
          boxShadow:drawerStyle.boxShadow,
          backdropFilter:drawerStyle.backdropFilter,
          padding:drawerStyle.paddingTop,
          tracks:tracks.map(track=>{{
            const style=getComputedStyle(track);
            const rect=track.getBoundingClientRect();
            return {{
              background:style.backgroundColor,
              radius:style.borderRadius,
              top:rect.top,
              bottom:rect.bottom,
            }};
          }}),
          collapse:{{
            width:collapseRect.width,
            height:collapseRect.height,
            top:collapseRect.top,
            background:collapseStyle.backgroundColor,
          }},
        }}
        """
    )
    assert audio_drawer_style["expanded"], audio_drawer_style
    assert audio_drawer_style["selectorZ"] == 16, audio_drawer_style
    assert audio_drawer_style["background"] == "rgba(0, 0, 0, 0)", (
        audio_drawer_style
    )
    assert audio_drawer_style["borderWidth"] == "0px", audio_drawer_style
    assert audio_drawer_style["boxShadow"] == "none", audio_drawer_style
    assert audio_drawer_style["backdropFilter"] in ("none", ""), audio_drawer_style
    assert audio_drawer_style["padding"] == "0px", audio_drawer_style
    assert len(audio_drawer_style["tracks"]) == 2, audio_drawer_style
    for index, track in enumerate(audio_drawer_style["tracks"]):
        assert track["radius"] == "13px", track
        expected_backgrounds = (
            "rgba(20, 23, 30, 0.96)",
            "rgba(30, 34, 44, 0.98)",
        )
        assert track["background"] in expected_backgrounds, track
        if index:
            previous = audio_drawer_style["tracks"][index - 1]
            assert track["top"] - previous["bottom"] >= 5, audio_drawer_style
    assert abs(audio_drawer_style["collapse"]["width"] - 52) <= 1, (
        audio_drawer_style
    )
    assert abs(audio_drawer_style["collapse"]["height"] - 14) <= 1, (
        audio_drawer_style
    )
    assert audio_drawer_style["collapse"]["background"] == (
        "rgba(24, 27, 35, 0.94)"
    ), audio_drawer_style
    assert audio_drawer_style["collapse"]["top"] >= (
        audio_drawer_style["tracks"][-1]["bottom"] + 3
    ), audio_drawer_style

    dom_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(
        automation,
        f"""
        const track=document.querySelector(
          '.audio-version-track[data-version-id="{audio_v1["id"]}"]'
        );
        const audio=track?.querySelector('audio');
        return Boolean(audio) && !audio.paused && audio.currentTime>0
        """,
        "audio version audition",
    )
    dom_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(
        automation,
        f"""
        const track=document.querySelector(
          '.audio-version-track[data-version-id="{audio_v1["id"]}"]'
        );
        const audio=track?.querySelector('audio');
        return Boolean(audio) && audio.paused
        """,
        "audio version audition pause",
    )

    other_audio_path = ui.previous.MEDIA_DIR / "ticket10-other-audio.wav"
    other_audio_path.write_bytes(make_wav(880, 1200))
    ui.previous.install_native_responses(
        automation, {"MediaFiles.ChooseMedia": str(other_audio_path)}
    )
    before_audio_nodes = set(node_ids(automation))
    dom_click(automation, "[data-testid=toolbar-import]")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length==="
        f"{len(before_audio_nodes) + 1}",
        "second audio node import",
    )
    other_audio_ids = set(node_ids(automation)) - before_audio_nodes
    assert len(other_audio_ids) == 1, other_audio_ids
    other_audio_id = other_audio_ids.pop()
    other_audio_selector = f'[data-id="{other_audio_id}"] .node-main-card audio'
    audition_track_selector = (
        f'[data-testid=audio-version-drawer-{audio_id}] '
        f'.audio-version-track[data-version-id="{audio_v1["id"]}"] audio'
    )
    automation.eval(
        f"""
        const other=document.querySelector({json.dumps(other_audio_selector)});
        const track=document.querySelector({json.dumps(audition_track_selector)});
        if(!other||!track)throw new Error('missing audio preemption elements');
        other.loop=true;
        track.loop=true;
        other.currentTime=0;
        track.currentTime=0;
        window.__ticket10OtherAudio=other;
        window.__audioVersionAudition=track;
        return true
        """
    )
    harness.wait_for(
        automation,
        """
        const other=window.__ticket10OtherAudio;
        const track=window.__audioVersionAudition;
        return Boolean(other) && Boolean(track) &&
          other.readyState>=1 && track.readyState>=1
        """,
        "second audio preemption elements ready",
    )
    dom_click(automation, f"[data-testid=audio-play-{other_audio_id}]")
    harness.wait_for(
        automation,
        """
        const other=window.__ticket10OtherAudio;
        const track=window.__audioVersionAudition;
        return Boolean(other) && Boolean(track) &&
          !other.paused && other.currentTime>0 && track.paused
        """,
        "second audio preempts version audition",
    )
    dom_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(
        automation,
        """
        const other=window.__ticket10OtherAudio;
        const track=window.__audioVersionAudition;
        return Boolean(other) && Boolean(track) &&
          !track.paused && track.currentTime>0 && other.paused
        """,
        "version audition preempts second audio",
    )
    dom_click(automation, f"[data-testid=audio-play-{other_audio_id}]")
    harness.wait_for(
        automation,
        """
        const other=window.__ticket10OtherAudio;
        const track=window.__audioVersionAudition;
        return Boolean(other) && Boolean(track) &&
          !other.paused && other.currentTime>0 && track.paused
        """,
        "second audio reclaims playback",
    )
    dom_click(automation, f"[data-testid=audio-play-{other_audio_id}]")
    harness.wait_for(
        automation,
        """
        const other=window.__ticket10OtherAudio;
        return Boolean(other) && other.paused
        """,
        "second audio pause before deletion",
    )
    ui.previous.set_deselected(automation)
    ui.click(automation, f'[data-id="{other_audio_id}"]')
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-id=\"{other_audio_id}\"]').classList.contains('selected')",
        "second audio selection",
    )
    canvas_key(automation, "Delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{other_audio_id}\"]') && "
        "document.querySelectorAll('.react-flow__node').length===1",
        "second audio deletion",
    )
    if not automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=audio-version-drawer-{audio_id}]')"
    ):
        ui.click(automation, f"[data-testid=version-trigger-{audio_id}]")
        harness.wait_for(
            automation,
            f"return !!document.querySelector("
            f"'[data-testid=audio-version-drawer-{audio_id}]')",
            "reopen audio version drawer",
        )

    automation.eval("document.querySelector('.ticket-canvas').focus();return true")
    automation.eval(
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        const track=document.querySelector(
          '[data-testid=audio-version-drawer-{audio_id}] '
          + '.audio-version-track[data-version-id="{audio_v1["id"]}"] audio'
        );
        if(!main||!track)throw new Error('missing audio playback element');
        main.loop=true;
        track.loop=true;
        main.currentTime=0;
        track.currentTime=0;
        window.__audioVersionAudition=track;
        return true
        """
    )
    harness.wait_for(
        automation,
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        const track=document.querySelector(
          '[data-testid=audio-version-drawer-{audio_id}] '
          + '.audio-version-track[data-version-id="{audio_v1["id"]}"] audio'
        );
        return Boolean(main) && Boolean(track) &&
          main.readyState>=1 && track.readyState>=1
        """,
        "audio preemption elements ready",
    )
    dom_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(
        automation,
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        const track=window.__audioVersionAudition;
        return Boolean(main) && Boolean(track) &&
          !track.paused && track.currentTime>0 && main.paused
        """,
        "audio version preempts main playback",
    )
    dom_click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        const track=window.__audioVersionAudition;
        return Boolean(main) && Boolean(track) &&
          !main.paused && main.currentTime>0 && track.paused
        """,
        "main playback preempts audio version",
    )
    dom_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(
        automation,
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        const track=window.__audioVersionAudition;
        return Boolean(main) && Boolean(track) &&
          !track.paused && track.currentTime>0 && main.paused
        """,
        "audio version reclaims playback from main",
    )
    dom_click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        const track=window.__audioVersionAudition;
        return Boolean(main) && Boolean(track) &&
          !main.paused && main.currentTime>0 && track.paused
        """,
        "main playback reclaims playback before drawer collapse",
    )
    ui.click(automation, f"[data-testid=version-collapse-{audio_id}]")
    harness.wait_for(
        automation,
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        return !document.querySelector(
          '[data-testid=audio-version-drawer-{audio_id}]'
        ) && !window.__audioVersionAudition.isConnected &&
          Boolean(main) && !main.paused
        """,
        "main keeps playing after audio version unmount",
    )
    automation.eval(
        f"""
        const main=document.querySelector(
          '[data-id="{audio_id}"] .node-main-card audio'
        );
        if(main)main.loop=false;
        main?.pause();
        return true
        """
    )

    if not automation.eval(
        "return !!document.querySelector("
        "'[data-testid=node-configuration-dock]')"
    ):
        open_config(automation, audio_id)
    if not automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=audio-version-drawer-{audio_id}]')"
    ):
        ui.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    harness.wait_for(
        automation,
        f"""
        const drawer=document.querySelector(
          '[data-testid=audio-version-drawer-{audio_id}]'
        )?.getBoundingClientRect();
        const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        );
        if(!drawer||!dock)return false;
        const dockRect=dock.getBoundingClientRect();
        return dock.dataset.placement==='below' &&
          dockRect.top >= drawer.bottom + 9;
        """,
        "configuration dock below audio drawer",
    )
    screenshot(automation, window_id, "02-audio-version-drawer-and-dock.png")
    ui.click(automation, f"[data-testid=version-collapse-{audio_id}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=audio-version-drawer-{audio_id}]')",
        "audio drawer collapse",
    )
    close_config(automation)

    # 图片多版本流程
    text_source = ui.add_node_at(automation, "text", 150, 430)
    image_id = ui.add_node_at(automation, "image", 430, 430)
    reference_node = ui.add_node_at(automation, "image", 710, 430)
    text_ui.open_node_editor(automation, text_source)
    text_ui.type_in_editor(automation, "版本一的文本引用")
    text_ui.close_editor(automation)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(text_source)})).text_body.includes('版本一的文本引用')",
        "text source body",
    )
    reference_name = "ticket10-deleted-reference.png"
    reference_path = ui.previous.MEDIA_DIR / reference_name
    reference_path.write_bytes(
        ui.previous.make_png(320, 180, (81, 132, 173))
    )
    reference_asset = import_reference_node(
        automation, reference_node, reference_path
    )

    open_config(automation, image_id)
    ui.choose_model(automation, provider_id, "image-01")
    ui.click_text(automation, ".configuration-mode-tabs button", "参考生图")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['input_mode']=='reference'",
        "image reference mode",
    )
    ui.set_prompt(automation, "版本一提示词")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本一提示词'",
        "image v1 prompt",
    )
    close_config(automation)
    references.connect(automation, text_source, image_id)
    harness.wait_for(
        automation,
        f"""
        const node=await window.mygo.call('Nodes.GetNode',{json.dumps(image_id)});
        const draft=await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(image_id)});
        return node.node_references.some(value=>value.source_node_id==={json.dumps(text_source)}) &&
          draft.references.some(value=>value.kind==='node_reference'&&value.source_node_id==={json.dumps(text_source)});
        """,
        "text wire to image",
    )
    open_config(automation, image_id)
    ui.open_reference_picker(automation)
    ui.choose_picker_asset(automation, reference_asset)
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['references'].some(reference=>"
        "reference['kind']==='independent_asset'&&"
        f"reference['asset_id']==={json.dumps(reference_asset)})",
        "image independent reference",
    )
    image_v1_list = generate_version(automation, image_id, 1, "image v1")
    image_v1 = image_v1_list[0]
    assert image_v1["version_number"] == 1, image_v1
    assert not automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=version-trigger-{image_id}]')"
    ), "single image version exposed a version trigger"

    dom_click(
        automation,
        f'[data-slot-asset="{reference_asset}"] .reference-slot-remove',
    )
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['references'].every(reference=>"
        "reference['kind']!=='independent_asset')",
        "image independent reference removal",
    )
    time.sleep(0.3)
    ui.set_prompt(automation, "版本二提示词")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本二提示词' && "
        "value['references'].every(reference=>"
        "reference['kind']!=='independent_asset')",
        "image v2 prompt without independent asset",
    )
    toggle_configuration_parameter(automation, "提示词优化")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['params']['prompt_optimizer']=='true'",
        "image v2 parameter",
    )
    image_versions = generate_version(automation, image_id, 2, "image v2")
    image_v1, image_v2 = image_versions
    assert [value["version_number"] for value in image_versions] == [1, 2]
    assert image_v1["output_asset_id"] != image_v2["output_asset_id"]
    for version in image_versions:
        media = version["media"]
        assert abs(media["width"] / media["height"] - 16 / 9) < 0.01, version
    harness.wait_for(
        automation,
        f"""
        const trigger=document.querySelector(
          '[data-testid=version-trigger-{image_id}]'
        );
        return Boolean(trigger) && trigger.getAttribute('aria-expanded')==='false';
        """,
        "image version trigger",
    )

    close_config(automation)
    before_browse = node_record(automation, image_id)
    before_browse_draft = node_draft(automation, image_id)
    ui.click(automation, f"[data-testid=version-trigger-{image_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=version-strip-{image_id}]')",
        "image version strip",
    )
    screenshot(automation, window_id, "01-image-version-strip.png")
    after_browse = node_record(automation, image_id)
    after_browse_draft = node_draft(automation, image_id)
    assert after_browse["current_asset_id"] == before_browse["current_asset_id"]
    assert after_browse["selected_version_id"] == before_browse["selected_version_id"]
    assert after_browse_draft["prompt"] == before_browse_draft["prompt"]

    open_config(automation, image_id)
    ensure_version_strip(automation, image_id)
    switch_version(
        automation,
        image_id,
        image_v1,
        False,
        "switch image v1 without apply",
    )
    assert node_draft(automation, image_id)["prompt"] == "版本二提示词"
    assert automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=version-strip-{image_id}]')"
    )
    assert automation.eval(
        "return document.querySelector("
        "'[data-testid=node-configuration-dock]')?.dataset.nodeId"
    ) == image_id

    ui.set_prompt(automation, "版本二提示词临时编辑")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本二提示词临时编辑'",
        "temporary local draft edit",
    )
    dock_key(automation, "z", control=True)
    time.sleep(0.25)
    assert (
        node_draft(automation, image_id)["prompt"]
        == "版本二提示词临时编辑"
    ), "dock undo consumed a prompt edit outside its own history"
    assert node_record(automation, image_id)["selected_version_id"] == image_v1["id"]
    canvas_key(automation, "z", control=True)
    wait_node(
        automation,
        image_id,
        lambda value: value["selected_version_id"] == image_v2["id"],
        "canvas undo version switch",
    )
    assert (
        node_draft(automation, image_id)["prompt"]
        == "版本二提示词临时编辑"
    )
    v1_requests = fake.requests_for("版本一提示词")
    assert len(v1_requests) == 1, v1_requests
    v1_inputs = v1_requests[0].get("inputs", [])
    assert {value.get("kind") for value in v1_inputs} == {"text", "image"}, v1_inputs
    assert any(
        value.get("kind") == "text"
        and str(value.get("text", "")).find("版本一的文本引用") >= 0
        for value in v1_inputs
    ), v1_inputs
    assert any(
        value.get("kind") == "image"
        and value.get("asset_id") == reference_asset
        for value in v1_inputs
    ), v1_inputs
    v2_requests = fake.requests_for("版本二提示词")
    assert len(v2_requests) == 1, v2_requests
    assert {value.get("kind") for value in v2_requests[0].get("inputs", [])} == {
        "text"
    }, v2_requests[0]

    switch_version(
        automation,
        image_id,
        image_v1,
        True,
        "switch image v1 with apply",
        preview_fragments=(
            "版本二提示词临时编辑",
            "版本一提示词",
            reference_name,
            "新增独立素材",
        ),
    )
    applied_draft = node_draft(automation, image_id)
    assert applied_draft["prompt"] == "版本一提示词"
    text_asset = node_record(automation, text_source)["current_asset_id"]
    independent = [
        slot
        for slot in applied_draft["references"]
        if slot["kind"] == "independent_asset"
    ]
    wired = [
        slot
        for slot in applied_draft["references"]
        if slot["kind"] == "node_reference"
        and slot["source_node_id"] == text_source
    ]
    assert len(independent) == 1, applied_draft
    assert independent[0]["asset_id"] == reference_asset, applied_draft
    assert len(wired) == 1, applied_draft
    assert all(slot["asset_id"] != text_asset for slot in independent), applied_draft
    assert [
        value["source_node_id"]
        for value in node_record(automation, image_id)["node_references"]
    ] == [text_source]
    assert f"{text_source}->{image_id}" in canvas_edges(automation)
    canvas_key(automation, "z", control=True)
    wait_node(
        automation,
        image_id,
        lambda value: value["selected_version_id"] == image_v2["id"],
        "canvas coupled undo restore v2",
    )
    restored_draft = node_draft(automation, image_id)
    assert (
        restored_draft["prompt"] == "版本二提示词临时编辑"
    ), restored_draft
    assert all(
        slot["kind"] != "independent_asset"
        for slot in restored_draft["references"]
    ), restored_draft

    switch_version(
        automation,
        image_id,
        image_v1,
        True,
        "switch image v1 with apply after edit",
        preview_fragments=(
            "版本二提示词临时编辑",
            "版本一提示词",
            reference_name,
        ),
    )
    ui.set_prompt(automation, "版本一提示词后续本地修改")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本一提示词后续本地修改'",
        "later local edit after coupled switch",
    )
    canvas_key(automation, "z", control=True)
    wait_node(
        automation,
        image_id,
        lambda value: value["selected_version_id"] == image_v2["id"],
        "canvas undo keeps later local edit",
    )
    degraded_draft = node_draft(automation, image_id)
    assert degraded_draft["prompt"] == "版本一提示词后续本地修改", degraded_draft
    degraded_notice = automation.eval(
        "return document.querySelector("
        "'[data-testid=canvas-notice]')?.textContent??''"
    )
    if not degraded_notice or not (
        "草稿" in degraded_notice
        and any(
            token in degraded_notice
            for token in ("保留", "未", "撤销")
        )
    ):
        record_gap(
            "canvas coupled undo degradation notice",
            f"canvas-notice={degraded_notice!r}",
        )

    ensure_version_strip(automation, image_id)
    apply_version_to_draft(
        automation,
        image_v2,
        "reset draft to v2 config",
        ("版本一提示词后续本地修改", "版本二提示词"),
    )
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本二提示词' && "
        "value['references'].every(reference=>"
        "reference['kind']!=='independent_asset')",
        "reset draft to v2 config",
    )
    assert ui.prompt_text(automation) == "版本二提示词"
    ensure_version_strip(automation, image_id)
    apply_version_to_draft(
        automation,
        image_v1,
        "apply v1 config from strip",
        ("版本二提示词", "版本一提示词", reference_name),
    )
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本一提示词' && "
        "value['references'].some(reference=>"
        "reference['kind']==='independent_asset'&&"
        f"reference['asset_id']==={json.dumps(reference_asset)})",
        "apply v1 config from strip",
    )
    assert ui.prompt_text(automation) == "版本一提示词"
    assert node_record(automation, image_id)["selected_version_id"] == image_v2["id"]
    dock_key(automation, "z", control=True)
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本二提示词' && "
        "value['references'].every(reference=>"
        "reference['kind']!=='independent_asset')",
        "dock undo applied version config",
    )
    assert node_record(automation, image_id)["selected_version_id"] == image_v2["id"]

    ui.previous.node_context(automation, reference_node, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{reference_node}\"]')",
        "reference node deletion",
    )
    delete_project_asset_from_library(
        automation, reference_asset, confirm_detach=True
    )

    switch_version(
        automation,
        image_id,
        image_v1,
        False,
        "switch image v1 for metadata viewer",
    )
    close_config(automation)
    open_viewer(automation, image_id)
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
    viewer_text = automation.eval(
        "return document.querySelector("
        "'[data-testid=viewer-metadata-panel]').textContent"
    )
    assert "版本一提示词" in viewer_text, viewer_text
    assert reference_name in viewer_text, viewer_text
    assert automation.eval(
        "return !!document.querySelector("
        "'[data-testid^=metadata-input-removed-]')"
    )
    viewer_draft_before = node_draft(automation, image_id)
    assert viewer_draft_before["prompt"] == "版本二提示词", viewer_draft_before
    assert viewer_draft_before["params"]["prompt_optimizer"] == "true", viewer_draft_before
    assert node_record(automation, image_id)["selected_version_id"] == image_v1["id"]
    ui.click(automation, "[data-testid=viewer-apply-config]")
    cancel_draft_overwrite(
        automation,
        "版本 V1",
        "viewer apply preview cancel",
        (
            "版本二提示词",
            "版本一提示词",
            reference_name,
            "已删除",
        ),
    )
    assert automation.eval(
        "return !!document.querySelector('[aria-label=媒体查看器]')"
    ), "viewer closed with cancelled draft overwrite"
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=viewer-apply-feedback]')"
    ), "cancelled viewer apply produced feedback"
    cancelled_draft = node_draft(automation, image_id)
    assert cancelled_draft["revision"] == viewer_draft_before["revision"], cancelled_draft
    assert cancelled_draft["prompt"] == viewer_draft_before["prompt"], cancelled_draft
    assert node_record(automation, image_id)["selected_version_id"] == image_v1["id"]
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=viewer-apply-config]')?.disabled",
        "viewer apply button ready after cancel",
    )

    ui.click(automation, "[data-testid=viewer-apply-config]")
    accept_draft_overwrite(
        automation,
        "版本 V1",
        "viewer apply preview confirm",
        (
            "版本二提示词",
            "版本一提示词",
            reference_name,
            "已删除",
        ),
    )
    harness.wait_for(
        automation,
        "const feedback=document.querySelector("
        "'[data-testid=viewer-apply-feedback]');"
        "return Boolean(feedback) && feedback.textContent.includes('已应用到草稿');",
        "viewer apply config feedback",
    )
    wait_draft_apply_notice(automation, "viewer draft apply notice")
    ui.click(automation, "[data-testid=undo-draft-apply]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=draft-apply-notice]')",
        "viewer draft apply notice cleared",
    )
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本二提示词' && "
        "value['params']['prompt_optimizer']=='true'",
        "viewer draft apply undo",
    )
    assert node_record(automation, image_id)["selected_version_id"] == image_v1["id"]
    wait_canvas_notice(automation, "已撤销本次应用", "viewer draft apply undo notice")
    assert automation.eval(
        "return !!document.querySelector('[aria-label=媒体查看器]')"
    ), "viewer closed with draft-only undo"
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=viewer-apply-config]')?.disabled",
        "viewer apply button ready after undo",
    )

    ui.click(automation, "[data-testid=viewer-apply-config]")
    accept_draft_overwrite(
        automation,
        "版本 V1",
        "viewer apply preview reapply",
        (
            "版本二提示词",
            "版本一提示词",
            reference_name,
            "已删除",
        ),
    )
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本一提示词'",
        "viewer apply config reapply",
    )
    wait_draft_apply_notice(automation, "viewer draft apply notice reapply")
    screenshot(automation, window_id, "03-viewer-metadata-apply.png")
    close_viewer(automation)
    open_config(automation, image_id)
    time.sleep(0.2)
    configuration_notice = automation.eval(
        "return document.querySelector("
        "'[data-testid=configuration-notice]')?.textContent??''"
    )
    if reference_name not in configuration_notice:
        record_gap(
            "configuration notice skipped file name",
            f"configuration-notice={configuration_notice!r}",
        )
    viewer_applied = node_draft(automation, image_id)
    assert viewer_applied["prompt"] == "版本一提示词", viewer_applied
    assert viewer_applied["model_id"] == "image-01", viewer_applied
    assert viewer_applied["input_mode"] == "reference", viewer_applied
    assert viewer_applied["params"]["prompt_optimizer"] == "false", viewer_applied
    assert all(
        slot["kind"] != "independent_asset"
        for slot in viewer_applied["references"]
    ), viewer_applied
    assert any(
        slot["kind"] == "node_reference"
        and slot["source_node_id"] == text_source
        for slot in viewer_applied["references"]
    ), viewer_applied
    assert f"{text_source}->{image_id}" in canvas_edges(automation)

    switch_version(
        automation,
        image_id,
        image_v2,
        False,
        "switch image v2 before deleting v1",
    )
    ensure_version_strip(automation, image_id)
    ui.click(automation, f"[data-testid=version-delete-{image_v1['id']}]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=version-delete-dialog]')",
        "delete image v1 confirmation",
    )
    ui.click(automation, "[data-testid=version-delete-confirm]")
    wait_versions(automation, image_id, 1, "delete image v1")
    assert node_record(automation, image_id)["version_count"] == 1
    remaining = node_versions(automation, image_id)
    assert remaining[0]["id"] == image_v2["id"], remaining
    wait_project_asset(
        automation,
        project_id,
        image_v1["output_asset_id"],
        True,
        "deleted version output asset retained",
    )
    ui.set_prompt(automation, "版本三提示词")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本三提示词'",
        "image v3 prompt",
    )
    three_versions = generate_version(automation, image_id, 2, "image v3")
    image_v2, image_v3 = three_versions
    assert [value["version_number"] for value in three_versions] == [2, 3]
    assert image_v3["version_number"] == 3, three_versions
    assert node_record(automation, image_id)["next_version_number"] == 4
    assert automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=version-trigger-{image_id}]')"
    )

    ui.set_prompt(automation, "版本四提示词")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本四提示词'",
        "image v4 prompt",
    )
    four_versions = generate_version(automation, image_id, 3, "image v4")
    image_v4 = four_versions[-1]
    assert image_v4["version_number"] == 4, four_versions
    ui.set_prompt(automation, "版本五提示词")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='版本五提示词'",
        "image v5 prompt",
    )
    five_versions = generate_version(automation, image_id, 4, "image v5")
    image_v5 = five_versions[-1]
    assert [value["version_number"] for value in five_versions] == [2, 3, 4, 5]
    assert image_v5["version_number"] == 5, five_versions
    assert node_record(automation, image_id)["next_version_number"] == 6

    ensure_version_strip(automation, image_id)
    harness.wait_for(
        automation,
        f"""
        const strip=document.querySelector(
          '[data-testid=version-strip-{image_id}] .version-strip-scroll'
        );
        if(!strip)return false;
        const thumbs=strip.querySelectorAll('.version-thumbnail');
        return thumbs.length===4 &&
          strip.scrollWidth>strip.clientWidth &&
          strip.scrollLeft>=strip.scrollWidth-strip.clientWidth-2;
        """,
        "four version strip auto scrolled to latest",
    )
    scroll_state = automation.eval(
        f"""
        const strip=document.querySelector(
          '[data-testid=version-strip-{image_id}] .version-strip-scroll'
        );
        const thumbs=[...strip.querySelectorAll('.version-thumbnail')];
        const last=thumbs[thumbs.length-1].getBoundingClientRect();
        return {{
          count:thumbs.length,
          scrollWidth:strip.scrollWidth,
          clientWidth:strip.clientWidth,
          scrollLeft:strip.scrollLeft,
          lastVersionID:thumbs[thumbs.length-1].dataset.versionId,
          lastRight:last.right,
          viewportRight:strip.getBoundingClientRect().right,
        }}
        """
    )
    assert scroll_state["count"] == 4, scroll_state
    assert scroll_state["scrollWidth"] > scroll_state["clientWidth"], scroll_state
    assert scroll_state["lastVersionID"] == image_v5["id"], scroll_state
    assert scroll_state["lastRight"] <= scroll_state["viewportRight"] + 1, scroll_state

    for index, version in enumerate((image_v2, image_v3, image_v4)):
        dom_click(automation, f"[data-testid=version-delete-{version['id']}]")
        harness.wait_for(
            automation,
            "return !!document.querySelector('[data-testid=version-delete-dialog]')",
            f"delete image v{version['version_number']} confirmation",
        )
        ui.click(automation, "[data-testid=version-delete-confirm]")
        harness.wait_for(
            automation,
            "return !document.querySelector('[data-testid=version-delete-dialog]')",
            f"delete image v{version['version_number']} dialog closed",
        )
        wait_versions(
            automation,
            image_id,
            3 - index,
            f"delete image v{version['version_number']}",
        )
    harness.wait_for(
        automation,
        f"""
        return !document.querySelector(
          '[data-testid=version-strip-{image_id}]'
        ) && !document.querySelector(
          '[data-testid=version-trigger-{image_id}]'
        );
        """,
        "single version collapses selector",
    )
    assert automation.eval(
        "return document.querySelector("
        "'[data-testid=node-configuration-dock]')?.dataset.nodeId"
    ) == image_id, "configuration dock closed with single version"
    remaining_image_versions = node_versions(automation, image_id)
    assert len(remaining_image_versions) == 1, remaining_image_versions
    assert remaining_image_versions[0]["id"] == image_v5["id"]
    assert node_draft(automation, image_id)["prompt"] == "版本五提示词"
    close_config(automation)

    single_node = ui.add_node_at(automation, "image", 1000, 150)
    open_config(automation, single_node)
    ui.choose_model(automation, provider_id, "image-01")
    ui.set_prompt(automation, "单版本节点")
    ui.wait_draft(
        automation,
        single_node,
        lambda value: "value['prompt']=='单版本节点'",
        "single version prompt",
    )
    generate_version(automation, single_node, 1, "single image version")
    assert not automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=version-trigger-{single_node}]')"
    )
    close_config(automation)

    # 批量节点删除、撤销与尽力恢复
    text_ui.select_box(automation, [text_source, image_id])
    harness.wait_for(
        automation,
        f"""
        return ['{text_source}','{image_id}'].every(id=>
          document.querySelector('[data-id="'+id+'"]').classList.contains('selected')
        )
        """,
        "batch node selection",
    )
    canvas_key(automation, "Delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{text_source}\"]') && "
        f"!document.querySelector('[data-id=\"{image_id}\"]')",
        "batch node deletion",
    )
    assert not canvas_edges(automation)
    for asset_id in (image_v5["output_asset_id"],):
        wait_project_asset(
            automation,
            project_id,
            asset_id,
            True,
            "output asset retained after node deletion",
        )
    canvas_key(automation, "z", control=True)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{text_source}\"]') && "
        f"!!document.querySelector('[data-id=\"{image_id}\"]') && "
        f"!!document.querySelector('.react-flow__edge[data-id=\"{text_source}->{image_id}\"]')",
        "batch node and edge restore",
    )
    restored_image = node_record(automation, image_id)
    assert restored_image["selected_version_id"] == image_v5["id"]
    assert restored_image["current_asset_id"] == image_v5["output_asset_id"]
    restored_image_draft = node_draft(automation, image_id)
    assert restored_image_draft["prompt"] == "版本五提示词", restored_image_draft
    assert any(
        slot["kind"] == "node_reference"
        and slot["source_node_id"] == text_source
        for slot in restored_image_draft["references"]
    ), restored_image_draft

    restore_node = ui.add_node_at(automation, "image", 300, 670)
    open_config(automation, restore_node)
    ui.choose_model(automation, provider_id, "image-01")
    ui.set_prompt(automation, "待恢复节点")
    ui.wait_draft(
        automation,
        restore_node,
        lambda value: "value['prompt']=='待恢复节点'",
        "restore node prompt",
    )
    generate_version(automation, restore_node, 1, "restore node version")
    ui.click_text(automation, ".configuration-mode-tabs button", "参考生图")
    ui.wait_draft(
        automation,
        restore_node,
        lambda value: "value['input_mode']=='reference'",
        "restore node reference mode",
    )
    close_config(automation)
    spare_node = ui.add_node_at(automation, "image", 650, 670)
    spare_path = ui.previous.MEDIA_DIR / "ticket10-spare-reference.png"
    spare_path.write_bytes(
        ui.previous.make_png(160, 90, (143, 92, 63))
    )
    spare_asset = import_reference_node(automation, spare_node, spare_path)
    open_config(automation, restore_node)
    ui.open_reference_picker(automation)
    ui.choose_picker_asset(automation, spare_asset)
    ui.wait_draft(
        automation,
        restore_node,
        lambda value: "value['references'].some(reference=>"
        "reference['kind']==='independent_asset'&&"
        f"reference['asset_id']==={json.dumps(spare_asset)})",
        "restore node draft reference",
    )
    close_config(automation)
    text_ui.select_box(automation, [restore_node, spare_node])
    harness.wait_for(
        automation,
        f"""
        return ['{restore_node}','{spare_node}'].every(id=>
          document.querySelector('[data-id="'+id+'"]').classList.contains('selected')
        )
        """,
        "restore batch selection",
    )
    canvas_key(automation, "Delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{restore_node}\"]') && "
        f"!document.querySelector('[data-id=\"{spare_node}\"]')",
        "restore batch deletion",
    )
    delete_project_asset_from_library(automation, spare_asset)
    canvas_key(automation, "z", control=True)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{restore_node}\"]')",
        "best effort node restore",
    )
    assert not automation.eval(
        f"return !!document.querySelector('[data-id=\"{spare_node}\"]')"
    )
    restored_spare_draft = node_draft(automation, restore_node)
    assert all(
        slot.get("asset_id") != spare_asset
        for slot in restored_spare_draft["references"]
    ), restored_spare_draft
    wait_canvas_notice(automation, "已恢复", "best effort restore notice")
    assert "跳过" in automation.eval(
        "return document.querySelector('[data-testid=canvas-notice]').textContent"
    )

    # 纯媒体节点删除素材后拒绝恢复
    pure_node = ui.add_node_at(automation, "image", 960, 720)
    pure_path = ui.previous.MEDIA_DIR / "ticket10-pure-media.png"
    pure_path.write_bytes(ui.previous.make_png(320, 180, (67, 114, 87)))
    pure_asset = import_reference_node(automation, pure_node, pure_path)
    ui.previous.node_context(automation, pure_node, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{pure_node}\"]')",
        "pure media node deletion",
    )
    delete_project_asset_from_library(automation, pure_asset)
    canvas_key(automation, "z", control=True)
    harness.wait_for(
        automation,
        "const notice=document.querySelector('[data-testid=canvas-notice]');"
        "return Boolean(notice) && notice.textContent.includes('素材已删除，无法撤销');",
        "pure media restore rejection",
    )
    assert not automation.eval(
        f"return !!document.querySelector('[data-id=\"{pure_node}\"]')"
    )

    close_config(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    state = {
        "project": project_id,
        "provider": provider_id,
        "audio": audio_id,
        "audio_versions": [audio_v1["id"], audio_v2["id"]],
        "image": image_id,
        "text": text_source,
        "image_versions": [image_v5["id"]],
        "image_version_numbers": [5],
        "selected_version": image_v5["id"],
        "current_asset": image_v5["output_asset_id"],
        "restore_node": restore_node,
        "single_node": single_node,
        "pure_node": pure_node,
    }
    screenshot(automation, window_id, "04-before-restart.png")
    automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true")
    automation.menu("文件", "退出 Kurobako")
    return state


def second_flow(automation, window_id, state, screenshot_path):
    project_id = state["project"]
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=project-card-{project_id}]')",
        "restart project card",
    )
    ui.click(automation, f"[data-testid=open-project-{project_id}]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('.ticket-canvas')",
        "restart workspace",
    )
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{state['image']}\"]') && "
        f"!!document.querySelector('[data-id=\"{state['text']}\"]')",
        "restart image and text nodes",
    )
    versions = node_versions(automation, state["image"])
    assert [value["version_number"] for value in versions] == state[
        "image_version_numbers"
    ], versions
    assert [value["id"] for value in versions] == state["image_versions"], versions
    image_record = node_record(automation, state["image"])
    assert image_record["selected_version_id"] == state["selected_version"]
    assert image_record["current_asset_id"] == state["current_asset"]
    assert image_record["next_version_number"] == 6
    assert node_draft(automation, state["image"])["prompt"] == "版本五提示词"
    assert f"{state['text']}->{state['image']}" in canvas_edges(automation)
    assert any(
        value["source_node_id"] == state["text"]
        for value in image_record["node_references"]
    )
    assert automation.eval(
        f"return !!document.querySelector('[data-id=\"{state['restore_node']}\"]')"
    )
    assert not automation.eval(
        f"return !!document.querySelector('[data-id=\"{state['pure_node']}\"]')"
    )
    audio_versions = node_versions(automation, state["audio"])
    assert [value["id"] for value in audio_versions] == state["audio_versions"]
    assert automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=version-trigger-{state['audio']}]')"
    )
    ui.click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)
    assert not automation.eval(
        f"return !!document.querySelector("
        f"'[data-testid=version-trigger-{state['image']}]')"
    )
    ui.click(automation, f"[data-testid=version-trigger-{state['audio']}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=audio-version-drawer-{state['audio']}]')",
        "restart audio version drawer",
    )
    time.sleep(0.25)
    harness.capture_window(automation, window_id, screenshot_path)
    print(f"screenshot: {screenshot_path.resolve()}")
    automation.eval("await window.kurobakoFlushPending();return true")
    automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true")
    automation.menu("文件", "退出 Kurobako")


def main():
    parser = argparse.ArgumentParser(
        description="Run the Ticket 10 desktop acceptance flow"
    )
    parser.add_argument(
        "app",
        nargs="?",
        help="path to an existing debug build with embedded frontend assets",
    )
    parser.add_argument("--screenshot", default=None, help="output screenshot path")
    parser.add_argument(
        "--headed",
        action="store_true",
        help="run on the active desktop display",
    )
    args = parser.parse_args()
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    screenshot_path = (
        Path(args.screenshot).resolve()
        if args.screenshot
        else harness.default_screenshot("ticket10")
    )

    with harness.short_temp_dir("kb-t10-") as temp:
        temp_path = Path(temp)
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
            arch = {"x86_64": "amd64", "aarch64": "arm64"}[platform.machine()]
            app = output / f"linux-{arch}" / "kurobako"

        socket_path = str(temp_path / "automation.sock")
        harness.require_short_unix_socket(socket_path)
        config_home = temp_path / "config"
        config_home.mkdir()
        data_home = temp_path / "data"
        data_home.mkdir()
        fake = FakeProvider()
        thread = threading.Thread(target=fake.serve_forever, daemon=True)
        thread.start()
        env = os.environ.copy()
        env.update(
            {
                "MYGO_AUTOMATION": socket_path,
                "XDG_CONFIG_HOME": str(config_home),
                "XDG_DATA_HOME": str(data_home),
                "KUROBAKO_LOOPBACK_ONLY": "1",
                "KUROBAKO_E2E_DRIVER": "loopback",
                "KUROBAKO_E2E_PROVIDER_URL": fake.base_url,
            }
        )

        try:
            with harness.isolated_session_bus(temp_path, env):
                with harness.status_notifier_watcher(temp_path, env):
                    with harness.isolated_display(temp_path, env, args.headed):
                        state = harness.launch_and_run(
                            app,
                            env,
                            socket_path,
                            temp_path / "first.log",
                            lambda automation, window_id, pid: first_flow(
                                automation, window_id, pid, fake
                            ),
                        )
                        harness.launch_and_run(
                            app,
                            env,
                            socket_path,
                            temp_path / "second.log",
                            lambda automation, window_id, _pid: second_flow(
                                automation, window_id, state, screenshot_path
                            ),
                        )
        finally:
            fake.shutdown()
            fake.server_close()
            thread.join(timeout=2)

    for path in SCREENSHOTS:
        print(f"screenshot: {path.resolve()}")
    if GAPS:
        print("验收缺口:")
        for gap in GAPS:
            print(f"- {gap}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
