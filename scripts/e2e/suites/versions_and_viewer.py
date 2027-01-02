"""域 7：多版本音频抽屉抢占、版本切换与撤销、拖出独立节点、跳过已删参考应用与重启持久化"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from e2e import dom, harness, providers


REQUIRED_CAPABILITIES: tuple[str, ...] = (harness.CAP_TRUSTED_INPUT,)
from e2e.fake_provider import FakeProviderServer
from e2e.media_fixtures import write_png
from e2e.undo_flow import (
    click_receipt_undo_and_wait_notice,
    el_click as _el_click,
    switch_version as _switch_version,
    verify_panel_undo_after_version_switch,
    verify_receipt_redo_shortcut_loop,
    wait_receipt_icon_label,
)
from e2e.version_branch_flow import (
    generate_version as _generate_version,
    node_versions as _node_versions,
    open_config as _open_config,
    verify_version_branch_to_node as _verify_version_branch_to_node,
)


def _ensure_minimax(automation: harness.Automation, base_url: str) -> str:
    return providers.ensure_minimax_provider(
        automation,
        base_url=base_url,
        name="MiniMax 验收账号",
        models=("speech-2.8-turbo", "image-01"),
    )


def _open_viewer_card(automation: harness.Automation, node_id: str) -> None:
    r = dom.rect_of(automation, f'[data-id="{node_id}"] .node-main-card')
    dom.double_click(
        automation,
        f'[data-id="{node_id}"] .node-main-card',
        point=(r["left"] + r["width"] * 0.82, r["top"] + r["height"] * 0.18),
    )
    dom.wait_selector(automation, "[aria-label=媒体查看器]", "media viewer")


def _delete_project_asset(automation: harness.Automation, asset_id: str, *, confirm_detach: bool = False) -> None:
    dom.open_library(automation, "assets")
    dom.click(automation, "[data-testid=library-filter-image]")
    sel = f"[data-testid=library-asset-{asset_id}]"
    dom.wait_selector(automation, sel, "library asset card")
    menu_trigger = f"[data-testid=library-asset-menu-{asset_id}]"
    dom.wait_selector(automation, menu_trigger, "library asset menu trigger")
    automation.eval(f"document.querySelector({json.dumps(menu_trigger)}).click();return true;")
    delete_item = f"[data-testid=library-asset-context-delete-{asset_id}]"
    dom.wait_selector(automation, delete_item, "library asset delete item")
    dom.click(automation, delete_item)
    harness.wait_for(
        automation,
        f"return document.querySelector({json.dumps(delete_item)})?.textContent?.trim()==='确认删除';",
        "library asset confirm delete item",
    )
    dom.click(automation, delete_item)
    if confirm_detach:
        harness.wait_for(
            automation,
            "return document.querySelector('[data-testid=asset-usage-dialog]')?.dataset.tier==='2';",
            "tier 2 deletion dialog",
        )
        dom.click(automation, "[data-testid=confirm-detach-delete]")
    dom.wait_selector(automation, sel, "library asset deleted", absent=True)
    dom.close_library(automation)


def _handle_config_overwrite(
    automation: harness.Automation, source_label: str, label: str, fragments: tuple[str, ...], *, accept: bool
) -> None:
    harness.wait_for(
        automation,
        "const d=document.querySelector('[data-testid=config-overwrite-dialog]'),c=document.querySelector('[data-testid=config-overwrite-confirm]');"
        "return Boolean(d)&&d.contains(document.activeElement)&&Boolean(c)&&!c.disabled;",
        label,
        timeout=20.0,
    )
    state = automation.eval(
        "const d=document.querySelector('[data-testid=config-overwrite-dialog]');"
        "return {source:d.querySelector('.config-overwrite-source')?.textContent?.trim()??'',"
        "summary:d.querySelector('.config-overwrite-summary')?.textContent??''};"
    )
    assert source_label in state["source"], state
    for frag in fragments:
        assert frag in state["summary"], (frag, state)
    dom.click(automation, "[data-testid=config-overwrite-confirm]" if accept else "[data-testid=config-overwrite-cancel]")
    dom.wait_selector(automation, "[data-testid=config-overwrite-dialog]", f"{label} close", absent=True)


def _verify_audio_drawer_preemption(
    automation: harness.Automation, provider_id: str, ctx: harness.SuiteContext
) -> tuple[str, list[dict[str, Any]]]:
    """真实音频抽屉试听与主卡播放相互抢占，收起抽屉不中断主卡播放"""
    audio_id = dom.add_node_at(automation, "audio", 620, 150)
    _open_config(automation, audio_id)
    dom.choose_model(automation, provider_id, "speech-2.8-turbo")
    dom.set_prompt(automation, "音频版本一")
    dom.wait_config(automation, audio_id, lambda d: dom.config_prompt_text(d) == "音频版本一", "audio v1 prompt")
    _generate_version(automation, audio_id, 1, "audio v1")
    dom.set_prompt(automation, "音频版本二")
    dom.wait_config(automation, audio_id, lambda d: dom.config_prompt_text(d) == "音频版本二", "audio v2 prompt")
    audio_versions = _generate_version(automation, audio_id, 2, "audio v2")
    audio_v1 = audio_versions[0]
    dom.close_config(automation)

    dom.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{audio_id}]", "audio version drawer")
    main_sel = f'[data-id="{audio_id}"] .node-main-card audio'
    track_sel = f'[data-testid=audio-version-drawer-{audio_id}] .audio-version-track[data-version-id="{audio_v1["id"]}"] audio'

    # 按需挂载：未试听前抽屉不预挂载 <audio>
    assert automation.eval(f"return document.querySelectorAll('[data-testid=audio-version-drawer-{audio_id}] audio').length;") == 0
    dom.real_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(
        automation,
        f"const a=document.querySelector({json.dumps(track_sel)});return Boolean(a)&&!a.paused&&a.currentTime>0;",
        "audio audition play",
    )
    ctx.capture_scene(automation, "02-audio-version-drawer-and-dock.png")

    automation.eval(
        f"const m=document.querySelector({json.dumps(main_sel)}),t=document.querySelector({json.dumps(track_sel)});"
        "m.loop=true;t.loop=true;m.currentTime=0;t.currentTime=0;window.__mainAud=m;window.__trackAud=t;return true;"
    )
    harness.wait_for(automation, "return window.__mainAud.readyState>=1 && window.__trackAud.readyState>=1;", "main audio ready")
    for btn, cond, lbl in (
        (f"[data-testid=audio-play-{audio_id}]", "!m.paused && m.currentTime>0 && t.paused", "main preempts track"),
        (f"[data-testid=version-audio-play-{audio_v1['id']}]", "!t.paused && t.currentTime>0 && m.paused", "track preempts main"),
        (f"[data-testid=audio-play-{audio_id}]", "!m.paused && m.currentTime>0 && t.paused", "main reclaims before collapse"),
    ):
        dom.real_click(automation, btn)
        harness.wait_for(automation, f"const m=window.__mainAud,t=window.__trackAud;return {cond};", lbl)

    dom.click(automation, f"[data-testid=version-collapse-{audio_id}]")
    harness.wait_for(
        automation,
        f"const m=document.querySelector({json.dumps(main_sel)});"
        f"return !document.querySelector('[data-testid=audio-version-drawer-{audio_id}]')&&!window.__trackAud.isConnected&&Boolean(m)&&!m.paused;",
        "main keeps playing after drawer collapse",
    )
    automation.eval(f"const m=document.querySelector({json.dumps(main_sel)});if(m){{m.loop=false;m.pause();}}return true;")
    return audio_id, audio_versions


def _assert_controls_clickable(automation: harness.Automation, selectors: list[str], label: str) -> None:
    """轻量 elementFromPoint 命中检查（替代独立窄视口进程）"""
    result = automation.eval(
        f"return {json.dumps(selectors)}.map(sel=>{{"
        "const el=document.querySelector(sel);if(!el)return {sel,ok:false,reason:'missing'};"
        "const r=el.getBoundingClientRect();if(r.width<=0||r.height<=0)return {sel,ok:false,reason:'empty'};"
        "const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);"
        "return {sel,ok:Boolean(hit&&el.contains(hit))};});"
    )
    assert all(item["ok"] for item in result), (label, result)


def _verify_image_versions_branch_and_metadata(
    automation: harness.Automation,
    project_id: str,
    provider_id: str,
    temp_path: Path,
    env: dict[str, str],
    ctx: harness.SuiteContext,
) -> dict[str, Any]:
    text_source = dom.add_node_at(automation, "text", 150, 430)
    image_id = dom.add_node_at(automation, "image", 430, 430)
    reference_node = dom.add_node_at(automation, "image", 710, 430)
    dom.open_text_editor(automation, text_source)
    dom.type_in_editor(automation, "版本一的文本引用")
    dom.close_text_editor(automation)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(text_source)})).text_body.includes('版本一的文本引用');",
        "text source body",
    )

    ref_name = "deleted-reference.png"
    ref_path = write_png(temp_path / "media" / ref_name, 320, 180, (81, 132, 173))
    ref_asset = dom.import_node_media(automation, reference_node, ref_path)

    _open_config(automation, image_id)
    dom.choose_model(automation, provider_id, "image-01")
    dom.click_text(automation, ".configuration-mode-tabs button", "参考生图")
    dom.wait_config(automation, image_id, lambda d: d["input_mode"] == "reference", "image reference mode")
    dom.set_prompt(automation, "版本一提示词")
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "版本一提示词", "image v1 prompt")
    dom.close_config(automation)

    dom.connect_nodes(automation, text_source, image_id)
    dom.wait_edges_and_refs(automation, 1, {image_id: 1})

    _open_config(automation, image_id)
    dom.click(automation, "[aria-label=添加参考素材]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker")
    dom.click(automation, "[data-testid=reference-tab-project]")
    dom.wait_selector(automation, f"[data-testid=reference-asset-{ref_asset}]", "project reference asset")
    dom.click(automation, f"[data-testid=reference-asset-{ref_asset}]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker close", absent=True)
    dom.wait_config(
        automation,
        image_id,
        lambda d: any(r["kind"] == "independent_asset" and r["asset_id"] == ref_asset for r in d["references"]),
        "image independent ref",
    )
    dom.insert_prompt_ref(automation, "版本一")
    dom.insert_prompt_ref(automation, "deleted")
    dom.wait_config(automation, image_id, lambda d: len(dom.config_prompt_refs(d)) == 2, "image v1 structured refs")
    image_v1 = _generate_version(automation, image_id, 1, "image v1")[0]

    ref_slot_id = next(s["id"] for s in dom.get_config(automation, image_id)["references"] if s.get("asset_id") == ref_asset)
    _el_click(automation, f'[data-testid=prompt-ref-pill][data-slot-id="{ref_slot_id}"] [data-testid=prompt-ref-remove]')
    dom.wait_config(automation, image_id, lambda d: len(dom.config_prompt_refs(d)) == 1, "remove asset prompt ref")
    _el_click(automation, f'[data-slot-asset="{ref_asset}"] .reference-slot-remove')
    dom.wait_config(automation, image_id, lambda d: all(r["kind"] != "independent_asset" for r in d["references"]), "remove independent ref")
    dom.set_prompt(automation, "版本二提示词")
    if not dom.exists(automation, "[data-testid=configuration-toggle-prompt_optimizer]"):
        dom.click(automation, "[data-testid=configuration-parameters-trigger]")
        dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "parameter popover prompt_optimizer")
    dom.click(automation, "[data-testid=configuration-toggle-prompt_optimizer]")
    if dom.exists(automation, "[data-testid=configuration-parameter-popover]"):
        dom.click(automation, "[data-testid=configuration-parameters-trigger]")
        dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "parameter popover close", absent=True)
    dom.wait_config(
        automation,
        image_id,
        lambda d: dom.config_prompt_text(d) == "版本二提示词" and d["params"].get("prompt_optimizer") == "true",
        "image v2 config",
    )
    image_v1, image_v2 = _generate_version(automation, image_id, 2, "image v2")

    # 1. 版本切换应用配置 + 面板撤销 + 回执按钮撤销 + 快捷键重做闭环
    verify_panel_undo_after_version_switch(automation, image_id, image_v1, image_v2, ref_asset=ref_asset, ref_name=ref_name)
    _switch_version(automation, image_id, image_v1, True, "image switch for receipt undo", ("版本二提示词", "版本一提示词", ref_name))
    wait_receipt_icon_label(automation, "已切换至 V1 并应用配置", "撤销版本切换与配置应用", "receipt ready for undo button")
    # _switch_version 会保持版本条展开，收起按钮 version-collapse-* 才是当前可见交互入口
    _assert_controls_clickable(
        automation,
        ["[data-testid=configuration-generate]", "[data-testid=undo-config-apply]", f"[data-testid=version-collapse-{image_id}]"],
        "main flow generate/undo/version strip clickable",
    )
    click_receipt_undo_and_wait_notice(automation, "已撤销版本切换与配置应用", "receipt undo button")
    harness.wait_until(
        lambda: dom.get_node(automation, image_id)["selected_version_id"] == image_v2["id"]
        and dom.config_prompt_text(cfg := dom.get_config(automation, image_id)) == "版本二提示词"
        and cfg["params"].get("aspect_ratio") == "4:3"
        and all(r["kind"] != "independent_asset" for r in cfg["references"]),
        "receipt undo button reverts version and config",
        timeout=20.0,
    )
    verify_receipt_redo_shortcut_loop(automation, image_id, image_v1, "版本一提示词", ref_asset, image_v2, "版本二提示词", "4:3", env)
    dom.close_config(automation)

    # 2. 在删除参考素材之前执行 1 次真实指针图片版本条拖出独立节点，核验历史配方与存活引用
    drag_img_id = _verify_version_branch_to_node(automation, project_id, provider_id, image_id, image_v1, ref_asset, env)

    # 3. 解除分支节点对 ref_asset 的活跃草稿槽位后删除参考素材，进入二级元数据分离删除流程
    _open_config(automation, drag_img_id)
    drag_slot_id = next(s["id"] for s in dom.get_config(automation, drag_img_id)["references"] if s.get("asset_id") == ref_asset)
    _el_click(automation, f'[data-testid=prompt-ref-pill][data-slot-id="{drag_slot_id}"] [data-testid=prompt-ref-remove]')
    dom.wait_config(
        automation,
        drag_img_id,
        lambda d: all(t.get("slot_id") != drag_slot_id for t in dom.config_prompt_refs(d)),
        "remove branched prompt ref",
    )
    _el_click(automation, f'[data-slot-asset="{ref_asset}"] .reference-slot-remove')
    dom.wait_config(
        automation,
        drag_img_id,
        lambda d: all(r.get("asset_id") != ref_asset for r in d["references"]),
        "detach branched node ref slot",
    )
    dom.close_config(automation)

    dom.node_context(automation, reference_node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{reference_node}"]', "ref node deleted", absent=True)
    _delete_project_asset(automation, ref_asset, confirm_detach=True)
    _open_config(automation, image_id)
    _switch_version(automation, image_id, image_v1, False, "switch v1 for metadata viewer")
    dom.close_config(automation)

    _open_viewer_card(automation, image_id)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "viewer metadata toggle")
    dom.click(automation, "[data-testid=viewer-metadata-toggle]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "viewer metadata panel")
    panel_text = dom.text_of(automation, "[data-testid=viewer-metadata-panel]")
    assert "版本一提示词" in panel_text and ref_name in panel_text and dom.exists(automation, "[data-testid^=metadata-input-removed-]"), panel_text
    assert dom.exists(automation, "[data-testid^=metadata-input-removed-]:disabled")
    assert dom.text_of(automation, "[data-testid=viewer-prompt-ref-invalid]") == "@deleted-reference", panel_text
    ctx.capture_scene(automation, "03-viewer-metadata-apply.png")

    dom.click(automation, "[data-testid=viewer-apply-config]")
    _handle_config_overwrite(automation, "版本 V1", "viewer apply confirm", ("版本二提示词", "版本一提示词", ref_name, "已删除"), accept=True)
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=viewer-apply-feedback]')?.textContent.includes('已应用配置')&&!!document.querySelector('[data-testid=viewer-apply-undo]');",
        "viewer apply feedback and undo",
    )
    dom.close_viewer(automation)
    harness.wait_for(
        automation,
        "const t=document.querySelector('[data-testid=config-apply-notice]')?.textContent??'';return t.includes('已应用 V1 配置')&&t.includes('已跳过 1 项已删除参考');",
        "viewer config apply notice handoff",
    )

    reapplied = dom.get_config(automation, image_id)
    assert dom.config_prompt_text(reapplied) == "版本一提示词" and reapplied["params"].get("prompt_optimizer") == "false", reapplied
    assert all(s["kind"] != "independent_asset" for s in reapplied["references"])
    assert any(s.get("source_node_id") == text_source for s in reapplied["references"]), reapplied
    assert any(t.get("fallback_label") == "deleted-reference" for t in dom.config_prompt_refs(reapplied)), reapplied
    return {
        "text_source": text_source,
        "image_id": image_id,
        "drag_img_id": drag_img_id,
        "selected_version": image_v1["id"],
        "current_asset": image_v1["output_asset_id"],
    }


def run(ctx: harness.SuiteContext) -> None:
    """运行域 7 桌面无头验收（多版本音频抢占、版本切换与撤销、拖出独立节点、跳过已删参考应用与跨重启持久化）"""
    with FakeProviderServer() as fake:

        def run_first(
            automation: harness.Automation, _window: int, _pid: int, temp_path: Path, env: dict[str, str]
        ) -> dict[str, Any]:
            project_id = dom.create_project(automation, "多版本与查看器验收")
            provider_id = _ensure_minimax(automation, fake.base_url)
            dom.click(automation, "[data-testid=zoom-level]")
            harness.wait_for(
                automation,
                "return Math.abs(Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)-1)<0.01;",
                "zoom 1.0",
            )
            audio_id, audio_versions = _verify_audio_drawer_preemption(automation, provider_id, ctx)
            img_state = _verify_image_versions_branch_and_metadata(automation, project_id, provider_id, temp_path, env, ctx)
            dom.flush_pending(automation)
            ctx.capture_scene(automation, "04-before-restart.png")
            automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true;")
            automation.menu("文件", "退出 Kurobako")
            return {
                "project": project_id,
                "audio": audio_id,
                "audio_versions": [v["id"] for v in audio_versions],
                **img_state,
            }

        def run_restart(
            automation: harness.Automation, _window: int, _pid: int, state: dict[str, Any], _temp_path: Path, _env: dict[str, str]
        ) -> None:
            dom.open_project(automation, state["project"])
            dom.wait_selector(automation, f'[data-id="{state["image_id"]}"]', "restart image node")
            dom.wait_selector(automation, f'[data-id="{state["text_source"]}"]', "restart text node")
            dom.wait_selector(automation, f'[data-id="{state["drag_img_id"]}"]', "restart branched image node")

            rec = dom.get_node(automation, state["image_id"])
            assert rec["selected_version_id"] == state["selected_version"] and rec["current_asset_id"] == state["current_asset"]
            assert dom.config_prompt_text(dom.get_config(automation, state["image_id"])) == "版本一提示词"
            assert f"{state['text_source']}->{state['image_id']}" in dom.canvas_edges(automation)
            assert [v["id"] for v in _node_versions(automation, state["audio"])] == state["audio_versions"]

            dom.click(automation, f"[data-testid=version-trigger-{state['audio']}]")
            dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{state['audio']}]", "restart audio version drawer")
            dom.wait_settled(automation, f"[data-testid=audio-version-drawer-{state['audio']}]", "restart audio version drawer settled")
            ctx.capture_screenshot(automation)
            dom.flush_pending(automation)
            automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true;")
            automation.menu("文件", "退出 Kurobako")

        harness.run_two_phase_suite(ctx, run_first, run_restart)
