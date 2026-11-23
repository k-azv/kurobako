#!/usr/bin/env python3
import atexit
import base64
import json
from pathlib import Path
import shutil
import struct
import tempfile
import time
import zlib

import e2e_harness as harness

MEDIA_DIR = Path(tempfile.mkdtemp(prefix="kurobako-ticket04-media-"))
atexit.register(shutil.rmtree, MEDIA_DIR, ignore_errors=True)
SCREENSHOT = Path("/tmp/kurobako-ticket04-e2e.png")


def make_png(width: int, height: int, color: tuple[int, int, int]) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
        )

    row = b"\x00" + bytes(color) * width
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(row * height, 9))
        + chunk(b"IEND", b"")
    )


def samples():
    values = {
        "primary": ("primary.png", 7, 3, (213, 103, 72)),
        "replacement": ("replacement.png", 3, 5, (62, 123, 156)),
        "dragged": ("dragged.png", 5, 2, (92, 145, 91)),
        "pasted": ("pasted.png", 4, 4, (168, 116, 63)),
    }
    paths = {}
    for name, (file_name, width, height, color) in values.items():
        path = MEDIA_DIR / file_name
        path.write_bytes(make_png(width, height, color))
        paths[name] = (path, width, height)
    return paths


def install_native_responses(automation, responses):
    automation.eval(
        f"""
        (() => {{
          const handler = window.webkit.messageHandlers.mygo;
          if (!window.__ticket04Native) {{
            const original = handler.postMessage.bind(handler);
            window.__ticket04Native = {{ original, responses: {{}} }};
            handler.postMessage = (message) => {{
              const payload = JSON.parse(message.slice(message.indexOf('{{')));
              if (Object.prototype.hasOwnProperty.call(window.__ticket04Native.responses, payload.m)) {{
                window.__mygo.receive([{{
                  t: "reply",
                  k: payload.k,
                  id: payload.id,
                  ok: true,
                  v: window.__ticket04Native.responses[payload.m],
                }}]);
                return;
              }}
              return original(message);
            }};
          }}
          Object.assign(window.__ticket04Native.responses, {json.dumps(responses)});
          return true;
        }})()
        """
    )


def file_event_script(name: str, width: int, height: int, target: str, paste: bool = False):
    return f"""
    (() => {{
      const bytes = Uint8Array.from(
        atob({json.dumps(base64.b64encode(make_png(width, height, (180, 90, 60))).decode())}),
        (character) => character.charCodeAt(0)
      );
      const file = new File([bytes], {json.dumps(name)}, {{ type: "image/png" }});
      const data = {{ types: ["Files"], files: [file], dropEffect: "copy" }};
      const target = document.querySelector({json.dumps(target)});
      if (!target) throw new Error("missing event target");
      const bounds = target.getBoundingClientRect();
      const event = new Event({json.dumps("paste" if paste else "drop")}, {{
        bubbles: true,
        cancelable: true,
      }});
      Object.defineProperties(event, {{
        clientX: {{ value: bounds.left + bounds.width / 2 }},
        clientY: {{ value: bounds.top + bounds.height / 2 }},
        {"clipboardData" if paste else "dataTransfer"}: {{ value: data }},
      }});
      {"" if paste else "target.focus?.();"}
      target.dispatchEvent(event);
      return true;
    }})()
    """


def node_ids(automation):
    return automation.eval(
        "return [...document.querySelectorAll('.react-flow__node')].map((element) => element.dataset.id)"
    )


def click(automation, selector):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        element.dispatchEvent(new MouseEvent('click',{{
          bubbles:true,cancelable:true,view:window,button:0,detail:1,
          clientX:bounds.left+bounds.width/2,clientY:bounds.top+bounds.height/2,
        }}));
        return true
        """
    )


def add_image_node(automation):
    click(automation, "[data-testid=toolbar-add]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=add-image]')",
        "create menu",
    )
    click(automation, "[data-testid=add-image]")


def node_context(automation, node_id, test_id):
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid={test_id}]')",
        "node context menu",
    )
    click(automation, f"[data-testid={test_id}]")


def wait_image(automation, node_id: str, width: int, height: int):
    harness.wait_for(
        automation,
        f"""
        const node = document.querySelector('[data-id="{node_id}"]');
        const preview = node?.querySelector('.image-preview');
        const image = preview?.querySelector('img');
        return !!image &&
          image.complete &&
          image.naturalWidth === {width} &&
          image.naturalHeight === {height} &&
          preview.dataset.mediaWidth === "{width}" &&
          preview.dataset.mediaHeight === "{height}" &&
          image.src.startsWith("http://127.0.0.1:");
        """,
        f"image {node_id}",
    )
    layout = automation.eval(
        f"""
        const node = document.querySelector('[data-id="{node_id}"]');
        const preview = node.querySelector('.image-preview');
        const image = preview.querySelector('img');
        const bounds = preview.getBoundingClientRect();
        const url = new URL(image.src);
        return {{
          natural: image.naturalWidth / image.naturalHeight,
          layout: bounds.width / bounds.height,
          width: bounds.width,
          host: url.hostname,
          token: url.searchParams.get("token"),
          complete: image.complete,
        }};
        """
    )
    assert layout["host"] == "127.0.0.1", layout
    assert layout["token"], layout
    assert layout["complete"], layout
    assert abs(layout["width"] - 224) < 0.5, layout
    assert abs(layout["natural"] - layout["layout"]) < 0.02, layout
    assert abs(layout["natural"] - width / height) < 0.001, layout


def set_deselected(automation):
    automation.eval(
        """
        const pane = document.querySelector('.react-flow__pane');
        const bounds = pane.getBoundingClientRect();
        pane.setPointerCapture = () => {};
        pane.releasePointerCapture = () => {};
        const base = {
          bubbles: true,
          cancelable: true,
          button: 0,
          view: window,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        };
        const x = bounds.left + 12;
        const y = bounds.top + 12;
        pane.dispatchEvent(new PointerEvent('pointerdown', { ...base, clientX: x, clientY: y }));
        pane.dispatchEvent(new PointerEvent('pointerup', { ...base, clientX: x, clientY: y }));
        pane.dispatchEvent(new MouseEvent('click', { ...base, clientX: x, clientY: y }));
        return true;
        """
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node.selected').length === 0",
        "empty canvas selection",
    )


def undo_canvas(automation):
    automation.eval(
        """
        const canvas = document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'z',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }));
        return true;
        """
    )


def read_viewport(automation):
    return automation.eval(
        """
        const workspace=document.querySelector('[data-testid=workspace]');
        return {
          x:Number(workspace.dataset.viewportX),
          y:Number(workspace.dataset.viewportY),
          zoom:Number(workspace.dataset.viewportZoom),
        }
        """
    )


def wait_viewport_stable(automation, label: str):
    deadline = time.time() + 10
    previous = read_viewport(automation)
    stable_since = time.time()
    while time.time() < deadline:
        time.sleep(0.08)
        current = read_viewport(automation)
        if all(
            abs(current[key] - previous[key]) < 0.001
            for key in ("x", "y", "zoom")
        ):
            if time.time() - stable_since >= 0.3:
                return current
        else:
            stable_since = time.time()
        previous = current
    raise AssertionError(f"{label} viewport did not stabilize")


def wait_export(path: Path, expected: bytes):
    deadline = time.time() + 10
    while time.time() < deadline:
        if path.exists() and path.read_bytes() == expected:
            return
        time.sleep(0.05)
    raise AssertionError(f"export did not produce exact bytes at {path}")


def flow(automation, window, _pid, screenshot):
    global SCREENSHOT
    SCREENSHOT = Path(screenshot)
    media = samples()
    primary_path, primary_width, primary_height = media["primary"]
    replacement_path, replacement_width, replacement_height = media["replacement"]
    drag_path, drag_width, drag_height = media["dragged"]
    _, paste_width, paste_height = media["pasted"]

    project = harness.create_project(automation, "Ticket 04")
    add_image_node(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 1",
        "image node",
    )
    image_node = node_ids(automation)[0]

    install_native_responses(
        automation,
        {
            "MediaFiles.ChooseImage": str(primary_path),
            "MediaFiles.ChooseMedia": str(primary_path),
        },
    )
    node_context(automation, image_node, "node-context-import")
    wait_image(automation, image_node, primary_width, primary_height)
    imported = automation.eval(
        f"return await window.mygo.call('Nodes.GetNode', {json.dumps(image_node)})"
    )
    assert imported["current_asset_id"], imported
    assert imported["media"]["name"] == "primary.png", imported
    assert imported["media"]["width"] == primary_width, imported
    assert imported["media"]["height"] == primary_height, imported

    install_native_responses(
        automation,
        {
            "MediaFiles.ChooseImage": str(replacement_path),
            "MediaFiles.ChooseMedia": str(replacement_path),
        },
    )
    node_context(automation, image_node, "node-context-replace")
    wait_image(automation, image_node, replacement_width, replacement_height)
    automation.eval("await window.kurobakoFlushPending();return true")
    undo_canvas(automation)
    wait_image(automation, image_node, primary_width, primary_height)

    assets_before_rejected_drop = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    automation.eval(
        file_event_script(
            "dragged.png",
            drag_width,
            drag_height,
            f'[data-id="{image_node}"]',
        )
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.canvas-error')"
        ".textContent.includes('请拖入兼容类型的空节点')",
        "filled node rejects local drop",
    )
    wait_image(automation, image_node, primary_width, primary_height)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 1",
        "rejected drop keeps one node",
    )
    assets_after_rejected_drop = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    assert assets_after_rejected_drop == assets_before_rejected_drop

    add_image_node(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 2",
        "empty image node for local drop",
    )
    empty_drop_node = next(iter(set(node_ids(automation)) - {image_node}))
    automation.eval(
        file_event_script(
            "dragged.png",
            drag_width,
            drag_height,
            f'[data-id="{empty_drop_node}"]',
        )
    )
    wait_image(automation, empty_drop_node, drag_width, drag_height)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 2",
        "empty node local drop",
    )
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 1",
        "empty drop node undo",
    )
    wait_image(automation, image_node, primary_width, primary_height)

    add_image_node(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 2",
        "empty image node for uri-list drop",
    )
    uri_empty_node = next(iter(set(node_ids(automation)) - {image_node}))
    automation.eval(
        f"""
        const target = document.querySelector('[data-id="{uri_empty_node}"]');
        if (!target) throw new Error("missing uri empty target");
        const bounds = target.getBoundingClientRect();
        const data = {{
          types: ["text/uri-list"],
          files: [],
          items: [],
          dropEffect: "copy",
          getData: (type) => (type === "text/uri-list" ? {json.dumps(drag_path.resolve().as_uri())} : ""),
        }};
        const event = new Event("drop", {{ bubbles: true, cancelable: true }});
        Object.defineProperties(event, {{
          clientX: {{ value: bounds.left + bounds.width / 2 }},
          clientY: {{ value: bounds.top + bounds.height / 2 }},
          dataTransfer: {{ value: data }},
        }});
        target.dispatchEvent(event);
        return true;
        """
    )
    wait_image(automation, uri_empty_node, drag_width, drag_height)
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 1",
        "uri-list empty node undo",
    )

    automation.eval(
        f"""
        const target = document.querySelector(".react-flow__pane");
        if (!target) throw new Error("missing pane target");
        const bounds = target.getBoundingClientRect();
        const data = {{
          types: ["text/uri-list"],
          files: [],
          items: [],
          dropEffect: "copy",
          getData: (type) => (type === "text/uri-list" ? {json.dumps(drag_path.resolve().as_uri())} : ""),
        }};
        const event = new Event("drop", {{ bubbles: true, cancelable: true }});
        Object.defineProperties(event, {{
          clientX: {{ value: bounds.left + bounds.width / 2 }},
          clientY: {{ value: bounds.top + bounds.height / 2 }},
          dataTransfer: {{ value: data }},
        }});
        target.dispatchEvent(event);
        return true;
        """
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 2",
        "uri-list pane drop create node",
    )
    uri_created_node = next(iter(set(node_ids(automation)) - {image_node}))
    wait_image(automation, uri_created_node, drag_width, drag_height)
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 1",
        "uri-list pane drop undo",
    )

    click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=workspace]')"
        ".dataset.viewportZoom)-1)<0.01",
        "placement zoom reset",
    )
    base_viewport = wait_viewport_stable(automation, "placement base viewport")
    harness.pan_canvas(automation, 600, 250)
    harness.pan_canvas(automation, 600, 250)
    harness.wait_for(
        automation,
        "const workspace=document.querySelector('[data-testid=workspace]');"
        f"return Number(workspace.dataset.viewportX)-{base_viewport['x']}>800",
        "placement viewport pan",
    )
    click(automation, "[data-testid=zoom-out]")
    harness.wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=workspace]')"
        ".dataset.viewportZoom)<0.9",
        "placement viewport zoom",
    )
    placement_viewport = wait_viewport_stable(automation, "placement viewport")
    pane = automation.eval(
        "const rect=document.querySelector('.ticket-canvas').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top,width:rect.width,height:rect.height}"
    )
    center_x = pane["left"] + pane["width"] / 2
    center_y = pane["top"] + pane["height"] / 2
    expected_center_x = (
        center_x - pane["left"] - placement_viewport["x"]
    ) / placement_viewport["zoom"]
    expected_center_y = (
        center_y - pane["top"] - placement_viewport["y"]
    ) / placement_viewport["zoom"]
    default_slot_x = 260
    default_slot_y = 0
    node_screen_width = 224 * placement_viewport["zoom"]
    node_screen_height = 126 * placement_viewport["zoom"]
    minimum_screen_x = pane["left"] + 16
    maximum_screen_x = max(
        minimum_screen_x,
        pane["left"] + pane["width"] - 16 - node_screen_width,
    )
    minimum_screen_y = pane["top"] + 16
    maximum_screen_y = max(
        minimum_screen_y,
        pane["top"] + pane["height"] - 16 - node_screen_height,
    )
    target_screen_x = min(
        max(
            center_x + default_slot_x - node_screen_width / 2,
            minimum_screen_x,
        ),
        maximum_screen_x,
    )
    target_screen_y = min(
        max(
            center_y + default_slot_y - node_screen_height / 2,
            minimum_screen_y,
        ),
        maximum_screen_y,
    )
    expected_toolbar_x = (
        target_screen_x - pane["left"] - placement_viewport["x"]
    ) / placement_viewport["zoom"]
    expected_toolbar_y = (
        target_screen_y - pane["top"] - placement_viewport["y"]
    ) / placement_viewport["zoom"]

    add_image_node(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2",
        "toolbar node in panned viewport",
    )
    toolbar_node = next(iter(set(node_ids(automation)) - {image_node}))
    toolbar_layout = next(
        entry
        for entry in automation.eval(
            f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).nodes"
        )
        if entry["node"]["id"] == toolbar_node
    )
    assert abs(toolbar_layout["x"] - expected_toolbar_x) < 1, toolbar_layout
    assert abs(toolbar_layout["y"] - expected_toolbar_y) < 1, toolbar_layout
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===1",
        "toolbar placement undo",
    )

    automation.eval(
        file_event_script(
            "viewport-drop.png",
            drag_width,
            drag_height,
            ".react-flow__pane",
        )
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2",
        "file drop in panned viewport",
    )
    viewport_drop_node = next(
        iter(set(node_ids(automation)) - {image_node})
    )
    viewport_drop_layout = next(
        entry
        for entry in automation.eval(
            f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).nodes"
        )
        if entry["node"]["id"] == viewport_drop_node
    )
    assert abs(viewport_drop_layout["x"] - (expected_center_x - 112)) < 1, (
        viewport_drop_layout
    )
    assert abs(viewport_drop_layout["y"] - (expected_center_y - 63)) < 1, (
        viewport_drop_layout
    )
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===1",
        "panned drop undo",
    )
    click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=workspace]')"
        ".dataset.viewportZoom)-1)<0.01",
        "viewport zoom restore",
    )
    wait_viewport_stable(automation, "viewport zoom restore")
    harness.pan_canvas(automation, -600, -250)
    harness.pan_canvas(automation, -600, -250)
    restored_viewport = wait_viewport_stable(automation, "restored viewport")
    assert all(
        abs(restored_viewport[key] - base_viewport[key]) < 0.05
        for key in ("x", "y", "zoom")
    ), restored_viewport
    harness.wait_for(
        automation,
        f"""const rect=document.querySelector('[data-id="{image_node}"]').getBoundingClientRect();
        return rect.left>=0 && rect.top>=0 &&
          rect.right<=innerWidth && rect.bottom<=innerHeight""",
        "image node visible after viewport restore",
    )

    before_drag = set(node_ids(automation))
    automation.eval(
        file_event_script(
            "dragged.png",
            drag_width,
            drag_height,
            ".react-flow__pane",
        )
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 2",
        "drag-created node",
    )
    drag_node = next(iter(set(node_ids(automation)) - before_drag))
    wait_image(automation, drag_node, drag_width, drag_height)

    set_deselected(automation)
    before_paste = set(node_ids(automation))
    automation.eval(
        file_event_script(
            "pasted.png",
            paste_width,
            paste_height,
            ".ticket-canvas",
            paste=True,
        )
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 3",
        "paste-created node",
    )
    paste_node = next(iter(set(node_ids(automation)) - before_paste))
    wait_image(automation, paste_node, paste_width, paste_height)

    export_path = MEDIA_DIR / "exported-primary.png"
    install_native_responses(
        automation,
        {"MediaFiles.ChooseExportPath": str(export_path)},
    )
    node_context(automation, image_node, "node-context-export")
    wait_export(export_path, primary_path.read_bytes())

    automation.eval("await window.kurobakoFlushPending();return true")
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 2",
        "paste creation undo",
    )
    undo_canvas(automation)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 1",
        "drag creation undo",
    )
    wait_image(automation, image_node, primary_width, primary_height)

    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{image_node}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('dblclick',{{
          bubbles:true,cancelable:true,view:window,detail:2,
          clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"""const image=document.querySelector('.media-viewer img');
        return !!image && image.complete && image.naturalWidth==={primary_width}""",
        "double-click media viewer",
    )
    click(automation, ".media-viewer [aria-label=关闭]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[aria-label=媒体查看器]')",
        "media viewer close",
    )

    automation.eval("await window.kurobakoFlushPending();return true")
    snapshot = automation.eval(
        "return await window.mygo.call('Projects.GetCanvas',"
        "document.querySelector('[data-testid=workspace]').dataset.projectId)"
    )
    assert len(snapshot["nodes"]) == 1, snapshot
    assert snapshot["nodes"][0]["node"]["media"]["width"] == primary_width, snapshot
    automation.menu("文件", "退出 Kurobako")
    return project, str(primary_path), f"{primary_width}/{primary_height}"


def verify_restart(automation, project, primary_path, expected_ratio):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "persisted project",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length === 1",
        "restored image node",
    )
    image_node = node_ids(automation)[0]
    width, height = (int(value) for value in expected_ratio.split("/"))
    wait_image(automation, image_node, width, height)
    detail = automation.eval(
        f"return await window.mygo.call('Nodes.GetNode', {json.dumps(image_node)})"
    )
    assert Path(primary_path).name == detail["media"]["name"], detail
    assert detail["media"]["width"] == width and detail["media"]["height"] == height, detail

    reopened_export = MEDIA_DIR / "reopened-export.png"
    install_native_responses(
        automation,
        {"MediaFiles.ChooseExportPath": str(reopened_export)},
    )
    node_context(automation, image_node, "node-context-export")
    wait_export(reopened_export, Path(primary_path).read_bytes())

    capture = automation.call("capture", {"window": automation.window})
    SCREENSHOT.parent.mkdir(parents=True, exist_ok=True)
    SCREENSHOT.write_bytes(base64.b64decode(capture["png"]))
    if capture["width"] <= 0 or capture["height"] <= 0:
        raise AssertionError("window capture has no pixels")
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(harness.main("ticket04", flow, verify_restart))
