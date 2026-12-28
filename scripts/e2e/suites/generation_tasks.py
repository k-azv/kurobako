"""域 6 桌面 E2E：生产装配全链路（MiniMax 全模态媒体 + 4 协议 textStream）、任务锁定、退出确认与双进程重启恢复"""

from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import time
from typing import Any

from e2e import db, providers as provider_lib

from e2e.dom import (
    add_node_at,
    canvas_key,
    choose_model,
    click,
    click_text,
    close_config,
    close_viewer,
    connect_nodes,
    context_menu,
    create_project,
    double_click,
    config_prompt_text,
    drag_node,
    exists,
    flush_pending,
    get_config,
    get_node,
    import_node_media,
    install_native_responses,
    mygo_call,
    node_context,
    open_config as _raw_open_config,
    open_project,
    open_text_editor,
    pan_canvas,
    press_key,
    rect_of,
    replace_editor_text,
    select_option,
    set_input,
    set_prompt,
    wait_config_idle,
    wait_config,
    wait_node_lock,
    wait_selector,
    wait_task,
)
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    make_app_env,
    start_app,
    wait_for,
    wait_until,
)
from e2e.media_fixtures import wait_export_bytes, write_png


# --- 本地辅助原语 ---

def _dom_click(automation: Automation, selector: str) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});"
        f"if(!el)throw new Error('missing '+{json.dumps(selector)});el.click();return true;"
    )


def _node_versions(automation: Automation, node_id: str) -> list[dict[str, Any]]:
    return mygo_call(automation, "Nodes.ListNodeVersions", node_id)


def _asset_metadata(automation: Automation, asset_id: str) -> dict[str, Any] | None:
    return mygo_call(automation, "Assets.GetAssetMetadata", asset_id)


def _upload_for_uri(fake: FakeProviderServer, uri: str) -> dict[str, Any]:
    assert uri.startswith("mm_file://"), uri
    fid = int(uri[len("mm_file://") :])
    with fake.lock:
        for item in fake.uploads:
            if item["file_id"] == fid:
                return item
    raise AssertionError(f"missing upload {fid}")


def _set_prompt_and_wait(automation: Automation, node_id: str, prompt: str) -> None:
    set_prompt(automation, prompt)
    wait_config(automation, node_id, lambda d: config_prompt_text(d) == prompt, f"config prompt {prompt}")
    flush_pending(automation)


def _open_video_params(automation: Automation) -> None:
    if not exists(automation, "[data-testid=configuration-parameter-popover]"):
        click(automation, "[data-testid=configuration-parameters-trigger]")
        wait_selector(automation, "[data-testid=configuration-parameter-popover]", "video params popover")


def _select_video_params(automation: Automation, pairs: list[tuple[str, str]]) -> None:
    _open_video_params(automation)
    for label, value in pairs:
        select_option(automation, f"[aria-label={label}]", value)
    if exists(automation, "[data-testid=configuration-parameter-popover]"):
        click(automation, "[data-testid=configuration-parameters-trigger]")
        wait_selector(automation, "[data-testid=configuration-parameter-popover]", "video params popover close", absent=True)


def _submit_task(automation: Automation, project_id: str, node_id: str, label: str) -> dict[str, Any]:
    wait_config_idle(automation)
    wait_for(automation, "const b=document.querySelector('[aria-label=生成]');return Boolean(b)&&!b.disabled;", f"generate button ready {label}")
    before = {t["id"] for t in mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]}
    click(automation, "[aria-label=生成]")
    return wait_until(
        lambda: next((t for t in mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] if t["node_id"] == node_id and t["id"] not in before), None),
        f"submit task {label}",
        timeout=20.0,
    )


def _wait_task_id(automation: Automation, task_id: str, predicate: Any, label: str, *, timeout: float = 60.0) -> dict[str, Any]:
    def check() -> dict[str, Any] | None:
        t = mygo_call(automation, "Generation.GetTask", task_id)
        return t if predicate(t) else None

    return wait_until(check, label, timeout=timeout)


def _generate_version(automation: Automation, node_id: str, expected_count: int, label: str) -> list[dict[str, Any]]:
    wait_config_idle(automation)
    wait_for(automation, "const b=document.querySelector('[aria-label=生成]');return Boolean(b)&&!b.disabled;", f"generate button ready {label}")
    click(automation, "[aria-label=生成]")

    def check() -> list[dict[str, Any]] | None:
        node = get_node(automation, node_id)
        versions = _node_versions(automation, node_id)
        if node["version_count"] == expected_count and len(versions) == expected_count and node["current_asset_id"] and node["selected_version_id"] == versions[-1]["id"]:
            return versions
        return None

    versions = wait_until(check, f"generate {label}", timeout=60.0)
    wait_node_lock(automation, node_id, locked=False, timeout=45.0)
    return versions


def _switch_version(automation: Automation, node_id: str, version: dict[str, Any], *, audio: bool = False) -> None:
    if audio:
        if not exists(automation, f"[data-testid=audio-version-drawer-{node_id}]"):
            click(automation, f"[data-testid=version-trigger-{node_id}]")
            wait_selector(automation, f"[data-testid=audio-version-drawer-{node_id}]", "audio drawer")
        if get_node(automation, node_id)["selected_version_id"] == version["id"]:
            return
        click(automation, f'.audio-version-track[data-version-id="{version["id"]}"]')
    else:
        if not exists(automation, f"[data-testid=version-strip-{node_id}]"):
            click(automation, f"[data-testid=version-trigger-{node_id}]")
            wait_selector(automation, f"[data-testid=version-strip-{node_id}]", "version strip")
        click(automation, f'[data-version-id="{version["id"]}"] .version-thumbnail-select')
    wait_selector(automation, "[data-testid=version-switch-confirm]", "switch dialog")
    click(automation, "[data-testid=version-switch-confirm]")
    wait_until(
        lambda: (n := get_node(automation, node_id))["selected_version_id"] == version["id"] and n["current_asset_id"] == version["output_asset_id"],
        f"switch version {version['id']}",
    )


def _open_task_list(automation: Automation) -> None:
    if not exists(automation, "[data-testid=task-list-popover]"):
        click(automation, "[data-testid=task-list-trigger]")
    wait_selector(automation, "[data-testid=task-list-popover]", "task list popover")


def _close_task_list(automation: Automation) -> None:
    if exists(automation, "[data-testid=task-list-popover]"):
        click(automation, "[data-testid=task-list-trigger]")
    wait_selector(automation, "[data-testid=task-list-popover]", "task list close", absent=True)


def open_config(automation: Automation, node_id: str) -> None:
    _raw_open_config(automation, node_id, click_fraction=(0.82, 0.18))


def _open_node_viewer(automation: Automation, node_id: str) -> None:
    r = rect_of(automation, f'[data-id="{node_id}"] .node-main-card')
    double_click(
        automation,
        f'[data-id="{node_id}"] .node-main-card',
        point=(r["left"] + r["width"] * 0.82, r["top"] + r["height"] * 0.18),
    )
    wait_selector(automation, "[aria-label=媒体查看器]", "media viewer")


def _export_node(automation: Automation, node_id: str, target: Path, expected: bytes) -> None:
    install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(target)})
    node_context(automation, node_id, "node-context-export")
    wait_export_bytes(target, expected)


def _export_viewer(automation: Automation, target: Path, expected: bytes) -> None:
    install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(target)})
    click(automation, "[data-testid=media-viewer] [aria-label=另存为]")
    wait_export_bytes(target, expected)


def _assert_downstream_follow(automation: Automation, source_id: str, downstream_id: str, asset_id: str) -> None:
    refs = [r for r in get_node(automation, downstream_id)["node_references"] if r["source_node_id"] == source_id]
    assert len(refs) == 1 and refs[0]["current_asset_id"] == asset_id, refs
    config_refs = [r for r in get_config(automation, downstream_id)["references"] if r["kind"] == "node_reference" and r["source_node_id"] == source_id]
    assert len(config_refs) == 1 and config_refs[0]["asset_id"] == asset_id, config_refs


# --- 阶段校验块 ---

MEDIA_MODELS = (
    "image-01", "MiniMax-H3-Image", "speech-2.8-turbo", "music-2.0",
    "MiniMax-Hailuo-02", "MiniMax-H3", "MiniMax-H3-Max",
)
TEXT_PROVIDERS = (
    ("chat", "OpenAI Chat", "openai_chat", "e2e-chat", "llm:openai_models"),
    ("responses", "OpenAI Responses", "openai_responses", "e2e-responses", "llm:openai_models"),
    ("anthropic", "Anthropic Messages", "anthropic_messages", "e2e-anthropic", "llm:anthropic_models"),
    ("gemini", "Google Gemini", "google_gemini", "e2e-gemini", "llm:google_gemini_models"),
)


def _configure_providers(automation: Automation, fake: FakeProviderServer) -> dict[str, dict[str, Any]]:
    # 生产装配先注册 Registry 再 LoadProviders：目录应完整且初始 providers 为空 ready
    catalog = provider_lib.catalog(automation)
    preset = next((p for p in catalog["presets"] if p["id"] == "minimax"), None)
    assert preset and any(m["model_id"] == "MiniMax-H3-Max" for m in preset["builtin_models"]), preset
    assert any(p["binding"] == "protocol/minimax/video-v2" for p in catalog["media_protocols"]), catalog["media_protocols"]
    assert len(catalog["llm_protocols"]) == 4, catalog["llm_protocols"]
    initial = provider_lib.providers_state(automation)
    assert initial["status"] == "ready" and initial["providers"] == [], initial

    providers: dict[str, dict[str, Any]] = {}
    for key, name, api_key in (
        ("media_cn", "MiniMax CN", "cn-key"),
        ("media_intl", "MiniMax Intl", "intl-key"),
    ):
        created = provider_lib.create_minimax_provider(
            automation, name, base_url=fake.base_url, api_key=api_key, models=MEDIA_MODELS,
        )
        providers[key] = created
        ping = provider_lib.ping_saved_provider(automation, created["id"])
        assert ping["status"] == "passed" and [i["probe_key"] for i in ping["items"]] == ["minimax:account"], ping
    for key, name, protocol, model_id, probe_key in TEXT_PROVIDERS:
        base_url = fake.base_url if protocol == "google_gemini" else fake.base_url + "/v1"
        created = provider_lib.create_custom_text_provider(
            automation, name, protocol=protocol, base_url=base_url, model_id=model_id, api_key=f"{name}-key",
        )
        providers[key] = created
        ping = provider_lib.ping_saved_provider(automation, created["id"])
        assert ping["status"] == "passed" and [i["probe_key"] for i in ping["items"]] == [probe_key], (key, ping)

    # 连通性失败反馈：5xx 返回结构化 failed 且不泄漏上游原始错误文本
    bad = provider_lib.create_custom_text_provider(
        automation, "Ping 失败", protocol="openai_chat",
        base_url=fake.base_url + "/failure/v1", model_id="e2e-chat", api_key="bad-key",
    )
    bad_ping = provider_lib.ping_saved_provider(automation, bad["id"])
    assert bad_ping["status"] == "failed" and bad_ping["items"] and bad_ping["items"][0]["status"] == "failed", bad_ping
    assert "E2E connectivity failure" not in json.dumps(bad_ping, ensure_ascii=False), bad_ping
    mygo_call(automation, "Generation.DeleteProvider", bad["id"])
    return providers

def _create_workspace_nodes(automation: Automation, artifacts: Path) -> dict[str, Any]:
    layout = (
        ("image", "image", 140, 150), ("image_ref1", "image", 410, 150), ("image_ref2", "image", 680, 150), ("tts_audio", "audio", 950, 150),
        ("music_audio", "audio", 140, 320), ("lyrics_text", "text", 410, 320), ("text", "text", 680, 320), ("downstream_image", "image", 950, 320),
        ("video", "video", 140, 490), ("video_motion", "video", 410, 490), ("lock_video", "video", 680, 490), ("restart_a", "video", 950, 490),
        ("restart_b", "video", 950, 660), ("direct_image", "image", 140, 660), ("protect_video", "video", 410, 660), ("stop_text", "text", 680, 660),
    )
    nodes: dict[str, Any] = {}
    for key, kind, x, y in layout:
        nodes[key] = add_node_at(automation, kind, x, y)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(layout)};", "all workspace nodes")

    ref1 = write_png(artifacts / "ref1.png", 320, 180, (70, 130, 160))
    ref2 = write_png(artifacts / "ref2.png", 320, 180, (160, 94, 72))
    nodes["image_ref1_path"], nodes["image_ref2_path"] = ref1, ref2
    nodes["image_ref1_asset"] = import_node_media(automation, nodes["image_ref1"], ref1)
    nodes["image_ref2_asset"] = import_node_media(automation, nodes["image_ref2"], ref2)
    open_text_editor(automation, nodes["lyrics_text"])
    replace_editor_text(automation, "夜色像潮水漫过旧站台")
    flush_pending(automation)
    click(automation, "[data-testid=close-text-editor]")
    wait_selector(automation, ".text-editor-window", "lyrics close", absent=True)
    wait_until(lambda: "夜色像潮水漫过旧站台" in get_node(automation, nodes["lyrics_text"])["text_body"], "lyrics saved")
    open_text_editor(automation, nodes["stop_text"])
    replace_editor_text(automation, "原有文本正文")
    flush_pending(automation)
    click(automation, "[data-testid=close-text-editor]")
    wait_selector(automation, ".text-editor-window", "stop text close", absent=True)
    wait_until(lambda: get_node(automation, nodes["stop_text"])["text_body"] == "原有文本正文", "stop text seeded")
    return nodes


def _flow_images(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any], artifacts: Path) -> None:
    nid = nodes["image"]
    open_config(automation, nid)
    choose_model(automation, providers["media_cn"]["id"], "image-01")
    _set_prompt_and_wait(automation, nid, "图片文生图 V1")
    v1 = _generate_version(automation, nid, 1, "image v1")[0]

    click_text(automation, ".configuration-mode-tabs button", "参考生图")
    wait_config(automation, nid, lambda d: d.get("input_mode") == "reference", "image reference mode")
    click(automation, "[aria-label=添加参考素材]")
    wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker")
    click(automation, f"[data-testid=reference-asset-{nodes['image_ref1_asset']}]")
    wait_selector(automation, "[data-testid=reference-picker-dialog]", "picker close", absent=True)
    _set_prompt_and_wait(automation, nid, "图片参考 V2")
    _generate_version(automation, nid, 2, "image v2")

    choose_model(automation, providers["media_cn"]["id"], "MiniMax-H3-Image")
    _set_prompt_and_wait(automation, nid, "H3 参考 V3")
    versions = _generate_version(automation, nid, 3, "H3 image v3")
    v3 = versions[2]
    req2 = fake.latest_request(fake.image_requests, "图片参考 V2")["raw"]
    req3 = fake.latest_request(fake.image_requests, "H3 参考 V3")["raw"]
    assert "data:image/png;base64," in req2 and "127.0.0.1" not in req2
    assert "data:image/png;base64," in req3 and '"images"' in req3

    _switch_version(automation, nid, v1)
    close_config(automation)
    _open_node_viewer(automation, nid)
    wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "metadata toggle")
    click(automation, "[data-testid=viewer-metadata-toggle]")
    wait_selector(automation, "[data-testid=viewer-metadata-panel]", "metadata panel")
    assert "图片文生图 V1" in automation.eval("return document.querySelector('[data-testid=viewer-metadata-panel]').textContent;")
    click(automation, "[data-testid=viewer-apply-config]")
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=config-overwrite-confirm]') || "
        "!!document.querySelector('[data-testid=viewer-apply-feedback]')?.textContent.includes('已应用配置');",
        "metadata apply or overwrite confirm",
    )
    if exists(automation, "[data-testid=config-overwrite-confirm]"):
        click(automation, "[data-testid=config-overwrite-confirm]")
    wait_for(automation, "return document.querySelector('[data-testid=viewer-apply-feedback]')?.textContent.includes('已应用配置');", "metadata apply")
    close_viewer(automation)
    open_config(automation, nid)
    wait_config(automation, nid, lambda d: config_prompt_text(d) == "图片文生图 V1" and d.get("model_id") == "image-01", "metadata restored config")
    _switch_version(automation, nid, v3)
    close_config(automation)
    _export_node(automation, nid, artifacts / "image-v3.png", fake.image_outputs["H3 参考 V3"])


def _flow_tts_and_music(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any], artifacts: Path) -> str:
    # TTS：音色刷新 / 失败回退缓存 / 恢复 / 搜索选中 + 画布播放 + 查看器导出
    tts = nodes["tts_audio"]
    open_config(automation, tts)
    choose_model(automation, providers["media_cn"]["id"], "speech-2.8-turbo")
    click(automation, "[data-testid=configuration-dynamic-voice_id]")
    wait_selector(automation, "[data-testid=dynamic-option-popover]", "voice popover")
    click(automation, "[data-testid=refresh-options-button]")
    wait_for(automation, "return [...document.querySelectorAll('.configuration-dynamic-options [role=option]')].some(el=>el.textContent.includes('E2E 磁性男声'));", "voice refresh")
    with fake.lock:
        fake.voice_refresh_fail = True
    click(automation, "[data-testid=refresh-options-button]")
    wait_for(automation, "return document.querySelector('.configuration-option-note')?.textContent.includes('刷新失败，已回退使用缓存或内置选项');", "voice cache fallback")
    with fake.lock:
        fake.voice_refresh_fail = False
    click(automation, "[data-testid=refresh-options-button]")
    wait_selector(automation, ".configuration-option-note", "voice cache notice cleared", absent=True)
    set_input(automation, "", "E2E", selector="input[aria-label=搜索音色]")
    wait_for(automation, "return document.querySelectorAll('.configuration-dynamic-options [role=option]').length===2;", "voice search")
    automation.eval(
        "const opt=[...document.querySelectorAll('.configuration-dynamic-options [role=option]')].find(el=>el.textContent.includes('e2e-voice-1'));"
        "if(!opt)throw new Error('missing e2e-voice-1');"
        "opt.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerType:'mouse',button:0,buttons:1}));opt.click();return true;"
    )
    wait_config(automation, tts, lambda d: d.get("params", {}).get("voice_id") == "e2e-voice-1", "voice selected")
    _set_prompt_and_wait(automation, tts, "语音合成 V1")
    _generate_version(automation, tts, 1, "TTS v1")
    assert json.loads(fake.latest_request(fake.audio_requests, "语音合成 V1")["raw"])["voice_setting"]["voice_id"] == "e2e-voice-1"
    close_config(automation)

    click(automation, f"[data-testid=audio-play-{tts}]")
    wait_for(automation, f"const a=document.querySelector('[data-id=\"{tts}\"] audio');return Boolean(a)&&!a.paused&&a.currentTime>0;", "TTS playing")
    click(automation, f"[data-testid=audio-play-{tts}]")
    _open_node_viewer(automation, tts)
    wait_selector(automation, "[data-testid=viewer-audio-waveform]", "TTS waveform")
    _export_viewer(automation, artifacts / "tts-v1.wav", fake.audio_outputs["语音合成 V1"])
    close_viewer(automation)

    # 音乐：歌词连线、2 版抽屉试听、status_code=2013 权限反馈保留草稿、切 TTS 恢复
    music = nodes["music_audio"]
    open_config(automation, music)
    choose_model(automation, providers["media_cn"]["id"], "music-2.0")
    wait_selector(automation, "[data-testid=configuration-dynamic-voice_id]", "music hides voice", absent=True)
    close_config(automation)
    connect_nodes(automation, nodes["lyrics_text"], music)
    wait_config(automation, music, lambda d: any(s["kind"] == "node_reference" and s["source_node_id"] == nodes["lyrics_text"] for s in d["references"]), "music lyrics ref")
    open_config(automation, music)
    _set_prompt_and_wait(automation, music, "音乐第一版")
    music_v1 = _generate_version(automation, music, 1, "music v1")[0]
    _set_prompt_and_wait(automation, music, "音乐第二版")
    _generate_version(automation, music, 2, "music v2")
    music_body = json.loads(fake.latest_request(fake.audio_requests, "音乐第二版")["raw"])
    assert "夜色像潮水漫过旧站台" in music_body.get("lyrics", ""), music_body

    close_config(automation)
    _switch_version(automation, music, music_v1, audio=True)
    click(automation, f"[data-testid=version-audio-play-{music_v1['id']}]")
    wait_for(automation, f"const a=document.querySelector('.audio-version-track[data-version-id=\"{music_v1['id']}\"] audio');return Boolean(a)&&!a.paused&&a.currentTime>0;", "music audition")
    click(automation, f"[data-testid=version-audio-play-{music_v1['id']}]")
    _open_node_viewer(automation, music)
    _export_viewer(automation, artifacts / "music-v1.wav", fake.audio_outputs["音乐第一版"])
    close_viewer(automation)

    open_config(automation, music)
    _set_prompt_and_wait(automation, music, "音乐权限错误")
    failed_task = _submit_task(automation, nodes["project"], music, "music 2013")
    failed = _wait_task_id(automation, failed_task["id"], lambda t: t["status"] == "failed", "music 2013 fail")
    assert failed["error_code"] == "invalid_request_code_detail", failed
    assert failed["error_params"] == {
        "code": "2013",
        "detail": "当前账号无该音乐模型使用权限（2026-08-20 后政策限制）",
    }, failed
    wait_for(automation, f"return document.querySelector('[data-testid=task-failure-guidance-{failed['id']}]')?.textContent.includes('权限');", "music 2013 feedback")
    wait_node_lock(automation, music, locked=False)
    config_after_err = get_config(automation, music)
    assert config_prompt_text(config_after_err) == "音乐权限错误" and config_after_err["model_id"] == "music-2.0" and len(config_after_err["references"]) >= 1
    choose_model(automation, providers["media_cn"]["id"], "speech-2.8-turbo")
    _set_prompt_and_wait(automation, music, "权限恢复 TTS")
    assert _generate_version(automation, music, 3, "TTS fallback")[-1]["version_number"] == 3
    close_config(automation)
    return failed["id"]


def _flow_video(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any], artifacts: Path) -> None:
    vid = nodes["video"]
    open_config(automation, vid)
    choose_model(automation, providers["media_intl"]["id"], "MiniMax-Hailuo-02")
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_config(automation, vid, lambda d: d.get("input_mode") == "text-to-video", "hailuo t2v mode")
    _select_video_params(automation, [("分辨率", "512P"), ("时长", "6 秒")])
    _set_prompt_and_wait(automation, vid, "文生视频 V1")
    v1 = _generate_version(automation, vid, 1, "video v1")[0]

    choose_model(automation, providers["media_intl"]["id"], "MiniMax-H3-Max")
    wait_config(automation, vid, lambda d: d.get("input_mode") == "text-to-video", "preserved video mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, vid, "文生视频 V2")
    v2 = _generate_version(automation, vid, 2, "video v2")[1]
    assert fake.latest_request(fake.v1_requests, "文生视频 V1")["payload"]["duration"] == 6
    assert fake.latest_request(fake.v2_requests, "文生视频 V2")["payload"]["duration"] == 5

    close_config(automation)
    click(automation, f"[data-testid=video-play-{vid}]")
    wait_for(automation, f"const v=document.querySelector('[data-id=\"{vid}\"] video');return Boolean(v)&&!v.paused&&v.currentTime>0;", "video playing")
    click(automation, f"[data-testid=video-play-{vid}]")
    _switch_version(automation, vid, v1)
    _open_node_viewer(automation, vid)
    wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "video metadata toggle")
    click(automation, "[data-testid=viewer-metadata-toggle]")
    wait_for(automation, "return document.querySelector('[data-testid=viewer-metadata-panel]')?.textContent.includes('MiniMax-Hailuo-02');", "video metadata")
    close_viewer(automation)
    _export_node(automation, vid, artifacts / "video-v1.mp4", fake.mp4)
    _switch_version(automation, vid, v2)
    close_config(automation)

    # 首帧 -> 首尾帧 -> 全能参考（校验连线不自动触发、/v1/files/upload 逐字节与 mm_file:// 角色）
    motion = nodes["video_motion"]
    open_config(automation, motion)
    choose_model(automation, providers["media_intl"]["id"], "MiniMax-H3-Max")
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_config(automation, motion, lambda d: d.get("input_mode") == "first-frame", "motion first-frame mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, motion, "首帧驱动 V1")
    close_config(automation)

    creates_before = fake.v2_create_count()
    connect_nodes(automation, nodes["image_ref1"], motion)
    open_config(automation, motion)
    wait_config(automation, motion, lambda d: any(s.get("role") == "first_frame" for s in d["references"]), "first frame ref")
    flush_pending(automation)
    time.sleep(0.25)
    assert fake.v2_create_count() == creates_before
    with fake.lock:
        up0 = len(fake.uploads)
    _generate_version(automation, motion, 1, "video first-frame")
    with fake.lock:
        assert len(fake.uploads) == up0 + 1
    c1 = fake.latest_request(fake.v2_requests, "首帧驱动 V1")["payload"]["content"]
    assert _upload_for_uri(fake, next(i["image_url"]["url"] for i in c1 if i.get("role") == "first_frame"))["data"] == nodes["image_ref1_path"].read_bytes()

    click_text(automation, ".configuration-mode-tabs button", "首尾帧图生视频")
    close_config(automation)
    connect_nodes(automation, nodes["image_ref2"], motion)
    open_config(automation, motion)
    wait_config(automation, motion, lambda d: d.get("input_mode") == "first-last-frame" and any(s.get("role") == "last_frame" for s in d["references"]), "last frame ref")
    _set_prompt_and_wait(automation, motion, "首尾帧驱动 V2")
    _generate_version(automation, motion, 2, "video first-last")
    c2 = fake.latest_request(fake.v2_requests, "首尾帧驱动 V2")["payload"]["content"]
    assert {i.get("role") for i in c2 if i.get("type") == "image_url"} == {"first_frame", "last_frame"}

    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    close_config(automation)
    connect_nodes(automation, nodes["tts_audio"], motion)
    connect_nodes(automation, vid, motion)
    open_config(automation, motion)
    wait_config(automation, motion, lambda d: d.get("input_mode") == "omni-reference" and len(d["references"]) >= 4, "omni refs")
    _set_prompt_and_wait(automation, motion, "全能参考 V3")
    with fake.lock:
        up_omni = len(fake.uploads)
    _generate_version(automation, motion, 3, "video omni")
    with fake.lock:
        assert len(fake.uploads) == up_omni + 2, (up_omni, len(fake.uploads))
    c3 = fake.latest_request(fake.v2_requests, "全能参考 V3")["payload"]["content"]
    assert {"reference_image", "reference_video", "reference_audio"}.issubset({i.get("role") for i in c3})
    omni_uris = [
        item[kind]["url"]
        for item in c3
        for kind in ("image_url", "video_url", "audio_url")
        if isinstance(item.get(kind), dict) and item[kind].get("url")
    ]
    assert {_upload_for_uri(fake, uri)["data"] for uri in omni_uris} == {
        nodes["image_ref1_path"].read_bytes(),
        nodes["image_ref2_path"].read_bytes(),
        fake.mp4,
        fake.audio_outputs["语音合成 V1"],
    }
    close_config(automation)


def _flow_text_cow_and_rollback(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any]) -> dict[str, Any]:
    tid, down, pid = nodes["text"], nodes["downstream_image"], nodes["project"]
    open_config(automation, tid)
    choose_model(automation, providers["chat"]["id"], "e2e-chat")
    _set_prompt_and_wait(automation, tid, "生成正文一 带思考")
    t1 = _submit_task(automation, pid, tid, "openai chat")
    assert _wait_task_id(automation, t1["id"], lambda t: t["status"] in ("succeeded", "failed"), "chat terminal")["status"] == "succeeded"
    assert fake.latest_request(fake.text_requests, "生成正文一 带思考")["protocol"] == "openai_chat"
    wait_node_lock(automation, tid, locked=False)
    first_node = wait_until(lambda: n if (n := get_node(automation, tid))["text_body"] == "第一版正文" else None, "first text body")
    first_asset = first_node["current_asset_id"]
    assert _node_versions(automation, tid) == [] and _asset_metadata(automation, first_asset) is None
    close_config(automation)

    connect_nodes(automation, tid, down)
    connect_nodes(automation, nodes["image_ref1"], tid)
    wait_config(automation, tid, lambda d: any(s["kind"] == "node_reference" and s["source_node_id"] == nodes["image_ref1"] for s in d["references"]), "text image ref")

    open_config(automation, down)
    choose_model(automation, providers["media_cn"]["id"], "image-01")
    _set_prompt_and_wait(automation, down, "历史引用正文")
    down_v1 = _generate_version(automation, down, 1, "downstream image")[0]
    hist = _asset_metadata(automation, down_v1["output_asset_id"])
    assert hist and any(i["kind"] == "text" and i["input_asset_id"] == first_asset for i in hist["inputs"]), hist
    close_config(automation)

    # 保存第一版正文到项目库作为 COW 原稿
    node_context(automation, tid, "node-context-save-library")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save COW dialog")
    set_input(automation, "save-library-name", "COW 原稿")
    click(automation, "[data-testid=save-library-submit]")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save COW close", absent=True)
    cow_item = wait_until(lambda: next((i for i in mygo_call(automation, "Library.ListLibrary", "project", pid)["asset_items"] if i["name"] == "COW 原稿"), None), "COW saved")
    assert cow_item["text_body"] == "第一版正文"

    # 其余 3 种文本协议 SSE 流式改写 + 思考增量默认折叠且终态丢弃 + 下游 COW 跟随
    for prov_key, model, base_prompt, prompt, expected_body, expected_frag, protocol in (
        ("responses", "e2e-responses", "改写正文二", "改写正文二 带思考", "第二版正文", '"input_text"', "openai_responses"),
        ("anthropic", "e2e-anthropic", "改写正文三", "改写正文三 带思考", "第三版正文", '"max_tokens"', "anthropic_messages"),
        ("gemini", "e2e-gemini", "改写正文四", "改写正文四 带思考", "第四版正文", '"contents"', "google_gemini"),
    ):
        open_config(automation, tid)
        choose_model(automation, providers[prov_key]["id"], model)
        _set_prompt_and_wait(automation, tid, prompt)
        prev_asset = get_node(automation, tid)["current_asset_id"]
        task = _submit_task(automation, pid, tid, prompt)
        assert _wait_task_id(automation, task["id"], lambda t: t["status"] in ("succeeded", "failed"), prompt)["status"] == "succeeded"
        wait_node_lock(automation, tid, locked=False)
        cur = wait_until(lambda: n if (n := get_node(automation, tid))["text_body"] == expected_body else None, f"body {expected_body}")
        if prov_key == "responses":
            assert cur["current_asset_id"] != prev_asset
        assert _node_versions(automation, tid) == []
        _assert_downstream_follow(automation, tid, down, cur["current_asset_id"])
        request = fake.latest_request(fake.text_requests, base_prompt)
        assert request["protocol"] == protocol and expected_frag in request["raw"], (prov_key, request)
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=text-reasoning-trigger]')&&!document.querySelector('[data-testid=text-reasoning-content]');",
            f"reasoning dropped {prov_key}",
        )
        close_config(automation)

    final_asset = get_node(automation, tid)["current_asset_id"]
    assert final_asset != first_asset
    assert mygo_call(automation, "Assets.GetAsset", first_asset)["text_body"] == "第一版正文"

    # SSE 中断失败回滚保留原正文与下游绑定
    open_config(automation, tid)
    choose_model(automation, providers["chat"]["id"], "e2e-chat")
    _set_prompt_and_wait(automation, tid, "失败回滚")
    bad = _submit_task(automation, pid, tid, "text sse abort")
    bad = _wait_task_id(automation, bad["id"], lambda t: t["status"] == "failed", "text abort fail")
    assert bad["error_code"] == "stream_truncated", bad
    wait_node_lock(automation, tid, locked=False)
    assert get_node(automation, tid)["text_body"] == "第四版正文" and get_node(automation, tid)["current_asset_id"] == final_asset
    _assert_downstream_follow(automation, tid, down, final_asset)
    wait_for(automation, f"return document.querySelector('[data-testid=task-failure-guidance-{bad['id']}]')?.textContent.includes('中断');", "text abort feedback")
    close_config(automation)
    return {"node": tid, "downstream": down, "final_asset": final_asset, "final_body": "第四版正文", "library_item": cow_item["id"], "library_body": "第一版正文", "failed_id": bad["id"]}


def _flow_text_stop_decisions(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any]) -> None:
    nid, project_id = nodes["stop_text"], nodes["project"]
    open_config(automation, nid)
    choose_model(automation, providers["chat"]["id"], "e2e-chat")

    def stop_and_decide(prompt: str, frozen: str, decision: str, label: str) -> dict[str, Any]:
        fake.arm_text_stream_gate()
        try:
            _set_prompt_and_wait(automation, nid, prompt)
            task = _submit_task(automation, project_id, nid, label)
            assert fake.stream_paused.wait(15), f"{label} slow stream did not pause"
            _wait_task_id(automation, task["id"], lambda t: t["status"] == "running", f"{label} running")
            wait_for(
                automation,
                f"const p=document.querySelector('[data-id=\"{nid}\"] .markdown-preview');return Boolean(p)&&(p.textContent??'').includes({json.dumps(frozen)});",
                f"{label} live body",
            )
            wait_for(
                automation,
                "const t=document.querySelector('[data-testid=text-reasoning-trigger]');return Boolean(t)&&t.getAttribute('aria-expanded')==='false'&&!document.querySelector('[data-testid=text-reasoning-content]');",
                f"{label} collapsed reasoning",
            )
            live_body = automation.eval(f"return document.querySelector('[data-id=\"{nid}\"] .markdown-preview')?.textContent??'';")
            assert "思考片段" not in live_body, live_body
            click(automation, "[data-testid=text-reasoning-trigger]")
            wait_for(
                automation,
                "const c=document.querySelector('[data-testid=text-reasoning-content]');return Boolean(c)&&c.textContent.includes('思考片段一')&&c.textContent.includes('思考片段二');",
                f"{label} expanded reasoning",
            )
            wait_selector(automation, "[data-testid=dock-task-action-stop]", f"{label} dock stop action")
            undo_before_stop = mygo_call(automation, "Undo.State", project_id)
            click(automation, "[data-testid=dock-task-action-stop]")
            wait_selector(automation, "[data-testid=text-stop-decision-dialog]", f"{label} stop dialog")
            preview = automation.eval("return document.querySelector('[data-testid=text-stop-decision-preview]')?.textContent??'';")
            assert preview == frozen, (preview, frozen)
            click(automation, f"[data-testid=text-stop-decision-{decision}]")
            wait_selector(automation, "[data-testid=text-stop-decision-dialog]", f"{label} dialog close", absent=True)
            done = _wait_task_id(automation, task["id"], lambda t: t["status"] == "cancelled", f"{label} cancelled")
            assert done["id"] == task["id"]
            wait_node_lock(automation, nid, locked=False)
            wait_for(
                automation,
                "return !document.querySelector('[data-testid=text-reasoning-trigger]')&&!document.querySelector('[data-testid=text-reasoning-content]');",
                f"{label} reasoning cleared",
            )
            return undo_before_stop
        finally:
            fake.release_text_stream_gate()

    restore_undo = stop_and_decide("可控慢速 带思考 慢速还原", "慢速还原", "restore", "stop restore")
    wait_until(lambda: get_node(automation, nid)["text_body"] == "原有文本正文", "restore keeps original body")
    undo_after_restore = mygo_call(automation, "Undo.State", project_id)
    assert undo_after_restore["depth"] == restore_undo["depth"], (undo_after_restore, restore_undo)

    keep_undo = stop_and_decide("可控慢速 带思考 慢速保留", "慢速保留", "keep", "stop keep")
    wait_until(lambda: get_node(automation, nid)["text_body"] == "慢速保留", "keep overwrites partial body")
    wait_until(lambda: mygo_call(automation, "Undo.State", project_id)["depth"] == keep_undo["depth"] + 1, "keep registers text undo")
    close_config(automation)


def _node_geometry(automation: Automation, node_id: str) -> dict[str, Any]:
    return automation.eval(
        f"const c=document.querySelector('[data-id=\"{node_id}\"] .node-main-card').getBoundingClientRect(),"
        f"s=document.querySelector('[data-id=\"{node_id}\"] .source').getBoundingClientRect(),"
        f"t=document.querySelector('[data-id=\"{node_id}\"] .target').getBoundingClientRect();"
        "return {w:c.width,h:c.height,l:c.left,t:c.top,src:[s.left+s.width/2,s.top+s.height/2],dst:[t.left+t.width/2,t.top+t.height/2]};"
    )


def _flow_task_controls(
    automation: Automation, pid: int, fake: FakeProviderServer, providers: dict[str, Any],
    nodes: dict[str, Any], music_failed_id: str, text_failed_id: str,
) -> None:
    project_id = nodes["project"]
    nid = nodes["lock_video"]
    click(automation, "[data-testid=zoom-level]")
    wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)-1)<0.01;", "100% zoom")
    geom0 = _node_geometry(automation, nid)
    assert abs(geom0["w"] - 224) < 0.6 and abs(geom0["h"] - 126) < 0.6, geom0

    open_config(automation, nid)
    choose_model(automation, providers["media_intl"]["id"], "MiniMax-H3-Max")
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_config(automation, nid, lambda d: d.get("input_mode") == "text-to-video", "lock task t2v mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, nid, "锁定及放弃")
    running_task = _submit_task(automation, project_id, nid, "lock task")
    _wait_task_id(automation, running_task["id"], lambda t: t["status"] == "queued" and bool(t["remote_task_id"]), "lock task queued")
    fake.set_v2_status("锁定及放弃", "running")
    _wait_task_id(automation, running_task["id"], lambda t: t["status"] == "running", "lock task running")
    wait_node_lock(automation, nid, locked=True)

    # 224x126 几何稳定 + 只读浮舱 + 禁用 Delete 删除 + 锁定态可平移/拖拽/连线
    geom1 = _node_geometry(automation, nid)
    for k in ("w", "h", "l", "t"):
        assert abs(geom1[k] - geom0[k]) < 0.2, (k, geom0, geom1)
    for h in ("src", "dst"):
        assert all(abs(geom1[h][i] - geom0[h][i]) < 0.2 for i in (0, 1)), (h, geom0, geom1)
    wait_for(
        automation,
        f"const d=document.querySelector('[data-testid=node-configuration-dock]'),p=document.querySelector('[data-testid=node-task-progress-{nid}]');"
        "return d?.dataset.readOnly==='true' && d.querySelector('[data-testid=configuration-prompt-input]')?.getAttribute('contenteditable')==='false' && "
        "d.querySelector('[data-testid=configuration-generate]')?.disabled===true && p && getComputedStyle(p).height==='2px';",
        "locked readonly dock & 2px progress",
    )
    canvas_key(automation, "Delete")
    wait_for(automation, "return document.querySelector('.canvas-error')?.textContent.includes('节点存在未结束的生成任务，暂时无法删除');", "locked delete rejected")
    close_config(automation)

    # 锁定态平移与拖拽不解除锁定
    vp0 = automation.eval("return Number(document.querySelector('[data-testid=workspace]').dataset.viewportX);")
    pan_canvas(automation, 30, 18)
    wait_for(automation, f"return Number(document.querySelector('[data-testid=workspace]').dataset.viewportX)!=={vp0};", "locked canvas pan")
    pos0 = get_node(automation, nid)
    drag_node(automation, nid, 32, 20)
    wait_until(lambda: get_node(automation, nid)["id"] == nid, "node dragged")
    assert pos0["id"] == nid
    wait_node_lock(automation, nid, locked=True)

    # 顶栏任务列表：缩略图/名称/时间/点击定位聚焦
    _open_task_list(automation)
    node_name = get_node(automation, nid)["name"]
    row_ok = automation.eval(
        f"const r=document.querySelector('[data-testid=\"task-item-{running_task['id']}\"]');"
        "const t=r?.querySelector('time')?.textContent?.trim()??'';"
        "const th=r?.querySelector('[data-testid=\"task-node-thumbnail\"] [data-node-kind]');"
        f"return r?.querySelector('[data-testid=\"task-item-title\"]')?.textContent==={json.dumps(node_name)} && "
        "r?.querySelector('[data-testid=\"task-item-model\"]')?.textContent==='MiniMax-H3-Max' && "
        "/^\\d{2}:\\d{2}$|^\\d{2}-\\d{2} \\d{2}:\\d{2}$/.test(t) && th?.dataset.nodeKind==='video' && Boolean(th.querySelector('svg'));"
    )
    assert row_ok, "task list row metadata invalid"
    click(automation, f"[data-testid=task-item-{running_task['id']}] [data-testid=task-item-main]")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=task-list-popover]') && "
        f"document.querySelector('[data-id=\"{nid}\"]')?.classList.contains('selected') && "
        f"document.activeElement===document.querySelector('[data-id=\"{nid}\"] .node-main-card');",
        "task item click closes popover and focuses node",
    )
    wait_for(
        automation,
        f"const n=document.querySelector('[data-id=\"{nid}\"]').getBoundingClientRect(),c=document.querySelector('.ticket-canvas').getBoundingClientRect();"
        "return Math.abs((n.left+n.width/2)-(c.left+c.width/2))<3 && Math.abs((n.top+n.height/2)-(c.top+c.height/2))<3;",
        "task item centers node",
    )

    # 退出二次确认取消：不暂停后台调度，轮询继续递增
    q_before = fake.v2_query_count("锁定及放弃")
    automation.eval("window.__kbQuitCalls=0;window.__kurobakoE2EConfirmQuit=()=>{window.__kbQuitCalls+=1;return false;};return true;")
    automation.menu("文件", "退出 Kurobako")
    wait_until(lambda: fake.v2_query_count("锁定及放弃") > q_before, "polling continues after canceled quit", timeout=10.0)
    os.kill(pid, 0)
    assert automation.eval("return window.__kbQuitCalls;") == 1
    assert mygo_call(automation, "Generation.GetTask", running_task["id"])["status"] == "running"

    # 放弃二次确认弹窗（含重查刷新 -> 取消保持 running -> 确认变为 abandoned 解锁）
    _open_task_list(automation)
    _open_task_list(automation)
    click(automation, f"[data-testid=task-action-abandon-{running_task['id']}]")
    wait_for(
        automation,
        "const d=document.querySelector('[data-testid=task-abandon-dialog]');"
        "return Boolean(d) && d.querySelector('[data-testid=task-abandon-status]')?.textContent.includes('生成中') && "
        "d.textContent.includes('仅解除当前节点锁定并停止本地跟踪，远端任务可能仍在继续运行与计费') && "
        "Boolean(d.querySelector('[data-testid=task-abandon-refresh]'));",
        "abandon dialog",
    )
    q_dlg = fake.v2_query_count("锁定及放弃")
    click(automation, "[data-testid=task-abandon-refresh]")
    wait_for(automation, "return document.querySelector('[data-testid=task-abandon-status]')?.textContent.includes('已重新查询');", "abandon refresh")
    assert fake.v2_query_count("锁定及放弃") > q_dlg
    click_text(automation, "[data-testid=task-abandon-dialog] button", "返回")
    wait_selector(automation, "[data-testid=task-abandon-dialog]", "abandon canceled", absent=True)
    assert mygo_call(automation, "Generation.GetTask", running_task["id"])["status"] == "running"

    _open_task_list(automation)
    click(automation, f"[data-testid=task-action-abandon-{running_task['id']}]")
    wait_selector(automation, "[data-testid=task-abandon-confirm]", "abandon reopen")
    click(automation, "[data-testid=task-abandon-confirm]")
    _wait_task_id(automation, running_task["id"], lambda t: t["status"] == "abandoned", "task abandoned")
    wait_node_lock(automation, nid, locked=False)

    # 失败任务单独关闭与清空已完成
    for fid in (music_failed_id, text_failed_id):
        if exists(automation, f"[data-testid=task-dismiss-{fid}]"):
            click(automation, f"[data-testid=task-dismiss-{fid}]")
            wait_selector(automation, f"[data-testid=task-item-{fid}]", f"dismiss {fid}", absent=True)
    if exists(automation, "[data-testid=task-clear-all-finished]"):
        click(automation, "[data-testid=task-clear-all-finished]")
        wait_selector(automation, "[data-testid=task-list-empty]", "clear finished tasks")
    _close_task_list(automation)

    # 远端 V2 排队取消（DELETE /v2/video_generation/{tid}）
    vid = nodes["video"]
    open_config(automation, vid)
    choose_model(automation, providers["media_intl"]["id"], "MiniMax-H3-Max")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, vid, "取消排队")
    qtask = _submit_task(automation, project_id, vid, "queued cancel")
    qtask = _wait_task_id(automation, qtask["id"], lambda t: t["status"] == "queued" and bool(t["remote_task_id"]), "queued cancel remote id")
    close_config(automation)
    _open_task_list(automation)
    click(automation, f"[data-testid=task-action-cancel-{qtask['id']}]")
    _wait_task_id(automation, qtask["id"], lambda t: t["status"] == "cancelled", "queued cancel done")
    wait_node_lock(automation, vid, locked=False)
    with fake.lock:
        assert qtask["remote_task_id"] in fake.delete_requests and fake.v2_tasks[qtask["remote_task_id"]]["status"] == "cancelled"
    _close_task_list(automation)


def _queue_restart_v2(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any], key: str, prompt: str) -> dict[str, Any]:
    nid = nodes[key]
    open_config(automation, nid)
    choose_model(automation, providers["media_intl"]["id"], "MiniMax-H3-Max")
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_config(automation, nid, lambda d: d.get("input_mode") == "first-frame", f"{prompt} first-frame mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, nid, prompt)
    close_config(automation)
    connect_nodes(automation, nodes["image_ref1"], nid)
    open_config(automation, nid)
    wait_config(automation, nid, lambda d: d.get("input_mode") == "first-frame" and any(s.get("role") == "first_frame" for s in d["references"]), f"{prompt} ref")
    flush_pending(automation)
    task = _submit_task(automation, nodes["project"], nid, prompt)
    task = _wait_task_id(automation, task["id"], lambda t: t["status"] in ("queued", "running") and bool(t["remote_task_id"]), f"{prompt} queued")
    close_config(automation)
    return {"node": nid, "task": task["id"], "remote": task["remote_task_id"], "queries_before": fake.v2_query_count(prompt), "prompt": prompt}


# --- 强制终止重启恢复入口 ---

def _start_direct_download_task(
    automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any], db_path: Path
) -> dict[str, Any]:
    nid = nodes["direct_image"]
    open_config(automation, nid)
    choose_model(automation, providers["media_cn"]["id"], "MiniMax-H3-Image")
    _set_prompt_and_wait(automation, nid, "直出挂起")
    fake.hold_direct_downloads()
    task = _submit_task(automation, nodes["project"], nid, "direct url hold")
    _wait_task_id(automation, task["id"], lambda t: t["status"] == "archiving", "direct url archiving", timeout=30.0)
    assert fake.direct_download_started.wait(15), "direct url download did not start"
    assert not fake.direct_download_gate.is_set()
    rows = db.query_readonly(db_path, "SELECT status,remote_meta_json FROM generation_tasks WHERE id=?", (task["id"],))
    assert rows and rows[0]["status"] == "archiving" and '"direct_output"' in rows[0]["remote_meta_json"], rows
    close_config(automation)
    return {"node": nid, "task": task["id"], "prompt": "直出挂起"}


def _flow_direct_expired(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any]) -> None:
    nid = nodes["direct_image"]
    open_config(automation, nid)
    choose_model(automation, providers["media_cn"]["id"], "MiniMax-H3-Image")
    _set_prompt_and_wait(automation, nid, "直出过期")
    task = _submit_task(automation, nodes["project"], nid, "direct url expired")
    failed = _wait_task_id(automation, task["id"], lambda t: t["status"] == "failed", "direct url expired fail", timeout=30.0)
    assert failed["error_code"] == "direct_output_url_expired", failed
    wait_node_lock(automation, nid, locked=False)
    assert fake.expired_download_hits >= 1, fake.expired_download_hits
    close_config(automation)


def _queue_protected_task(
    automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any]
) -> dict[str, Any]:
    nid = nodes["protect_video"]
    open_config(automation, nid)
    choose_model(automation, providers["media_cn"]["id"], "MiniMax-H3-Max")
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_config(automation, nid, lambda d: d.get("input_mode") == "text-to-video", "protect task t2v mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, nid, "保护态挂起")
    task = _submit_task(automation, nodes["project"], nid, "protect suspend")
    task = _wait_task_id(automation, task["id"], lambda t: t["status"] == "queued" and bool(t["remote_task_id"]), "protect task queued")
    close_config(automation)
    return {"node": nid, "task": task["id"], "remote": task["remote_task_id"], "queries_before": fake.v2_query_count("保护态挂起")}


def _force_kill_session(session: Any) -> None:
    try:
        os.killpg(session.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        session.process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    session.close(graceful=False)


def _first_phase(automation: Automation, _window: int, pid: int, temp_path: Path, env: dict[str, str], fake: FakeProviderServer) -> dict[str, Any]:
    assert "KUROBAKO_E2E_DRIVER" not in env and env.get("KUROBAKO_LOOPBACK_ONLY") == "1"
    artifacts = temp_path / "artifacts"
    artifacts.mkdir(exist_ok=True)
    project_id = create_project(automation, "生产装配全链路")
    providers = _configure_providers(automation, fake)
    nodes = _create_workspace_nodes(automation, artifacts)
    nodes["project"] = project_id

    _flow_images(automation, fake, providers, nodes, artifacts)
    music_failed_id = _flow_tts_and_music(automation, fake, providers, nodes, artifacts)
    _flow_video(automation, fake, providers, nodes, artifacts)
    text_state = _flow_text_cow_and_rollback(automation, fake, providers, nodes)
    _flow_text_stop_decisions(automation, fake, providers, nodes)
    _flow_task_controls(automation, pid, fake, providers, nodes, music_failed_id, text_state["failed_id"])

    ra = _queue_restart_v2(automation, fake, providers, nodes, "restart_a", "重启接回")
    rb = _queue_restart_v2(automation, fake, providers, nodes, "restart_b", "重启过期")
    assert fake.v2_create_count("重启接回") == 1 and fake.v2_create_count("重启过期") == 1
    direct = _start_direct_download_task(automation, fake, providers, nodes, db.database_path_for_pid(pid))
    flush_pending(automation)
    return {
        "project": project_id,
        "ref1_asset": nodes["image_ref1_asset"],
        "text": text_state,
        "restart_a": ra,
        "restart_b": rb,
        "direct": direct,
        "stop_text": nodes["stop_text"],
        "protect_node": nodes["protect_video"],
        "providers": {key: value["id"] for key, value in providers.items()},
    }


def _restart_phase(
    automation: Automation, _window: int, _pid: int, state: dict[str, Any], env: dict[str, str],
    fake: FakeProviderServer, ctx: SuiteContext,
) -> dict[str, Any]:
    assert "KUROBAKO_E2E_DRIVER" not in env and env.get("KUROBAKO_LOOPBACK_ONLY") == "1"
    # 重启后先确认 LoadProviders 在 Registry 注册完成后解析持久化供应商与模型 binding
    pstate = provider_lib.providers_state(automation)
    assert pstate["status"] == "ready" and len(pstate["providers"]) == 6, pstate
    loaded = {p["id"]: p for p in pstate["providers"]}
    for key, provider_id in state["providers"].items():
        provider = loaded.get(provider_id)
        assert provider is not None, (key, provider_id)
        assert all(m["binding_status"] == "resolved" for m in provider["models"]), provider
        if key.startswith("media_"):
            assert provider["base_url"] == fake.base_url and provider["effective_base_url"] == fake.base_url, provider
        else:
            assert provider["models"][0]["binding"].startswith("llm/"), provider
    assert any(m["model_id"] == "MiniMax-H3-Max" and m["enabled"] for m in loaded[state["providers"]["media_cn"]]["models"])

    project_id = state["project"]
    open_project(automation, project_id)
    ra, rb = state["restart_a"], state["restart_b"]

    # 双进程重启恢复：复用远端句柄取回归档及其首帧 metadata
    rec = _wait_task_id(automation, ra["task"], lambda t: t["status"] == "succeeded", "remote handle recovery", timeout=90.0)
    exp = _wait_task_id(automation, rb["task"], lambda t: t["status"] == "failed", "expired direct URL failure", timeout=90.0)
    assert rec["remote_task_id"] == ra["remote"] and exp["remote_task_id"] == rb["remote"]
    assert fake.v2_create_count("重启接回") == 1 and fake.v2_create_count("重启过期") == 1
    assert fake.v2_query_count("重启接回") > ra["queries_before"] and fake.v2_query_count("重启过期") > rb["queries_before"]

    wait_node_lock(automation, ra["node"], locked=False)
    wait_node_lock(automation, rb["node"], locked=False)
    versions = wait_until(lambda: v if len(v := _node_versions(automation, ra["node"])) == 1 and v[0].get("media", {}).get("media_url") else None, "recovered video version", timeout=60.0)
    rec_node = get_node(automation, ra["node"])
    assert rec_node["selected_version_id"] == versions[0]["id"] and rec_node["current_asset_id"] == versions[0]["output_asset_id"]
    assert config_prompt_text(get_config(automation, ra["node"])) == "重启接回"
    meta = _asset_metadata(automation, rec_node["current_asset_id"])
    assert meta and meta["model_id"] == "MiniMax-H3-Max" and config_prompt_text(meta) == "重启接回" and meta["input_mode"] == "first-frame", meta
    assert len(meta["inputs"]) == 1 and meta["inputs"][0]["role"] == "first_frame" and meta["inputs"][0]["input_asset_id"] == state["ref1_asset"] and not meta["inputs"][0]["removed"], meta
    wait_for(automation, f"const v=document.querySelector('[data-id=\"{ra['node']}\"] video');return Boolean(v)&&v.readyState>=1;", "recovered video ready")

    # 直出 URL 404 过期转失败解锁、保留原草稿提示词并可重提成功
    exp_node = get_node(automation, rb["node"])
    assert exp_node["current_asset_id"] == "" and exp_node["version_count"] == 0
    assert config_prompt_text(get_config(automation, rb["node"])) == "重启过期"
    assert exp["error_code"] == "task_expired_or_not_found", exp
    open_config(automation, rb["node"])
    wait_for(automation, f"const f=document.querySelector('[data-testid=task-failure-guidance-{rb['task']}]');return Boolean(f)&&(f.textContent.includes('不存在')||f.textContent.includes('过期'));", "expired feedback")
    resubmitted = _submit_task(automation, project_id, rb["node"], "expired resubmit")
    wait_until(lambda: fake.v2_create_count("重启过期") == 2, "resubmit v2 create")
    fake.complete_v2("重启过期")
    _wait_task_id(automation, resubmitted["id"], lambda t: t["status"] == "succeeded", "expired task resubmit", timeout=30.0)
    assert fake.v2_create_count("重启过期") == 2
    wait_node_lock(automation, rb["node"], locked=False)
    close_config(automation)

    # 同步直出有效 URL 跨重启续下归档
    ds = state["direct"]
    direct = _wait_task_id(automation, ds["task"], lambda t: t["status"] == "succeeded", "direct url resume archive", timeout=60.0)
    assert direct["error_code"] == "", direct
    wait_node_lock(automation, ds["node"], locked=False)
    direct_versions = wait_until(
        lambda: v if len(v := _node_versions(automation, ds["node"])) == 1 and v[0].get("media", {}).get("media_url") else None,
        "direct url archived version", timeout=30.0,
    )
    direct_node = get_node(automation, ds["node"])
    assert direct_node["selected_version_id"] == direct_versions[0]["id"] and direct_node["current_asset_id"] == direct_versions[0]["output_asset_id"]
    direct_meta = _asset_metadata(automation, direct_node["current_asset_id"])
    assert direct_meta and config_prompt_text(direct_meta) == "直出挂起" and direct_meta["model_id"] == "MiniMax-H3-Image", direct_meta
    assert fake.direct_download_attempts >= 2, fake.direct_download_attempts

    # 直出 URL 过期（410）立即失败
    _flow_direct_expired(
        automation, fake,
        providers={"media_cn": {"id": state["providers"]["media_cn"]}},
        nodes={"direct_image": ds["node"], "project": project_id},
    )

    # 文本正文与 COW 下游跟随跨重启持久一致
    ts = state["text"]
    t_node = get_node(automation, ts["node"])
    assert t_node["text_body"] == ts["final_body"] and t_node["current_asset_id"] == ts["final_asset"]
    _assert_downstream_follow(automation, ts["node"], ts["downstream"], ts["final_asset"])
    lib_item = next(i for i in mygo_call(automation, "Library.ListLibrary", "project", project_id)["asset_items"] if i["id"] == ts["library_item"])
    assert lib_item["text_body"] == ts["library_body"]
    assert get_node(automation, state["stop_text"])["text_body"] == "慢速保留"

    protect = _queue_protected_task(
        automation, fake,
        providers={"media_cn": {"id": state["providers"]["media_cn"]}},
        nodes={"protect_video": state["protect_node"], "project": project_id},
    )
    ctx.capture_screenshot(automation)
    flush_pending(automation)
    return protect


def _protection_phase(
    automation: Automation, _window: int, pid: int, state: dict[str, Any], env: dict[str, str],
    fake: FakeProviderServer, ctx: SuiteContext, protect: dict[str, Any],
    original_primary: bytes, providers_directory: Path,
) -> None:
    assert "KUROBAKO_E2E_DRIVER" not in env and env.get("KUROBAKO_LOOPBACK_ONLY") == "1"
    assert b"broken" in (providers_directory / "providers.json").read_bytes()
    pstate = provider_lib.providers_state(automation)
    assert pstate["status"] == "read_only_protected" and pstate["providers"] == [], pstate
    protection = pstate.get("protection")
    assert protection and protection["config_path"] and len(protection["files"]) == 2, protection
    files = {item["target"]: item for item in protection["files"]}
    assert files["primary"]["exists"] and files["primary"]["parse_error"], files
    assert files["backup"]["exists"] and files["backup"]["parse_error"], files

    task = mygo_call(automation, "Generation.GetTask", protect["task"])
    assert task["status"] == "queued" and task["remote_task_id"] == protect["remote"] and task["error_code"] == "", task
    assert task["protected_mode"] is True, task
    assert set(task["allowed_actions"]) == {"open_settings", "abandon"}, task
    listed = next(t for t in mygo_call(automation, "Generation.GetProjectTasksSnapshot", state["project"], 50)["list_tasks"] if t["id"] == protect["task"])
    assert listed["status"] == "queued" and listed["protected_mode"] is True, listed
    time.sleep(1.2)
    assert fake.v2_query_count("保护态挂起") == protect["queries_before"], "protected mode must not poll remote task"
    assert fake.v2_create_count("保护态挂起") == 1
    rows = db.query_readonly(
        db.database_path_for_pid(pid),
        "SELECT next_poll_at,status,error_code,remote_task_id FROM generation_tasks WHERE id=?",
        (protect["task"],),
    )
    assert rows and rows[0]["next_poll_at"] == 0 and rows[0]["status"] == "queued" and rows[0]["error_code"] == "" and rows[0]["remote_task_id"] == protect["remote"], rows
    assert b"broken" in (providers_directory / "providers.json").read_bytes()

    # 修复主配置文件并重新加载退出只读保护态，挂起任务恢复轮询归档且不重复提交
    provider_lib.write_providers_config_at(providers_directory, original_primary)
    fake.complete_v2("保护态挂起")
    reloaded = mygo_call(automation, "Generation.ReloadProviders")
    assert reloaded["status"] == "ready" and any(p["id"] == state["providers"]["media_cn"] for p in reloaded["providers"]), reloaded
    done = _wait_task_id(automation, protect["task"], lambda t: t["status"] == "succeeded", "protected task resumes archive", timeout=60.0)
    assert done["remote_task_id"] == protect["remote"] and done["error_code"] == "", done
    assert fake.v2_create_count("保护态挂起") == 1
    assert fake.v2_query_count("保护态挂起") > protect["queries_before"]

    open_project(automation, state["project"])
    wait_node_lock(automation, protect["node"], locked=False)
    versions = wait_until(
        lambda: v if len(v := _node_versions(automation, protect["node"])) == 1 and v[0].get("media", {}).get("media_url") else None,
        "protected task archived version", timeout=30.0,
    )
    node = get_node(automation, protect["node"])
    assert node["current_asset_id"] == versions[0]["output_asset_id"]
    meta = _asset_metadata(automation, node["current_asset_id"])
    assert meta and config_prompt_text(meta) == "保护态挂起" and meta["model_id"] == "MiniMax-H3-Max", meta
    ctx.capture_screenshot(automation)
    flush_pending(automation)
    automation.menu("文件", "退出 Kurobako")


def run(ctx: SuiteContext) -> None:
    for key in ("KUROBAKO_E2E_DRIVER", "KUROBAKO_E2E_PROVIDER_URL", "KUROBAKO_LIVE_MINIMAX"):
        os.environ.pop(key, None)
    with ctx.make_temp_dir() as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(os.environ.copy(), temp_path / "config", temp_path / "data", socket_path, extra=ctx.extra_env)
        for key in ("KUROBAKO_E2E_DRIVER", "KUROBAKO_E2E_PROVIDER_URL", "KUROBAKO_LIVE_MINIMAX"):
            env.pop(key, None)
        with FakeProviderServer(
            temp_path / "fake-media",
            queued_markers=("取消排队", "重启接回", "重启过期", "锁定及放弃", "保护态挂起"),
        ) as fake, isolated_desktop(temp_path, env):
            session1 = start_app(ctx.app, env, socket_path, temp_path / "first.log", wait_selector="[data-testid=project-list]")
            try:
                state = _first_phase(session1.automation, session1.window, session1.pid, temp_path, env, fake)
            finally:
                _force_kill_session(session1)

            fake.complete_v2("重启接回")
            fake.expire_v2("重启过期")
            fake.release_direct_downloads()

            providers_directory = db.database_path(Path(env["XDG_CONFIG_HOME"])).parent
            original_primary = (providers_directory / "providers.json").read_bytes()
            session2 = start_app(ctx.app, env, socket_path, temp_path / "second.log", wait_selector="[data-testid=project-list]")
            protect_queries = 0
            try:
                protect = _restart_phase(session2.automation, session2.window, session2.pid, state, env, fake, ctx)
            finally:
                protect_queries = fake.v2_query_count("保护态挂起")
                _force_kill_session(session2)

            provider_lib.corrupt_providers_files_at(providers_directory)
            protect["queries_before"] = protect_queries
            session3 = start_app(ctx.app, env, socket_path, temp_path / "third.log", wait_selector="[data-testid=project-list]")
            try:
                _protection_phase(
                    session3.automation, session3.window, session3.pid, state, env, fake, ctx,
                    protect, original_primary, providers_directory,
                )
                wait_until(lambda: session3.process.poll() is not None, "third process graceful quit", timeout=10.0)
                assert session3.process.returncode == 0, session3.process.returncode
            finally:
                session3.close(graceful=False)
