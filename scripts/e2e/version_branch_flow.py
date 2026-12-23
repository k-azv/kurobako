"""多版本选择/右键菜单/查看器交互原语与版本拉出独立节点桌面 E2E 闭环"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from . import dom, harness
from .media_fixtures import write_png
from .remote_desktop import KEY_Y, KEY_Z, RemoteDesktopSession
from .undo_flow import el_click


def node_versions(automation: harness.Automation, node_id: str) -> list[dict[str, Any]]:
    return dom.mygo_call(automation, "Nodes.ListNodeVersions", node_id)


def generate_version(
    automation: harness.Automation, node_id: str, expected_count: int, label: str
) -> list[dict[str, Any]]:
    dom.click(automation, "[aria-label=生成]")

    def _ready() -> list[dict[str, Any]] | None:
        node = dom.get_node(automation, node_id)
        versions = node_versions(automation, node_id)
        if (
            node["version_count"] == expected_count
            and len(versions) == expected_count
            and node["current_asset_id"]
            and node["selected_version_id"] == versions[-1]["id"]
        ):
            return versions
        return None

    versions = harness.wait_until(_ready, label, timeout=40.0)
    dom.wait_node_lock(automation, node_id, locked=False)
    return versions


def open_config(automation: harness.Automation, node_id: str) -> None:
    dom.open_config(automation, node_id, click_fraction=(0.82, 0.18))


def ensure_strip(automation: harness.Automation, node_id: str) -> None:
    if not dom.exists(automation, f"[data-testid=version-strip-{node_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{node_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{node_id}]", f"version strip {node_id}")


def pointer_version_click(
    automation: harness.Automation, selector: str, *, double: bool = False, interval_ms: int = 70
) -> None:
    automation.eval(
        f"const target=document.querySelector({json.dumps(selector)});if(!target)throw new Error('missing pointer target '+{json.dumps(selector)});"
        "target.focus({preventScroll:true});target.scrollIntoView({block:'nearest',inline:'nearest'});"
        "const rect=target.getBoundingClientRect();let x=0,y=0,hit=null;"
        "for(const [fx,fy] of [[0.32,0.42],[0.5,0.5],[0.22,0.28],[0.5,0.28]]){"
        "x=rect.left+rect.width*fx;y=rect.top+rect.height*fy;const c=document.elementFromPoint(x,y);if(c&&target.contains(c)){hit=c;break;}}"
        "if(!hit)throw new Error('pointer target obscured');"
        "const b={bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y};"
        "const send=d=>{const p={...b,detail:d,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "hit.dispatchEvent(new PointerEvent('pointerdown',{...p,buttons:1}));hit.dispatchEvent(new MouseEvent('mousedown',{...b,detail:d,buttons:1}));"
        "hit.dispatchEvent(new PointerEvent('pointerup',p));hit.dispatchEvent(new MouseEvent('mouseup',{...b,detail:d}));"
        "hit.dispatchEvent(new MouseEvent('click',{...b,detail:d}));};"
        f"send(1);if({str(double).lower()}){{await new Promise(res=>setTimeout(res,{interval_ms}));send(2);hit.dispatchEvent(new MouseEvent('dblclick',{{...b,detail:2}}));}}"
        "return true;"
    )


def press_shift_f10(automation: harness.Automation, selector: str) -> None:
    res = automation.eval(
        "const open=document.querySelector('.ui-menu-popup');"
        "if(open){(document.activeElement||open).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));"
        "await new Promise(res=>setTimeout(res,100));}"
        f"const t=document.querySelector({json.dumps(selector)});if(!t)throw new Error('missing context target '+{json.dumps(selector)});"
        "const f=t.querySelector('.version-thumbnail-select')||t.querySelector('.audio-version-play')||t;"
        "f.focus();const ev=new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true});t.dispatchEvent(ev);return ev.defaultPrevented;"
    )
    assert res, (selector, res)


def pointer_contextmenu(automation: harness.Automation, selector: str) -> None:
    res = automation.eval(
        f"const t=document.querySelector({json.dumps(selector)});if(!t)throw new Error('missing context target '+{json.dumps(selector)});"
        "const r=t.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);"
        "if(!hit||!t.contains(hit))throw new Error('context target obscured');"
        "const ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:x,clientY:y});"
        "hit.dispatchEvent(ev);return ev.defaultPrevented;"
    )
    assert res, (selector, res)


def wait_menu(automation: harness.Automation, first_test_id: str = "version-context-preview") -> None:
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=version-context-menu]')&&document.activeElement?.getAttribute('data-testid')==={json.dumps(first_test_id)};",
        "version context menu",
    )


def _node_flow_box(automation: harness.Automation, project_id: str, node_id: str) -> dict[str, float]:
    canvas = dom.mygo_call(automation, "Projects.GetCanvas", project_id)
    entry = next(item for item in canvas["nodes"] if item["node"]["id"] == node_id)
    node = entry["node"]
    width = 224.0
    if node["type"] == "audio":
        height = 64.0
    elif (media := node.get("media")) and media.get("width", 0) > 0 and media.get("height", 0) > 0:
        height = width * (float(media["height"]) / float(media["width"]))
    else:
        height = 126.0
    return {"x": float(entry["x"]), "y": float(entry["y"]), "width": width, "height": height}


def _assert_no_box_overlap(automation: harness.Automation, project_id: str, target_id: str) -> dict[str, float]:
    canvas = dom.mygo_call(automation, "Projects.GetCanvas", project_id)
    target = _node_flow_box(automation, project_id, target_id)
    for item in canvas["nodes"]:
        other_id = item["node"]["id"]
        if other_id == target_id:
            continue
        other = _node_flow_box(automation, project_id, other_id)
        overlap = (
            target["x"] < other["x"] + other["width"]
            and target["x"] + target["width"] > other["x"]
            and target["y"] < other["y"] + other["height"]
            and target["y"] + target["height"] > other["y"]
        )
        assert not overlap, (target_id, target, other_id, other)
    return target


def _safe_drag_start(
    automation: harness.Automation, selector: str, blocked_selector: str, *, fx: float = 0.32, fy: float = 0.5
) -> tuple[float, float]:
    pt = automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing drag source '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),x=r.left+r.width*{fx},y=r.top+r.height*{fy},hit=document.elementFromPoint(x,y);"
        f"if(!hit||!el.contains(hit))throw new Error('drag source obscured '+{json.dumps(selector)});"
        f"if(hit.closest({json.dumps(blocked_selector)}))throw new Error('drag source hits blocked control');"
        "return {x,y};"
    )
    return (float(pt["x"]), float(pt["y"]))


def _assert_pane_drop_point(automation: harness.Automation, x: float, y: float) -> dict[str, float]:
    info = automation.eval(
        f"const el=document.elementFromPoint({x},{y});"
        "const pane=document.querySelector('.react-flow__pane');"
        "const pr=pane?.getBoundingClientRect();"
        "const blocked=el?.closest('[data-version-selector],.node-configuration,.canvas-toolbar,.canvas-view-controls,.workspace-top-hud,[data-testid=\"workspace-settings-button\"],.canvas-search-bar,.ui-menu-popup,.canvas-bottom-feedback,[role=dialog],[role=menu]');"
        f"const inside=Boolean(pr&&{x}>=pr.left&&{x}<=pr.right&&{y}>=pr.top&&{y}<=pr.bottom);"
        "const w=document.querySelector('[data-testid=workspace]');"
        f"return {{inside,onPane:Boolean(el?.closest('.react-flow__pane')),blocked:Boolean(blocked),vx:Number(w.dataset.viewportX),vy:Number(w.dataset.viewportY),zoom:Number(w.dataset.viewportZoom)}};"
    )
    assert info["inside"] and info["onPane"] and not info["blocked"], (x, y, info)
    return {"x": (x - info["vx"]) / info["zoom"], "y": (y - info["vy"]) / info["zoom"]}


def _wait_strip_settled(automation: harness.Automation, node_id: str) -> None:
    dom.wait_selector(automation, f"[data-testid=version-strip-{node_id}]", f"version strip {node_id}")
    harness.wait_for(
        automation,
        f"const s=document.querySelector('[data-testid=version-strip-{node_id}]');"
        "return Boolean(s)&&s.dataset.transitioning!=='true'&&getComputedStyle(s).opacity==='1'"
        "&&s.getAnimations({subtree:true}).every(a=>a.playState!=='running');",
        f"version strip {node_id} settled",
    )


def _branch_config_signature(config: dict[str, Any]) -> dict[str, Any]:
    return {
        "provider_id": config["provider_id"],
        "model_id": config["model_id"],
        "input_mode": config["input_mode"],
        "prompt": config["prompt"],
        "params": config["params"],
        "references": [
            (r["id"], r["kind"], r.get("asset_id", ""), r.get("source_node_id", ""), r.get("role", ""))
            for r in config["references"]
        ],
    }


def _wait_new_node(automation: harness.Automation, before_ids: set[str], label: str) -> str:
    return harness.wait_until(
        lambda: next(iter(diff), None) if len(diff := set(dom.node_ids(automation)) - before_ids) == 1 else None,
        label,
        timeout=10.0,
    )


def verify_version_branch_to_node(
    automation: harness.Automation, provider_id: str, temp_path: Path, env: dict[str, str]
) -> None:
    """验收图片版本条与音频抽屉真实指针拖出、菜单连续无重叠拉出、配方恢复、大查看器拉出交接与撤销/重做闭环"""
    project_id = dom.create_project(automation, "生成版本拉出验收")
    dom.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "const w=document.querySelector('[data-testid=workspace]');return Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "branch project zoom 1.0",
    )

    upstream_text = dom.add_node_at(automation, "text", 84, 160)
    ref_node = dom.add_node_at(automation, "image", 84, 380)
    extra_target = dom.add_node_at(automation, "image", 84, 600)
    img_src = dom.add_node_at(automation, "image", 340, 160)
    aud_src = dom.add_node_at(automation, "audio", 340, 460)
    downstream_img = dom.add_node_at(automation, "image", 980, 140)

    dom.open_text_editor(automation, upstream_text)
    dom.type_in_editor(automation, "上游分支参考")
    dom.close_text_editor(automation)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(upstream_text)})).text_body.includes('上游分支参考');",
        "branch upstream text body",
    )

    ref_path = write_png(temp_path / "media" / "branch-ref.png", 320, 180, (92, 140, 188))
    ref_asset = dom.import_node_media(automation, ref_node, ref_path)
    dom.connect_nodes(automation, upstream_text, img_src)
    dom.connect_nodes(automation, img_src, downstream_img)
    dom.wait_edges_and_refs(automation, 2, {img_src: 1, downstream_img: 1})

    open_config(automation, img_src)
    dom.choose_model(automation, provider_id, "image-01")
    dom.click_text(automation, ".configuration-mode-tabs button", "参考生图")
    dom.wait_config(automation, img_src, lambda d: d["input_mode"] == "reference", "branch img reference mode")
    dom.click(automation, "[aria-label=添加参考素材]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "branch reference picker")
    dom.click(automation, "[data-testid=reference-tab-project]")
    dom.wait_selector(automation, f"[data-testid=reference-asset-{ref_asset}]", "branch project asset")
    dom.click(automation, f"[data-testid=reference-asset-{ref_asset}]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "branch reference picker close", absent=True)
    dom.wait_config(
        automation,
        img_src,
        lambda d: any(r["kind"] == "independent_asset" and r["asset_id"] == ref_asset for r in d["references"]),
        "branch independent ref",
    )
    dom.set_prompt(automation, "分支版本一提示词")
    dom.insert_prompt_ref(automation, "branch-ref")
    dom.wait_config(
        automation,
        img_src,
        lambda d: dom.config_prompt_text(d) == "分支版本一提示词" and len(dom.config_prompt_refs(d)) == 1,
        "branch img v1 config",
    )
    generate_version(automation, img_src, 1, "branch img v1")

    ref_slot_id = next(s["id"] for s in dom.get_config(automation, img_src)["references"] if s.get("asset_id") == ref_asset)
    el_click(automation, f'[data-testid=prompt-ref-pill][data-slot-id="{ref_slot_id}"] [data-testid=prompt-ref-remove]')
    dom.wait_config(automation, img_src, lambda d: len(dom.config_prompt_refs(d)) == 0, "branch remove ref pill")
    el_click(automation, f'[data-slot-asset="{ref_asset}"] .reference-slot-remove')
    dom.wait_config(
        automation,
        img_src,
        lambda d: all(r["kind"] != "independent_asset" for r in d["references"]),
        "branch remove ref slot",
    )
    dom.set_prompt(automation, "分支版本二提示词")
    if not dom.exists(automation, "[data-testid=configuration-toggle-prompt_optimizer]"):
        dom.click(automation, "[data-testid=configuration-parameters-trigger]")
        dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "branch param popover")
    dom.click(automation, "[data-testid=configuration-toggle-prompt_optimizer]")
    if dom.exists(automation, "[data-testid=configuration-parameter-popover]"):
        dom.click(automation, "[data-testid=configuration-parameters-trigger]")
        dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "branch param popover close", absent=True)
    dom.wait_config(
        automation,
        img_src,
        lambda d: dom.config_prompt_text(d) == "分支版本二提示词" and d["params"].get("prompt_optimizer") == "true",
        "branch img v2 config",
    )
    img_v1, img_v2 = generate_version(automation, img_src, 2, "branch img v2")
    dom.close_config(automation)

    open_config(automation, aud_src)
    dom.choose_model(automation, provider_id, "speech-2.8-turbo")
    dom.set_prompt(automation, "音频分支一")
    dom.wait_config(automation, aud_src, lambda d: dom.config_prompt_text(d) == "音频分支一", "branch aud v1 prompt")
    generate_version(automation, aud_src, 1, "branch aud v1")
    dom.set_prompt(automation, "音频分支二")
    dom.wait_config(automation, aud_src, lambda d: dom.config_prompt_text(d) == "音频分支二", "branch aud v2 prompt")
    aud_v1, _aud_v2 = generate_version(automation, aud_src, 2, "branch aud v2")
    dom.close_config(automation)

    baseline_edges = {f"{upstream_text}->{img_src}", f"{img_src}->{downstream_img}"}
    assert set(dom.canvas_edges(automation)) == baseline_edges

    # 1) 真实虚拟指针从图片版本条缩略图拖出并等待超过 600ms
    ensure_strip(automation, img_src)
    _wait_strip_settled(automation, img_src)
    src_img_before = dom.get_node(automation, img_src)
    src_img_versions_before = [v["id"] for v in node_versions(automation, img_src)]
    nodes_before = set(dom.node_ids(automation))
    img_drop_flow = _assert_pane_drop_point(automation, 1080.0, 380.0)
    with RemoteDesktopSession(env) as rd:
        img_start = _safe_drag_start(
            automation,
            f'[data-testid=version-strip-{img_src}] [data-version-id="{img_v1["id"]}"] .version-thumbnail-select',
            ".version-apply,.version-delete,.version-collapse",
        )
        rd.drag_pointer(automation, img_start, (1080.0, 380.0), steps=10)
        time.sleep(0.75)
        drag_img_id = _wait_new_node(automation, nodes_before, "image version dragged to canvas")
        assert not dom.exists(automation, "[data-testid=version-switch-dialog]"), "drag must not open switch dialog"
        assert not dom.exists(automation, "[data-testid=media-viewer]"), "drag must not open media viewer"
        assert dom.exists(automation, f"[data-testid=version-strip-{img_src}]"), "source image strip must stay open"
        src_img_after = dom.get_node(automation, img_src)
        assert src_img_after["selected_version_id"] == src_img_before["selected_version_id"]
        assert src_img_after["current_asset_id"] == src_img_before["current_asset_id"]
        assert [v["id"] for v in node_versions(automation, img_src)] == src_img_versions_before
        assert set(dom.canvas_edges(automation)) == baseline_edges
        drag_img_node = dom.get_node(automation, drag_img_id)
        assert drag_img_node["name"] == f"{src_img_before['name']} V1" and drag_img_node["name_is_auto"] is True, drag_img_node
        assert drag_img_node["current_asset_id"] == img_v1["output_asset_id"]
        assert (
            drag_img_node["selected_version_id"] == ""
            and drag_img_node["version_count"] == 0
            and drag_img_node["next_version_number"] == 1
        )
        assert drag_img_node["type_locked"] is True and not drag_img_node["node_references"]
        drag_img_box = _node_flow_box(automation, project_id, drag_img_id)
        assert abs(drag_img_box["x"] - (img_drop_flow["x"] - drag_img_box["width"] / 2)) <= 3.5, (drag_img_box, img_drop_flow)
        assert abs(drag_img_box["y"] - (img_drop_flow["y"] - drag_img_box["height"] / 2)) <= 3.5, (drag_img_box, img_drop_flow)

        # 2) 真实虚拟指针从音频底部抽屉版本行拖出并等待超过 600ms
        dom.click(automation, f"[data-testid=version-trigger-{aud_src}]")
        dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{aud_src}]", "branch audio drawer")
        time.sleep(0.45)
        src_aud_before = dom.get_node(automation, aud_src)
        src_aud_versions_before = [v["id"] for v in node_versions(automation, aud_src)]
        nodes_before_aud = set(dom.node_ids(automation))
        aud_drop_flow = _assert_pane_drop_point(automation, 1080.0, 560.0)
        aud_start = _safe_drag_start(
            automation,
            f'[data-testid=audio-version-drawer-{aud_src}] .audio-version-track[data-version-id="{aud_v1["id"]}"] .audio-version-wave',
            ".audio-version-play,.version-apply,.version-delete,.audio-version-collapse",
            fx=0.5,
            fy=0.5,
        )
        rd.drag_pointer(automation, aud_start, (1080.0, 560.0), steps=10)
        time.sleep(0.75)
        drag_aud_id = _wait_new_node(automation, nodes_before_aud, "audio version dragged to canvas")
        assert not dom.exists(automation, "[data-testid=version-switch-dialog]"), "audio drag must not open switch dialog"
        assert not dom.exists(automation, "[data-testid=media-viewer]"), "audio drag must not open media viewer"
        assert dom.exists(automation, f"[data-testid=audio-version-drawer-{aud_src}]"), "audio drawer must stay open"
        src_aud_after = dom.get_node(automation, aud_src)
        assert src_aud_after["selected_version_id"] == src_aud_before["selected_version_id"]
        assert [v["id"] for v in node_versions(automation, aud_src)] == src_aud_versions_before
        assert set(dom.canvas_edges(automation)) == baseline_edges
        drag_aud_node = dom.get_node(automation, drag_aud_id)
        assert (
            drag_aud_node["type"] == "audio"
            and drag_aud_node["name"] == f"{src_aud_before['name']} V1"
            and drag_aud_node["name_is_auto"] is True
        ), drag_aud_node
        assert (
            drag_aud_node["current_asset_id"] == aud_v1["output_asset_id"]
            and drag_aud_node["version_count"] == 0
            and drag_aud_node["next_version_number"] == 1
        )
        drag_aud_box = _node_flow_box(automation, project_id, drag_aud_id)
        assert abs(drag_aud_box["x"] - (aud_drop_flow["x"] - 112.0)) <= 3.5, (drag_aud_box, aud_drop_flow)
        assert abs(drag_aud_box["y"] - (aud_drop_flow["y"] - 32.0)) <= 3.5, (drag_aud_box, aud_drop_flow)

    # 3) 版本右键菜单连续两次拉出：右侧自动无重叠排布与可点击底部轻提示定位
    ensure_strip(automation, img_src)
    _wait_strip_settled(automation, img_src)
    src_img_box = _node_flow_box(automation, project_id, img_src)

    nodes_before_m1 = set(dom.node_ids(automation))
    pointer_contextmenu(automation, f'[data-version-id="{img_v1["id"]}"]')
    wait_menu(automation)
    dom.click(automation, "[data-testid=version-context-branch]")
    menu_img_1 = _wait_new_node(automation, nodes_before_m1, "first menu branch node")
    menu_img_1_name = dom.get_node(automation, menu_img_1)["name"]
    assert menu_img_1_name == f"{src_img_before['name']} V1 2", menu_img_1_name
    box_m1 = _assert_no_box_overlap(automation, project_id, menu_img_1)
    assert box_m1["x"] >= src_img_box["x"] + src_img_box["width"] + 35.0, (box_m1, src_img_box)
    assert dom.exists(automation, f"[data-testid=version-strip-{img_src}]")
    harness.wait_for(
        automation,
        f"const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON'&&n.textContent.includes({json.dumps(f'已将 V1 拉出为独立节点「{menu_img_1_name}」')});",
        "first menu branch notice",
    )

    nodes_before_m2 = set(dom.node_ids(automation))
    press_shift_f10(automation, f'[data-version-id="{img_v2["id"]}"]')
    wait_menu(automation)
    dom.click(automation, "[data-testid=version-context-branch]")
    menu_img_2 = _wait_new_node(automation, nodes_before_m2, "second menu branch node")
    menu_img_2_name = dom.get_node(automation, menu_img_2)["name"]
    assert menu_img_2_name == f"{src_img_before['name']} V2", menu_img_2_name
    box_m2 = _assert_no_box_overlap(automation, project_id, menu_img_2)
    assert box_m2["x"] >= src_img_box["x"] + src_img_box["width"] + 35.0, (box_m2, src_img_box)
    assert dom.exists(automation, f"[data-testid=version-strip-{img_src}]")
    harness.wait_for(
        automation,
        f"const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON'&&n.textContent.includes({json.dumps(f'已将 V2 拉出为独立节点「{menu_img_2_name}」')});",
        "second menu branch notice",
    )
    dom.click(automation, "[data-testid=canvas-notice]")
    harness.wait_for(
        automation,
        "const s=[...document.querySelectorAll('.react-flow__node.selected')].map(e=>e.dataset.id);"
        f"return s.length===1&&s[0]==={json.dumps(menu_img_2)}&&!document.querySelector('[data-testid=node-configuration-dock]');",
        "menu branch notice locates second node",
    )

    # 4) 展开新节点生成面板核验 Asset Metadata 历史配方、存活独立参考槽位及独立连线/编辑
    open_config(automation, drag_img_id)
    restored_cfg = dom.get_config(automation, drag_img_id)
    assert dom.config_prompt_text(restored_cfg) == "分支版本一提示词", restored_cfg
    assert restored_cfg["model_id"] == "image-01" and restored_cfg["input_mode"] == "reference", restored_cfg
    assert restored_cfg["params"].get("prompt_optimizer") == "false", restored_cfg
    restored_ref = next(
        r for r in restored_cfg["references"] if r["kind"] == "independent_asset" and r["asset_id"] == ref_asset
    )
    assert any(t.get("slot_id") == restored_ref["id"] for t in dom.config_prompt_refs(restored_cfg)), restored_cfg
    assert dom.exists(automation, f'[data-testid=node-configuration-dock] [data-slot-asset="{ref_asset}"]')
    assert dom.exists(
        automation, f'[data-testid=node-configuration-dock] [data-testid=prompt-ref-pill][data-slot-id="{restored_ref["id"]}"]'
    )
    dom.set_prompt(automation, "独立节点后续微调")
    dom.wait_config(
        automation, drag_img_id, lambda d: dom.config_prompt_text(d) == "独立节点后续微调", "branched node editable"
    )
    assert dom.config_prompt_text(dom.get_config(automation, img_src)) == "分支版本二提示词"
    dom.close_config(automation)
    dom.flush_pending(automation)
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before branch connect")
    dom.connect_nodes(automation, drag_img_id, extra_target)
    try:
        dom.wait_edges_and_refs(automation, 3, {img_src: 1, downstream_img: 1, extra_target: 1})
    except AssertionError as cause:
        raise AssertionError(
            f"branch connect failed: edges={dom.canvas_edges(automation)} "
            f"src_refs={dom.get_node(automation, img_src)['node_references']} "
            f"down_refs={dom.get_node(automation, downstream_img)['node_references']} "
            f"extra_refs={dom.get_node(automation, extra_target)['node_references']} "
            f"extra_cfg={dom.get_config(automation, extra_target)['references']} "
            f"drag_id={drag_img_id} extra_id={extra_target}"
        ) from cause
    assert baseline_edges.issubset(set(dom.canvas_edges(automation)))

    # 5) 共用大查看器历史预览拉出并交接底部可点击轻提示
    ensure_strip(automation, img_src)
    _wait_strip_settled(automation, img_src)
    pointer_version_click(automation, f'[data-version-id="{img_v1["id"]}"] .version-thumbnail-select', double=True)
    dom.wait_selector(automation, "[data-testid=viewer-branch-version]", "viewer branch button", visible=True)
    assert not automation.eval("return Boolean(document.querySelector('[data-testid=viewer-branch-version]')?.disabled);")
    nodes_before_viewer = set(dom.node_ids(automation))
    dom.click(automation, "[data-testid=viewer-branch-version]")
    viewer_img_id = _wait_new_node(automation, nodes_before_viewer, "viewer branched node created")
    viewer_img_name = dom.get_node(automation, viewer_img_id)["name"]
    harness.wait_for(
        automation,
        "const f=document.querySelector('[data-testid=viewer-branch-feedback]');"
        f"return Boolean(document.querySelector('[data-testid=media-viewer]'))&&f?.getAttribute('role')==='status'&&f.dataset.state==='branched'&&f.textContent.includes({json.dumps(f'已将 V1 拉出为独立节点「{viewer_img_name}」')});",
        "viewer branch feedback stays open",
    )
    viewer_box = _assert_no_box_overlap(automation, project_id, viewer_img_id)
    assert viewer_box["x"] >= src_img_box["x"] + src_img_box["width"] + 35.0, (viewer_box, src_img_box)
    dom.close_viewer(automation)
    harness.wait_for(
        automation,
        f"const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON'&&n.textContent.includes({json.dumps(f'已将 V1 拉出为独立节点「{viewer_img_name}」')});",
        "viewer branch notice handoff",
    )
    dom.click(automation, "[data-testid=canvas-notice]")
    harness.wait_for(
        automation,
        "const s=[...document.querySelectorAll('.react-flow__node.selected')].map(e=>e.dataset.id);"
        f"return s.length===1&&s[0]==={json.dumps(viewer_img_id)}&&!document.querySelector('[data-testid=node-configuration-dock]');",
        "viewer handoff notice locates node",
    )

    # 6) 真实 Ctrl+Z 撤销拉出与 Ctrl+Shift+Z / Ctrl+Y 重做复活
    dom.flush_pending(automation)
    viewer_node_snap = dom.get_node(automation, viewer_img_id)
    viewer_cfg_snap = _branch_config_signature(dom.get_config(automation, viewer_img_id))
    expected_edges_after = baseline_edges | {f"{drag_img_id}->{extra_target}"}
    with RemoteDesktopSession(env) as rd:
        if not automation.eval("return document.hasFocus();"):
            rd.press_tab()
            harness.wait_for(automation, "return document.hasFocus();", "focus before branch undo")
        rd.press_keycode(KEY_Z, ctrl=True)
        dom.wait_selector(automation, f'[data-id="{viewer_img_id}"]', "undo viewer branch removes node", absent=True)
        assert expected_edges_after.issubset(set(dom.canvas_edges(automation)))
        assert dom.get_node(automation, img_src)["selected_version_id"] == src_img_before["selected_version_id"]

        rd.press_keycode(KEY_Z, shift=True, ctrl=True)
        dom.wait_selector(automation, f'[data-id="{viewer_img_id}"]', "Ctrl+Shift+Z revives branched node")
        revived_shift = dom.get_node(automation, viewer_img_id)
        revived_shift_box = _node_flow_box(automation, project_id, viewer_img_id)
        assert revived_shift["id"] == viewer_img_id and revived_shift["name"] == viewer_node_snap["name"]
        assert revived_shift["current_asset_id"] == viewer_node_snap["current_asset_id"]
        assert abs(revived_shift_box["x"] - viewer_box["x"]) < 0.5 and abs(revived_shift_box["y"] - viewer_box["y"]) < 0.5
        assert _branch_config_signature(dom.get_config(automation, viewer_img_id)) == viewer_cfg_snap

        rd.press_keycode(KEY_Z, ctrl=True)
        dom.wait_selector(automation, f'[data-id="{viewer_img_id}"]', "second undo removes branched node", absent=True)
        rd.press_keycode(KEY_Y, ctrl=True)
        dom.wait_selector(automation, f'[data-id="{viewer_img_id}"]', "Ctrl+Y revives branched node")
        revived_y = dom.get_node(automation, viewer_img_id)
        revived_y_box = _node_flow_box(automation, project_id, viewer_img_id)
        assert revived_y["id"] == viewer_img_id and revived_y["name"] == viewer_node_snap["name"]
        assert revived_y["current_asset_id"] == viewer_node_snap["current_asset_id"]
        assert abs(revived_y_box["x"] - viewer_box["x"]) < 0.5 and abs(revived_y_box["y"] - viewer_box["y"]) < 0.5
        assert _branch_config_signature(dom.get_config(automation, viewer_img_id)) == viewer_cfg_snap
