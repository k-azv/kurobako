"""领域套件 2：空画布引导、节点创建/拖拽置顶/命名/IME、Tiptap、真实端口拖拽、WebKitGTK 原生右键菜单与共享画布双进程重启持久化"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Any
from urllib.parse import urlparse

from e2e import undo_flow
from e2e.canvas_connection_feedback import verify_canvas_connection_feedback
from e2e.canvas_copy_paste import verify_canvas_copy_paste
from e2e.canvas_groups import verify_canvas_groups, verify_canvas_groups_persisted
from e2e.canvas_pointer import marquee_around, verify_canvas_tool_modes
from e2e.canvas_resize_flow import verify_node_resize, verify_node_resize_persisted
from e2e.canvas_search import verify_canvas_search
from e2e.canvas_wire_create import verify_canvas_wire_create
from e2e.design_sheet_mention import verify_design_sheet_mention
from e2e.dom import (
    add_node, add_node_at, canvas_edges, canvas_key, click, close_config,
    close_library, close_text_editor, connect_nodes, create_project,
    deselect_canvas, drag_node, flush_pending, get_node,
    install_native_responses, mygo_call, node_context, node_ids, open_config,
    open_library, open_project, open_text_editor, press_escape,
    replace_editor_text, wait_edges_and_refs, wait_node_positions, wait_selector, wait_viewport_stable,
)
from e2e.harness import (
    CAP_TRUSTED_INPUT, CAP_WAYLAND_CLIPBOARD, Automation, SuiteContext,
    isolated_desktop, launch_and_run, make_app_env, wait_for, wait_until,
)
from e2e.media_fixtures import write_png
from e2e.prompt_mention_link import verify_prompt_mention_link
from e2e.remote_desktop import (
    BTN_LEFT, BTN_RIGHT, CLICK_SEQUENCE, RemoteDesktopSession,
    assert_native_popup_dismissed, clear_pointer_log,
    trusted_events, wait_pointer_event,
)

REQUIRED_CAPABILITIES: tuple[str, ...] = (CAP_TRUSTED_INPUT, CAP_WAYLAND_CLIPBOARD)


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
    wait_node_positions(
        automation,
        {nid: (float(x), float(y)) for nid, x, y, _ in placements},
        "arranged node positions",
    )


def _verify_empty_canvas_guide(automation: Automation) -> str:
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "empty canvas guide")
    click(automation, "[data-testid=empty-canvas-add]")
    wait_selector(automation, "[data-testid=add-text]", "empty canvas node menu")
    click(automation, "[data-testid=add-text]")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "first text node")
    wait_selector(automation, "[data-testid=empty-canvas-guide]", "guide close after creation", absent=True)
    return node_ids(automation)[0]


def _verify_tiptap_and_markdown(automation: Automation, text_node: str, ctx: SuiteContext) -> None:
    open_text_editor(automation, text_node)
    assert automation.eval("return document.getElementById('root').inert===true;")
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

    rich_md = "# 通知刷新\n\n***粗斜体*** 与 **加粗中的*斜体***\n\n> 引用第一段"
    mygo_call(automation, "Nodes.UpdateTextNodeBody", text_node, rich_md)
    wait_for(
        automation,
        f"const p=document.querySelector('[data-id=\"{text_node}\"] .markdown-preview');"
        "return !!p?.querySelector('h1')&&!!p?.querySelector('strong')&&!!p?.querySelector('blockquote');",
        "resourceChanged markdown preview",
    )
    open_text_editor(automation, text_node)
    wait_for(automation, "return !!document.querySelector('.text-editor-window .tiptap h1');", "markdown editor")
    ctx.capture_scene(automation, "kurobako-scene-05-text-editor.png")
    close_text_editor(automation)


def _verify_drag_zindex_and_sync(automation: Automation, project: str, first_text: str, second_text: str, env: dict[str, str]) -> None:
    def rect(nid: str) -> dict[str, float]:
        return automation.eval(f"const r=document.querySelector('[data-id=\"{nid}\"]').getBoundingClientRect();return {{left:r.left,top:r.top}};")

    r1, r2 = rect(first_text), rect(second_text)
    drag_node(automation, first_text, r2["left"] - r1["left"], r2["top"] - r1["top"], inspect=lambda: _assert_higher_z(automation, first_text, second_text))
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
        after_undo = mygo_call(automation, "Projects.GetCanvas", project)
        before_undo["project"].pop("updated_at", None)
        after_undo["project"].pop("updated_at", None)
        assert after_undo == before_undo, (after_undo, before_undo)
        undo_flow.verify_notice_click_after_pan(
            automation, second_text, f"已撤销：{second_name} · 移动节点", rd, open_config=False, label="move undo notice click"
        )
        undo_flow.verify_canvas_redo_shortcuts(automation, project, second_text, second_name, before_undo, after_drag, rd)


def _verify_node_naming(automation: Automation, temp_path: Path) -> tuple[str, str]:
    def set_name(nid: str, value: str) -> None:
        sel = f"[data-testid=node-name-input-floating-{nid}]"
        wait_selector(automation, sel, "floating node name input")
        automation.eval(
            f"const i=document.querySelector({json.dumps(sel)});i.focus();"
            f"Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,{json.dumps(value)});"
            f"i.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:{json.dumps(value)}}}));"
            "i.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
            f"i.dispatchEvent(new CompositionEvent('compositionend',{{bubbles:true,data:{json.dumps(value)}}}));"
            "i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true,cancelable:true}));return true;"
        )

    def wait_name(nid: str, name: str, auto: bool) -> None:
        wait_for(automation, f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(nid)});return n.name==={json.dumps(name)}&&n.name_is_auto==={str(auto).lower()};", f"stored name {name}")

    img_a = add_node(automation, "image")
    img_b = add_node(automation, "image")
    src1 = write_png(temp_path / "镜头原稿.png", 7, 4, (58, 86, 116))
    install_native_responses(automation, {"MediaFiles.ChooseImage": str(src1), "MediaFiles.ChooseMedia": str(src1)})
    node_context(automation, img_a, "node-context-import")
    wait_name(img_a, "镜头原稿", True)

    node_context(automation, img_a, "node-context-rename")
    set_name(img_a, "雨夜街道")
    wait_name(img_a, "雨夜街道", False)

    # 非空且手动命名的节点替换素材时保持既有名称
    src2 = write_png(temp_path / "覆盖原稿.png", 8, 4, (90, 120, 150))
    install_native_responses(automation, {"MediaFiles.ChooseImage": str(src2), "MediaFiles.ChooseMedia": str(src2)})
    node_context(automation, img_a, "node-context-replace")
    wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(img_a)})).media?.width===8;", "replaced media")
    wait_name(img_a, "雨夜街道", False)
    return img_a, img_b


def _verify_trusted_port_drags(
    automation: Automation, env: dict[str, str], source: str, middle: str, target: str
) -> None:
    """以真实指针验证端口起拖热区、正向/反向卡身落点与生成面板遮挡"""
    connect_nodes(automation, source, middle)
    wait_edges_and_refs(automation, 1, {middle: 1})
    connect_nodes(automation, middle, target)
    wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

    click(automation, "[data-testid=zoom-fit]")
    wait_viewport_stable(automation, "trusted port drags zoom-fit")
    for _ in range(2):
        prev_zoom = float(automation.eval("return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom);"))
        click(automation, "[data-testid=zoom-out]")
        wait_for(
            automation,
            f"return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)<{prev_zoom - 0.001};",
            "trusted port drags zoom-out step",
        )
        wait_viewport_stable(automation, "trusted port drags zoom-out")
    zoom = float(automation.eval("return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom);"))
    assert 0.5 < zoom < 0.95, zoom

    with RemoteDesktopSession(env) as rd:
        forward = automation.eval(
            f"const z=Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom),"
            f"h=document.querySelector('[data-id=\"{source}\"] .source'),card=document.querySelector('[data-id=\"{target}\"] .node-main-card');"
            "const hr=h.getBoundingClientRect(),cr=card.getBoundingClientRect();"
            "const sx=hr.left+hr.width/2,sy=hr.top+hr.height/2+9*z,ex=cr.right-9*z,ey=cr.top+cr.height/2+5*z;"
            "return {sx,sy,ex,ey,startHandle:document.elementFromPoint(sx,sy)===h};"
        )
        assert forward["startHandle"], forward
        rd.drag_pointer(automation, (forward["sx"], forward["sy"]), (forward["ex"], forward["ey"]))
        wait_edges_and_refs(automation, 3, {middle: 1, target: 2})
        canvas_key(automation, "z", control=True)
        wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

        reverse = automation.eval(
            f"const z=Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom),"
            f"h=document.querySelector('[data-id=\"{target}\"] .target'),card=document.querySelector('[data-id=\"{source}\"] .node-main-card');"
            "const hr=h.getBoundingClientRect(),cr=card.getBoundingClientRect();"
            "const sx=hr.left+hr.width/2,sy=hr.top+hr.height/2-9*z,ex=cr.left+cr.width/2,ey=cr.top+cr.height/2;"
            "return {sx,sy,ex,ey,startHandle:document.elementFromPoint(sx,sy)===h};"
        )
        assert reverse["startHandle"], reverse
        rd.drag_pointer(automation, (reverse["sx"], reverse["sy"]), (reverse["ex"], reverse["ey"]))
        wait_edges_and_refs(automation, 3, {middle: 1, target: 2})
        canvas_key(automation, "z", control=True)
        wait_edges_and_refs(automation, 2, {middle: 1, target: 1})

        open_config(automation, target)
        blocked = automation.eval(
            f"const h=document.querySelector('[data-id=\"{source}\"] .source'),"
            "dock=document.querySelector('[data-testid=node-configuration-dock]');"
            "const hr=h.getBoundingClientRect(),dr=dock.getBoundingClientRect();"
            "return {sx:hr.left+hr.width/2,sy:hr.top+hr.height/2,ex:dr.left+dr.width/2,ey:dr.top+dr.height/2};"
        )
        rd.drag_pointer(automation, (blocked["sx"], blocked["sy"]), (blocked["ex"], blocked["ey"]))
        time.sleep(0.25)  # allow-sleep: negative assertion verifying blocked drag adds no edge
        assert automation.eval("return document.querySelectorAll('.react-flow__edge').length===2;")
        close_config(automation)

    click(automation, "[data-testid=zoom-level]")
    wait_for(automation, "const w=document.querySelector('[data-testid=\"workspace\"]');return Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;", "viewport restored after trusted port drags")


def _verify_trusted_pointer_menus(automation: Automation, env: dict[str, str], source: str) -> None:
    """以隔离无头 mutter 的真实 evdev 指针验证原生右键菜单放行/抑制、业务菜单与文本小卡拖动/右键"""
    selection_text = "复制选区正文0123456789abcdefghij"
    mygo_call(automation, "Nodes.UpdateTextNodeBody", source, selection_text)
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
        "return {safe,menu,blankPoints};"
    )
    safe = (float(geometry["safe"]["x"]), float(geometry["safe"]["y"]))
    menu_point = (float(geometry["menu"]["x"]), float(geometry["menu"]["y"]))

    with RemoteDesktopSession(env) as rd:
        # 非文本桌面壳体抑制原生 GtkMenu
        clear_pointer_log(automation)
        shell_point = rd.click_selector(automation, "[data-testid=save-status]", button=BTN_RIGHT)
        events = wait_pointer_event(automation, "pointerup", "shell contextmenu pointerup", button=2, point=shell_point)
        assert trusted_events(events, "contextmenu", 2, prevented=True, point=shell_point), events
        assert not automation.eval("return !!document.querySelector('.ui-menu-popup');")
        clear_pointer_log(automation)
        rd.click_point(automation, safe[0], safe[1], button=BTN_LEFT)
        events = wait_pointer_event(automation, "click", "blank click after shell suppression", button=0, point=safe)
        for event_type in CLICK_SEQUENCE:
            assert trusted_events(events, event_type, 0, point=safe), (event_type, events)

        # 画布业务菜单由真实右键打开，点击外部空白点关闭
        rd.click_point(automation, menu_point[0], menu_point[1], button=BTN_RIGHT)
        wait_selector(automation, "[data-testid=canvas-context-menu]", "trusted canvas context menu")
        bounds = automation.eval(
            "const r=document.querySelector('[data-testid=canvas-context-menu]').getBoundingClientRect();"
            "return {l:r.left,t:r.top,r:r.right,b:r.bottom};"
        )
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

        # 文本输入框放行原生菜单并核验 grab 释放
        rd.click_selector(automation, "[data-testid=project-name]")
        wait_for(automation, "return document.activeElement===document.querySelector('[data-testid=project-name]');", "project name pointer focus")
        clear_pointer_log(automation)
        input_point = rd.click_selector(automation, "[data-testid=project-name]", button=BTN_RIGHT, x_fraction=0.4)
        events = wait_pointer_event(automation, "contextmenu", "native input contextmenu", button=2, point=input_point)
        assert trusted_events(events, "contextmenu", 2, prevented=False, point=input_point), events
        assert not trusted_events(events, "pointerup", 2), events
        assert_native_popup_dismissed(rd, automation, safe)

        # 文本小卡拖过正文只移动节点不产生选区；右键打开业务菜单
        before = automation.eval(
            f"const p=document.querySelector('[data-id=\"{source}\"] .markdown-preview p'),r=p.getBoundingClientRect(),"
            f"n=document.querySelector('[data-id=\"{source}\"]').getBoundingClientRect();"
            "return {sx:r.left+2,ex:r.right-2,y:r.top+r.height/2,nx:n.left,ny:n.top};"
        )
        rd.drag_pointer(automation, (before["sx"], before["y"]), (before["ex"], before["y"]))
        wait_until(
            lambda: (
                abs(automation.eval(f"return document.querySelector('[data-id=\"{source}\"]').getBoundingClientRect().left;") - before["nx"]) > 40
                and automation.eval("return window.getSelection()?.toString()??'';") == ""
            ),
            "trusted text card drag moves node without selection",
            timeout=5.0,
            interval=0.05,
        )
        card_point = automation.eval(
            f"const p=document.querySelector('[data-id=\"{source}\"] .markdown-preview p'),r=p.getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        clear_pointer_log(automation)
        rd.click_point(automation, float(card_point["x"]), float(card_point["y"]), button=BTN_RIGHT)
        wait_selector(automation, "[data-testid=node-context-menu]", "trusted text card context menu", visible=True)
        card_pt = (float(card_point["x"]), float(card_point["y"]))
        events = wait_pointer_event(automation, "contextmenu", "text card contextmenu", button=2, point=card_pt)
        assert trusted_events(events, "contextmenu", 2, prevented=True, point=card_pt), events
        press_escape(automation)
        wait_selector(automation, "[data-testid=node-context-menu]", "node context menu closed", absent=True)
        clear_pointer_log(automation)
        rd.click_point(automation, safe[0], safe[1], button=BTN_LEFT)
        events = wait_pointer_event(automation, "click", "blank click after text card menu", button=0, point=safe)
        for event_type in CLICK_SEQUENCE:
            assert trusted_events(events, event_type, 0, point=safe), (event_type, events)


def _verify_selection_delete_undo(automation: Automation, env: dict[str, str], node_a: str, node_b: str) -> None:
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node.selected').length===0"
        "&&!document.querySelector('[data-multi-selected=\"true\"]');",
        "selection cleared before connect",
    )
    click(automation, "[data-testid=zoom-fit]")
    wait_viewport_stable(automation, "selection delete zoom-fit")
    connect_nodes(automation, node_a, node_b)
    wait_for(automation, f"return !!document.querySelector('.react-flow__edge[data-id=\"{node_a}->{node_b}\"]');", "selection delete edge")
    total_before = len(node_ids(automation))
    edges_before = sorted(canvas_edges(automation))
    marquee_around(automation, env, [node_a, node_b])
    wait_for(automation, "return document.querySelectorAll('.react-flow__node.selected').length===2;", "two selected for batch delete")
    canvas_key(automation, "Delete")
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={total_before - 2};", "batch delete nodes")
    canvas_key(automation, "z", control=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={total_before};", "one-step undo batch delete")
    assert sorted(canvas_edges(automation)) == edges_before


def _run_first(automation: Automation, _window: int, _pid: int, temp_path: Path, env: dict[str, str], ctx: SuiteContext) -> tuple[str, dict[str, Any], dict[str, Any], dict[str, Any]]:
    project = create_project(automation, f"Canvas Authoring {time.strftime('%H%M%S')}")
    first_text = _verify_empty_canvas_guide(automation)
    open_library(automation, "project")
    close_library(automation)

    image_node = add_node(automation, "image")
    video_node = add_node(automation, "video")
    second_text = add_node_at(automation, "text", 620, 360)
    flush_pending(automation)

    _verify_tiptap_and_markdown(automation, first_text, ctx)
    _verify_drag_zindex_and_sync(automation, project, first_text, second_text, env)
    img_a, img_b = _verify_node_naming(automation, temp_path)

    mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0, "y": 0, "zoom": 1.0})
    _arrange_nodes(
        automation,
        project,
        [
            (first_text, 120, 140, 20),
            (image_node, 460, 140, 21),
            (video_node, 800, 140, 22),
            (second_text, 120, 440, 10),
            (img_a, 460, 440, 11),
            (img_b, 800, 440, 12),
        ],
    )
    wait_viewport_stable(automation, "arranged nodes viewport stable")
    _verify_trusted_port_drags(automation, env, first_text, image_node, video_node)
    _verify_trusted_pointer_menus(automation, env, first_text)
    verify_canvas_tool_modes(automation, env, img_a, img_b)
    _verify_selection_delete_undo(automation, env, img_a, img_b)

    verify_canvas_search(automation, env, project)
    resize_state = verify_node_resize(automation, env, project, temp_path)
    verify_canvas_copy_paste(automation, env, project, temp_path)
    verify_canvas_connection_feedback(automation, env, project)
    verify_canvas_wire_create(automation, env, project)
    verify_prompt_mention_link(automation, temp_path, env, project)
    verify_design_sheet_mention(automation, temp_path, project)
    group_state = verify_canvas_groups(automation, env, project)

    deselect_canvas(automation)
    click(automation, "[data-testid=zoom-fit]")
    wait_viewport_stable(automation, "final zoom-fit before screenshot")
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
    """运行域 2 双进程共享画布 E2E（冷启 2 进程：主流程 + 重启持久化校验）"""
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
