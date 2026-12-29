"""视频叠加图片水印（video_overlay_watermark）E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import struct
import subprocess
import time
from typing import Any
import zlib

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
from e2e.media_fixtures import sha256_hex
from e2e.remote_desktop import KEY_ESC, KEY_LEFT, KEY_RIGHT, KEY_Z, RemoteDesktopSession
from e2e.version_branch_flow import node_versions
from e2e.media_editor_helpers import (
    RUNNING_PROGRESS_ZH_RE,
    assert_no_overlap_with,
    assert_task_list_popover_layout,
    blobs_count,
    canvas_entries_by_id,
    close_task_list,
    ensure_focus,
    list_project_tasks,
    lookup_asset_disk_path,
    open_task_list,
    rects_overlap,
    wait_local_job,
)

WATERMARK_ARCHIVE_RE = re.compile(r"-watermark\.mp4$")
WATERMARK_DURATION_RE = re.compile(r"^\d{2}:\d{2}\.\d(?:\d{2})?$")
NORMAL_BG_RGB = (16, 64, 160)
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
    """生成外圈不透明、中心完全透明（alpha=0）的 8-bit RGBA PNG，用于同步校验包围盒与透明通道"""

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
    with_audio: bool = True,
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
        "audio_codec": str(audio.get("codec_name") or "") if audio else "",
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


def _pixel_at(raw: bytes, width: int, x: int, y: int) -> tuple[int, int, int]:
    off = (y * width + x) * 3
    return raw[off], raw[off + 1], raw[off + 2]


def _color_max_diff(a: tuple[int, int, int], b: tuple[int, int, int]) -> int:
    return max(abs(a[0] - b[0]), abs(a[1] - b[1]), abs(a[2] - b[2]))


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


def _project_image_asset_count(db_path: Path, project_id: str) -> int:
    rows = db.query_readonly(
        db_path,
        "SELECT COUNT(*) AS cnt FROM project_assets WHERE project_id = ? AND kind = 'image' AND status = 'ready'",
        (project_id,),
    )
    return int(rows[0]["cnt"])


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
        "  contentPxW: c.width,"
        "  contentPxH: c.height,"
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


def _assert_watermark_modal_layout(
    automation: Automation,
    label: str,
    *,
    check_no_cjk: bool = False,
    expect_selected: bool = False,
    require_no_deck_scroll: bool = False,
) -> None:
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", f"{label} modal", visible=True)
    if check_no_cjk:
        assert_no_cjk(automation, label)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const modal = document.querySelector('[data-testid=video-editor-modal]');
        const inspector = modal.querySelector('.media-editor-inspector');
        const inspScroll = modal.querySelector('.media-editor-insp-scroll');
        const mr = modal.getBoundingClientRect();
        const ir = inspector ? inspector.getBoundingClientRect() : null;
        const isr = inspScroll ? inspScroll.getBoundingClientRect() : null;
        const rectOf = (sel) => {
          const el = modal.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            width: r.width, height: r.height,
          };
        };
        const items = [
          '.media-editor-header',
          '[data-testid=video-watermark-stage]',
          '[data-testid=video-watermark-play-toggle]',
          '[data-testid=video-watermark-reset-transform]',
          '[data-testid=video-watermark-reset-composite]',
          '[data-testid=video-watermark-choose-image]',
          '[data-testid=video-watermark-scale]',
          '[data-testid=video-watermark-opacity]',
          '[data-testid=video-watermark-preset-top_left]',
          '[data-testid=video-watermark-preset-center]',
          '[data-testid=video-watermark-preset-bottom_right]',
          '[data-testid=video-watermark-pos-x]',
          '[data-testid=video-watermark-pos-y]',
          '[data-testid=video-watermark-confirm]',
        ].map(rectOf);
        const gridBtns = [...modal.querySelectorAll('.media-editor-g9-btn')].map((el) => {
          const r = el.getBoundingClientRect();
          return { sel: el.dataset.testid, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        const sliderPairs = [...modal.querySelectorAll('.media-editor-drow')].filter((row) => row.querySelector('.media-editor-slider-track')).map((row) => {
          const lbl = row.querySelector('.media-editor-dlbl')?.getBoundingClientRect();
          const trk = row.querySelector('.media-editor-slider-track')?.getBoundingClientRect();
          const val = row.querySelector('.media-editor-well--number')?.getBoundingClientRect();
          return {
            text: row.querySelector('.media-editor-dlbl')?.textContent?.trim() ?? '',
            labelRight: lbl?.right ?? 0,
            trackLeft: trk?.left ?? 0,
            trackRight: trk?.right ?? 0,
            valueLeft: val?.left ?? 0,
          };
        });
        const contentBox = rectOf('[data-testid=video-watermark-content-box]');
        const overlay = rectOf('[data-testid=video-watermark-overlay]');
        const overlayImg = rectOf('[data-testid=video-watermark-overlay] img');
        return {
          vw: innerWidth, vh: innerHeight,
          docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          modal: {
            left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom,
            sw: modal.scrollWidth, cw: modal.clientWidth,
          },
          inspector: ir ? {
            top: ir.top, bottom: ir.bottom, width: ir.width,
            sh: inspScroll ? inspScroll.scrollHeight : 0, ch: inspScroll ? inspScroll.clientHeight : 0,
          } : null,
          items, gridBtns, sliderPairs, contentBox, overlay, overlayImg,
        };
        """
    )
    assert not snap["docOverflow"], (label, snap)
    mr = snap["modal"]
    assert mr["left"] >= -0.5 and mr["right"] <= snap["vw"] + 0.5, (label, snap)
    assert mr["top"] >= -0.5 and mr["bottom"] <= snap["vh"] + 0.5, (label, snap)
    assert mr["sw"] <= mr["cw"] + 1, (label, snap)
    for item in snap["items"]:
        assert item is not None, (label, snap)
        assert item["width"] > 0 and item["height"] > 0, (label, item)
        assert item["left"] >= mr["left"] - 1.0 and item["right"] <= mr["right"] + 1.0, (label, item, mr)
        assert item["top"] >= mr["top"] - 1.0 and item["bottom"] <= mr["bottom"] + 1.0, (label, item, mr)
    stage = next(i for i in snap["items"] if i["sel"] == "[data-testid=video-watermark-stage]")
    assert stage["height"] >= 240.0, (label, stage)
    assert snap["inspector"] is not None and snap["inspector"]["width"] >= 240.0, (label, snap["inspector"])
    assert len(snap["gridBtns"]) == 9, (label, snap["gridBtns"])
    for idx, btn in enumerate(snap["gridBtns"]):
        for other in snap["gridBtns"][idx + 1 :]:
            assert not rects_overlap(btn, other), (label, btn, other)
    for pair in snap["sliderPairs"]:
        assert pair["labelRight"] <= pair["trackLeft"] - 0.5, (label, "slider label overlaps track", pair)
        assert pair["trackRight"] <= pair["valueLeft"] - 0.5, (label, "slider track overlaps value", pair)
    if expect_selected:
        cb = snap["contentBox"]
        ov = snap["overlay"]
        ov_img = snap["overlayImg"]
        assert cb is not None and ov is not None and ov_img is not None, (label, cb, ov, ov_img)
        assert ov["left"] >= cb["left"] - 1.0 and ov["right"] <= cb["right"] + 1.0, (label, ov, cb)
        assert ov["top"] >= cb["top"] - 1.0 and ov["bottom"] <= cb["bottom"] + 1.0, (label, ov, cb)
        assert ov_img["width"] > 0 and ov_img["height"] > 0, (label, ov_img)
        for edge in ("left", "top", "right", "bottom"):
            assert abs(ov_img[edge] - ov[edge]) <= 0.5, (label, "overlay img inset by border/padding", ov, ov_img)
    if require_no_deck_scroll:
        inspector = snap["inspector"]
        assert inspector is not None, (label, snap)
        assert inspector["sh"] <= inspector["ch"] + 1, (label, "inspector overflows vertically", inspector)


def _assert_watermark_picker_layout(
    automation: Automation,
    label: str,
    *,
    check_no_cjk: bool = False,
) -> None:
    dom.wait_selector(automation, "[data-testid=video-watermark-picker]", f"{label} picker", visible=True)
    if check_no_cjk:
        assert_no_cjk(automation, label)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const modal = document.querySelector('[data-testid=video-editor-modal]');
        const picker = modal.querySelector('[data-testid=video-watermark-picker]');
        const mr = modal.getBoundingClientRect();
        const rectOf = (sel) => {
          const el = picker.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const tabs = [
          '[data-testid=video-watermark-picker-tab-canvas]',
          '[data-testid=video-watermark-picker-tab-project]',
          '[data-testid=video-watermark-picker-tab-library]',
        ].map(rectOf);
        const back = rectOf('[data-testid=video-watermark-picker-back]');
        const importLocal = rectOf('[data-testid=video-watermark-picker-import-local]');
        const search = rectOf('[data-testid=video-watermark-picker-search]');
        return {
          modal: { left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom },
          pickerSw: picker.scrollWidth, pickerCw: picker.clientWidth,
          tabs, back, importLocal, search,
        };
        """
    )
    mr = snap["modal"]
    assert snap["pickerSw"] <= snap["pickerCw"] + 1, (label, snap)
    assert snap["back"] is not None and snap["back"]["width"] > 0, (label, snap)
    assert snap["importLocal"] is not None and snap["importLocal"]["width"] > 0, (label, snap)
    for idx, tab in enumerate(snap["tabs"]):
        assert tab is not None and tab["width"] > 0 and tab["height"] > 0, (label, tab)
        assert tab["left"] >= mr["left"] - 1.0 and tab["right"] <= mr["right"] + 1.0, (label, tab, mr)
        for other in snap["tabs"][idx + 1 :]:
            assert not rects_overlap(tab, other), (label, tab, other)
    if snap["search"]:
        assert snap["search"]["left"] >= mr["left"] - 1.0 and snap["search"]["right"] <= mr["right"] + 1.0, (label, snap)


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


def _verify_watermark_source_info_drawer(
    automation: Automation,
    ctx: SuiteContext,
    output_node_id: str,
    *,
    expected_scale_pct: int,
    expected_opacity_pct: int,
    expected_size_text: str,
    expected_audio_label: str,
    screenshot_name: str | None = None,
) -> None:
    dom.context_menu(automation, f'[data-id="{output_node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "watermark video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "watermark source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "watermark derivation op", visible=True)
    time.sleep(0.25)

    drawer = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const table=panel.querySelector('table');"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const paramRows=[...panel.querySelectorAll('table tbody tr')].map(r=>({testid:r.dataset.testid,val:r.querySelector('td')?.textContent?.trim()??''}));"
        "const src0=panel.querySelector('[data-testid=metadata-input-0]')?.textContent?.trim()??'';"
        "const src1=panel.querySelector('[data-testid=metadata-input-1]')?.textContent?.trim()??'';"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation] strong')?.textContent?.trim()??'',"
        "caption:table?.querySelector('caption')?.textContent?.trim()??'',"
        "tableClass:table?.className??'',"
        "paramRows,src0,src1,"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
        "hasModel:Boolean(document.querySelector('[data-testid=viewer-metadata-model]')),"
        "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
        "titleScrollWidth:title.scrollWidth,titleClientWidth:title.clientWidth,"
        "titleRect:{left:tr.left,right:tr.right,top:tr.top,bottom:tr.bottom},"
        "toolsRect:{left:tools.left,right:tools.right,top:tools.top,bottom:tools.bottom},"
        "chromeRect:{left:chrome.left,right:chrome.right,top:chrome.top,bottom:chrome.bottom}};"
    )
    assert drawer["aria"] == "来源信息", drawer
    assert drawer["op"] == "图片水印", drawer
    assert drawer["caption"] == "水印参数", drawer
    assert "tabular-nums" in drawer["tableClass"], drawer["tableClass"]
    by_id = {row["testid"]: row["val"] for row in drawer["paramRows"]}
    assert list(by_id.keys()) == [
        "viewer-parameter-position",
        "viewer-parameter-scale",
        "viewer-parameter-opacity",
        "viewer-parameter-output_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-audio_track",
    ], drawer
    assert by_id["viewer-parameter-position"].startswith("X "), by_id
    assert by_id["viewer-parameter-scale"] == f"{expected_scale_pct}%", by_id
    assert by_id["viewer-parameter-opacity"] == f"{expected_opacity_pct}%", by_id
    assert WATERMARK_DURATION_RE.match(by_id["viewer-parameter-output_duration"]), by_id
    assert by_id["viewer-parameter-output_size"] == expected_size_text, by_id
    assert by_id["viewer-parameter-audio_track"] == expected_audio_label, by_id
    assert "原视频" in drawer["src0"], drawer
    assert "水印图片" in drawer["src1"], drawer
    assert not drawer["hasApply"] and not drawer["hasModel"] and not drawer["hasCopyPrompt"], drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
    assert_layout_clean(automation, "zh watermark source info drawer")
    if screenshot_name:
        ctx.capture_scene(automation, screenshot_name)
    dom.click(automation, "[data-testid=media-viewer] [aria-label=关闭]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "watermark source info viewer close", absent=True)


def _run_watermark_viewer_entry_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    mv_video_id: str,
) -> None:
    """验证大查看器历史版本快速预览双入口（圆钮与舞台右键）顺序紧随合入音轨且先收起查看器再弹出工作台"""
    v1_id = str(node_versions(automation, mv_video_id)[0]["id"])
    v1_thumb = f'[data-version-id="{v1_id}"] .version-thumbnail-select'
    jobs_before = len(list_project_tasks(automation, project_id))

    def open_v1_viewer() -> None:
        if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
            dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
            dom.wait_selector(
                automation,
                f"[data-testid=version-strip-{mv_video_id}]",
                "mv version strip for watermark",
                visible=True,
            )
        dom.wait_selector(automation, v1_thumb, "V1 thumbnail for watermark", visible=True)
        dom.context_menu(automation, v1_thumb)
        dom.wait_selector(
            automation,
            "[data-testid=version-context-preview]",
            "version context preview for watermark",
            visible=True,
        )
        dom.click(automation, "[data-testid=version-context-preview]")
        dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer opened on historical V1", visible=True)

    open_v1_viewer()
    dom.open_viewer_edit_menu(automation, rd=rd)
    edit_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-edit-menu] [role=menuitem]')]"
        ".map(el=>el.dataset.testid);"
    )
    mux_idx = edit_ids.index("viewer-edit-mux-audio")
    assert edit_ids[mux_idx + 1] == "viewer-edit-overlay-text", edit_ids
    assert edit_ids[mux_idx + 2] == "viewer-edit-watermark-video", edit_ids

    rd.click_selector(automation, "[data-testid=viewer-edit-watermark-video]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before watermark modal (edit menu)", absent=True)
    _wait_watermark_modal_ready(automation, "viewer edit watermark modal")
    assert automation.eval("return document.querySelector('[data-testid=video-watermark-confirm]')?.disabled;") is True
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "watermark modal closed from edit menu", absent=True)
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "viewer stage restored for watermark", visible=True)

    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
    dom.open_viewer_stage_edit_submenu(automation, rd=rd)
    dom.wait_selector(automation, "[data-testid=viewer-stage-watermark-video]", "viewer stage watermark item", visible=True)
    stage_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-edit-menu] [role=menuitem]')]"
        ".map(el=>el.dataset.testid);"
    )
    stage_mux_idx = stage_ids.index("viewer-stage-mux-audio")
    assert stage_ids[stage_mux_idx + 1] == "viewer-stage-overlay-text", stage_ids
    assert stage_ids[stage_mux_idx + 2] == "viewer-stage-watermark-video", stage_ids

    rd.click_selector(automation, "[data-testid=viewer-stage-watermark-video]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before watermark modal (stage)", absent=True)
    _wait_watermark_modal_ready(automation, "viewer stage watermark modal")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "watermark modal closed from stage", absent=True)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer restored after stage watermark cancel", visible=True)
    dom.close_viewer(automation)
    assert len(list_project_tasks(automation, project_id)) == jobs_before


def _run_watermark_short_and_library_reuse_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    move_target_id: str,
) -> tuple[str, str]:
    """短样本端到端闭环：全局资源库试选取消零污染 → 提交原子复用 → 预览拖拽/透明度 → 像素包围盒一致对照 → 双来源抽屉与重做栈保护"""
    wm_png_path = temp_path / "watermark-hollow-frame.png"
    _write_hollow_frame_rgba_png(wm_png_path, 120, 80, border=16, fg_rgb=(255, 255, 255))
    wm_lib_item = dom.mygo_call(
        automation,
        "Library.ImportMediaFile",
        {
            "scope": "global",
            "project_id": "",
            "folder_id": "",
            "name": "品牌透明角标",
            "source_path": str(wm_png_path),
        },
    )
    wm_lib_id = str(wm_lib_item["id"])
    wm_blob_id = str(wm_lib_item["blob_id"])

    normal_video_path = temp_path / "watermark-normal-320x180.mp4"
    _make_solid_mp4(
        normal_video_path,
        width=320,
        height=180,
        color_rgb=NORMAL_BG_RGB,
        duration_s=2.0,
        fps=10,
        with_audio=True,
    )
    source_video_id = dom.add_node_at(automation, "video", 180, 220)
    source_asset_id = dom.import_node_media(automation, source_video_id, normal_video_path)
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before short watermark flow")
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{source_video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "watermark normal source video ready",
    )

    source_before = dom.get_node(automation, source_video_id)
    source_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, source_asset_id))
    project_images_before = _project_image_asset_count(db_path, project_id)
    assert _project_assets_for_blob(db_path, project_id, wm_blob_id) == []

    # 1. 全局资源库试选后按 Escape 取消：验证零污染本项目素材
    dom.open_node_action_edit_menu(automation, source_video_id, rd=rd)
    dom.wait_selector(automation, "[data-testid=node-action-bar-watermark-video]", "canvas watermark menu item", visible=True)
    menu_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=node-action-bar-edit-menu] [role=menuitem]')]"
        ".map(el=>el.dataset.testid);"
    )
    menu_mux_idx = menu_ids.index("node-action-bar-mux-audio")
    assert menu_ids[menu_mux_idx + 1] == "node-action-bar-overlay-text", menu_ids
    assert menu_ids[menu_mux_idx + 2] == "node-action-bar-watermark-video", menu_ids
    rd.click_selector(automation, "[data-testid=node-action-bar-watermark-video]")
    _wait_watermark_modal_ready(automation, "watermark trial-select modal")
    assert automation.eval("return document.querySelector('[data-testid=video-watermark-confirm]')?.disabled;") is True

    rd.click_selector(automation, "[data-testid=video-watermark-choose-image]")
    dom.wait_selector(automation, "[data-testid=video-watermark-picker]", "watermark picker open", visible=True)
    rd.click_selector(automation, "[data-testid=video-watermark-picker-tab-library]")
    rd.click_selector(automation, "[data-testid=video-watermark-picker-scope-global]")
    lib_item_sel = f'[data-testid="video-watermark-picker-item-library-{wm_lib_id}"]'
    dom.wait_selector(automation, lib_item_sel, "global library watermark item", visible=True)
    rd.click_selector(automation, lib_item_sel)
    dom.wait_selector(automation, "[data-testid=video-watermark-overlay]", "watermark preview overlay shown", visible=True)
    assert dom.text_of(automation, "[data-testid=video-watermark-selected-name]") == "品牌透明角标"
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "unsaved guard shown for trial watermark", visible=True)
    rd.click_selector(automation, "[data-testid=video-editor-unsaved-discard]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "trial modal closed on discard", absent=True)
    assert _project_image_asset_count(db_path, project_id) == project_images_before
    assert _project_assets_for_blob(db_path, project_id, wm_blob_id) == []

    # 2. 构造待重做 move_nodes 栈项以验证异步落盘不清空重做栈
    before_move = canvas_entries_by_id(automation, project_id)[move_target_id]
    moved_x = before_move["x"] + 90
    moved_y = before_move["y"] + 45
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project_id,
        [{"id": move_target_id, "x": moved_x, "y": moved_y, "z_index": before_move["z_index"] + 1}],
    )
    dom.flush_pending(automation)
    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project_id)});"
        "return s.can_redo===true&&s.next_redo_kind==='move_nodes';",
        "move_nodes pushed to redo stack before watermark submit",
    )

    # 3. 再次打开并选定全局资源库透明 PNG → 九宫格定位 → 指针拖拽至自定义位置 → 调大小与透明度
    dom.click_node_action_edit(automation, source_video_id, "watermark-video", rd=rd)
    _wait_watermark_modal_ready(automation, "watermark submit modal")
    rd.click_selector(automation, "[data-testid=video-watermark-choose-image]")
    dom.wait_selector(automation, "[data-testid=video-watermark-picker]", "watermark picker reopened", visible=True)
    rd.click_selector(automation, "[data-testid=video-watermark-picker-tab-library]")
    rd.click_selector(automation, "[data-testid=video-watermark-picker-scope-global]")
    dom.wait_selector(automation, lib_item_sel, "global library watermark item reopened", visible=True)
    rd.click_selector(automation, lib_item_sel)
    dom.wait_selector(automation, "[data-testid=video-watermark-overlay]", "watermark preview overlay ready", visible=True)
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-watermark-confirm]')?.disabled;",
        "watermark confirm enabled after selecting global library PNG",
    )

    rd.click_selector(automation, "[data-testid=video-watermark-preset-top_left]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-watermark-pos-x]')?.value==='4'"
        "&&document.querySelector('[data-testid=video-watermark-pos-y]')?.value==='4'"
        "&&document.querySelector('[data-testid=video-watermark-preset-top_left]')?.getAttribute('aria-pressed')==='true';",
        "top_left preset applied",
    )
    _set_watermark_slider(automation, rd, "video-watermark-scale", 30, "watermark scale")
    _set_watermark_slider(automation, rd, "video-watermark-opacity", 60, "watermark opacity")

    # 真实 RemoteDesktop 指针拖拽水印叠层：确认离开预设高亮且释放不误触视频播放
    overlay_rect = dom.rect_of(automation, "[data-testid=video-watermark-overlay]")
    content_rect = dom.rect_of(automation, "[data-testid=video-watermark-content-box]")
    start_pt = (
        overlay_rect["left"] + overlay_rect["width"] * 0.5,
        overlay_rect["top"] + overlay_rect["height"] * 0.5,
    )
    end_pt = (
        start_pt[0] + content_rect["width"] * 0.28,
        start_pt[1] + content_rect["height"] * 0.22,
    )
    rd.drag_pointer(automation, start_pt, end_pt, steps=6)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-watermark-preset-top_left]')?.getAttribute('aria-pressed')==='false'"
        "&&document.querySelector('[data-testid=video-watermark-pos-x]')?.value!=='4'"
        "&&document.querySelector('[data-testid=video-watermark-pos-y]')?.value!=='4';",
        "dragging watermark cleared preset highlight and updated X/Y",
    )
    assert automation.eval("return Boolean(document.querySelector('[data-testid=video-watermark-video]')?.paused);") is True
    _assert_watermark_modal_layout(automation, "zh 1280x860 watermark modal (selected)", expect_selected=True)
    preview_bbox = _sample_preview_normalized_bbox(automation)
    assert preview_bbox is not None
    ctx.capture_scene(automation, "video-editing-watermark-modal.png")

    before_map = canvas_entries_by_id(automation, project_id)
    before_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    rd.click_selector(automation, "[data-testid=video-watermark-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "watermark modal closed on submit", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "watermark queued notice shown", visible=True)

    wm_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "video_overlay_watermark"
                and j.get("source_node_id") == source_video_id
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        "short watermark job succeeded",
        timeout=30.0,
    )
    output_node_id = str(wm_job["output_node_id"])
    job_id = str(wm_job["id"])
    expected_edge = f"{source_video_id}->{output_node_id}"
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{output_node_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{expected_edge}\"]'));",
        "watermarked video node and single source reference edge rendered",
    )

    # 校验提交时原子复用全局资源库图片为本项目素材（仅新增 1 份图片素材）
    reused_rows = _project_assets_for_blob(db_path, project_id, wm_blob_id)
    assert len(reused_rows) == 1 and reused_rows[0]["status"] == "ready", reused_rows
    reused_wm_asset_id = str(reused_rows[0]["id"])
    assert _project_image_asset_count(db_path, project_id) == project_images_before + 1

    # 校验右侧无重叠单连线落盘与原视频零变动
    after_map = canvas_entries_by_id(automation, project_id)
    after_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    assert len(after_map) == len(before_map) + 1
    assert after_edges - before_edges == {expected_edge}, (before_edges, after_edges)
    out_entry = after_map[output_node_id]
    src_entry = after_map[source_video_id]
    assert out_entry["node"]["name"] == f"{source_before['name']} · 水印", out_entry["node"]["name"]
    assert out_entry["node"]["type"] == "video" and out_entry["node"]["type_locked"] is True
    assert out_entry["node"]["media"]["has_derivation"] is True
    assert out_entry["node"]["media"]["has_metadata"] is False
    assert out_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    assert_no_overlap_with(out_entry, list(after_map.values()), "watermarked video node overlap")

    assert dom.get_node(automation, source_video_id)["current_asset_id"] == source_before["current_asset_id"]
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, source_asset_id)) == source_sha

    # 校验异步落盘未清空重做栈且重做可恢复原编辑同时保留带水印视频节点
    undo_state = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_state["can_redo"] is True and undo_state["next_redo_kind"] == "move_nodes", undo_state
    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{move_target_id}\"]')).transform);"
        f"return Math.abs(m.m41-{moved_x})<0.5&&Math.abs(m.m42-{moved_y})<0.5;",
        "redo restored moved helper node after async watermark commit",
    )
    assert dom.exists(automation, f'[data-id="{output_node_id}"]')
    assert dom.exists(automation, f'.react-flow__edge[data-id="{expected_edge}"]')

    db_info = _verify_watermark_derivation_db(
        db_path,
        media_root,
        output_node_id,
        expected_source_node_id=source_video_id,
        expected_source_asset_id=source_asset_id,
        expected_watermark_asset_id=reused_wm_asset_id,
        expected_scale_pct=30,
        expected_opacity_pct=60,
        expected_size=(320, 180),
        expected_has_audio=True,
    )

    # 解码磁盘真实 MP4 抽帧：直接断言烧录像素包围盒、透明孔洞与不透明度混合同前端预览一致
    probed = _probe_video_meta(db_info["disk_path"])
    assert (probed["width"], probed["height"]) == (320, 180), probed
    assert probed["has_audio"] is True and probed["audio_codec"] == "aac", probed
    assert abs(probed["duration_ms"] - 2000) <= 250, probed

    raw = _decode_rgb_frame(db_info["disk_path"], 320, 180, time_s=0.5)
    bx0, by0, bx1, by1 = _find_overlay_bbox(raw, 320, 180, NORMAL_BG_RGB, diff_threshold=35)
    actual_norm = {
        "left": bx0 / 320.0,
        "top": by0 / 180.0,
        "width": (bx1 - bx0) / 320.0,
        "height": (by1 - by0) / 180.0,
    }
    for key in ("left", "top", "width", "height"):
        assert abs(actual_norm[key] - preview_bbox[key]) <= 0.02, (
            f"normal video preview vs burned bbox mismatch on {key}: "
            f"preview={preview_bbox}, actual={actual_norm}, px={(bx0, by0, bx1, by1)}"
        )

    # 透明孔洞中心保留底片原色；不透明白框按 60% 透明度混合（0.6*255 + 0.4*bg）
    center_rgb = _pixel_at(raw, 320, (bx0 + bx1) // 2, (by0 + by1) // 2)
    assert _color_max_diff(center_rgb, NORMAL_BG_RGB) <= 18, (
        f"transparent cutout should reveal background {NORMAL_BG_RGB}, got {center_rgb}"
    )
    expected_blended = tuple(round(0.6 * 255 + 0.4 * c) for c in NORMAL_BG_RGB)
    border_rgb = _pixel_at(raw, 320, (bx0 + bx1) // 2, by0 + 5)
    assert _color_max_diff(border_rgb, expected_blended) <= 24, (
        f"opaque border should alpha-blend near {expected_blended}, got {border_rgb}"
    )

    _verify_watermark_source_info_drawer(
        automation,
        ctx,
        output_node_id,
        expected_scale_pct=30,
        expected_opacity_pct=60,
        expected_size_text="320×180",
        expected_audio_label="已保留",
        screenshot_name="video-editing-watermark-source-info.png",
    )

    open_task_list(automation, rd)
    card_sel = f'[data-testid="task-item-{job_id}"]'
    dom.wait_selector(automation, card_sel, "completed watermark job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "图片水印"
    close_task_list(automation, rd)

    return reused_wm_asset_id, wm_lib_id


def _run_watermark_nonsquare_sar_consistency_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
) -> None:
    """非方形像素 SAR 源视频（360×288 SAR 64:45 -> 显示 512×288）验证预览-烧录包围盒与正方形水印比例一致"""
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
    square_wm_path = temp_path / "watermark-square-120x120.png"
    _write_hollow_frame_rgba_png(square_wm_path, 120, 120, border=18, fg_rgb=(255, 255, 255))

    sar_node_id = dom.add_node_at(automation, "video", 180, 420)
    sar_asset_id = dom.import_node_media(automation, sar_node_id, sar_video_path)
    sq_node_id = dom.add_node_at(automation, "image", 180, 620)
    sq_asset_id = dom.import_node_media(automation, sq_node_id, square_wm_path)
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before SAR watermark flow")
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{sar_node_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "SAR source video ready",
    )

    dom.click_node_action_edit(automation, sar_node_id, "watermark-video", rd=rd)
    _wait_watermark_modal_ready(automation, "SAR watermark modal")

    rd.click_selector(automation, "[data-testid=video-watermark-choose-image]")
    dom.wait_selector(automation, "[data-testid=video-watermark-picker]", "SAR watermark picker open", visible=True)
    canvas_item_sel = f'[data-testid="video-watermark-picker-item-canvas-{sq_node_id}"]'
    dom.wait_selector(automation, canvas_item_sel, "square canvas image item", visible=True)
    rd.click_selector(automation, canvas_item_sel)
    dom.wait_selector(automation, "[data-testid=video-watermark-overlay]", "SAR watermark overlay visible", visible=True)
    wait_for(
        automation,
        "const c=document.querySelector('[data-testid=video-watermark-content-box]')?.getBoundingClientRect();"
        "return Boolean(c&&c.height>0&&Math.abs((c.width/c.height)-(512/288))<=0.02);",
        "SAR content box matches square-pixel 512x288 display aspect ratio",
    )
    rd.click_selector(automation, "[data-testid=video-watermark-preset-center]")
    _set_watermark_slider(automation, rd, "video-watermark-scale", 25, "SAR watermark scale")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-watermark-preset-center]')?.getAttribute('aria-pressed')==='true'"
        "&&!document.querySelector('[data-testid=video-watermark-confirm]')?.disabled;",
        "SAR watermark preset centered and confirm enabled",
    )
    preview_bbox = _sample_preview_normalized_bbox(automation)
    assert preview_bbox is not None
    preview_ratio = preview_bbox["overlayPxW"] / preview_bbox["overlayPxH"]
    assert abs(preview_ratio - 1.0) <= 0.08, (
        f"SAR preview overlay should remain square, got ratio={preview_ratio}, bbox={preview_bbox}"
    )

    before_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    rd.click_selector(automation, "[data-testid=video-watermark-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "SAR watermark modal closed", absent=True)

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
    after_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    # 即使水印图选自画布图片节点，也只建立源视频 → 新视频这一条连线
    assert after_edges - before_edges == {expected_edge}, (before_edges, after_edges)

    db_info = _verify_watermark_derivation_db(
        db_path,
        media_root,
        out_id,
        expected_source_node_id=sar_node_id,
        expected_source_asset_id=sar_asset_id,
        expected_watermark_asset_id=sq_asset_id,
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
    center_rgb = _pixel_at(raw, 512, (bx0 + bx1) // 2, (by0 + by1) // 2)
    assert _color_max_diff(center_rgb, SAR_BG_RGB) <= 18, (
        f"SAR transparent cutout should reveal {SAR_BG_RGB}, got {center_rgb}"
    )


def _run_watermark_stress_progress_and_cancel_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    stress_video_id: str,
    reused_wm_asset_id: str,
) -> None:
    """长耗时样本：验证右上角 TaskListPopover 实时进度、并发本地任务不阻塞入口与取消零残留"""
    stress_asset_id = str(dom.get_node(automation, stress_video_id)["current_asset_id"])
    local_tasks_tmp = db_path.parent / "tmp" / "local-tasks"
    blobs_before = blobs_count(db_path)
    nodes_before = len(canvas_entries_by_id(automation, project_id))

    dom.click_node_action_edit(automation, stress_video_id, "watermark-video", rd=rd)
    _wait_watermark_modal_ready(automation, "stress watermark modal")
    rd.click_selector(automation, "[data-testid=video-watermark-choose-image]")
    dom.wait_selector(automation, "[data-testid=video-watermark-picker]", "stress picker open", visible=True)
    rd.click_selector(automation, "[data-testid=video-watermark-picker-tab-project]")
    proj_item_sel = f'[data-testid="video-watermark-picker-item-project-{reused_wm_asset_id}"]'
    dom.wait_selector(automation, proj_item_sel, "reused project asset watermark item", visible=True)
    rd.click_selector(automation, proj_item_sel)
    try:
        dom.wait_selector(automation, "[data-testid=video-watermark-overlay]", "stress watermark overlay visible", visible=True)
    except AssertionError as exc:
        diag = automation.eval(
            "return {"
            "  pickerHidden: document.querySelector('[data-testid=video-watermark-picker]')?.hasAttribute('hidden'),"
            "  selectedName: document.querySelector('[data-testid=video-watermark-selected-name]')?.textContent,"
            "  stageErr: document.querySelector('.media-editor-stage-error')?.textContent,"
            "  valErr: document.querySelector('[data-testid=video-watermark-validation-error]')?.textContent,"
            "  hasContentBox: Boolean(document.querySelector('[data-testid=video-watermark-content-box]')),"
            "  hasOverlay: Boolean(document.querySelector('[data-testid=video-watermark-overlay]')),"
            "  confirmDisabled: document.querySelector('[data-testid=video-watermark-confirm]')?.disabled,"
            "  videoW: document.querySelector('[data-testid=video-watermark-video]')?.videoWidth,"
            "  videoH: document.querySelector('[data-testid=video-watermark-video]')?.videoHeight,"
            "  stageRect: document.querySelector('[data-testid=video-watermark-stage]')?.getBoundingClientRect().toJSON(),"
            "  overlayRect: document.querySelector('[data-testid=video-watermark-overlay]')?.getBoundingClientRect().toJSON(),"
            "  pickerErr: document.querySelector('[data-testid=video-watermark-picker-error]')?.textContent,"
            "};"
        )
        raise AssertionError(f"{exc}; diag={diag}") from exc
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-watermark-confirm]')?.disabled;",
        "stress watermark confirm enabled",
    )
    rd.click_selector(automation, "[data-testid=video-watermark-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "stress watermark modal closed", absent=True)

    assert automation.eval(
        f"return document.querySelector('[data-id=\"{stress_video_id}\"] .canvas-node')?.dataset.taskLocked!=='true';"
    ), "video_overlay_watermark must not lock source video node"

    # 验证并发本地任务运行期间仍可打开同一源视频的水印工作台（不阻塞源节点）
    open_task_list(automation, rd)
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary badge for watermark", visible=True)
    running_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "video_overlay_watermark"
                and j.get("source_node_id") == stress_video_id
                and j.get("status") == "running"
            ),
            None,
        ),
        "stress watermark job running",
        timeout=15.0,
        interval=0.08,
    )
    running_job_id = str(running_job["id"])
    card_sel = f'[data-testid="task-item-{running_job_id}"]'
    dom.wait_selector(automation, card_sel, "running watermark job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "图片水印"
    progress_val = wait_until(
        lambda: automation.eval(
            f"const c=document.querySelector({json.dumps(card_sel)});"
            "if(!c||c.dataset.taskStatus!=='running')return null;"
            "const bar=c.querySelector('[role=progressbar]');"
            "const v=Number(bar?.getAttribute('aria-valuenow'));"
            "const chip=c.textContent||'';"
            "return (Number.isFinite(v)&&v>=1&&v<=99&&chip.includes('%'))?{v,chip}:null;"
        ),
        "watermark running progressbar updating",
        timeout=10.0,
        interval=0.08,
    )
    assert 1 <= progress_val["v"] <= 99, progress_val
    chip_text = automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)});"
        "const chips=[...c.querySelectorAll('span')].map(s=>s.textContent.trim());"
        "return chips.find(t=>t.startsWith('生成中 ·'))||'';"
    )
    assert RUNNING_PROGRESS_ZH_RE.match(chip_text), (chip_text, progress_val)
    assert_task_list_popover_layout(automation, "zh 1280x860 task list watermark running")
    ctx.capture_scene(automation, "video-editing-watermark-task-running.png")

    # 趁任务仍处于活跃态，验证同源视频 Node Action Bar 入口与模态依然可打开（并发本地任务不阻塞）
    close_task_list(automation, rd)
    dom.click_node_action_edit(automation, stress_video_id, "watermark-video", rd=rd)
    _wait_watermark_modal_ready(automation, "concurrent watermark modal while running")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "concurrent watermark modal closed", absent=True)

    # 取消运行中任务并核验进程树终止、受管临时目录清空、画布与 Blob 零残留
    open_task_list(automation, rd)
    dom.wait_selector(automation, f'[data-testid="task-action-cancel-{running_job_id}"]', "cancel button while running", visible=True)
    rd.click_selector(automation, f'[data-testid="task-action-cancel-{running_job_id}"]')
    wait_local_job(
        automation,
        running_job_id,
        lambda j: j.get("status") == "cancelled",
        "watermark job cancelled",
    )
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary cleared after cancel", absent=True)
    leftover = list(local_tasks_tmp.iterdir()) if local_tasks_tmp.exists() else []
    assert leftover == [], f"expected zero leftover temp entries after watermark cancel, got {leftover}"
    assert len(canvas_entries_by_id(automation, project_id)) == nodes_before
    assert blobs_count(db_path) == blobs_before
    close_task_list(automation, rd)


def run_narrow_locale_watermark_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    *,
    locale_tag: str,
) -> None:
    """在 860×560 窄视口验证 zh-Hans / en 下图片水印工作台与四源选择器零裁切零交叠"""
    is_zh = locale_tag == "zh-Hans"
    dom.create_project(automation, f"Video Watermark Narrow {locale_tag}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow watermark canvas toolbar ready")

    video_path = temp_path / f"narrow-wm-{locale_tag}.mp4"
    wm_path = temp_path / f"narrow-wm-{locale_tag}.png"
    _make_solid_mp4(video_path, width=320, height=180, color_rgb=NORMAL_BG_RGB, duration_s=2.0, with_audio=False)
    _write_hollow_frame_rgba_png(wm_path, 120, 80, border=16, fg_rgb=(255, 255, 255))

    video_id = dom.add_node_at(automation, "video", 180, 180)
    dom.import_node_media(automation, video_id, video_path)
    img_id = dom.add_node_at(automation, "image", 180, 360)
    dom.import_node_media(automation, img_id, wm_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        f"{locale_tag} narrow watermark video ready",
    )

    with RemoteDesktopSession(env) as rd:
        ensure_focus(automation, rd)
        dom.open_node_action_edit_menu(automation, video_id, rd=rd)
        dom.wait_selector(
            automation,
            "[data-testid=node-action-bar-watermark-video]",
            f"{locale_tag} narrow watermark menu",
            visible=True,
        )
        expected_menu = "图片水印" if is_zh else "Image Watermark"
        assert dom.text_of(automation, "[data-testid=node-action-bar-watermark-video]") == expected_menu
        rd.click_selector(automation, "[data-testid=node-action-bar-watermark-video]")
        _wait_watermark_modal_ready(automation, f"{locale_tag} narrow watermark modal")
        _assert_watermark_modal_layout(
            automation,
            f"{locale_tag} 860x560 watermark modal (unselected)",
            check_no_cjk=not is_zh,
            require_no_deck_scroll=True,
        )

        rd.click_selector(automation, "[data-testid=video-watermark-choose-image]")
        _assert_watermark_picker_layout(
            automation,
            f"{locale_tag} 860x560 watermark picker (canvas)",
            check_no_cjk=not is_zh,
        )
        canvas_item_sel = f'[data-testid="video-watermark-picker-item-canvas-{img_id}"]'
        dom.wait_selector(automation, canvas_item_sel, f"{locale_tag} narrow canvas image item", visible=True)
        rd.click_selector(automation, "[data-testid=video-watermark-picker-tab-library]")
        dom.wait_selector(automation, "[data-testid=video-watermark-picker-scope-all]", f"{locale_tag} scope filter", visible=True)
        _assert_watermark_picker_layout(
            automation,
            f"{locale_tag} 860x560 watermark picker (library)",
            check_no_cjk=not is_zh,
        )
        rd.click_selector(automation, "[data-testid=video-watermark-picker-tab-canvas]")
        rd.click_selector(automation, canvas_item_sel)
        dom.wait_selector(automation, "[data-testid=video-watermark-overlay]", f"{locale_tag} narrow overlay visible", visible=True)
        _assert_watermark_modal_layout(
            automation,
            f"{locale_tag} 860x560 watermark modal (selected)",
            check_no_cjk=not is_zh,
            expect_selected=True,
            require_no_deck_scroll=True,
        )
        ctx.capture_scene(automation, f"video-editing-watermark-narrow-{locale_tag}.png")
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", f"{locale_tag} unsaved guard shown", visible=True)
        rd.click_selector(automation, "[data-testid=video-editor-unsaved-discard]")
        dom.wait_selector(automation, "[data-testid=video-editor-modal]", f"{locale_tag} narrow watermark modal closed", absent=True)


def run_video_watermark_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    mv_video_id: str,
    stress_video_id: str,
    move_target_id: str,
) -> None:
    _run_watermark_viewer_entry_flow(automation, rd, project_id, mv_video_id)
    reused_wm_asset_id, _ = _run_watermark_short_and_library_reuse_flow(
        automation, ctx, rd, project_id, db_path, media_root, temp_path, move_target_id,
    )
    _run_watermark_nonsquare_sar_consistency_flow(
        automation, rd, project_id, db_path, media_root, temp_path,
    )
    _run_watermark_stress_progress_and_cancel_flow(
        automation, ctx, rd, project_id, db_path, stress_video_id, reused_wm_asset_id,
    )
