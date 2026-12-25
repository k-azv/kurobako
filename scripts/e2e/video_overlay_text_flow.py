"""视频叠加标题与字幕 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
import time
from typing import Any, Callable

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
from e2e.media_fixtures import decode_png_rgba, sha256_hex
from e2e.remote_desktop import KEY_ESC, KEY_RIGHT, KEY_Z, RemoteDesktopSession
from e2e.version_branch_flow import node_versions
from e2e.video_trim_flow import (
    RUNNING_PROGRESS_ZH_RE,
    _assert_no_overlap_with,
    _assert_task_list_popover_layout,
    _blobs_count,
    _canvas_entries_by_id,
    _close_task_list,
    _ensure_focus,
    _lookup_asset_disk_path,
    _open_task_list,
    _rects_overlap,
    _wait_local_job,
)

TEXT_ARCHIVE_RE = re.compile(r"-text\.mp4$")
OVERLAY_DURATION_RE = re.compile(r"^\d{2}:\d{2}\.\d(?:\d{2})?$")

# 28 字无空格中文长句：640x360、8% 字号（~28.8px）、6% 安全边距（可用宽 ~563px ≈ 19.5 字/行），两引擎均稳落 2 行均衡折行
LONG_NO_SPACE_TITLE = "这是一段完全没有空格的中文长句用来测试均衡折行与安全边距"
OVERLAP_FIRST_TEXT = "重叠第一行"
OVERLAP_SECOND_TEXT = "重叠结束后回落首行"
MIDDLE_PRIMARY_TEXT = "中部首条"
MIDDLE_STACKED_TEXT = "中部次条"

SHORT_BG_HEX = "0x101c30"


def _make_solid_mp4(
    path: Path,
    *,
    width: int = 640,
    height: int = 360,
    fps: int = 10,
    duration_s: float = 6.0,
    bg_hex: str = SHORT_BG_HEX,
    with_audio: bool = True,
) -> bytes:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("video_editing E2E requires ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-nostdin", "-v", "error",
        "-f", "lavfi", "-i", f"color=c={bg_hex}:s={width}x{height}:r={fps}:d={duration_s}",
    ]
    if with_audio:
        cmd.extend(["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=44100:duration={duration_s}"])
        cmd.extend(["-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "64k", "-shortest"])
    else:
        cmd.extend(["-map", "0:v", "-an"])
    cmd.extend(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)])
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    return path.read_bytes()


def _probe_mp4_info(path: Path) -> dict[str, Any]:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("video_editing E2E requires ffprobe")
    out = subprocess.check_output(
        [
            ffprobe, "-v", "error",
            "-print_format", "json",
            "-show_format", "-show_streams",
            str(path),
        ],
        stdin=subprocess.DEVNULL,
        timeout=15,
    )
    return json.loads(out.decode("utf-8"))


def _decode_mp4_frame_rgba(path: Path, time_sec: float) -> tuple[int, int, bytes]:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("video_editing E2E requires ffmpeg")
    raw = subprocess.check_output(
        [
            ffmpeg, "-v", "error",
            "-ss", f"{time_sec:.3f}",
            "-i", str(path),
            "-frames:v", "1",
            "-f", "image2pipe",
            "-c:v", "png",
            "-",
        ],
        stdin=subprocess.DEVNULL,
        timeout=15,
    )
    return decode_png_rgba(raw)


def _match_amber(r: int, g: int, b: int) -> bool:
    return r >= 170 and g >= 110 and b <= 90


def _match_white(r: int, g: int, b: int) -> bool:
    return r >= 190 and g >= 190 and b >= 190


def _match_green(r: int, g: int, b: int) -> bool:
    return g >= 135 and r <= 120 and b <= 155 and (g - r) >= 45 and (g - b) >= 20


def _measure_burned_ink(
    width: int,
    height: int,
    rgba: bytes,
    matcher: Callable[[int, int, int], bool],
    *,
    min_row_hits: int = 4,
    merge_gap: int = 2,
    min_band_height: int = 6,
) -> dict[str, Any]:
    count = 0
    min_x, min_y = width, height
    max_x, max_y = -1, -1
    row_hits = [0] * height
    for y in range(height):
        row_base = y * width * 4
        hits = 0
        for x in range(width):
            off = row_base + x * 4
            if matcher(rgba[off], rgba[off + 1], rgba[off + 2]):
                hits += 1
                count += 1
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
        row_hits[y] = hits

    raw_bands: list[tuple[int, int]] = []
    start: int | None = None
    gap = 0
    for y, hits in enumerate(row_hits):
        if hits >= min_row_hits:
            if start is None:
                start = y
            gap = 0
        elif start is not None:
            gap += 1
            if gap > merge_gap:
                end = y - gap
                if end - start + 1 >= min_band_height:
                    raw_bands.append((start, end))
                start = None
                gap = 0
    if start is not None:
        end = height - 1 - gap
        if end - start + 1 >= min_band_height:
            raw_bands.append((start, end))

    if count == 0:
        return {"count": 0, "bands": 0, "band_ranges": []}

    norm_min_x = min_x / width
    norm_max_x = (max_x + 1) / width
    norm_min_y = min_y / height
    norm_max_y = (max_y + 1) / height
    return {
        "count": count,
        "min_x": norm_min_x,
        "min_y": norm_min_y,
        "max_x": norm_max_x,
        "max_y": norm_max_y,
        "cx": (norm_min_x + norm_max_x) / 2.0,
        "cy": (norm_min_y + norm_max_y) / 2.0,
        "width": norm_max_x - norm_min_x,
        "height": norm_max_y - norm_min_y,
        "bands": len(raw_bands),
        "band_ranges": [(b0 / height, (b1 + 1) / height) for b0, b1 in raw_bands],
    }


def _expected_default_zh_family() -> str:
    fc_match = shutil.which("fc-match")
    if not fc_match:
        raise RuntimeError("video_editing E2E requires fc-match")
    out = subprocess.check_output(
        [fc_match, "--format=%{family}\t%{familylang}\n", "sans-serif:lang=zh-cn"],
        stdin=subprocess.DEVNULL,
        timeout=10,
    ).decode("utf-8").strip()
    if not out:
        raise RuntimeError("fc-match returned empty default CJK font")
    family_raw, _, langs_raw = out.partition("\t")
    families = [f.strip() for f in family_raw.split(",") if f.strip()]
    langs = [l.strip().lower() for l in langs_raw.split(",")]
    for fam, lang in zip(families, langs):
        if lang == "en":
            return fam
    return families[0]


def _wait_overlay_modal_ready(automation: Automation, label: str) -> dict[str, Any]:
    dom.wait_selector(automation, "[data-testid=video-overlay-text-modal]", f"{label} modal open", visible=True)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-overlay-video]');"
        "const r=document.querySelector('[data-testid=video-overlay-rect]')?.getBoundingClientRect();"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0&&r&&r.width>10&&r.height>10);",
        f"{label} video metadata and overlay rect ready",
        timeout=15.0,
    )
    catalog = dom.mygo_call(automation, "MediaJobs.ListOverlayFonts")
    default_family = str(catalog.get("default_family", "")).strip()
    expected_family = _expected_default_zh_family()
    assert default_family == expected_family, (default_family, expected_family, catalog.get("fonts", [])[:5])
    default_entry = next((f for f in catalog.get("fonts", []) if f.get("family") == default_family), None)
    assert default_entry is not None and default_entry.get("supports_cjk") is True, default_entry
    acceptable_labels = {default_family}
    zh_alias = str(default_entry.get("display_name_zh", "")).strip()
    if zh_alias:
        acceptable_labels.add(zh_alias)
    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=video-overlay-font-trigger]')?.textContent?.trim()??'';"
        f"const want={json.dumps(sorted(acceptable_labels))};"
        "return want.includes(t);",
        f"{label} default CJK font auto-selected",
        timeout=10.0,
    )
    return catalog


def _seek_modal_playhead(automation: Automation, sec: float) -> None:
    automation.eval(
        f"""
        const v = document.querySelector('[data-testid=video-overlay-video]');
        if (!v) throw new Error('missing video-overlay-video');
        v.pause();
        const target = Math.max(0, Math.min({sec}, v.duration || {sec}));
        if (Math.abs(v.currentTime - target) > 0.005) {{
          await new Promise((resolve, reject) => {{
            const timer = setTimeout(() => reject(new Error('seek timed out')), 5000);
            const done = () => {{ clearTimeout(timer); v.removeEventListener('seeked', done); resolve(); }};
            v.addEventListener('seeked', done);
            v.currentTime = target;
          }});
        }}
        v.dispatchEvent(new Event('timeupdate', {{ bubbles: false }}));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return v.currentTime;
        """
    )


def _sample_preview_items(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        """
        const layer = document.querySelector('[data-testid=video-overlay-rect]');
        if (!layer) throw new Error('missing video-overlay-rect');
        const vr = layer.getBoundingClientRect();
        const items = [...layer.querySelectorAll('[data-testid^=video-overlay-preview-item-]')].map((el) => {
          const testid = el.getAttribute('data-testid') || '';
          const idx = Number(testid.replace('video-overlay-preview-item-', ''));
          const cs = getComputedStyle(el);
          const fontSize = parseFloat(cs.fontSize) || 14;
          const rects = [];
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            if (!node.textContent || node.textContent.trim() === '') continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const r of range.getClientRects()) {
              if (r.width >= 1 && r.height >= 1) {
                rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
              }
            }
          }
          const lines = [];
          const sorted = rects.slice().sort((a, b) => a.top - b.top);
          for (const r of sorted) {
            const cy = (r.top + r.bottom) / 2;
            const last = lines[lines.length - 1];
            if (last && Math.abs(cy - last.cy) <= fontSize * 0.45) {
              last.left = Math.min(last.left, r.left);
              last.top = Math.min(last.top, r.top);
              last.right = Math.max(last.right, r.right);
              last.bottom = Math.max(last.bottom, r.bottom);
              last.cy = (last.top + last.bottom) / 2;
            } else {
              lines.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, cy });
            }
          }
          const src = lines.length ? lines : [el.getBoundingClientRect()];
          const minX = Math.min(...src.map((r) => r.left));
          const minY = Math.min(...src.map((r) => r.top));
          const maxX = Math.max(...src.map((r) => r.right));
          const maxY = Math.max(...src.map((r) => r.bottom));
          const nMinX = (minX - vr.left) / vr.width;
          const nMinY = (minY - vr.top) / vr.height;
          const nMaxX = (maxX - vr.left) / vr.width;
          const nMaxY = (maxY - vr.top) / vr.height;
          return {
            index: idx,
            position: el.dataset.position || '',
            color: el.dataset.overlayColor || '',
            backdrop: el.dataset.overlayBackdrop || '',
            fontFamily: cs.fontFamily,
            fontSizePx: fontSize,
            text: el.textContent || '',
            line_count: lines.length,
            min_x: nMinX,
            min_y: nMinY,
            max_x: nMaxX,
            max_y: nMaxY,
            cx: (nMinX + nMaxX) / 2,
            cy: (nMinY + nMaxY) / 2,
            width: nMaxX - nMinX,
            height: nMaxY - nMinY,
          };
        });
        return { rect_w: vr.width, rect_h: vr.height, items };
        """
    )


def _assert_preview_vs_burned(
    label: str,
    preview: dict[str, Any],
    burned: dict[str, Any],
    *,
    expected_lines: int,
    max_delta_cx: float = 0.04,
    max_delta_cy: float = 0.055,
    max_delta_edge_x: float = 0.085,
    max_delta_edge_y: float = 0.075,
) -> dict[str, float]:
    assert preview["line_count"] == expected_lines, (label, "preview line_count", preview)
    assert burned["count"] > 0 and burned["bands"] == expected_lines, (label, "burned bands", burned)
    # 安全边距（6%）容许抗锯齿与描边外扩留少量余量
    assert burned["min_x"] >= 0.04 and burned["max_x"] <= 0.96, (label, "horizontal safe margin", burned)
    assert burned["min_y"] >= 0.04 and burned["max_y"] <= 0.96, (label, "vertical safe margin", burned)

    deltas = {
        "dx_left": burned["min_x"] - preview["min_x"],
        "dx_right": burned["max_x"] - preview["max_x"],
        "dy_top": burned["min_y"] - preview["min_y"],
        "dy_bottom": burned["max_y"] - preview["max_y"],
        "dx_center": burned["cx"] - preview["cx"],
        "dy_center": burned["cy"] - preview["cy"],
    }
    print(
        f"[video_overlay_text] {label}: lines={preview['line_count']}/{burned['bands']} "
        f"preview=({preview['min_x']:.3f},{preview['min_y']:.3f})-({preview['max_x']:.3f},{preview['max_y']:.3f}) "
        f"burned=({burned['min_x']:.3f},{burned['min_y']:.3f})-({burned['max_x']:.3f},{burned['max_y']:.3f}) "
        f"delta=(cx:{deltas['dx_center']:+.3f},cy:{deltas['dy_center']:+.3f},"
        f"L:{deltas['dx_left']:+.3f},R:{deltas['dx_right']:+.3f},T:{deltas['dy_top']:+.3f},B:{deltas['dy_bottom']:+.3f})",
        flush=True,
    )
    assert abs(deltas["dx_center"]) <= max_delta_cx, (label, deltas, preview, burned)
    assert abs(deltas["dy_center"]) <= max_delta_cy, (label, deltas, preview, burned)
    assert abs(deltas["dx_left"]) <= max_delta_edge_x, (label, deltas, preview, burned)
    assert abs(deltas["dx_right"]) <= max_delta_edge_x, (label, deltas, preview, burned)
    assert abs(deltas["dy_top"]) <= max_delta_edge_y, (label, deltas, preview, burned)
    assert abs(deltas["dy_bottom"]) <= max_delta_edge_y, (label, deltas, preview, burned)
    return deltas


def _assert_overlay_modal_layout(
    automation: Automation,
    label: str,
    *,
    check_no_cjk: bool = False,
) -> None:
    dom.wait_selector(automation, "[data-testid=video-overlay-text-modal]", f"{label} modal", visible=True)
    if check_no_cjk:
        assert_no_cjk(automation, label)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const modal = document.querySelector('[data-testid=video-overlay-text-modal]');
        const mr = modal.getBoundingClientRect();
        const rectOf = (sel) => {
          const el = modal.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            width: r.width, height: r.height, sw: el.scrollWidth, cw: el.clientWidth,
          };
        };
        const required = [
          '.image-editor-header',
          '.video-overlay-body',
          '.video-overlay-main',
          '[data-testid=video-overlay-stage]',
          '[data-testid=video-overlay-rect]',
          '.video-overlay-transport-deck',
          '[data-testid=video-overlay-play-toggle]',
          '[data-testid=video-overlay-playhead-clock]',
          '[data-testid=video-overlay-timeline-track]',
          '[data-testid=video-overlay-inspector]',
          '[data-testid=video-overlay-add-title]',
          '[data-testid=video-overlay-add-subtitle]',
          '[data-testid=video-overlay-text-input]',
          '[data-testid=video-overlay-start-input]',
          '[data-testid=video-overlay-end-input]',
          '[data-testid=video-overlay-set-in]',
          '[data-testid=video-overlay-set-out]',
          '[data-testid=video-overlay-font-trigger]',
          '[data-testid=video-overlay-pos-top_left]',
          '[data-testid=video-overlay-pos-middle_center]',
          '[data-testid=video-overlay-pos-bottom_right]',
          '[data-testid=video-overlay-font-size-slider]',
          '[data-testid=video-overlay-weight-normal]',
          '[data-testid=video-overlay-weight-bold]',
          '[data-testid=video-overlay-color-white]',
          '[data-testid=video-overlay-color-blue]',
          '[data-testid=video-overlay-backdrop-outline]',
          '[data-testid=video-overlay-backdrop-box]',
          '[data-testid=video-overlay-backdrop-none]',
          '[data-testid=video-overlay-opacity-slider]',
          '.image-editor-footer',
          '[data-testid=video-overlay-cancel]',
          '[data-testid=video-overlay-confirm]',
        ].map(rectOf);
        const inspector = rectOf('[data-testid=video-overlay-inspector]');
        const hint = rectOf('[data-testid=video-overlay-empty-hint]');
        const actions = rectOf('.image-editor-actions');
        const presets = [
          rectOf('[data-testid=video-overlay-add-title]'),
          rectOf('[data-testid=video-overlay-add-subtitle]'),
        ];
        const marks = [
          rectOf('[data-testid=video-overlay-set-in]'),
          rectOf('[data-testid=video-overlay-set-out]'),
        ];
        const timeInputs = [
          rectOf('[data-testid=video-overlay-start-input]'),
          rectOf('[data-testid=video-overlay-end-input]'),
        ];
        const inspectorItems = [
          '[data-testid=video-overlay-add-title]',
          '[data-testid=video-overlay-add-subtitle]',
          '[data-testid=video-overlay-text-input]',
          '[data-testid=video-overlay-start-input]',
          '[data-testid=video-overlay-end-input]',
          '[data-testid=video-overlay-set-in]',
          '[data-testid=video-overlay-set-out]',
          '[data-testid=video-overlay-font-trigger]',
          '.video-overlay-pos-size-row',
          '.video-overlay-swatches',
          '.video-overlay-segment--3',
          '[data-testid=video-overlay-opacity-slider]',
        ].map(rectOf);
        const sliderTracks = [
          '[data-testid=video-overlay-font-size-slider] .ui-slider-track',
          '[data-testid=video-overlay-opacity-slider] .ui-slider-track',
        ].map(rectOf);
        const itemRows = [...modal.querySelectorAll('.video-overlay-item-row')].map((el) => {
          const r = el.getBoundingClientRect();
          const select = el.querySelector('.video-overlay-item-select');
          const sr = select?.getBoundingClientRect();
          return {
            testid: el.getAttribute('data-testid'),
            height: r.height,
            sh: el.scrollHeight,
            ch: el.clientHeight,
            selectSh: select?.scrollHeight ?? 0,
            selectCh: sr?.height ?? 0,
          };
        });
        const textareaResize = getComputedStyle(
          modal.querySelector('[data-testid=video-overlay-text-input]'),
        ).resize;
        return {
          vw: innerWidth, vh: innerHeight,
          docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          textareaResize,
          modal: { left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom, sw: modal.scrollWidth, cw: modal.clientWidth },
          required, inspector, hint, actions, presets, marks, timeInputs, inspectorItems, sliderTracks, itemRows,
        };
        """
    )
    assert not snap["docOverflow"], (label, snap)
    assert snap["textareaResize"] == "none", (label, "textarea resize handle leaked", snap["textareaResize"])
    mr = snap["modal"]
    assert mr["left"] >= -0.5 and mr["right"] <= snap["vw"] + 0.5, (label, mr, snap["vw"])
    assert mr["top"] >= -0.5 and mr["bottom"] <= snap["vh"] + 0.5, (label, mr, snap["vh"])
    assert mr["sw"] <= mr["cw"] + 1, (label, mr)

    by_sel = {}
    for item in snap["required"]:
        assert item is not None, (label, "missing required element")
        assert item["width"] > 0 and item["height"] > 0, (label, item)
        by_sel[item["sel"]] = item

    header = by_sel[".image-editor-header"]
    body = by_sel[".video-overlay-body"]
    footer = by_sel[".image-editor-footer"]
    main_pane = by_sel[".video-overlay-main"]
    stage = by_sel["[data-testid=video-overlay-stage]"]
    deck = by_sel[".video-overlay-transport-deck"]
    inspector = by_sel["[data-testid=video-overlay-inspector]"]

    for chrome in (header, body, footer, main_pane, stage, deck, inspector):
        assert chrome["left"] >= mr["left"] - 1.0 and chrome["right"] <= mr["right"] + 1.0, (label, chrome, mr)
        assert chrome["top"] >= mr["top"] - 1.0 and chrome["bottom"] <= mr["bottom"] + 1.0, (label, chrome, mr)

    assert not _rects_overlap(header, body), (label, header, body)
    assert not _rects_overlap(body, footer), (label, body, footer)
    assert not _rects_overlap(main_pane, inspector), (label, main_pane, inspector)
    assert not _rects_overlap(stage, deck), (label, stage, deck)

    assert inspector["sw"] <= inspector["cw"] + 1, (label, "inspector horizontal overflow", inspector)
    for item in snap["inspectorItems"]:
        assert item is not None, label
        assert item["left"] >= inspector["left"] - 1.0 and item["right"] <= inspector["right"] + 1.0, (
            label, "inspector item clipped horizontally", item, inspector,
        )
    for track in snap["sliderTracks"]:
        assert track is not None and track["width"] >= 80 and track["height"] >= 3, (
            label, "slider track collapsed", track,
        )
    for row in snap["itemRows"]:
        assert row["sh"] <= row["ch"] + 1 and row["selectSh"] <= row["selectCh"] + 1, (
            label, "item row vertically squished", row,
        )

    for pair_name, pair in (("presets", snap["presets"]), ("marks", snap["marks"]), ("timeInputs", snap["timeInputs"])):
        assert not _rects_overlap(pair[0], pair[1]), (label, pair_name, pair)

    cancel_rect = by_sel["[data-testid=video-overlay-cancel]"]
    confirm_rect = by_sel["[data-testid=video-overlay-confirm]"]
    assert not _rects_overlap(cancel_rect, confirm_rect), (label, cancel_rect, confirm_rect)
    for btn in (cancel_rect, confirm_rect):
        assert btn["top"] >= footer["top"] - 1.0 and btn["bottom"] <= footer["bottom"] + 1.0, (label, btn, footer)
    if snap["hint"] and snap["actions"]:
        assert not _rects_overlap(snap["hint"], snap["actions"]), (label, snap["hint"], snap["actions"])


def _set_font_size_via_keyboard(
    automation: Automation, rd: RemoteDesktopSession, target_pct: int
) -> None:
    cur = int(
        automation.eval(
            "return parseInt(document.querySelector('[data-testid=video-overlay-font-size-value]')?.textContent??'0', 10);"
        )
    )
    assert target_pct >= cur, (cur, target_pct)
    if target_pct == cur:
        return
    automation.eval(
        "const input=document.querySelector('[data-testid=video-overlay-font-size-slider] input[type=\"range\"]');"
        "if(!input)throw new Error('missing font size slider range input');"
        "input.focus();return true;"
    )
    for _ in range(target_pct - cur):
        rd.press_keycode(KEY_RIGHT)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=video-overlay-font-size-value]')?.textContent?.trim()==='{target_pct}%';",
        f"font size set to {target_pct}%",
    )


def _verify_overlay_derivation_db(
    db_path: Path,
    media_root: Path,
    output_node_id: str,
    *,
    expected_source_node_id: str,
    expected_source_asset_id: str,
    expected_item_count: int,
    expected_font_family: str,
    expected_preview_text: str,
    expected_width: int = 640,
    expected_height: int = 360,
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
    assert info["operation"] == "video_overlay_text", info
    assert TEXT_ARCHIVE_RE.search(str(info["asset_name"])), info["asset_name"]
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
        }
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
    assert params["item_count"] == expected_item_count, params
    assert expected_font_family in params["font_families"], params
    assert params["preview_text"] == expected_preview_text, params
    assert params["output_width"] == expected_width and params["output_height"] == expected_height, params
    assert params["has_audio"] is True, params
    info["params"] = params
    info["disk_path"] = disk_path
    return info


def _verify_overlay_source_info_drawer(
    automation: Automation,
    ctx: SuiteContext,
    output_node_id: str,
    *,
    expected_item_count: int,
    expected_font_family: str,
    expected_preview_text: str,
    expected_size_text: str,
    expected_audio_label: str,
) -> None:
    dom.context_menu(automation, f'[data-id="{output_node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "overlay video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "overlay source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "overlay derivation op", visible=True)
    time.sleep(0.25)

    drawer = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const paramRows=[...panel.querySelectorAll('table tbody tr')].map(r=>({testid:r.dataset.testid,text:r.textContent.trim()}));"
        "const src0=panel.querySelector('[data-testid=metadata-input-0]')?.textContent?.trim()??'';"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation] strong')?.textContent?.trim()??'',"
        "caption:panel.querySelector('table caption')?.textContent?.trim()??'',"
        "paramRows,src0,"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
        "hasModel:Boolean(document.querySelector('[data-testid=viewer-metadata-model]')),"
        "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
        "titleScrollWidth:title.scrollWidth,titleClientWidth:title.clientWidth,"
        "titleRect:{left:tr.left,right:tr.right,top:tr.top,bottom:tr.bottom},"
        "toolsRect:{left:tools.left,right:tools.right,top:tools.top,bottom:tools.bottom},"
        "chromeRect:{left:chrome.left,right:chrome.right,top:chrome.top,bottom:chrome.bottom}};"
    )
    assert drawer["aria"] == "来源信息", drawer
    assert drawer["op"] == "标题与字幕", drawer
    assert drawer["caption"] == "叠加参数", drawer
    by_id = {row["testid"]: row["text"] for row in drawer["paramRows"]}
    assert list(by_id.keys()) == [
        "viewer-parameter-item_count",
        "viewer-parameter-font_families",
        "viewer-parameter-preview_text",
        "viewer-parameter-output_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-audio_track",
    ], drawer
    assert str(expected_item_count) in by_id["viewer-parameter-item_count"], by_id
    assert expected_font_family in by_id["viewer-parameter-font_families"], by_id
    assert expected_preview_text in by_id["viewer-parameter-preview_text"], by_id
    out_dur_val = dom.text_of(automation, "[data-testid=viewer-parameter-output_duration] td")
    assert OVERLAY_DURATION_RE.match(out_dur_val), out_dur_val
    assert expected_size_text in by_id["viewer-parameter-output_size"], by_id
    assert expected_audio_label in by_id["viewer-parameter-audio_track"], by_id
    assert "原视频" in drawer["src0"], drawer
    assert not drawer["hasApply"] and not drawer["hasModel"] and not drawer["hasCopyPrompt"], drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    assert not _rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
    assert_layout_clean(automation, "zh overlay text source info drawer")
    ctx.capture_scene(automation, "video-editing-12-overlay-text-source-info.png")
    dom.click(automation, "[data-testid=media-viewer] [aria-label=关闭]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "overlay source info viewer close", absent=True)


def _assert_no_stray_ffmpeg_for_job(job_id: str) -> None:
    proc_root = Path("/proc")
    if not proc_root.is_dir():
        return
    needle = job_id.encode("utf-8")
    stray: list[str] = []
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            cmdline = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        if needle in cmdline and b"ffmpeg" in cmdline:
            stray.append(entry.name)
    assert stray == [], f"found stray ffmpeg process(es) for job {job_id}: {stray}"


def _run_video_overlay_viewer_entry_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    mv_video_id: str,
) -> None:
    """验证大查看器历史 V1 快速预览的右上圆钮与舞台右键双入口紧邻「合入音轨」且先关查看器不叠弹窗"""
    v1_id = str(node_versions(automation, mv_video_id)[0]["id"])
    v1_thumb = f'[data-version-id="{v1_id}"] .version-thumbnail-select'
    jobs_before = len(dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id))

    if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip for overlay", visible=True)
    dom.wait_selector(automation, v1_thumb, "V1 thumbnail for overlay", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.wait_selector(automation, "[data-testid=version-context-preview]", "version context preview for overlay", visible=True)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=viewer-overlay-text-button]", "viewer overlay text orb", visible=True)
    orb_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-tools] button[data-testid]')]"
        ".map(el=>el.dataset.testid);"
    )
    mux_idx = orb_ids.index("viewer-mux-audio-button")
    assert orb_ids[mux_idx + 1] == "viewer-overlay-text-button", orb_ids

    rd.click_selector(automation, "[data-testid=viewer-overlay-text-button]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before overlay modal (orb)", absent=True)
    _wait_overlay_modal_ready(automation, "viewer orb overlay modal")
    assert automation.eval("return document.querySelector('[data-testid=video-overlay-confirm]').disabled;") is True
    dom.wait_selector(automation, "[data-testid=video-overlay-empty-hint]", "empty hint on blank initial subtitle", visible=True)
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-overlay-text-modal]", "overlay modal closed from orb", absent=True)

    if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip reopened for overlay", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "viewer stage reopened for overlay", visible=True)
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
    dom.wait_selector(automation, "[data-testid=viewer-stage-overlay-text]", "viewer stage overlay item", visible=True)
    stage_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-menu] [role=menuitem]')]"
        ".map(el=>el.dataset.testid);"
    )
    stage_mux_idx = stage_ids.index("viewer-stage-mux-audio")
    assert stage_ids[stage_mux_idx + 1] == "viewer-stage-overlay-text", stage_ids

    rd.click_selector(automation, "[data-testid=viewer-stage-overlay-text]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before overlay modal (stage)", absent=True)
    _wait_overlay_modal_ready(automation, "viewer stage overlay modal")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-overlay-text-modal]", "overlay modal closed from stage", absent=True)
    assert len(dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)) == jobs_before


def _run_video_overlay_short_e2e_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    move_target_id: str,
) -> None:
    """短样本端到端闭环：多条定时中文字幕预览采样 → 烧录 MP4 解码一致性断言 → 右置落盘/重做栈保护/来源信息"""
    src_path = temp_path / "overlay-source.mp4"
    _make_solid_mp4(src_path, width=640, height=360, fps=10, duration_s=6.0, with_audio=True)

    source_video_id = dom.add_node_at(automation, "video", 200, 1340)
    source_asset_id = dom.import_node_media(automation, source_video_id, src_path)
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before short overlay flow")
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{source_video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "overlay short source video ready",
    )

    # 预先压入 move_nodes 到重做栈，验证后台异步落盘不清空重做栈
    before_move = _canvas_entries_by_id(automation, project_id)[move_target_id]
    moved_x = before_move["x"] + 60
    moved_y = before_move["y"] + 30
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project_id,
        [{"id": move_target_id, "x": moved_x, "y": moved_y, "z_index": before_move["z_index"] + 1}],
    )
    dom.flush_pending(automation)
    _ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project_id)});"
        "return s.can_redo===true&&s.next_redo_kind==='move_nodes';",
        "move_nodes pushed to redo stack before overlay text",
    )

    source_before = dom.get_node(automation, source_video_id)
    source_sha = sha256_hex(_lookup_asset_disk_path(db_path, media_root, source_asset_id))
    before_map = _canvas_entries_by_id(automation, project_id)
    before_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )

    dom.context_menu(automation, f'[data-id="{source_video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-overlay-text]", "canvas overlay text menu item", visible=True)
    menu_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=node-context-menu] [role=menuitem]')]"
        ".map(el=>el.dataset.testid);"
    )
    assert menu_ids[menu_ids.index("node-context-mux-audio") + 1] == "node-context-overlay-text", menu_ids
    rd.click_selector(automation, "[data-testid=node-context-overlay-text]")
    catalog = _wait_overlay_modal_ready(automation, "short overlay modal")
    default_family = str(catalog["default_family"])

    # 条目 0：top_center 无空格中文长句均衡折行（amber, bold, 8%, outline, 00:00.500–00:02.500）
    dom.set_input(automation, "video-overlay-text-input", LONG_NO_SPACE_TITLE)
    dom.set_input(automation, "video-overlay-start-input", "00:00.500")
    dom.set_input(automation, "video-overlay-end-input", "00:02.500")
    rd.click_selector(automation, "[data-testid=video-overlay-pos-top_center]")
    _set_font_size_via_keyboard(automation, rd, 8)
    rd.click_selector(automation, "[data-testid=video-overlay-weight-bold]")
    rd.click_selector(automation, "[data-testid=video-overlay-color-amber]")

    # 条目 1：bottom_center 重叠首行（white, normal, 6%, outline, 00:02.800–00:04.200）
    rd.click_selector(automation, "[data-testid=video-overlay-add-subtitle]")
    dom.wait_selector(automation, '[data-testid="video-overlay-item-1"][data-active="true"]', "item 1 selected", visible=True)
    dom.set_input(automation, "video-overlay-text-input", OVERLAP_FIRST_TEXT)
    dom.set_input(automation, "video-overlay-start-input", "00:02.800")
    dom.set_input(automation, "video-overlay-end-input", "00:04.200")
    _set_font_size_via_keyboard(automation, rd, 6)

    # 条目 2：bottom_center 重叠后存活回落首行（green, bold, 6%, box, 00:03.200–00:05.200）
    rd.click_selector(automation, "[data-testid=video-overlay-add-subtitle]")
    dom.wait_selector(automation, '[data-testid="video-overlay-item-2"][data-active="true"]', "item 2 selected", visible=True)
    dom.set_input(automation, "video-overlay-text-input", OVERLAP_SECOND_TEXT)
    dom.set_input(automation, "video-overlay-start-input", "00:03.200")
    dom.set_input(automation, "video-overlay-end-input", "00:05.200")
    _set_font_size_via_keyboard(automation, rd, 6)
    rd.click_selector(automation, "[data-testid=video-overlay-weight-bold]")
    rd.click_selector(automation, "[data-testid=video-overlay-color-green]")
    rd.click_selector(automation, "[data-testid=video-overlay-backdrop-box]")

    # 验证字体下拉弹层具有不透明暗室底板，避免底层九宫格/按钮透印叠字
    rd.click_selector(automation, "[data-testid=video-overlay-font-trigger]")
    dom.wait_selector(automation, "[data-testid=video-overlay-font-popup]", "font popup open", visible=True)
    popup_bg = automation.eval(
        "return getComputedStyle(document.querySelector('[data-testid=video-overlay-font-popup]')).backgroundColor;"
    )
    assert re.match(r"^rgb\(\s*\d+,\s*\d+,\s*\d+\s*\)$", popup_bg) or re.match(
        r"^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*1(?:\.0+)?\s*\)$", popup_bg
    ), ("expected opaque font popup background", popup_bg)
    rd.click_selector(automation, "[data-testid=video-overlay-font-trigger]")
    dom.wait_selector(automation, "[data-testid=video-overlay-font-popup]", "font popup closed", absent=True)

    # 条目 3：middle_center 首条（white, normal, 6%, outline, 00:05.300–00:05.900）
    rd.click_selector(automation, "[data-testid=video-overlay-add-subtitle]")
    dom.wait_selector(automation, '[data-testid="video-overlay-item-3"][data-active="true"]', "item 3 selected", visible=True)
    dom.set_input(automation, "video-overlay-text-input", MIDDLE_PRIMARY_TEXT)
    dom.set_input(automation, "video-overlay-start-input", "00:05.300")
    dom.set_input(automation, "video-overlay-end-input", "00:05.900")
    rd.click_selector(automation, "[data-testid=video-overlay-pos-middle_center]")
    _set_font_size_via_keyboard(automation, rd, 6)

    # 条目 4：middle_center 重叠次条（green, bold, 6%, box, 00:05.550–00:05.900）
    rd.click_selector(automation, "[data-testid=video-overlay-add-subtitle]")
    dom.wait_selector(automation, '[data-testid="video-overlay-item-4"][data-active="true"]', "item 4 selected", visible=True)
    dom.set_input(automation, "video-overlay-text-input", MIDDLE_STACKED_TEXT)
    dom.set_input(automation, "video-overlay-start-input", "00:05.550")
    dom.set_input(automation, "video-overlay-end-input", "00:05.900")
    rd.click_selector(automation, "[data-testid=video-overlay-pos-middle_center]")
    _set_font_size_via_keyboard(automation, rd, 6)
    rd.click_selector(automation, "[data-testid=video-overlay-weight-bold]")
    rd.click_selector(automation, "[data-testid=video-overlay-color-green]")
    rd.click_selector(automation, "[data-testid=video-overlay-backdrop-box]")

    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-overlay-confirm]')?.disabled;",
        "overlay confirm button enabled",
    )

    # 采样 6 个关键时间点的前端预览叠层几何
    _seek_modal_playhead(automation, 0.2)
    preview_clean = _sample_preview_items(automation)
    assert preview_clean["items"] == [], ("expected clean frame at 0.2s", preview_clean)

    _seek_modal_playhead(automation, 1.5)
    preview_wrap_snap = _sample_preview_items(automation)
    assert len(preview_wrap_snap["items"]) == 1 and preview_wrap_snap["items"][0]["index"] == 0, preview_wrap_snap
    preview_wrap = preview_wrap_snap["items"][0]
    _assert_overlay_modal_layout(automation, "zh 1280x860 overlay modal (wrap frame)")
    ctx.capture_scene(automation, "video-editing-11-overlay-text-modal.png")

    _seek_modal_playhead(automation, 3.7)
    preview_overlap_snap = _sample_preview_items(automation)
    assert [it["index"] for it in preview_overlap_snap["items"]] == [2, 1], preview_overlap_snap
    preview_ov_item2 = next(it for it in preview_overlap_snap["items"] if it["index"] == 2)
    preview_ov_item1 = next(it for it in preview_overlap_snap["items"] if it["index"] == 1)
    assert preview_ov_item2["max_y"] < preview_ov_item1["min_y"], (preview_ov_item2, preview_ov_item1)

    _seek_modal_playhead(automation, 4.7)
    preview_fallback_snap = _sample_preview_items(automation)
    assert [it["index"] for it in preview_fallback_snap["items"]] == [2], preview_fallback_snap
    preview_fb_item2 = preview_fallback_snap["items"][0]
    assert preview_fb_item2["max_y"] > preview_ov_item2["max_y"] + 0.04, (preview_fb_item2, preview_ov_item2)
    assert abs(preview_fb_item2["max_y"] - preview_ov_item1["max_y"]) <= 0.015, (preview_fb_item2, preview_ov_item1)

    _seek_modal_playhead(automation, 5.4)
    preview_mid_single_snap = _sample_preview_items(automation)
    assert [it["index"] for it in preview_mid_single_snap["items"]] == [3], preview_mid_single_snap
    preview_mid_single3 = preview_mid_single_snap["items"][0]

    _seek_modal_playhead(automation, 5.7)
    preview_mid_ov_snap = _sample_preview_items(automation)
    assert [it["index"] for it in preview_mid_ov_snap["items"]] == [3, 4], preview_mid_ov_snap
    preview_mid_ov3 = next(it for it in preview_mid_ov_snap["items"] if it["index"] == 3)
    preview_mid_ov4 = next(it for it in preview_mid_ov_snap["items"] if it["index"] == 4)
    assert abs(preview_mid_ov3["cy"] - preview_mid_single3["cy"]) <= 0.01, (preview_mid_single3, preview_mid_ov3)
    assert preview_mid_ov4["min_y"] > preview_mid_ov3["max_y"], (preview_mid_ov3, preview_mid_ov4)

    # 验证模态内按 Ctrl+Z 不穿透触发画布重做/撤销
    rd.press_keycode(KEY_Z, ctrl=True)
    undo_inside = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_inside["can_redo"] is True and undo_inside["next_redo_kind"] == "move_nodes", undo_inside

    rd.click_selector(automation, "[data-testid=video-overlay-confirm]")
    dom.wait_selector(automation, "[data-testid=video-overlay-text-modal]", "short overlay modal closed", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "overlay queued notice shown", visible=True)

    job = wait_until(
        lambda: next(
            (
                j
                for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                if j.get("operation") == "video_overlay_text"
                and j.get("source_asset_id") == source_asset_id
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        "short video_overlay_text job succeeded",
        timeout=45.0,
    )
    output_node_id = str(job["output_node_id"])
    job_id = str(job["id"])
    expected_edge = f"{source_video_id}->{output_node_id}"
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{output_node_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{expected_edge}\"]'));",
        "overlay video node and single source reference edge rendered",
    )

    after_map = _canvas_entries_by_id(automation, project_id)
    after_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    assert len(after_map) == len(before_map) + 1
    assert after_edges - before_edges == {expected_edge}, (before_edges, after_edges)
    out_entry = after_map[output_node_id]
    src_entry = after_map[source_video_id]
    assert out_entry["node"]["name"] == f"{source_before['name']} · 字幕", out_entry["node"]["name"]
    assert out_entry["node"]["type"] == "video" and out_entry["node"]["type_locked"] is True
    assert out_entry["node"]["media"]["has_derivation"] is True
    assert out_entry["node"]["media"]["has_metadata"] is False
    assert out_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    _assert_no_overlap_with(out_entry, list(after_map.values()), "overlay video node overlap")

    # 原视频内容、既有连线与磁盘文件零变动
    source_after = dom.get_node(automation, source_video_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert sha256_hex(_lookup_asset_disk_path(db_path, media_root, source_asset_id)) == source_sha

    # 重做栈未被清空且执行重做后新视频节点与连线完整保留
    undo_after = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_after["can_redo"] is True and undo_after["next_redo_kind"] == "move_nodes", undo_after
    _ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{move_target_id}\"]')).transform);"
        f"return Math.abs(m.m41-{moved_x})<0.5&&Math.abs(m.m42-{moved_y})<0.5;",
        "redo restored helper node after async overlay text commit",
    )
    assert dom.exists(automation, f'[data-id="{output_node_id}"]')
    assert dom.exists(automation, f'.react-flow__edge[data-id="{expected_edge}"]')

    info = _verify_overlay_derivation_db(
        db_path,
        media_root,
        output_node_id,
        expected_source_node_id=source_video_id,
        expected_source_asset_id=source_asset_id,
        expected_item_count=5,
        expected_font_family=default_family,
        expected_preview_text=LONG_NO_SPACE_TITLE,
    )

    # 验证输出 MP4 流规格、时长与音轨
    probe = _probe_mp4_info(info["disk_path"])
    streams = probe.get("streams", [])
    v_streams = [s for s in streams if s.get("codec_type") == "video"]
    a_streams = [s for s in streams if s.get("codec_type") == "audio"]
    assert len(v_streams) == 1 and len(a_streams) == 1, probe
    assert v_streams[0]["width"] == 640 and v_streams[0]["height"] == 360, v_streams[0]
    dur_s = float(probe["format"]["duration"])
    assert abs(dur_s - 6.0) <= 0.25, dur_s

    # 解码 4 个关键时间点并与前端预览采样直接比较
    w_c, h_c, rgba_c = _decode_mp4_frame_rgba(info["disk_path"], 0.2)
    assert (w_c, h_c) == (640, 360)
    for cname, matcher in (("amber", _match_amber), ("white", _match_white), ("green", _match_green)):
        clean_m = _measure_burned_ink(w_c, h_c, rgba_c, matcher)
        assert clean_m["count"] == 0, ("clean frame at 0.2s leaked pixels", cname, clean_m)

    w_w, h_w, rgba_w = _decode_mp4_frame_rgba(info["disk_path"], 1.5)
    burned_wrap = _measure_burned_ink(w_w, h_w, rgba_w, _match_amber)
    assert _measure_burned_ink(w_w, h_w, rgba_w, _match_white)["count"] == 0
    assert _measure_burned_ink(w_w, h_w, rgba_w, _match_green)["count"] == 0
    _assert_preview_vs_burned("t=1.5s wrap", preview_wrap, burned_wrap, expected_lines=2)

    w_o, h_o, rgba_o = _decode_mp4_frame_rgba(info["disk_path"], 3.7)
    burned_ov_item1 = _measure_burned_ink(w_o, h_o, rgba_o, _match_white)
    burned_ov_item2 = _measure_burned_ink(w_o, h_o, rgba_o, _match_green)
    assert _measure_burned_ink(w_o, h_o, rgba_o, _match_amber)["count"] == 0
    _assert_preview_vs_burned("t=3.7s overlap-item1(bottom)", preview_ov_item1, burned_ov_item1, expected_lines=1)
    _assert_preview_vs_burned("t=3.7s overlap-item2(stacked)", preview_ov_item2, burned_ov_item2, expected_lines=1)
    assert burned_ov_item2["max_y"] < burned_ov_item1["min_y"], (burned_ov_item2, burned_ov_item1)

    w_f, h_f, rgba_f = _decode_mp4_frame_rgba(info["disk_path"], 4.7)
    burned_fb_item2 = _measure_burned_ink(w_f, h_f, rgba_f, _match_green)
    assert _measure_burned_ink(w_f, h_f, rgba_f, _match_white)["count"] == 0
    assert _measure_burned_ink(w_f, h_f, rgba_f, _match_amber)["count"] == 0
    _assert_preview_vs_burned("t=4.7s fallback-item2", preview_fb_item2, burned_fb_item2, expected_lines=1)
    assert burned_fb_item2["max_y"] > burned_ov_item2["max_y"] + 0.04, (burned_fb_item2, burned_ov_item2)
    assert abs(burned_fb_item2["max_y"] - burned_ov_item1["max_y"]) <= 0.02, (burned_fb_item2, burned_ov_item1)

    w_ms, h_ms, rgba_ms = _decode_mp4_frame_rgba(info["disk_path"], 5.4)
    burned_mid_single3 = _measure_burned_ink(w_ms, h_ms, rgba_ms, _match_white)
    assert _measure_burned_ink(w_ms, h_ms, rgba_ms, _match_green)["count"] == 0
    _assert_preview_vs_burned("t=5.4s middle-single-item3", preview_mid_single3, burned_mid_single3, expected_lines=1)

    w_mo, h_mo, rgba_mo = _decode_mp4_frame_rgba(info["disk_path"], 5.7)
    burned_mid_ov3 = _measure_burned_ink(w_mo, h_mo, rgba_mo, _match_white)
    burned_mid_ov4 = _measure_burned_ink(w_mo, h_mo, rgba_mo, _match_green)
    _assert_preview_vs_burned("t=5.7s middle-overlap-item3", preview_mid_ov3, burned_mid_ov3, expected_lines=1)
    _assert_preview_vs_burned("t=5.7s middle-overlap-item4", preview_mid_ov4, burned_mid_ov4, expected_lines=1)
    assert abs(burned_mid_ov3["cy"] - burned_mid_single3["cy"]) <= 0.015, (burned_mid_single3, burned_mid_ov3)
    assert burned_mid_ov4["min_y"] > burned_mid_ov3["max_y"], (burned_mid_ov3, burned_mid_ov4)

    _verify_overlay_source_info_drawer(
        automation,
        ctx,
        output_node_id,
        expected_item_count=5,
        expected_font_family=default_family,
        expected_preview_text=LONG_NO_SPACE_TITLE,
        expected_size_text="640×360",
        expected_audio_label="已保留",
    )

    _open_task_list(automation, rd)
    card_sel = f'[data-testid="local-job-item-{job_id}"]'
    dom.wait_selector(automation, card_sel, "completed overlay text job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "标题与字幕"
    rd.click_selector(automation, f"{card_sel} [data-testid=task-item-main]")
    dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list closed after focusing overlay node", absent=True)
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(output_node_id)};",
        "clicking completed overlay job focused output node",
    )


def _run_video_overlay_stress_cancel_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    stress_video_id: str,
) -> None:
    """长耗时样本：验证 TaskListPopover 中 video_overlay_text 实时进度与取消零残留"""
    stress_asset_id = str(dom.get_node(automation, stress_video_id)["current_asset_id"])
    media_jobs_tmp = db_path.parent / "tmp" / "media-jobs"
    blobs_before = _blobs_count(db_path)
    nodes_before = len(_canvas_entries_by_id(automation, project_id))

    # 确认节点在视口内再打开右键菜单
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before stress overlay cancel test")
    dom.context_menu(automation, f'[data-id="{stress_video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-overlay-text]", "canvas overlay item for stress video", visible=True)
    rd.click_selector(automation, "[data-testid=node-context-overlay-text]")
    _wait_overlay_modal_ready(automation, "stress overlay modal")
    dom.set_input(automation, "video-overlay-text-input", "长耗时字幕取消测试")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-overlay-confirm]')?.disabled;",
        "stress overlay submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-overlay-confirm]")
    dom.wait_selector(automation, "[data-testid=video-overlay-text-modal]", "stress overlay modal closed", absent=True)

    assert automation.eval(
        f"return document.querySelector('[data-id=\"{stress_video_id}\"] .canvas-node')?.dataset.taskLocked!=='true';"
    ), "video_overlay_text must not lock source video node"

    _open_task_list(automation, rd)
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary badge for overlay text", visible=True)
    running_job = wait_until(
        lambda: next(
            (
                j
                for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                if j.get("operation") == "video_overlay_text"
                and j.get("source_asset_id") == stress_asset_id
                and j.get("status") == "running"
                and float(j.get("progress", 0)) > 0
            ),
            None,
        ),
        "stress video_overlay_text running with progress > 0",
        timeout=15.0,
        interval=0.08,
    )
    running_job_id = str(running_job["id"])
    card_sel = f'[data-testid="local-job-item-{running_job_id}"]'
    dom.wait_selector(automation, card_sel, "running overlay job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "标题与字幕"
    progress_val = wait_until(
        lambda: automation.eval(
            f"const c=document.querySelector({json.dumps(card_sel)});"
            "if(!c||c.dataset.jobStatus!=='running')return null;"
            "const bar=c.querySelector('[role=progressbar]');"
            "const v=Number(bar?.getAttribute('aria-valuenow'));"
            "const chip=c.textContent||'';"
            "return (Number.isFinite(v)&&v>=1&&v<=99&&chip.includes('%'))?{v,chip}:null;"
        ),
        "overlay running progressbar updating",
        timeout=10.0,
        interval=0.08,
    )
    assert 1 <= progress_val["v"] <= 99, progress_val
    chip_text = automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)});"
        "const chips=[...c.querySelectorAll('span')].map(s=>s.textContent.trim());"
        "return chips.find(t=>t.startsWith('处理中 ·'))||'';"
    )
    assert RUNNING_PROGRESS_ZH_RE.match(chip_text), (chip_text, progress_val)
    _assert_task_list_popover_layout(automation, "zh 1280x860 task list overlay running")
    ctx.capture_scene(automation, "video-editing-13-overlay-text-task-running.png")

    rd.click_selector(automation, f'[data-testid="local-job-cancel-{running_job_id}"]')
    _wait_local_job(automation, project_id, running_job_id, lambda j: j.get("status") == "cancelled", "overlay job cancelled")
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary cleared after overlay cancel", absent=True)
    _assert_no_stray_ffmpeg_for_job(running_job_id)
    leftover = list(media_jobs_tmp.iterdir()) if media_jobs_tmp.exists() else []
    assert leftover == [], f"expected zero leftover temp entries after overlay cancel, got {leftover}"
    assert len(_canvas_entries_by_id(automation, project_id)) == nodes_before
    assert _blobs_count(db_path) == blobs_before
    _close_task_list(automation, rd)


def run_narrow_locale_overlay_text_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    *,
    locale_tag: str,
) -> None:
    """在 860×560 窄视口验证 en / zh-Hans 下「标题与字幕」模态零裁切零交叠"""
    is_zh = locale_tag == "zh-Hans"
    dom.create_project(automation, f"Video Overlay Narrow {locale_tag}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow overlay canvas toolbar ready")

    video_path = temp_path / f"narrow-overlay-{locale_tag}.mp4"
    _make_solid_mp4(video_path, width=640, height=360, fps=10, duration_s=4.0, with_audio=True)
    video_id = dom.add_node_at(automation, "video", 180, 180)
    dom.import_node_media(automation, video_id, video_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        f"{locale_tag} narrow overlay video ready",
    )

    with RemoteDesktopSession(env) as rd:
        _ensure_focus(automation, rd)
        dom.context_menu(automation, f'[data-id="{video_id}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-overlay-text]", f"{locale_tag} narrow overlay menu", visible=True)
        expected_menu_label = "标题与字幕" if is_zh else "Titles & Subtitles"
        assert dom.text_of(automation, "[data-testid=node-context-overlay-text]") == expected_menu_label
        rd.click_selector(automation, "[data-testid=node-context-overlay-text]")
        _wait_overlay_modal_ready(automation, f"{locale_tag} narrow overlay modal")
        _assert_overlay_modal_layout(
            automation,
            f"{locale_tag} 860x560 overlay modal",
            check_no_cjk=not is_zh,
        )
        ctx.capture_scene(automation, f"video-editing-14-overlay-text-narrow-{locale_tag}.png")
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=video-overlay-text-modal]", f"{locale_tag} narrow overlay modal closed", absent=True)


def run_video_overlay_text_flow(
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
    _run_video_overlay_viewer_entry_flow(automation, rd, project_id, mv_video_id)
    _run_video_overlay_short_e2e_flow(
        automation, ctx, rd, project_id, db_path, media_root, temp_path, move_target_id,
    )
    _run_video_overlay_stress_cancel_flow(
        automation, ctx, rd, project_id, db_path, stress_video_id,
    )
