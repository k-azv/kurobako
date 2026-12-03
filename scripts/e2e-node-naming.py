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

import e2e_harness as support


MEDIA_DIR = Path(tempfile.mkdtemp(prefix="kurobako-node-naming-"))
atexit.register(shutil.rmtree, MEDIA_DIR, ignore_errors=True)
SCREENSHOT = support.default_screenshot("node-naming")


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


def click(automation, selector, *, detail=1):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        element.dispatchEvent(new MouseEvent('click',{{
          bubbles:true,cancelable:true,view:window,button:0,
          clientX:bounds.left+bounds.width/2,
          clientY:bounds.top+bounds.height/2,
          detail:{detail},
        }}));
        return true;
        """
    )


def real_click(automation, selector):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const centerX=bounds.left+bounds.width/2,centerY=bounds.top+bounds.height/2;
        const target=document.elementFromPoint(centerX,centerY);
        if(!target||!target.closest({json.dumps(selector)}))throw new Error('click target obscured');
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:centerX,clientY:centerY}};
        target.dispatchEvent(new PointerEvent('pointerdown',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
        target.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1}}));
        target.dispatchEvent(new PointerEvent('pointerup',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true}}));
        target.dispatchEvent(new MouseEvent('mouseup',base));
        target.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )


def add_node(automation, kind):
    click(automation, "[data-testid=toolbar-add]")
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=add-{kind}]')",
        f"{kind} create menu",
    )
    click(automation, f"[data-testid=add-{kind}]")


def node_ids(automation):
    return automation.eval(
        "return [...document.querySelectorAll('.react-flow__node')].map(element=>element.dataset.id)"
    )


def get_node(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})"
    )


def install_native_responses(automation, responses):
    automation.eval(
        f"""
        (() => {{
          const handler = window.webkit.messageHandlers.mygo;
          if (!window.__nodeNamingNative) {{
            const original = handler.postMessage.bind(handler);
            window.__nodeNamingNative = {{ original, responses: {{}} }};
            handler.postMessage = (message) => {{
              const payload = JSON.parse(message.slice(message.indexOf('{{')));
              if (Object.prototype.hasOwnProperty.call(window.__nodeNamingNative.responses, payload.m)) {{
                window.__mygo.receive([{{
                  t: "reply",
                  k: payload.k,
                  id: payload.id,
                  ok: true,
                  v: window.__nodeNamingNative.responses[payload.m],
                }}]);
                return;
              }}
              return original(message);
            }};
          }}
          Object.assign(window.__nodeNamingNative.responses, {json.dumps(responses)});
          return true;
        }})()
        """
    )


def open_node_menu(automation, selector, test_id):
    automation.eval(
        f"""
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing context target');
        const bounds=target.getBoundingClientRect();
        target.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,
          clientX:bounds.left+bounds.width/2,
          clientY:bounds.top+bounds.height/2,
        }}));
        return true;
        """
    )
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid={test_id}]')",
        test_id,
    )
    click(automation, f"[data-testid={test_id}]")


def set_name(automation, surface, node_id, value, key="Enter"):
    input_selector = f"[data-testid=node-name-input-{surface}-{node_id}]"
    support.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(input_selector)})",
        f"{surface} node name input",
    )
    automation.eval(
        f"""
        const input=document.querySelector({json.dumps(input_selector)});
        input.focus();
        const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
        setter.call(input,{json.dumps(value)});
        input.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:{json.dumps(value)}}}));
        input.dispatchEvent(new CompositionEvent('compositionstart',{{bubbles:true}}));
        input.dispatchEvent(new CompositionEvent('compositionend',{{bubbles:true,data:{json.dumps(value)}}}));
        input.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},code:{json.dumps(key)},keyCode:{13 if key == "Enter" else 27},
          bubbles:true,cancelable:true,
        }}));
        return true;
        """
    )


def wait_name(automation, node_id, name, auto):
    support.wait_for(
        automation,
        f"""
        const node=await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)});
        return node.name==={json.dumps(name)} && node.name_is_auto==={str(auto).lower()};
        """,
        f"stored node name {name}",
    )
    support.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-testid=node-name-label-floating-{node_id}]')?.textContent"
        f"==={json.dumps(name)}",
        f"rendered node name {name}",
    )


def flow(automation, window, _pid, screenshot):
    global SCREENSHOT
    SCREENSHOT = Path(screenshot)
    project = support.create_project(automation, f"节点命名 {time.strftime('%H%M%S')}")

    add_node(automation, "image")
    support.wait_for(
        automation, "return document.querySelectorAll('.react-flow__node').length===1", "first node"
    )
    first = node_ids(automation)[0]
    wait_name(automation, first, "图片 1", True)

    add_node(automation, "image")
    support.wait_for(
        automation, "return document.querySelectorAll('.react-flow__node').length===2", "second node"
    )
    second = node_ids(automation)[1]
    wait_name(automation, second, "图片 2", True)

    label_metrics = automation.eval(
        f"""
        const label=document.querySelector('[data-testid=node-name-label-floating-{first}]');
        const card=document.querySelector('[data-id="{first}"] .node-main-card');
        const labelRect=label.getBoundingClientRect();
        const cardRect=card.getBoundingClientRect();
        const style=getComputedStyle(label);
        return {{
          fontSize:style.fontSize,
          opacity:Number(style.opacity),
          title:label.title,
          gap:cardRect.top-labelRect.bottom,
          cardHeight:cardRect.height,
        }};
        """
    )
    assert label_metrics["fontSize"] == "11px", label_metrics
    assert abs(label_metrics["opacity"] - 0.72) < 0.02, label_metrics
    assert label_metrics["title"] == "图片 1", label_metrics
    assert abs(label_metrics["gap"] - 6) < 1, label_metrics
    assert abs(label_metrics["cardHeight"] - 126) < 2, label_metrics

    source = MEDIA_DIR / "镜头原稿.png"
    source.write_bytes(make_png(7, 4, (58, 86, 116)))
    install_native_responses(
        automation,
        {
            "MediaFiles.ChooseImage": str(source),
            "MediaFiles.ChooseMedia": str(source),
        },
    )
    open_node_menu(
        automation,
        f'[data-id="{first}"] .node-main-card',
        "node-context-import",
    )
    wait_name(automation, first, "镜头原稿", True)
    support.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(first)})).media?.width===7",
        "first node imported media",
    )

    automation.eval(
        f"""
        const label=document.querySelector('[data-testid=node-name-label-floating-{first}]');
        const bounds=label.getBoundingClientRect();
        label.dispatchEvent(new MouseEvent('dblclick',{{
          bubbles:true,cancelable:true,view:window,detail:2,
          clientX:bounds.left+bounds.width/2,clientY:bounds.top+bounds.height/2,
        }}));
        return true;
        """
    )
    set_name(automation, "floating", first, "雨夜街道")
    wait_name(automation, first, "雨夜街道", False)

    real_click(automation, f'[data-id="{second}"] .node-main-card')
    support.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')"
        f"?.dataset.nodeId==={json.dumps(second)}",
        "configuration dock",
    )
    click(automation, f"[data-testid=node-name-label-dock-{second}]")
    support.wait_for(
        automation,
        f"return document.activeElement===document.querySelector("
        f"'[data-testid=node-name-input-dock-{second}]')",
        "dock name focus",
    )
    set_name(automation, "dock", second, "厨房镜头")
    wait_name(automation, second, "厨房镜头", False)
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]')"
        ".dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));"
        "return true"
    )
    support.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration close",
    )

    open_node_menu(
        automation,
        f'[data-id="{second}"] .node-main-card',
        "node-context-rename",
    )
    support.wait_for(
        automation,
        f"return document.activeElement===document.querySelector("
        f"'[data-testid=node-name-input-floating-{second}]')",
        "context rename focus",
    )
    set_name(automation, "floating", second, "不应保存", key="Escape")
    support.wait_for(
        automation,
        f"return !document.querySelector('[data-testid=node-name-input-floating-{second}]')",
        "rename cancel",
    )
    support.wait_for(
        automation,
        f"return document.activeElement===document.querySelector("
        f"'[data-testid=node-name-label-floating-{second}]')",
        "rename cancel focus",
    )
    wait_name(automation, second, "厨房镜头", False)

    open_node_menu(
        automation,
        f'[data-id="{second}"] .node-main-card',
        "node-context-rename",
    )
    set_name(automation, "floating", second, "第二镜头")
    wait_name(automation, second, "第二镜头", False)

    open_node_menu(
        automation,
        f'[data-id="{first}"] .node-main-card',
        "node-context-save-library",
    )
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=save-library-name]')",
        "save to library dialog",
    )
    default_library_name = automation.eval(
        "return document.querySelector('[data-testid=save-library-name]').value"
    )
    assert default_library_name == "雨夜街道", default_library_name
    click(automation, "[aria-label=关闭保存资源库窗口]")
    support.wait_for(
        automation,
        "return !document.querySelector('[data-testid=save-library-name]')",
        "save to library close",
    )

    automation.eval("await window.kurobakoFlushPending();return true")
    expected = automation.eval(
        f"""
        const canvas=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});
        return canvas.nodes.map(entry=>({{
          id:entry.node.id,name:entry.node.name,auto:entry.node.name_is_auto
        }}));
        """
    )
    support.capture_window(automation, window, SCREENSHOT)
    automation.menu("文件", "退出 Kurobako")
    return project, expected, None


def restart(automation, project, expected, _pending_viewport):
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "project list after restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
    )
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2",
        "restored nodes",
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    actual = automation.eval(
        f"""
        const canvas=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});
        return canvas.nodes.map(entry=>({{
          id:entry.node.id,name:entry.node.name,auto:entry.node.name_is_auto
        }}));
        """
    )
    if actual != expected:
        raise AssertionError((actual, expected))
    for entry in actual:
        support.wait_for(
            automation,
            f"return document.querySelector("
            f"'[data-testid=node-name-label-floating-{entry['id']}]')?.textContent"
            f"==={json.dumps(entry['name'])}",
            f"restored node name {entry['name']}",
        )
    support.capture_window(automation, automation.window, SCREENSHOT)
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(support.main("node-naming", flow, restart))
