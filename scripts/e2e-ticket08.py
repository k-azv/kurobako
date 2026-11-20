#!/usr/bin/env python3
"""Ticket 03 Slice 3 资源库、保存提示词与跨项目共享验收"""

import importlib.util
import json
import os
import time
from pathlib import Path

os.environ["KUROBAKO_LOOPBACK_ONLY"] = "1"

import e2e_harness as harness


def load_script(name: str, file_name: str):
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).with_name(file_name)
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ticket07 = load_script("ticket08_ticket07", "e2e-ticket07.py")
ticket04 = load_script("ticket08_ticket04", "e2e-ticket04.py")
ticket02 = load_script("ticket08_ticket02", "e2e-ticket02.py")

click = ticket07.click
press_escape = ticket07.press_escape
node_context = ticket04.node_context


def call(automation, method, *args):
    encoded = ",".join(json.dumps(value) for value in args)
    return automation.eval(
        f"return await window.mygo.call({json.dumps(method)}"
        f"{',' if encoded else ''}{encoded})"
    )


def wait_until(automation, predicate, label):
    harness.wait_for(automation, "return true", label, condition=predicate)


def library_snapshot(automation, scope, project_id=""):
    return call(automation, "Library.ListLibrary", scope, project_id)


def find_folder(snapshot, name, parent_id=None):
    for folder in snapshot["folders"]:
        if folder["name"] != name:
            continue
        if parent_id is not None and folder.get("parent_id", "") != parent_id:
            continue
        return folder
    raise AssertionError(f"missing folder {name}")


def find_named(values, name):
    for value in values:
        if value["name"] == name:
            return value
    raise AssertionError(f"missing item {name}")


def flush(automation):
    automation.eval("await window.kurobakoFlushPending();return true")


def back_to_projects(automation):
    flush(automation)
    click(automation, "[data-testid=back-to-projects]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid^=project-card-]')"
        ),
        "project list",
    )


def create_project(automation, name):
    if automation.eval(
        "return !!document.querySelector('[data-testid=workspace]')"
    ):
        back_to_projects(automation)
    return harness.create_project(automation, name)


def open_project(automation, project_id):
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=project-card-{project_id}]')"
        ),
        f"project card {project_id}",
    )
    click(automation, f"[data-testid=project-card-{project_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return document.querySelector('[data-testid=workspace]')?.dataset.projectId==={json.dumps(project_id)}"
        ),
        f"project {project_id}",
    )


def open_library(automation, scope=None):
    if not automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    ):
        click(automation, "[data-testid=toolbar-library]")
        wait_until(
            automation,
            lambda: automation.eval(
                "return !!document.querySelector('[data-testid=library-modal]')"
            ),
            "library modal",
        )
    if scope is None:
        return
    test_id = {
        "project": "library-tab-project",
        "global": "library-tab-global",
        "assets": "library-tab-assets",
    }[scope]
    click(automation, f"[data-testid={test_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return document.querySelector('[data-testid={test_id}]')?.hasAttribute('data-active')"
        ),
        f"library tab {scope}",
    )


def close_library(automation):
    press_escape(automation, "[data-testid=library-modal]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !document.querySelector('[data-testid=library-modal]')"
        ),
        "library modal close",
    )


def set_input(automation, test_id, value):
    harness.set_input(automation, test_id, value)


def press_enter(automation, selector):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        element.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Enter',code:'Enter',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def set_select(automation, selector, value):
    automation.eval(
        f"""
        const select=document.querySelector({json.dumps(selector)});
        if(!select)throw new Error('missing '+{json.dumps(selector)});
        Object.getOwnPropertyDescriptor(
          HTMLSelectElement.prototype,'value'
        ).set.call(select,{json.dumps(value)});
        select.dispatchEvent(new Event('change',{{bubbles:true}}));
        return true
        """
    )


def create_folder(automation, project_id, scope, name, parent_id=""):
    open_library(automation, scope)
    if parent_id:
        click(automation, f"[data-testid=library-folder-{parent_id}]")
    else:
        click(automation, "[data-testid=library-folder-root]")
    click(automation, "[data-testid=library-create-folder]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=library-create-folder-input]')"
        ),
        "create folder input",
    )
    set_input(automation, "library-create-folder-input", name)
    press_enter(automation, "[data-testid=library-create-folder-input]")
    wait_until(
        automation,
        lambda: any(
            value["name"] == name
            and value.get("parent_id", "") == parent_id
            for value in library_snapshot(
                automation,
                "global" if scope == "global" else "project",
                "" if scope == "global" else project_id,
            )["folders"]
        ),
        f"folder {name}",
    )
    snapshot = library_snapshot(
        automation,
        "global" if scope == "global" else "project",
        "" if scope == "global" else project_id,
    )
    return find_folder(snapshot, name, parent_id)["id"]


def rename_folder(automation, folder_id, name):
    click(automation, f"[data-testid=library-folder-{folder_id}]")
    click(automation, f"[data-testid=library-folder-edit-{folder_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-folder-rename-{folder_id}]')"
        ),
        "folder rename input",
    )
    automation.eval(
        f"""
        document.querySelector(
          '[data-testid=library-folder-rename-{folder_id}]'
        ).dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Escape',code:'Escape',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !document.querySelector('[data-testid=library-folder-rename-{folder_id}]')"
            " && !!document.querySelector('[data-testid=library-modal]')"
        ),
        "folder rename escape",
    )
    click(automation, f"[data-testid=library-folder-edit-{folder_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-folder-rename-{folder_id}]')"
        ),
        "folder rename resume",
    )
    set_input(automation, f"library-folder-rename-{folder_id}", name)
    press_enter(automation, f"[data-testid=library-folder-rename-{folder_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-folder-{folder_id}]')"
            f" && document.querySelector('[data-testid=library-folder-{folder_id}]')"
            f".textContent.includes({json.dumps(name)})"
        ),
        f"folder rename {name}",
    )


def move_folder(automation, folder_id, parent_id):
    click(automation, f"[data-testid=library-folder-{folder_id}]")
    set_select(
        automation,
        f"[data-testid=library-folder-move-{folder_id}]",
        parent_id,
    )
    wait_until(
        automation,
        lambda: next(
            (
                value
                for value in library_snapshot(
                    automation,
                    "global"
                    if automation.eval(
                        "return document.querySelector('[data-testid=library-tab-global]')"
                        ".hasAttribute('data-active')"
                    )
                    else "project",
                    ""
                    if automation.eval(
                        "return document.querySelector('[data-testid=library-tab-global]')"
                        ".hasAttribute('data-active')"
                    )
                    else automation.eval(
                        "return document.querySelector('[data-testid=workspace]')"
                        ".dataset.projectId"
                    ),
                )["folders"]
                if value["id"] == folder_id
            ),
            {},
        ).get("parent_id", "")
        == parent_id,
        "folder move",
    )


def delete_folder(automation, folder_id):
    click(automation, f"[data-testid=library-folder-{folder_id}]")
    click(automation, f"[data-testid=library-folder-delete-{folder_id}]")


def save_asset_to_library(
    automation,
    project_id,
    asset,
    name,
    scope,
    folder_id="",
):
    open_library(automation, "assets")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-asset-{asset['id']}]')"
        ),
        f"asset card {asset['name']}",
    )
    click(
        automation,
        f"[data-testid=library-asset-save-{asset['id']}]",
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=save-library-dialog]')"
        ),
        "save library dialog",
    )
    set_input(automation, "save-library-name", name)
    click(automation, f"[data-testid=save-library-scope-{'global' if scope == 'global' else 'project'}]")
    if folder_id:
        wait_until(
            automation,
            lambda: automation.eval(
                f"return !!document.querySelector('[data-testid=save-library-folder] option[value=\"{folder_id}\"]')"
            ),
            "save library folder",
        )
        set_select(
            automation,
            "[data-testid=save-library-folder]",
            folder_id,
        )
    click(automation, "[data-testid=save-library-submit]")
    wait_until(
        automation,
        lambda: not automation.eval(
            "return !!document.querySelector('[data-testid=save-library-dialog]')"
        ),
        "save library dialog close",
    )
    wait_until(
        automation,
        lambda: any(
            item["name"] == name
            for item in library_snapshot(
                automation,
                "global" if scope == "global" else "project",
                "" if scope == "global" else project_id,
            )["asset_items"]
        ),
        f"saved library asset {name}",
    )


def save_text_to_library(
    automation,
    project_id,
    node_id,
    name,
    scope,
    folder_id="",
):
    open_library(automation, "project")
    close_library(automation)
    node_context(automation, node_id, "node-context-save-library")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=save-library-dialog]')"
        ),
        "save text library dialog",
    )
    set_input(automation, "save-library-name", name)
    click(
        automation,
        f"[data-testid=save-library-scope-{'global' if scope == 'global' else 'project'}]",
    )
    if folder_id:
        wait_until(
            automation,
            lambda: automation.eval(
                f"return !!document.querySelector('[data-testid=save-library-folder] option[value=\"{folder_id}\"]')"
            ),
            "text save folder",
        )
        set_select(
            automation,
            "[data-testid=save-library-folder]",
            folder_id,
        )
    click(automation, "[data-testid=save-library-submit]")
    wait_until(
        automation,
        lambda: any(
            item["name"] == name and item["kind"] == "text"
            for item in library_snapshot(
                automation,
                "global" if scope == "global" else "project",
                "" if scope == "global" else project_id,
            )["asset_items"]
        ),
        f"saved text item {name}",
    )


def import_global_media(automation, project_id, folder_id, path):
    open_library(automation, "global")
    if folder_id:
        click(automation, f"[data-testid=library-folder-{folder_id}]")
    ticket04.install_native_responses(
        automation, {"MediaFiles.ChooseMedia": str(path)}
    )
    click(automation, "[data-testid=library-import-media]")
    wait_until(
        automation,
        lambda: any(
            item["name"] == path.name
            for item in library_snapshot(automation, "global", "")["asset_items"]
        ),
        f"global imported media {path.name}",
    )
    snapshot = library_snapshot(automation, "global", "")
    return find_named(snapshot["asset_items"], path.name)


def record_metadata(
    automation,
    project_id,
    output_asset_id,
    input_assets,
    provider_id,
    model_id,
):
    payload = {
        "asset_id": output_asset_id,
        "project_id": project_id,
        "provider_id": provider_id,
        "model_id": model_id,
        "input_mode": "reference",
        "prompt": "跨项目复用镜头提示词",
        "params_json": '{"duration":"5"}',
        "created_at": 0,
        "inputs": [],
    }
    for slot, (asset, name) in enumerate(input_assets):
        payload["inputs"].append(
            {
                "slot_index": slot,
                "role": "reference",
                "kind": "image",
                "name": name,
                "input_asset_id": asset["id"],
                "input_blob_id": asset["blob_id"],
                "removed": False,
            }
        )
    call(automation, "Assets.RecordAssetMetadata", payload)


def remove_asset_tier_two(automation, asset_id):
    open_library(automation, "assets")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-asset-{asset_id}]')"
        ),
        "tier two asset card",
    )
    click(
        automation,
        f"[data-testid=library-asset-{asset_id}] .library-asset-delete",
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return document.querySelector('[data-testid=asset-usage-dialog]')"
            "?.dataset.tier==='2'"
        ),
        "tier two dialog",
    )
    click(automation, "[data-testid=confirm-detach-delete]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !document.querySelector('[data-testid=library-asset-{asset_id}]')"
        ),
        "tier two asset removal",
    )


def drag_library_item(automation, item_id, point):
    selector = f"[data-testid=library-item-{item_id}]"
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector({json.dumps(selector)})"
        ),
        "library item drag card",
    )
    automation.eval(
        f"""
        const card=document.querySelector({json.dumps(selector)});
        const bounds=card.getBoundingClientRect();
        const sx=bounds.left+bounds.width/2,sy=bounds.top+bounds.height/2;
        const [tx,ty]={json.dumps(point)};
        const base={{bubbles:true,cancelable:true,pointerId:41,pointerType:'mouse',isPrimary:true}};
        card.dispatchEvent(new PointerEvent('pointerdown',{{...base,button:0,buttons:1,clientX:sx,clientY:sy}}));
        for(let step=1;step<=5;step++){{
          window.dispatchEvent(new PointerEvent('pointermove',{{
            ...base,buttons:1,
            clientX:sx+(tx-sx)*step/5,
            clientY:sy+(ty-sy)*step/5,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        window.__ticket08Drag={{
          body:document.body.classList.contains('library-dragging'),
          ghost:!!document.querySelector('.library-drag-ghost'),
        }};
        return true
        """
    )
    state = automation.eval("return window.__ticket08Drag")
    assert state["body"] and state["ghost"], state
    automation.eval(
        f"""
        const [x,y]={json.dumps(point)};
        window.dispatchEvent(new PointerEvent('pointerup',{{
          bubbles:true,cancelable:true,pointerId:41,pointerType:'mouse',
          isPrimary:true,button:0,buttons:0,clientX:x,clientY:y,
        }}));
        return true
        """
    )


def node_point(automation, node_id, x_fraction=0.5, y_fraction=0.5):
    return automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"] .node-main-card');
        const bounds=node.getBoundingClientRect();
        return [
          bounds.left+bounds.width*{x_fraction},
          bounds.top+bounds.height*{y_fraction},
        ]
        """
    )


def process_data_dir(pid):
    environment = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    config_home = Path(
        next(
            value.split(b"=", 1)[1].decode()
            for value in environment
            if value.startswith(b"XDG_CONFIG_HOME=")
        )
    )
    candidates = list(config_home.glob("*/media"))
    assert len(candidates) == 1, candidates
    return candidates[0].parent, candidates[0]


def media_files(media_root):
    return {
        str(path.relative_to(media_root))
        for path in media_root.rglob("*")
        if path.is_file()
    }


def flow(automation, window, pid, screenshot):
    project_a = create_project(automation, "Ticket 08 A")
    provider_primary = ticket07.ensure_minimax_provider(automation)

    sample_paths = ticket04.samples()
    output_path = sample_paths["primary"][0]
    alive_path = sample_paths["replacement"][0]
    removed_path = sample_paths["dragged"][0]
    project_b_path = sample_paths["pasted"][0]

    output_node = ticket07.add_node(automation, "image")
    output_asset_id = ticket07.import_node_media(
        automation, output_node, output_path
    )
    output_draft = ticket07.get_draft(automation, output_node)
    assert output_draft["provider_id"] == provider_primary
    model_id = output_draft["model_id"]

    alive_asset = call(
        automation, "Assets.ImportMediaFile", project_a, str(alive_path)
    )
    removed_asset = call(
        automation, "Assets.ImportMediaFile", project_a, str(removed_path)
    )
    record_metadata(
        automation,
        project_a,
        output_asset_id,
        [
            (alive_asset, "存活参考.png"),
            (removed_asset, "已移除参考.png"),
        ],
        provider_primary,
        model_id,
    )
    wait_until(
        automation,
        lambda: ticket07.node_record(automation, output_node)[
            "media"
        ].get("has_metadata")
        is True,
        "output metadata",
    )

    project_folder = create_folder(
        automation, project_a, "project", "项目目录"
    )
    child_folder = create_folder(
        automation,
        project_a,
        "project",
        "子目录",
        parent_id=project_folder,
    )
    rename_folder(automation, child_folder, "子目录改名")
    move_folder(automation, child_folder, "")
    empty_folder = create_folder(
        automation, project_a, "project", "空目录"
    )
    delete_folder(automation, empty_folder)
    wait_until(
        automation,
        lambda: all(
            folder["id"] != empty_folder
            for folder in library_snapshot(
                automation, "project", project_a
            )["folders"]
        ),
        "empty folder deletion",
    )

    output_asset = call(automation, "Assets.GetAsset", output_asset_id)
    save_asset_to_library(
        automation,
        project_a,
        output_asset,
        "项目媒体",
        "project",
        project_folder,
    )
    open_library(automation, "project")
    click(automation, f"[data-testid=library-folder-{project_folder}]")
    delete_folder(automation, project_folder)
    wait_until(
        automation,
        lambda: "not empty"
        in automation.eval(
            "return document.querySelector('.library-error')?.textContent??''"
        ),
        "non-empty folder rejection",
    )
    assert any(
        folder["id"] == project_folder
        for folder in library_snapshot(
            automation, "project", project_a
        )["folders"]
    )

    global_folder = create_folder(
        automation, project_a, "global", "全局素材"
    )
    prompt_folder = create_folder(
        automation, project_a, "global", "全局提示词"
    )
    global_item = import_global_media(
        automation, project_a, global_folder, alive_path
    )
    click(automation, "[data-testid=library-folder-all]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-item-{global_item['id']}]')"
        ),
        "global item card",
    )
    click(
        automation,
        f"[data-testid=library-item-{global_item['id']}] button[title=重命名]",
    )
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-item-rename-{global_item['id']}]')"
        ),
        "item rename input",
    )
    set_input(
        automation,
        f"library-item-rename-{global_item['id']}",
        "全局共享图片",
    )
    press_enter(
        automation,
        f"[data-testid=library-item-rename-{global_item['id']}]",
    )
    wait_until(
        automation,
        lambda: find_named(
            library_snapshot(automation, "global", "")["asset_items"],
            "全局共享图片",
        )["id"]
        == global_item["id"],
        "item rename",
    )
    set_select(
        automation,
        f"[data-testid=library-item-move-{global_item['id']}]",
        "",
    )
    wait_until(
        automation,
        lambda: next(
            item
            for item in library_snapshot(
                automation, "global", ""
            )["asset_items"]
            if item["id"] == global_item["id"]
        ).get("folder_id", "")
        == "",
        "item move to root",
    )
    set_select(
        automation,
        f"[data-testid=library-item-move-{global_item['id']}]",
        global_folder,
    )
    wait_until(
        automation,
        lambda: next(
            item
            for item in library_snapshot(
                automation, "global", ""
            )["asset_items"]
            if item["id"] == global_item["id"]
        ).get("folder_id", "")
        == global_folder,
        "item move to folder",
    )
    close_library(automation)

    text_node = ticket07.add_node(automation, "text")
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    ticket07.double_click_node(automation, text_node)
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('.text-editor-window .tiptap')"
        ),
        "text editor",
    )
    ticket02.replace_editor_text(automation, "第一场：雨夜车站在故事里的屏幕")
    press_escape(automation, ".text-editor-window")
    wait_until(
        automation,
        lambda: "第一场：雨夜车站"
        in ticket07.node_record(automation, text_node)["text_body"],
        "text body",
    )
    save_text_to_library(
        automation,
        project_a,
        text_node,
        "项目剧本片段",
        "project",
    )
    save_text_to_library(
        automation,
        project_a,
        text_node,
        "全局剧本片段",
        "global",
        global_folder,
    )

    remove_asset_tier_two(automation, removed_asset["id"])
    close_library(automation)
    node_context(
        automation, output_node, "node-context-save-prompt"
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=save-prompt-dialog]')"
        ),
        "save prompt dialog",
    )
    attachment_state = automation.eval(
        """
        const live=document.querySelector(
          '[data-testid=save-prompt-attachment-0] input[type=checkbox]'
        );
        const removed=document.querySelector(
          '[data-testid=save-prompt-attachment-removed-1]'
        );
        return {
          liveChecked:live?.checked,
          liveDisabled:live?.disabled,
          removed:removed?.dataset.removed,
          removedDisabled:removed?.querySelector('input')?.disabled,
          removedChecked:removed?.querySelector('input')?.checked,
          removedText:removed?.textContent??'',
        }
        """
    )
    assert attachment_state["liveChecked"] is True, attachment_state
    assert attachment_state["liveDisabled"] is False, attachment_state
    assert attachment_state["removed"] == "true", attachment_state
    assert attachment_state["removedDisabled"] is True, attachment_state
    assert attachment_state["removedChecked"] is False, attachment_state
    assert "已移除（不可用）" in attachment_state["removedText"], attachment_state
    harness.capture_scene(
        automation, window, "kurobako-ticket08-save-prompt.png"
    )
    set_input(automation, "save-prompt-name", "全局复用提示词")
    click(automation, "[data-testid=save-prompt-scope-global]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=save-prompt-folder] option[value=\"{prompt_folder}\"]')"
        ),
        "prompt folder option",
    )
    set_select(
        automation,
        "[data-testid=save-prompt-folder]",
        prompt_folder,
    )
    click(automation, "[data-testid=save-prompt-submit]")
    wait_until(
        automation,
        lambda: any(
            prompt["name"] == "全局复用提示词"
            for prompt in library_snapshot(
                automation, "global", ""
            )["prompts"]
        ),
        "saved prompt",
    )
    saved_prompt = find_named(
        library_snapshot(automation, "global", "")["prompts"],
        "全局复用提示词",
    )
    assert len(saved_prompt["attachments"]) == 1, saved_prompt
    open_library(automation, "global")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-prompt-{saved_prompt['id']}]')"
        ),
        "library scene prompt",
    )
    harness.capture_scene(
        automation, window, "kurobako-ticket08-library.png"
    )
    close_library(automation)

    second_provider = call(
        automation,
        "Generation.CreateProvider",
        {
            "name": "备用媒体服务商",
            "track": "media",
            "preset_id": "minimax",
            "site_id": "cn",
            "protocol": "",
            "base_url": "",
            "api_key": "",
            "manual_models": [],
        },
    )
    models = call(automation, "Generation.ListModels", "image")
    second_model = next(
        model
        for model in models
        if model["provider_id"] == second_provider["id"]
    )
    call(automation, "Generation.DeleteProvider", provider_primary)

    back_to_projects(automation)
    project_b = create_project(automation, "Ticket 08 B")
    project_b_asset = call(
        automation, "Assets.ImportMediaFile", project_b, str(project_b_path)
    )
    call(
        automation,
        "Library.SaveProjectAssetToLibrary",
        {
            "scope": "project",
            "project_id": project_b,
            "folder_id": "",
            "asset_id": project_b_asset["id"],
            "name": "B 项目素材",
        },
    )

    data_dir, media_root = process_data_dir(pid)
    files_before_cross_project = media_files(media_root)
    open_library(automation, "global")
    click(
        automation,
        f"[data-testid=library-folder-{global_folder}]",
    )
    ticket07.double_click_selector(
        automation, f"[data-testid=library-item-{global_item['id']}]"
    )
    ticket07.wait_viewer(automation)
    assert not automation.eval(
        "return !!document.querySelector('.viewer-metadata-error')"
    )
    export_path = data_dir / "global-item-export.png"
    ticket04.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(export_path)}
    )
    click(automation, ".media-viewer [aria-label=另存为]")
    ticket04.wait_export(export_path, alive_path.read_bytes())
    ticket07.viewer_close(automation)

    before_drop = set(ticket04.node_ids(automation))
    pane_point = automation.eval(
        "const r=document.querySelector('.react-flow__pane').getBoundingClientRect();"
        "return [r.left+r.width*0.2,r.top+r.height*0.7]"
    )
    drag_library_item(automation, global_item["id"], pane_point)
    wait_until(
        automation,
        lambda: automation.eval(
            f"return document.querySelectorAll('.react-flow__node').length==={len(before_drop)+1}"
        ),
        "global item blank drop",
    )
    created_node = next(
        value
        for value in ticket04.node_ids(automation)
        if value not in before_drop
    )
    created_record = ticket07.node_record(automation, created_node)
    created_asset = call(
        automation,
        "Assets.GetAsset",
        created_record["current_asset_id"],
    )
    assert created_asset["blob_id"] == global_item["blob_id"]

    empty_node = ticket07.add_node(automation, "image")
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    open_library(automation, "global")
    click(
        automation,
        f"[data-testid=library-folder-{global_folder}]",
    )
    empty_point = node_point(automation, empty_node)
    assert all(
        isinstance(value, (int, float)) and 0 <= value <= limit
        for value, limit in zip(empty_point, (1280, 860))
    ), empty_point
    drag_library_item(automation, global_item["id"], empty_point)
    wait_until(
        automation,
        lambda: bool(
            ticket07.node_record(automation, empty_node)["current_asset_id"]
        ),
        "global item empty node fill",
    )
    filled_record = ticket07.node_record(automation, empty_node)
    filled_asset = call(
        automation,
        "Assets.GetAsset",
        filled_record["current_asset_id"],
    )
    assert filled_asset["blob_id"] == global_item["blob_id"]

    open_library(automation, "global")
    click(
        automation,
        f"[data-testid=library-folder-{global_folder}]",
    )
    drag_library_item(
        automation, global_item["id"], node_point(automation, empty_node)
    )
    wait_until(
        automation,
        lambda: bool(
            automation.eval(
                "return document.querySelector('.library-error')?.textContent"
            )
        ),
        "non-empty node overwrite rejection",
    )
    assert ticket07.node_record(automation, empty_node)[
        "current_asset_id"
    ] == filled_record["current_asset_id"]
    assert media_files(media_root) == files_before_cross_project
    close_library(automation)

    reference_target = ticket07.add_node(automation, "image")
    reference_text = ticket07.add_node(automation, "text")
    call(
        automation,
        "Nodes.AddNodeReference",
        reference_text,
        reference_target,
    )
    wait_until(
        automation,
        lambda: any(
            slot["kind"] == "node_reference"
            for slot in ticket07.get_draft(
                automation, reference_target
            )["references"]
        ),
        "node reference draft",
    )
    ticket07.open_config(automation, reference_target)
    ticket07.click_text(
        automation, ".configuration-mode-tabs button", "参考生图"
    )
    wait_until(
        automation,
        lambda: ticket07.get_draft(
            automation, reference_target
        )["input_mode"]
        == "reference",
        "reference input mode",
    )
    automation.eval(
        """
        const textarea=document.querySelector(
          '[data-testid=node-configuration-dock] textarea'
        );
        const setter=Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,'value'
        ).set;
        setter.call(textarea,'本地编辑待撤销');
        textarea.dispatchEvent(new Event('input',{bubbles:true}));
        return true
        """
    )
    wait_until(
        automation,
        lambda: ticket07.get_draft(
            automation, reference_target
        )["prompt"]
        == "本地编辑待撤销",
        "local prompt edit",
    )
    ticket07.open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-library]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=reference-library-item-{global_item['id']}]')"
            f" && !!document.querySelector('[data-testid=reference-library-item-{find_named(library_snapshot(automation, 'project', project_b)['asset_items'], 'B 项目素材')['id']}]')"
        ),
        "merged library reference items",
    )
    reference_labels = automation.eval(
        """
        return [...document.querySelectorAll(
          '.reference-picker-scope'
        )].map(value=>value.textContent.trim())
        """
    )
    assert "全局" in reference_labels and "项目" in reference_labels
    click(
        automation,
        f"[data-testid=reference-library-item-{global_item['id']}]",
    )
    wait_until(
        automation,
        lambda: any(
            slot["kind"] == "independent_asset"
            for slot in ticket07.get_draft(
                automation, reference_target
            )["references"]
        ),
        "library item draft reference",
    )
    automation.eval(
        """
        document.querySelector('[data-testid=node-configuration-dock]')
          .dispatchEvent(new KeyboardEvent('keydown',{
            key:'z',ctrlKey:true,bubbles:true,cancelable:true,
          }));
        return true
        """
    )
    wait_until(
        automation,
        lambda: (
            ticket07.get_draft(automation, reference_target)["prompt"]
            != "本地编辑待撤销"
            and any(
                slot["kind"] == "node_reference"
                for slot in ticket07.get_draft(
                    automation, reference_target
                )["references"]
            )
        ),
        "dock undo preserves node reference",
    )
    ticket07.close_config(automation)

    prompt_target = ticket07.add_node(automation, "image")
    ticket07.open_config(automation, prompt_target)
    open_library(automation, "global")
    click(automation, "[data-testid=library-item-filter-prompts]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-prompt-{saved_prompt['id']}]')"
        ),
        "global prompt card",
    )
    ticket07.double_click_selector(
        automation, f"[data-testid=library-prompt-{saved_prompt['id']}]"
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=saved-prompt-detail-dialog]')"
        ),
        "saved prompt detail",
    )
    click(automation, "[aria-label=关闭提示词详情]")
    click(
        automation,
        f"[data-testid=library-prompt-apply-{saved_prompt['id']}]",
    )
    wait_until(
        automation,
        lambda: ticket07.get_draft(
            automation, prompt_target
        )["prompt"]
        == "跨项目复用镜头提示词",
        "saved prompt apply",
    )
    applied_draft = ticket07.get_draft(automation, prompt_target)
    assert applied_draft["provider_id"] == provider_primary
    assert applied_draft["provider_available"] is False
    assert applied_draft["params"]["duration"] == "5"
    assert len(applied_draft["references"]) == 1
    wait_until(
        automation,
        lambda: "原服务商已被删除或不可用"
        in automation.eval(
            "return document.querySelector('.configuration-feedback')?.textContent??''"
        ),
        "provider reselection notice",
    )
    click(automation, "[data-testid=configuration-model-trigger]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('button[data-provider-id={json.dumps(second_provider['id'])}][data-model-id={json.dumps(second_model['id'])}]')"
        ),
        "available provider model",
    )
    click(
        automation,
        f"button[data-provider-id={json.dumps(second_provider['id'])}][data-model-id={json.dumps(second_model['id'])}]",
    )
    wait_until(
        automation,
        lambda: ticket07.get_draft(automation, prompt_target)[
            "provider_id"
        ]
        == second_provider["id"],
        "provider reselection",
    )
    switched = ticket07.get_draft(automation, prompt_target)
    assert switched["prompt"] == "跨项目复用镜头提示词"
    assert len(switched["references"]) == 1
    ticket07.close_config(automation)

    back_to_projects(automation)
    open_project(automation, project_a)
    node_context(automation, output_node, "node-context-delete")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !document.querySelector('[data-id=\"{output_node}\"]')"
        ),
        "original node deletion",
    )
    usages = call(
        automation, "Assets.AssetUsages", alive_asset["id"]
    )
    output_ids = sorted(
        {
            usage["output_asset_id"]
            for usage in usages
            if usage.get("output_asset_id")
        }
    )
    call(
        automation,
        "Assets.DeleteProjectAsset",
        alive_asset["id"],
        output_ids,
        True,
    )
    assert any(
        item["id"] == global_item["id"]
        for item in library_snapshot(automation, "global", "")[
            "asset_items"
        ]
    )

    cleanup_path = data_dir / "cleanup.png"
    cleanup_path.write_bytes(
        ticket04.make_png(4, 3, (37, 91, 142))
    )
    files_before_cleanup = media_files(media_root)
    cleanup_item = call(
        automation,
        "Library.ImportMediaFile",
        {
            "scope": "global",
            "project_id": "",
            "folder_id": "",
            "name": "清理素材",
            "source_path": str(cleanup_path),
        },
    )
    cleanup_files = media_files(media_root) - files_before_cleanup
    assert len(cleanup_files) == 1, cleanup_files
    cleanup_media_path = str(media_root / next(iter(cleanup_files)))
    assert Path(cleanup_media_path).is_file()

    back_to_projects(automation)
    call(automation, "Projects.DeleteProject", project_a)
    wait_until(
        automation,
        lambda: not automation.eval(
            f"return !!document.querySelector('[data-testid=project-card-{project_a}]')"
        ),
        "project A deletion",
    )
    assert any(
        item["name"] == "清理素材"
        for item in library_snapshot(automation, "global", "")[
            "asset_items"
        ]
    )
    assert any(
        prompt["name"] == "全局复用提示词"
        for prompt in library_snapshot(automation, "global", "")[
            "prompts"
        ]
    )
    automation.menu("文件", "退出 Kurobako")
    return project_b, "Ticket 08 B", {
        "project_b": project_b,
        "global_item_id": global_item["id"],
        "saved_prompt_id": saved_prompt["id"],
        "cleanup_item_id": cleanup_item["id"],
        "cleanup_media_path": cleanup_media_path,
        "prompt_target": prompt_target,
        "second_provider": second_provider["id"],
    }


def verify_restart(automation, project_b, _name, state):
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=project-card-{project_b}]')"
        ),
        "project B after restart",
    )
    open_project(automation, project_b)
    draft = ticket07.get_draft(
        automation, state["prompt_target"]
    )
    assert draft["prompt"] == "跨项目复用镜头提示词"
    assert draft["provider_id"] == state["second_provider"]
    assert len(draft["references"]) == 1

    global_snapshot = library_snapshot(automation, "global", "")
    assert any(
        item["id"] == state["global_item_id"]
        for item in global_snapshot["asset_items"]
    )
    assert any(
        prompt["id"] == state["saved_prompt_id"]
        for prompt in global_snapshot["prompts"]
    )
    assert any(
        item["id"] == state["cleanup_item_id"]
        for item in global_snapshot["asset_items"]
    )

    open_library(automation, "global")
    click(automation, "[data-testid=library-item-filter-assets]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-item-{state['cleanup_item_id']}]')"
        ),
        "cleanup item after restart",
    )
    assert Path(state["cleanup_media_path"]).is_file()
    click(
        automation,
        f"[data-testid=library-item-delete-{state['cleanup_item_id']}]",
    )
    wait_until(
        automation,
        lambda: not automation.eval(
            f"return !!document.querySelector('[data-testid=library-item-{state['cleanup_item_id']}]')"
        ),
        "cleanup item deletion",
    )
    wait_until(
        automation,
        lambda: not Path(state["cleanup_media_path"]).exists(),
        "cleanup blob file removal",
    )
    click(automation, "[data-testid=library-item-filter-prompts]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-prompt-{state['saved_prompt_id']}]')"
        ),
        "saved prompt after restart",
    )
    close_library(automation)
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(harness.main("ticket08", flow, verify_restart))
