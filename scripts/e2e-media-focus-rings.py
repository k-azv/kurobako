#!/usr/bin/env python3
"""隔离无头桌面中验证键盘 Tab 驱动的媒体双层焦点环与不裁切行为"""

import base64
import importlib.util
import io
import json
import math
import os
import platform
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import wave
import zlib
from pathlib import Path

import e2e_harness as harness

ROOT = Path(__file__).resolve().parent.parent
OUTPUT_DIR = None
SCREENSHOTS = []
COMMAND_LOG = None
REMOTE = None
ENV = None


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ticket10 = load_module("focus_ticket10", "e2e-ticket10.py")
ui = ticket10.ui
previous = ui.previous
FakeProvider = ticket10.FakeProvider


def make_png(width, height, color):
    return previous.make_png(width, height, color)


def make_video(path):
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=white:size=320x180:rate=10",
            "-t",
            "1.2",
            "-c:v",
            "libvpx-vp9",
            "-pix_fmt",
            "yuv420p",
            str(path),
        ],
        check=True,
        capture_output=True,
    )


def prepare_environment(temp_path, env):
    global ENV
    ENV = env
    for gtk in ("gtk-3.0", "gtk-4.0"):
        settings = Path(env["XDG_CONFIG_HOME"]) / gtk / "settings.ini"
        settings.parent.mkdir(parents=True, exist_ok=True)
        settings.write_text("[Settings]\ngtk-enable-animations=false\n")
    env["GSETTINGS_BACKEND"] = "keyfile"
    env["GIO_USE_VFS"] = "local"
    subprocess.run(
        ["gsettings", "set", "org.gnome.desktop.interface", "enable-animations", "false"],
        env=env,
        check=True,
    )


def log_command(automation, label, script):
    with COMMAND_LOG.open("a") as log:
        log.write(f"## {label}\n{script}\n")
    return automation.eval(script)


def start_remote_desktop(env):
    import dbus

    name = "org.gnome.Mutter.RemoteDesktop"
    subprocess.run(
        ["gdbus", "wait", "--session", "--timeout", "10", name],
        env=env,
        check=True,
    )
    bus = dbus.bus.BusConnection(env["DBUS_SESSION_BUS_ADDRESS"])
    remote = dbus.Interface(
        bus.get_object(name, "/org/gnome/Mutter/RemoteDesktop"), name
    )
    session = dbus.Interface(
        bus.get_object(name, remote.CreateSession(timeout=5)),
        name + ".Session",
    )
    session.Start(timeout=5)
    return bus, session


def stop_remote_desktop():
    global REMOTE
    if REMOTE is None:
        return
    bus, session = REMOTE
    REMOTE = None
    try:
        session.Stop(timeout=5)
    except Exception:
        pass
    bus.close()


def press_key(session, keycode, shift=False):
    import dbus

    if shift:
        session.NotifyKeyboardKeycode(dbus.UInt32(42), True, timeout=5)
    session.NotifyKeyboardKeycode(dbus.UInt32(keycode), True, timeout=5)
    time.sleep(0.04)
    session.NotifyKeyboardKeycode(dbus.UInt32(keycode), False, timeout=5)
    if shift:
        session.NotifyKeyboardKeycode(dbus.UInt32(42), False, timeout=5)


def press_tab(session, shift=False):
    press_key(session, 15, shift)


def install_focus_probe(automation):
    log_command(
        automation,
        "install trusted focus probe",
        """
        window.__focusProbeLog = [];
        for (const type of ['keydown', 'keyup', 'keypress']) {
          window.addEventListener(type, (event) => {
            window.__focusProbeLog.push({
              type,
              key: event.key,
              code: event.code,
              keyCode: event.keyCode,
              trusted: event.isTrusted,
              shift: event.shiftKey,
            });
          }, true);
        }
        window.addEventListener('focusin', (event) => {
          const target = event.target;
          window.__focusProbeLog.push({
            type: 'focusin',
            trusted: event.isTrusted,
            probe: target instanceof Element ? target.dataset.focusProbe ?? null : null,
          });
        }, true);
        return true;
        """,
    )


def focus_target(automation, selector):
    return log_command(
        automation,
        f"focus {selector}",
        f"""
        document.querySelectorAll('[data-focus-probe]').forEach(
          (element) => element.removeAttribute('data-focus-probe')
        );
        const target = document.querySelector({json.dumps(selector)});
        if (!target) throw new Error('missing focus target ' + {json.dumps(selector)});
        target.setAttribute('data-focus-probe', 'target');
        target.scrollIntoView({{block: 'nearest', inline: 'nearest'}});
        target.focus({{preventScroll: true}});
        window.__focusProbeLog.length = 0;
        return {{
          focusVisible: target.matches(':focus-visible'),
          connected: target.isConnected,
        }};
        """,
    )


def active_probe(automation):
    return automation.eval(
        """
        const active = document.activeElement;
        return {
          probe: active instanceof Element ? active.dataset.focusProbe ?? null : null,
          tag: active?.tagName ?? null,
          className: active?.className?.toString?.() ?? '',
          focusVisible: active instanceof Element && active.matches(':focus-visible'),
          hasFocus: document.hasFocus(),
          log: window.__focusProbeLog ?? [],
        }
        """
    )


def tab_roundtrip(automation, session, selector, label):
    if not automation.eval("return document.hasFocus()"):
        press_tab(session)
        time.sleep(0.2)
    focused = focus_target(automation, selector)
    assert focused["connected"], (label, focused)
    press_tab(session)
    time.sleep(0.16)
    after_tab = active_probe(automation)
    assert after_tab["probe"] != "target", (label, after_tab)
    press_tab(session, shift=True)
    time.sleep(0.16)
    after_return = active_probe(automation)
    assert after_return["probe"] == "target", (label, after_tab, after_return)
    assert after_return["focusVisible"], (label, after_return)
    keydowns = [
        entry
        for entry in after_return["log"]
        if entry["type"] == "keydown" and entry.get("code") == "Tab"
    ]
    assert len(keydowns) >= 2, (label, after_return)
    assert all(entry["trusted"] for entry in keydowns), (label, keydowns)
    return after_return


def computed_style(automation, selector, pseudo=None):
    pseudo_arg = json.dumps(pseudo) if pseudo else "null"
    return automation.eval(
        f"""
        const target = document.querySelector({json.dumps(selector)});
        if (!target) throw new Error('missing style target ' + {json.dumps(selector)});
        const style = getComputedStyle(target, {pseudo_arg});
        return {{
          outlineColor: style.outlineColor,
          outlineWidth: style.outlineWidth,
          outlineStyle: style.outlineStyle,
          outlineOffset: style.outlineOffset,
          boxShadow: style.boxShadow,
          opacity: style.opacity,
          color: style.color,
          fontSizes: [...document.querySelectorAll('body *')]
            .filter((element) => parseFloat(getComputedStyle(element).fontSize) < 11)
            .slice(0, 5)
            .map((element) => ({{ tag: element.tagName, className: element.className?.toString?.() ?? '', size: getComputedStyle(element).fontSize }})),
        }}
        """
    )


def alpha_of(value):
    match = re.search(r"rgba?\(([^)]+)\)", value)
    if not match:
        return None
    parts = [part.strip() for part in match.group(1).split(",")]
    if len(parts) < 4:
        return 1.0
    return float(parts[3])


def assert_ring(style, label, *, inset=False, alpha=0.92, allow_inset_rim=False):
    assert style["outlineStyle"] == "solid", (label, style)
    assert style["outlineWidth"] == "2px", (label, style)
    assert "244, 246, 250" in style["outlineColor"], (label, style)
    ring_alpha = alpha_of(style["outlineColor"])
    assert ring_alpha is not None and abs(ring_alpha - alpha) < 0.02, (label, style)
    assert "8, 9, 12" in style["boxShadow"], (label, style)
    if inset:
        assert "inset" in style["boxShadow"], (label, style)
        assert style["outlineOffset"] == "-4px", (label, style)
    else:
        if not allow_inset_rim:
            assert "inset" not in style["boxShadow"], (label, style)
        assert style["outlineOffset"] == "2px", (label, style)


def assert_global_ring(style, label):
    assert style["outlineStyle"] == "solid", (label, style)
    assert style["outlineWidth"] == "2px", (label, style)
    assert "244, 246, 250" in style["outlineColor"], (label, style)
    ring_alpha = alpha_of(style["outlineColor"])
    assert ring_alpha is not None and abs(ring_alpha - 0.56) < 0.02, (label, style)
    assert style["boxShadow"] == "none", (label, style)


def screenshot(automation, window, name):
    path = OUTPUT_DIR / name
    harness.capture_window(automation, window, path)
    SCREENSHOTS.append(path)
    return path


def sample_stage_edge(automation, window, name, *, bright):
    stage = automation.eval(
        """
        const rect = document.querySelector('[data-testid=media-viewer-stage]')
          .getBoundingClientRect();
        return {
          left: rect.left, top: rect.top, width: rect.width, height: rect.height,
          innerWidth: window.innerWidth, innerHeight: window.innerHeight,
          dpr: window.devicePixelRatio,
        }
        """
    )
    path = screenshot(automation, window, name)
    from PIL import Image

    image = Image.open(path).convert("RGB")
    width, height = image.size
    scale_x = width / stage["innerWidth"]
    scale_y = height / stage["innerHeight"]
    x = int((stage["left"] + stage["width"] / 2) * scale_x)
    y0 = int(stage["top"] * scale_y)
    pixels = {
        "backdrop": image.getpixel((x, y0 + 1)),
        "ring": image.getpixel((x, y0 + 3)),
        "media": image.getpixel((x, y0 + 12)),
        "below": image.getpixel((x, int((stage["top"] + stage["height"] + 4) * scale_y))),
    }
    luminance = {
        key: 0.2126 * value[0] + 0.7152 * value[1] + 0.0722 * value[2]
        for key, value in pixels.items()
    }
    if bright:
        assert luminance["media"] > 200, (name, pixels, luminance)
        assert luminance["backdrop"] < 80, (name, pixels, luminance)
    else:
        assert luminance["media"] < 80, (name, pixels, luminance)
    assert luminance["ring"] > 200, (name, pixels, luminance)
    below = pixels["below"]
    assert not (below[2] > 120 and below[2] > below[0] + 40), (
        name,
        "native blue focus ring leaked below the stage",
        pixels,
    )
    return {"pixels": pixels, "luminance": luminance, "screenshot": str(path)}


def click(automation, selector, label):
    log_command(
        automation,
        label,
        f"""
        const target = document.querySelector({json.dumps(selector)});
        if (!target) throw new Error('missing click target ' + {json.dumps(selector)});
        target.click();
        return true;
        """,
    )


def wait_for(automation, script, label):
    harness.wait_for(automation, script, label)


def node_ids(automation):
    return ui.node_ids(automation)


def open_viewer(automation, node_id):
    automation.eval(
        f"""
        const node = document.querySelector('[data-id="{node_id}"] .node-main-card');
        if (!node) throw new Error('missing viewer node');
        const bounds = node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('dblclick', {{
          bubbles: true, cancelable: true, view: window, detail: 2,
          clientX: bounds.left + bounds.width / 2,
          clientY: bounds.top + bounds.height / 2,
        }}));
        return true;
        """
    )
    wait_for(
        automation,
        "return !!document.querySelector('[aria-label=媒体查看器]')",
        "media viewer",
    )


def create_nodes(automation, provider_id, media_paths):
    bright_id = ui.add_node_at(automation, "image", 120, 150)
    dark_id = ui.add_node_at(automation, "image", 430, 150)
    video_id = ui.add_node_at(automation, "video", 740, 150)
    audio_id = ui.add_node_at(automation, "audio", 120, 470)
    version_image_id = ui.add_node_at(automation, "image", 740, 470)

    ui.import_node_media(automation, bright_id, media_paths["bright"])
    ui.import_node_media(automation, dark_id, media_paths["dark"])
    ui.import_node_media(automation, video_id, media_paths["video"])

    wait_for(
        automation,
        f"""
        const node = document.querySelector('[data-id="{video_id}"] video');
        return !!node && node.readyState >= 1;
        """,
        "video metadata",
    )

    ui.open_config(automation, audio_id)
    ui.choose_model(automation, provider_id, "speech-2.8-turbo")
    ui.set_prompt(automation, "焦点环音频一")
    ui.wait_draft(
        automation,
        audio_id,
        lambda value: "value['prompt']=='焦点环音频一'",
        "audio prompt one",
    )
    audio_versions = ticket10.generate_version(automation, audio_id, 1, "audio one")
    ui.set_prompt(automation, "焦点环音频二")
    ui.wait_draft(
        automation,
        audio_id,
        lambda value: "value['prompt']=='焦点环音频二'",
        "audio prompt two",
    )
    audio_versions = ticket10.generate_version(automation, audio_id, 2, "audio two")
    ui.close_config(automation)

    ui.open_config(automation, version_image_id)
    ui.choose_model(automation, provider_id, "image-01")
    ui.set_prompt(automation, "焦点环图片一")
    ui.wait_draft(
        automation,
        version_image_id,
        lambda value: "value['prompt']=='焦点环图片一'",
        "image prompt one",
    )
    ticket10.generate_version(automation, version_image_id, 1, "image one")
    ui.set_prompt(automation, "焦点环图片二")
    ui.wait_draft(
        automation,
        version_image_id,
        lambda value: "value['prompt']=='焦点环图片二'",
        "image prompt two",
    )
    image_versions = ticket10.generate_version(automation, version_image_id, 2, "image two")
    ui.close_config(automation)
    return {
        "bright": bright_id,
        "dark": dark_id,
        "video": video_id,
        "audio": audio_id,
        "version_image": version_image_id,
        "audio_versions": audio_versions,
        "image_versions": image_versions,
    }


def run_flow(automation, window, _pid, _screenshot):
    global REMOTE
    project_id = harness.create_project(automation, "焦点环验收")
    provider_id = ui.ensure_minimax_provider(automation)
    click(automation, "[data-testid=zoom-fit]", "zoom fit nodes")

    media_dir = OUTPUT_DIR / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    paths = {
        "bright": media_dir / "bright.png",
        "dark": media_dir / "dark.png",
        "video": media_dir / "bright.webm",
    }
    paths["bright"].write_bytes(make_png(820, 440, (250, 250, 250)))
    paths["dark"].write_bytes(make_png(820, 440, (8, 9, 12)))
    make_video(paths["video"])

    nodes = create_nodes(automation, provider_id, paths)
    REMOTE = start_remote_desktop(ENV)
    install_focus_probe(automation)

    results = {}

    # 全局暗底焦点环
    tab_roundtrip(automation, REMOTE[1], "[data-testid=zoom-fit]", "global dark focus")
    results["global"] = computed_style(automation, "[data-testid=zoom-fit]")
    assert_global_ring(results["global"], "global focus")

    # 画布音频/视频播放键与进度条
    audio_play = f"[data-testid=audio-play-{nodes['audio']}]"
    tab_roundtrip(automation, REMOTE[1], audio_play, "canvas audio play")
    results["canvas_audio_play"] = computed_style(automation, audio_play)
    assert_ring(results["canvas_audio_play"], "canvas audio play")
    screenshot(automation, window, "canvas-audio-play-focus.png")

    click(automation, audio_play, "play canvas audio")
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=audio-scrubber-{nodes['audio']}]') && "
        f"getComputedStyle(document.querySelector('[data-testid=audio-scrubber-{nodes['audio']}]'))"
        ".display !== 'none'",
        "audio scrubber visible",
    )
    audio_scrubber = f"[data-testid=audio-scrubber-{nodes['audio']}] [role=slider]"
    tab_roundtrip(automation, REMOTE[1], audio_scrubber, "canvas audio scrubber")
    results["canvas_audio_scrubber"] = computed_style(automation, audio_scrubber)
    assert_ring(results["canvas_audio_scrubber"], "canvas audio scrubber")

    video_play = f"[data-testid=video-play-{nodes['video']}]"
    tab_roundtrip(automation, REMOTE[1], video_play, "canvas video play")
    results["canvas_video_play"] = computed_style(automation, video_play)
    assert_ring(results["canvas_video_play"], "canvas video play", allow_inset_rim=True)

    click(automation, video_play, "play canvas video")
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=video-scrubber-{nodes['video']}]')",
        "video scrubber visible",
    )
    video_scrubber = f"[data-testid=video-scrubber-{nodes['video']}] [role=slider]"
    tab_roundtrip(automation, REMOTE[1], video_scrubber, "canvas video scrubber")
    results["canvas_video_scrubber"] = computed_style(automation, video_scrubber)
    assert_ring(results["canvas_video_scrubber"], "canvas video scrubber")
    click(automation, video_play, "pause canvas video")

    # 亮帧与暗帧查看器舞台
    for key, bright in (("bright", True), ("dark", False)):
        open_viewer(automation, nodes[key])
        wait_for(
            automation,
            "const image = document.querySelector('.media-viewer-stage img');"
            "return !!image && image.complete && image.naturalWidth > 0;",
            f"{key} viewer image",
        )
        tab_roundtrip(automation, REMOTE[1], "[data-testid=media-viewer-stage]", f"{key} stage")
        stage_style = computed_style(automation, "[data-testid=media-viewer-stage]", "::after")
        stage_element = computed_style(automation, "[data-testid=media-viewer-stage]")
        assert stage_element["outlineStyle"] == "none", (key, stage_element)
        assert stage_style["opacity"] == "1", (key, stage_style)
        assert "8, 9, 12" in stage_style["boxShadow"], (key, stage_style)
        assert "244, 246, 250" in stage_style["boxShadow"], (key, stage_style)
        results[f"{key}_stage"] = stage_style
        results[f"{key}_pixels"] = sample_stage_edge(
            automation,
            window,
            f"{key}-stage-focus.png",
            bright=bright,
        )
        export_tool = ".viewer-stage-tools button[aria-label=另存为]"
        tab_roundtrip(automation, REMOTE[1], export_tool, f"{key} stage export tool")
        results[f"{key}_stage_export"] = computed_style(automation, export_tool)
        assert_ring(results[f"{key}_stage_export"], f"{key} stage export tool")
        screenshot(automation, window, f"{key}-stage-tool-focus.png")
        ticket10.close_viewer(automation)

    # 查看器视频播放键、进度条与音量滑轨
    open_viewer(automation, nodes["video"])
    viewer_play = "[data-testid=viewer-video-play]"
    tab_roundtrip(automation, REMOTE[1], viewer_play, "viewer video play")
    results["viewer_video_play"] = computed_style(automation, viewer_play)
    assert_ring(results["viewer_video_play"], "viewer video play")
    screenshot(automation, window, "viewer-video-play-focus.png")

    viewer_scrubber = "[data-testid=viewer-video-scrubber] [role=slider]"
    tab_roundtrip(automation, REMOTE[1], viewer_scrubber, "viewer video scrubber")
    results["viewer_video_scrubber"] = computed_style(automation, viewer_scrubber)
    assert_ring(results["viewer_video_scrubber"], "viewer video scrubber")

    focus_target(automation, "[data-testid=viewer-volume-mute]")
    press_tab(REMOTE[1])
    time.sleep(0.18)
    thumb = active_probe(automation)
    in_thumb = automation.eval(
        "return Boolean(document.activeElement?.closest('.volume-thumb')) && "
        "document.activeElement.matches(':focus-visible')"
    )
    assert thumb["focusVisible"] and in_thumb, thumb
    results["viewer_volume_track"] = computed_style(
        automation,
        ".media-viewer-stage .volume-track",
    )
    assert_ring(results["viewer_volume_track"], "viewer volume track")
    screenshot(automation, window, "viewer-volume-focus.png")
    ticket10.close_viewer(automation)

    # 生成媒体查看器右上的生成信息与另存为叠层工具键
    open_viewer(automation, nodes["version_image"])
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-toggle]')",
        "version image metadata tool",
    )
    for tool, label in (
        ("[data-testid=viewer-metadata-toggle]", "viewer stage metadata tool"),
        (".viewer-stage-tools button[aria-label=另存为]", "viewer stage export tool"),
    ):
        tab_roundtrip(automation, REMOTE[1], tool, label)
        results[label.replace(" ", "_")] = computed_style(automation, tool)
        assert_ring(results[label.replace(" ", "_")], label)
    screenshot(automation, window, "viewer-stage-tools-focus.png")
    ticket10.close_viewer(automation)

    # 图片版本叠片：缩略图、删除与应用键（内置双层，不裁切）
    version_image = nodes["version_image"]
    click(
        automation,
        f"[data-testid=version-trigger-{version_image}]",
        "open image version strip",
    )
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=version-strip-{version_image}]')",
        "image version strip",
    )
    version_one = nodes["image_versions"][0]
    thumbnail = f'[data-version-id="{version_one["id"]}"]'
    tab_roundtrip(
        automation,
        REMOTE[1],
        f"{thumbnail} .version-thumbnail-select",
        "version thumbnail",
    )
    pseudo = computed_style(automation, thumbnail, "::before")
    assert "8, 9, 12" in pseudo["boxShadow"], pseudo
    assert "244, 246, 250" in pseudo["boxShadow"], pseudo
    results["version_thumbnail"] = pseudo

    delete_selector = f"[data-testid=version-delete-{version_one['id']}]"
    tab_roundtrip(automation, REMOTE[1], delete_selector, "version delete")
    results["version_delete"] = computed_style(automation, delete_selector)
    assert_ring(results["version_delete"], "version delete", inset=True)
    clipping = automation.eval(
        f"""
        const button = document.querySelector({json.dumps(delete_selector)});
        const frame = button.closest('.version-thumbnail');
        const b = button.getBoundingClientRect();
        const f = frame.getBoundingClientRect();
        return {{
          left: b.left - f.left, top: b.top - f.top,
          right: f.right - b.right, bottom: f.bottom - b.bottom,
        }}
        """
    )
    assert all(value >= 0 for value in clipping.values()), clipping
    results["version_delete_clearance"] = clipping
    screenshot(automation, window, "version-delete-focus.png")

    apply_selector = f"[data-testid=version-apply-{version_one['id']}]"
    tab_roundtrip(automation, REMOTE[1], apply_selector, "version apply")
    results["version_apply"] = computed_style(automation, apply_selector)
    assert_ring(results["version_apply"], "version apply", inset=True)

    # 音频版本抽屉：试听与操作键
    audio = nodes["audio"]
    click(
        automation,
        f"[data-testid=version-trigger-{audio}]",
        "open audio version drawer",
    )
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=audio-version-drawer-{audio}]')",
        "audio version drawer",
    )
    audio_version = nodes["audio_versions"][0]
    audio_track = f'[data-version-id="{audio_version["id"]}"]'
    tab_roundtrip(automation, REMOTE[1], audio_track, "audio version track")
    results["audio_version_track"] = computed_style(automation, audio_track)
    assert_ring(results["audio_version_track"], "audio version track")

    audio_play_key = f"[data-testid=version-audio-play-{audio_version['id']}]"
    tab_roundtrip(automation, REMOTE[1], audio_play_key, "audio version play")
    results["audio_version_play"] = computed_style(automation, audio_play_key)
    assert_ring(results["audio_version_play"], "audio version play")

    audio_apply_key = f"[data-testid=version-apply-{audio_version['id']}]"
    tab_roundtrip(automation, REMOTE[1], audio_apply_key, "audio version apply")
    results["audio_version_apply"] = computed_style(automation, audio_apply_key)
    assert_ring(results["audio_version_apply"], "audio version apply")

    audio_delete_key = f"[data-testid=version-delete-{audio_version['id']}]"
    tab_roundtrip(automation, REMOTE[1], audio_delete_key, "audio version delete")
    results["audio_version_delete"] = computed_style(automation, audio_delete_key)
    assert_ring(results["audio_version_delete"], "audio version delete")
    screenshot(automation, window, "audio-version-focus.png")

    # 全应用字号下限与焦点环令牌实测
    font_probe = automation.eval(
        """
        const offenders = [...document.querySelectorAll('body *')]
          .filter((element) => parseFloat(getComputedStyle(element).fontSize) < 11)
          .map((element) => ({
            tag: element.tagName,
            className: element.className?.toString?.() ?? '',
            size: getComputedStyle(element).fontSize,
          }));
        return { offenders, total: offenders.length };
        """
    )
    assert font_probe["total"] == 0, font_probe

    OUTPUT_DIR.joinpath("focus-results.json").write_text(
        json.dumps(results, ensure_ascii=False, indent=2)
    )
    print(f"focus results: {OUTPUT_DIR / 'focus-results.json'}")

    close_config = automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    )
    if close_config:
        harness.close_config(automation)
    automation.menu("文件", "退出 Kurobako")
    return project_id, "焦点环验收", None


def verify_restart(_automation, _project_id, _name, _state):
    return None


def main():
    global OUTPUT_DIR, COMMAND_LOG
    parser = __import__("argparse").ArgumentParser()
    parser.add_argument("app", nargs="?")
    parser.add_argument("--screenshot", default=None)
    args = parser.parse_args()
    OUTPUT_DIR = Path(tempfile.mkdtemp(prefix="kurobako-focus-rings-e2e-", dir="/tmp"))
    COMMAND_LOG = OUTPUT_DIR / "commands.log"

    fake = FakeProvider()
    thread = threading.Thread(target=fake.serve_forever, daemon=True)
    thread.start()
    try:
        with harness.short_temp_dir("kb-focus-") as temp:
            temp_path = Path(temp)
            if args.app:
                app = Path(args.app).resolve()
            else:
                output = temp_path / "build"
                subprocess.run(
                    [
                        str(ROOT / "node_modules/.bin/mygo"),
                        "build",
                        "-debug",
                        "-skip-installer",
                        "-o",
                        str(output),
                    ],
                    cwd=ROOT,
                    env={**os.environ, "CGO_ENABLED": "0"},
                    check=True,
                )
                arch = {"x86_64": "amd64", "aarch64": "arm64"}[platform.machine()]
                app = output / f"linux-{arch}" / "kurobako"

            socket_path = str(temp_path / "automation.sock")
            harness.require_short_unix_socket(socket_path)
            config_home = temp_path / "config"
            config_home.mkdir()
            data_home = temp_path / "data"
            data_home.mkdir()
            env = os.environ.copy()
            env.update(
                {
                    "MYGO_AUTOMATION": socket_path,
                    "XDG_CONFIG_HOME": str(config_home),
                    "XDG_DATA_HOME": str(data_home),
                    "KUROBAKO_LOOPBACK_ONLY": "1",
                    "KUROBAKO_E2E_DRIVER": "loopback",
                    "KUROBAKO_E2E_PROVIDER_URL": fake.base_url,
                }
            )
            prepare_environment(temp_path, env)
            with harness.isolated_session_bus(temp_path, env):
                with harness.status_notifier_watcher(temp_path, env):
                    with harness.isolated_display(temp_path, env, False):
                        harness.launch_and_run(
                            app,
                            env,
                            socket_path,
                            temp_path / "first.log",
                            lambda automation, window, pid: run_flow(
                                automation,
                                window,
                                pid,
                                args.screenshot,
                            ),
                        )
    finally:
        stop_remote_desktop()
        fake.shutdown()
        fake.server_close()
        thread.join(timeout=2)

    for path in SCREENSHOTS:
        print(f"screenshot: {path.resolve()}")
    print(f"command log: {COMMAND_LOG.resolve()}")
    print(f"artifacts: {OUTPUT_DIR.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
