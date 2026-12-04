#!/usr/bin/env python3
import atexit
import base64
import json
import shutil
import struct
import tempfile
import time
import zlib
from pathlib import Path

import e2e_harness as harness

MEDIA_DIR = Path(tempfile.mkdtemp(prefix="kurobako-empty-canvas-"))
atexit.register(shutil.rmtree, MEDIA_DIR, ignore_errors=True)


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


def install_native_responses(automation, responses):
    automation.eval(
        f"""
        (() => {{
          const handler = window.webkit.messageHandlers.mygo;
          if (!window.__ticketEmptyCanvasNative) {{
            const original = handler.postMessage.bind(handler);
            window.__ticketEmptyCanvasNative = {{ original, responses: {{}} }};
            handler.postMessage = (message) => {{
              const payload = JSON.parse(message.slice(message.indexOf('{{')));
              if (Object.prototype.hasOwnProperty.call(
                window.__ticketEmptyCanvasNative.responses,
                payload.m
              )) {{
                window.__mygo.receive([{{
                  t: "reply",
                  k: payload.k,
                  id: payload.id,
                  ok: true,
                  v: window.__ticketEmptyCanvasNative.responses[payload.m],
                }}]);
                return;
              }}
              return original(message);
            }};
          }}
          Object.assign(window.__ticketEmptyCanvasNative.responses, {json.dumps(responses)});
          return true;
        }})()
        """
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


def card_names(automation):
    return automation.eval(
        """
        return [...document.querySelectorAll(
          '.project-grid .project-card .project-card-title'
        )].map((element) => element.textContent.trim())
        """
    )


def wait_for_project_list(automation):
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-list]')",
        "project list",
    )


def wait_for_guide(automation):
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=empty-canvas-guide]')",
        "empty canvas guide",
    )


def wait_for_workspace(automation):
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=workspace]')",
        "workspace",
    )


def wait_for_node(automation):
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===1",
        "canvas node",
    )


def return_to_projects(automation):
    click(automation, "[data-testid=back-to-projects]")
    wait_for_project_list(automation)


def verify_empty_canvas_actions(automation):
    wait_for_guide(automation)
    layout = automation.eval(
        """
        const guide=document.querySelector('[data-testid=empty-canvas-guide]');
        const bounds=guide.getBoundingClientRect();
        const target=document.elementFromPoint(bounds.left+2,bounds.top+2);
        return {
          pointerEvents:getComputedStyle(guide).pointerEvents,
          buttons:guide.querySelectorAll('button').length,
          passThrough:!target?.closest('[data-testid=empty-canvas-guide]'),
        }
        """
    )
    assert layout == {
        "pointerEvents": "none",
        "buttons": 2,
        "passThrough": True,
    }, layout

    sample = MEDIA_DIR / "empty-canvas-import.png"
    sample.write_bytes(make_png(9, 5, (93, 141, 173)))
    install_native_responses(automation, {"MediaFiles.ChooseMedia": str(sample)})
    click(automation, "[data-testid=empty-canvas-import]")
    wait_for_node(automation)
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=empty-canvas-guide]')",
        "guide close after import",
    )
    harness.wait_for(
        automation,
        """
        return document.activeElement?.matches(
          '[data-canvas-main-card], .ticket-canvas'
        ) || false
        """,
        "focus handoff after import",
    )

    automation.eval(
        """
        const node=document.querySelector('.react-flow__node .node-main-card');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu',{
          bubbles:true,cancelable:true,view:window,button:2,
          clientX:bounds.left+bounds.width/2,
          clientY:bounds.top+bounds.height/2,
        }));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-context-delete]')",
        "node delete action",
    )
    click(automation, "[data-testid=node-context-delete]")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===0",
        "last node deletion",
    )
    wait_for_guide(automation)

    automation.eval(
        """
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{
          key:'z',code:'KeyZ',ctrlKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    wait_for_node(automation)
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=empty-canvas-guide]')",
        "guide close after undo",
    )
    return_to_projects(automation)


def run_flow(automation, _window, _pid, screenshot: Path):
    stamp = time.strftime("%H%M%S")
    alpha = f"Alpha 分镜 {stamp}"
    beta = f"Beta 站台 {stamp}"
    persistent = f"Persist-{stamp} 新镜头"

    harness.create_project(automation, alpha)
    wait_for_workspace(automation)
    verify_empty_canvas_actions(automation)

    harness.create_project(automation, beta)
    wait_for_workspace(automation)
    return_to_projects(automation)
    assert sorted(card_names(automation)) == sorted([alpha, beta]), card_names(automation)

    harness.set_input(automation, "project-search-input", "alpha")
    harness.wait_for(
        automation,
        f"return [...document.querySelectorAll('.project-card-title')]"
        f".map((element)=>element.textContent.trim()).join('|')==={json.dumps(alpha)}",
        "case-insensitive project search",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-search-clear]')",
        "project search clear",
    )
    click(automation, "[data-testid=project-search-clear]")
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.project-grid .project-card').length===2",
        "project search clear result",
    )

    harness.set_input(automation, "project-search-input", f"missing-{stamp}")
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=project-filter-empty]')"
        "?.textContent.includes('没有匹配的项目') || false",
        "project filter empty state",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=project-filter-empty]')"
        "?.textContent.includes('清空搜索') || false",
        "project filter clear action",
    )
    click(automation, "[data-testid=project-filter-empty] button")
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.project-grid .project-card').length===2",
        "project filter clear action result",
    )

    search_term = f"persist-{stamp}"
    harness.set_input(automation, "project-search-input", search_term)
    harness.create_project(automation, persistent)
    wait_for_workspace(automation)
    wait_for_guide(automation)

    click(automation, "[data-testid=empty-canvas-add]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=add-image]')",
        "empty canvas node menu",
    )
    click(automation, "[data-testid=add-image]")
    wait_for_node(automation)
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=empty-canvas-guide]')",
        "guide close after node creation",
    )
    harness.wait_for(
        automation,
        """
        return document.activeElement?.matches(
          '[data-canvas-main-card], .ticket-canvas'
        ) || false
        """,
        "focus handoff after node creation",
    )

    return_to_projects(automation)
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-testid=project-search-input]')"
        f"?.value==={json.dumps(search_term)}",
        "project search persistence",
    )
    harness.wait_for(
        automation,
        f"return [...document.querySelectorAll('.project-card-title')]"
        f".some((element)=>element.textContent.trim()==={json.dumps(persistent)})",
        "new project remains in filtered list",
    )

    persist_id = automation.eval(
        f"""
        const card=[...document.querySelectorAll('.project-card')].find(
          (element)=>element.querySelector('.project-card-title')
            ?.textContent.trim()==={json.dumps(persistent)}
        );
        return card?.dataset.testid?.replace('project-card-','') ?? '';
        """
    )
    assert persist_id, persistent

    renamed = f"Renamed-{stamp} 新镜头"
    click(automation, f"[data-testid=rename-project-{persist_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=rename-project-input-{persist_id}]')",
        "project rename input",
    )
    harness.set_input(automation, f"rename-project-input-{persist_id}", renamed)
    automation.eval(
        f"""
        const input=document.querySelector(
          '[data-testid=rename-project-input-{persist_id}]'
        );
        input.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Enter',code:'Enter',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-filter-empty]')",
        "renamed card exits current search",
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')"
        "==='project-search-input'",
        "rename focus return to search",
    )
    click(automation, "[data-testid=project-filter-empty] button")
    harness.wait_for(
        automation,
        f"return [...document.querySelectorAll('.project-card-title')]"
        f".some((element)=>element.textContent.trim()==={json.dumps(renamed)})",
        "renamed project after clearing search",
    )

    capture = automation.call("capture", {"window": _window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture["png"]))
    automation.menu("文件", "退出 Kurobako")
    return persist_id, renamed, None


def verify_restart(automation, project_id, name, _pending_viewport):
    wait_for_project_list(automation)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-search-input]') && "
        f"!!document.querySelector('[data-testid=project-card-{project_id}]')",
        "restarted project home",
    )
    click(automation, f"[data-testid=open-project-{project_id}]")
    wait_for_workspace(automation)
    wait_for_node(automation)
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=empty-canvas-guide]')",
        "restored non-empty canvas",
    )
    assert automation.eval(
        "return document.querySelector('[data-testid=project-name]').value"
    ) == name
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(
        harness.main("empty-canvas-project-search", run_flow, verify_restart)
    )
