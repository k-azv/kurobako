"""图片编辑桌面 E2E 共享无下划线辅助函数（供 image_annotate_flow、image_angle_flow 与 image_editing 套件复用）"""

from __future__ import annotations

import json
from typing import Any

from e2e import dom
from e2e.harness import Automation, wait_for
from e2e.media_editor_helpers import boxes_overlap, ensure_focus, rects_overlap
from e2e.remote_desktop import RemoteDesktopSession

VIS_TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
VIS_MENU = "[data-testid=canvas-connection-visibility-menu]"
VIS_ALL = "[data-testid=canvas-connection-visibility-all]"
VIS_FOCUSED = "[data-testid=canvas-connection-visibility-focused]"
VIS_HIDDEN = "[data-testid=canvas-connection-visibility-hidden]"

__all__ = [
    "VIS_ALL",
    "VIS_FOCUSED",
    "VIS_HIDDEN",
    "VIS_MENU",
    "VIS_TRIGGER",
    "boxes_overlap",
    "click_editor_footer_button",
    "ensure_focus",
    "install_new_edge_probe",
    "open_node_viewer",
    "rects_overlap",
    "select_visibility",
    "wait_editor_ready",
    "wait_new_edge_probe_gone",
]


def select_visibility(
    automation: Automation, rd: RemoteDesktopSession, item: str, label: str
) -> None:
    rd.click_selector(automation, VIS_TRIGGER)
    dom.wait_selector(automation, VIS_MENU, "connection visibility menu", visible=True)
    rd.click_selector(automation, item)
    dom.wait_selector(automation, VIS_MENU, "connection visibility menu close", absent=True)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(VIS_TRIGGER)})?.getAttribute('aria-label')==={json.dumps(label)};",
        f"connection visibility {label}",
    )


def wait_editor_ready(
    automation: Automation,
    expected_w: int,
    expected_h: int,
    overlay_selector: str,
    label: str,
) -> None:
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", f"{label} stage", visible=True)
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=image-editor-stage] img');"
        f"return Boolean(img&&img.complete&&img.naturalWidth==={expected_w}&&img.naturalHeight==={expected_h});",
        f"{label} CORS image decoded",
        timeout=10.0,
    )
    dom.wait_selector(automation, overlay_selector, f"{label} overlay mounted", visible=True)
    assert dom.exists(automation, ".image-editor-checkerboard"), "transparent checkerboard missing"
    assert not dom.exists(automation, ".image-editor-error-banner"), "unexpected editor error banner"


def click_editor_footer_button(automation: Automation, rd: RemoteDesktopSession, text: str) -> None:
    rect = automation.eval(
        f"const btn=[...document.querySelectorAll('.image-editor-footer button')]"
        f".find(b=>b.textContent.trim()==={json.dumps(text)});"
        f"if(!btn)throw new Error('missing footer button '+{json.dumps(text)});"
        "btn.scrollIntoView({block:'nearest',inline:'nearest'});"
        "const r=btn.getBoundingClientRect();"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    rd.click_point(automation, float(rect["x"]), float(rect["y"]))


def install_new_edge_probe(automation: Automation, source_id: str) -> None:
    prefix = json.dumps(f"{source_id}->")
    automation.eval(
        f"const prefix={prefix};"
        "const probe={edgeId:null,seen:null,fadingAt:null,gone:null};"
        "const check=()=>{const el=probe.edgeId"
        "?document.querySelector('.react-flow__edge[data-id=\"'+probe.edgeId+'\"]')"
        ":document.querySelector('.react-flow__edge[data-id^=\"'+prefix+'\"]');"
        "if(el){const recent=el.classList.contains('is-recently-created'),"
        "fading=el.classList.contains('is-recently-created-fading');"
        "if(recent||fading){if(!probe.edgeId)probe.edgeId=el.getAttribute('data-id');"
        "if(probe.seen===null)probe.seen=performance.now();"
        "if(fading&&probe.fadingAt===null)probe.fadingAt=performance.now();}}"
        "else if(probe.seen!==null&&probe.gone===null){probe.gone=performance.now();}};"
        "const mo=new MutationObserver(check);"
        "window.__derivedEdgeProbe={probe,mo};"
        "mo.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});"
        "check();return true;"
    )


def wait_new_edge_probe_gone(automation: Automation, label: str) -> dict[str, Any]:
    wait_for(
        automation,
        "const s=window.__derivedEdgeProbe;return Boolean(s&&s.probe.edgeId&&s.probe.gone!==null);",
        label,
        timeout=5.0,
        interval=0.03,
    )
    probe = automation.eval(
        "const s=window.__derivedEdgeProbe;if(!s)return null;s.mo.disconnect();"
        "delete window.__derivedEdgeProbe;return s.probe;"
    )
    assert probe is not None, label
    return probe


def open_node_viewer(automation: Automation, node_id: str) -> None:
    card_rect = dom.rect_of(automation, f'[data-id="{node_id}"] .node-main-card')
    dom.double_click(
        automation,
        f'[data-id="{node_id}"] .node-main-card',
        point=(card_rect["left"] + card_rect["width"] * 0.8, card_rect["top"] + card_rect["height"] * 0.2),
    )
    dom.wait_selector(automation, "[data-testid=media-viewer]", "media viewer opened", visible=True)
