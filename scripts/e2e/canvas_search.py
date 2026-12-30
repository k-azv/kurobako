"""真实桌面可信键盘验证画布节点搜索：Ctrl+F 不被拦截、定位节点、命中校验与 Esc 焦点归还"""

from __future__ import annotations

import json
import time

from .dom import (
    add_node,
    click,
    close_config,
    exists,
    flush_pending,
    mygo_call,
    node_context,
    wait_selector,
)
from .harness import Automation, wait_for
from .remote_desktop import (
    KEY_A,
    KEY_ESC,
    KEY_F,
    KEY_O,
    KEY_R,
    KEY_U,
    RemoteDesktopSession,
)


def _rename_node_for_search(automation: Automation, nid: str, name: str) -> None:
    node_context(automation, nid, "node-context-rename")
    selector = f"[data-testid=node-name-input-floating-{nid}]"
    wait_selector(automation, selector, f"search node rename input {nid}")
    automation.eval(
        f"const i=document.querySelector({json.dumps(selector)});i.focus();"
        f"Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,{json.dumps(name)});"
        f"i.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:{json.dumps(name)}}}));"
        "i.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
        "i.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:"
        + json.dumps(name)
        + "}));"
        "i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true,cancelable:true}));return true;"
    )
    wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(nid)});return n.name==={json.dumps(name)};",
        f"search node stored name {name}",
    )
    wait_selector(automation, selector, f"search node rename input closed {nid}", absent=True)


def verify_canvas_search(
    automation: Automation,
    env: dict[str, str],
    project: str,
) -> None:
    if exists(automation, "[data-testid=node-configuration-dock]"):
        close_config(automation)
    click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "zoom 100% for canvas search setup",
    )
    flush_pending(automation)

    # 先创建右侧节点再创建左侧节点，校验首定位按空间顺序选出左上命中
    right_node = add_node(automation, "image")
    _rename_node_for_search(automation, right_node, "Aurora Shot 2")
    left_node = add_node(automation, "image")
    _rename_node_for_search(automation, left_node, "Aurora Shot 1")
    mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": left_node, "x": 180, "y": 140, "z_index": 30},
            {"id": right_node, "x": 620, "y": 148, "z_index": 31},
        ],
    )
    flush_pending(automation)
    for nid, (pos_x, pos_y) in ((left_node, (180, 140)), (right_node, (620, 148))):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{nid}\"]')).transform);"
            f"return Math.abs(m.m41-{pos_x})<0.5&&Math.abs(m.m42-{pos_y})<0.5;",
            f"search node layout {nid}",
        )

    trigger_hit = automation.eval(
        "const t=document.querySelector('[data-testid=canvas-search-trigger]');"
        "if(!t)return false;const r=t.getBoundingClientRect();"
        "const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);"
        "return Boolean(h&&(h===t||t.contains(h)));"
    )
    assert trigger_hit, "canvas search trigger obscured"

    with RemoteDesktopSession(env) as rd:
        for _ in range(3):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.2)
        assert automation.eval("return document.hasFocus();"), "window did not gain keyboard focus"
        automation.eval(
            "const canvas=document.querySelector('.ticket-canvas');canvas.focus();"
            "window.__searchKeyProbe=[];"
            "const probe=e=>{if(e.key.toLowerCase()==='f')"
            "window.__searchKeyProbe.push({key:e.key,ctrl:e.ctrlKey,trusted:e.isTrusted,prevented:e.defaultPrevented});};"
            "window.addEventListener('keydown',probe,true);"
            "window.__searchProbeOff=()=>window.removeEventListener('keydown',probe,true);"
            "return true;"
        )
        rd.press_keycode(KEY_F, ctrl=True)
        wait_selector(automation, "[data-testid=canvas-search-bar]", "canvas search bar open", visible=True)
        wait_for(
            automation,
            "return document.activeElement===document.querySelector('[data-testid=canvas-search-input]');",
            "search input focused by Ctrl+F",
        )
        probe = automation.eval(
            "window.__searchProbeOff?.();const entries=window.__searchKeyProbe;"
            "delete window.__searchProbeOff;delete window.__searchKeyProbe;return entries;"
        )
        assert any(
            entry["key"].lower() == "f" and entry["ctrl"] and entry["trusted"] and entry["prevented"]
            for entry in probe
        ), probe

        query_keycodes = {"a": KEY_A, "o": KEY_O, "r": KEY_R, "u": KEY_U}
        for char in "aurora":
            rd.press_keycode(query_keycodes[char], hold_s=0.015)
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 2';",
            "search match count 1 / 2",
        )
        wait_for(
            automation,
            f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
            f"n=document.querySelector('[data-id=\"{left_node}\"]').getBoundingClientRect();"
            "return Math.abs((n.left+n.width/2)-(c.left+c.width/2))<3"
            "&&Math.abs((n.top+n.height/2)-(c.top+c.height/2))<3;",
            "first matching node centered in canvas",
        )
        assert automation.eval(
            "return [...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        ) == [left_node]
        assert not exists(automation, "[data-testid=node-configuration-dock]")

        rd.press_keycode(KEY_ESC)
        wait_selector(automation, "[data-testid=canvas-search-bar]", "search bar closed by Escape", absent=True)
        wait_for(
            automation,
            f"return document.activeElement?.matches('[data-id=\"{left_node}\"] [data-canvas-main-card]');",
            "Escape focus handoff to located node card",
        )
