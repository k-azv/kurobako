"""域 5 桌面 E2E：全局资源库跨项目复用（共享物理 Blob）、SavedPrompt、删项目存活与末引用回收"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from e2e import providers
from e2e.db import database_path_for_pid
from e2e.dom import (
    add_node,
    back_to_projects,
    click,
    click_text,
    close_config,
    close_library,
    close_viewer,
    config_prompt_text,
    create_project,
    double_click,
    get_config,
    get_node,
    import_node_media,
    install_native_responses,
    mygo_call,
    node_context,
    open_library,
    open_project,
    open_viewer,
    set_input,
    wait_config,
    wait_selector,
)
from e2e.harness import Automation, SuiteContext, run_two_phase_suite, wait_for, wait_until
from e2e.media_fixtures import wait_export_bytes, write_png


REQUIRED_CAPABILITIES: tuple[str, ...] = ()


def _library_snapshot(automation: Automation, scope: str, project_id: str = "") -> dict[str, Any]:
    return mygo_call(automation, "Library.ListLibrary", scope, project_id)


def _find_named(values: list[dict[str, Any]], name: str) -> dict[str, Any]:
    for item in values:
        if item["name"] == name:
            return item
    raise AssertionError(f"missing item {name!r}")


def _media_files(media_root: Path) -> set[str]:
    return {str(p.relative_to(media_root)) for p in media_root.rglob("*") if p.is_file()}


def _open_tab(automation: Automation, scope: str) -> None:
    open_library(automation, scope)
    if scope in ("project", "global"):
        wait_selector(automation, "[data-testid=library-folder-root][aria-current=location]", f"{scope} root active")


def _open_popup_menu(automation: Automation, trigger_selector: str) -> None:
    wait_selector(automation, trigger_selector, f"menu trigger {trigger_selector}")
    automation.eval(
        f"const el=document.querySelector({json.dumps(trigger_selector)});"
        f"if(!el)throw new Error('missing '+{json.dumps(trigger_selector)});el.click();return true;"
    )
    wait_selector(automation, ".ui-menu-popup [role=menuitem]", "popup menu")


def _click_popup_item(automation: Automation, label: str) -> None:
    wait_for(
        automation,
        f"return [...document.querySelectorAll('.ui-menu-popup [role=menuitem]')].some(el=>el.textContent.trim()==={json.dumps(label)});",
        f"menu item {label}",
    )
    click_text(automation, ".ui-menu-popup [role=menuitem]", label)


def _record_metadata(
    automation: Automation,
    project_id: str,
    output_asset_id: str,
    input_asset: dict[str, Any],
    provider_id: str,
    model_id: str,
    prompt: str,
) -> None:
    payload = {
        "asset_id": output_asset_id,
        "project_id": project_id,
        "provider_id": provider_id,
        "model_id": model_id,
        "input_mode": "reference",
        "prompt": [{"type": "text", "text": prompt}],
        "params_json": '{"duration":"5"}',
        "created_at": 0,
        "inputs": [
            {
                "slot_index": 0,
                "role": "reference",
                "kind": "image",
                "name": "全局参考.png",
                "input_asset_id": input_asset["id"],
                "input_blob_id": input_asset["blob_id"],
                "removed": False,
            }
        ],
    }
    mygo_call(automation, "Assets.RecordAssetMetadata", payload)


def _clear_selection(automation: Automation) -> None:
    automation.eval(
        "const p=document.querySelector('.react-flow__pane'),r=p.getBoundingClientRect();"
        "p.setPointerCapture=()=>{};p.releasePointerCapture=()=>{};"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true,clientX:r.left+12,clientY:r.top+12};"
        "p.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1}));"
        "p.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0}));"
        "p.dispatchEvent(new MouseEvent('click',b));return true;"
    )
    wait_for(automation, "return document.querySelectorAll('.react-flow__node.selected').length===0;", "selection cleared")


def _first_phase(
    automation: Automation, _window: int, pid: int, temp_path: Path, _env: dict[str, str], ctx: SuiteContext
) -> dict[str, Any]:
    project_a = create_project(automation, "Resource Library A")
    p1 = providers.create_minimax_provider(automation, "主媒体供应商", models=("image-01",))["id"]
    fixtures = temp_path / "fixtures"
    output_path = write_png(fixtures / "output.png", 12, 8, (77, 126, 168))
    global_path = write_png(fixtures / "global-shared.png", 10, 10, (124, 178, 112))
    media_root = database_path_for_pid(pid).parent / "media"

    # 1. 构造 1 个全局媒体 + 1 个 SavedPrompt（附带存活引用）
    _open_tab(automation, "global")
    install_native_responses(automation, {"MediaFiles.ChooseMedia": str(global_path)})
    click(automation, "[data-testid=library-import-media]")
    global_item = wait_until(
        lambda: _find_named(_library_snapshot(automation, "global")["asset_items"], global_path.name),
        "global media imported",
    )
    ctx.capture_scene(automation, "kurobako-scene-07-library-modal.png")
    close_library(automation)

    ref_asset = mygo_call(automation, "Assets.ImportMediaFile", project_a, str(global_path))
    output_node = add_node(automation, "image")
    output_asset_id = import_node_media(automation, output_node, output_path)
    model_id = get_config(automation, output_node)["model_id"]
    _record_metadata(automation, project_a, output_asset_id, ref_asset, p1, model_id, "跨项目复用镜头提示词")
    wait_until(lambda: get_node(automation, output_node)["media"].get("has_metadata") is True, "output metadata recorded")

    node_context(automation, output_node, "node-context-save-prompt")
    wait_selector(automation, "[data-testid=save-prompt-dialog]", "save prompt dialog")
    set_input(automation, "save-prompt-name", "全局复用提示词")
    click(automation, "[data-testid=save-prompt-scope-global]")
    click(automation, "[data-testid=save-prompt-submit]")
    wait_selector(automation, "[data-testid=save-prompt-dialog]", "save prompt close", absent=True)
    saved_prompt = wait_until(
        lambda: _find_named(_library_snapshot(automation, "global")["prompts"], "全局复用提示词"),
        "saved prompt created",
    )
    assert len(saved_prompt["attachments"]) == 1, saved_prompt

    # 2. 跨项目 B 复用共享同一物理 Blob 不新增文件 + 原生导出逐字节核对
    project_b = create_project(automation, "Resource Library B")
    files_before_b = _media_files(media_root)

    _open_tab(automation, "global")
    double_click(automation, f"[data-testid=library-item-{global_item['id']}]")
    open_viewer(automation)
    export_path = fixtures / "global-export.png"
    install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(export_path)})
    click(automation, "[data-testid=media-viewer] [aria-label=另存为]")
    wait_export_bytes(export_path, global_path.read_bytes())
    close_viewer(automation)

    # 通过引用选择器引用全局媒体，确认物理 Blob 文件集合不变
    click(automation, "[data-testid=library-tab-global]")
    close_library(automation)
    ref_target = add_node(automation, "image")
    from e2e.dom import open_config

    open_config(automation, ref_target)
    click_text(automation, ".configuration-mode-tabs button", "参考生图")
    wait_config(automation, ref_target, lambda d: d.get("input_mode") == "reference", "reference mode")
    click(automation, "[aria-label=添加参考素材]")
    wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker")
    click(automation, "[data-testid=reference-tab-library]")
    wait_selector(automation, f"[data-testid=reference-library-item-{global_item['id']}]", "global item in picker")
    click(automation, f"[data-testid=reference-library-item-{global_item['id']}]")
    wait_config(automation, ref_target, lambda d: any(s["kind"] == "independent_asset" for s in d["references"]), "library ref applied")
    reused_asset_id = next(s["asset_id"] for s in get_config(automation, ref_target)["references"] if s["kind"] == "independent_asset")
    assert mygo_call(automation, "Assets.GetAsset", reused_asset_id)["blob_id"] == global_item["blob_id"]
    assert _media_files(media_root) == files_before_b
    close_config(automation)

    # 无选中应用 SavedPrompt 自动建节点
    _clear_selection(automation)
    _open_tab(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
    click(automation, "[data-testid=library-item-filter-prompts]")
    ctx.capture_scene(automation, "kurobako-scene-09-library.png")
    click(automation, f"[data-testid=library-prompt-apply-{saved_prompt['id']}]")
    wait_selector(automation, "[data-testid=library-modal]", "library closed on prompt apply", absent=True)
    prompt_target = wait_until(
        lambda: next(
            (n["node"]["id"] for n in mygo_call(automation, "Projects.GetCanvas", project_b)["nodes"] if n["node"]["id"] != ref_target),
            None,
        ),
        "auto node created from saved prompt",
    )
    wait_config(
        automation,
        prompt_target,
        lambda d: config_prompt_text(d) == "跨项目复用镜头提示词" and len(d["references"]) == 1,
        "saved prompt applied to new node",
    )
    close_config(automation)

    # 3. 准备独立清理样本后删除项目 A，确认全局库存活
    cleanup_src = write_png(fixtures / "cleanup.png", 4, 3, (37, 91, 142))
    files_before_cleanup = _media_files(media_root)
    cleanup_item = mygo_call(
        automation,
        "Library.ImportMediaFile",
        {"scope": "global", "project_id": "", "folder_id": "", "name": "清理素材", "source_path": str(cleanup_src)},
    )
    new_files = _media_files(media_root) - files_before_cleanup
    assert len(new_files) == 1, new_files
    cleanup_blob_path = str(media_root / next(iter(new_files)))
    assert Path(cleanup_blob_path).is_file()

    back_to_projects(automation)
    mygo_call(automation, "Projects.DeleteProject", project_a)
    wait_selector(automation, f"[data-testid=project-card-{project_a}]", "project A deleted", absent=True)
    automation.menu("文件", "退出 Kurobako")
    return {
        "project_b": project_b,
        "prompt_target": prompt_target,
        "global_item_id": global_item["id"],
        "saved_prompt_id": saved_prompt["id"],
        "cleanup_item_id": cleanup_item["id"],
        "cleanup_blob_path": cleanup_blob_path,
    }


def _restart_phase(
    automation: Automation, _window: int, _pid: int, state: dict[str, Any], _temp_path: Path, _env: dict[str, str]
) -> None:
    open_project(automation, state["project_b"])
    config = get_config(automation, state["prompt_target"])
    assert config_prompt_text(config) == "跨项目复用镜头提示词" and len(config["references"]) == 1, config

    global_snap = _library_snapshot(automation, "global")
    assert any(i["id"] == state["global_item_id"] for i in global_snap["asset_items"])
    assert any(p["id"] == state["saved_prompt_id"] for p in global_snap["prompts"])
    assert any(i["id"] == state["cleanup_item_id"] for i in global_snap["asset_items"])

    # 4. 重启后删除最后一个持有者立即回收物理 Blob
    _open_tab(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
    click(automation, "[data-testid=library-item-filter-assets]")
    cid = state["cleanup_item_id"]
    wait_selector(automation, f"[data-testid=library-item-{cid}]", "cleanup item after restart")
    assert Path(state["cleanup_blob_path"]).is_file()
    _open_popup_menu(automation, f"[data-testid=library-item-menu-{cid}]")
    _click_popup_item(automation, "删除")
    _click_popup_item(automation, "确认删除")
    wait_selector(automation, f"[data-testid=library-item-{cid}]", "cleanup item removed", absent=True)
    wait_until(lambda: not Path(state["cleanup_blob_path"]).exists(), "physical blob deleted from disk")
    close_library(automation)
    automation.menu("文件", "退出 Kurobako")


def run(ctx: SuiteContext) -> None:
    run_two_phase_suite(
        ctx,
        lambda a, w, p, t, e: _first_phase(a, w, p, t, e, ctx),
        _restart_phase,
    )
