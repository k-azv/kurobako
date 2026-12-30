"""同步视角编辑工作台核心桌面 E2E 流程（3D 球台拖拽、结构化提示词请求与落盘元数据）"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from e2e import db, dom
from e2e.fake_provider import FakeProviderServer
from e2e.image_editor_helpers import boxes_overlap, ensure_focus
from e2e.harness import Automation, SuiteContext, wait_for
from e2e.media_fixtures import sha256_hex
from e2e.remote_desktop import RemoteDesktopSession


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
    project_id: str,
    source_id: str,
    source_asset_id: str,
    source_sha: str,
    source_name: str,
    media_root: Path,
    fake: FakeProviderServer,
    provider_id: str,
) -> None:
    """验收 3D 视角编辑主路径：球台拖拽、提交后台生图、校验 /v1/images/edits 结构化提示词与 AI 元数据"""
    ensure_focus(automation, rd)
    source_before = dom.get_node(automation, source_id)
    nodes_before = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    source_entry = next(entry for entry in nodes_before if entry["node"]["id"] == source_id)
    before_ids = {entry["node"]["id"] for entry in nodes_before}
    source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
    assert fake.image_requests == [], f"unexpected prior /v1/images/edits calls: {fake.image_requests}"

    dom.click_node_action_edit(automation, source_id, "angle")
    _wait_angle_modal_ready(automation, 400, 300, "canvas menu entry")
    assert "改变视角" in dom.text_of(automation, ".media-editor-header")
    assert dom.text_of(automation, "[data-testid=image-angle-summary]") == "正面 0° · 平视 0° · 保持原景别"
    assert automation.eval("return document.querySelector('[data-testid=image-angle-submit]').disabled;") is True

    # 真实指针拖拽 3D 轨道球台：水平右转超过 90° 触发背面朝向指示，并抬升俯仰角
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
    assert azimuth > 90 and elevation > 0, (azimuth, elevation)
    assert dom.exists(automation, "[data-testid=image-angle-back-indicator]")
    assert (
        automation.eval("return document.querySelector('[data-testid=image-angle-card]')?.dataset.backFacing;")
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
    ctx.capture_scene(automation, "image-editing-05-angle-workbench.png")

    undo_before = dom.mygo_call(automation, "Undo.State", project_id)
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
    assert any(ref["source_node_id"] == source_id for ref in dom.get_node(automation, angle_id)["node_references"])
    assert dom.text_of(automation, "[data-testid=canvas-notice]") == f"已创建视角节点「{angle_name}」"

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
    payload = json.loads(fake.image_requests[0]["raw"])
    assert payload["model"] == "MiniMax-H3-Image", payload
    assert payload["aspect_ratio"] == "auto" and payload["area"] == "1K" and payload["n"] == 1, payload
    assert payload["response_format"] == "url", payload
    assert _angle_image_url(payload).startswith("data:image/png;base64,")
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
    assert (media_root / angle_asset["relative_path"]).read_bytes() == fake.image_outputs[prompt]
    assert dom.mygo_call(automation, "Assets.GetAssetDerivation", angle_asset_id) is None
    meta = dom.mygo_call(automation, "Assets.GetAssetMetadata", angle_asset_id)
    assert meta and meta["model_id"] == "MiniMax-H3-Image" and meta["provider_id"] == provider_id, meta
    assert meta["input_mode"] == "reference", meta
    meta_prompt = dom.config_prompt_text(meta)
    assert azimuth_clause in meta_prompt and elevation_clause in meta_prompt and extra_prompt in meta_prompt, meta_prompt
    assert [(i["slot_index"], i["kind"], i["input_asset_id"]) for i in meta["inputs"]] == [
        (0, "image", source_asset_id)
    ], meta["inputs"]

    source_after = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha
