"""同步视角编辑工作台、查看器与画布双入口、来源信息及双语窄视口 E2E 共享流程"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from e2e import db, dom, providers
from e2e.fake_provider import FakeProviderServer
from e2e.image_editor_helpers import (
    VIS_ALL,
    VIS_HIDDEN,
    boxes_overlap,
    ensure_focus,
    install_new_edge_probe,
    open_node_viewer,
    rects_overlap,
    select_visibility,
    wait_new_edge_probe_gone,
)
from e2e.harness import Automation, SuiteContext, wait_for
from e2e.media_fixtures import sha256_hex, write_png
from e2e.remote_desktop import KEY_ESC, RemoteDesktopSession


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
        "const el=document.querySelector('[data-testid=image-angle-model-select]');"
        "return Boolean(el&&el.textContent.includes('MiniMax-H3-Image'));",
        f"{label} angle model picker ready",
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
        const header = dialog.querySelector(".media-editor-header");
        const body = dialog.querySelector(".media-editor-body");
        const footer = dialog.querySelector(".media-editor-insp-foot");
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
        const inspector = body.querySelector(".media-editor-inspector");
        const controls = body.querySelector(".media-editor-insp-scroll");
        if (!stage || !inspector || !controls) return [...violations, {kind: "stage-or-controls-missing"}].slice(0, 30);
        const sr = R(stage);
        const ir = R(inspector);
        const cr = R(controls);
        if (sr.w <= 0 || sr.h < 180) violations.push({kind: "stage-collapsed", sr});
        if (ir.w <= 0 || ir.h <= 0 || cr.w <= 0 || cr.h <= 0) violations.push({kind: "controls-collapsed", ir, cr});
        if (overlap(sr, ir)) violations.push({kind: "stage-controls-overlap", sr, ir});
        if (!inside(sr, br)) violations.push({kind: "stage-outside-body", sr, br});
        if (!inside(ir, br)) violations.push({kind: "controls-outside-body", ir, br});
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
          "image-angle-model-select",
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

    # 1. 入口一：共用大查看器舞台菜单与右上「编辑」下拉「改变视角」，先关闭查看器再打开视角模态
    open_node_viewer(automation, source_id)
    dom.wait_selector(automation, "[data-testid=viewer-edit-button]", "viewer edit button", visible=True)
    tool_labels = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-tools] button')]"
        ".map(b=>b.getAttribute('aria-label')||b.textContent.trim());"
    )
    assert tool_labels == ["编辑", "另存为"], tool_labels
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(
            stage_rect["left"] + stage_rect["width"] * 0.5,
            stage_rect["top"] + stage_rect["height"] * 0.5,
        ),
    )
    dom.open_viewer_stage_edit_submenu(automation, rd=rd)
    dom.wait_selector(automation, "[data-testid=viewer-stage-angle]", "viewer stage angle item", visible=True)
    menu_labels = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-edit-menu] [role=menuitem]')]"
        ".map(e=>e.textContent.trim());"
    )
    assert menu_labels == ["裁剪", "批注", "局部重绘", "改变视角"], menu_labels
    rd.press_keycode(KEY_ESC)
    if dom.exists(automation, "[data-testid=viewer-stage-menu]"):
        rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "viewer stage menu closed", absent=True)
    assert dom.exists(automation, "[data-testid=media-viewer]")
    dom.click_viewer_edit(automation, "angle", rd=rd)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before angle modal", absent=True)
    _wait_angle_modal_ready(automation, 400, 300, "viewer entry")
    assert automation.eval("return document.querySelectorAll('[role=dialog]').length;") == 1
    assert "改变视角" in dom.text_of(automation, ".media-editor-header")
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

    # 3. 提交生成：隐藏连线模式下触发只读成线回显，立即关模态并提交标准后台 Generation Task（不入撤销栈）
    undo_before = dom.mygo_call(automation, "Undo.State", project_id)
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
    assert angle_name == f"{source_name} · 视角", angle_name
    assert angle_entry["node"]["name_is_auto"] is True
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

    # 4. 等待后台 Generation Task 完成，断言命中 /v1/images/edits、写入 AI Asset Metadata 且无衍生记录
    angle_task = wait_for(
        automation,
        f"const tasks=(await window.mygo.call('Generation.GetProjectTasksSnapshot',{json.dumps(project_id)},50)).list_tasks;"
        f"const t=tasks.find(x=>x.node_id==={json.dumps(angle_id)});"
        "return t&&t.status==='succeeded'?t:null;",
        "angle generation task succeeded",
        timeout=45.0,
    )
    assert angle_task["target_kind"] == "node" and angle_task["driver_kind"] == "cloud", angle_task
    dom.wait_node_lock(automation, angle_id, locked=False)
    angle_node = wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(angle_id)});"
        "return n.current_asset_id&&n.version_count===1?n:null;",
        "angle node version committed",
    )
    assert angle_node["type_locked"] is True
    assert angle_node["media"]["has_metadata"] is True
    assert angle_node["media"]["has_derivation"] is False
    assert (angle_node["media"]["width"], angle_node["media"]["height"]) == (640, 360), angle_node
    assert dom.mygo_call(automation, "Undo.State", project_id)["depth"] == undo_before["depth"]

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

    angle_asset_id = str(angle_node["current_asset_id"])
    angle_asset = dom.mygo_call(automation, "Assets.GetAsset", angle_asset_id)
    angle_path = media_root / angle_asset["relative_path"]
    assert angle_path.is_file(), angle_path
    assert angle_path.read_bytes() == fake.image_outputs[prompt], "stored angle output differs from provider bytes"

    assert db.query_readonly(db_path, "SELECT 1 FROM asset_derivations WHERE asset_id=?", (angle_asset_id,)) == []
    meta = dom.mygo_call(automation, "Assets.GetAssetMetadata", angle_asset_id)
    assert meta and meta["model_id"] == "MiniMax-H3-Image" and meta["provider_id"] == provider_id, meta
    assert meta["input_mode"] == "reference", meta
    meta_prompt = dom.config_prompt_text(meta)
    assert azimuth_clause in meta_prompt and elevation_clause in meta_prompt and extra_prompt in meta_prompt, meta_prompt
    assert [(i["slot_index"], i["kind"], i["input_asset_id"]) for i in meta["inputs"]] == [
        (0, "image", source_asset_id)
    ], meta["inputs"]

    # 原节点与原图零变动
    source_after = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    # 5. 重命名供应商后，右键有「保存提示词」且「生成信息」抽屉按 provider_id 动态显示最新供应商名
    renamed_provider = "MiniMax 视角已更名"
    _rename_provider(automation, provider_id, renamed_provider)
    dom.context_menu(automation, f'[data-id="{angle_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "angle node context menu", visible=True)
    assert dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "生成信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "angle metadata drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-model]", "angle metadata model ready", visible=True)
    dom.wait_dialog_settled(automation, "[data-testid=viewer-metadata-panel]", "angle metadata settled")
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
          model: text("[data-testid=viewer-metadata-model]"),
          provider: text("[data-testid=viewer-metadata-provider]"),
          prompt: text("[data-testid=viewer-metadata-prompt]"),
          fullText: panel.textContent ?? "",
          hasApply: Boolean(panel.querySelector("[data-testid=viewer-apply-config]")),
          hasCopyPrompt: Boolean(panel.querySelector("[data-testid=viewer-copy-prompt]")),
          hasDerivation: Boolean(panel.querySelector("[data-testid=viewer-derivation-operation]")),
          titleRect: rect(title),
          toolsRect: rect(document.querySelector("[data-testid=viewer-stage-tools]")),
          chromeRect: rect(document.querySelector(".viewer-stage-chrome")),
          titleScrollWidth: title.scrollWidth,
          titleClientWidth: title.clientWidth,
        };
        """
    )
    assert drawer["aria"] == "生成信息", drawer
    assert "MiniMax-H3-Image" in drawer["model"], drawer
    assert renamed_provider in drawer["provider"], drawer
    assert extra_prompt in drawer["prompt"] and azimuth_clause in drawer["prompt"], drawer
    assert drawer["hasApply"] and drawer["hasCopyPrompt"] and not drawer["hasDerivation"], drawer
    assert not rects_overlap(drawer["titleRect"], drawer["toolsRect"]), drawer
    assert not rects_overlap(drawer["titleRect"], drawer["chromeRect"]), drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    ctx.capture_scene(automation, "image-editing-06-angle-source-info.png")
    dom.close_viewer(automation)

    # 6. 入口二：画布节点 Node Action Bar「编辑 -> 改变视角」，快捷预设 + 景别下拉提交第二个无重叠节点
    select_visibility(automation, rd, VIS_ALL, "连线显示：全部显示")
    dom.click_node_action_edit(automation, source_id, "angle")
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
    assert angle2_entry["node"]["name"] == f"{source_name} · 视角 2", angle2_entry["node"]["name"]
    assert angle2_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    for existing in nodes_after:
        assert not boxes_overlap(existing, angle2_entry), (existing, angle2_entry)
    wait_for(
        automation,
        f"const e=document.querySelector('.react-flow__edge[data-id=\"{source_id}->{angle2_id}\"]');"
        "return Boolean(e&&!e.classList.contains('is-connection-feedback')&&!e.classList.contains('is-recently-created'));",
        "visible mode shows normal angle edge",
    )
    wait_for(
        automation,
        f"const tasks=(await window.mygo.call('Generation.GetProjectTasksSnapshot',{json.dumps(project_id)},50)).list_tasks;"
        f"const t=tasks.find(x=>x.node_id==={json.dumps(angle2_id)});"
        "return t&&t.status==='succeeded'?t:null;",
        "second angle generation task succeeded",
        timeout=45.0,
    )
    dom.wait_node_lock(automation, angle2_id, locked=False)
    angle2_node = wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(angle2_id)});"
        "return n.current_asset_id&&n.version_count===1?n:null;",
        "second angle node version committed",
    )
    assert angle2_node["media"]["has_metadata"] is True and angle2_node["media"]["has_derivation"] is False
    assert dom.mygo_call(automation, "Undo.State", project_id)["depth"] == undo_before["depth"]
    assert len(fake.image_requests) == 2, fake.image_requests
    second_payload = json.loads(fake.image_requests[1]["raw"])
    second_prompt = str(second_payload["prompt"])
    assert second_payload["model"] == "MiniMax-H3-Image" and second_payload["area"] == "1K", second_payload
    assert second_payload["aspect_ratio"] == "auto" and second_payload["n"] == 1, second_payload
    second_azimuth_clause, second_elevation_clause = _angle_prompt_fragments(45, 10)
    assert second_azimuth_clause in second_prompt and second_elevation_clause in second_prompt, second_prompt
    assert "Change to an extreme close-up / close-up shot" in second_prompt, second_prompt
    assert "[Additional User Instructions]" not in second_prompt, second_prompt
    angle2_asset_id = str(angle2_node["current_asset_id"])
    assert db.query_readonly(db_path, "SELECT 1 FROM asset_derivations WHERE asset_id=?", (angle2_asset_id,)) == []
    meta2 = dom.mygo_call(automation, "Assets.GetAssetMetadata", angle2_asset_id)
    assert meta2 and meta2["provider_id"] == provider_id and meta2["model_id"] == "MiniMax-H3-Image", meta2
    angle2_asset = dom.mygo_call(automation, "Assets.GetAsset", angle2_asset_id)
    assert (media_root / angle2_asset["relative_path"]).read_bytes() == fake.image_outputs[second_prompt]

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
    open_node_viewer(automation, node_id)
    dom.open_viewer_edit_menu(automation, rd=rd)
    dom.wait_selector(automation, "[data-testid=viewer-edit-angle]", "en viewer edit angle item", visible=True)
    assert dom.text_of(automation, "[data-testid=viewer-edit-angle]") == "Change Angle"
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-edit-menu]", "en viewer edit menu closed", absent=True)
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(
            stage_rect["left"] + stage_rect["width"] * 0.5,
            stage_rect["top"] + stage_rect["height"] * 0.5,
        ),
    )
    dom.open_viewer_stage_edit_submenu(automation, rd=rd)
    dom.wait_selector(automation, "[data-testid=viewer-stage-angle]", "en viewer stage angle item", visible=True)
    assert dom.text_of(automation, "[data-testid=viewer-stage-angle]") == "Change Angle"
    rd.press_keycode(KEY_ESC)
    if dom.exists(automation, "[data-testid=viewer-stage-menu]"):
        rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "en viewer stage menu closed", absent=True)
    dom.click_viewer_edit(automation, "angle", rd=rd)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "en viewer closed before angle modal", absent=True)
    _wait_angle_modal_ready(automation, 240, 160, "en narrow")
    assert automation.eval("return document.querySelectorAll('[role=dialog]').length;") == 1
    header_text = dom.text_of(automation, ".media-editor-header")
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
        "return [...document.querySelectorAll('.media-editor-insp-foot button')].map(b=>b.textContent.trim());"
    )
    assert footer_labels == ["Cancel", "Generate"], footer_labels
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
    assert angle_entry["node"]["name"].endswith(" · Angle"), angle_entry["node"]["name"]
    angle_task = wait_for(
        automation,
        f"const tasks=(await window.mygo.call('Generation.GetProjectTasksSnapshot',{json.dumps(project_id)},50)).list_tasks;"
        f"const t=tasks.find(x=>x.node_id==={json.dumps(angle_id)});"
        "return t&&t.status==='succeeded'?t:null;",
        "en angle generation task succeeded",
        timeout=45.0,
    )
    assert angle_task["target_kind"] == "node" and angle_task["driver_kind"] == "cloud", angle_task
    dom.wait_node_lock(automation, angle_id, locked=False)
    angle_node = wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(angle_id)});"
        "return n.current_asset_id&&n.version_count===1?n:null;",
        "en angle node version committed",
    )
    assert angle_node["media"]["has_metadata"] is True
    assert angle_node["media"]["has_derivation"] is False
    assert (angle_node["media"]["width"], angle_node["media"]["height"]) == (640, 360), angle_node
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
    angle_asset = dom.mygo_call(automation, "Assets.GetAsset", angle_node["current_asset_id"])
    angle_path = media_root / angle_asset["relative_path"]
    assert angle_path.is_file()
    assert angle_path.read_bytes() == fake.image_outputs[prompt]

    # 英文生成信息抽屉展示冻结模型、供应商与结构化提示词，且在 860×560 下无标题遮挡
    dom.context_menu(automation, f'[data-id="{angle_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "en angle node context menu", visible=True)
    assert dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "Generation Info"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "en angle metadata drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-model]", "en angle metadata model ready", visible=True)
    dom.wait_dialog_settled(automation, "[data-testid=viewer-metadata-panel]", "en angle metadata settled")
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
          model: text("[data-testid=viewer-metadata-model]"),
          provider: text("[data-testid=viewer-metadata-provider]"),
          prompt: text("[data-testid=viewer-metadata-prompt]"),
          hasApply: Boolean(panel.querySelector("[data-testid=viewer-apply-config]")),
          hasDerivation: Boolean(panel.querySelector("[data-testid=viewer-derivation-operation]")),
          titleRect: rect(title),
          toolsRect: rect(document.querySelector("[data-testid=viewer-stage-tools]")),
          chromeRect: rect(document.querySelector(".viewer-stage-chrome")),
          titleScrollWidth: title.scrollWidth,
          titleClientWidth: title.clientWidth,
          panelHorizontalOverflow: panel.scrollWidth > panel.clientWidth + 1,
        };
        """
    )
    assert drawer["aria"] == "Asset Metadata", drawer
    assert "MiniMax-H3-Image" in drawer["model"], drawer
    assert "MiniMax Narrow" in drawer["provider"], drawer
    assert "Narrow view note" in drawer["prompt"], drawer
    assert drawer["hasApply"] and not drawer["hasDerivation"], drawer
    assert not drawer["panelHorizontalOverflow"], drawer
    assert not rects_overlap(drawer["titleRect"], drawer["toolsRect"]), drawer
    assert not rects_overlap(drawer["titleRect"], drawer["chromeRect"]), drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    dom.close_viewer(automation)
    dom.flush_pending(automation)
    automation.menu("File", "Quit Kurobako")
