"""真实无头桌面验证画布多节点带连线复制粘贴、跨功能同步、paste_nodes 撤销重做与外部图片剪贴板覆盖"""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import time
from urllib.request import urlopen

from .canvas_pointer import marquee_around
from .dom import (
    add_node,
    canvas_edges,
    close_config,
    close_text_editor,
    connect_nodes,
    exists,
    flush_pending,
    get_node,
    install_native_responses,
    mygo_call,
    node_context,
    node_ids,
    open_text_editor,
    rename_node,
    replace_editor_text,
    set_input,
    wait_selector,
)
from .harness import Automation, stop_process, wait_for, wait_until
from .media_fixtures import write_png
from .remote_desktop import (
    KEY_C,
    KEY_ESC,
    KEY_F,
    KEY_V,
    KEY_Z,
    RemoteDesktopSession,
    read_png_rgb,
)


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _click_blank_pane(automation: Automation, rd: RemoteDesktopSession) -> None:
    blank = automation.eval(
        "for(const [fx,fy] of [[0.5,0.18],[0.82,0.18],[0.18,0.18],[0.5,0.72],[0.82,0.68],[0.2,0.72]]){"
        "const x=innerWidth*fx,y=innerHeight*fy,h=document.elementFromPoint(x,y);"
        "if(h&&h.classList.contains('react-flow__pane'))return {x,y};}"
        "throw new Error('no blank pane point available');"
    )
    rd.click_point(automation, float(blank["x"]), float(blank["y"]))


def _arrange_fixture(automation: Automation, project: str, cp_text: str, cp_img: str) -> None:
    existing_nodes = mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
    base_y = (
        max(
            (entry["y"] + max(entry["height"], 180.0))
            for entry in existing_nodes
            if entry["node"]["id"] not in (cp_text, cp_img)
        )
        + 260.0
    )
    mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": cp_text, "x": 180.0, "y": base_y, "z_index": 80},
            {"id": cp_img, "x": 540.0, "y": base_y, "z_index": 81},
        ],
    )
    flush_pending(automation)
    target_vx = 1280.0 / 2.0 - (180.0 + 540.0 + 224.0) / 2.0
    target_vy = 860.0 / 2.0 - (base_y + 70.0)
    mygo_call(automation, "Projects.UpdateViewport", project, {"x": target_vx, "y": target_vy, "zoom": 1.0})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        f"return Math.abs(Number(w.dataset.viewportX)-({target_vx}))<1"
        f"&&Math.abs(Number(w.dataset.viewportY)-({target_vy}))<1"
        "&&Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "copy/paste viewport positioned",
    )
    for nid, (px, py) in ((cp_text, (180.0, base_y)), (cp_img, (540.0, base_y))):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{nid}\"]')).transform);"
            f"return Math.abs(m.m41-{px})<0.5&&Math.abs(m.m42-{py})<0.5;",
            f"copy/paste fixture layout {nid}",
        )


def verify_canvas_copy_paste(
    automation: Automation, env: dict[str, str], project: str, temp_path: Path
) -> None:
    """真实无头桌面闭环：多节点带连线复制粘贴、跨功能同步、paste_nodes 撤销重做与外部图片剪贴板覆盖"""
    wl_copy = shutil.which("wl-copy")
    if not wl_copy:
        raise RuntimeError("canvas copy/paste E2E requires wl-copy")

    if exists(automation, "[data-testid=node-configuration-dock]"):
        close_config(automation)

    cp_text = add_node(automation, "text")
    open_text_editor(automation, cp_text)
    replace_editor_text(automation, "复制前正文")
    flush_pending(automation)
    close_text_editor(automation)
    rename_node(automation, cp_text, "拷贝源文案")

    cp_img = add_node(automation, "image")
    src_png = write_png(temp_path / "copy-source.png", 11, 7, (64, 150, 210))
    assert mygo_call(automation, "Nodes.GetNode", cp_img)["current_asset_id"] == ""
    install_native_responses(
        automation, {"MediaFiles.ChooseImage": str(src_png), "MediaFiles.ChooseMedia": str(src_png)}
    )
    node_context(automation, cp_img, "node-context-import")
    wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(cp_img)});"
        "return Boolean(n.current_asset_id&&n.media?.width===11&&n.media?.height===7);",
        "copy source image imported",
    )
    rename_node(automation, cp_img, "拷贝源画面")

    _arrange_fixture(automation, project, cp_text, cp_img)
    connect_nodes(automation, cp_text, cp_img)
    src_edge = f"{cp_text}->{cp_img}"
    wait_for(
        automation,
        f"if(!document.querySelector('.react-flow__edge[data-id=\"{src_edge}\"]'))return false;"
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(cp_img)})).node_references"
        f".some(r=>r.source_node_id==={json.dumps(cp_text)});",
        "copy/paste fixture internal edge",
    )

    src_text_node = get_node(automation, cp_text)
    src_img_node = get_node(automation, cp_img)
    assets_before = len(mygo_call(automation, "Assets.ListProjectAssets", project))
    nodes_before = set(node_ids(automation))
    edges_before = set(canvas_edges(automation))

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        _click_blank_pane(automation, rd)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "clean selection before copy",
        )
        marquee_around(automation, env, [cp_text, cp_img], rd=rd)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2"
            "&&!!document.querySelector('[data-testid=canvas-multi-selection]');",
            "copy source multi-selection",
        )
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        rd.press_keycode(KEY_C, ctrl=True)
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-notice]')?.textContent?.includes('已复制 2 个节点')===true;",
            "copied 2 nodes notice",
        )
        copied_token = mygo_call(automation, "MediaFiles.ReadCanvasClipboardToken")
        assert isinstance(copied_token, str) and copied_token != "", f"expected non-empty clipboard token, got {copied_token!r}"

        # 在画布按真实 Ctrl+V 粘贴带内部连线的独立副本
        rd.press_keycode(KEY_V, ctrl=True)
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before) + 2}"
            f"&&document.querySelectorAll('.react-flow__edge').length==={len(edges_before) + 1};",
            "pasted nodes and internal edge",
        )
        created_ids = sorted(set(node_ids(automation)) - nodes_before)
        assert len(created_ids) == 2, created_ids
        created_nodes = {nid: get_node(automation, nid) for nid in created_ids}
        copy_text_id = next(nid for nid, node in created_nodes.items() if node["type"] == "text")
        copy_img_id = next(nid for nid, node in created_nodes.items() if node["type"] == "image")
        copy_text, copy_img = created_nodes[copy_text_id], created_nodes[copy_img_id]
        copy_edge = f"{copy_text_id}->{copy_img_id}"

        selected_now = automation.eval(
            "return [...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id).sort();"
        )
        assert selected_now == created_ids, (selected_now, created_ids)
        assert automation.eval("return document.querySelectorAll('.react-flow__edge.selected').length;") == 0
        assert not exists(automation, "[data-testid=node-configuration-dock]")
        assert copy_text["name"] == "拷贝源文案 副本" and copy_text["name_is_auto"] is True, copy_text
        assert copy_img["name"] == "拷贝源画面 副本" and copy_img["name_is_auto"] is True, copy_img
        assert copy_img["current_asset_id"] == src_img_node["current_asset_id"], (copy_img, src_img_node)
        assert copy_img["selected_version_id"] == "" and copy_img["version_count"] == 0, copy_img
        assert (
            copy_text["current_asset_id"] != ""
            and copy_text["current_asset_id"] != src_text_node["current_asset_id"]
            and copy_text["text_body"] == "复制前正文"
        ), (copy_text, src_text_node)
        assert len(mygo_call(automation, "Assets.ListProjectAssets", project)) == assets_before
        assert copy_edge in canvas_edges(automation) and src_edge in canvas_edges(automation)
        assert [ref["source_node_id"] for ref in copy_img["node_references"]] == [copy_text_id], copy_img["node_references"]

        # 跨功能同步核验：小地图、连线显示「仅当前节点」与画布节点搜索
        wait_for(
            automation,
            f"return [{json.dumps(copy_text_id)},{json.dumps(copy_img_id)}].every(id=>{{"
            "const el=document.querySelector('[data-minimap-node-id=\"'+id+'\"]');"
            "return Boolean(el&&Number(el.getAttribute('width'))>0&&Number(el.getAttribute('height'))>0);});",
            "minimap includes pasted copies",
        )
        rd.click_selector(automation, "[data-testid=canvas-connection-visibility-trigger]")
        wait_selector(automation, "[data-testid=canvas-connection-visibility-menu]", "copy visibility menu", visible=True)
        rd.click_selector(automation, "[data-testid=canvas-connection-visibility-focused]")
        wait_selector(automation, "[data-testid=canvas-connection-visibility-menu]", "copy visibility menu closed", absent=True)
        wait_for(
            automation,
            "const e=[...document.querySelectorAll('.react-flow__edge')].map(el=>el.getAttribute('data-id')).sort();"
            f"return JSON.stringify(e)===JSON.stringify([{json.dumps(copy_edge)}]);",
            "focused mode shows auto-selected copy edge only",
        )
        rd.click_selector(automation, "[data-testid=canvas-connection-visibility-trigger]")
        wait_selector(automation, "[data-testid=canvas-connection-visibility-menu]", "copy visibility menu restore", visible=True)
        rd.click_selector(automation, "[data-testid=canvas-connection-visibility-all]")
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=canvas-connection-visibility-menu]')"
            "&&!document.querySelector('.ui-menu-popup')"
            f"&&document.querySelectorAll('.react-flow__edge').length==={len(edges_before) + 1};",
            "all mode restores all edges and closes menu after copy check",
        )

        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        rd.press_keycode(KEY_F, ctrl=True)
        wait_selector(automation, "[data-testid=canvas-search-input]", "copy search input", visible=True)
        set_input(automation, "canvas-search-input", "拷贝源画面 副本")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 1'"
            f"&&document.querySelector('[data-id=\"{copy_img_id}\"] .canvas-node')?.dataset.searchMatch==='current';",
            "search indexes copied node name",
        )
        rd.press_keycode(KEY_ESC)
        wait_selector(automation, "[data-testid=canvas-search-bar]", "copy search closed", absent=True)

        # 立即验收 paste_nodes 整批原子撤销与按原标识重做
        undo_state = mygo_call(automation, "Undo.State", project)
        assert undo_state["next_kind"] == "paste_nodes", undo_state
        pasted_layouts = {
            entry["node"]["id"]: entry
            for entry in mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
            if entry["node"]["id"] in created_ids
        }
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before)}"
            f"&&document.querySelectorAll('.react-flow__edge').length==={len(edges_before)};",
            "paste_nodes undo removes copies and edge",
        )
        assert copy_text_id not in node_ids(automation) and copy_img_id not in node_ids(automation)
        assert src_edge in canvas_edges(automation)
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-notice]')?.textContent?.includes('已撤销：粘贴节点')===true;",
            "paste_nodes undo notice",
        )
        redo_state = mygo_call(automation, "Undo.State", project)
        assert redo_state["next_redo_kind"] == "paste_nodes", redo_state

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before) + 2}"
            f"&&document.querySelectorAll('.react-flow__edge').length==={len(edges_before) + 1};",
            "paste_nodes redo restores copies and edge",
        )
        restored_ids = sorted(set(node_ids(automation)) - nodes_before)
        assert restored_ids == created_ids, (restored_ids, created_ids)
        assert copy_edge in canvas_edges(automation)
        restored_layouts = {
            entry["node"]["id"]: entry
            for entry in mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
            if entry["node"]["id"] in created_ids
        }
        for nid in created_ids:
            for key in ("x", "y", "width", "height"):
                assert abs(restored_layouts[nid][key] - pasted_layouts[nid][key]) < 0.01, (
                    nid,
                    key,
                    restored_layouts[nid],
                    pasted_layouts[nid],
                )
            assert restored_layouts[nid]["node"]["name"] == pasted_layouts[nid]["node"]["name"]
            assert restored_layouts[nid]["node"]["current_asset_id"] == pasted_layouts[nid]["node"]["current_asset_id"]
        wait_for(
            automation,
            "const n=document.querySelector('[data-testid=canvas-notice]');"
            "return Boolean(n&&n.tagName==='BUTTON'&&n.textContent?.includes('已重做：')&&n.textContent?.includes('粘贴节点'));",
            "paste_nodes redo notice",
        )

        # 用真实外部图片覆盖系统剪贴板所有权后按 Ctrl+V，断言外部图片完成粘贴且未误贴旧节点副本
        ext_color = (224, 72, 48)
        ext_png = write_png(temp_path / "external-overwrite.png", 13, 9, ext_color)
        with ext_png.open("rb") as ext_handle:
            wl_proc = subprocess.Popen(
                [wl_copy, "--type", "image/png", "--foreground"],
                stdin=ext_handle,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                env=env,
                start_new_session=True,
            )
        try:
            def _clipboard_overwritten() -> bool:
                if wl_proc.poll() is not None:
                    stderr = wl_proc.stderr.read().decode(errors="replace") if wl_proc.stderr else ""
                    raise AssertionError(f"wl-copy exited early ({wl_proc.returncode}): {stderr}")
                return mygo_call(automation, "MediaFiles.ReadCanvasClipboardToken") == ""

            wait_until(_clipboard_overwritten, "external image overwrites canvas clipboard token", timeout=5.0, interval=0.05)
            _click_blank_pane(automation, rd)
            wait_for(
                automation,
                "return document.querySelectorAll('.react-flow__node.selected').length===0;",
                "deselect before external image paste",
            )
            nodes_before_ext = set(node_ids(automation))
            edges_before_ext = set(canvas_edges(automation))
            automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
            rd.press_keycode(KEY_V, ctrl=True)
            wait_for(
                automation,
                f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before_ext) + 1};",
                "external image pasted as new node",
            )
            assert set(canvas_edges(automation)) == edges_before_ext
            ext_node_id = next(iter(set(node_ids(automation)) - nodes_before_ext))
            ext_node = get_node(automation, ext_node_id)
            assert ext_node["type"] == "image" and "副本" not in ext_node["name"], ext_node
            assert ext_node["media"]["width"] == 13 and ext_node["media"]["height"] == 9, ext_node
            wait_for(
                automation,
                f"const img=document.querySelector('[data-id=\"{ext_node_id}\"] .image-preview img');"
                "return Boolean(img&&img.complete&&img.naturalWidth===13&&img.naturalHeight===9"
                "&&img.src.startsWith('http://127.0.0.1:'));",
                "external pasted image rendered",
            )
            img_url = str(automation.eval(f"return document.querySelector('[data-id=\"{ext_node_id}\"] .image-preview img').src;"))
            served_path = temp_path / "external-served.png"
            with urlopen(img_url, timeout=5) as resp:
                served_path.write_bytes(resp.read())
            served_w, served_h, served_rgb = read_png_rgb(served_path)
            assert (served_w, served_h) == (13, 9), (served_w, served_h)
            px_idx = (4 * served_w + 6) * 3
            got_rgb = (served_rgb[px_idx], served_rgb[px_idx + 1], served_rgb[px_idx + 2])
            assert all(abs(a - b) <= 2 for a, b in zip(got_rgb, ext_color)), (got_rgb, ext_color)
        finally:
            stop_process(wl_proc)
            if wl_proc.stderr is not None:
                wl_proc.stderr.close()
