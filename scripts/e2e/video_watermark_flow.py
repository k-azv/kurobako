"""视频叠加图片水印（video_overlay_watermark）代表性 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import struct
import subprocess
from typing import Any
import zlib

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean
from e2e.media_editor_helpers import (
    assert_no_overlap_with,
    canvas_entries_by_id,
    list_project_tasks,
    lookup_asset_disk_path,
)
from e2e.media_fixtures import sha256_hex
from e2e.remote_desktop import KEY_LEFT, KEY_RIGHT, RemoteDesktopSession

WATERMARK_ARCHIVE_RE = re.compile(r"-watermark\.mp4$")
SAR_BG_RGB = (24, 48, 128)


def _require_tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"video_editing E2E requires {name}")
    return path


def _write_hollow_frame_rgba_png(
    path: Path,
    width: int,
    height: int,
    *,
    border: int,
    fg_rgb: tuple[int, int, int] = (255, 255, 255),
) -> bytes:
    """生成外圈不透明、中心透明的 8-bit RGBA PNG，用于水印包围盒对照"""

    def chunk(kind: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(kind + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", crc)

    opaque = bytes((fg_rgb[0], fg_rgb[1], fg_rgb[2], 255))
    transparent = b"\x00\x00\x00\x00"
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        for x in range(width):
            if x < border or x >= width - border or y < border or y >= height - border:
                raw.extend(opaque)
            else:
                raw.extend(transparent)
    data = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return data


def _make_solid_mp4(
    path: Path,
    *,
    width: int,
    height: int,
    color_rgb: tuple[int, int, int],
    duration_s: float = 2.0,
    fps: int = 10,
    sar: str | None = None,
    with_audio: bool = False,
) -> bytes:
    ffmpeg = _require_tool("ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    r, g, b = color_rgb
    cmd = [
        ffmpeg, "-y", "-nostdin", "-v", "error",
        "-f", "lavfi", "-i", f"color=c=0x{r:02x}{g:02x}{b:02x}:s={width}x{height}:r={fps}:d={duration_s}",
    ]
    if with_audio:
        cmd.extend(["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=44100:duration={duration_s}"])
    if sar:
        cmd.extend(["-vf", f"setsar={sar}"])
    cmd.extend(["-map", "0:v:0"])
    if with_audio:
        cmd.extend(["-map", "1:a:0", "-c:a", "aac", "-b:a", "64k", "-shortest"])
    cmd.extend(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)])
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    return path.read_bytes()


def _probe_video_meta(path: Path) -> dict[str, Any]:
    ffprobe = _require_tool("ffprobe")
    res = subprocess.run(
        [
            ffprobe, "-v", "error",
            "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,sample_aspect_ratio",
            "-of", "json", str(path),
        ],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=20,
    )
    data = json.loads(res.stdout.decode("utf-8"))
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    duration_s = float(data.get("format", {}).get("duration", 0.0))
    return {
        "duration_ms": round(duration_s * 1000),
        "width": int(video["width"]) if video else 0,
        "height": int(video["height"]) if video else 0,
        "sar": str(video.get("sample_aspect_ratio") or "") if video else "",
        "has_audio": audio is not None,
    }


def _decode_rgb_frame(path: Path, width: int, height: int, *, time_s: float = 0.5) -> bytes:
    ffmpeg = _require_tool("ffmpeg")
    res = subprocess.run(
        [
            ffmpeg, "-v", "error", "-nostdin",
            "-ss", f"{time_s:.3f}", "-i", str(path),
            "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=20,
    )
    raw = res.stdout
    expected_len = width * height * 3
    assert len(raw) == expected_len, f"expected {width}x{height} rgb24 ({expected_len}B), got {len(raw)}B"
    return raw


def _find_overlay_bbox(
    raw: bytes,
    width: int,
    height: int,
    bg_rgb: tuple[int, int, int],
    *,
    diff_threshold: int = 35,
) -> tuple[int, int, int, int]:
    min_x, min_y = width, height
    max_x, max_y = -1, -1
    for y in range(height):
        row_off = y * width * 3
        for x in range(width):
            off = row_off + x * 3
            if (
                abs(raw[off] - bg_rgb[0]) > diff_threshold
                or abs(raw[off + 1] - bg_rgb[1]) > diff_threshold
                or abs(raw[off + 2] - bg_rgb[2]) > diff_threshold
            ):
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
    assert max_x >= min_x and max_y >= min_y, (
        f"no watermark pixels found above threshold {diff_threshold} against bg={bg_rgb}"
    )
    return min_x, min_y, max_x + 1, max_y + 1


def _project_assets_for_blob(db_path: Path, project_id: str, blob_id: str) -> list[dict[str, Any]]:
    rows = db.query_readonly(
        db_path,
        "SELECT id, name, kind, status, blob_id FROM project_assets WHERE project_id = ? AND blob_id = ?",
        (project_id, blob_id),
    )
    return [dict(r) for r in rows]


def _wait_watermark_modal_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", f"{label} modal open", visible=True)
    dom.wait_selector(automation, "[data-testid=video-watermark-stage]", f"{label} watermark tool active", visible=True)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-watermark-video]');"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0);",
        f"{label} video metadata ready",
        timeout=15.0,
    )


def _sample_preview_normalized_bbox(automation: Automation) -> dict[str, float]:
    return automation.eval(
        "const c=document.querySelector('[data-testid=video-watermark-content-box]')?.getBoundingClientRect();"
        "const o=document.querySelector('[data-testid=video-watermark-overlay] img')?.getBoundingClientRect();"
        "if(!c||!o||c.width<=0||c.height<=0||o.width<=0||o.height<=0)return null;"
        "return {"
        "  left: (o.left - c.left) / c.width,"
        "  top: (o.top - c.top) / c.height,"
        "  width: o.width / c.width,"
        "  height: o.height / c.height,"
        "  overlayPxW: o.width,"
        "  overlayPxH: o.height,"
        "};"
    )


def _set_watermark_slider(
    automation: Automation,
    rd: RemoteDesktopSession,
    slider_testid: str,
    target_value: int,
    label: str,
) -> None:
    dom.wait_selector(automation, f"[data-testid={slider_testid}]", label, visible=True)
    current_value = int(
        automation.eval(
            f"const el=document.querySelector('[data-testid={slider_testid}-input]');"
            "return parseInt(el?.value||'0', 10);"
        )
    )
    delta = target_value - current_value
    if delta == 0:
        return
    automation.eval(
        f"const ctrl=document.querySelector('[data-testid={slider_testid}]');"
        "const input=ctrl?.querySelector('[role=\"slider\"]')??ctrl?.querySelector('input[type=\"range\"]')??ctrl;"
        "input.focus();return true;"
    )
    keycode = KEY_RIGHT if delta > 0 else KEY_LEFT
    for _ in range(abs(delta)):
        rd.press_keycode(keycode)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid={slider_testid}-input]')?.value?.trim()==='{target_value}';",
        f"{label} set to {target_value}%",
    )


def _verify_watermark_derivation_db(
    db_path: Path,
    media_root: Path,
    output_node_id: str,
    *,
    expected_source_node_id: str,
    expected_source_asset_id: str,
    expected_watermark_asset_id: str,
    expected_scale_pct: int,
    expected_opacity_pct: int,
    expected_size: tuple[int, int],
    expected_has_audio: bool,
) -> dict[str, Any]:
    rows = db.query_readonly(
        db_path,
        """
        SELECT n.id AS node_id, n.name AS node_name, n.current_asset_id,
               pa.name AS asset_name, pa.kind AS asset_kind,
               b.relative_path, b.mime_type, b.width, b.height,
               ad.operation, ad.params_json
        FROM nodes n
        JOIN project_assets pa ON pa.id = n.current_asset_id
        JOIN blobs b ON b.id = pa.blob_id
        LEFT JOIN asset_derivations ad ON ad.asset_id = pa.id
        WHERE n.id = ?
        """,
        (output_node_id,),
    )
    assert len(rows) == 1, (output_node_id, rows)
    info = dict(rows[0])
    assert info["mime_type"] == "video/mp4", info
    assert info["asset_kind"] == "video", info
    assert info["operation"] == "video_overlay_watermark", info
    assert WATERMARK_ARCHIVE_RE.search(str(info["asset_name"])), info["asset_name"]
    disk_path = media_root / info["relative_path"]
    assert disk_path.is_file() and disk_path.stat().st_size > 0, disk_path

    inputs = db.query_readonly(
        db_path,
        """
        SELECT slot_index, input_asset_id, kind, role
        FROM asset_derivation_inputs
        WHERE output_asset_id = ?
        ORDER BY slot_index ASC
        """,
        (info["current_asset_id"],),
    )
    assert inputs == [
        {
            "slot_index": 0,
            "input_asset_id": expected_source_asset_id,
            "kind": "video",
            "role": "source",
        },
        {
            "slot_index": 1,
            "input_asset_id": expected_watermark_asset_id,
            "kind": "image",
            "role": "watermark",
        },
    ], inputs

    refs = db.query_readonly(
        db_path,
        "SELECT source_node_id, target_node_id FROM node_references WHERE target_node_id = ?",
        (output_node_id,),
    )
    assert refs == [
        {"source_node_id": expected_source_node_id, "target_node_id": output_node_id}
    ], refs

    params = json.loads(info["params_json"])
    assert params["scale_pct"] == expected_scale_pct, params
    assert params["opacity_pct"] == expected_opacity_pct, params
    assert params["output_width"] == expected_size[0] and params["output_height"] == expected_size[1], params
    assert params["has_audio"] is expected_has_audio, params
    info["params"] = params
    info["disk_path"] = disk_path
    return info


def run_video_watermark_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
) -> None:
    """以非方形像素 SAR 64:45 源视频（非居中 top_left）承担水印主提交闭环：守卫预览-烧录包围盒一致性与全局库原子复用"""
    square_wm_path = temp_path / "watermark-square-120x120.png"
    _write_hollow_frame_rgba_png(square_wm_path, 120, 120, border=18, fg_rgb=(255, 255, 255))
    wm_lib_item = dom.mygo_call(
        automation,
        "Library.ImportMediaFile",
        {
            "scope": "global",
            "project_id": "",
            "folder_id": "",
            "name": "品牌透明角标",
            "source_path": str(square_wm_path),
        },
    )
    wm_lib_id = str(wm_lib_item["id"])
    wm_blob_id = str(wm_lib_item["blob_id"])

    # WebKitGTK/GStreamer 上报编码宽高而非 SAR 调整后的显示宽高，此样本守卫 VideoWatermarkTool 的 FFprobe 显示比例对齐（偏差 <= 0.02）
    sar_video_path = temp_path / "watermark-sar-360x288-64-45.mp4"
    _make_solid_mp4(
        sar_video_path,
        width=360,
        height=288,
        color_rgb=SAR_BG_RGB,
        duration_s=2.0,
        fps=10,
        sar="64/45",
        with_audio=False,
    )
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before adding SAR video")
    sar_node_id = dom.add_node_at(automation, "video", 180, 420)
    sar_asset_id = dom.import_node_media(automation, sar_node_id, sar_video_path)
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before SAR watermark flow")
    try:
        wait_for(
            automation,
            f"const v=document.querySelector('[data-id=\"{sar_node_id}\"] video');"
            "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
            "SAR source video ready",
            timeout=15.0,
        )
    except AssertionError as exc:
        diag = automation.eval(
            f"const n=document.querySelector('[data-id=\"{sar_node_id}\"]');"
            "const v=n?.querySelector('video');"
            "const r=n?.getBoundingClientRect();"
            "return {hasNode:Boolean(n),hasVideo:Boolean(v),src:v?.getAttribute('src')??null,"
            "readyState:v?.readyState??null,networkState:v?.networkState??null,"
            "error:v?.error?{code:v.error.code,message:v.error.message}:null,"
            "rect:r?r.toJSON():null,vw:innerWidth,vh:innerHeight};"
        )
        raise AssertionError(f"{exc}; diag={diag}") from exc
    source_before = dom.get_node(automation, sar_node_id)
    source_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, sar_asset_id))
    assert _project_assets_for_blob(db_path, project_id, wm_blob_id) == []

    dom.click_node_action_edit(automation, sar_node_id, "watermark-video", rd=rd)
    _wait_watermark_modal_ready(automation, "SAR watermark modal")

    rd.click_selector(automation, "[data-testid=video-watermark-choose-image]")
    dom.wait_selector(automation, "[data-testid=video-watermark-picker]", "SAR watermark picker open", visible=True)
    rd.click_selector(automation, "[data-testid=video-watermark-picker-tab-library]")
    rd.click_selector(automation, "[data-testid=video-watermark-picker-scope-global]")
    lib_item_sel = f'[data-testid="video-watermark-picker-item-library-{wm_lib_id}"]'
    dom.wait_selector(automation, lib_item_sel, "global library watermark item", visible=True)
    rd.click_selector(automation, lib_item_sel)
    dom.wait_selector(automation, "[data-testid=video-watermark-overlay]", "SAR watermark overlay visible", visible=True)

    wait_for(
        automation,
        "const c=document.querySelector('[data-testid=video-watermark-content-box]')?.getBoundingClientRect();"
        "return Boolean(c&&c.height>0&&Math.abs((c.width/c.height)-(512/288))<=0.02);",
        "SAR content box matches square-pixel 512x288 display aspect ratio",
    )
    rd.click_selector(automation, "[data-testid=video-watermark-preset-top_left]")
    _set_watermark_slider(automation, rd, "video-watermark-scale", 25, "SAR watermark scale")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-watermark-pos-x]')?.value==='4'"
        "&&document.querySelector('[data-testid=video-watermark-pos-y]')?.value==='4'"
        "&&document.querySelector('[data-testid=video-watermark-preset-top_left]')?.getAttribute('aria-pressed')==='true'"
        "&&!document.querySelector('[data-testid=video-watermark-confirm]')?.disabled;",
        "SAR watermark non-centered top_left preset applied and confirm enabled",
    )
    assert_layout_clean(automation, "zh 1280x860 watermark modal (SAR selected)")
    preview_bbox = _sample_preview_normalized_bbox(automation)
    assert preview_bbox is not None
    preview_ratio = preview_bbox["overlayPxW"] / preview_bbox["overlayPxH"]
    assert abs(preview_ratio - 1.0) <= 0.08, (
        f"SAR preview overlay should remain square, got ratio={preview_ratio}, bbox={preview_bbox}"
    )
    ctx.capture_scene(automation, "video-editing-watermark-modal.png")

    before_map = canvas_entries_by_id(automation, project_id)
    before_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    rd.click_selector(automation, "[data-testid=video-watermark-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "SAR watermark modal closed", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "watermark queued notice shown", visible=True)

    sar_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "video_overlay_watermark"
                and j.get("source_node_id") == sar_node_id
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        "SAR watermark job succeeded",
        timeout=30.0,
    )
    out_id = str(sar_job["output_node_id"])
    expected_edge = f"{sar_node_id}->{out_id}"
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{out_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{expected_edge}\"]'));",
        "SAR watermarked node and single edge rendered",
    )

    # 校验提交后全局资源库图片原子复用为本项目恰好 1 条 project_assets 记录
    reused_rows = _project_assets_for_blob(db_path, project_id, wm_blob_id)
    assert len(reused_rows) == 1 and reused_rows[0]["status"] == "ready", reused_rows
    reused_wm_asset_id = str(reused_rows[0]["id"])

    after_map = canvas_entries_by_id(automation, project_id)
    after_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    assert len(after_map) == len(before_map) + 1
    assert after_edges - before_edges == {expected_edge}, (before_edges, after_edges)
    out_entry = after_map[out_id]
    src_entry = after_map[sar_node_id]
    assert out_entry["node"]["name"] == f"{source_before['name']} · 水印", out_entry["node"]["name"]
    assert out_entry["node"]["type"] == "video" and out_entry["node"]["type_locked"] is True
    assert out_entry["node"]["media"]["has_derivation"] is True
    assert out_entry["node"]["media"]["has_metadata"] is False
    assert out_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    assert_no_overlap_with(out_entry, list(after_map.values()), "SAR watermarked video node overlap")

    assert dom.get_node(automation, sar_node_id)["current_asset_id"] == source_before["current_asset_id"]
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, sar_asset_id)) == source_sha

    db_info = _verify_watermark_derivation_db(
        db_path,
        media_root,
        out_id,
        expected_source_node_id=sar_node_id,
        expected_source_asset_id=sar_asset_id,
        expected_watermark_asset_id=reused_wm_asset_id,
        expected_scale_pct=25,
        expected_opacity_pct=80,
        expected_size=(512, 288),
        expected_has_audio=False,
    )
    probed = _probe_video_meta(db_info["disk_path"])
    assert (probed["width"], probed["height"]) == (512, 288), probed
    assert probed["sar"] in ("1:1", ""), probed
    assert probed["has_audio"] is False, probed

    raw = _decode_rgb_frame(db_info["disk_path"], 512, 288, time_s=0.5)
    bx0, by0, bx1, by1 = _find_overlay_bbox(raw, 512, 288, SAR_BG_RGB, diff_threshold=35)
    bw, bh = bx1 - bx0, by1 - by0
    actual_ratio = bw / bh
    assert abs(actual_ratio - 1.0) <= 0.08, (
        f"SAR burned watermark should remain square, got {bw}x{bh} (ratio={actual_ratio})"
    )
    actual_norm = {
        "left": bx0 / 512.0,
        "top": by0 / 288.0,
        "width": bw / 512.0,
        "height": bh / 288.0,
    }
    for key in ("left", "top", "width", "height"):
        assert abs(actual_norm[key] - preview_bbox[key]) <= 0.02, (
            f"SAR video preview vs burned bbox mismatch on {key}: "
            f"preview={preview_bbox}, actual={actual_norm}, px={(bx0, by0, bx1, by1)}"
        )
