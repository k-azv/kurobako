"""同步视角编辑工作台、查看器与画布双入口、来源信息及双语窄视口 E2E 共享流程"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from e2e import db, dom, providers
from e2e.fake_provider import FakeProviderServer
from e2e.image_annotate_flow import (
    VIS_ALL,
    VIS_HIDDEN,
    _open_node_viewer,
    _rects_overlap,
    boxes_overlap,
    ensure_focus,
    install_new_edge_probe,
    select_visibility,
    wait_new_edge_probe_gone,
)
from e2e.harness import Automation, SuiteContext, wait_for
from e2e.media_fixtures import sha256_hex, write_png
from e2e.remote_desktop import KEY_ESC, KEY_Z, RemoteDesktopSession


def _signed_degrees(automation: Automation, test_id: str) -> int:
    text = dom.text_of(automation, f"[data-testid={test_id}]")
    match = re.search(r"([+-]?\d+)°", text)
    assert match is not None, f"unexpected angle readout {test_id}: {text!r}"
    return int(match.group(1))


def _wait_angle_modal_ready(
    automation: Automation, expected_w: int, expected_h: int, label: str
) -> None:
    dom.wait_selector(
        automation, "[data-testid=image-angle-modal]", f"{label} angle modal", visible=True
    )
    wait_for(
        automation,
        "const card=document.querySelector('[data-testid=image-angle-card]');"
        "const img=card?.querySelector('img');"
        f"return Boolean(card&&img&&img.complete&&img.naturalWidth==={expected_w}&&img.naturalHeight==={expected_h});",
        f"{label} angle source image decoded",
        timeout=10.0,
    )
    wait_for(
        automation,
        "const el=document.querySelector('[data-testid=image-angle-model-display]');"
        "return Boolean(el&&el.textContent.includes('MiniMax-H3-Image'));",
        f"{label} angle model display ready",
    )
    assert not dom.exists(automation, "[data-testid=image-angle-model-banner]"), label


def assert_angle_modal_layout_clean(automation: Automation, label: str) -> None:
    """断言 3D 视角模态在当前视口内无水平溢出、无控件裁切且纵向溢出仅落在右侧控制区内部滚动"""
    violations = automation.eval(
        r"""
        const dialog = document.querySelector("[data-testid=image-angle-modal]");
        if (!dialog) return [{kind: "dialog-missing"}];
        const violations = [];
        const R = (el) => {
          const r = el.getBoundingClientRect();
          return {l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height};
        };
        const inside = (inner, outer, tol = 0.5) =>
          inner.l >= outer.l - tol && inner.r <= outer.r + tol &&
          inner.t >= outer.t - tol && inner.b <= outer.b + tol;
        const overlap = (a, b) =>
          a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5;
        const vw = innerWidth, vh = innerHeight;
        if (document.documentElement.scrollWidth > vw + 1 || document.body.scrollWidth > vw + 1) {
          violations.push({
            kind: "document-horizontal-overflow",
            doc: document.documentElement.scrollWidth,
            body: document.body.scrollWidth,
            vw,
          });
        }
        const dr = R(dialog);
        if (dr.l < -0.5 || dr.r > vw + 0.5 || dr.t < -0.5 || dr.b > vh + 0.5) {
          violations.push({kind: "dialog-out-of-viewport", dr, vw, vh});
        }
        if (dialog.scrollWidth > dialog.clientWidth + 1) {
          violations.push({kind: "dialog-horizontal-overflow", sw: dialog.scrollWidth, cw: dialog.clientWidth});
        }
        const header = dialog.querySelector(".image-angle-header");
        const body = dialog.querySelector(".image-angle-body");
        const footer = dialog.querySelector(".image-angle-footer");
        for (const [sel, el] of [["header", header], ["body", body], ["footer", footer]]) {
          if (!el) {
            violations.push({kind: "missing-section", sel});
            continue;
          }
          const r = R(el);
          if (!inside(r, dr)) violations.push({kind: "section-outside-dialog", sel, r, dr});
          if (el.scrollWidth > el.clientWidth + 1) {
            violations.push({kind: "section-horizontal-overflow", sel, sw: el.scrollWidth, cw: el.clientWidth});
          }
          if (r.h <= 0) violations.push({kind: "section-collapsed", sel, r});
        }
        if (!header || !body || !footer) return violations.slice(0, 30);

        const hr = R(header);
        const title = header.firstElementChild;
        if (title) {
          const tr = R(title);
          if (tr.w <= 0 || tr.h <= 0) violations.push({kind: "title-collapsed", tr});
          if (!inside(tr, hr)) violations.push({kind: "title-outside-header", tr, hr});
          if (title.scrollWidth > title.clientWidth + 1) {
            violations.push({kind: "title-truncated", sw: title.scrollWidth, cw: title.clientWidth});
          }
        }
        for (const btn of header.querySelectorAll("button")) {
          const r = R(btn);
          if (r.w <= 0 || r.h <= 0 || !inside(r, hr)) {
            violations.push({kind: "header-button-clipped", r, hr, text: btn.getAttribute("aria-label") || btn.textContent.trim()});
          }
        }

        const br = R(body);
        const stage = body.querySelector("[data-testid=image-angle-stage]");
        const controls = body.querySelector(".image-angle-controls");
        if (!stage || !controls) return [...violations, {kind: "stage-or-controls-missing"}].slice(0, 30);
        const sr = R(stage);
        const cr = R(controls);
        if (sr.w <= 0 || sr.h < 180) violations.push({kind: "stage-collapsed", sr});
        if (cr.w <= 0 || cr.h <= 0) violations.push({kind: "controls-collapsed", cr});
        if (overlap(sr, cr)) violations.push({kind: "stage-controls-overlap", sr, cr});
        if (!inside(sr, br)) violations.push({kind: "stage-outside-body", sr, br});
        if (!inside(cr, br)) violations.push({kind: "controls-outside-body", cr, br});
        if (controls.scrollWidth > controls.clientWidth + 1) {
          violations.push({kind: "controls-horizontal-overflow", sw: controls.scrollWidth, cw: controls.clientWidth});
        }
        const summary = stage.querySelector("[data-testid=image-angle-summary]");
        if (!summary) {
          violations.push({kind: "summary-missing"});
        } else {
          const sumr = R(summary);
          if (sumr.w <= 0 || sumr.h <= 0) violations.push({kind: "summary-collapsed", sumr});
          if (!inside(sumr, sr)) violations.push({kind: "summary-outside-stage", sumr, sr});
          if (summary.scrollWidth > summary.clientWidth + 1) {
            violations.push({kind: "summary-truncated", sw: summary.scrollWidth, cw: summary.clientWidth});
          }
        }

        // 控制区允许在自身内部纵向滚动；逐个滚动到可见并核验未被水平或纵向裁切
        const controlSelectors = [
          "image-angle-model-display",
          "image-angle-preset-select",
          "image-angle-azimuth-value",
          "image-angle-elevation-value",
          "image-angle-distance-select",
          "image-angle-extra-input",
        ];
        for (const testid of controlSelectors) {
          const el = controls.querySelector(`[data-testid="${testid}"]`);
          if (!el) {
            violations.push({kind: "missing-control", testid});
            continue;
          }
          el.scrollIntoView({block: "nearest", inline: "nearest"});
          const r = R(el);
          if (r.w <= 0 || r.h <= 0) {
            violations.push({kind: "control-collapsed", testid, r});
            continue;
          }
          if (r.l < cr.l - 0.5 || r.r > cr.r + 0.5) {
            violations.push({kind: "control-clipped-x", testid, r, cr});
          }
          if (r.t < cr.t - 1 || r.b > cr.b + 1) {
            violations.push({kind: "control-not-reachable-y", testid, r, cr});
          }
          if (!(el instanceof HTMLInputElement) && el.scrollWidth > el.clientWidth + 1) {
            violations.push({kind: "control-text-clipped", testid, sw: el.scrollWidth, cw: el.clientWidth});
          }
        }
        controls.scrollTop = 0;

        const fr = R(footer);
        for (const btn of footer.querySelectorAll("button")) {
          const r = R(btn);
          if (r.w <= 0 || r.h <= 0) {
            violations.push({kind: "footer-button-collapsed", text: btn.textContent.trim()});
            continue;
          }
          if (!inside(r, fr)) {
            violations.push({kind: "footer-button-clipped", text: btn.textContent.trim(), r, fr});
          }
          if (btn.scrollWidth > btn.clientWidth + 1) {
            violations.push({kind: "footer-button-text-clipped", text: btn.textContent.trim(), sw: btn.scrollWidth, cw: btn.clientWidth});
          }
        }
        return violations.slice(0, 30);
        """
    )
    if violations:
        raise AssertionError(f"angle modal layout overflow on {label}: {violations}")


def _rename_provider(automation: Automation, provider_id: str, new_name: str) -> None:
    provider = providers.find_provider(automation, provider_id)
    assert provider is not None, f"missing provider {provider_id}"
    models: list[dict[str, Any]] = []
    for model in provider.get("models", []):
        if not model.get("enabled") and not model.get("configured"):
            continue
        entry: dict[str, Any] = {
            "model_id": model["model_id"],
            "node_kind": model["node_kind"],
            "source": model["source"],
            "enabled": model["enabled"],
        }
        if model.get("alias"):
            entry["alias"] = model["alias"]
        if model.get("binding"):
            entry["binding"] = model["binding"]
        if model.get("text") is not None:
            entry["text"] = model["text"]
        models.append(entry)
    dom.mygo_call(
        automation,
        "Generation.UpdateProvider",
        {
            "id": provider_id,
            "name": new_name,
            "preset_id": provider.get("preset_id", ""),
            "site_id": provider["site_id"],
            "base_url": provider["base_url"],
            "api_key_mode": "keep",
            "models": models,
        },
    )


def _angle_prompt_fragments(azimuth: int, elevation: int) -> tuple[str, str]:
    return (
        f"Orbit the camera around the subject by {azimuth} degrees horizontally",
        f"Set the camera elevation to {elevation} degrees",
    )


def _angle_image_url(payload: dict[str, Any]) -> str:
    images = payload.get("images")
    assert isinstance(images, list) and len(images) == 1, payload
    first = images[0]
    assert isinstance(first, dict), payload
    image_url = first.get("image_url")
    assert isinstance(image_url, str), payload
    return image_url


def run_image_angle_flow(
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
    fake: FakeProviderServer,
    provider_id: str,
) -> None:
    """验收查看器与画布双入口、真实指针拖拽 3D 球台、假服务结构化提示词、隐藏成线回显、冻结快照来源信息与双向撤销重做"""
    ensure_focus(automation, rd)
    source_before = dom.get_node(automation, source_id)
    nodes_before = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    source_entry = next(entry for entry in nodes_before if entry["node"]["id"] == source_id)
    before_ids = {entry["node"]["id"] for entry in nodes_before}
    source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
    assert fake.image_requests == [], f"unexpected prior /v1/images/edits calls: {fake.image_requests}"

    select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

    # 1. 入口一：共用大查看器舞台菜单与右上圆钮「改变视角」，先关闭查看器再打开视角模态
    _open_node_viewer(automation, source_id)
    dom.wait_selector(automation, "[data-testid=viewer-angle-button]", "viewer angle orb", visible=True)
    tool_labels = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-tools] button')]"
        ".map(b=>b.getAttribute('aria-label')||b.textContent.trim());"
    )
    assert tool_labels == ["裁剪", "批注", "局部重绘", "改变视角", "另存为"], tool_labels
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(
            stage_rect["left"] + stage_rect["width"] * 0.5,
            stage_rect["top"] + stage_rect["height"] * 0.5,
        ),
    )
    dom.wait_selector(automation, "[data-testid=viewer-stage-angle]", "viewer stage angle item", visible=True)
    menu_labels = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-menu] [role=menuitem]')]"
        ".map(e=>e.textContent.trim());"
    )
    assert menu_labels == ["另存为", "裁剪", "批注", "局部重绘", "改变视角"], menu_labels
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "viewer stage menu closed", absent=True)
    assert dom.exists(automation, "[data-testid=media-viewer]")
    rd.click_selector(automation, "[data-testid=viewer-angle-button]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before angle modal", absent=True)
    _wait_angle_modal_ready(automation, 400, 300, "viewer entry")
    assert automation.eval("return document.querySelectorAll('[role=dialog]').length;") == 1
    assert "改变视角" in dom.text_of(automation, ".image-angle-header")
    assert dom.text_of(automation, "[data-testid=image-angle-summary]") == "正面 0° · 平视 0° · 保持原景别"
    assert automation.eval("return document.querySelector('[data-testid=image-angle-submit]').disabled;") is True
    assert_angle_modal_layout_clean(automation, "angle modal zh 1280x860")

    # 2. 真实指针拖拽 3D 轨道球台：水平右转超过 90° 触发背面朝向指示，并抬升俯仰角
    stage_rect = dom.rect_of(automation, "[data-testid=image-angle-stage]")
    drag_start = (
        stage_rect["left"] + stage_rect["width"] * 0.5,
        stage_rect["top"] + stage_rect["height"] * 0.5,
    )
    drag_end = (drag_start[0] + 220.0, drag_start[1] - 40.0)
    rd.drag_pointer(automation, drag_start, drag_end, steps=10)
    wait_for(
        automation,
        "const a=document.querySelector('[data-testid=image-angle-azimuth-value]')?.textContent?.trim()??'';"
        "const e=document.querySelector('[data-testid=image-angle-elevation-value]')?.textContent?.trim()??'';"
        "return a!=='0°'&&e!=='0°';",
        "angle readouts updated by pointer drag",
    )
    azimuth = _signed_degrees(automation, "image-angle-azimuth-value")
    elevation = _signed_degrees(automation, "image-angle-elevation-value")
    assert azimuth > 90, azimuth
    assert elevation > 0, elevation
    assert dom.exists(automation, "[data-testid=image-angle-back-indicator]")
    assert (
        automation.eval(
            "return document.querySelector('[data-testid=image-angle-card]')?.dataset.backFacing;"
        )
        == "true"
    )

    dom.select_option(automation, "[data-testid=image-angle-distance-select]", "远景")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-angle-distance-select]')?.textContent?.includes('远景');",
        "angle distance wide selected",
    )
    extra_prompt = "保留红色外套，补全背面细节"
    dom.set_input(automation, "image-angle-extra-input", extra_prompt)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=image-angle-extra-input]')?.value==={json.dumps(extra_prompt)};",
        "angle extra prompt input",
    )
    summary = dom.text_of(automation, "[data-testid=image-angle-summary]")
    assert f"右转 {azimuth}°" in summary and f"俯拍 {elevation}°" in summary and "远景" in summary, summary
    assert automation.eval("return document.querySelector('[data-testid=image-angle-submit]').disabled;") is False
    assert_angle_modal_layout_clean(automation, "angle modal zh 1280x860 dirty")
    ctx.capture_scene(automation, "image-editing-05-angle-workbench.png")

    # 3. 提交生成：隐藏连线模式下触发只读成线回显，同步落盘零任务列表
    install_new_edge_probe(automation, source_id)
    rd.click_selector(automation, "[data-testid=image-angle-submit]")
    dom.wait_selector(automation, "[data-testid=image-angle-modal]", "angle modal closed after submit", absent=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before) + 1}"
        "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
        "angle node and notice rendered",
    )

    nodes_after = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    assert len(nodes_after) == len(nodes_before) + 1, nodes_after
    angle_entry = next(entry for entry in nodes_after if entry["node"]["id"] not in before_ids)
    angle_id = str(angle_entry["node"]["id"])
    angle_name = str(angle_entry["node"]["name"])
    assert dom.mygo_call(automation, "Generation.ListProjectTasks", project_id) == []
    assert angle_name == f"{source_name} 换视角", angle_name
    assert angle_entry["node"]["name_is_auto"] is True
    assert angle_entry["node"]["type_locked"] is True
    assert angle_entry["node"]["media"]["has_metadata"] is False
    assert angle_entry["node"]["media"]["has_derivation"] is True
    assert (
        angle_entry["node"]["media"]["width"],
        angle_entry["node"]["media"]["height"],
    ) == (640, 360), angle_entry
    assert angle_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5, (source_entry, angle_entry)
    for existing in nodes_before:
        assert not boxes_overlap(existing, angle_entry), (existing, angle_entry)
    angle_node = dom.get_node(automation, angle_id)
    assert any(ref["source_node_id"] == source_id for ref in angle_node["node_references"]), angle_node["node_references"]
    angle_config = dom.get_config(automation, angle_id)
    assert angle_config["references"], angle_config
    assert angle_config["references"][0]["id"]

    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(angle_id)};",
        "new angle node single-selected",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")
    assert dom.text_of(automation, "[data-testid=canvas-notice]") == f"已创建视角节点「{angle_name}」"

    probe = wait_new_edge_probe_gone(automation, "hidden angle edge reveal retracted")
    assert probe["edgeId"] == f"{source_id}->{angle_id}", probe
    assert probe["fadingAt"] is not None and float(probe["fadingAt"]) > float(probe["seen"]), probe
    assert 950 <= float(probe["fadingAt"]) - float(probe["seen"]) <= 1850, probe
    assert 80 <= float(probe["gone"]) - float(probe["fadingAt"]) <= 600, probe
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===0;",
        "hidden again after angle reveal",
    )

    # 4. 假 MiniMax 服务断言命中 /v1/images/edits 与结构化角度提示词，结果图按真实字节入库
    assert len(fake.image_requests) == 1, fake.image_requests
    first_request = fake.image_requests[0]
    payload = json.loads(first_request["raw"])
    assert payload["model"] == "MiniMax-H3-Image", payload
    assert payload["aspect_ratio"] == "auto" and payload["area"] == "1K" and payload["n"] == 1, payload
    assert payload["response_format"] == "url", payload
    image_url = _angle_image_url(payload)
    assert image_url.startswith("data:image/png;base64,"), image_url[:120]
    non_image_payload = {key: value for key, value in payload.items() if key != "images"}
    serialized_meta = json.dumps(non_image_payload, ensure_ascii=False)
    assert "127.0.0.1" not in serialized_meta and "localhost" not in serialized_meta, serialized_meta
    prompt = str(payload["prompt"])
    azimuth_clause, elevation_clause = _angle_prompt_fragments(azimuth, elevation)
    assert prompt.startswith("[Camera Angle Edit]"), prompt
    assert azimuth_clause in prompt and elevation_clause in prompt, prompt
    assert "Change to a wide full-body / environmental shot" in prompt, prompt
    assert f"[Additional User Instructions]\n{extra_prompt}" in prompt, prompt

    angle_asset = dom.mygo_call(automation, "Assets.GetAsset", angle_entry["node"]["current_asset_id"])
    assert angle_asset["name"].endswith("-angle.png"), angle_asset
    angle_path = media_root / angle_asset["relative_path"]
    assert angle_path.is_file(), angle_path
    assert angle_path.read_bytes() == fake.image_outputs[prompt], "stored angle output differs from provider bytes"

    deriv_rows = db.query_readonly(
        db_path,
        "SELECT operation, params_json FROM asset_derivations WHERE asset_id=?",
        (angle_entry["node"]["current_asset_id"],),
    )
    assert len(deriv_rows) == 1 and deriv_rows[0]["operation"] == "image_angle", deriv_rows
    frozen_provider_name = "MiniMax 视角验收"
    deriv_params = json.loads(deriv_rows[0]["params_json"])
    assert deriv_params == {
        "azimuth": azimuth,
        "elevation": elevation,
        "distance": "wide",
        "extra_prompt": extra_prompt,
        "provider_id": provider_id,
        "provider_name": frozen_provider_name,
        "model_id": "MiniMax-H3-Image",
        "model_display_name": "MiniMax-H3-Image",
        "resolution": "1K",
        "source_width": 400,
        "source_height": 300,
    }, deriv_params
    input_rows = db.query_readonly(
        db_path,
        "SELECT slot_index, role, kind, input_asset_id, removed FROM asset_derivation_inputs WHERE output_asset_id=?",
        (angle_entry["node"]["current_asset_id"],),
    )
    assert input_rows == [
        {
            "slot_index": 0,
            "role": "source",
            "kind": "image",
            "input_asset_id": source_asset_id,
            "removed": 0,
        }
    ], input_rows

    # 原节点与原图零变动
    source_after = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    # 5. 重命名供应商后，右键无「保存提示词」且「来源信息」抽屉仍展示冻结模型与供应商快照
    renamed_provider = "MiniMax 视角已更名"
    _rename_provider(automation, provider_id, renamed_provider)
    dom.context_menu(automation, f'[data-id="{angle_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "angle node context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "angle source info drawer", visible=True)
    dom.wait_selector(
        automation,
        "[data-testid=viewer-derivation-operation]",
        "angle derivation ready",
        visible=True,
    )
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=metadata-input-0] img');"
        "return Boolean(img&&img.complete&&img.naturalWidth>0);",
        "angle source thumbnail loaded",
    )
    dom.wait_dialog_settled(automation, "[data-testid=viewer-metadata-panel]", "angle source info settled")
    drawer = automation.eval(
        r"""
        const panel = document.querySelector("[data-testid=viewer-metadata-panel]");
        const text = (sel) => panel.querySelector(sel)?.textContent?.trim() ?? "";
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return {left: r.left, right: r.right, top: r.top, bottom: r.bottom};
        };
        const title = panel.querySelector("header span");
        return {
          aria: panel.getAttribute("aria-label") ?? "",
          op: text("[data-testid=viewer-derivation-operation]"),
          caption: panel.querySelector("table caption")?.textContent?.trim() ?? "",
          azimuth: text("[data-testid=viewer-parameter-azimuth]"),
          elevation: text("[data-testid=viewer-parameter-elevation]"),
          distance: text("[data-testid=viewer-parameter-distance]"),
          model: text("[data-testid=viewer-parameter-model]"),
          outputSize: text("[data-testid=viewer-parameter-output_size]"),
          resolution: text("[data-testid=viewer-parameter-resolution]"),
          extra: text("[data-testid=viewer-derivation-extra-prompt]"),
          extraSelectable: Boolean(panel.querySelector("[data-testid=viewer-derivation-extra-prompt].select-text")),
          source: text("[data-testid=metadata-input-0]"),
          fullText: panel.textContent ?? "",
          hasApply: Boolean(panel.querySelector("[data-testid=viewer-apply-config]")),
          hasModelFact: Boolean(panel.querySelector("[data-testid=viewer-metadata-model]")),
          hasCopyPrompt: Boolean(panel.querySelector("[data-testid=viewer-copy-prompt]")),
          titleRect: rect(title),
          toolsRect: rect(document.querySelector("[data-testid=viewer-stage-tools]")),
          chromeRect: rect(document.querySelector(".viewer-stage-chrome")),
          titleScrollWidth: title.scrollWidth,
          titleClientWidth: title.clientWidth,
        };
        """
    )
    assert drawer["aria"] == "来源信息", drawer
    assert "改变观察角度" in drawer["op"], drawer
    assert drawer["caption"] == "视角参数", drawer
    assert "水平角度" in drawer["azimuth"] and f"右转 {azimuth}°" in drawer["azimuth"], drawer
    assert "俯仰角度" in drawer["elevation"] and f"俯拍 {elevation}°" in drawer["elevation"], drawer
    assert "镜头景别" in drawer["distance"] and "远景" in drawer["distance"], drawer
    assert "使用模型" in drawer["model"] and f"MiniMax-H3-Image · {frozen_provider_name}" in drawer["model"], drawer
    assert renamed_provider not in drawer["fullText"], drawer
    assert "640×360" in drawer["outputSize"], drawer
    assert "1K" in drawer["resolution"], drawer
    assert extra_prompt in drawer["extra"] and drawer["extraSelectable"], drawer
    assert source_asset["name"] in drawer["source"], drawer
    assert not drawer["hasApply"] and not drawer["hasModelFact"] and not drawer["hasCopyPrompt"], drawer
    assert not _rects_overlap(drawer["titleRect"], drawer["toolsRect"]), drawer
    assert not _rects_overlap(drawer["titleRect"], drawer["chromeRect"]), drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    ctx.capture_scene(automation, "image-editing-06-angle-source-info.png")
    dom.close_viewer(automation)

    # 6. 入口二：画布节点右键菜单「改变视角」，快捷预设 + 景别下拉提交第二个无重叠节点
    select_visibility(automation, rd, VIS_ALL, "连线显示：全部显示")
    dom.context_menu(automation, f'[data-id="{source_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-angle]", "canvas node angle item", visible=True)
    dom.click(automation, "[data-testid=node-context-angle]")
    _wait_angle_modal_ready(automation, 400, 300, "canvas menu entry")
    dom.select_option(automation, "[data-testid=image-angle-preset-select]", "右前 3/4")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-angle-summary]')?.textContent?.includes('右转 45° · 俯拍 10° · 保持原景别');",
        "angle preset front-right",
    )
    dom.select_option(automation, "[data-testid=image-angle-distance-select]", "特写")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-angle-summary]')?.textContent?.includes('特写');",
        "angle distance close-up",
    )
    assert automation.eval("return document.querySelector('[data-testid=image-angle-submit]').disabled;") is False
    rd.click_selector(automation, "[data-testid=image-angle-submit]")
    dom.wait_selector(automation, "[data-testid=image-angle-modal]", "second angle modal closed", absent=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before) + 2};",
        "second angle node rendered",
    )
    nodes_after_second = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    angle2_entry = next(
        entry for entry in nodes_after_second if entry["node"]["id"] not in before_ids | {angle_id}
    )
    angle2_id = str(angle2_entry["node"]["id"])
    assert angle2_entry["node"]["name"] == f"{source_name} 换视角 2", angle2_entry["node"]["name"]
    assert angle2_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    for existing in nodes_after:
        assert not boxes_overlap(existing, angle2_entry), (existing, angle2_entry)
    wait_for(
        automation,
        f"const e=document.querySelector('.react-flow__edge[data-id=\"{source_id}->{angle2_id}\"]');"
        "return Boolean(e&&!e.classList.contains('is-connection-feedback')&&!e.classList.contains('is-recently-created'));",
        "visible mode shows normal angle edge",
    )
    assert dom.mygo_call(automation, "Generation.ListProjectTasks", project_id) == []
    assert len(fake.image_requests) == 2, fake.image_requests
    second_payload = json.loads(fake.image_requests[1]["raw"])
    second_prompt = str(second_payload["prompt"])
    assert second_payload["model"] == "MiniMax-H3-Image" and second_payload["area"] == "1K", second_payload
    assert second_payload["aspect_ratio"] == "auto" and second_payload["n"] == 1, second_payload
    second_azimuth_clause, second_elevation_clause = _angle_prompt_fragments(45, 10)
    assert second_azimuth_clause in second_prompt and second_elevation_clause in second_prompt, second_prompt
    assert "Change to an extreme close-up / close-up shot" in second_prompt, second_prompt
    assert "[Additional User Instructions]" not in second_prompt, second_prompt
    deriv2_rows = db.query_readonly(
        db_path,
        "SELECT params_json FROM asset_derivations WHERE asset_id=?",
        (angle2_entry["node"]["current_asset_id"],),
    )
    assert len(deriv2_rows) == 1
    deriv2 = json.loads(deriv2_rows[0]["params_json"])
    assert deriv2["azimuth"] == 45 and deriv2["elevation"] == 10 and deriv2["distance"] == "close_up", deriv2
    assert deriv2["extra_prompt"] == "" and deriv2["provider_name"] == renamed_provider, deriv2
    assert deriv2["resolution"] == "1K" and deriv2["model_display_name"] == "MiniMax-H3-Image", deriv2
    angle2_asset = dom.mygo_call(automation, "Assets.GetAsset", angle2_entry["node"]["current_asset_id"])
    assert (media_root / angle2_asset["relative_path"]).read_bytes() == fake.image_outputs[second_prompt]

    # 7. 单步 Ctrl+Z / Ctrl+Shift+Z 双向撤销重做第二个节点与自动连线，节点一与原节点不受影响
    angle2_refs_before = dom.get_node(automation, angle2_id)["node_references"]
    angle2_slot_before = dom.get_config(automation, angle2_id)["references"][0]["id"]
    angle1_entry_before = next(entry for entry in nodes_after_second if entry["node"]["id"] == angle_id)
    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{angle2_id}\"]')"
        f"&&document.querySelectorAll('.react-flow__node').length==={len(nodes_before) + 1}"
        f"&&!document.querySelector('.react-flow__edge[data-id=\"{source_id}->{angle2_id}\"]');",
        "undo removes second angle node and edge",
    )
    assert dom.exists(automation, f'[data-id="{angle_id}"]')
    assert dom.mygo_call(automation, "Nodes.GetNode", source_id)["current_asset_id"] == source_asset_id

    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{angle2_id}\"]'))"
        f"&&document.querySelectorAll('.react-flow__node').length==={len(nodes_before) + 2}"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{source_id}->{angle2_id}\"]'));",
        "redo restores second angle node and edge",
    )
    restored = next(
        entry
        for entry in dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
        if entry["node"]["id"] == angle2_id
    )
    assert restored["x"] == angle2_entry["x"] and restored["y"] == angle2_entry["y"]
    assert restored["node"]["name"] == angle2_entry["node"]["name"]
    assert restored["node"]["current_asset_id"] == angle2_entry["node"]["current_asset_id"]
    assert dom.get_node(automation, angle2_id)["node_references"] == angle2_refs_before
    assert dom.get_config(automation, angle2_id)["references"][0]["id"] == angle2_slot_before
    angle1_entry_after = next(
        entry
        for entry in dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
        if entry["node"]["id"] == angle_id
    )
    for key in ("x", "y"):
        assert angle1_entry_after[key] == angle1_entry_before[key], (key, angle1_entry_before, angle1_entry_after)
    for key in ("name", "current_asset_id", "node_references"):
        assert angle1_entry_after["node"][key] == angle1_entry_before["node"][key], (
            key,
            angle1_entry_before["node"][key],
            angle1_entry_after["node"][key],
        )
    source_final = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_final[key] == source_before[key], (key, source_before[key], source_final[key])
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha


def run_image_angle_narrow_i18n_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    ctx: SuiteContext,
    temp_path: Path,
    media_root: Path,
    fake: FakeProviderServer,
) -> None:
    """在 860×560 英文界面验收视角模态零裁切溢出、英文双入口文案、来源信息抽屉与生成闭环"""
    ensure_focus(automation, rd)
    project_id = dom.create_project(automation, "Angle Narrow EN")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    providers.create_minimax_provider(
        automation,
        "MiniMax Narrow",
        base_url=fake.base_url,
        models=("MiniMax-H3-Image",),
    )
    src_file = write_png(temp_path / "angle-narrow.png", 240, 160, (72, 118, 176))
    node_id = dom.add_node_at(automation, "image", 220, 210)
    dom.import_node_media(automation, node_id, src_file)
    wait_for(
        automation,
        f"const img=document.querySelector('[data-id=\"{node_id}\"] img');"
        "return Boolean(img&&img.complete&&img.naturalWidth===240&&img.naturalHeight===160);",
        "narrow en source image cached",
    )
    before_requests = len(fake.image_requests)
    _open_node_viewer(automation, node_id)
    dom.wait_selector(automation, "[data-testid=viewer-angle-button]", "en viewer angle orb", visible=True)
    assert (
        automation.eval(
            "return document.querySelector('[data-testid=viewer-angle-button]')?.getAttribute('aria-label');"
        )
        == "Change Angle"
    )
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(
            stage_rect["left"] + stage_rect["width"] * 0.5,
            stage_rect["top"] + stage_rect["height"] * 0.5,
        ),
    )
    dom.wait_selector(automation, "[data-testid=viewer-stage-angle]", "en viewer stage angle item", visible=True)
    assert dom.text_of(automation, "[data-testid=viewer-stage-angle]") == "Change Angle"
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "en viewer stage menu closed", absent=True)
    rd.click_selector(automation, "[data-testid=viewer-angle-button]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "en viewer closed before angle modal", absent=True)
    _wait_angle_modal_ready(automation, 240, 160, "en narrow")
    assert automation.eval("return document.querySelectorAll('[role=dialog]').length;") == 1
    header_text = dom.text_of(automation, ".image-angle-header")
    assert "Change Angle" in header_text, header_text
    assert dom.text_of(automation, "[data-testid=image-angle-summary]") == (
        "Front 0° · Eye level 0° · Keep original framing"
    )
    assert dom.text_of(automation, "[data-testid=image-angle-distance-select]") == "Keep original framing"
    assert (
        automation.eval(
            "return document.querySelector('[data-testid=image-angle-extra-input]')?.placeholder;"
        )
        == "Add details to keep or complete"
    )
    footer_labels = automation.eval(
        "return [...document.querySelectorAll('.image-angle-footer button')].map(b=>b.textContent.trim());"
    )
    assert footer_labels == ["Cancel", "Generate new angle"], footer_labels
    assert automation.eval("return document.querySelector('[data-testid=image-angle-submit]').disabled;") is True
    assert_angle_modal_layout_clean(automation, "angle modal en 860x560")
    ctx.capture_scene(automation, "image-editing-07-angle-narrow-en-workbench.png")

    dom.select_option(automation, "[data-testid=image-angle-preset-select]", "High-angle shot")
    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=image-angle-summary]')?.textContent?.trim()??'';"
        "return t==='Front 0° · High angle 45° · Wide shot';",
        "en angle high preset summary",
    )
    dom.set_input(automation, "image-angle-extra-input", "Narrow view note")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-angle-extra-input]')?.value==='Narrow view note';",
        "en angle extra input",
    )
    assert_angle_modal_layout_clean(automation, "angle modal en 860x560 dirty")
    rd.click_selector(automation, "[data-testid=image-angle-submit]")
    dom.wait_selector(automation, "[data-testid=image-angle-modal]", "en angle modal closed", absent=True)
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2"
        "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
        "en angle node rendered",
    )
    nodes_after = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    angle_entry = next(entry for entry in nodes_after if entry["node"]["id"] != node_id)
    angle_id = str(angle_entry["node"]["id"])
    assert angle_entry["node"]["name_is_auto"] is True
    assert angle_entry["node"]["name"].endswith(" Angle"), angle_entry["node"]["name"]
    assert angle_entry["node"]["media"]["has_metadata"] is False
    assert angle_entry["node"]["media"]["has_derivation"] is True
    assert (
        angle_entry["node"]["media"]["width"],
        angle_entry["node"]["media"]["height"],
    ) == (640, 360), angle_entry
    assert dom.mygo_call(automation, "Generation.ListProjectTasks", project_id) == []
    assert len(fake.image_requests) == before_requests + 1, fake.image_requests
    request_payload = json.loads(fake.image_requests[-1]["raw"])
    prompt = str(request_payload["prompt"])
    assert request_payload["model"] == "MiniMax-H3-Image" and request_payload["area"] == "1K", request_payload
    assert request_payload["aspect_ratio"] == "auto" and request_payload["n"] == 1, request_payload
    assert _angle_image_url(request_payload).startswith("data:image/png;base64,")
    assert "Front 0°" not in prompt
    assert "Orbit the camera around the subject by 0 degrees horizontally" in prompt, prompt
    assert "Set the camera elevation to 45 degrees" in prompt, prompt
    assert "Change to a wide full-body / environmental shot" in prompt, prompt
    assert "[Additional User Instructions]\nNarrow view note" in prompt, prompt
    angle_asset = dom.mygo_call(automation, "Assets.GetAsset", angle_entry["node"]["current_asset_id"])
    angle_path = media_root / angle_asset["relative_path"]
    assert angle_path.is_file()
    assert angle_path.read_bytes() == fake.image_outputs[prompt]

    # 英文来源信息抽屉展示英文视角参数与冻结模型快照，且在 860×560 下无标题遮挡
    dom.context_menu(automation, f'[data-id="{angle_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "en angle node context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "Source Info"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "en angle source info drawer", visible=True)
    dom.wait_selector(
        automation,
        "[data-testid=viewer-derivation-operation]",
        "en angle derivation ready",
        visible=True,
    )
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=metadata-input-0] img');"
        "return Boolean(img&&img.complete&&img.naturalWidth>0);",
        "en angle source thumbnail loaded",
    )
    dom.wait_dialog_settled(automation, "[data-testid=viewer-metadata-panel]", "en angle source info settled")
    drawer = automation.eval(
        r"""
        const panel = document.querySelector("[data-testid=viewer-metadata-panel]");
        const text = (sel) => panel.querySelector(sel)?.textContent?.trim() ?? "";
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return {left: r.left, right: r.right, top: r.top, bottom: r.bottom};
        };
        const title = panel.querySelector("header span");
        return {
          aria: panel.getAttribute("aria-label") ?? "",
          op: text("[data-testid=viewer-derivation-operation]"),
          caption: panel.querySelector("table caption")?.textContent?.trim() ?? "",
          azimuth: text("[data-testid=viewer-parameter-azimuth]"),
          elevation: text("[data-testid=viewer-parameter-elevation]"),
          distance: text("[data-testid=viewer-parameter-distance]"),
          model: text("[data-testid=viewer-parameter-model]"),
          outputSize: text("[data-testid=viewer-parameter-output_size]"),
          resolution: text("[data-testid=viewer-parameter-resolution]"),
          extra: text("[data-testid=viewer-derivation-extra-prompt]"),
          hasApply: Boolean(panel.querySelector("[data-testid=viewer-apply-config]")),
          titleRect: rect(title),
          toolsRect: rect(document.querySelector("[data-testid=viewer-stage-tools]")),
          chromeRect: rect(document.querySelector(".viewer-stage-chrome")),
          titleScrollWidth: title.scrollWidth,
          titleClientWidth: title.clientWidth,
          panelHorizontalOverflow: panel.scrollWidth > panel.clientWidth + 1,
        };
        """
    )
    assert drawer["aria"] == "Source Info", drawer
    assert "Change Viewing Angle" in drawer["op"], drawer
    assert drawer["caption"] == "Angle Parameters", drawer
    assert "Horizontal Angle" in drawer["azimuth"] and "Front 0°" in drawer["azimuth"], drawer
    assert "Vertical Angle" in drawer["elevation"] and "High angle 45°" in drawer["elevation"], drawer
    assert "Shot Distance" in drawer["distance"] and "Wide shot" in drawer["distance"], drawer
    assert "Model" in drawer["model"] and "MiniMax-H3-Image · MiniMax Narrow" in drawer["model"], drawer
    assert "640×360" in drawer["outputSize"] and "1K" in drawer["resolution"], drawer
    assert "Narrow view note" in drawer["extra"], drawer
    assert not drawer["hasApply"], drawer
    assert not drawer["panelHorizontalOverflow"], drawer
    assert not _rects_overlap(drawer["titleRect"], drawer["toolsRect"]), drawer
    assert not _rects_overlap(drawer["titleRect"], drawer["chromeRect"]), drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    dom.close_viewer(automation)
    dom.flush_pending(automation)
    automation.menu("File", "Quit Kurobako")
