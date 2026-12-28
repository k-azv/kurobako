"""图片涂鸦与批注、查看器 8 圆钮双区锚定及多语言/窄视口布局 E2E 共享流程"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from e2e import db, dom, providers
from e2e.harness import Automation, SuiteContext, wait_for
from e2e.i18n_checks import assert_no_cjk
from e2e.media_fixtures import sha256_hex, write_png
from e2e.remote_desktop import (
    BTN_LEFT,
    KEY_A,
    KEY_ENTER,
    KEY_ESC,
    KEY_O,
    KEY_R,
    KEY_T,
    KEY_Z,
    RemoteDesktopSession,
    read_png_rgba,
)


VIS_TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
VIS_MENU = "[data-testid=canvas-connection-visibility-menu]"
VIS_ALL = "[data-testid=canvas-connection-visibility-all]"
VIS_FOCUSED = "[data-testid=canvas-connection-visibility-focused]"
VIS_HIDDEN = "[data-testid=canvas-connection-visibility-hidden]"


def _count_changed_pixels(
    before: bytes,
    after: bytes,
    width: int,
    height: int,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    *,
    threshold: int = 24,
) -> int:
    cx0 = max(0, min(width - 1, x0))
    cy0 = max(0, min(height - 1, y0))
    cx1 = max(cx0 + 1, min(width, x1))
    cy1 = max(cy0 + 1, min(height, y1))
    changed = 0
    for y in range(cy0, cy1):
        row_base = y * width * 4
        for x in range(cx0, cx1):
            idx = row_base + x * 4
            if (
                abs(after[idx] - before[idx]) >= threshold
                or abs(after[idx + 1] - before[idx + 1]) >= threshold
                or abs(after[idx + 2] - before[idx + 2]) >= threshold
                or abs(after[idx + 3] - before[idx + 3]) >= threshold
            ):
                changed += 1
    return changed


def _rects_overlap(a: dict[str, float], b: dict[str, float], tol: float = 0.5) -> bool:
    return (
        a["left"] < b["right"] - tol
        and a["right"] > b["left"] + tol
        and a["top"] < b["bottom"] - tol
        and a["bottom"] > b["top"] + tol
    )


def boxes_overlap(a: dict[str, float], b: dict[str, float]) -> bool:
    return not (
        a["x"] + a["width"] <= b["x"]
        or b["x"] + b["width"] <= a["x"]
        or a["y"] + a["height"] <= b["y"]
        or b["y"] + b["height"] <= a["y"]
    )


def ensure_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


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


def _wait_annotate_editor_ready(automation: Automation, expected_w: int, expected_h: int) -> None:
    wait_editor_ready(
        automation, expected_w, expected_h, "[data-testid=image-annotate-svg]", "annotate editor"
    )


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


def _read_annotation_count(automation: Automation) -> int:
    text = dom.text_of(automation, "[data-testid=image-annotate-count]")
    digits = "".join(ch for ch in text if ch.isdigit())
    assert digits, f"unexpected annotate count readout: {text!r}"
    return int(digits)


def _wait_viewer_settled(automation: Automation, label: str) -> None:
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=media-viewer]');"
        "if(!v)return false;"
        "const slot=document.querySelector('.viewer-inspector-slot');"
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const running=v.getAnimations({subtree:true}).some(a=>a.playState==='running');"
        "if(running)return false;"
        "if(slot&&slot.dataset.metadataOpen==='true'){"
        "if(!panel)return false;"
        "if(Number(getComputedStyle(panel).opacity)<0.99)return false;}"
        "return true;",
        f"{label} animations settled",
        timeout=8.0,
    )


def assert_viewer_orbs_and_drawer(
    automation: Automation,
    label: str,
    *,
    open_drawer: bool = True,
    expected_orb_labels: list[str] | None = None,
) -> dict[str, Any]:
    """断言单图查看器 6 枚舞台动作圆钮与 2 枚常驻圆钮全部可见且互不重叠，展开信息抽屉后两区工具与标题零重叠且无截断"""
    dom.wait_selector(automation, "[data-testid=media-viewer]", f"{label} viewer", visible=True)
    _wait_viewer_settled(automation, f"{label} viewer initial")

    def _measure_orbs() -> dict[str, Any]:
        return automation.eval(
            r"""
            const viewer = document.querySelector("[data-testid=media-viewer]");
            const vr = viewer.getBoundingClientRect();
            const stageTools = document.querySelector("[data-testid=viewer-stage-tools]");
            const stageChrome = document.querySelector(".viewer-stage-chrome");
            const toolBtns = [...stageTools.querySelectorAll("button")];
            const chromeBtns = [...stageChrome.querySelectorAll("button")];
            const mapBtn = (btn) => {
              const r = btn.getBoundingClientRect();
              const cs = getComputedStyle(btn);
              return {
                testid: btn.getAttribute("data-testid") || "",
                label: (btn.getAttribute("aria-label") || btn.textContent || "").trim(),
                left: r.left, right: r.right, top: r.top, bottom: r.bottom,
                width: r.width, height: r.height,
                opacity: Number(cs.opacity),
                visible: cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) > 0.9 && r.width > 0 && r.height > 0,
              };
            };
            const toRect = (el) => {
              const r = el.getBoundingClientRect();
              return {left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height};
            };
            return {
              viewer: toRect(viewer),
              stageTools: toRect(stageTools),
              stageChrome: toRect(stageChrome),
              toolsOpacity: Number(getComputedStyle(stageTools).opacity),
              chromeOpacity: Number(getComputedStyle(stageChrome).opacity),
              toolButtons: toolBtns.map(mapBtn),
              chromeButtons: chromeBtns.map(mapBtn),
            };
            """
        )

    automation.eval(
        "const v=document.querySelector('[data-testid=media-viewer]');"
        "if(v){v.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse'}));"
        "v.dispatchEvent(new PointerEvent('pointerenter',{bubbles:false,pointerType:'mouse'}));}"
        "return true;"
    )
    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=viewer-stage-tools]');"
        "const c=document.querySelector('.viewer-stage-chrome');"
        "return Boolean(t&&c&&Number(getComputedStyle(t).opacity)>0.9&&Number(getComputedStyle(c).opacity)>0.9);",
        f"{label} viewer orbs visible",
    )
    before = _measure_orbs()
    assert len(before["toolButtons"]) == 3, (label, before["toolButtons"])
    assert len(before["chromeButtons"]) == 2, (label, before["chromeButtons"])
    all_orbs = before["toolButtons"] + before["chromeButtons"]
    assert all(b["visible"] for b in all_orbs), (label, all_orbs)
    assert [b["testid"] for b in before["toolButtons"][:2]] == [
        "viewer-grid-toggle",
        "viewer-edit-button",
    ], (label, before["toolButtons"])
    assert before["chromeButtons"][0]["testid"] == "viewer-metadata-toggle", (label, before["chromeButtons"])
    if expected_orb_labels is not None:
        assert [b["label"] for b in all_orbs] == expected_orb_labels, (label, [b["label"] for b in all_orbs], expected_orb_labels)
    vr = before["viewer"]
    for b in all_orbs:
        assert b["left"] >= vr["left"] - 0.5 and b["right"] <= vr["right"] + 0.5, (label, b, vr)
        assert b["top"] >= vr["top"] - 0.5 and b["bottom"] <= vr["bottom"] + 0.5, (label, b, vr)
    for i in range(len(all_orbs)):
        for j in range(i + 1, len(all_orbs)):
            assert not _rects_overlap(all_orbs[i], all_orbs[j]), (label, all_orbs[i], all_orbs[j])
    assert not _rects_overlap(before["stageTools"], before["stageChrome"]), (label, before)

    if not open_drawer:
        return {"before": before}

    if not dom.exists(automation, "[data-testid=viewer-metadata-panel]"):
        dom.click(automation, "[data-testid=viewer-metadata-toggle]")
        dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", f"{label} drawer open", visible=True)
    _wait_viewer_settled(automation, f"{label} drawer open")
    after = _measure_orbs()
    drawer = automation.eval(
        r"""
        const panel = document.querySelector("[data-testid=viewer-metadata-panel]");
        const header = panel.querySelector("header");
        const title = header.querySelector("span");
        const tr = title.getBoundingClientRect();
        const hr = header.getBoundingClientRect();
        const pr = panel.getBoundingClientRect();
        return {
          aria: panel.getAttribute("aria-label") || "",
          titleText: (title.textContent || "").trim(),
          titleRect: {left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom, width: tr.width, height: tr.height},
          titleScrollWidth: title.scrollWidth,
          titleClientWidth: title.clientWidth,
          headerRect: {left: hr.left, right: hr.right, top: hr.top, bottom: hr.bottom, width: hr.width, height: hr.height},
          panelRect: {left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, width: pr.width, height: pr.height},
        };
        """
    )
    after_orbs = after["toolButtons"] + after["chromeButtons"]
    assert all(b["visible"] for b in after_orbs), (label, after_orbs)
    assert not _rects_overlap(after["stageTools"], after["stageChrome"]), (label, after)
    assert not _rects_overlap(after["stageTools"], drawer["titleRect"]), (label, after["stageTools"], drawer["titleRect"])
    assert not _rects_overlap(after["stageChrome"], drawer["titleRect"]), (label, after["stageChrome"], drawer["titleRect"])
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, (label, drawer)
    return {"before": before, "after": after, "drawer": drawer}


def assert_annotate_editor_layout_clean(automation: Automation, label: str) -> None:
    """断言批注编辑器的顶工具栏与底栏在当前视口下均保持单行、无折行、无裁切、无重叠"""
    violations = automation.eval(
        r"""
        const dialog = document.querySelector(".image-editor-dialog");
        if (!dialog) return [{kind: "dialog-missing"}];
        const violations = [];
        const visible = (el) => {
          if (!el || !el.getClientRects().length) return false;
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };
        if (document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1) {
          violations.push({kind: "document-horizontal-overflow", doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: innerWidth});
        }
        const dr = dialog.getBoundingClientRect();
        if (dr.left < -0.5 || dr.right > innerWidth + 0.5 || dr.top < -0.5 || dr.bottom > innerHeight + 0.5) {
          violations.push({kind: "dialog-out-of-viewport", rect: {l: dr.left, r: dr.right, t: dr.top, b: dr.bottom}, vw: innerWidth, vh: innerHeight});
        }
        if (dialog.scrollWidth > dialog.clientWidth + 1) {
          violations.push({kind: "dialog-horizontal-overflow", sw: dialog.scrollWidth, cw: dialog.clientWidth});
        }
        const checkSingleRow = (name, container, controls) => {
          if (!container) {
            violations.push({kind: name + "-missing"});
            return;
          }
          const cr = container.getBoundingClientRect();
          if (container.scrollWidth > container.clientWidth + 1) {
            violations.push({kind: name + "-horizontal-overflow", sw: container.scrollWidth, cw: container.clientWidth});
          }
          const items = controls.filter(visible);
          if (items.length === 0) {
            violations.push({kind: name + "-empty"});
            return;
          }
          const refCenterY = items[0].getBoundingClientRect().top + items[0].getBoundingClientRect().height / 2;
          for (let i = 0; i < items.length; i += 1) {
            const el = items[i];
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) {
              violations.push({kind: name + "-item-collapsed", label: el.getAttribute("aria-label") || el.innerText.trim()});
              continue;
            }
            const centerY = r.top + r.height / 2;
            if (Math.abs(centerY - refCenterY) > 2.5) {
              violations.push({kind: name + "-wrapped", label: el.getAttribute("aria-label") || el.innerText.trim(), centerY, refCenterY});
            }
            if (
              r.left < cr.left - 0.5 || r.right > cr.right + 0.5 ||
              r.top < cr.top - 0.5 || r.bottom > cr.bottom + 0.5 ||
              r.left < dr.left - 0.5 || r.right > dr.right + 0.5
            ) {
              violations.push({
                kind: name + "-item-clipped",
                label: el.getAttribute("aria-label") || el.innerText.trim(),
                item: {l: r.left, r: r.right, t: r.top, b: r.bottom},
                container: {l: cr.left, r: cr.right, t: cr.top, b: cr.bottom},
              });
            }
            const text = (el.innerText || "").trim();
            if (text && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 2) {
              violations.push({kind: name + "-text-clipped", text, sw: el.scrollWidth, cw: el.clientWidth});
            }
            for (let j = i + 1; j < items.length; j += 1) {
              const other = items[j];
              if (el.contains(other) || other.contains(el)) continue;
              const or = other.getBoundingClientRect();
              if (r.left < or.right - 0.5 && r.right > or.left + 0.5 && r.top < or.bottom - 0.5 && r.bottom > or.top + 0.5) {
                violations.push({
                  kind: name + "-overlap",
                  a: el.getAttribute("aria-label") || el.innerText.trim(),
                  b: other.getAttribute("aria-label") || other.innerText.trim(),
                });
              }
            }
          }
        };

        const header = dialog.querySelector(".image-editor-header");
        if (header && header.scrollWidth > header.clientWidth + 1) {
          violations.push({kind: "header-horizontal-overflow", sw: header.scrollWidth, cw: header.clientWidth});
        }
        const topWrap = dialog.querySelector(".image-editor-top-toolbar");
        const topBar = dialog.querySelector(".image-annotate-toolbar");
        checkSingleRow("top-toolbar", topWrap, topBar ? [...topBar.querySelectorAll("button")] : []);

        const footer = dialog.querySelector(".image-editor-footer");
        const footerLeft = footer?.querySelector(".image-annotate-footer-left");
        if (footerLeft && footerLeft.scrollWidth > footerLeft.clientWidth + 1) {
          violations.push({kind: "footer-left-horizontal-overflow", sw: footerLeft.scrollWidth, cw: footerLeft.clientWidth});
        }
        const footerItems = footer ? [
          ...(footerLeft ? [footerLeft.querySelector("[data-testid=image-annotate-count]")] : []),
          ...footer.querySelectorAll("button"),
        ].filter(Boolean) : [];
        checkSingleRow("footer", footer, footerItems);
        return violations.slice(0, 30);
        """
    )
    if violations:
        raise AssertionError(f"annotate editor layout overflow on {label}: {violations}")


def _create_versioned_metadata_node(
    automation: Automation,
    pid: int,
    project_id: str,
    provider_id: str,
    v1_path: Path,
    v2_path: Path,
    x: float,
    y: float,
) -> tuple[str, str, list[dict[str, Any]], str]:
    """构造含 2 个有效生成版本且当前选中版本具备生成信息的画布图片节点，返回 (node_id, temp_node_id, versions, v2_asset)"""
    node_id = dom.add_node_at(automation, "image", x, y)
    v1_asset = dom.import_node_media(automation, node_id, v1_path)
    temp_node = dom.add_node_at(automation, "image", x + 280, y)
    v2_asset = dom.import_node_media(automation, temp_node, v2_path)
    automation.eval(
        f"const inp=await window.mygo.call('Assets.GetAsset',{json.dumps(v1_asset)});"
        f"await window.mygo.call('Assets.RecordAssetMetadata',{{"
        f"asset_id:{json.dumps(v2_asset)},project_id:{json.dumps(project_id)},"
        f"provider_id:{json.dumps(provider_id)},model_id:'image-01',input_mode:'reference',"
        "prompt:[{type:'text',text:'Night rain street push-in'}],"
        "params_json:'{\"aspect_ratio\":\"16:9\"}',created_at:0,"
        f"inputs:[{{slot_index:0,role:'reference',kind:'image',name:'source.png',input_asset_id:{json.dumps(v1_asset)},input_blob_id:inp.blob_id,removed:false}}]"
        "});return true;"
    )
    versions = db.insert_generation_versions(db.database_path_for_pid(pid), node_id, [v1_asset, v2_asset])
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", node_id, versions[-1]["id"])
    dom.node_context(automation, temp_node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{temp_node}"]', "temp v2 node removed", absent=True)
    wait_for(
        automation,
        f"const img=document.querySelector('[data-id=\"{node_id}\"] img');"
        "return Boolean(img&&img.complete&&img.naturalWidth>0);",
        "versioned image node ready",
    )
    return node_id, temp_node, versions, v2_asset


def _image_to_client(svg_rect: dict[str, float], img_w: int, img_h: int, ix: float, iy: float) -> tuple[float, float]:
    return (
        svg_rect["left"] + (ix / img_w) * svg_rect["width"],
        svg_rect["top"] + (iy / img_h) * svg_rect["height"],
    )


def _draw_tool_stroke(
    automation: Automation,
    rd: RemoteDesktopSession,
    svg_rect: dict[str, float],
    points: list[tuple[float, float]],
    *,
    img_w: int = 400,
    img_h: int = 300,
) -> None:
    start = _image_to_client(svg_rect, img_w, img_h, points[0][0], points[0][1])
    rd.move_pointer(automation, start[0], start[1])
    rd.pointer_down(BTN_LEFT)
    try:
        for i in range(len(points) - 1):
            p0, p1 = points[i], points[i + 1]
            for step in range(1, 5):
                frac = step / 4
                cx, cy = _image_to_client(
                    svg_rect,
                    img_w,
                    img_h,
                    p0[0] + (p1[0] - p0[0]) * frac,
                    p0[1] + (p1[1] - p0[1]) * frac,
                )
                rd.move_pointer(automation, cx, cy)
                time.sleep(0.015)
        time.sleep(0.05)
    finally:
        rd.pointer_up(BTN_LEFT)


def _select_color(automation: Automation, rd: RemoteDesktopSession, color: str) -> None:
    selector = f'.image-annotate-swatch[data-annotate-color="{color}"]'
    rd.click_selector(automation, selector)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(selector)})?.getAttribute('aria-checked')==='true';",
        f"annotate color {color}",
    )


def _select_size(automation: Automation, rd: RemoteDesktopSession, label: str) -> None:
    selector = f'.image-annotate-size-btn[aria-label="{label}"]'
    rd.click_selector(automation, selector)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(selector)})?.getAttribute('aria-pressed')==='true';",
        f"annotate size {label}",
    )


def _wait_tool(automation: Automation, tool: str) -> None:
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=image-annotate-svg]')?.dataset.tool==={json.dumps(tool)};",
        f"annotate tool {tool}",
    )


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


def _open_node_viewer(automation: Automation, node_id: str) -> None:
    card_rect = dom.rect_of(automation, f'[data-id="{node_id}"] .node-main-card')
    dom.double_click(
        automation,
        f'[data-id="{node_id}"] .node-main-card',
        point=(card_rect["left"] + card_rect["width"] * 0.8, card_rect["top"] + card_rect["height"] * 0.2),
    )
    dom.wait_selector(automation, "[data-testid=media-viewer]", "media viewer opened", visible=True)


def run_image_annotate_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    pid: int,
    project_id: str,
    source_id: str,
    source_asset_id: str,
    source_file: Path,
    source_sha: str,
    source_name: str,
    media_root: Path,
) -> None:
    """验收查看器 8 圆钮与标题零重叠、双入口批注、多工具组合与中文多行文字、像素烧录、隐藏回显、来源信息及双向撤销重做"""
    ensure_focus(automation, rd)

    # 1. 构造含 2 个有效生成版本且带生成信息的画布图片节点，验收 8 枚圆钮与信息抽屉标题零重叠/无截断
    provider_id = providers.ensure_minimax_provider(automation, name="MiniMax 批注验收", models=("image-01",))
    v1_path = write_png(temp_path / "annotate-ver-1.png", 320, 240, (68, 92, 138))
    v2_path = write_png(temp_path / "annotate-ver-2.png", 320, 240, (132, 86, 98))
    versioned_id, _tmp_id, _versions, _v2_asset = _create_versioned_metadata_node(
        automation, pid, project_id, provider_id, v1_path, v2_path, 180, 500
    )
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before versioned viewer")
    _open_node_viewer(automation, versioned_id)
    assert_viewer_orbs_and_drawer(
        automation,
        "versioned image 1280x860",
        open_drawer=True,
        expected_orb_labels=[
            "网格视图",
            "编辑",
            "另存为",
            "生成信息",
            "关闭",
        ],
    )
    # 验证在展开抽屉态点击「编辑 -> 批注」先关闭查看器再挂载批注编辑器（无弹窗套弹窗），空画布 Escape 取消自动还原原大查看器与生成信息抽屉
    dom.click_viewer_edit(automation, "annotate", rd=rd)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before annotate", absent=True)
    _wait_annotate_editor_ready(automation, 320, 240)
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "versioned annotate closed", absent=True)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer restored after annotate cancel", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "metadata drawer restored after annotate cancel", visible=True)
    dom.close_viewer(automation)

    # 切回「全部显示」确认常规图片节点在双入口上的行为，随后验证「全部隐藏」成线回显
    source_before = dom.get_node(automation, source_id)
    before_nodes = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    before_node_count = len(before_nodes)
    source_entry = next(entry for entry in before_nodes if entry["node"]["id"] == source_id)

    # 入口 1：画布图片节点 Node Action Bar「编辑 -> 批注」（验证 CORS 解码、透明棋盘底、零批注禁用提交与空画布静默 Escape）
    dom.click_node_action_edit(automation, source_id, "annotate")
    _wait_annotate_editor_ready(automation, 400, 300)
    assert "批注图片" in dom.text_of(automation, ".image-editor-header")
    assert _read_annotation_count(automation) == 0
    confirm_disabled = automation.eval(
        "return [...document.querySelectorAll('.image-editor-footer button')]"
        ".find(b=>b.textContent.trim()==='确认批注')?.disabled ?? null;"
    )
    assert confirm_disabled is True, confirm_disabled
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "empty annotate silent escape", absent=True)
    assert not dom.exists(automation, "[role=dialog]"), "unexpected discard dialog on empty annotate"

    # 切至「全部隐藏」准备验收批注自动建连触发 1200ms + 150ms 只读成线回显
    select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

    # 入口 2：共用大查看器（舞台右键菜单「编辑」子菜单有「批注」位于「裁剪」下方，点击右上「编辑 -> 批注」关闭查看器再开批注）
    _open_node_viewer(automation, source_id)
    dom.wait_selector(automation, "[data-testid=viewer-edit-button]", "viewer edit button", visible=True)
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.5),
    )
    dom.open_viewer_stage_edit_submenu(automation, rd=rd)
    dom.wait_selector(automation, "[data-testid=viewer-stage-annotate]", "viewer stage annotate menu item", visible=True)
    menu_items = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-edit-menu] [role=menuitem]')].map(e=>e.textContent.trim());"
    )
    assert menu_items.index("批注") == menu_items.index("裁剪") + 1, menu_items
    assert menu_items.index("局部重绘") == menu_items.index("批注") + 1, menu_items
    assert menu_items.index("改变视角") == menu_items.index("局部重绘") + 1, menu_items
    rd.press_keycode(KEY_ESC)
    if dom.exists(automation, "[data-testid=viewer-stage-menu]"):
        rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "viewer stage menu closed", absent=True)
    assert dom.exists(automation, "[data-testid=media-viewer]")

    dom.click_viewer_edit(automation, "annotate", rd=rd)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before annotate", absent=True)
    _wait_annotate_editor_ready(automation, 400, 300)

    svg_rect = dom.rect_of(automation, "[data-testid=image-annotate-svg]")
    # 2. 多工具组合批注：画笔 + 箭头 + 矩形 + 椭圆 + 局部撤销/重做 + 中文多行文字
    _wait_tool(automation, "brush")
    stroke_badges = automation.eval(
        "return [...document.querySelectorAll('.image-annotate-size-btn')].map(el=>el.textContent.trim());"
    )
    assert stroke_badges == ["细", "中", "粗"], stroke_badges
    _select_color(automation, rd, "white")
    _select_size(automation, rd, "粗")
    _draw_tool_stroke(automation, rd, svg_rect, [(30, 32), (82, 74), (146, 36)])
    wait_for(automation, "return document.querySelector('[data-testid=image-annotate-count]')?.textContent?.includes('1');", "brush count 1")

    rd.press_keycode(KEY_A)
    _wait_tool(automation, "arrow")
    _select_color(automation, rd, "blue")
    _select_size(automation, rd, "粗")
    _draw_tool_stroke(automation, rd, svg_rect, [(228, 30), (358, 86)])
    wait_for(automation, "return document.querySelector('[data-testid=image-annotate-count]')?.textContent?.includes('2');", "arrow count 2")

    rd.press_keycode(KEY_R)
    _wait_tool(automation, "rect")
    _select_color(automation, rd, "amber")
    _select_size(automation, rd, "中")
    _draw_tool_stroke(automation, rd, svg_rect, [(28, 178), (156, 268)])
    wait_for(automation, "return document.querySelector('[data-testid=image-annotate-count]')?.textContent?.includes('3');", "rect count 3")

    rd.press_keycode(KEY_O)
    _wait_tool(automation, "ellipse")
    _select_color(automation, rd, "green")
    _select_size(automation, rd, "中")
    _draw_tool_stroke(automation, rd, svg_rect, [(230, 180), (362, 268)])
    wait_for(automation, "return document.querySelector('[data-testid=image-annotate-count]')?.textContent?.includes('4');", "ellipse count 4")

    # 局部撤销/重做（不穿透到画布项目撤销栈）
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-annotate-count]')?.textContent?.includes('3')"
        "&&document.querySelectorAll('[data-annotation-id]').length===3;",
        "local undo removes ellipse",
    )
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-annotate-count]')?.textContent?.includes('4')"
        "&&document.querySelectorAll('[data-annotation-id]').length===4;",
        "local redo restores ellipse",
    )

    # 中文多行文字批注（模拟 IME 组合输入与 Ctrl+Enter 结算）
    rd.press_keycode(KEY_T)
    _wait_tool(automation, "text")
    font_badges = automation.eval(
        "return [...document.querySelectorAll('.image-annotate-size-btn')].map(el=>el.textContent.trim());"
    )
    assert font_badges == ["小", "中", "大"], font_badges
    _select_color(automation, rd, "white")
    _select_size(automation, rd, "中")
    text_client = _image_to_client(svg_rect, 400, 300, 112, 116)
    rd.click_point(automation, text_client[0], text_client[1])
    dom.wait_selector(automation, "[data-testid=image-annotate-text-input]", "inline text editor", visible=True)
    chinese_text = "第一行批注\n第二行修改"
    entered = automation.eval(
        "const ta=document.querySelector('[data-testid=image-annotate-text-input]');"
        "ta.focus();"
        "ta.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
        f"document.execCommand('insertText',false,{json.dumps(chinese_text)});"
        f"if(ta.value!=={json.dumps(chinese_text)}){{"
        "const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;"
        f"setter.call(ta,{json.dumps(chinese_text)});"
        "ta.dispatchEvent(new Event('input',{bubbles:true}));}"
        f"ta.dispatchEvent(new CompositionEvent('compositionend',{{bubbles:true,data:{json.dumps(chinese_text)}}}));"
        "return ta.value;"
    )
    assert entered == chinese_text, repr(entered)
    wait_for(automation, "return document.querySelector('[data-testid=image-annotate-count]')?.textContent?.includes('5');", "text draft count 5")
    rd.press_keycode(KEY_ENTER, ctrl=True)
    dom.wait_selector(automation, "[data-testid=image-annotate-text-input]", "inline text settled", absent=True)
    wait_for(automation, "return document.querySelectorAll('[data-annotation-id]').length===5;", "five SVG annotations committed")

    text_lines = automation.eval(
        "return [...document.querySelectorAll('[data-testid=image-annotate-svg] text')].map(el=>el.textContent);"
    )
    assert text_lines == ["第一行批注", "第二行修改"], text_lines
    ann_bboxes = automation.eval(
        "return [...document.querySelectorAll('[data-annotation-id]')].map(el=>{"
        "const b=el.getBBox();"
        "return {id:el.getAttribute('data-annotation-id'),x:b.x,y:b.y,w:b.width,h:b.height};"
        "});"
    )
    assert len(ann_bboxes) == 5, ann_bboxes
    assert_annotate_editor_layout_clean(automation, "annotate editor 1280x860")
    ctx.capture_scene(automation, "image-editing-03-annotate-editor.png")

    # 3. 放弃确认框保护（有批注时点取消弹出确认框，选择「继续编辑」完整保留批注）
    click_editor_footer_button(automation, rd, "取消")
    wait_for(
        automation,
        "return [...document.querySelectorAll('[role=dialog]')].some(d=>d.textContent.includes('放弃未保存批注？'));",
        "discard confirm dialog shown",
    )
    automation.eval(
        "const keep=[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='继续编辑');"
        "if(!keep)throw new Error('missing keep editing button');keep.click();return true;"
    )
    wait_for(
        automation,
        "return ![...document.querySelectorAll('[role=dialog]')].some(d=>d.textContent.includes('放弃未保存批注？'));",
        "discard confirm closed",
    )
    assert dom.exists(automation, "[data-testid=image-editor-stage]")
    assert _read_annotation_count(automation) == 5

    # 4. 提交确认并安装新边回显探针，断言同步落盘无新增任务
    install_new_edge_probe(automation, source_id)
    click_editor_footer_button(automation, rd, "确认批注")
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "annotate editor closed after confirm", absent=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={before_node_count + 1}"
        "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
        "annotated node and notice rendered",
    )

    nodes_after = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    assert len(nodes_after) == before_node_count + 1, nodes_after
    before_ids = {entry["node"]["id"] for entry in before_nodes}
    ann_entry = next(entry for entry in nodes_after if entry["node"]["id"] not in before_ids)
    ann_id = str(ann_entry["node"]["id"])
    ann_name = str(ann_entry["node"]["name"])

    assert dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] == []
    assert ann_name == f"{source_name} 批注", ann_name
    assert ann_entry["node"]["name_is_auto"] is True
    assert ann_entry["node"]["type_locked"] is True
    assert ann_entry["node"]["media"]["has_metadata"] is False
    assert ann_entry["node"]["media"]["has_derivation"] is True
    assert ann_entry["node"]["media"]["width"] == 400
    assert ann_entry["node"]["media"]["height"] == 300
    assert ann_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    for existing in before_nodes:
        assert not boxes_overlap(existing, ann_entry), (existing, ann_entry)

    wait_for(
        automation,
        "const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(ann_id)};",
        "new annotated node single-selected",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")
    notice = dom.text_of(automation, "[data-testid=canvas-notice]")
    assert notice == f"已创建批注节点「{ann_name}」", notice

    # 验证「全部隐藏」模式下触发 1200ms + 150ms 只读成线回显并收回
    probe = wait_new_edge_probe_gone(automation, "hidden annotate edge reveal retracted")
    assert probe["edgeId"] == f"{source_id}->{ann_id}", probe
    assert probe["fadingAt"] is not None and float(probe["fadingAt"]) > float(probe["seen"]), probe
    assert 950 <= float(probe["fadingAt"]) - float(probe["seen"]) <= 1850, probe
    assert 80 <= float(probe["gone"]) - float(probe["fadingAt"]) <= 600, probe
    wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden again after annotate reveal")

    # 5. 验证原节点与磁盘源图 SHA-256 零变动，并直接解码磁盘落盘批注 PNG 校验五处批注烧录与 Alpha 保留
    source_after = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    ann_asset = dom.mygo_call(automation, "Assets.GetAsset", ann_entry["node"]["current_asset_id"])
    ann_disk_path = media_root / ann_asset["relative_path"]
    src_w, src_h, src_rgba = read_png_rgba(source_file)
    out_w, out_h, out_rgba = read_png_rgba(ann_disk_path)
    assert (src_w, src_h) == (400, 300) and (out_w, out_h) == (400, 300), (src_w, src_h, out_w, out_h)

    # 未落笔的右下角像素须保持透明（Alpha == 0）
    corner_idx = (292 * 400 + 392) * 4
    assert out_rgba[corner_idx + 3] == 0, out_rgba[corner_idx : corner_idx + 4]
    # 5 个批注对象的实际包围盒区域在磁盘落盘 PNG 中均必须有明显像素变化
    for bbox in ann_bboxes:
        changed = _count_changed_pixels(
            src_rgba,
            out_rgba,
            400,
            300,
            int(bbox["x"]) - 4,
            int(bbox["y"]) - 4,
            int(bbox["x"] + bbox["w"]) + 5,
            int(bbox["y"] + bbox["h"]) + 5,
        )
        assert changed >= 40, (bbox, changed)

    deriv_rows = db.query_readonly(
        db_path,
        "SELECT operation, params_json FROM asset_derivations WHERE asset_id=?",
        (ann_entry["node"]["current_asset_id"],),
    )
    assert len(deriv_rows) == 1 and deriv_rows[0]["operation"] == "image_annotate", deriv_rows
    deriv_params = json.loads(deriv_rows[0]["params_json"])
    assert deriv_params == {
        "source_width": 400,
        "source_height": 300,
        "annotation_count": 5,
        "tools_used": ["brush", "arrow", "rect", "ellipse", "text"],
    }, deriv_params

    # 6. 切至「仅当前节点」核验正常普通引用连线可见，再核验右键无「保存提示词」及大查看器「来源信息」抽屉
    select_visibility(automation, rd, VIS_FOCUSED, "连线显示：仅当前节点")
    wait_for(
        automation,
        f"const e=document.querySelector('.react-flow__edge[data-id=\"{source_id}->{ann_id}\"]');"
        "return Boolean(e&&!e.classList.contains('is-connection-feedback')&&!e.classList.contains('is-recently-created'));",
        "focused mode shows normal annotate edge",
    )

    dom.context_menu(automation, f'[data-id="{ann_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "annotate node context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "annotate source info drawer", visible=True)
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=metadata-input-0] img');"
        "return Boolean(img&&img.complete&&img.naturalWidth>0);",
        "annotate source thumbnail loaded",
    )
    _wait_viewer_settled(automation, "annotate source info drawer")
    drawer_check = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation]')?.textContent?.trim()??'',"
        "caption:panel.querySelector('table caption')?.textContent?.trim()??'',"
        "text:panel.textContent??'',"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
        "hasModel:Boolean(document.querySelector('[data-testid=viewer-metadata-model]')),"
        "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
        "titleScrollWidth:title.scrollWidth,titleClientWidth:title.clientWidth,"
        "titleRect:{left:tr.left,right:tr.right,top:tr.top,bottom:tr.bottom},"
        "toolsRect:{left:tools.left,right:tools.right,top:tools.top,bottom:tools.bottom},"
        "chromeRect:{left:chrome.left,right:chrome.right,top:chrome.top,bottom:chrome.bottom}};"
    )
    assert drawer_check["aria"] == "来源信息", drawer_check
    assert "图片批注" in drawer_check["op"], drawer_check
    assert drawer_check["caption"] == "批注参数", drawer_check
    assert "生成参数" not in drawer_check["text"] and "裁剪参数" not in drawer_check["text"], drawer_check
    assert "400×300" in drawer_check["text"] and "5" in drawer_check["text"], drawer_check
    assert "画笔、箭头、矩形、椭圆、文字" in drawer_check["text"], drawer_check
    assert not drawer_check["hasApply"] and not drawer_check["hasModel"] and not drawer_check["hasCopyPrompt"], drawer_check
    assert drawer_check["titleScrollWidth"] <= drawer_check["titleClientWidth"] + 1, drawer_check
    assert not _rects_overlap(drawer_check["toolsRect"], drawer_check["titleRect"]), drawer_check
    assert not _rects_overlap(drawer_check["chromeRect"], drawer_check["titleRect"]), drawer_check
    assert not _rects_overlap(drawer_check["toolsRect"], drawer_check["chromeRect"]), drawer_check
    ctx.capture_scene(automation, "image-editing-04-annotate-source-info.png")
    dom.close_viewer(automation)

    # 7. 切回「全部显示」并验证项目级 Ctrl+Z / Ctrl+Shift+Z 单步双向撤销/重做精确移除与复活批注节点和连线
    select_visibility(automation, rd, VIS_ALL, "连线显示：全部显示")
    ann_refs_before = dom.get_node(automation, ann_id)["node_references"]
    ann_slot_before = dom.get_config(automation, ann_id)["references"][0]["id"]
    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{ann_id}\"]')"
        f"&&document.querySelectorAll('.react-flow__node').length==={before_node_count}"
        f"&&!document.querySelector('.react-flow__edge[data-id=\"{source_id}->{ann_id}\"]');",
        "undo removes annotated node and edge",
    )
    assert dom.mygo_call(automation, "Nodes.GetNode", source_id)["current_asset_id"] == source_asset_id

    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{ann_id}\"]'))"
        f"&&document.querySelectorAll('.react-flow__node').length==={before_node_count + 1}"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{source_id}->{ann_id}\"]'));",
        "redo restores annotated node and edge",
    )
    restored = next(
        entry for entry in dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"] if entry["node"]["id"] == ann_id
    )
    assert restored["x"] == ann_entry["x"] and restored["y"] == ann_entry["y"]
    assert restored["node"]["name"] == ann_entry["node"]["name"]
    assert restored["node"]["current_asset_id"] == ann_entry["node"]["current_asset_id"]
    assert dom.get_node(automation, ann_id)["node_references"] == ann_refs_before
    assert dom.get_config(automation, ann_id)["references"][0]["id"] == ann_slot_before


def _assert_text_matches(actual: str, expected: dict[str, Any], key: str, label: str) -> None:
    if expected.get("pseudo"):
        if not (actual.startswith("[") and actual.endswith("]")):
            raise AssertionError(f"{label} is not pseudo-localized: {actual!r}")
        return
    if actual != expected[key]:
        raise AssertionError(f"{label} = {actual!r}, want {expected[key]!r}")


def verify_image_annotate_i18n_and_viewer(
    automation: Automation,
    tag: str,
    expected: dict[str, Any],
    pid: int,
    provider_id: str,
    temp_path: Path,
    *,
    label_suffix: str = "",
) -> None:
    """在当前语言与视口（1280×860 或 860×560）下验收查看器 8 圆钮/标题与批注编辑器单行布局"""
    scope = f"{tag}{label_suffix}"
    slug = scope.lower().replace(" ", "-")
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    if dom.exists(automation, "[data-testid=media-viewer]"):
        dom.close_viewer(automation)

    project_id = str(
        automation.eval("return document.querySelector('[data-testid=workspace]')?.dataset.projectId ?? '';")
    )
    v1_path = write_png(temp_path / f"i18n-ann-{slug}-v1.png", 240, 180, (70, 110, 165))
    v2_path = write_png(temp_path / f"i18n-ann-{slug}-v2.png", 240, 180, (140, 90, 110))
    node_id, _tmp_id, _versions, _v2_asset = _create_versioned_metadata_node(
        automation, pid, project_id, provider_id, v1_path, v2_path, 200, 180
    )
    try:
        dom.click(automation, "[data-testid=zoom-fit]")
        dom.wait_viewport_stable(automation, f"{scope} annotate viewer fit")
        _open_node_viewer(automation, node_id)

        expected_labels = (
            None
            if expected.get("pseudo")
            else [
                expected["viewer_grid_view"],
                expected["media_action_edit"],
                expected["viewer_save_as"],
                expected["viewer_metadata_label"],
                expected["shared_close"],
            ]
        )
        result = assert_viewer_orbs_and_drawer(
            automation,
            f"{scope} consolidated orbs",
            open_drawer=True,
            expected_orb_labels=expected_labels,
        )
        if expected.get("pseudo"):
            for btn in result["after"]["toolButtons"] + result["after"]["chromeButtons"]:
                assert btn["label"].startswith("[") and btn["label"].endswith("]"), (scope, btn)
            assert result["drawer"]["aria"].startswith("[") and result["drawer"]["aria"].endswith("]"), (scope, result["drawer"])
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} viewer drawer")

        # 从大查看器点击「编辑 -> 批注」进入批注编辑器，校验多语言文案与顶/底栏单行布局
        dom.click_viewer_edit(automation, "annotate")
        dom.wait_selector(automation, "[data-testid=media-viewer]", f"{scope} viewer closed for annotate", absent=True)
        _wait_annotate_editor_ready(automation, 240, 180)
        _assert_text_matches(
            dom.text_of(automation, ".image-editor-header h2, .image-editor-header [id]"),
            expected,
            "image_editor_annotate_title",
            f"{scope} annotate title",
        )
        action_texts = automation.eval(
            "return [...document.querySelectorAll('.image-editor-footer .image-editor-actions button')].map(b=>b.textContent.trim());"
        )
        _assert_text_matches(action_texts[0], expected, "image_editor_cancel", f"{scope} annotate cancel")
        _assert_text_matches(action_texts[1], expected, "image_editor_annotate_confirm", f"{scope} annotate confirm")
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} annotate editor")
        assert_annotate_editor_layout_clean(automation, f"{scope} annotate editor")

        dom.press_escape(automation, "[data-testid=image-editor-stage]")
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", f"{scope} annotate editor closed", absent=True)
        dom.wait_selector(automation, "[data-testid=media-viewer]", f"{scope} viewer restored after annotate cancel", visible=True)
        dom.close_viewer(automation)
    finally:
        if dom.exists(automation, "[data-testid=image-editor-stage]"):
            dom.press_escape(automation, "[data-testid=image-editor-stage]")
        if dom.exists(automation, "[data-testid=media-viewer]"):
            dom.close_viewer(automation)
        if project_id:
            dom.mygo_call(automation, "Projects.DeleteCanvasNodes", project_id, [node_id])
            dom.flush_pending(automation)
            wait_for(
                automation,
                f"return !document.querySelector('[data-id=\"{node_id}\"]');",
                f"{scope} annotate fixture node removed",
            )
