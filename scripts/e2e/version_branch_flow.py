"""多版本选择/右键菜单/查看器交互原语与版本拉出独立节点桌面 E2E 闭环"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from . import dom, harness
from .remote_desktop import RemoteDesktopSession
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


def _wait_new_node(automation: harness.Automation, before_ids: set[str], label: str) -> str:
    return harness.wait_until(
        lambda: next(iter(diff), None) if len(diff := set(dom.node_ids(automation)) - before_ids) == 1 else None,
        label,
        timeout=10.0,
    )


def verify_version_branch_to_node(
    automation: harness.Automation,
    project_id: str,
    provider_id: str,
    img_src: str,
    img_v1: dict[str, Any],
    ref_asset: str,
    env: dict[str, str],
) -> str:
    """在当前项目中验收 1 次图片版本条真实指针拖出独立节点并核验资产与历史配方落盘"""
    dom.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "const w=document.querySelector('[data-testid=workspace]');return Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "branch project zoom 1.0",
    )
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

    open_config(automation, drag_img_id)
    restored_cfg = dom.get_config(automation, drag_img_id)
    assert dom.config_prompt_text(restored_cfg) == "版本一提示词", restored_cfg
    assert restored_cfg["provider_id"] == provider_id and restored_cfg["model_id"] == "image-01", restored_cfg
    assert restored_cfg["input_mode"] == "reference" and restored_cfg["params"].get("prompt_optimizer") == "false", restored_cfg
    restored_ref = next(
        r for r in restored_cfg["references"] if r["kind"] == "independent_asset" and r["asset_id"] == ref_asset
    )
    assert any(t.get("slot_id") == restored_ref["id"] for t in dom.config_prompt_refs(restored_cfg)), restored_cfg
    assert dom.exists(automation, f'[data-testid=node-configuration-dock] [data-slot-asset="{ref_asset}"]')
    dom.close_config(automation)
    dom.flush_pending(automation)
    return drag_img_id
