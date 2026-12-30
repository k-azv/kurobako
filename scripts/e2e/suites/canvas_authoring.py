"""领域套件 2：空画布引导、节点创建/拖拽置顶/命名/IME、Tiptap 编辑、磁吸连线、右键菜单与框选撤销"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Any
from urllib.parse import urlparse

from e2e import undo_flow
from e2e.canvas_connection_feedback import verify_canvas_connection_feedback
from e2e.canvas_connection_visibility import verify_canvas_connection_visibility, verify_canvas_focused_connections
from e2e.canvas_copy_paste import verify_canvas_copy_paste
from e2e.canvas_groups import verify_canvas_groups, verify_canvas_groups_persisted
from e2e.canvas_minimap import verify_canvas_minimap
from e2e.canvas_resize_flow import verify_node_resize, verify_node_resize_persisted
from e2e.canvas_rewire import verify_canvas_rewire
from e2e.canvas_search import verify_canvas_search, verify_canvas_search_short_viewport
from e2e.canvas_wire_create import verify_canvas_wire_create
from e2e.design_sheet_mention import verify_design_sheet_mention
from e2e.prompt_mention_link import verify_prompt_mention_link
from e2e.db import database_path_for_pid, temporary_task_lock
from e2e.canvas_pointer import (marquee_around, verify_aggregate_batch_wiring, verify_canvas_tool_modes, verify_multi_selection_boundaries)
from e2e.dom import (
    add_node, add_node_at, canvas_edges, canvas_key, click, close_config,
    close_library, close_text_editor, connect_nodes, context_menu, create_project,
    deselect_canvas, drag_node, exists, flush_pending, get_node,
    install_native_responses, mygo_call, node_context, node_ids, open_config,
    open_library, open_project, open_text_editor, press_escape, real_click,
    replace_editor_text, select_option, wait_edges_and_refs, wait_node_lock,
    wait_selector,
)
from e2e.harness import (
    CAP_TRUSTED_INPUT, CAP_WAYLAND_CLIPBOARD, Automation, SuiteContext,
    isolated_desktop, launch_and_run, make_app_env, wait_for, wait_until,
)

REQUIRED_CAPABILITIES: tuple[str, ...] = (CAP_TRUSTED_INPUT, CAP_WAYLAND_CLIPBOARD)
from e2e.media_fixtures import write_png
from e2e.remote_desktop import (
    BTN_LEFT, BTN_RIGHT, CLICK_SEQUENCE, RemoteDesktopSession,
    assert_native_popup_dismissed, clear_pointer_log, read_pointer_log,
    trusted_events, wait_pointer_event,
)


def _z_index(automation: Automation, node_id: str) -> int:
    return int(automation.eval(f"return Number(getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).zIndex);"))


def _assert_higher_z(automation: Automation, top_id: str, bottom_id: str) -> None:
    top_z, bottom_z = _z_index(automation, top_id), _z_index(automation, bottom_id)
    assert top_z > bottom_z, f"expected {top_id} z-index ({top_z}) > {bottom_id} ({bottom_z})"


def _arrange_nodes(automation: Automation, project: str, placements: list[tuple[str, float, float, int]]) -> None:
    mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [{"id": nid, "x": x, "y": y, "z_index": z} for nid, x, y, z in placements],
    )
    flush_pending(automation)


def _menu_sequence(automation: Automation, test_id: str) -> list[str]:
    return automation.eval(
        f"return [...document.querySelectorAll('[data-testid={test_id}] [role=menuitem],[data-testid={test_id}] [role=separator]')]"
        ".map(el=>el.getAttribute('role')==='separator'?'separator':el.getAttribute('data-testid'));"
    )


def _wait_menu(automation: Automation, test_id: str, first_item: str | None) -> None:
    cond = (
        f"document.activeElement?.getAttribute('data-testid')==={json.dumps(first_item)}"
        if first_item
        else f"document.activeElement?.getAttribute('data-testid')==={json.dumps(test_id)}"
    )
    wait_for(automation, f"return !!document.querySelector('[data-testid={test_id}]')&&{cond};", f"{test_id} focus")


def _close_menu(automation: Automation, test_id: str) -> None:
    press_escape(automation)
    automation.eval("window.dispatchEvent(new KeyboardEvent('keyup',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true;")
    wait_selector(automation, f"[data-testid={test_id}]", f"{test_id} close", absent=True)


def _drag_node_multistep(automation: Automation, node_id: str, dx: float, dy: float, steps: int = 10) -> None:
    state = automation.eval(
        f"const n=document.querySelector('[data-id=\"{node_id}\"]'),c=n.querySelector('.node-main-card');"
        "if(!c)throw new Error('missing draggable card');const r=c.getBoundingClientRect(),sx=r.left+28,sy=r.top+26,"
        f"hit=document.elementFromPoint(sx,sy);if(!hit||!hit.closest('[data-id=\"{node_id}\"] .node-main-card'))throw new Error('drag target obscured');"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:31,pointerType:'mouse',isPrimary:true};"
        "hit.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1,clientX:sx,clientY:sy}));"
        "hit.dispatchEvent(new MouseEvent('mousedown',{...b,buttons:1,clientX:sx,clientY:sy}));"
        f"window.__kurobakoDrag={{nodeID:{json.dumps(node_id)},startX:sx,startY:sy,endX:sx+{float(dx)},endY:sy+{float(dy)}}};"
        "const positions=[],docks=[];"
        f"for(let s=1;s<={steps};s++){{const prev=n.getBoundingClientRect();"
        f"window.dispatchEvent(new MouseEvent('mousemove',{{...b,buttons:1,clientX:sx+{float(dx)}*s/{steps},clientY:sy+{float(dy)}*s/{steps}}}));"
        "await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));"
        "let cur=n.getBoundingClientRect();const dl=performance.now()+250;"
        "while(s>1&&cur.left===prev.left&&cur.top===prev.top&&performance.now()<dl){await new Promise(res=>requestAnimationFrame(res));cur=n.getBoundingClientRect();}"
        "positions.push({left:cur.left,top:cur.top,width:cur.width,height:cur.height});"
        "const d=document.querySelector('[data-testid=node-configuration-dock]');"
        "docks.push({present:!!d,nodeID:d?.dataset.nodeId??null,suspended:d?.dataset.suspended??null,visibility:d?getComputedStyle(d).visibility:null});}"
        "return {positions,docks,start:{left:r.left,top:r.top}};"
    )
    for dock in state["docks"]:
        assert dock["present"] and dock["nodeID"] == node_id and dock["suspended"] == "true" and dock["visibility"] == "hidden", state
    positions, start = state["positions"], state["start"]
    assert len(positions) == steps
    final = positions[-1]
    assert abs(final["left"] - (start["left"] + dx)) < 24 and abs(final["top"] - (start["top"] + dy)) < 24, state
    for prev, cur in zip(positions, positions[1:]):
        for delta, step_delta in ((dx, cur["left"] - prev["left"]), (dy, cur["top"] - prev["top"])):
            if abs(delta) > 0.01:
                assert step_delta * (1 if delta > 0 else -1) >= -0.5 and abs(step_delta) <= abs(delta) / steps + 24, (prev, cur)

    released = automation.eval(
        f"const st=window.__kurobakoDrag,n=document.querySelector('[data-id=\"{node_id}\"]');"
        f"if(!st||st.nodeID!=={json.dumps(node_id)}||!n)throw new Error('missing drag state');"
        "const before=n.getBoundingClientRect(),b={bubbles:true,cancelable:true,view:window,button:0,pointerId:31,pointerType:'mouse',isPrimary:true};"
        "window.dispatchEvent(new MouseEvent('mouseup',{...b,buttons:0,clientX:st.endX,clientY:st.endY}));"
        "window.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0,clientX:st.endX,clientY:st.endY}));"
        "await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));"
        "const after=n.getBoundingClientRect();delete window.__kurobakoDrag;"
        "return {before:{left:before.left,top:before.top},after:{left:after.left,top:after.top}};"
    )
    assert abs(released["before"]["left"] - final["left"]) < 1.5 and abs(released["before"]["top"] - final["top"]) < 1.5, (released, final)
    assert abs(released["after"]["left"] - released["before"]["left"]) < 1.5 and abs(released["after"]["top"] - released["before"]["top"]) < 1.5, released
    wait_for(
        automation,
        f"const d=document.querySelector('[data-testid=node-configuration-dock]');"
        f"return d?.dataset.nodeId==={json.dumps(node_id)}&&d.dataset.suspended==='false'&&getComputedStyle(d).visibility==='visible';",
        "configuration after drag",
    )
    wait_for(
        automation,
        f"const n=document.querySelector('[data-id=\"{node_id}\"]').getBoundingClientRect(),"
        "dock=document.querySelector('[data-testid=node-configuration-dock]'),d=dock.getBoundingClientRect(),"
        "z=Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom),"
        "half=d.width/2,leftInset=innerWidth>=76+d.width+16?76:16,minCenter=leftInset+half,maxCenter=Math.max(minCenter,innerWidth-16-half),expected=Math.min(Math.max(n.left+n.width/2,minCenter),maxCenter),gap=dock.dataset.placement==='above'?Math.abs((n.top-d.bottom)-(12+23*z)):Math.abs((d.top-n.bottom)-12);"
        "return Math.abs((d.left+d.width/2)-expected)<1.5&&gap<1.5;",
        "configuration anchored after drag",
    )


def _verify_empty_canvas_guide(automation: Automation, temp_path: Path) -> str:
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "empty canvas guide")
    layout = automation.eval(
        "const g=document.querySelector('[data-testid=empty-canvas-guide]'),b=g.getBoundingClientRect(),"
        "t=document.elementFromPoint(b.left+2,b.top+2);"
        "return {pointerEvents:getComputedStyle(g).pointerEvents,buttons:g.querySelectorAll('button').length,passThrough:!t?.closest('[data-testid=empty-canvas-guide]')};"
    )
    assert layout == {"pointerEvents": "none", "buttons": 2, "passThrough": True}, layout

    sample = write_png(temp_path / "empty-canvas-import.png", 9, 5, (93, 141, 173))
    install_native_responses(automation, {"MediaFiles.ChooseMedia": str(sample)})
    click(automation, "[data-testid=empty-canvas-import]")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "imported node")
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "guide close after import", absent=True)
    wait_for(automation, "return document.activeElement?.matches('[data-canvas-main-card], .ticket-canvas')||false;", "focus handoff after import")

    imported_id = node_ids(automation)[0]
    node_context(automation, imported_id, "node-context-delete")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===0;", "last node deletion")
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "guide returns after deleting last node")

    canvas_key(automation, "z", control=True)
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "undo last node delete")
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "guide close after undo", absent=True)

    node_context(automation, node_ids(automation)[0], "node-context-delete")
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "guide returns for add")

    click(automation, "[data-testid=empty-canvas-add]")
    wait_selector(automation, "[data-testid=add-text]", "empty canvas node menu")
    click(automation, "[data-testid=add-text]")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "first text node")
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "guide close after creation", absent=True)
    wait_for(automation, "return document.activeElement?.matches('[data-canvas-main-card], .ticket-canvas')||false;", "focus handoff after creation")
    return node_ids(automation)[0]


def _verify_tiptap_and_markdown(automation: Automation, project: str, text_node: str, env: dict[str, str], ctx: SuiteContext) -> None:
    open_text_editor(automation, text_node)
    assert automation.eval("return document.getElementById('root').inert===true;")
    automation.eval(
        "const f=[...document.querySelector('.text-editor-window').querySelectorAll("
        "\"button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1']),[contenteditable='true']\")"
        "].filter(e=>e.getClientRects().length>0);window.__teFirst=f[0];window.__teLast=f[f.length-1];"
        "window.__teLast.focus();window.__teLast.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',code:'Tab',bubbles:true,cancelable:true}));return true;"
    )
    wait_for(automation, "return document.activeElement===window.__teFirst;", "text editor tab cycle")
    automation.eval(
        "window.__teFirst.focus();window.__teFirst.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',code:'Tab',shiftKey:true,bubbles:true,cancelable:true}));return true;"
    )
    wait_for(automation, "return document.activeElement===window.__teLast;", "text editor reverse tab cycle")

    before_init = get_node(automation, text_node)
    time.sleep(0.35)
    flush_pending(automation)
    after_init = get_node(automation, text_node)
    assert after_init["current_asset_id"] == before_init["current_asset_id"] and after_init["text_body"] == before_init["text_body"]
    assert automation.eval("return [...document.querySelectorAll('[data-testid=text-editor-format] button')].map(b=>b.getAttribute('aria-label'));") == [
        "加粗", "斜体", "标题", "引用", "项目列表", "有序列表"
    ]

    undo_flow.verify_text_editor_local_undo_isolation(automation, project, text_node, env, typed_text="剧本初稿")
    saved = automation.eval(
        "const ed=document.querySelector('.text-editor-window .tiptap');ed.focus();"
        "ed.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
        "document.execCommand('insertText',false,'剧本初稿');"
        "ed.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'剧本初稿'}));"
        f"await window.kurobakoFlushPending();return (await window.mygo.call('Nodes.GetNode',{json.dumps(text_node)})).text_body;"
    )
    assert saved == "剧本初稿", saved
    close_text_editor(automation)
    assert automation.eval("return document.getElementById('root').inert===false;")
    wait_for(automation, f"return document.querySelector('[data-id=\"{text_node}\"]').textContent.includes('剧本初稿');", "text preview")

    orig_asset = get_node(automation, text_node)["current_asset_id"]
    open_text_editor(automation, text_node)
    replace_editor_text(automation, "剧本初稿修订")
    flush_pending(automation)
    close_text_editor(automation)
    wait_for(automation, f"return document.querySelector('[data-id=\"{text_node}\"]').textContent.includes('剧本初稿修订');", "single-owner preview")
    assert get_node(automation, text_node)["current_asset_id"] == orig_asset

    rich_md = "# 通知刷新\n\n***粗斜体*** 与 **加粗中的*斜体***\n\n> 引用第一段\n>\n> - 引用第一项\n> - 引用第二项\n>\n> 引用第二段"
    mygo_call(automation, "Nodes.UpdateTextNodeBody", text_node, rich_md)
    wait_for(
        automation,
        f"const p=document.querySelector('[data-id=\"{text_node}\"] .markdown-preview');"
        "return !!p?.querySelector('h1')&&!!p?.querySelector('strong')&&!!p?.querySelector('em strong, strong em')"
        "&&p.querySelectorAll('blockquote ul li').length===2&&p.querySelectorAll('blockquote > p').length===2;",
        "resourceChanged markdown preview",
    )
    open_text_editor(automation, text_node)
    wait_for(automation, "return !!document.querySelector('.text-editor-window .tiptap h1')&&!!document.querySelector('.text-editor-window .tiptap strong');", "markdown editor")
    ctx.capture_scene(automation, "kurobako-scene-05-text-editor.png")

    automation.eval(
        "const ed=document.querySelector('.text-editor-window .tiptap'),settle=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));"
        "const t=async s=>{ed.focus();document.execCommand('insertText',false,s);await settle();};"
        "const k=async(key,ex={})=>{ed.dispatchEvent(new KeyboardEvent('keydown',{key,code:key,keyCode:key==='Enter'?13:9,which:key==='Enter'?13:9,bubbles:true,cancelable:true,...ex}));await settle();};"
        "ed.focus();ed.dispatchEvent(new KeyboardEvent('keydown',{key:'a',code:'KeyA',keyCode:65,ctrlKey:true,bubbles:true,cancelable:true}));await settle();"
        "await t('一级');document.querySelector('[aria-label=项目列表]').click();await settle();"
        "await k('Enter');await t('二级');await k('Tab');await k('Enter');await k('Tab',{shiftKey:true});await k('Enter');"
        "await t('5.');await t(' ');await t('第五');await k('Enter');await t('第六');return true;"
    )
    flush_pending(automation)
    close_text_editor(automation)
    wait_for(
        automation,
        f"const m=document.querySelector('[data-id=\"{text_node}\"] .markdown-preview');"
        "return !!m?.querySelector('ul li')&&!!m?.querySelector('ul ul li')&&m?.querySelector('ol')?.start===5;",
        "nested markdown preview",
    )
    markers = automation.eval(
        f"return [...document.querySelectorAll('[data-id=\"{text_node}\"] .markdown-preview ul li,[data-id=\"{text_node}\"] .markdown-preview ol li')].map(e=>getComputedStyle(e).listStyleType);"
    )
    assert markers and all(v != "none" for v in markers), markers

    open_text_editor(automation, text_node)
    automation.eval(
        "const ed=document.querySelector('.text-editor-window .tiptap'),s=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));"
        "ed.focus();ed.dispatchEvent(new KeyboardEvent('keydown',{key:'a',code:'KeyA',keyCode:65,ctrlKey:true,bubbles:true,cancelable:true}));await s();"
        "const cb=new DataTransfer();cb.setData('text/html','<ol><li><p>第一项</p></li><li><p>第二项</p><ul><li><p>子项</p></li></ul></li></ol>');"
        "cb.setData('text/plain','1. 第一项\\n\\n2. 第二项\\n\\n   - 子项');"
        "const ev=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:cb});ed.dispatchEvent(ev);await s();"
        "if(!ev.defaultPrevented)throw new Error('loose list paste not handled');return true;"
    )
    flush_pending(automation)
    close_text_editor(automation)
    wait_for(
        automation,
        f"const m=document.querySelector('[data-id=\"{text_node}\"] .markdown-preview');"
        "return m?.querySelectorAll(':scope > ol').length===1&&m?.querySelectorAll(':scope > ol > li').length===2&&!!m?.querySelector(':scope > ol > li ul li');",
        "loose list markdown preview",
    )


def _verify_drag_zindex_and_sync(automation: Automation, project: str, first_text: str, second_text: str, four_nodes: tuple[tuple[str, str, int, int], ...], env: dict[str, str]) -> None:
    open_config(automation, second_text)
    assert get_node(automation, second_text)["type_locked"] is False
    select_option(automation, "[aria-label=节点类型]", "图片")
    wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(second_text)})).type==='image';", "switch to image")
    select_option(automation, "[aria-label=节点类型]", "文本")
    wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(second_text)})).type==='text';", "switch back to text")
    close_config(automation)
    undo_flow.verify_prompt_editor_local_undo_isolation(automation, project, second_text, env, base_prompt="基础提示词", appended_prompt="追加")

    def rect(nid: str) -> dict[str, float]:
        return automation.eval(f"const r=document.querySelector('[data-id=\"{nid}\"]').getBoundingClientRect();return {{left:r.left,top:r.top}};")

    r1, r2 = rect(first_text), rect(second_text)
    drag_node(automation, first_text, r2["left"] - r1["left"], r2["top"] - r1["top"], inspect=lambda: _assert_higher_z(automation, first_text, second_text))
    flush_pending(automation)
    r2, r1 = rect(second_text), rect(first_text)
    drag_node(automation, second_text, r1["left"] - r2["left"], r1["top"] - r2["top"], inspect=lambda: _assert_higher_z(automation, second_text, first_text))
    flush_pending(automation)
    before_undo = mygo_call(automation, "Projects.GetCanvas", project)
    second_name = next(e["node"] for e in before_undo["nodes"] if e["node"]["id"] == second_text)["name"]
    undo_flow.capture_layout_events(automation)
    drag_node(automation, second_text, 80, 45)
    flush_pending(automation)
    after_drag = mygo_call(automation, "Projects.GetCanvas", project)
    prev_rev = undo_flow.assert_layout_event(automation, project, second_text)
    with RemoteDesktopSession(env) as rd:
        rd.calibrate_pointer(automation)
        undo_flow.capture_layout_events(automation)
        canvas_key(automation, "z", control=True)
        flush_pending(automation)
        curr_rev = undo_flow.assert_layout_event(automation, project, second_text)
        assert prev_rev < curr_rev, (prev_rev, curr_rev)
        prev_rev = curr_rev
        after_undo = mygo_call(automation, "Projects.GetCanvas", project)
        assert after_undo["project"]["updated_at"] >= before_undo["project"]["updated_at"]
        before_undo["project"].pop("updated_at", None); after_undo["project"].pop("updated_at", None)
        assert after_undo == before_undo, (after_undo, before_undo)
        undo_flow.verify_notice_click_after_pan(
            automation, second_text, f"已撤销：{second_name} · 移动节点", rd, open_config=False, label="move undo notice click"
        )

        undo_flow.verify_canvas_redo_shortcuts(automation, project, second_text, second_name, before_undo, after_drag, rd)

    before_second = next(e for e in before_undo["nodes"] if e["node"]["id"] == second_text)
    open_library(automation, "project")
    for nx in (before_second["x"] + 12, before_second["x"]):
        undo_flow.capture_layout_events(automation)
        mygo_call(automation, "Projects.UpdateNodePositions", project, [{"id": second_text, "x": nx, "y": before_second["y"], "z_index": before_second["z_index"]}])
        curr_rev = undo_flow.assert_layout_event(automation, project, second_text)
        assert prev_rev < curr_rev, (prev_rev, curr_rev)
        prev_rev = curr_rev
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{second_text}\"]')).transform);return Math.abs(m.m41-{nx})<0.01;",
            "external layout applied while library open",
        )
    close_library(automation)

    automation.eval(
        "window.__origCall=window.mygo.call;const orig=window.mygo.call;let delayed=false;"
        "window.mygo.call=async function(m,...a){if(m==='Projects.UpdateNodePositions'&&!delayed){delayed=true;await new Promise(r=>setTimeout(r,450));}return orig.call(window.mygo,m,...a);};return true;"
    )
    try:
        drag_node(automation, second_text, 70, 30)
        drag_node(automation, second_text, -25, 15)
    finally:
        automation.eval("window.mygo.call=window.__origCall;delete window.__origCall;return true;")
    flush_pending(automation)
    assert mygo_call(automation, "Projects.GetCanvas", project) != before_undo
    canvas_key(automation, "z", control=True)
    flush_pending(automation)
    canvas_key(automation, "z", control=True)
    flush_pending(automation)
    # 轻提示点击已主动居中镜头并持久化视口，此处只比较节点布局是否随两次撤销回到原状
    assert mygo_call(automation, "Projects.GetCanvas", project)["nodes"] == before_undo["nodes"]

    # 展开全部节点避免叠放遮挡，逐类验证多步拖拽与浮舱重锚定
    all_now = node_ids(automation)
    _arrange_nodes(
        automation,
        project,
        [(nid, 120 + (idx % 3) * 340, 140 + (idx // 3) * 300, 10 + idx) for idx, nid in enumerate(all_now)],
    )
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    for nid, kind, req_x, dy in four_nodes:
        open_config(automation, nid)
        center = float(automation.eval(f"const r=document.querySelector('[data-id=\"{nid}\"]').getBoundingClientRect();return r.left+r.width/2;"))
        dock_w = float(automation.eval("return document.querySelector('[data-testid=node-configuration-dock]').getBoundingClientRect().width;"))
        safe_min = 16 + dock_w / 2 + 32
        safe_max = float(automation.eval("return innerWidth;")) - safe_min
        target_cx = min(max(center + req_x, safe_min), safe_max)
        if abs(target_cx - center) < 5:
            target_cx = min(center + 120, safe_max) if center < (safe_min + safe_max) / 2 else max(center - 120, safe_min)
        flush_pending(automation)
        before_entry = next(e for e in mygo_call(automation, "Projects.GetCanvas", project)["nodes"] if e["node"]["id"] == nid)
        _drag_node_multistep(automation, nid, target_cx - center, dy)
        flush_pending(automation)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)}),e=c.nodes.find(v=>v.node.id==={json.dumps(nid)}),"
            f"el=document.querySelector('[data-id=\"{nid}\"]');if(!e||!el)return false;"
            "const m=new DOMMatrix(getComputedStyle(el).transform);return Math.abs(e.x-m.e)<0.6&&Math.abs(e.y-m.f)<0.6;",
            f"{kind} drag persistence",
        )
        after_entry = next(e for e in mygo_call(automation, "Projects.GetCanvas", project)["nodes"] if e["node"]["id"] == nid)
        assert abs(after_entry["x"] - before_entry["x"]) > 5 and abs(after_entry["y"] - before_entry["y"]) > 5, (kind, before_entry, after_entry)
        assert after_entry["z_index"] > before_entry["z_index"], (kind, before_entry, after_entry)
        close_config(automation)


def _verify_node_naming(automation: Automation, temp_path: Path) -> tuple[str, str]:
    def set_name(surface: str, nid: str, value: str, key: str = "Enter") -> None:
        sel = f"[data-testid=node-name-input-{surface}-{nid}]"
        wait_selector(automation, sel, f"{surface} node name input")
        automation.eval(
            f"const i=document.querySelector({json.dumps(sel)});i.focus();"
            "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i," + json.dumps(value) + ");"
            f"i.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:{json.dumps(value)}}}));"
            "i.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
            f"i.dispatchEvent(new CompositionEvent('compositionend',{{bubbles:true,data:{json.dumps(value)}}}));"
            f"i.dispatchEvent(new KeyboardEvent('keydown',{{key:{json.dumps(key)},code:{json.dumps(key)},keyCode:{13 if key == 'Enter' else 27},bubbles:true,cancelable:true}}));return true;"
        )

    def wait_name(nid: str, name: str, auto: bool) -> None:
        wait_for(automation, f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(nid)});return n.name==={json.dumps(name)}&&n.name_is_auto==={str(auto).lower()};", f"stored name {name}")
        wait_for(automation, f"return document.querySelector('[data-testid=node-name-label-floating-{nid}]')?.textContent==={json.dumps(name)};", f"rendered name {name}")

    click(automation, "[data-testid=zoom-level]")
    wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;", "zoom 100% for node naming")

    img_a = add_node(automation, "image")
    name_a = get_node(automation, img_a)["name"]
    wait_name(img_a, name_a, True)
    img_b = add_node(automation, "image")
    name_b = get_node(automation, img_b)["name"]
    assert name_b != name_a
    wait_name(img_b, name_b, True)

    metrics = automation.eval(
        f"const l=document.querySelector('[data-testid=node-name-label-floating-{img_a}]'),c=document.querySelector('[data-id=\"{img_a}\"] .node-main-card');"
        "const lr=l.getBoundingClientRect(),cr=c.getBoundingClientRect(),s=getComputedStyle(l);"
        "return {fontSize:s.fontSize,opacity:Number(s.opacity),title:l.title,gap:cr.top-lr.bottom,cardHeight:cr.height};"
    )
    assert metrics["fontSize"] == "11px" and abs(metrics["opacity"] - 1.0) < 0.02 and metrics["title"] == name_a, metrics
    assert abs(metrics["gap"] - 6) < 1 and abs(metrics["cardHeight"] - 126) < 2, metrics

    src1 = write_png(temp_path / "镜头原稿.png", 7, 4, (58, 86, 116))
    install_native_responses(automation, {"MediaFiles.ChooseImage": str(src1), "MediaFiles.ChooseMedia": str(src1)})
    node_context(automation, img_a, "node-context-import")
    wait_name(img_a, "镜头原稿", True)
    wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(img_a)})).media?.width===7;", "imported media")

    automation.eval(
        f"const l=document.querySelector('[data-testid=node-name-label-floating-{img_a}]'),r=l.getBoundingClientRect();"
        "l.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,view:window,detail:2,clientX:r.left+r.width/2,clientY:r.top+r.height/2}));return true;"
    )
    set_name("floating", img_a, "雨夜街道")
    wait_name(img_a, "雨夜街道", False)

    # 非空且已手动命名的节点替换素材时保持既有名称
    src2 = write_png(temp_path / "覆盖原稿.png", 8, 4, (90, 120, 150))
    install_native_responses(automation, {"MediaFiles.ChooseImage": str(src2), "MediaFiles.ChooseMedia": str(src2)})
    node_context(automation, img_a, "node-context-replace")
    wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(img_a)})).media?.width===8;", "replaced media")
    wait_name(img_a, "雨夜街道", False)

    open_config(automation, img_b)
    assert automation.eval("return !document.querySelector('[data-testid=node-configuration-dock] .node-name-control');"), "dock must not render node name"
    close_config(automation)

    node_context(automation, img_b, "node-context-rename")
    wait_for(automation, f"return document.activeElement===document.querySelector('[data-testid=node-name-input-floating-{img_b}]');", "context rename focus")
    set_name("floating", img_b, "不应保存", key="Escape")
    wait_selector(automation, f"[data-testid=node-name-input-floating-{img_b}]", "rename cancel", absent=True)
    wait_for(automation, f"return document.activeElement===document.querySelector('[data-testid=node-name-label-floating-{img_b}]');", "rename cancel focus")
    wait_name(img_b, name_b, True)

    node_context(automation, img_b, "node-context-rename")
    set_name("floating", img_b, "第二镜头")
    wait_name(img_b, "第二镜头", False)

    node_context(automation, img_a, "node-context-save-library")
    wait_selector(automation, "[data-testid=save-library-name]", "save library dialog")
    assert automation.eval("return document.querySelector('[data-testid=save-library-name]').value;") == "雨夜街道"
    click(automation, "[aria-label=关闭保存资源库窗口]")
    wait_selector(automation, "[data-testid=save-library-name]", "save library close", absent=True)
    return img_a, img_b


def _verify_connections(automation: Automation, source: str, middle: str, target: str) -> None:
    def begin_drag(sel: str, release_js: str) -> dict[str, float]:
        return automation.eval(
            f"const s=document.querySelector({json.dumps(sel)}),st=s.getBoundingClientRect(),rel=({release_js}),"
            "b={bubbles:true,cancelable:true,view:window,button:0,buttons:1};"
            "s.dispatchEvent(new MouseEvent('mousedown',{...b,clientX:st.left+st.width/2,clientY:st.top+st.height/2}));"
            "await new Promise(r=>requestAnimationFrame(r));"
            "document.dispatchEvent(new MouseEvent('mousemove',{...b,clientX:rel.clientX,clientY:rel.clientY}));"
            "await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return {clientX:rel.clientX,clientY:rel.clientY};"
        )

    def release_drag(pt: dict[str, float], *, escape: bool = False, check_auto_pan: bool = False) -> None:
        automation.eval(
            "const vp=document.querySelector('.react-flow__viewport'),nf=()=>new Promise(r=>requestAnimationFrame(r));"
            f"if({str(check_auto_pan).lower()}){{const b=vp.style.transform;await nf();await nf();if(vp.style.transform===b)throw new Error('edge auto-pan did not start');}}"
            f"if({str(escape).lower()}){{window.dispatchEvent(new KeyboardEvent('keydown',{{key:'Escape',bubbles:true,cancelable:true}}));"
            "await nf();await nf();if(document.querySelector('.canvas-connection-preview'))throw new Error('preview survived Escape');"
            f"if({str(check_auto_pan).lower()}){{const a=vp.style.transform;for(let i=0;i<4;i++)await nf();if(vp.style.transform!==a)throw new Error('auto-pan survived Escape');}}}}"
            f"document.dispatchEvent(new MouseEvent('mouseup',{{bubbles:true,cancelable:true,view:window,button:0,buttons:0,clientX:{pt['clientX']},clientY:{pt['clientY']}}}));"
            "await nf();return true;"
        )

    def pt_of(sel: str, ox: float = 0.0) -> str:
        return f"(()=>{{const r=document.querySelector({json.dumps(sel)}).getBoundingClientRect();return {{clientX:r.left+r.width/2+({ox}),clientY:r.top+r.height/2}};}})()"

    def snapped_js(nid: str, endpoint: str) -> str:
        return (
            f"const c=document.querySelector('[data-id=\"{nid}\"] .node-main-card'),h=document.querySelector('[data-id=\"{nid}\"] .{endpoint}'),"
            "p=document.querySelector('.canvas-connection-preview');if(!c||!h||!p)return false;"
            "if(c.dataset.connectionTarget!=='true'||h.dataset.connectionSnap!=='true'||p.dataset.snap!=='true')return false;"
            "if(getComputedStyle(h).backgroundColor!=='rgb(244, 246, 250)')return false;"
            "const rim=getComputedStyle(c,'::after');if(!rim.boxShadow.includes('inset')||rim.pointerEvents!=='none')return false;"
            "const pt=p.getPointAtLength(p.getTotalLength()),m=p.getScreenCTM();if(!m)return false;"
            "const hr=h.getBoundingClientRect();"
            "return Math.hypot((m.a*pt.x+m.c*pt.y+m.e)-(hr.left+hr.width/2),(m.b*pt.x+m.d*pt.y+m.f)-(hr.top+hr.height/2))<=1.5;"
        )

    loose_js = "const p=document.querySelector('.canvas-connection-preview');return !!p&&p.dataset.snap!=='true'&&!document.querySelector('[data-connection-target]');"

    connect_nodes(automation, source, middle)
    wait_edges_and_refs(automation, 1, {middle: 1})
    canvas_key(automation, "z", control=True)
    wait_edges_and_refs(automation, 0, {middle: 0})
    connect_nodes(automation, source, middle)
    wait_edges_and_refs(automation, 1, {middle: 1})
    connect_nodes(automation, middle, target)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    source_name = get_node(automation, source)["name"]
    assert source_name, "source node name must not be empty"
    for body in ("第一版剧本", "第二版剧本"):
        open_text_editor(automation, source)
        replace_editor_text(automation, body)
        flush_pending(automation)
        close_text_editor(automation)
        open_config(automation, middle)
        wait_for(
            automation,
            f"return [...document.querySelectorAll('.configuration-text-pill span')].some(s=>s.textContent==={json.dumps(source_name)});",
            f"pill name {source_name}",
        )
        assert body not in (automation.eval("return document.querySelector('.configuration-text-pill')?.textContent??'';") or "")
        wait_for(
            automation,
            f"const p=document.querySelector('.configuration-text-pill');p?.dispatchEvent(new MouseEvent('mouseleave'));p?.dispatchEvent(new MouseEvent('mouseenter'));"
            f"const t=document.querySelector('.ui-tooltip-popup');return (t?.textContent??'').includes({json.dumps(body)});",
            f"pill tooltip {body}",
        )
        automation.eval("document.querySelector('.configuration-text-pill')?.dispatchEvent(new MouseEvent('mouseleave'));return true;")
        if body == "第一版剧本":
            close_config(automation)

    click(automation, ".configuration-text-pill button")
    wait_edges_and_refs(automation, 1, {middle: 0, target: 1})
    automation.eval("document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true;")
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})
    wait_for(
        automation,
        f"return [...document.querySelectorAll('.configuration-text-pill span')].some(s=>s.textContent==={json.dumps(source_name)});",
        "restored pill name",
    )
    wait_for(
        automation,
        "const p=document.querySelector('.configuration-text-pill');p?.dispatchEvent(new MouseEvent('mouseleave'));p?.dispatchEvent(new MouseEvent('mouseenter'));"
        "const t=document.querySelector('.ui-tooltip-popup');return (t?.textContent??'').includes('第二版剧本');",
        "restored pill tooltip",
    )
    automation.eval("document.querySelector('.configuration-text-pill')?.dispatchEvent(new MouseEvent('mouseleave'));return true;")
    click(automation, ".configuration-text-pill button")
    wait_edges_and_refs(automation, 1, {middle: 0, target: 1})
    connect_nodes(automation, source, middle)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})
    close_config(automation)

    automation.eval(f"document.querySelector('.react-flow__edge[data-id=\"{source}->{middle}\"]').dispatchEvent(new MouseEvent('contextmenu',{{bubbles:true,cancelable:true,clientX:500,clientY:300}}));return true;")
    wait_selector(automation, "[data-testid=edge-context-disconnect]", "edge context menu")
    click(automation, "[data-testid=edge-context-disconnect]")
    wait_edges_and_refs(automation, 1, {middle: 0, target: 1})
    canvas_key(automation, "z", control=True)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    real_click(automation, f'[data-id="{source}"] .node-main-card')
    wait_for(automation, f"return document.querySelector('[data-id=\"{source}\"]').classList.contains('selected');", "source selected")
    canvas_key(automation, "Delete")
    wait_edges_and_refs(automation, 1, {middle: 0, target: 1})
    canvas_key(automation, "z", control=True)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    src_out, mid_in, tgt_out = f'[data-id="{source}"] .source', f'[data-id="{middle}"] .target', f'[data-id="{target}"] .source'
    # 正向拖线至目标卡、反向拖线至目标卡、点击-点击连线、12px 磁吸
    for start_sel, snap_nid, snap_ep, target_js, expected_refs in (
        (src_out, target, "target", pt_of(f'[data-id="{target}"] .node-main-card'), {middle: 1, target: 2}),
        (mid_in, target, "source", pt_of(f'[data-id="{target}"] .node-main-card'), {middle: 2, target: 1}),
        (tgt_out, source, "target", pt_of(f'[data-id="{source}"] .target', -10), {middle: 1, source: 1, target: 1}),
    ):
        pt = begin_drag(start_sel, target_js)
        wait_for(automation, snapped_js(snap_nid, snap_ep), f"snap {snap_nid}.{snap_ep}")
        release_drag(pt)
        wait_edges_and_refs(automation, 3, expected_refs)
        canvas_key(automation, "z", control=True)
        wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    real_click(automation, src_out)
    real_click(automation, f'[data-id="{target}"] .target')
    wait_edges_and_refs(automation, 3, {middle: 1, target: 2})
    canvas_key(automation, "z", control=True)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    blank = automation.eval(
        "const r=document.querySelector('[data-testid=flow-canvas]').getBoundingClientRect(),"
        "hs=[...document.querySelectorAll('.react-flow__handle')].map(h=>{const b=h.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};});"
        "for(const [fx,fy] of [[0.18,0.2],[0.82,0.2],[0.2,0.8],[0.8,0.8],[0.5,0.15],[0.5,0.85]]){"
        "const cx=r.left+r.width*fx,cy=r.top+r.height*fy,t=document.elementFromPoint(cx,cy);"
        "if(t?.closest('.react-flow__pane')&&!t.closest('.react-flow__node,.react-flow__handle,.react-flow__edge,.react-flow__connectionline,.react-flow__nodesselection,.react-flow__selection,.canvas-multi-selection-hit,.canvas-multi-selection-rect')"
        "&&!hs.some(h=>Math.hypot(h.x-cx,h.y-cy)<60))return {clientX:cx,clientY:cy};}throw new Error('no blank point');"
    )
    blank_js = f"(()=>({{clientX:{blank['clientX']},clientY:{blank['clientY']}}}))()"
    for start_sel, dest_js, label, opens_menu in (
        (src_out, pt_of(f'[data-id="{target}"] .source'), "same-type", False),
        (src_out, pt_of(f'[data-id="{source}"] .node-main-card'), "self", False),
        (src_out, pt_of(f'[data-id="{middle}"] .node-main-card'), "duplicate", False),
        (src_out, blank_js, "blank", True),
        (tgt_out, pt_of(f'[data-id="{source}"] .target', -13), "beyond 12px radius", True),
    ):
        pt = begin_drag(start_sel, dest_js)
        wait_for(automation, loose_js, f"loose preview {label}")
        release_drag(pt)
        if opens_menu:
            wait_selector(automation, "[data-testid=wire-create-menu]", f"{label} wire create menu")
            _close_menu(automation, "wire-create-menu")
        else:
            time.sleep(0.25)
            assert not exists(automation, "[data-testid=wire-create-menu]"), label
        wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    begin_drag(src_out, pt_of(f'[data-id="{target}"] .target'))
    wait_for(automation, snapped_js(target, "target"), "hovered before blank release")
    release_drag(blank)
    wait_selector(automation, "[data-testid=wire-create-menu]", "hovered blank wire create menu")
    _close_menu(automation, "wire-create-menu")
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    pt = begin_drag(src_out, pt_of(f'[data-id="{target}"] .node-main-card'))
    wait_for(automation, snapped_js(target, "target"), "snap before Esc")
    release_drag(pt, escape=True)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    open_config(automation, target)
    pt = begin_drag(src_out, pt_of("[data-testid=node-configuration-dock]"))
    wait_for(automation, loose_js, "dock blocks snap")
    release_drag(pt)
    close_config(automation)

    pt = begin_drag(src_out, "(()=>{const r=document.querySelector('[data-testid=flow-canvas]').getBoundingClientRect();return {clientX:r.right-5,clientY:r.top+r.height*0.6};})()")
    release_drag(pt, escape=True, check_auto_pan=True)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})


def _verify_trusted_port_drags(
    automation: Automation, env: dict[str, str], source: str, middle: str, target: str
) -> None:
    """以真实指针验证端口起拖热区、同向/反向卡身落点、遮挡与连线悬停高亮"""
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    for _ in range(2):
        click(automation, "[data-testid=zoom-out]")
        time.sleep(0.25)
    zoom = float(automation.eval("return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom);"))
    assert 0.5 < zoom < 0.95, zoom
    time.sleep(0.25)

    with RemoteDesktopSession(env) as rd:
        # 视觉圆点外、隐藏热区内的起点仍能起拖；落点在目标卡身靠近同向端口处仍按卡身优先
        forward = automation.eval(
            f"const z=Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom),"
            f"h=document.querySelector('[data-id=\"{source}\"] .source'),same=document.querySelector('[data-id=\"{target}\"] .source'),"
            f"card=document.querySelector('[data-id=\"{target}\"] .node-main-card');"
            "const hr=h.getBoundingClientRect(),sr=same.getBoundingClientRect(),cr=card.getBoundingClientRect();"
            "const sx=hr.left+hr.width/2,sy=hr.top+hr.height/2+9*z,ex=cr.right-9*z,ey=cr.top+cr.height/2+5*z;"
            "const sh=document.elementFromPoint(sx,sy),eh=document.elementFromPoint(ex,ey);"
            "return {sx,sy,ex,ey,startHandle:sh===h,"
            "startOutsideCore:!(sx>=hr.left&&sx<=hr.right&&sy>=hr.top&&sy<=hr.bottom),"
            "endSameDirectionHandle:eh===same,"
            "endInsideCard:ex>=cr.left&&ex<=cr.right&&ey>=cr.top&&ey<=cr.bottom,"
            "sameCore:Math.abs(sr.width-10*z)<0.01&&Math.abs(sr.height-10*z)<0.01};"
        )
        assert forward["startHandle"] and forward["startOutsideCore"] and forward["sameCore"], forward
        assert forward["endSameDirectionHandle"] and forward["endInsideCard"], forward
        rd.drag_pointer(automation, (forward["sx"], forward["sy"]), (forward["ex"], forward["ey"]))
        wait_edges_and_refs(automation, 3, {middle: 1, target: 2})
        canvas_key(automation, "z", control=True)
        wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

        # 反向：从目标输入端口热区起拖，释放到来源卡身仍建立同一条有向边
        reverse = automation.eval(
            f"const z=Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom),"
            f"h=document.querySelector('[data-id=\"{target}\"] .target'),card=document.querySelector('[data-id=\"{source}\"] .node-main-card');"
            "const hr=h.getBoundingClientRect(),cr=card.getBoundingClientRect();"
            "const sx=hr.left+hr.width/2,sy=hr.top+hr.height/2-9*z,ex=cr.left+cr.width/2,ey=cr.top+cr.height/2;"
            "const sh=document.elementFromPoint(sx,sy);"
            "return {sx,sy,ex,ey,startHandle:sh===h,"
            "startOutsideCore:!(sx>=hr.left&&sx<=hr.right&&sy>=hr.top&&sy<=hr.bottom)};"
        )
        assert reverse["startHandle"] and reverse["startOutsideCore"], reverse
        rd.drag_pointer(automation, (reverse["sx"], reverse["sy"]), (reverse["ex"], reverse["ey"]))
        wait_edges_and_refs(automation, 3, {middle: 1, target: 2})
        canvas_key(automation, "z", control=True)
        wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

        # 遮挡：释放点落在目标节点生成面板上时不落线也不穿透到邻居
        open_config(automation, target)
        blocked = automation.eval(
            f"const h=document.querySelector('[data-id=\"{source}\"] .source'),"
            "dock=document.querySelector('[data-testid=node-configuration-dock]');"
            "const hr=h.getBoundingClientRect(),dr=dock.getBoundingClientRect();"
            "return {sx:hr.left+hr.width/2,sy:hr.top+hr.height/2,ex:dr.left+dr.width/2,ey:dr.top+dr.height/2};"
        )
        rd.drag_pointer(automation, (blocked["sx"], blocked["sy"]), (blocked["ex"], blocked["ey"]))
        time.sleep(0.3)
        assert automation.eval("return document.querySelectorAll('.react-flow__edge').length===2;")
        close_config(automation)

        # 连线悬停高亮：真实指针进入与离开后描边在两个令牌色之间切换
        hover_point = automation.eval(
            f"const p=document.querySelector('.react-flow__edge[data-id=\"{source}->{middle}\"] .react-flow__edge-path'),"
            "pt=p.getPointAtLength(p.getTotalLength()/2),sc=new DOMPoint(pt.x,pt.y).matrixTransform(p.getScreenCTM());"
            "return {x:sc.x,y:sc.y};"
        )
        rd.move_pointer(automation, hover_point["x"], hover_point["y"])
        wait_for(automation, f"const p=document.querySelector('.react-flow__edge[data-id=\"{source}->{middle}\"] .react-flow__edge-path'),s=getComputedStyle(p);return s.stroke==='rgba(244, 246, 250, 0.54)';", "edge hover highlight")
        away = automation.eval(
            f"const r=document.querySelector('[data-id=\"{source}\"] .node-main-card').getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        rd.move_pointer(automation, away["x"], away["y"])
        wait_for(automation, f"const p=document.querySelector('.react-flow__edge[data-id=\"{source}->{middle}\"] .react-flow__edge-path'),s=getComputedStyle(p);return s.stroke==='rgba(244, 246, 250, 0.28)';", "edge hover highlight cleared")

    automation.eval("window.getSelection()?.removeAllRanges();return true;")
    click(automation, "[data-testid=zoom-level]")
    wait_for(automation, "const w=document.querySelector('[data-testid=\"workspace\"]');return Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;", "viewport restored after trusted port drags")


def _verify_menus_and_selection(
    automation: Automation, env: dict[str, str], project: str, pid: int, source: str, middle: str, img_a: str, img_b: str
) -> None:
    mygo_call(automation, "Nodes.UpdateTextNodeBody", source, "复制选区正文0123456789abcdefghij")
    wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{source}\"] .markdown-preview p')?.firstChild?.textContent?.includes('复制选区正文')||false;",
        "selection text preview",
    )

    shell = automation.eval(
        "const w=document.querySelector('[data-testid=workspace]'),ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:innerWidth/2,clientY:12});"
        "return {dispatched:w.dispatchEvent(ev),prevented:ev.defaultPrevented};"
    )
    assert shell == {"dispatched": False, "prevented": True}, shell
    native_in = automation.eval(
        "const i=document.querySelector('[data-testid=project-name]'),b=i.getBoundingClientRect(),"
        "ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:b.left+4,clientY:b.top+b.height/2});"
        "return {dispatched:i.dispatchEvent(ev),prevented:ev.defaultPrevented};"
    )
    assert native_in == {"dispatched": True, "prevented": False}, native_in

    # 文本小卡取消卡内划选后，指针右键直接打开节点业务菜单，键盘召唤同为业务菜单
    text_menu = automation.eval(
        f"const p=document.querySelector('[data-id=\"{source}\"] .markdown-preview p'),"
        "m=p.closest('.markdown-preview'),r=p.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,"
        "s=getComputedStyle(m);"
        "const e=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:x,clientY:y});"
        "const d=document.elementFromPoint(x,y).dispatchEvent(e);"
        f"const n=document.querySelector('[data-id=\"{source}\"]');n.focus();"
        "const k=new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true}),dk=n.dispatchEvent(k);"
        "return {d,p:e.defaultPrevented,dk,pk:k.defaultPrevented,"
        "userSelect:(s.userSelect||s.webkitUserSelect||s.getPropertyValue('-webkit-user-select')||s.getPropertyValue('user-select')||'').trim(),"
        "selection:window.getSelection()?.toString()??''};"
    )
    assert text_menu == {
        "d": False,
        "p": True,
        "dk": False,
        "pk": True,
        "userSelect": "none",
        "selection": "",
    }, text_menu
    _wait_menu(automation, "node-context-menu", "node-context-edit")
    _close_menu(automation, "node-context-menu")

    pane = automation.eval(
        "const b=document.querySelector('.react-flow__pane').getBoundingClientRect(),w=document.querySelector('[data-testid=workspace]');"
        "return {left:b.left,top:b.top,right:b.right,bottom:b.bottom,vx:Number(w.dataset.viewportX),vy:Number(w.dataset.viewportY),zoom:Number(w.dataset.viewportZoom)};"
    )
    ex, ey = pane["right"] - 24, pane["bottom"] - 24
    context_menu(automation, ".react-flow__pane", client_point=(ex, ey))
    _wait_menu(automation, "canvas-context-menu", "context-add-text")
    _close_menu(automation, "canvas-context-menu")
    wait_for(automation, "return document.activeElement?.matches('.ticket-canvas');", "canvas focus restore")

    context_menu(automation, ".react-flow__pane", client_point=(ex, ey))
    _wait_menu(automation, "canvas-context-menu", "context-add-text")
    assert _menu_sequence(automation, "canvas-context-menu") == [
        "context-add-text", "context-add-image", "context-add-video", "context-add-audio", "separator", "context-paste", "context-import-media", "context-fit-view"
    ]
    mb = automation.eval("const r=document.querySelector('[data-testid=canvas-context-menu]').getBoundingClientRect();return {l:r.left,t:r.top,r:r.right,b:r.bottom,vw:innerWidth,vh:innerHeight};")
    assert mb["l"] >= 0 and mb["t"] >= 0 and mb["r"] <= mb["vw"] and mb["b"] <= mb["vh"], mb
    automation.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'End',code:'End',bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='context-fit-view';", "canvas menu End")
    automation.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Home',code:'Home',bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='context-add-text';", "canvas menu Home")
    before_count = len(node_ids(automation))
    automation.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));return true;")
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={before_count + 1};", "edge menu create")
    canvas_key(automation, "z", control=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={before_count};", "undo edge menu create")

    # Node menu + Escape focus layering + Edge menu
    automation.eval(f"document.querySelector('[data-id=\"{source}\"] .markdown-preview').dispatchEvent(new KeyboardEvent('keydown',{{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true}}));return true;")
    assert not exists(automation, "[data-testid=node-context-menu]")
    open_config(automation, source)
    context_menu(automation, f'[data-id="{source}"]')
    _wait_menu(automation, "node-context-menu", "node-context-edit")
    _close_menu(automation, "node-context-menu")
    assert exists(automation, "[data-testid=node-configuration-dock]")
    close_config(automation)

    context_menu(automation, f'[data-id="{source}"]')
    _wait_menu(automation, "node-context-menu", "node-context-edit")
    click(automation, "[data-testid=node-context-edit]")
    wait_for(automation, "return !!document.querySelector('.text-editor-window')&&!document.querySelector('[data-testid=node-context-menu]');", "editor takes focus")
    close_text_editor(automation)

    ep = automation.eval(
        f"const p=document.querySelector('.react-flow__edge[data-id=\"{source}->{middle}\"] .react-flow__edge-path'),pt=p.getPointAtLength(p.getTotalLength()/2),"
        "sc=new DOMPoint(pt.x,pt.y).matrixTransform(p.getScreenCTM());return [sc.x,sc.y];"
    )
    automation.eval(f"document.querySelector('.react-flow__edge[data-id=\"{source}->{middle}\"] .react-flow__edge-path').dispatchEvent(new MouseEvent('click',{{bubbles:true,cancelable:true,view:window,button:0,clientX:{ep[0]},clientY:{ep[1]}}}));return true;")
    wait_selector(automation, ".react-flow__edge.selected", "edge selected")
    automation.eval("const e=document.querySelector('.react-flow__edge.selected');e.focus();e.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true}));return true;")
    _wait_menu(automation, "edge-context-menu", "edge-context-disconnect")
    _close_menu(automation, "edge-context-menu")
    wait_for(automation, "return document.activeElement?.classList.contains('react-flow__edge');", "edge menu focus restore")

    # 整理节点空间后测试框选多移、SQLite 临时任务锁定、连线与节点一次删除及撤销
    deselect_canvas(automation)
    all_ids = node_ids(automation)
    others = [nid for nid in all_ids if nid not in (source, middle, img_a, img_b)]
    placements: list[tuple[str, float, float, int]] = [
        (source, 80, 120, 20),
        (middle, 420, 120, 21),
        (img_a, 80, 480, 15),
        (img_b, 420, 480, 16),
    ]
    for idx, nid in enumerate(others):
        placements.append((nid, 780 + (idx % 2) * 320, 120 + (idx // 2) * 300, 10 + idx))
    _arrange_nodes(automation, project, placements)
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)

    connect_nodes(automation, img_a, img_b)
    indep_edge = f"{img_a}->{img_b}"
    wait_for(automation, f"return !!document.querySelector('.react-flow__edge[data-id=\"{indep_edge}\"]');", "independent edge")

    def refresh_tasks() -> None:
        click(automation, "[data-testid=task-list-trigger]")
        wait_selector(automation, "[data-testid=task-list-popover]", "task popover open")
        click(automation, "[data-testid=task-list-trigger]")
        wait_selector(automation, "[data-testid=task-list-popover]", "task popover close", absent=True)

    with temporary_task_lock(database_path_for_pid(pid), project_id=project, node_id=source, node_kind="text", model_id="MiniMax-M3", input_mode="script"):
        refresh_tasks()
        wait_node_lock(automation, source, locked=True)
        marquee_around(automation, env, [source, middle])
        wait_for(automation, "return document.querySelectorAll('.react-flow__node.selected').length===2&&!!document.querySelector('[data-testid=canvas-multi-selection]');", "box selection")
        ev = automation.eval(
            "const r=document.querySelector('[data-testid=canvas-multi-selection]'),b=r.getBoundingClientRect(),"
            "e=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:b.left+b.width/2,clientY:b.top+b.height/2});"
            "return {dispatched:r.dispatchEvent(e),prevented:e.defaultPrevented};"
        )
        assert ev == {"dispatched": False, "prevented": True}, ev
        _wait_menu(automation, "selection-context-menu", "selection-context-copy")
        assert automation.eval("return !document.querySelector('[data-testid=selection-context-copy]').hasAttribute('data-disabled');")
        assert automation.eval("return !document.querySelector('[data-testid=selection-context-export]').hasAttribute('data-disabled');")
        assert automation.eval("return document.querySelector('[data-testid=selection-context-delete]').textContent.trim();") == "删除 2 个节点"
        assert automation.eval("return document.querySelector('[data-testid=selection-context-delete]').hasAttribute('data-disabled');")
        _close_menu(automation, "selection-context-menu")
        wait_for(automation, "return document.activeElement?.classList.contains('canvas-multi-selection-rect');", "focus returns to selection frame")

    refresh_tasks()
    wait_node_lock(automation, source, locked=False)

    # 框选并同步移动 2 个节点
    before_multi = {e["node"]["id"]: e for e in mygo_call(automation, "Projects.GetCanvas", project)["nodes"]}
    automation.eval(
        f"const n=document.querySelector('[data-id=\"{source}\"]'),b=n.getBoundingClientRect(),px=b.left+24,py=b.top+24,"
        "base={bubbles:true,cancelable:true,view:window,button:0};"
        "n.dispatchEvent(new MouseEvent('mousedown',{...base,buttons:1,clientX:px,clientY:py}));"
        "window.dispatchEvent(new MouseEvent('mousemove',{...base,buttons:1,clientX:px+40,clientY:py+20}));"
        "window.dispatchEvent(new MouseEvent('mousemove',{...base,buttons:1,clientX:px+80,clientY:py+30}));"
        "window.dispatchEvent(new MouseEvent('mouseup',{...base,buttons:0,clientX:px+80,clientY:py+30}));return true;"
    )
    flush_pending(automation)
    moved_multi = {e["node"]["id"]: e for e in mygo_call(automation, "Projects.GetCanvas", project)["nodes"]}
    for nid in (source, middle):
        assert abs(moved_multi[nid]["x"] - before_multi[nid]["x"]) > 20, (nid, before_multi[nid], moved_multi[nid])

    automation.eval(
        f"const p=document.querySelector('.react-flow__edge[data-id=\"{indep_edge}\"] .react-flow__edge-path'),"
        "pt=p.getPointAtLength(p.getTotalLength()/2),sc=new DOMPoint(pt.x,pt.y).matrixTransform(p.getScreenCTM());"
        "window.dispatchEvent(new Event('blur'));"
        "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Control',code:'ControlLeft',ctrlKey:true,bubbles:true,cancelable:true}));"
        "await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));"
        "p.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,view:window,button:0,ctrlKey:true,clientX:sc.x,clientY:sc.y}));"
        "await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));"
        "window.dispatchEvent(new KeyboardEvent('keyup',{key:'Control',code:'ControlLeft',bubbles:true,cancelable:true}));return true;"
    )
    check_sel_js = (
        f"return document.querySelector('.react-flow__edge[data-id=\"{indep_edge}\"]')?.classList.contains('selected')&&"
        "document.querySelectorAll('.react-flow__node.selected').length===2&&!!document.querySelector('[data-testid=canvas-multi-selection]');"
    )
    wait_for(automation, "", "independent edge + 2 selected nodes", condition=lambda: automation.eval(check_sel_js), timeout=5.0)

    # 多选成员的指针右键由多选菜单接管，且不改变当前选中集合
    context_menu(automation, f'[data-id="{source}"]')
    _wait_menu(automation, "selection-context-menu", "selection-context-copy")
    assert not exists(automation, "[data-testid=node-context-menu]")
    assert automation.eval("return document.querySelectorAll('.react-flow__node.selected').length===2;")
    _close_menu(automation, "selection-context-menu")

    automation.eval("const c=document.querySelector('.ticket-canvas');c.focus();c.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true}));return true;")
    _wait_menu(automation, "selection-context-menu", "selection-context-copy")
    assert automation.eval("return document.querySelector('[data-testid=selection-context-delete]').textContent.trim();") == "删除 2 个节点、1 条连线"
    before_edges = sorted(canvas_edges(automation))
    before_total = len(all_ids)
    click(automation, "[data-testid=selection-context-delete]")
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={before_total - 2}&&document.querySelectorAll('.react-flow__edge').length===0;", "selection batch delete")

    canvas_key(automation, "z", control=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={before_total}&&document.querySelectorAll('.react-flow__edge').length==={len(before_edges)};", "one-step selection undo")
    assert sorted(canvas_edges(automation)) == before_edges


def _verify_trusted_pointer_menus(automation: Automation, env: dict[str, str], source: str) -> None:
    """以隔离无头 mutter 的真实 evdev 指针验证原生菜单抑制、画布业务菜单与文本小卡拖动/右键"""
    selection_text = "复制选区正文0123456789abcdefghij"
    wait_for(
        automation,
        f"const p=document.querySelector('[data-id=\"{source}\"] .markdown-preview p');"
        f"return !!p&&(p.textContent??'').includes({json.dumps(selection_text)});",
        "trusted pointer selection text",
    )
    geometry = automation.eval(
        "const input=document.querySelector('[data-testid=project-name]'),ir=input.getBoundingClientRect();"
        "const ix=ir.left+ir.width/2,iy=ir.top+ir.height/2;"
        f"const para=document.querySelector('[data-id=\"{source}\"] .markdown-preview p');"
        "if(!para)throw new Error('missing selection paragraph');"
        "const pr=para.getBoundingClientRect(),px=pr.left+pr.width/2,py=pr.top+pr.height/2;"
        "const blankPoints=[];"
        "for(let fy=0.10;fy<=0.94;fy+=0.04)for(let fx=0.06;fx<=0.95;fx+=0.04){"
        "const x=innerWidth*fx,y=innerHeight*fy,hit=document.elementFromPoint(x,y);"
        "if(hit&&hit.classList&&hit.classList.contains('react-flow__pane'))blankPoints.push({x,y});}"
        "const pick=minGap=>blankPoints.find(({x,y})=>Math.hypot(x-ix,y-iy)>=minGap&&Math.hypot(x-px,y-py)>=minGap)||null;"
        "const safe=pick(350),menu=pick(180);if(!safe||!menu)throw new Error('missing blank pane point');"
        "const save=document.querySelector('[data-testid=save-status]');if(!save)throw new Error('missing save status');"
        "const sr=save.getBoundingClientRect(),sx=sr.left+sr.width/2,sy=sr.top+sr.height/2,hit=document.elementFromPoint(sx,sy);"
        "return {safe,menu,blankPoints,"
        "saveHit:!!hit&&!!hit.closest('[data-testid=save-status]'),"
        "saveOnPane:!!hit&&!!hit.closest('.react-flow__pane'),"
        "saveShell:!!save.closest('.hud-pill')&&!save.closest('input,button,textarea,select,a')};"
    )
    assert geometry["saveHit"] and not geometry["saveOnPane"] and geometry["saveShell"], geometry
    safe = (float(geometry["safe"]["x"]), float(geometry["safe"]["y"]))
    menu_point = (float(geometry["menu"]["x"]), float(geometry["menu"]["y"]))

    with RemoteDesktopSession(env) as rd:
        # 非文本桌面壳体由 preventDefault 阻止原生 GtkMenu，正对照证明 grab 未建立
        clear_pointer_log(automation)
        shell_point = rd.click_selector(automation, "[data-testid=save-status]", button=BTN_RIGHT)
        events = wait_pointer_event(automation, "pointerup", "shell contextmenu pointerup", button=2, point=shell_point)
        assert trusted_events(events, "pointerdown", 2, point=shell_point), events
        assert trusted_events(events, "contextmenu", 2, prevented=True, point=shell_point), events
        assert trusted_events(events, "pointerup", 2, point=shell_point), events
        assert not automation.eval("return !!document.querySelector('.ui-menu-popup');")
        clear_pointer_log(automation)
        rd.click_point(automation, safe[0], safe[1], button=BTN_LEFT)
        events = wait_pointer_event(automation, "click", "blank click after shell suppression", button=0, point=safe)
        for event_type in CLICK_SEQUENCE:
            assert trusted_events(events, event_type, 0, point=safe), (event_type, events)

        # 画布业务菜单由真实右键打开，再由菜单矩形外的预检画布空白点左键按下关闭
        clear_pointer_log(automation)
        rd.click_point(automation, menu_point[0], menu_point[1], button=BTN_RIGHT)
        wait_selector(automation, "[data-testid=canvas-context-menu]", "trusted canvas context menu")
        events = wait_pointer_event(automation, "pointerup", "canvas contextmenu pointerup", button=2, point=menu_point)
        assert trusted_events(events, "contextmenu", 2, prevented=True, point=menu_point), events
        assert trusted_events(events, "pointerup", 2, point=menu_point), events
        bounds = automation.eval(
            "const r=document.querySelector('[data-testid=canvas-context-menu]').getBoundingClientRect();"
            "return {l:r.left,t:r.top,r:r.right,b:r.bottom,vw:innerWidth,vh:innerHeight};"
        )
        assert bounds["l"] >= 0 and bounds["t"] >= 0 and bounds["r"] <= bounds["vw"] and bounds["b"] <= bounds["vh"], bounds
        outside = next(
            (
                (float(pt["x"]), float(pt["y"]))
                for pt in geometry["blankPoints"]
                if not (bounds["l"] - 24 <= pt["x"] <= bounds["r"] + 24 and bounds["t"] - 24 <= pt["y"] <= bounds["b"] + 24)
            ),
            None,
        )
        assert outside is not None, bounds
        rd.click_point(automation, outside[0], outside[1], button=BTN_LEFT)
        wait_selector(automation, "[data-testid=canvas-context-menu]", "canvas menu closed by outside press", absent=True)
        assert automation.eval(
            f"const hit=document.elementFromPoint({outside[0]},{outside[1]});"
            "return !!hit&&hit.classList.contains('react-flow__pane');"
        ), outside

        # 文本输入框放行原生菜单，空白点两次点击做负→正 grab 释放对照
        rd.click_selector(automation, "[data-testid=project-name]")
        wait_for(automation, "return document.activeElement===document.querySelector('[data-testid=project-name]');", "project name pointer focus")
        clear_pointer_log(automation)
        input_point = rd.click_selector(automation, "[data-testid=project-name]", button=BTN_RIGHT, x_fraction=0.4)
        events = wait_pointer_event(automation, "contextmenu", "native input contextmenu", button=2, point=input_point)
        assert trusted_events(events, "contextmenu", 2, prevented=False, point=input_point), events
        assert not trusted_events(events, "pointerup", 2), events
        assert not automation.eval("return !!document.querySelector('.ui-menu-popup');")
        assert_native_popup_dismissed(rd, automation, safe)

        # 画布文本小卡关闭卡内划选：可信指针拖过正文只移动节点，不产生文本选区
        select_state = automation.eval(
            f"const m=document.querySelector('[data-id=\"{source}\"] .markdown-preview'),s=getComputedStyle(m);"
            "return {userSelect:(s.userSelect||s.webkitUserSelect||s.getPropertyValue('-webkit-user-select')||s.getPropertyValue('user-select')||'').trim()};"
        )
        assert select_state == {"userSelect": "none"}, select_state
        before = automation.eval(
            f"const p=document.querySelector('[data-id=\"{source}\"] .markdown-preview p'),r=p.getBoundingClientRect(),"
            f"n=document.querySelector('[data-id=\"{source}\"]').getBoundingClientRect();"
            "return {sx:r.left+2,ex:r.right-2,y:r.top+r.height/2,nx:n.left,ny:n.top};"
        )
        rd.drag_pointer(automation, (before["sx"], before["y"]), (before["ex"], before["y"]))

        def card_dragged() -> dict[str, Any] | None:
            state = automation.eval(
                f"const n=document.querySelector('[data-id=\"{source}\"]').getBoundingClientRect();"
                "return {nx:n.left,ny:n.top,selection:window.getSelection()?.toString()??''};"
            )
            return state if abs(state["nx"] - before["nx"]) > 40 and state["selection"] == "" else None

        moved = wait_until(card_dragged, "trusted text card drag moves node without selection", timeout=5.0, interval=0.05)
        assert moved["selection"] == "", moved

        # 画布文本小卡普通右键：直接打开节点业务菜单并保持零选区
        card_point = automation.eval(
            f"const p=document.querySelector('[data-id=\"{source}\"] .markdown-preview p'),r=p.getBoundingClientRect(),"
            "x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);"
            f"return {{x,y,hitText:!!hit&&!!hit.closest('[data-id=\"{source}\"] .markdown-preview')}};"
        )
        assert card_point["hitText"], card_point
        menu_point_for_card = (float(card_point["x"]), float(card_point["y"]))
        clear_pointer_log(automation)
        rd.click_point(automation, menu_point_for_card[0], menu_point_for_card[1], button=BTN_RIGHT)
        wait_selector(automation, "[data-testid=node-context-menu]", "trusted text card context menu")
        events = wait_pointer_event(automation, "pointerup", "text card contextmenu pointerup", button=2, point=menu_point_for_card)
        assert trusted_events(events, "contextmenu", 2, prevented=True, point=menu_point_for_card), events
        assert trusted_events(events, "pointerup", 2, point=menu_point_for_card), events
        assert automation.eval("return (window.getSelection()?.toString()??'')==='';")
        _wait_menu(automation, "node-context-menu", "node-context-edit")
        _close_menu(automation, "node-context-menu")
        automation.eval("window.getSelection().removeAllRanges();return true;")


def _run_first(automation: Automation, _window: int, pid: int, temp_path: Path, env: dict[str, str], ctx: SuiteContext) -> tuple[str, dict[str, Any], dict[str, Any], dict[str, Any]]:
    project = create_project(automation, f"Canvas Authoring {time.strftime('%H%M%S')}")
    first_text = _verify_empty_canvas_guide(automation, temp_path)

    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=canvas-toolbar]');return t&&Math.abs(t.getBoundingClientRect().top+t.getBoundingClientRect().height/2-innerHeight/2)<2;",
        "centered left toolbar",
    )
    open_library(automation, "project")
    close_library(automation)

    image_node = add_node(automation, "image")
    video_node = add_node(automation, "video")
    audio_node = add_node(automation, "audio")
    for idx, kind in enumerate(("text", "image", "video", "audio")):
        add_node_at(automation, kind, 520, 330)
        assert len(node_ids(automation)) == 5 + idx
    for cnt in (7, 6, 5, 4):
        canvas_key(automation, "z", control=True)
        wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={cnt};", "context create undo")
    second_text = add_node_at(automation, "text", 620, 360)
    flush_pending(automation)
    second_layout = next(e for e in mygo_call(automation, "Projects.GetCanvas", project)["nodes"] if e["node"]["id"] == second_text)
    assert second_layout["x"] == 620 and second_layout["y"] == 360, second_layout

    _verify_tiptap_and_markdown(automation, project, first_text, env, ctx)
    undo_flow.verify_empty_media_first_fill_undo(automation, project, temp_path)
    _verify_drag_zindex_and_sync(automation, project, first_text, second_text, ((first_text, "text", 80, 45), (image_node, "image", -70, 40), (video_node, "video", 65, -35), (audio_node, "audio", -60, -40)), env)
    img_a, img_b = _verify_node_naming(automation, temp_path)
    mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0, "y": 0, "zoom": 1.0})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        "return Math.abs(Number(w.dataset.viewportX))<0.5&&Math.abs(Number(w.dataset.viewportY))<0.5&&Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "viewport reset for connections",
    )
    rest = [nid for nid in node_ids(automation) if nid not in (first_text, image_node, video_node)]
    conn_layout: list[tuple[str, float, float, int]] = [
        (first_text, 120, 140, 20),
        (image_node, 460, 140, 21),
        (video_node, 800, 140, 22),
    ]
    for idx, nid in enumerate(rest):
        conn_layout.append((nid, 120 + (idx % 3) * 320, 440 + (idx // 3) * 200, 10 + idx))
    _arrange_nodes(automation, project, conn_layout)
    time.sleep(0.25)
    _verify_connections(automation, first_text, image_node, video_node)
    _verify_trusted_port_drags(automation, env, first_text, image_node, video_node)
    _verify_menus_and_selection(automation, env, project, pid, first_text, image_node, img_a, img_b)
    _verify_trusted_pointer_menus(automation, env, first_text)
    verify_canvas_tool_modes(automation, env, ctx, project, img_a, img_b, first_text, temp_path)
    # 多选成员关系、保持/取消边界与成员端口整体隔离
    verify_multi_selection_boundaries(automation, env, project, img_b, img_a, first_text, video_node)
    # 聚合输出口批量连线、净增过滤、空间排序与单步撤销
    verify_aggregate_batch_wiring(automation, env, ctx, project, img_b, img_a, first_text, audio_node)
    verify_canvas_search(automation, env, project, first_text)
    resize_state = verify_node_resize(automation, env, project, temp_path)
    verify_canvas_copy_paste(automation, env, project, temp_path)
    verify_canvas_wire_create(automation, env, project)
    group_state = verify_canvas_groups(automation, env, project)

    deselect_canvas(automation)
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    flush_pending(automation)
    ctx.capture_scene(automation, "kurobako-scene-02-canvas-nodes.png")
    ctx.capture_screenshot(automation)
    snapshot = mygo_call(automation, "Projects.GetCanvas", project)
    automation.menu("文件", "退出 Kurobako")
    return project, snapshot, resize_state, group_state


def _normalize_canvas(canvas: dict[str, Any]) -> dict[str, Any]:
    def scrub(val: Any) -> Any:
        if isinstance(val, dict):
            return {k: (urlparse(v).path if k == "media_url" and isinstance(v, str) and v else scrub(v)) for k, v in val.items()}
        if isinstance(val, list):
            return [scrub(x) for x in val]
        return val

    return scrub(canvas)


def _run_restart(automation: Automation, _window: int, _pid: int, state: tuple[str, dict[str, Any], dict[str, Any], dict[str, Any]], temp_path: Path, env: dict[str, str]) -> None:
    project, snapshot, resize_state, group_state = state
    open_project(automation, project)
    expected_count = len(snapshot["nodes"])
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={expected_count};", "restored nodes")
    flush_pending(automation)
    actual = mygo_call(automation, "Projects.GetCanvas", project)
    assert _normalize_canvas(actual) == _normalize_canvas(snapshot), (actual, snapshot)
    for entry in actual["nodes"]:
        nid = entry["node"]["id"]
        assert _z_index(automation, nid) == entry["z_index"]
        wait_for(automation, f"return document.querySelector('[data-testid=node-name-label-floating-{nid}]')?.textContent==={json.dumps(entry['node']['name'])};", f"restored name {nid}")
    assert sorted(canvas_edges(automation)) == sorted(
        f"{ref['source_node_id']}->{entry['node']['id']}" for entry in snapshot["nodes"] for ref in entry["node"]["node_references"]
    )

    verify_node_resize_persisted(automation, project, resize_state, temp_path)
    verify_canvas_groups_persisted(automation, env, project, group_state)
    automation.menu("文件", "退出 Kurobako")


def run(ctx: SuiteContext) -> None:
    """运行域 2（空画布引导、节点创建/拖拽置顶/命名/IME、Tiptap 编辑、磁吸连线、右键菜单与框选撤销）双进程 E2E"""
    with ctx.make_temp_dir() as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(os.environ.copy(), temp_path / "config", temp_path / "data", socket_path, extra=ctx.extra_env)
        with isolated_desktop(temp_path, env, content_size="1280x860"):
            state = launch_and_run(
                ctx.app, env, socket_path, temp_path / "first.log",
                lambda a, w, p: _run_first(a, w, p, temp_path, env, ctx),
            )
            launch_and_run(
                ctx.app, env, socket_path, temp_path / "second.log",
                lambda a, w, p: _run_restart(a, w, p, state, temp_path, env),
            )
            desktop = (temp_path, env)
            verify_canvas_connection_feedback(ctx, desktop=desktop)
            for verify in (
                verify_canvas_search_short_viewport,
                verify_canvas_connection_visibility,
                verify_canvas_focused_connections,
                verify_canvas_rewire,
                verify_prompt_mention_link,
                verify_design_sheet_mention,
                verify_canvas_minimap,
            ):
                verify(ctx, desktop=desktop)
