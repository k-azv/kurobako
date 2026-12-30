"""视频叠加标题与字幕代表性 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any, Callable

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean
from e2e.media_editor_helpers import (
    assert_no_overlap_with,
    canvas_entries_by_id,
    list_project_tasks,
    lookup_asset_disk_path,
    open_task_list,
)
from e2e.media_fixtures import decode_png_rgba, sha256_hex
from e2e.remote_desktop import KEY_RIGHT, RemoteDesktopSession

TEXT_ARCHIVE_RE = re.compile(r"-text\.mp4$")

# 28 字无空格中文长句：640x360、8% 字号（~28.8px）、6% 安全边距（可用宽 ~563px ≈ 19.5 字/行），两引擎均稳落 2 行均衡折行
LONG_NO_SPACE_TITLE = "这是一段完全没有空格的中文长句用来测试均衡折行与安全边距"
SHORT_BG_HEX = "0x101c30"


def _make_solid_mp4(
    path: Path,
    *,
    width: int = 640,
    height: int = 360,
    fps: int = 10,
    duration_s: float = 3.0,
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
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", f"{label} modal open", visible=True)
    dom.wait_selector(
        automation,
        '[data-testid=video-editor-tool-text][aria-selected="true"]',
        f"{label} text tool selected",
        visible=True,
    )
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-overlay-video]');"
        "const r=document.querySelector('[data-testid=video-overlay-rect]')?.getBoundingClientRect();"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0&&r&&r.width>10&&r.height>10);",
        f"{label} video metadata and overlay rect ready",
        timeout=15.0,
    )
    catalog = dom.mygo_call(automation, "Tasks.ListOverlayFonts")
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


def _set_font_size_via_keyboard(
    automation: Automation, rd: RemoteDesktopSession, target_pct: int
) -> None:
    cur = int(
        automation.eval(
            "return parseInt(document.querySelector('[data-testid=video-overlay-font-size-input]')?.value??'0', 10);"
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
        f"return document.querySelector('[data-testid=video-overlay-font-size-input]')?.value?.trim()==='{target_pct}';",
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


def run_video_overlay_text_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
) -> None:
    """代表性闭环：无空格中文长句均衡折行（2 行）前端预览 vs 烧录 MP4 帧坐标与换行行数对照"""
    src_path = temp_path / "overlay-source.mp4"
    _make_solid_mp4(src_path, width=640, height=360, fps=10, duration_s=3.0, with_audio=True)

    source_video_id = dom.add_node_at(automation, "video", 200, 1120)
    source_asset_id = dom.import_node_media(automation, source_video_id, src_path)
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before overlay text flow")
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{source_video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "overlay source video ready",
    )

    source_before = dom.get_node(automation, source_video_id)
    source_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, source_asset_id))
    before_map = canvas_entries_by_id(automation, project_id)
    before_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )

    dom.click_node_action_edit(automation, source_video_id, "overlay-text", rd=rd)
    catalog = _wait_overlay_modal_ready(automation, "overlay wrap modal")
    default_family = str(catalog["default_family"])

    dom.set_input(automation, "video-overlay-text-input", LONG_NO_SPACE_TITLE)
    dom.set_input(automation, "video-overlay-start-input", "00:00.500")
    dom.set_input(automation, "video-overlay-end-input", "00:02.500")
    rd.click_selector(automation, "[data-testid=video-overlay-pos-top_center]")
    _set_font_size_via_keyboard(automation, rd, 8)
    rd.click_selector(automation, "[data-testid=video-overlay-weight-bold]")
    rd.click_selector(automation, "[data-testid=video-overlay-color-amber]")

    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-overlay-confirm]')?.disabled;",
        "overlay confirm button enabled",
    )

    _seek_modal_playhead(automation, 1.5)
    preview_wrap_snap = _sample_preview_items(automation)
    assert len(preview_wrap_snap["items"]) == 1 and preview_wrap_snap["items"][0]["index"] == 0, preview_wrap_snap
    preview_wrap = preview_wrap_snap["items"][0]
    assert_layout_clean(automation, "zh 1280x860 overlay modal (wrap frame)")
    ctx.capture_scene(automation, "video-editing-11-overlay-text-modal.png")

    rd.click_selector(automation, "[data-testid=video-overlay-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "overlay modal closed", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "overlay queued notice shown", visible=True)

    job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "video_overlay_text"
                and j.get("source_node_id") == source_video_id
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        "video_overlay_text job succeeded",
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

    after_map = canvas_entries_by_id(automation, project_id)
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
    assert_no_overlap_with(out_entry, list(after_map.values()), "overlay video node overlap")

    source_after = dom.get_node(automation, source_video_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, source_asset_id)) == source_sha

    info = _verify_overlay_derivation_db(
        db_path,
        media_root,
        output_node_id,
        expected_source_node_id=source_video_id,
        expected_source_asset_id=source_asset_id,
        expected_item_count=1,
        expected_font_family=default_family,
        expected_preview_text=LONG_NO_SPACE_TITLE,
    )

    probe = _probe_mp4_info(info["disk_path"])
    streams = probe.get("streams", [])
    v_streams = [s for s in streams if s.get("codec_type") == "video"]
    a_streams = [s for s in streams if s.get("codec_type") == "audio"]
    assert len(v_streams) == 1 and len(a_streams) == 1, probe
    assert v_streams[0]["width"] == 640 and v_streams[0]["height"] == 360, v_streams[0]
    dur_s = float(probe["format"]["duration"])
    assert abs(dur_s - 3.0) <= 0.25, dur_s

    w_w, h_w, rgba_w = _decode_mp4_frame_rgba(info["disk_path"], 1.5)
    assert (w_w, h_w) == (640, 360)
    burned_wrap = _measure_burned_ink(w_w, h_w, rgba_w, _match_amber)
    _assert_preview_vs_burned("t=1.5s wrap", preview_wrap, burned_wrap, expected_lines=2)

    open_task_list(automation, rd)
    card_sel = f'[data-testid="task-item-{job_id}"]'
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
