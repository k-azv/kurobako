"""域 6 桌面 E2E：最小生产装配冒烟（图/视/音/LLM 流式）、停止裁决 keep、重启恢复与保护态挂起"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from e2e import db, providers as provider_lib
from e2e.dom import (
    add_node_at,
    choose_model,
    click,
    click_text,
    close_config,
    connect_nodes,
    create_project,
    config_prompt_text,
    flush_pending,
    get_config,
    get_node,
    import_node_media,
    mygo_call,
    open_config as _raw_open_config,
    open_project,
    open_provider_manager,
    open_text_editor,
    replace_editor_text,
    select_option,
    set_input,
    set_prompt,
    text_of,
    wait_config,
    wait_config_idle,
    wait_node_lock,
    wait_selector,
    close_settings,
)
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    kill_process_hard,
    make_app_env,
    start_app,
    wait_for,
    wait_until,
)
from e2e.media_fixtures import write_png


REQUIRED_CAPABILITIES: tuple[str, ...] = ()


def _node_versions(automation: Automation, node_id: str) -> list[dict[str, Any]]:
    return mygo_call(automation, "Nodes.ListNodeVersions", node_id)


def _asset_metadata(automation: Automation, asset_id: str) -> dict[str, Any] | None:
    return mygo_call(automation, "Assets.GetAssetMetadata", asset_id)


def _set_prompt_and_wait(automation: Automation, node_id: str, prompt: str) -> None:
    set_prompt(automation, prompt)
    wait_config(automation, node_id, lambda d: config_prompt_text(d) == prompt, f"config prompt {prompt}")
    flush_pending(automation)


def _select_video_params(automation: Automation, pairs: list[tuple[str, str]]) -> None:
    click(automation, "[data-testid=configuration-parameters-trigger]")
    wait_selector(automation, "[data-testid=configuration-parameter-popover]", "video params popover")
    for label, value in pairs:
        select_option(automation, f"[aria-label={label}]", value)
    click(automation, "[data-testid=configuration-parameters-trigger]")
    wait_selector(automation, "[data-testid=configuration-parameter-popover]", "video params popover close", absent=True)


def _submit_task(automation: Automation, project_id: str, node_id: str, label: str) -> dict[str, Any]:
    wait_config_idle(automation)
    wait_for(
        automation,
        "const b=document.querySelector('[aria-label=生成]');return Boolean(b)&&!b.disabled;",
        f"generate button ready {label}",
    )
    before = {t["id"] for t in mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]}
    click(automation, "[aria-label=生成]")
    return wait_until(
        lambda: next(
            (
                t
                for t in mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]
                if t["node_id"] == node_id and t["id"] not in before
            ),
            None,
        ),
        f"submit task {label}",
        timeout=20.0,
    )


def _get_project_task(automation: Automation, project_id: str, task_id: str) -> dict[str, Any] | None:
    snap = mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 100)
    return next((t for t in snap.get("list_tasks", []) if t.get("id") == task_id), None)


def _wait_task_id(automation: Automation, project_id: str, task_id: str, predicate: Any, label: str, *, timeout: float = 60.0) -> dict[str, Any]:
    return wait_until(
        lambda: t if (t := _get_project_task(automation, project_id, task_id)) is not None and predicate(t) else None,
        label,
        timeout=timeout,
    )


def _generate_version(automation: Automation, node_id: str, expected_count: int, label: str) -> list[dict[str, Any]]:
    wait_config_idle(automation)
    wait_for(
        automation,
        "const b=document.querySelector('[aria-label=生成]');return Boolean(b)&&!b.disabled;",
        f"generate button ready {label}",
    )
    click(automation, "[aria-label=生成]")

    def check() -> list[dict[str, Any]] | None:
        node = get_node(automation, node_id)
        versions = _node_versions(automation, node_id)
        if (
            node["version_count"] == expected_count
            and len(versions) == expected_count
            and node["current_asset_id"]
            and node["selected_version_id"] == versions[-1]["id"]
        ):
            return versions
        return None

    versions = wait_until(check, f"generate {label}", timeout=60.0)
    wait_node_lock(automation, node_id, locked=False, timeout=45.0)
    return versions


def open_config(automation: Automation, node_id: str) -> None:
    _raw_open_config(automation, node_id, click_fraction=(0.82, 0.18))


def _configure_providers(automation: Automation, fake: FakeProviderServer) -> dict[str, dict[str, Any]]:
    initial = provider_lib.providers_state(automation)
    assert initial["status"] == "ready" and initial["providers"] == [], initial
    media = provider_lib.create_minimax_provider(
        automation,
        "MiniMax CN",
        base_url=fake.base_url,
        api_key="cn-key",
        models=("image-01", "MiniMax-H3-Image", "speech-2.8-turbo", "MiniMax-H3-Max"),
    )
    chat = provider_lib.create_custom_text_provider(
        automation,
        "OpenAI Chat",
        protocol="openai_chat",
        base_url=fake.base_url + "/v1",
        model_id="e2e-chat",
        api_key="chat-key",
    )
    return {"media": media, "chat": chat}


def _create_workspace_nodes(automation: Automation, artifacts: Path) -> dict[str, Any]:
    layout = (
        ("image", "image", 140, 150),
        ("image_ref1", "image", 410, 150),
        ("tts_audio", "audio", 680, 150),
        ("text", "text", 950, 150),
        ("video", "video", 140, 360),
        ("restart_a", "video", 410, 360),
        ("restart_b", "video", 680, 360),
        ("direct_image", "image", 950, 360),
        ("protect_video", "video", 140, 570),
        ("stop_text", "text", 410, 570),
    )
    nodes: dict[str, Any] = {}
    for key, kind, x, y in layout:
        nodes[key] = add_node_at(automation, kind, x, y)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(layout)};", "all workspace nodes")

    ref1 = write_png(artifacts / "ref1.png", 320, 180, (70, 130, 160))
    nodes["image_ref1_asset"] = import_node_media(automation, nodes["image_ref1"], ref1)

    open_text_editor(automation, nodes["stop_text"])
    replace_editor_text(automation, "原有文本正文")
    flush_pending(automation)
    click(automation, "[data-testid=close-text-editor]")
    wait_selector(automation, ".text-editor-window", "stop text close", absent=True)
    wait_until(lambda: get_node(automation, nodes["stop_text"])["text_body"] == "原有文本正文", "stop text seeded")
    return nodes


def _smoke_media_and_llm(
    automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any]
) -> None:
    # 1. 图片生成冒烟
    img = nodes["image"]
    open_config(automation, img)
    choose_model(automation, providers["media"]["id"], "image-01")
    _set_prompt_and_wait(automation, img, "图片文生图 V1")
    _generate_version(automation, img, 1, "image smoke")
    close_config(automation)

    # 2. 音频生成冒烟（选择动态音色、真实请求带音色 ID、画布可播放）
    tts = nodes["tts_audio"]
    open_config(automation, tts)
    choose_model(automation, providers["media"]["id"], "speech-2.8-turbo")
    click(automation, "[data-testid=configuration-dynamic-voice_id]")
    wait_selector(automation, "[data-testid=dynamic-option-popover]", "voice popover")
    click(automation, "[data-testid=refresh-options-button]")
    wait_for(
        automation,
        "return [...document.querySelectorAll('.configuration-dynamic-options [role=option]')].some(el=>el.textContent.includes('E2E 磁性男声'));",
        "voice refresh",
    )
    set_input(automation, "", "E2E", selector="input[aria-label=搜索音色]")
    automation.eval(
        "const opt=[...document.querySelectorAll('.configuration-dynamic-options [role=option]')].find(el=>el.textContent.includes('e2e-voice-1'));"
        "if(!opt)throw new Error('missing e2e-voice-1');"
        "opt.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerType:'mouse',button:0,buttons:1}));opt.click();return true;"
    )
    wait_config(automation, tts, lambda d: d.get("params", {}).get("voice_id") == "e2e-voice-1", "voice selected")
    _set_prompt_and_wait(automation, tts, "语音合成 V1")
    _generate_version(automation, tts, 1, "TTS smoke")
    assert json.loads(fake.latest_request(fake.audio_requests, "语音合成 V1")["raw"])["voice_setting"]["voice_id"] == "e2e-voice-1"
    close_config(automation)
    click(automation, f"[data-testid=audio-play-{tts}]")
    wait_for(
        automation,
        f"const a=document.querySelector('[data-id=\"{tts}\"] audio');return Boolean(a)&&!a.paused&&a.currentTime>0;",
        "TTS playing",
    )
    click(automation, f"[data-testid=audio-play-{tts}]")

    # 3. 视频生成冒烟
    vid = nodes["video"]
    open_config(automation, vid)
    choose_model(automation, providers["media"]["id"], "MiniMax-H3-Max")
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_config(automation, vid, lambda d: d.get("input_mode") == "text-to-video", "video t2v mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, vid, "文生视频冒烟")
    _generate_version(automation, vid, 1, "video smoke")
    close_config(automation)

    # 4. 1 种 LLM 文本流冒烟（openai_chat）
    tid = nodes["text"]
    open_config(automation, tid)
    choose_model(automation, providers["chat"]["id"], "e2e-chat")
    _set_prompt_and_wait(automation, tid, "生成正文一 带思考")
    task = _submit_task(automation, nodes["project"], tid, "openai chat smoke")
    assert _wait_task_id(automation, nodes["project"], task["id"], lambda t: t["status"] in ("succeeded", "failed"), "chat terminal")["status"] == "succeeded"
    assert fake.latest_request(fake.text_requests, "生成正文一 带思考")["protocol"] == "openai_chat"
    wait_node_lock(automation, tid, locked=False)
    wait_until(lambda: get_node(automation, tid)["text_body"] == "第一版正文", "first text body")
    close_config(automation)


def _flow_text_stop_keep(automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any]) -> None:
    """流式文本停止裁决保留 1 轮 keep：冻结正文与实时一致、解锁落盘、重查重启后仍在"""
    nid, project_id = nodes["stop_text"], nodes["project"]
    open_config(automation, nid)
    choose_model(automation, providers["chat"]["id"], "e2e-chat")
    fake.arm_text_stream_gate()
    try:
        _set_prompt_and_wait(automation, nid, "可控慢速 带思考 慢速保留")
        task = _submit_task(automation, project_id, nid, "stop keep")
        assert fake.stream_paused.wait(15), "stop keep slow stream did not pause"
        _wait_task_id(automation, project_id, task["id"], lambda t: t["status"] == "running", "stop keep running")
        wait_for(
            automation,
            f"const p=document.querySelector('[data-id=\"{nid}\"] .markdown-preview');return Boolean(p)&&(p.textContent??'').includes('慢速保留');",
            "stop keep live body",
        )
        wait_selector(automation, "[data-testid=dock-task-action-stop]", "stop keep button")
        click(automation, "[data-testid=dock-task-action-stop]")
        wait_selector(automation, "[data-testid=text-stop-decision-dialog]", "stop keep dialog")
        preview = text_of(automation, "[data-testid=text-stop-decision-preview]")
        assert preview == "慢速保留", preview
        click(automation, "[data-testid=text-stop-decision-keep]")
        wait_selector(automation, "[data-testid=text-stop-decision-dialog]", "stop keep dialog close", absent=True)
        done = _wait_task_id(automation, project_id, task["id"], lambda t: t["status"] == "cancelled", "stop keep cancelled")
        assert done["id"] == task["id"]
        wait_node_lock(automation, nid, locked=False)
        wait_until(lambda: get_node(automation, nid)["text_body"] == "慢速保留", "keep persists partial body")
    finally:
        fake.release_text_stream_gate()
    close_config(automation)


def _queue_restart_v2(
    automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any], key: str, prompt: str
) -> dict[str, Any]:
    nid = nodes[key]
    open_config(automation, nid)
    choose_model(automation, providers["media"]["id"], "MiniMax-H3-Max")
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_config(automation, nid, lambda d: d.get("input_mode") == "first-frame", f"{prompt} first-frame mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, nid, prompt)
    close_config(automation)
    connect_nodes(automation, nodes["image_ref1"], nid)
    open_config(automation, nid)
    wait_config(
        automation,
        nid,
        lambda d: d.get("input_mode") == "first-frame" and any(s.get("role") == "first_frame" for s in d["references"]),
        f"{prompt} ref",
    )
    flush_pending(automation)
    task = _submit_task(automation, nodes["project"], nid, prompt)
    task = _wait_task_id(
        automation, nodes["project"], task["id"], lambda t: t["status"] in ("queued", "running") and bool(t["remote_task_id"]), f"{prompt} queued"
    )
    close_config(automation)
    return {
        "node": nid,
        "task": task["id"],
        "remote": task["remote_task_id"],
        "queries_before": fake.v2_query_count(prompt),
        "prompt": prompt,
    }


def _start_direct_download_task(
    automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any], db_path: Path
) -> dict[str, Any]:
    nid = nodes["direct_image"]
    open_config(automation, nid)
    choose_model(automation, providers["media"]["id"], "MiniMax-H3-Image")
    _set_prompt_and_wait(automation, nid, "直出挂起")
    fake.hold_direct_downloads()
    task = _submit_task(automation, nodes["project"], nid, "direct url hold")
    _wait_task_id(automation, nodes["project"], task["id"], lambda t: t["status"] == "archiving", "direct url archiving", timeout=30.0)
    assert fake.direct_download_started.wait(15), "direct url download did not start"
    rows = db.query_readonly(db_path, "SELECT status,remote_meta_json FROM generation_tasks WHERE id=?", (task["id"],))
    assert rows and rows[0]["status"] == "archiving" and '"direct_output"' in rows[0]["remote_meta_json"], rows
    close_config(automation)
    return {"node": nid, "task": task["id"], "prompt": "直出挂起"}


def _queue_protected_task(
    automation: Automation, fake: FakeProviderServer, providers: dict[str, Any], nodes: dict[str, Any]
) -> dict[str, Any]:
    nid = nodes["protect_video"]
    open_config(automation, nid)
    choose_model(automation, providers["media"]["id"], "MiniMax-H3-Max")
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_config(automation, nid, lambda d: d.get("input_mode") == "text-to-video", "protect task t2v mode")
    _select_video_params(automation, [("分辨率", "480P"), ("时长", "5 秒")])
    _set_prompt_and_wait(automation, nid, "保护态挂起")
    task = _submit_task(automation, nodes["project"], nid, "protect suspend")
    task = _wait_task_id(automation, nodes["project"], task["id"], lambda t: t["status"] == "queued" and bool(t["remote_task_id"]), "protect task queued")
    close_config(automation)
    return {"node": nid, "task": task["id"], "remote": task["remote_task_id"], "queries_before": fake.v2_query_count("保护态挂起")}


def _force_kill_session(session: Any) -> None:
    kill_process_hard(session.process, timeout=5.0)
    session.close(graceful=False)


def _first_phase(
    automation: Automation, _window: int, pid: int, temp_path: Path, env: dict[str, str], fake: FakeProviderServer
) -> dict[str, Any]:
    assert "KUROBAKO_E2E_DRIVER" not in env and env.get("KUROBAKO_LOOPBACK_ONLY") == "1"
    artifacts = temp_path / "artifacts"
    artifacts.mkdir(exist_ok=True)
    project_id = create_project(automation, "生产装配全链路")
    providers = _configure_providers(automation, fake)
    nodes = _create_workspace_nodes(automation, artifacts)
    nodes["project"] = project_id

    _smoke_media_and_llm(automation, fake, providers, nodes)
    _flow_text_stop_keep(automation, fake, providers, nodes)

    ra = _queue_restart_v2(automation, fake, providers, nodes, "restart_a", "重启接回")
    rb = _queue_restart_v2(automation, fake, providers, nodes, "restart_b", "重启过期")
    assert fake.v2_create_count("重启接回") == 1 and fake.v2_create_count("重启过期") == 1
    direct = _start_direct_download_task(automation, fake, providers, nodes, db.database_path_for_pid(pid))
    flush_pending(automation)
    return {
        "project": project_id,
        "ref1_asset": nodes["image_ref1_asset"],
        "text_node": nodes["text"],
        "stop_text": nodes["stop_text"],
        "protect_node": nodes["protect_video"],
        "restart_a": ra,
        "restart_b": rb,
        "direct": direct,
        "providers": {key: value["id"] for key, value in providers.items()},
    }


def _restart_phase(
    automation: Automation, _window: int, _pid: int, state: dict[str, Any], env: dict[str, str],
    fake: FakeProviderServer, ctx: SuiteContext,
) -> dict[str, Any]:
    assert "KUROBAKO_E2E_DRIVER" not in env and env.get("KUROBAKO_LOOPBACK_ONLY") == "1"
    pstate = provider_lib.providers_state(automation)
    assert pstate["status"] == "ready" and len(pstate["providers"]) == 2, pstate

    project_id = state["project"]
    open_project(automation, project_id)
    ra, rb = state["restart_a"], state["restart_b"]

    # 1. 复用远端句柄续查归档，不重复提交
    rec = _wait_task_id(automation, project_id, ra["task"], lambda t: t["status"] == "succeeded", "remote handle recovery", timeout=90.0)
    exp = _wait_task_id(automation, project_id, rb["task"], lambda t: t["status"] == "failed", "expired handle failure", timeout=90.0)
    assert rec["remote_task_id"] == ra["remote"] and exp["remote_task_id"] == rb["remote"]
    assert fake.v2_create_count("重启接回") == 1 and fake.v2_create_count("重启过期") == 1
    assert fake.v2_query_count("重启接回") > ra["queries_before"] and fake.v2_query_count("重启过期") > rb["queries_before"]

    wait_node_lock(automation, ra["node"], locked=False)
    wait_node_lock(automation, rb["node"], locked=False)
    versions = wait_until(
        lambda: v if len(v := _node_versions(automation, ra["node"])) == 1 and v[0].get("media", {}).get("media_url") else None,
        "recovered video version",
        timeout=60.0,
    )
    rec_node = get_node(automation, ra["node"])
    assert rec_node["selected_version_id"] == versions[0]["id"] and rec_node["current_asset_id"] == versions[0]["output_asset_id"]
    meta = _asset_metadata(automation, rec_node["current_asset_id"])
    assert meta and meta["model_id"] == "MiniMax-H3-Max" and meta["input_mode"] == "first-frame", meta
    assert len(meta["inputs"]) == 1 and meta["inputs"][0]["input_asset_id"] == state["ref1_asset"], meta

    # 2. 远端句柄过期 404 反馈并重提成功
    assert exp["error_code"] == "task_expired_or_not_found", exp
    open_config(automation, rb["node"])
    wait_for(
        automation,
        f"const f=document.querySelector('[data-testid=task-failure-guidance-{rb['task']}]');return Boolean(f)&&(f.textContent.includes('不存在')||f.textContent.includes('过期'));",
        "expired feedback",
    )
    resubmitted = _submit_task(automation, project_id, rb["node"], "expired resubmit")
    wait_until(lambda: fake.v2_create_count("重启过期") == 2, "resubmit v2 create")
    fake.complete_v2("重启过期")
    _wait_task_id(automation, project_id, resubmitted["id"], lambda t: t["status"] == "succeeded", "expired task resubmit", timeout=30.0)
    assert fake.v2_create_count("重启过期") == 2
    wait_node_lock(automation, rb["node"], locked=False)
    close_config(automation)

    # 3. 同步直出中断后跨重启续下归档
    ds = state["direct"]
    direct = _wait_task_id(automation, project_id, ds["task"], lambda t: t["status"] == "succeeded", "direct url resume archive", timeout=60.0)
    assert direct["error_code"] == "", direct
    wait_node_lock(automation, ds["node"], locked=False)
    direct_versions = wait_until(
        lambda: v if len(v := _node_versions(automation, ds["node"])) == 1 and v[0].get("media", {}).get("media_url") else None,
        "direct url archived version",
        timeout=30.0,
    )
    assert get_node(automation, ds["node"])["current_asset_id"] == direct_versions[0]["output_asset_id"]
    assert fake.direct_download_attempts >= 2, fake.direct_download_attempts

    # 4. 验证流式停止 keep 与 LLM 冒烟正文跨重启仍在
    assert get_node(automation, state["text_node"])["text_body"] == "第一版正文"
    assert get_node(automation, state["stop_text"])["text_body"] == "慢速保留"

    protect = _queue_protected_task(
        automation,
        fake,
        providers={"media": {"id": state["providers"]["media"]}},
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
    pstate = provider_lib.providers_state(automation)
    assert pstate["status"] == "read_only_protected" and pstate["providers"] == [], pstate

    task = _get_project_task(automation, state["project"], protect["task"])
    assert task is not None and task["status"] == "queued" and task["remote_task_id"] == protect["remote"] and task["protected_mode"] is True, task
    assert set(task["allowed_actions"]) == {"open_settings", "abandon"}, task

    # 用检查设置页保护提示承担自然观察窗口（替代 1.2s 固定死等）后再核对请求计数未增长
    open_provider_manager(automation)
    wait_selector(automation, "[data-testid=providers-protection-banner]", "protection banner")
    assert "只读保护态" in text_of(automation, "[data-testid=providers-protection-banner]")
    close_settings(automation)

    assert fake.v2_query_count("保护态挂起") == protect["queries_before"], "protected mode must not poll remote task"
    assert fake.v2_create_count("保护态挂起") == 1
    rows = db.query_readonly(
        db.database_path_for_pid(pid),
        "SELECT next_poll_at,status,error_code,remote_task_id FROM generation_tasks WHERE id=?",
        (protect["task"],),
    )
    assert rows and rows[0]["next_poll_at"] == 0 and rows[0]["status"] == "queued" and rows[0]["remote_task_id"] == protect["remote"], rows
    assert b"broken" in (providers_directory / "providers.json").read_bytes()

    # 修复主文件并 ReloadProviders 接续归档且不重复提交
    provider_lib.write_providers_config_at(providers_directory, original_primary)
    fake.complete_v2("保护态挂起")
    reloaded = mygo_call(automation, "Generation.ReloadProviders")
    assert reloaded["status"] == "ready" and any(p["id"] == state["providers"]["media"] for p in reloaded["providers"]), reloaded
    done = _wait_task_id(automation, state["project"], protect["task"], lambda t: t["status"] == "succeeded", "protected task resumes archive", timeout=60.0)
    assert done["remote_task_id"] == protect["remote"]
    assert fake.v2_create_count("保护态挂起") == 1
    assert fake.v2_query_count("保护态挂起") > protect["queries_before"]

    open_project(automation, state["project"])
    wait_node_lock(automation, protect["node"], locked=False)
    versions = wait_until(
        lambda: v if len(v := _node_versions(automation, protect["node"])) == 1 and v[0].get("media", {}).get("media_url") else None,
        "protected task archived version",
        timeout=30.0,
    )
    assert get_node(automation, protect["node"])["current_asset_id"] == versions[0]["output_asset_id"]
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
            queued_markers=("重启接回", "重启过期", "保护态挂起"),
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
