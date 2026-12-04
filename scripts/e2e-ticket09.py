#!/usr/bin/env python3
"""Ticket 05 桌面验收：画布任务、退出确认与重启恢复"""

import argparse
import importlib.util
import json
import os
import platform
import sqlite3
import subprocess
import tempfile
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import e2e_harness as harness


ROOT = Path(__file__).resolve().parent.parent
SCREENSHOT_DIR = Path("/tmp/kurobako-ticket05-e2e-screenshots")
SCREENSHOTS = []
ACTIVE_STATUSES = {
    "local_queued",
    "submitting",
    "queued",
    "running",
    "downloading_archiving",
}


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ui = load_module("ticket06_ui", Path(__file__).with_name("e2e-ticket06.py"))
media = ui.previous
references = ui.references


class FakeProvider(ThreadingHTTPServer):
    def __init__(self, png):
        self.png = png
        self.lock = threading.RLock()
        self.remote_seq = 0
        self.tasks = {}
        self.submit_counts = Counter()
        self.status_hits = Counter()
        self.download_hits = Counter()
        self.cancel_hits = Counter()
        self.requests = []
        super().__init__(("127.0.0.1", 0), FakeProviderHandler)

    @property
    def base_url(self):
        return f"http://127.0.0.1:{self.server_address[1]}"

    def submit(self, payload):
        prompt = str(payload.get("prompt", ""))
        with self.lock:
            self.submit_counts[prompt] += 1
            attempt = self.submit_counts[prompt]
            self.remote_seq += 1
            remote_id = f"remote-{self.remote_seq}"
            error = None
            output = None
            if prompt == "失败重试" and attempt == 1:
                status = "failed"
                progress = 0.0
                error = {
                    "code": "provider_rejected",
                    "message": "测试服务商拒绝了本次生成",
                    "retryable": False,
                }
            elif prompt == "失败重试":
                status = "completed"
                progress = 1.0
            elif prompt in {"重启接回", "重启过期"} and attempt == 1:
                status = "queued"
                progress = 0.0
            elif prompt in {
                "锁定测试",
                "取消退出",
                "保存失败恢复",
                "恢复后任务",
            }:
                status = "running"
                progress = 0.35
            else:
                status = "completed"
                progress = 1.0
            if status == "completed":
                output = {
                    "id": f"output-{remote_id}",
                    "name": f"{remote_id}.png",
                    "mime_type": "image/png",
                }
            self.tasks[remote_id] = {
                "remote_id": remote_id,
                "prompt": prompt,
                "status": status,
                "progress": progress,
                "error": error,
                "output": output,
            }
        return {
            "mode": "async_media",
            "remote_task_id": remote_id,
            "status": status,
            "progress": progress,
            "error": error,
            "output": output,
        }

    def status(self, remote_id):
        with self.lock:
            task = self.tasks.get(remote_id)
            if task is None or task["status"] == "not_found":
                return 404, {
                    "error": {
                        "code": "not_found",
                        "message": "远端任务已过期或不存在",
                        "retryable": False,
                    }
                }
            self.status_hits[remote_id] += 1
            if task["status"] == "running":
                task["progress"] = min(0.82, task["progress"] + 0.07)
            return 200, {
                "remote_task_id": remote_id,
                "status": task["status"],
                "progress": task["progress"],
                "output": task["output"],
                "error": task["error"],
            }

    def cancel(self, remote_id):
        with self.lock:
            self.cancel_hits[remote_id] += 1
            if remote_id in self.tasks:
                self.tasks[remote_id]["status"] = "cancelled"
            return 200, {
                "accepted": True,
                "status": "cancelled",
                "progress": 0.0,
                "error": None,
            }

    def download(self, remote_id):
        with self.lock:
            self.download_hits[remote_id] += 1
        return self.png

    def complete(self, remote_id):
        with self.lock:
            task = self.tasks[remote_id]
            task["status"] = "completed"
            task["progress"] = 1.0
            task["error"] = None
            task["output"] = {
                "id": f"output-{remote_id}",
                "name": f"{remote_id}.png",
                "mime_type": "image/png",
            }

    def expire(self, remote_id):
        with self.lock:
            self.tasks[remote_id]["status"] = "not_found"
            self.tasks[remote_id]["progress"] = 0.0
            self.tasks[remote_id]["error"] = {
                "code": "not_found",
                "message": "远端任务已过期或不存在",
                "retryable": False,
            }

    def latest_for_prompt(self, prompt):
        with self.lock:
            return next(
                value
                for value in reversed(list(self.tasks.values()))
                if value["prompt"] == prompt
            )

    def complete_prompt(self, prompt):
        self.complete(self.latest_for_prompt(prompt)["remote_id"])

    def progress(self, prompt):
        return self.latest_for_prompt(prompt)["progress"]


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

    def read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        return json.loads(self.rfile.read(length))

    def do_POST(self):
        if self.path == "/e2e/submit":
            payload = self.read_json()
            self.server.requests.append(("submit", payload))
            self.send_json(self.server.submit(payload))
            return
        if self.path.startswith("/e2e/cancel"):
            remote_id = self.path.split("id=", 1)[-1]
            self.server.requests.append(("cancel", remote_id))
            status, value = self.server.cancel(remote_id)
            self.send_json(value, status)
            return
        self.send_error(404)

    def do_GET(self):
        if self.path.startswith("/e2e/status"):
            remote_id = self.path.split("id=", 1)[-1]
            self.server.requests.append(("status", remote_id))
            status, value = self.server.status(remote_id)
            self.send_json(value, status)
            return
        if self.path.startswith("/e2e/download"):
            remote_id = self.path.split("id=", 1)[-1]
            body = self.server.download(remote_id)
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("X-Media-Name", "recovered.png")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_error(404)


def tasks(automation, project_id):
    return automation.eval(
        "return await window.mygo.call("
        f"'Generation.ListProjectTasks',{json.dumps(project_id)})"
    )


def get_task(automation, task_id):
    return automation.eval(
        f"return await window.mygo.call('Generation.GetTask',{json.dumps(task_id)})"
    )


def wait_task(automation, project_id, predicate, label, timeout=20):
    deadline = time.monotonic() + timeout
    last = []
    while time.monotonic() < deadline:
        last = tasks(automation, project_id)
        for task in last:
            if predicate(task):
                return task
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def wait_task_id(automation, task_id, predicate, label, timeout=20):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = get_task(automation, task_id)
        if predicate(last):
            return last
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def wait_node_locked(automation, node_id):
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-id=\"{node_id}\"] .canvas-node')"
        ".dataset.taskLocked==='true'",
        f"locked node {node_id}",
    )


def wait_node_unlocked(automation, node_id):
    harness.wait_for(
        automation,
        f"const node=document.querySelector("
        f"'[data-id=\"{node_id}\"] .canvas-node');"
        "return node&&node.dataset.taskLocked!=='true'",
        f"unlocked node {node_id}",
    )


def node_geometry(automation, node_id):
    return automation.eval(
        f"""
        const card=document.querySelector(
          '[data-id="{node_id}"] .node-main-card'
        );
        const source=document.querySelector(
          '[data-id="{node_id}"] .source'
        );
        const target=document.querySelector(
          '[data-id="{node_id}"] .target'
        );
        const cardRect=card.getBoundingClientRect();
        const sourceRect=source.getBoundingClientRect();
        const targetRect=target.getBoundingClientRect();
        return {{
          width:cardRect.width,height:cardRect.height,
          left:cardRect.left,top:cardRect.top,
          source:[
            sourceRect.left+sourceRect.width/2,
            sourceRect.top+sourceRect.height/2,
          ],
          target:[
            targetRect.left+targetRect.width/2,
            targetRect.top+targetRect.height/2,
          ],
        }}
        """
    )


def node_flow_position(automation, node_id):
    return automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const matrix=new DOMMatrixReadOnly(getComputedStyle(node).transform);
        return {{x:matrix.m41,y:matrix.m42}}
        """
    )


def assert_geometry_unchanged(before, after, label):
    assert abs(after["width"] - 224) < 0.6, (label, after)
    assert abs(after["height"] - 126) < 0.6, (label, after)
    for key in ("width", "height", "left", "top"):
        assert abs(after[key] - before[key]) < 0.2, (label, key, before, after)
    for handle in ("source", "target"):
        for axis in (0, 1):
            assert abs(after[handle][axis] - before[handle][axis]) < 0.2, (
                label,
                handle,
                axis,
                before,
                after,
            )


def configure_submit(automation, node_id, prompt):
    ui.open_config(automation, node_id)
    ui.set_prompt(automation, prompt)
    ui.wait_draft(
        automation,
        node_id,
        lambda value, expected=prompt: f"value['prompt']==={json.dumps(expected)}",
        f"draft {prompt}",
    )
    ui.click(automation, "[aria-label=生成]")


def submit_and_wait(automation, project_id, node_id, prompt):
    configure_submit(automation, node_id, prompt)
    return wait_task(
        automation,
        project_id,
        lambda task: task["node_id"] == node_id
        and task["status"]
        in ACTIVE_STATUSES | {"succeeded", "failed", "uncertain"},
        f"task for {prompt}",
    )


def screenshot(automation, window_id, name):
    path = SCREENSHOT_DIR / name
    harness.capture_window(automation, window_id, path)
    SCREENSHOTS.append(path)
    print(f"screenshot: {path.resolve()}")
    return path


def seed_task(
    pid,
    project_id,
    node_id,
    node_kind,
    provider_id,
    task_id,
    status,
    remote_id="",
    supports_cancel=False,
    progress=0.0,
    error_message="",
    offset=0,
):
    now = int(time.time() * 1000) + offset
    model_id = "MiniMax-H3" if node_kind == "video" else "image-01"
    input_mode = "text-to-video" if node_kind == "video" else "text-to-image"
    finished_at = (
        now
        if status in {"succeeded", "failed", "cancelled", "abandoned"}
        else 0
    )
    with sqlite3.connect(ui.app_config_database(pid), timeout=5) as connection:
        connection.execute(
            """
            INSERT INTO generation_tasks(
              id,project_id,node_id,node_kind,status,provider_id,model_id,
              input_mode,prompt,params_json,remote_task_id,supports_cancel,
              progress,error_message,output_asset_id,created_at,updated_at,
              finished_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?)
            """,
            (
                task_id,
                project_id,
                node_id,
                node_kind,
                status,
                provider_id,
                model_id,
                input_mode,
                "E2E",
                "{}",
                remote_id,
                1 if supports_cancel else 0,
                progress,
                error_message,
                now,
                now,
                finished_at,
            ),
        )
        connection.commit()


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


def wait_task_action(automation, task_id, action, label):
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=\"task-action-{action}-{task_id}\"]')",
        label,
    )


def wait_task_action_absent(automation, task_id, action, label):
    harness.wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=\"task-action-{action}-{task_id}\"]')",
        label,
    )


def wait_abandon_dialog(automation, meta, status_text, can_query, label):
    query_condition = "!!refresh" if can_query else "!refresh"
    harness.wait_for(
        automation,
        f"""
        const dialog=document.querySelector(
          '[data-testid=task-abandon-dialog]'
        );
        if(!dialog)return false;
        const meta=dialog.querySelector('.task-abandon-meta');
        const status=dialog.querySelector(
          '[data-testid=task-abandon-status]'
        );
        const refresh=dialog.querySelector(
          '[data-testid=task-abandon-refresh]'
        );
        const confirm=dialog.querySelector(
          '[data-testid=task-abandon-confirm]'
        );
        return !!meta &&
          meta.textContent.trim()==={json.dumps(meta)} &&
          !!status &&
          status.textContent.includes({json.dumps(status_text)}) &&
          dialog.textContent.includes(
            '仅解除当前节点锁定并停止本地跟踪，'+
            '远端任务可能仍在继续运行与计费'
          ) &&
          {query_condition} &&
          !!confirm && !confirm.disabled
        """,
        label,
    )


def open_abandon_dialog(
    automation,
    task_id,
    meta,
    status_text,
    can_query,
    label,
):
    open_task_list(automation)
    ui.click(automation, f"[data-testid=task-action-abandon-{task_id}]")
    wait_abandon_dialog(automation, meta, status_text, can_query, label)


def wait_abandon_dialog_closed(automation, label):
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=task-abandon-dialog]')",
        label,
    )


def drag_node(automation, node_id, dx, dy):
    automation.eval(
        f"""
        const card=document.querySelector(
          '[data-id="{node_id}"] .node-main-card'
        );
        if(!card)throw new Error('missing draggable node');
        const rect=card.getBoundingClientRect();
        let startX,startY,hit;
        for(const [xRatio,yRatio] of [
          [0.5,0.5],[0.5,0.3],[0.3,0.5],[0.7,0.5],[0.5,0.7],
        ]){{
          const x=rect.left+rect.width*xRatio;
          const y=rect.top+rect.height*yRatio;
          const candidate=document.elementFromPoint(x,y);
          if(!candidate)continue;
          if(candidate.closest('button,a,input,textarea,select,[role=button]')){{
            continue;
          }}
          if(candidate.closest('[data-id="{node_id}"] .node-main-card')){{
            startX=x;
            startY=y;
            hit=candidate;
            break;
          }}
        }}
        if(!hit||!hit.closest('[data-id="{node_id}"] .node-main-card')){{
          throw new Error('drag target obscured');
        }}
        const base={{
          bubbles:true,cancelable:true,view:window,button:0,
          pointerId:71,pointerType:'mouse',isPrimary:true,
        }};
        hit.dispatchEvent(new PointerEvent('pointerdown',{{
          ...base,buttons:1,clientX:startX,clientY:startY,
        }}));
        hit.dispatchEvent(new MouseEvent('mousedown',{{
          ...base,buttons:1,clientX:startX,clientY:startY,
        }}));
        for(let step=1;step<=6;step++){{
          window.dispatchEvent(new MouseEvent('mousemove',{{
            ...base,buttons:1,
            clientX:startX+{dx}*step/6,
            clientY:startY+{dy}*step/6,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        window.dispatchEvent(new MouseEvent('mouseup',{{
          ...base,buttons:0,
          clientX:startX+{dx},clientY:startY+{dy},
        }}));
        return true
        """
    )


def undo_canvas(automation):
    automation.eval(
        """
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{
          key:'z',ctrlKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )


def disconnect_edge(automation, source_id, target_id):
    automation.eval(
        f"""
        const edge=document.querySelector(
          '.react-flow__edge[data-id="{source_id}->{target_id}"]'
        );
        if(!edge)throw new Error('missing edge');
        edge.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,clientX:500,clientY:300,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=edge-context-disconnect]')",
        "edge context menu",
    )
    ui.click(automation, "[data-testid=edge-context-disconnect]")


def canvas_record(automation, project_id, node_id):
    canvas = automation.eval(
        f"return await window.mygo.call("
        f"'Projects.GetCanvas',{json.dumps(project_id)})"
    )
    return next(value for value in canvas["nodes"] if value["node"]["id"] == node_id)


def reload_project(automation, project_id):
    if automation.eval(
        "return !!document.querySelector("
        "'[data-testid=node-configuration-dock]')"
    ):
        ui.close_config(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    ui.click(automation, "[data-testid=back-to-projects]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=project-card-{project_id}]')",
        "project list after reload",
    )
    automation.eval(
        f"document.querySelector("
        f"'[data-testid=open-project-{project_id}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.ticket-canvas')",
        "project reopen",
    )


def focus_node_via_terminal_task(
    automation, pid, project_id, node_id, provider_id, focus_id, offset
):
    seed_task(
        pid,
        project_id,
        node_id,
        "image",
        provider_id,
        focus_id,
        "cancelled",
        offset=offset,
    )
    open_task_list(automation)
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=\"task-item-{focus_id}\"]')",
        f"focus task {focus_id}",
    )
    ui.click(automation, f"[data-testid=task-item-{focus_id}] .task-item-main")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=task-list-popover]')",
        "focus task list close",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-id=\"{node_id}\"]').classList.contains('selected')",
        "focus task node selected",
    )


def first_flow(automation, window_id, pid, fake):
    project_id = harness.create_project(automation, "Ticket 05")
    provider_id = ui.ensure_minimax_provider(automation)
    restart_ok_node = ui.add_node_at(automation, "image", 300, 220)
    restart_expired_node = ui.add_node_at(automation, "image", 980, 220)
    main_node = ui.add_node(automation, "image")
    other_node = ui.add_node(automation, "image")
    retry_source = ui.add_node(automation, "image")
    retry_target = ui.add_node(automation, "image")
    cancel_node = ui.add_node(automation, "image")
    save_node = ui.add_node(automation, "image")
    resume_node = ui.add_node(automation, "image")

    other_before = canvas_record(automation, project_id, other_node)
    other_ui_before = node_flow_position(automation, other_node)
    with sqlite3.connect(ui.app_config_database(pid), timeout=5) as connection:
        connection.execute(
            f"""
            CREATE TRIGGER fail_position_save
            BEFORE UPDATE OF x ON canvas_nodes
            WHEN OLD.project_id='{project_id}'
              AND OLD.node_id='{other_node}'
            BEGIN
              SELECT RAISE(ABORT, 'simulated position save failure');
            END
            """
        )
    drag_node(automation, other_node, 47, 31)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=retry-position-save]')",
        "failed position save with retry action",
    )
    other_ui_after = node_flow_position(automation, other_node)
    with sqlite3.connect(ui.app_config_database(pid), timeout=5) as connection:
        connection.execute("DROP TRIGGER fail_position_save")
    retry_source_before = canvas_record(automation, project_id, retry_source)
    retry_source_ui_before = node_flow_position(automation, retry_source)
    drag_node(automation, retry_source, -29, 24)
    harness.wait_for(
        automation,
        f"const canvas=await window.mygo.call("
        f"'Projects.GetCanvas',{json.dumps(project_id)});"
        f"const value=canvas.nodes.find(item=>item.node.id==="
        f"{json.dumps(retry_source)});"
        f"return value.x!=={retry_source_before['x']}||"
        f"value.y!=={retry_source_before['y']}",
        "later position save succeeds",
    )
    retry_source_ui_after = node_flow_position(automation, retry_source)
    ui.click(automation, "[data-testid=retry-position-save]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=retry-position-save]')",
        "position retry succeeds in the current canvas",
    )
    retried = canvas_record(automation, project_id, other_node)
    assert abs(retried["x"] - (other_before["x"] + other_ui_after["x"] - other_ui_before["x"])) < 0.6, retried
    assert abs(retried["y"] - (other_before["y"] + other_ui_after["y"] - other_ui_before["y"])) < 0.6, retried
    reload_project(automation, project_id)
    other_after_reload = canvas_record(automation, project_id, other_node)
    retry_source_after_reload = canvas_record(automation, project_id, retry_source)
    for expected, persisted, label in (
        (
            {
                "x": other_before["x"] + other_ui_after["x"] - other_ui_before["x"],
                "y": other_before["y"] + other_ui_after["y"] - other_ui_before["y"],
            },
            other_after_reload,
            "failed save",
        ),
        (
            {
                "x": retry_source_before["x"]
                + retry_source_ui_after["x"]
                - retry_source_ui_before["x"],
                "y": retry_source_before["y"]
                + retry_source_ui_after["y"]
                - retry_source_ui_before["y"],
            },
            retry_source_after_reload,
            "successful save",
        ),
    ):
        assert abs(expected["x"] - persisted["x"]) < 0.6, (
            label,
            expected,
            persisted,
        )
        assert abs(expected["y"] - persisted["y"]) < 0.6, (
            label,
            expected,
            persisted,
        )

    undo_position_before = canvas_record(automation, project_id, retry_target)
    undo_position_ui_before = node_flow_position(automation, retry_target)
    drag_node(automation, retry_target, -46, 29)
    automation.eval("await window.kurobakoFlushPending();return true")
    undo_position_moved = canvas_record(automation, project_id, retry_target)
    assert (
        abs(undo_position_moved["x"] - undo_position_before["x"]) > 20
        or abs(undo_position_moved["y"] - undo_position_before["y"]) > 20
    ), (undo_position_before, undo_position_moved)
    with sqlite3.connect(ui.app_config_database(pid), timeout=5) as connection:
        connection.execute(
            f"""
            CREATE TRIGGER fail_position_undo
            BEFORE UPDATE OF x ON canvas_nodes
            WHEN OLD.project_id='{project_id}'
              AND OLD.node_id='{retry_target}'
              AND ABS(NEW.x-{undo_position_before["x"]})<0.001
            BEGIN
              SELECT RAISE(ABORT, 'simulated position undo failure');
            END
            """
        )
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=retry-position-save]')",
        "failed position undo with retry action",
    )
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{retry_target}"]');
        const matrix=new DOMMatrixReadOnly(getComputedStyle(node).transform);
        return Math.abs(matrix.m41-{undo_position_ui_before["x"]})<1
          && Math.abs(matrix.m42-{undo_position_ui_before["y"]})<1;
        """,
        "failed position undo projects the reverse target",
    )
    assert canvas_record(automation, project_id, retry_target)["x"] == undo_position_moved["x"]
    with sqlite3.connect(ui.app_config_database(pid), timeout=5) as connection:
        connection.execute("DROP TRIGGER fail_position_undo")
    ui.click(automation, "[data-testid=retry-position-save]")
    harness.wait_for(
        automation,
        f"""
        const canvas=await window.mygo.call('Projects.GetCanvas',{json.dumps(project_id)});
        const value=canvas.nodes.find(item=>item.node.id==={json.dumps(retry_target)});
        return Math.abs(value.x-{undo_position_before["x"]})<0.01
          && Math.abs(value.y-{undo_position_before["y"]})<0.01;
        """,
        "position undo retry persists the reverse target",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=retry-position-save]')",
        "position undo retry clears the canvas error",
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    undo_position_retried = canvas_record(automation, project_id, retry_target)
    assert abs(undo_position_retried["x"] - undo_position_before["x"]) < 0.01, undo_position_retried
    assert abs(undo_position_retried["y"] - undo_position_before["y"]) < 0.01, undo_position_retried

    ui.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "return Math.abs(Number(document.querySelector("
        "'[data-testid=workspace]').dataset.viewportZoom)-1)<0.01",
        "zoom reset after position flush",
    )
    geometry_before = node_geometry(automation, main_node)
    assert abs(geometry_before["width"] - 224) < 0.6, geometry_before
    assert abs(geometry_before["height"] - 126) < 0.6, geometry_before

    configure_submit(automation, main_node, "锁定测试")
    main_task = wait_task(
        automation,
        project_id,
        lambda task: task["node_id"] == main_node
        and task["status"] in {"queued", "running"}
        and task["remote_task_id"],
        "main task remote id",
    )
    wait_task_id(
        automation,
        main_task["id"],
        lambda task: task["status"] == "running",
        "main task running",
    )
    wait_node_locked(automation, main_node)
    geometry_after = node_geometry(automation, main_node)
    assert_geometry_unchanged(geometry_before, geometry_after, "node lock")
    assert fake.submit_counts["锁定测试"] == 1
    assert ui.get_draft(automation, main_node)["prompt"] == "锁定测试"
    harness.wait_for(
        automation,
        f"const progress=document.querySelector("
        f"'[data-testid=node-task-progress-{main_node}]');"
        "return progress&&getComputedStyle(progress).height==='2px'",
        "two pixel node progress",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-testid=node-task-badge-{main_node}]')"
        ".dataset.taskStatus==='running'",
        "running node badge",
    )
    harness.wait_for(
        automation,
        "const dock=document.querySelector("
        "'[data-testid=node-configuration-dock]');"
        "return dock&&dock.dataset.readOnly==='true'&&"
        "dock.querySelector('[data-testid=configuration-task-bar]')"
        ".textContent.includes('生成中')&&"
        "dock.querySelector('.configuration-prompt-input')"
        ".getAttribute('contenteditable')==='false'&&"
        "dock.querySelector('.configuration-prompt-input')"
        ".getAttribute('aria-readonly')==='true'&&"
        "[...dock.querySelectorAll('.configuration-mode-tabs button')]"
        ".every(button=>button.disabled)&&"
        "dock.querySelector('.configuration-generate').disabled&&"
        "!!dock.querySelector('[data-testid=dock-task-action-refresh]')&&"
        "!!dock.querySelector('[data-testid=dock-task-action-abandon]')",
        "read only configuration dock",
    )
    screenshot(automation, window_id, "01-node-locked-and-dock-readonly.png")
    copied = automation.eval(
        """
        const input=document.querySelector('.configuration-prompt-input');
        if(!input)throw new Error('missing read only prompt');
        const range=document.createRange();
        range.selectNodeContents(input);
        const selection=window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        let copyEvent=false;
        const listener=()=>{copyEvent=true};
        document.addEventListener('copy',listener,true);
        const command=document.execCommand('copy');
        document.removeEventListener('copy',listener,true);
        return {text:selection.toString(),copyEvent,command};
        """
    )
    assert "锁定测试" in copied["text"], copied
    assert copied["copyEvent"], copied

    leaked_events = automation.eval(
        """
        window.__lockedDockLeaks=0;
        window.__lockedDockLeakHandler=()=>{window.__lockedDockLeaks+=1};
        document.addEventListener('drop',window.__lockedDockLeakHandler);
        document.addEventListener('paste',window.__lockedDockLeakHandler);
        const file=new File(
          [new Uint8Array([137,80,78,71])],
          'locked.png',
          {type:'image/png'}
        );
        const data={types:['Files'],files:[file],dropEffect:'copy'};
        const dispatch=(target,type)=>{
          const event=new Event(type,{bubbles:true,cancelable:true});
          Object.defineProperty(
            event,type==='paste'?'clipboardData':'dataTransfer',{value:data}
          );
          target.dispatchEvent(event);
        };
        const slots=document.querySelector('.configuration-slots');
        const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        );
        dispatch(slots,'drop');
        dispatch(dock,'drop');
        dispatch(dock,'paste');
        document.removeEventListener('drop',window.__lockedDockLeakHandler);
        document.removeEventListener('paste',window.__lockedDockLeakHandler);
        delete window.__lockedDockLeakHandler;
        const leaks=window.__lockedDockLeaks;
        delete window.__lockedDockLeaks;
        return leaks
        """
    )
    assert leaked_events == 0, leaked_events

    references.key(automation, "Delete")
    harness.wait_for(
        automation,
        "return document.querySelector('.canvas-error')"
        ".textContent.includes('节点存在未结束的生成任务，暂时无法删除')",
        "locked node delete rejection",
    )
    assert automation.eval(
        f"return !!document.querySelector('[data-id=\"{main_node}\"]')"
    )

    viewport_before = harness.read_viewport(automation)
    harness.pan_canvas(automation, 36, 22)
    harness.wait_for(
        automation,
        "return Number(document.querySelector("
        "'[data-testid=workspace]').dataset.viewportX)"
        f"!=={viewport_before[0]}",
        "locked canvas pan",
    )
    ui.click(automation, "[data-testid=zoom-out]")
    harness.wait_for(
        automation,
        "return Number(document.querySelector("
        "'[data-testid=workspace]').dataset.viewportZoom)"
        f"<{viewport_before[2] - 0.02}",
        "locked canvas zoom out",
    )
    ui.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "return Math.abs(Number(document.querySelector("
        "'[data-testid=workspace]').dataset.viewportZoom)-1)<0.01",
        "locked canvas zoom reset",
    )
    wait_node_locked(automation, main_node)

    position_before = canvas_record(automation, project_id, main_node)
    drag_node(automation, main_node, 48, 28)
    harness.wait_for(
        automation,
        f"const node=await window.mygo.call("
        f"'Projects.GetCanvas',{json.dumps(project_id)});"
        f"const value=node.nodes.find(item=>item.node.id==="
        f"{json.dumps(main_node)});"
        f"return value.x!=={position_before['x']}||"
        f"value.y!=={position_before['y']}",
        "locked node drag",
    )
    wait_node_locked(automation, main_node)

    other_before = canvas_record(automation, project_id, other_node)
    drag_node(automation, other_node, -34, 26)
    harness.wait_for(
        automation,
        f"const node=await window.mygo.call("
        f"'Projects.GetCanvas',{json.dumps(project_id)});"
        f"const value=node.nodes.find(item=>item.node.id==="
        f"{json.dumps(other_node)});"
        f"return value.x!=={other_before['x']}||"
        f"value.y!=={other_before['y']}",
        "other node drag during lock",
    )

    ui.close_config(automation)
    ui.click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)
    references.connect(automation, main_node, other_node)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Nodes.GetNode',{json.dumps(other_node)})).node_references"
        f".some(value=>value.source_node_id==={json.dumps(main_node)})",
        "locked node add reference",
    )
    wait_node_locked(automation, main_node)
    disconnect_edge(automation, main_node, other_node)
    harness.wait_for(
        automation,
        f"return !(await window.mygo.call("
        f"'Nodes.GetNode',{json.dumps(other_node)})).node_references"
        f".some(value=>value.source_node_id==={json.dumps(main_node)})",
        "locked node remove reference",
    )
    wait_node_locked(automation, main_node)

    fake.complete_prompt("锁定测试")
    main_done = wait_task_id(
        automation,
        main_task["id"],
        lambda task: task["status"] == "succeeded",
        "main task success",
    )
    wait_node_unlocked(automation, main_node)
    assert main_done["output_asset_id"]
    ui.close_config(automation)
    reload_project(automation, project_id)

    reference_path = str(media.samples()["primary"][0])
    ui.import_node_media(automation, retry_source, reference_path)
    ui.open_config(automation, retry_target)
    ui.click_text(automation, ".configuration-mode-tabs button", "参考生图")
    ui.wait_draft(
        automation,
        retry_target,
        lambda value: "value['input_mode']=='reference'",
        "failure retry reference mode",
    )
    ui.set_prompt(automation, "失败重试")
    ui.wait_draft(
        automation,
        retry_target,
        lambda value: "value['prompt']=='失败重试'",
        "failure retry prompt",
    )
    ui.close_config(automation)
    references.connect(automation, retry_source, retry_target)
    ui.wait_draft(
        automation,
        retry_target,
        lambda value: "value['references'].length==1",
        "failure retry reference",
    )
    ui.open_config(automation, retry_target)
    before_failure = ui.get_draft(automation, retry_target)
    ui.click(automation, "[aria-label=生成]")
    failed_task = wait_task(
        automation,
        project_id,
        lambda task: task["node_id"] == retry_target
        and task["status"] == "failed",
        "failed generation task",
    )
    failed_id = failed_task["id"]
    wait_node_unlocked(automation, retry_target)
    harness.wait_for(
        automation,
        "const count=document.querySelector("
        "'[data-testid=task-summary-failed] .task-summary-count');"
        "return count&&count.textContent.trim()==='1'",
        "failed task summary",
    )
    harness.wait_for(
        automation,
        f"const badge=document.querySelector("
        f"'[data-testid=node-task-badge-{retry_target}]');"
        "return badge&&badge.dataset.taskStatus==='failed'&&"
        f"!document.querySelector("
        f"'[data-testid=node-task-progress-{retry_target}]')",
        "failed node badge",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-testid=task-failure-guidance-{failed_id}]')"
        ".textContent.includes('测试服务商拒绝了本次生成')",
        "failure feedback",
    )
    open_task_list(automation)
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=task-dismiss-{failed_id}]')",
        "failed task dismiss control",
    )
    ui.click(
        automation,
        f"[data-testid=task-dismiss-{failed_id}]",
    )
    harness.wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=task-item-{failed_id}]')",
        "failed task dismissed from list",
    )
    harness.wait_for(
        automation,
        f"const badge=document.querySelector("
        f"'[data-testid=node-task-badge-{retry_target}]');"
        "return badge&&badge.dataset.taskStatus==='failed'",
        "dismissed failure keeps node badge",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-testid=task-failure-guidance-{failed_id}]')"
        ".textContent.includes('测试服务商拒绝了本次生成')",
        "dismissed failure keeps configuration feedback",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=task-summary-failed]')",
        "dismissed failure clears task summary",
    )
    close_task_list(automation)
    after_failure = ui.get_draft(automation, retry_target)
    for field in ("prompt", "model_id", "input_mode", "params"):
        assert after_failure[field] == before_failure[field], (
            field,
            after_failure[field],
            before_failure[field],
        )
    assert after_failure["references"] == before_failure["references"]

    cancel_task = submit_and_wait(
        automation, project_id, cancel_node, "取消退出"
    )
    wait_task_id(
        automation,
        cancel_task["id"],
        lambda task: task["status"] == "running",
        "cancel-quit task running",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=task-summary-active]') && "
        "!document.querySelector("
        "'[data-testid=task-summary-failed]')",
        "active summary after dismissed failure",
    )

    before_progress = fake.progress("取消退出")
    automation.eval(
        """
        window.__kurobakoQuitPromptCalls=0;
        window.__kurobakoE2EConfirmQuit=()=>{
          window.__kurobakoQuitPromptCalls+=1;
          return false;
        };
        return true
        """
    )
    automation.menu("文件", "退出 Kurobako")
    time.sleep(1.3)
    os.kill(pid, 0)
    assert automation.eval("return 1+1") == 2
    assert automation.eval("return window.__kurobakoQuitPromptCalls") == 1
    after_progress = fake.progress("取消退出")
    assert after_progress > before_progress, (before_progress, after_progress)
    wait_task_id(
        automation,
        cancel_task["id"],
        lambda task: task["status"] == "running",
        "task keeps polling after canceled quit",
    )

    fake.complete_prompt("取消退出")
    wait_task_id(
        automation,
        cancel_task["id"],
        lambda task: task["status"] == "succeeded",
        "cancel-quit task success",
    )
    wait_node_unlocked(automation, cancel_node)

    ui.open_config(automation, retry_target)
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-testid=task-failure-guidance-{failed_id}]')"
        ".textContent.includes('测试服务商拒绝了本次生成')",
        "failure feedback after canceled quit",
    )
    screenshot(automation, window_id, "03-failure-feedback-and-retry.png")
    ui.click(automation, "[aria-label=生成]")
    retried_task = wait_task(
        automation,
        project_id,
        lambda task: task["node_id"] == retry_target
        and task["id"] != failed_task["id"]
        and task["status"] == "succeeded",
        "failure retry success",
    )
    wait_node_unlocked(automation, retry_target)
    assert fake.submit_counts["失败重试"] == 2
    assert retried_task["output_asset_id"]
    assert ui.get_node(automation, retry_target)["current_asset_id"] == (
        retried_task["output_asset_id"]
    )
    after_retry = ui.get_draft(automation, retry_target)
    for field in ("prompt", "model_id", "input_mode", "params"):
        assert after_retry[field] == before_failure[field], (
            field,
            after_retry[field],
            before_failure[field],
        )
    assert after_retry["references"] == before_failure["references"]
    ui.close_config(automation)

    save_task = submit_and_wait(
        automation, project_id, save_node, "保存失败恢复"
    )
    wait_task_id(
        automation,
        save_task["id"],
        lambda task: task["status"] == "running",
        "save-failure task running",
    )
    automation.eval(
        """
        window.__kurobakoOriginalFlushPending=window.kurobakoFlushPending;
        window.kurobakoFlushPending=async()=>{
          throw new Error('模拟退出草稿落盘失败');
        };
        window.__kurobakoE2EConfirmQuit=()=>true;
        return true
        """
    )
    automation.menu("文件", "退出 Kurobako")
    time.sleep(1.3)
    os.kill(pid, 0)
    assert automation.eval("return 1+1") == 2
    assert harness.window_visible(automation)
    automation.eval(
        """
        window.kurobakoFlushPending=window.__kurobakoOriginalFlushPending;
        delete window.__kurobakoOriginalFlushPending;
        return true
        """
    )
    resumed_task = submit_and_wait(
        automation, project_id, resume_node, "恢复后任务"
    )
    wait_task_id(
        automation,
        resumed_task["id"],
        lambda task: task["status"] == "running",
        "task accepted after resume",
    )
    fake.complete_prompt("保存失败恢复")
    fake.complete_prompt("恢复后任务")
    wait_task_id(
        automation,
        save_task["id"],
        lambda task: task["status"] == "succeeded",
        "save-failure task success",
    )
    wait_task_id(
        automation,
        resumed_task["id"],
        lambda task: task["status"] == "succeeded",
        "resumed task success",
    )
    wait_node_unlocked(automation, save_node)
    wait_node_unlocked(automation, resume_node)
    ui.close_config(automation)

    local_seed_node = ui.add_node(automation, "image")
    cancel_seed_node = ui.add_node(automation, "video")
    running_seed_node = ui.add_node(automation, "video")
    uncertain_node = ui.add_node(automation, "image")
    uncertain_no_remote_node = ui.add_node(automation, "image")
    seed_local = "e2e-task-local"
    seed_cancel = "e2e-task-cancel"
    seed_running = "e2e-task-running"
    seed_uncertain = "e2e-task-uncertain"
    seed_uncertain_no_remote = "e2e-task-uncertain-no-remote"
    seed_task(
        pid,
        project_id,
        local_seed_node,
        "image",
        provider_id,
        seed_local,
        "local_queued",
        offset=10,
    )
    seed_task(
        pid,
        project_id,
        cancel_seed_node,
        "video",
        provider_id,
        seed_cancel,
        "queued",
        remote_id="remote-seed-cancel",
        supports_cancel=True,
        offset=20,
    )
    seed_task(
        pid,
        project_id,
        running_seed_node,
        "video",
        provider_id,
        seed_running,
        "running",
        remote_id="remote-seed-running",
        progress=0.5,
        offset=30,
    )
    seed_task(
        pid,
        project_id,
        uncertain_node,
        "image",
        provider_id,
        seed_uncertain,
        "uncertain",
        remote_id="remote-seed-uncertain",
        progress=0.2,
        error_message="等待确认远端状态",
        offset=40,
    )
    seed_task(
        pid,
        project_id,
        uncertain_no_remote_node,
        "image",
        provider_id,
        seed_uncertain_no_remote,
        "uncertain",
        error_message="提交期间应用中断，远端状态待确认",
        offset=50,
    )
    fake.tasks["remote-seed-cancel"] = {
        "remote_id": "remote-seed-cancel",
        "prompt": "seed-cancel",
        "status": "queued",
        "progress": 0.0,
        "error": None,
        "output": None,
    }
    fake.tasks["remote-seed-running"] = {
        "remote_id": "remote-seed-running",
        "prompt": "seed-running",
        "status": "running",
        "progress": 0.5,
        "error": None,
        "output": None,
    }

    open_task_list(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll("
        "'[data-testid=task-list-pinned] .task-item').length===5 && "
        "!!document.querySelector('[data-testid=task-recent-toggle]') && "
        "!!document.querySelector('[data-testid=task-list-recent]')",
        "task list pinned and recent",
    )
    harness.wait_for(
        automation,
        "const count=document.querySelector("
        "'[data-testid=task-summary-active] .task-summary-count');"
        "return count&&count.textContent.trim()==='5'",
        "task summary active before actions",
    )
    running_node_name = canvas_record(automation, project_id, running_seed_node)["node"]["name"]
    main_node_name = canvas_record(automation, project_id, main_node)["node"]["name"]
    harness.wait_for(
        automation,
        f"""
        const running=document.querySelector(
          '[data-testid="task-item-{seed_running}"]'
        );
        const recent=document.querySelector(
          '[data-testid="task-item-{main_task["id"]}"]'
        );
        const label=running?.querySelector('.task-item-main')?.getAttribute('aria-label')??'';
        const time=running?.querySelector('time')?.textContent?.trim()??'';
        const runningThumb=running?.querySelector('.task-node-thumbnail');
        const recentThumb=recent?.querySelector('.task-node-thumbnail');
        return running?.querySelector('.task-item-title')?.textContent===
            {json.dumps(running_node_name)} &&
          running?.querySelector('.task-item-model')?.textContent==='MiniMax-H3' &&
          /^\\d{{2}}:\\d{{2}}$|^\\d{{2}}-\\d{{2}} \\d{{2}}:\\d{{2}}$/.test(time) &&
          label.includes({json.dumps(running_node_name)}) &&
          label.includes('生成中') && label.includes('MiniMax-H3') &&
          runningThumb?.dataset.nodeKind==='video' &&
          Boolean(runningThumb.querySelector('svg')) &&
          recent?.querySelector('.task-item-title')?.textContent===
            {json.dumps(main_node_name)} &&
          recentThumb?.dataset.nodeKind==='image' &&
          Boolean(recentThumb.querySelector('img'));
        """,
        "task rows show node identity, thumbnail and submission time",
    )
    screenshot(automation, window_id, "02-top-hud-task-list-popover.png")

    for task_id, action, label in (
        (seed_local, "withdraw", "local queued withdraw"),
        (seed_cancel, "cancel", "queued cancel"),
        (seed_running, "refresh", "running refresh"),
        (seed_running, "abandon", "running abandon"),
        (seed_uncertain, "refresh", "uncertain refresh"),
        (seed_uncertain, "abandon", "uncertain abandon"),
        (seed_uncertain_no_remote, "abandon", "uncertain no remote abandon"),
    ):
        wait_task_action(automation, task_id, action, label)
    for task_id, action in (
        (seed_local, "cancel"),
        (seed_local, "refresh"),
        (seed_local, "abandon"),
        (seed_cancel, "withdraw"),
        (seed_cancel, "refresh"),
        (seed_cancel, "abandon"),
        (seed_running, "cancel"),
        (seed_uncertain, "cancel"),
        (seed_uncertain_no_remote, "refresh"),
    ):
        wait_task_action_absent(
            automation, task_id, action, f"{task_id} {action} hidden"
        )

    ui.click(automation, f"[data-testid=task-item-{seed_running}] .task-item-main")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=task-list-popover]')",
        "task list close on node focus",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-id=\"{running_seed_node}\"]').classList.contains('selected')",
        "task node selected",
    )
    harness.wait_for(
        automation,
        f"return document.activeElement===document.querySelector("
        f"'[data-id=\"{running_seed_node}\"] .node-main-card')",
        "task node DOM focus",
    )
    assert not automation.eval(
        "return !!document.querySelector("
        "'[data-testid=node-configuration-dock]')"
    )
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{running_seed_node}"]');
        const canvas=document.querySelector('.ticket-canvas');
        if(!node||!canvas)return false;
        const n=node.getBoundingClientRect();
        const c=canvas.getBoundingClientRect();
        return Math.abs((n.left+n.width/2)-(c.left+c.width/2))<3 &&
          Math.abs((n.top+n.height/2)-(c.top+c.height/2))<3
        """,
        "task node camera focus",
    )

    open_task_list(automation)
    ui.click(automation, f"[data-testid=task-action-withdraw-{seed_local}]")
    wait_task_id(
        automation,
        seed_local,
        lambda task: task["status"] == "cancelled",
        "withdraw local queued",
    )
    ui.click(automation, f"[data-testid=task-action-cancel-{seed_cancel}]")
    wait_task_id(
        automation,
        seed_cancel,
        lambda task: task["status"] == "cancelled",
        "cancel remote queued",
    )
    assert fake.cancel_hits["remote-seed-cancel"] == 1
    ui.click(automation, f"[data-testid=task-action-refresh-{seed_running}]")
    wait_task_id(
        automation,
        seed_running,
        lambda task: task["status"] == "running" and task["progress"] >= 0.6,
        "refresh running task",
    )
    open_abandon_dialog(
        automation,
        seed_running,
        "视频节点 · MiniMax-H3",
        "生成中",
        True,
        "running task abandon dialog",
    )
    running_before_dialog_query = wait_task_id(
        automation,
        seed_running,
        lambda task: task["status"] == "running",
        "running task remains active before query",
    )
    with fake.lock:
        running_status_hits = fake.status_hits["remote-seed-running"]
    ui.click(automation, "[data-testid=task-abandon-refresh]")
    harness.wait_for(
        automation,
        "const dialog=document.querySelector("
        "'[data-testid=task-abandon-dialog]');"
        "return !!dialog && dialog.querySelector("
        "'[data-testid=task-abandon-status]')"
        ".textContent.includes('已重新查询')",
        "abandon dialog query result",
    )
    with fake.lock:
        assert fake.status_hits["remote-seed-running"] > running_status_hits
    queried_running = wait_task_id(
        automation,
        seed_running,
        lambda task: task["status"] == "running"
        and task["progress"] >= running_before_dialog_query["progress"],
        "running task updated by dialog query",
    )
    assert queried_running["status"] != "abandoned"
    ui.click_text(
        automation,
        "[data-testid=task-abandon-dialog] button",
        "返回",
    )
    wait_abandon_dialog_closed(automation, "abandon dialog canceled")
    wait_task_id(
        automation,
        seed_running,
        lambda task: task["status"] == "running",
        "running task unchanged after canceled confirmation",
    )

    open_abandon_dialog(
        automation,
        seed_running,
        "视频节点 · MiniMax-H3",
        "生成中",
        True,
        "reopened running abandon dialog",
    )
    wait_task_id(
        automation,
        seed_running,
        lambda task: task["status"] == "running",
        "running task active until confirmation",
    )
    ui.click(automation, "[data-testid=task-abandon-confirm]")
    wait_task_id(
        automation,
        seed_running,
        lambda task: task["status"] == "abandoned",
        "abandon running task",
    )
    wait_abandon_dialog_closed(
        automation,
        "running abandon dialog closes after confirmation",
    )

    open_abandon_dialog(
        automation,
        seed_uncertain,
        "图片节点 · image-01",
        "待确认",
        True,
        "uncertain task abandon dialog",
    )
    wait_task_id(
        automation,
        seed_uncertain,
        lambda task: task["status"] == "uncertain",
        "uncertain task active until confirmation",
    )
    ui.click(automation, "[data-testid=task-abandon-confirm]")
    wait_task_id(
        automation,
        seed_uncertain,
        lambda task: task["status"] == "abandoned",
        "abandon uncertain task",
    )
    wait_abandon_dialog_closed(
        automation,
        "uncertain abandon dialog closes after confirmation",
    )

    open_abandon_dialog(
        automation,
        seed_uncertain_no_remote,
        "图片节点 · image-01",
        "待确认",
        False,
        "uncertain task without remote id abandon dialog",
    )
    wait_task_id(
        automation,
        seed_uncertain_no_remote,
        lambda task: task["status"] == "uncertain",
        "uncertain task without remote id active until confirmation",
    )
    ui.click(automation, "[data-testid=task-abandon-confirm]")
    wait_task_id(
        automation,
        seed_uncertain_no_remote,
        lambda task: task["status"] == "abandoned",
        "abandon uncertain task without remote id",
    )
    wait_abandon_dialog_closed(
        automation,
        "uncertain abandon dialog without remote id closes",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=task-summary-idle]')",
        "task summary idle after actions",
    )
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=task-dismiss-{seed_local}]')",
        "single terminal task dismiss",
    )
    ui.click(automation, f"[data-testid=task-dismiss-{seed_local}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=task-item-{seed_local}]')",
        "dismissed task hidden",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=task-clear-all-finished]')",
        "clear all finished tasks",
    )
    ui.click(automation, "[data-testid=task-clear-all-finished]")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.task-item').length===0 && "
        "!!document.querySelector('[data-testid=task-list-empty]')",
        "cleared terminal tasks",
    )
    close_task_list(automation)

    focus_node_via_terminal_task(
        automation,
        pid,
        project_id,
        restart_ok_node,
        provider_id,
        "e2e-focus-restart-ok",
        60,
    )
    configure_submit(automation, restart_ok_node, "重启接回")
    restart_ok = wait_task(
        automation,
        project_id,
        lambda task: task["node_id"] == restart_ok_node
        and task["status"] == "queued"
        and task["remote_task_id"],
        "restart recovery task",
    )
    ui.close_config(automation)
    focus_node_via_terminal_task(
        automation,
        pid,
        project_id,
        restart_expired_node,
        provider_id,
        "e2e-focus-restart-expired",
        70,
    )
    configure_submit(automation, restart_expired_node, "重启过期")
    restart_expired = wait_task(
        automation,
        project_id,
        lambda task: task["node_id"] == restart_expired_node
        and task["status"] == "queued"
        and task["remote_task_id"],
        "expired restart task",
    )
    ui.close_config(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true")
    automation.menu("文件", "退出 Kurobako")
    return {
        "project": project_id,
        "provider": provider_id,
        "restart_ok_task": restart_ok["id"],
        "restart_ok_node": restart_ok_node,
        "restart_ok_remote": restart_ok["remote_task_id"],
        "restart_expired_task": restart_expired["id"],
        "restart_expired_node": restart_expired_node,
        "restart_expired_remote": restart_expired["remote_task_id"],
    }


def second_flow(automation, window_id, pid, state, fake):
    project_id = state["project"]
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=project-card-{project_id}]')",
        "restart project card",
    )
    automation.eval(
        f"document.querySelector("
        f"'[data-testid=open-project-{project_id}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.ticket-canvas')",
        "restart workspace",
    )
    recovered = wait_task_id(
        automation,
        state["restart_ok_task"],
        lambda task: task["status"] == "succeeded",
        "restart recovered task",
        timeout=25,
    )
    assert recovered["remote_task_id"] == state["restart_ok_remote"]
    assert recovered["output_asset_id"]
    assert fake.submit_counts["重启接回"] == 1
    assert fake.status_hits[state["restart_ok_remote"]] > 0
    assert fake.download_hits[state["restart_ok_remote"]] > 0
    wait_node_unlocked(automation, state["restart_ok_node"])
    assert ui.get_node(automation, state["restart_ok_node"])[
        "current_asset_id"
    ] == recovered["output_asset_id"]

    expired = wait_task_id(
        automation,
        state["restart_expired_task"],
        lambda task: task["status"] == "failed",
        "restart expired task",
        timeout=25,
    )
    assert "远端任务已过期或不存在" in expired["error_message"]
    wait_node_unlocked(automation, state["restart_expired_node"])
    retained = ui.get_draft(automation, state["restart_expired_node"])
    assert retained["prompt"] == "重启过期", retained
    ui.open_config(automation, state["restart_expired_node"])
    harness.wait_for(
        automation,
        "const feedback=document.querySelector("
        f"'[data-testid=task-failure-guidance-"
        f"{state['restart_expired_task']}]');"
        "return feedback&&feedback.textContent.includes("
        "'远端任务已过期或不存在')",
        "expired task feedback",
    )
    assert automation.eval(
        "const input=document.querySelector("
        "'.configuration-prompt-input');"
        "return input?.editor?.getText()??''"
    ) == "重启过期"
    ui.click(automation, "[aria-label=生成]")
    retried = wait_task(
        automation,
        project_id,
        lambda task: task["node_id"] == state["restart_expired_node"]
        and task["id"] != state["restart_expired_task"]
        and task["status"] == "succeeded",
        "expired task resubmit",
        timeout=20,
    )
    assert fake.submit_counts["重启过期"] == 2
    assert retried["output_asset_id"]
    wait_node_unlocked(automation, state["restart_expired_node"])
    assert ui.get_node(automation, state["restart_expired_node"])[
        "current_asset_id"
    ] == retried["output_asset_id"]
    screenshot(automation, window_id, "04-restart-recovery-completed.png")
    ui.close_config(automation)

    current = tasks(automation, project_id)
    local_active = [
        task for task in current if task["status"] in ACTIVE_STATUSES
    ]
    assert not local_active, local_active

    uncertain_node = ui.add_node(automation, "image")
    uncertain_id = "e2e-task-uncertain-only"
    seed_task(
        pid,
        project_id,
        uncertain_node,
        "image",
        state["provider"],
        uncertain_id,
        "uncertain",
        error_message="提交期间应用中断，远端状态待确认",
        offset=100,
    )
    open_task_list(automation)
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=task-item-{uncertain_id}]')",
        "uncertain only task item",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=task-summary-active]')",
        "uncertain task summary",
    )
    close_task_list(automation)
    current = tasks(automation, project_id)
    assert not any(
        task["status"] in ACTIVE_STATUSES for task in current
    ), current
    assert any(task["status"] == "uncertain" for task in current)
    automation.eval(
        """
        window.__kurobakoQuitPromptCalls=0;
        window.__kurobakoE2EConfirmQuit=()=>{
          window.__kurobakoQuitPromptCalls+=1;
          return false;
        };
        return true
        """
    )
    automation.menu("文件", "退出 Kurobako")
    return None


def main():
    parser = argparse.ArgumentParser(
        description="Run the Ticket 05 desktop acceptance flow"
    )
    parser.add_argument(
        "app",
        nargs="?",
        help="path to an existing debug build with embedded frontend assets",
    )
    parser.add_argument(
        "--headed",
        action="store_true",
        help="run on the active desktop display",
    )
    args = parser.parse_args()
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)

    with harness.short_temp_dir("kb-t05-") as temp:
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
        fake = FakeProvider(media.make_png(32, 18, (118, 162, 143)))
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
                                automation,
                                window_id,
                                pid,
                                fake,
                            ),
                        )
                        fake.complete(state["restart_ok_remote"])
                        fake.expire(state["restart_expired_remote"])
                        harness.launch_and_run(
                            app,
                            env,
                            socket_path,
                            temp_path / "second.log",
                            lambda automation, window_id, pid: second_flow(
                                automation,
                                window_id,
                                pid,
                                state,
                                fake,
                            ),
                        )
        finally:
            fake.shutdown()
            fake.server_close()

    for path in SCREENSHOTS:
        print(f"screenshot: {path.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
