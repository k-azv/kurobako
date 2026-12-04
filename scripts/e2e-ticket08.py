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
    click(automation, f"[data-testid=open-project-{project_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return document.querySelector('[data-testid=workspace]')?.dataset.projectId==={json.dumps(project_id)}"
        ),
        f"project {project_id}",
    )


def open_library(automation, scope=None):
    was_open = automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    )
    if not was_open:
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
    was_active = automation.eval(
        f"return !!document.querySelector('[data-testid={test_id}]')?.hasAttribute('data-active')"
    )
    if not was_active:
        click(automation, f"[data-testid={test_id}]")
        wait_until(
            automation,
            lambda: automation.eval(
                f"return document.querySelector('[data-testid={test_id}]')?.hasAttribute('data-active')"
            ),
            f"library tab {scope}",
        )
    if scope in ("project", "global") and (not was_open or not was_active):
        wait_until(
            automation,
            lambda: automation.eval(
                "return !!document.querySelector('[data-testid=library-folder-root].is-active')"
            ),
            f"library root active {scope}",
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


def wait_draft_overwrite_dialog(automation, label):
    wait_until(
        automation,
        lambda: automation.eval(
            """
            const dialog=document.querySelector('[data-testid=draft-overwrite-dialog]');
            const confirm=document.querySelector('[data-testid=draft-overwrite-confirm]');
            return Boolean(dialog) && dialog.contains(document.activeElement) &&
              Boolean(confirm) && !confirm.disabled;
            """
        ),
        label,
    )
    state = automation.eval(
        """
        const dialog=document.querySelector('[data-testid=draft-overwrite-dialog]');
        return {
          title:dialog.querySelector('.draft-overwrite-title')?.textContent?.trim() ?? '',
          source:dialog.querySelector('.draft-overwrite-source')?.textContent?.trim() ?? '',
          summary:dialog.querySelector('.draft-overwrite-summary')?.textContent ?? '',
          wires:dialog.querySelector('.draft-overwrite-wires')?.textContent?.trim() ?? '',
          activeTestID:document.activeElement?.getAttribute('data-testid') ?? '',
        }
        """
    )
    assert state["title"] == "覆盖当前草稿？", state
    assert state["activeTestID"] == "draft-overwrite-cancel", state
    assert "保留当前画布连线" in state["wires"], state
    return state


def cancel_draft_overwrite(automation):
    state = wait_draft_overwrite_dialog(automation, "saved prompt overwrite preview")
    assert "提示词「全局复用提示词」" in state["source"], state
    assert "保留的本地草稿" in state["summary"], state
    assert "跨项目复用镜头提示词" in state["summary"], state
    click(automation, "[data-testid=draft-overwrite-cancel]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !document.querySelector('[data-testid=draft-overwrite-dialog]')"
        ),
        "saved prompt overwrite cancel",
    )


def confirm_draft_overwrite(automation):
    state = wait_draft_overwrite_dialog(automation, "saved prompt overwrite preview again")
    assert "提示词「全局复用提示词」" in state["source"], state
    assert "保留的本地草稿" in state["summary"], state
    assert "跨项目复用镜头提示词" in state["summary"], state
    click(automation, "[data-testid=draft-overwrite-confirm]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !document.querySelector('[data-testid=draft-overwrite-dialog]')"
        ),
        "saved prompt overwrite confirm",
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


def open_menu(automation, trigger_selector):
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector({json.dumps(trigger_selector)})"
        ),
        f"menu trigger {trigger_selector}",
    )
    automation.eval(
        f"""
        const trigger=document.querySelector({json.dumps(trigger_selector)});
        if(!trigger)throw new Error('missing '+{json.dumps(trigger_selector)});
        trigger.click();
        return true
        """
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('.ui-menu-popup [role=menuitem]')"
        ),
        f"menu popup {trigger_selector}",
    )


def click_menu_item(automation, label):
    wait_until(
        automation,
        lambda: automation.eval(
            f"""
            return [...document.querySelectorAll('.ui-menu-popup [role=menuitem]')]
              .some(item=>item.textContent.trim()==={json.dumps(label)})
            """
        ),
        f"menu item {label}",
    )
    automation.eval(
        f"""
        const item=[...document.querySelectorAll('.ui-menu-popup [role=menuitem]')]
          .find(candidate=>candidate.textContent.trim()==={json.dumps(label)});
        if(!item)throw new Error('missing menu item '+{json.dumps(label)});
        item.click();
        return true
        """
    )


def wait_menu_closed(automation):
    wait_until(
        automation,
        lambda: not automation.eval(
            "return !!document.querySelector('.ui-menu-popup')"
        ),
        "menu close",
    )


def select_folder_option(automation, trigger_test_id, folder_id):
    click(automation, f"[data-testid={trigger_test_id}]")
    option_test_id = (
        f"{trigger_test_id}-option-{folder_id}"
        if folder_id
        else f"{trigger_test_id}-option-root"
    )
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('.ui-select-popup[data-open] [data-testid={option_test_id}]')"
        ),
        f"folder option {option_test_id}",
    )
    automation.eval(
        f"""
        const option=document.querySelector('.ui-select-popup[data-open] [data-testid={option_test_id}]');
        if(!option)throw new Error('missing option {option_test_id}');
        option.scrollIntoView({{block:'nearest'}});
        const bounds=option.getBoundingClientRect();
        const x=bounds.left+bounds.width/2,y=bounds.top+bounds.height/2;
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y,detail:1}};
        option.dispatchEvent(new PointerEvent('pointerdown',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
        option.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1}}));
        option.dispatchEvent(new PointerEvent('pointerup',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true}}));
        option.dispatchEvent(new MouseEvent('mouseup',base));
        option.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )
    wait_until(
        automation,
        lambda: not automation.eval(
            "return !!document.querySelector('.ui-select-popup[data-open]')"
        ),
        f"folder select close {option_test_id}",
    )


def create_folder_inline_in_dialog(automation, trigger_test_id, name):
    click(automation, f"[data-testid={trigger_test_id}-create-toggle]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid={trigger_test_id}-create-input]')"
        ),
        f"inline folder input {trigger_test_id}",
    )
    set_input(automation, f"{trigger_test_id}-create-input", name)
    click(automation, f"[data-testid={trigger_test_id}-create-submit]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !document.querySelector('[data-testid={trigger_test_id}-create-input]')"
            f" && (document.querySelector('[data-testid={trigger_test_id}]')?.textContent??'')"
            f".includes({json.dumps(name)})"
        ),
        f"inline folder created {name}",
    )


def current_library_target(automation):
    is_global = automation.eval(
        "return !!document.querySelector('[data-testid=library-tab-global]')?.hasAttribute('data-active')"
    )
    if is_global:
        return "global", ""
    project_id = automation.eval(
        "return document.querySelector('[data-testid=workspace]')?.dataset.projectId??''"
    )
    return "project", project_id


def move_via_menu(automation, menu_test_id, target_folder_id):
    open_menu(automation, f"[data-testid={menu_test_id}]")
    click_menu_item(automation, "移动到…")
    wait_menu_closed(automation)
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=library-move-dialog]')"
        ),
        "library move dialog",
    )
    option_test_id = (
        f"library-move-option-{target_folder_id}"
        if target_folder_id
        else "library-move-option-root"
    )
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid={option_test_id}]')"
        ),
        f"move option {option_test_id}",
    )
    click(automation, f"[data-testid={option_test_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            "const button=document.querySelector('[data-testid=library-move-confirm]');"
            "return !!button && !button.disabled"
        ),
        "move confirm enabled",
    )
    click(automation, "[data-testid=library-move-confirm]")
    wait_until(
        automation,
        lambda: not automation.eval(
            "return !!document.querySelector('[data-testid=library-move-dialog]')"
        ),
        "library move dialog close",
    )


def delete_via_menu(automation, menu_test_id, first_label):
    open_menu(automation, f"[data-testid={menu_test_id}]")
    click_menu_item(automation, first_label)
    click_menu_item(automation, "确认删除")
    wait_menu_closed(automation)


def create_folder(automation, project_id, scope, name, parent_id=""):
    open_library(automation, scope)
    if parent_id:
        click(automation, f"[data-testid=library-folder-{parent_id}]")
        wait_until(
            automation,
            lambda: automation.eval(
                f"return !!document.querySelector('[data-testid=library-folder-{parent_id}].is-active')"
            ),
            f"select parent folder {parent_id}",
        )
    else:
        click(automation, "[data-testid=library-folder-root]")
        wait_until(
            automation,
            lambda: automation.eval(
                "return !!document.querySelector('[data-testid=library-folder-root].is-active')"
            ),
            "select root folder",
        )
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
    new_id = find_folder(snapshot, name, parent_id)["id"]
    expected_active = (
        f"[data-testid=library-folder-{parent_id}].is-active"
        if parent_id
        else "[data-testid=library-folder-root].is-active"
    )
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-folder-card-{new_id}]')"
            f" && !!document.querySelector({json.dumps(expected_active)})"
            f" && !document.querySelector('[data-testid=library-folder-{new_id}].is-active')"
        ),
        f"stay in current folder after creating {name}",
    )
    return new_id


def rename_folder(
    automation, folder_id, name, trigger_prefix="library-folder-menu"
):
    def open_rename_input(label):
        open_menu(automation, f"[data-testid={trigger_prefix}-{folder_id}]")
        click_menu_item(automation, "重命名")
        wait_menu_closed(automation)
        wait_until(
            automation,
            lambda: automation.eval(
                f"return !!document.querySelector('[data-testid=library-folder-rename-{folder_id}]')"
            ),
            label,
        )
        assert automation.eval(
            f"""
            await new Promise(resolve=>
              requestAnimationFrame(()=>requestAnimationFrame(resolve))
            );
            const inputs=[...document.querySelectorAll(
              '[data-testid=library-folder-rename-{folder_id}]'
            )];
            return inputs.length===1 && document.activeElement===inputs[0]
            """
        ), f"{label} single focused input"

    open_rename_input("folder rename input")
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
    open_rename_input("folder rename resume")
    set_input(automation, f"library-folder-rename-{folder_id}", name)
    press_enter(automation, f"[data-testid=library-folder-rename-{folder_id}]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"""
            const treeNode=document.querySelector('[data-testid=library-folder-{folder_id}]');
            const cardNode=document.querySelector('[data-testid=library-folder-card-{folder_id}]');
            const expected={json.dumps(name)};
            return !document.querySelector('[data-testid=library-folder-rename-{folder_id}]')
              && !!(treeNode || cardNode)
              && (!treeNode || treeNode.textContent.includes(expected))
              && (!cardNode || cardNode.textContent.includes(expected))
            """
        ),
        f"folder rename {name}",
    )


def move_folder(automation, folder_id, parent_id):
    move_via_menu(automation, f"library-folder-menu-{folder_id}", parent_id)
    scope, project_id = current_library_target(automation)
    wait_until(
        automation,
        lambda: next(
            (
                value
                for value in library_snapshot(automation, scope, project_id)[
                    "folders"
                ]
                if value["id"] == folder_id
            ),
            {},
        ).get("parent_id", "")
        == parent_id,
        "folder move",
    )


def delete_folder(automation, folder_id):
    delete_via_menu(automation, f"library-folder-menu-{folder_id}", "删除空目录")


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
    click(
        automation,
        f"[data-testid=save-library-scope-{'global' if scope == 'global' else 'project'}]",
    )
    if folder_id:
        select_folder_option(automation, "save-library-folder", folder_id)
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
    inline_folder_name="",
    switch_check_folder_id="",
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
    if switch_check_folder_id:
        select_folder_option(
            automation, "save-library-folder", switch_check_folder_id
        )
        wait_until(
            automation,
            lambda: automation.eval(
                "return (document.querySelector('[data-testid=save-library-folder]')?.textContent??'').trim()!=='根目录'"
            ),
            "save library non-root folder before scope switch",
        )
    click(
        automation,
        f"[data-testid=save-library-scope-{'global' if scope == 'global' else 'project'}]",
    )
    if switch_check_folder_id:
        wait_until(
            automation,
            lambda: automation.eval(
                "return (document.querySelector('[data-testid=save-library-folder]')?.textContent??'').trim()==='根目录'"
            ),
            "save library scope switch resets folder to root",
        )
    if folder_id:
        select_folder_option(automation, "save-library-folder", folder_id)
    if inline_folder_name:
        create_folder_inline_in_dialog(
            automation, "save-library-folder", inline_folder_name
        )
    click(automation, "[data-testid=save-library-submit]")
    wait_until(
        automation,
        lambda: not automation.eval(
            "return !!document.querySelector('[data-testid=save-library-dialog]')"
        ),
        "save text library dialog close",
    )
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


def drag_library_item(
    automation, item_id, point, expect_node_id=None, expect_valid=None
):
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
        card.scrollIntoView({{block:'center',inline:'center'}});
        const bounds=card.getBoundingClientRect();
        const modal=document.querySelector('.library-modal').getBoundingClientRect();
        const sx=bounds.left+bounds.width/2,sy=bounds.top+bounds.height/2;
        const [tx,ty]={json.dumps(point)};
        let ox=sx,oy=sy;
        if(modal.left>24){{ox=Math.max(8,modal.left-24);}}
        else if(window.innerWidth-modal.right>24){{ox=Math.min(window.innerWidth-8,modal.right+24);}}
        else if(modal.top>24){{oy=Math.max(8,modal.top-24);}}
        else{{oy=Math.min(window.innerHeight-8,modal.bottom+24);}}
        const base={{bubbles:true,cancelable:true,pointerId:41,pointerType:'mouse',isPrimary:true}};
        card.dispatchEvent(new PointerEvent('pointerdown',{{...base,button:0,buttons:1,clientX:sx,clientY:sy}}));
        for(let step=1;step<=4;step++){{
          window.dispatchEvent(new PointerEvent('pointermove',{{
            ...base,buttons:1,
            clientX:sx+(ox-sx)*step/4,
            clientY:sy+(oy-sy)*step/4,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        for(let step=1;step<=4;step++){{
          window.dispatchEvent(new PointerEvent('pointermove',{{
            ...base,buttons:1,
            clientX:ox+(tx-ox)*step/4,
            clientY:oy+(ty-oy)*step/4,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        await new Promise(resolve=>requestAnimationFrame(resolve));
        const targetNode={json.dumps(expect_node_id)}
          ? document.querySelector('[data-id="{expect_node_id or ""}"]')
          : null;
        window.__ticket08Drag={{
          body:document.body.classList.contains('library-dragging'),
          ghost:!!document.querySelector('.library-drag-ghost'),
          backdrop:!!document.querySelector('.ui-dialog-backdrop.is-dragging-out'),
          validHighlight:targetNode?targetNode.classList.contains('is-library-drop-valid'):null,
          invalidHighlight:targetNode?targetNode.classList.contains('is-library-drop-invalid'):null,
        }};
        return true
        """
    )
    state = automation.eval("return window.__ticket08Drag")
    assert state["body"] and state["ghost"] and state["backdrop"], state
    if expect_valid is True:
        assert (
            state["validHighlight"] is True
            and state["invalidHighlight"] is False
        ), state
    elif expect_valid is False:
        assert (
            state["invalidHighlight"] is True
            and state["validHighlight"] is False
        ), state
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
    wait_until(
        automation,
        lambda: automation.eval(
            f"""
            const targetNode={json.dumps(expect_node_id)}
              ? document.querySelector('[data-id="{expect_node_id or ""}"]')
              : null;
            return !document.body.classList.contains('library-dragging')
              && !document.querySelector('.library-drag-ghost')
              && !document.querySelector('.ui-dialog-backdrop.is-dragging-out')
              && (!targetNode || (!targetNode.classList.contains('is-library-drop-valid')
                && !targetNode.classList.contains('is-library-drop-invalid')));
            """
        ),
        "drag cleanup after drop",
    )


def drag_inside_modal(
    automation,
    source_selector,
    target_selector,
    expect_drop_folder_id=None,
    target_x_fraction=0.5,
    target_y_fraction=0.5,
):
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector({json.dumps(source_selector)})"
            f" && !!document.querySelector({json.dumps(target_selector)})"
        ),
        f"inside drag {source_selector} -> {target_selector}",
    )
    automation.eval(
        f"""
        const source=document.querySelector({json.dumps(source_selector)});
        const target=document.querySelector({json.dumps(target_selector)});
        source.scrollIntoView({{block:'center',inline:'center'}});
        target.scrollIntoView({{block:'center',inline:'center'}});
        const sb=source.getBoundingClientRect();
        const tb=target.getBoundingClientRect();
        const modal=document.querySelector('.library-modal').getBoundingClientRect();
        const sx=sb.left+sb.width/2,sy=sb.top+sb.height/2;
        const tx=tb.left+tb.width*{target_x_fraction},ty=tb.top+tb.height*{target_y_fraction};
        if(tx<modal.left||tx>modal.right||ty<modal.top||ty>modal.bottom){{
          throw new Error('target outside modal');
        }}
        const base={{bubbles:true,cancelable:true,pointerId:42,pointerType:'mouse',isPrimary:true}};
        source.dispatchEvent(new PointerEvent('pointerdown',{{...base,button:0,buttons:1,clientX:sx,clientY:sy}}));
        for(let step=1;step<=5;step++){{
          window.dispatchEvent(new PointerEvent('pointermove',{{
            ...base,buttons:1,
            clientX:sx+(tx-sx)*step/5,
            clientY:sy+(ty-sy)*step/5,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        await new Promise(resolve=>requestAnimationFrame(resolve));
        const expectedDrop={json.dumps(expect_drop_folder_id)};
        window.__ticket08InsideDrag={{
          tx,ty,
          body:document.body.classList.contains('library-dragging'),
          ghost:!!document.querySelector('.library-drag-ghost'),
          backdrop:!!document.querySelector('.ui-dialog-backdrop.is-dragging-out'),
          dropActive:expectedDrop!==null
            ? !!document.querySelector(`[data-drop-folder-id="${{expectedDrop}}"][data-drop-active="true"]`)
            : null,
          overDropZone:[...document.elementsFromPoint(tx,ty)].some(el=>!!el.closest('[data-drop-folder-id]')),
        }};
        return true
        """
    )
    state = automation.eval("return window.__ticket08InsideDrag")
    assert not state["body"] and state["ghost"] and not state["backdrop"], state
    if expect_drop_folder_id is not None:
        assert state["dropActive"] is True, state
    else:
        assert state["overDropZone"] is False, state
    automation.eval(
        """
        const {tx,ty}=window.__ticket08InsideDrag;
        window.dispatchEvent(new PointerEvent('pointerup',{
          bubbles:true,cancelable:true,pointerId:42,pointerType:'mouse',
          isPrimary:true,button:0,buttons:0,clientX:tx,clientY:ty,
        }));
        return true
        """
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return !document.querySelector('.library-drag-ghost')"
            " && !document.body.classList.contains('library-dragging')"
            " && !document.querySelector('[data-drop-active=true]')"
        ),
        "inside drag cleanup",
    )


def clear_canvas_selection(automation):
    automation.eval(
        """
        const pane=document.querySelector('.react-flow__pane');
        const bounds=pane.getBoundingClientRect();
        pane.setPointerCapture=()=>{};
        pane.releasePointerCapture=()=>{};
        const base={bubbles:true,cancelable:true,view:window,button:0,
          pointerId:1,pointerType:'mouse',isPrimary:true};
        const clientX=bounds.left+12,clientY=bounds.top+12;
        pane.dispatchEvent(new PointerEvent('pointerdown',{...base,buttons:1,clientX,clientY}));
        pane.dispatchEvent(new PointerEvent('pointerup',{...base,buttons:0,clientX,clientY}));
        pane.dispatchEvent(new MouseEvent('click',{...base,clientX,clientY}));
        return true
        """
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return document.querySelectorAll('.react-flow__node.selected').length===0"
        ),
        "canvas selection clear",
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
    rename_folder(
        automation,
        child_folder,
        "子目录树改名",
        "library-folder-menu",
    )
    rename_folder(
        automation,
        child_folder,
        "子目录改名",
        "library-folder-card-menu",
    )
    move_folder(automation, child_folder, "")
    click(automation, "[data-testid=library-folder-root]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-folder-card-{child_folder}]')"
        ),
        "child folder moved to root card",
    )
    drag_inside_modal(
        automation,
        f"[data-testid=library-folder-card-{child_folder}]",
        f"[data-testid=library-folder-{project_folder}]",
        expect_drop_folder_id=project_folder,
    )
    wait_until(
        automation,
        lambda: next(
            folder
            for folder in library_snapshot(
                automation, "project", project_a
            )["folders"]
            if folder["id"] == child_folder
        ).get("parent_id", "")
        == project_folder,
        "folder drag into folder",
    )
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
        lambda: "该文件夹不为空"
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
    click(automation, "[data-testid=library-tab-project]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=library-folder-root].is-active')"
        ),
        "scope switch back to project resets to root",
    )
    global_item = import_global_media(
        automation, project_a, global_folder, alive_path
    )
    click(automation, "[data-testid=library-folder-all]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=library-folder-all].is-active')"
            f" && !!document.querySelector('[data-testid=library-item-{global_item['id']}]')"
        ),
        "global item card in all view",
    )
    open_menu(automation, f"[data-testid=library-item-menu-{global_item['id']}]")
    click_menu_item(automation, "重命名")
    wait_menu_closed(automation)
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
    move_via_menu(automation, f"library-item-menu-{global_item['id']}", "")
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
    move_via_menu(
        automation, f"library-item-menu-{global_item['id']}", global_folder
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
    drag_inside_modal(
        automation,
        f"[data-testid=library-item-{global_item['id']}]",
        ".library-subbar",
        expect_drop_folder_id=None,
        target_x_fraction=0.9,
        target_y_fraction=0.5,
    )
    assert not automation.eval(
        "return document.querySelector('.library-error')?.textContent??''"
    )
    assert (
        next(
            item
            for item in library_snapshot(
                automation, "global", ""
            )["asset_items"]
            if item["id"] == global_item["id"]
        ).get("folder_id", "")
        == global_folder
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
        inline_folder_name="文本内联目录",
    )
    project_text_item = find_named(
        library_snapshot(automation, "project", project_a)["asset_items"],
        "项目剧本片段",
    )
    open_library(automation, "project")
    click(automation, "[data-testid=library-folder-all]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-item-{project_text_item['id']}]')"
        ),
        "project text item card",
    )
    delete_via_menu(
        automation, f"library-item-menu-{project_text_item['id']}", "删除"
    )
    wait_until(
        automation,
        lambda: all(
            item["id"] != project_text_item["id"]
            for item in library_snapshot(
                automation, "project", project_a
            )["asset_items"]
        ),
        "project text item two-step delete",
    )
    close_library(automation)
    save_text_to_library(
        automation,
        project_a,
        text_node,
        "全局剧本片段",
        "global",
        global_folder,
        switch_check_folder_id=project_folder,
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
    select_folder_option(automation, "save-prompt-folder", project_folder)
    wait_until(
        automation,
        lambda: automation.eval(
            "return (document.querySelector('[data-testid=save-prompt-folder]')?.textContent??'').trim()!=='根目录'"
        ),
        "save prompt project folder before scope switch",
    )
    click(automation, "[data-testid=save-prompt-scope-global]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return (document.querySelector('[data-testid=save-prompt-folder]')?.textContent??'').trim()==='根目录'"
        ),
        "save prompt scope switch resets folder to root",
    )
    select_folder_option(automation, "save-prompt-folder", prompt_folder)
    create_folder_inline_in_dialog(
        automation, "save-prompt-folder", "提示词子目录"
    )
    click(automation, "[data-testid=save-prompt-submit]")
    wait_until(
        automation,
        lambda: not automation.eval(
            "return !!document.querySelector('[data-testid=save-prompt-dialog]')"
        ),
        "save prompt dialog close",
    )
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
    prompt_subfolder = find_folder(
        library_snapshot(automation, "global", ""),
        "提示词子目录",
        parent_id=prompt_folder,
    )
    assert saved_prompt["folder_id"] == prompt_subfolder["id"], saved_prompt
    open_library(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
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
    drag_library_item(
        automation,
        global_item["id"],
        empty_point,
        expect_node_id=empty_node,
        expect_valid=True,
    )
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
        automation,
        global_item["id"],
        node_point(automation, empty_node),
        expect_node_id=empty_node,
        expect_valid=False,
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
    project_a_media = find_named(
        library_snapshot(automation, "project", project_a)["asset_items"],
        "项目媒体",
    )
    project_b_media = find_named(
        library_snapshot(automation, "project", project_b)["asset_items"],
        "B 项目素材",
    )
    ticket07.open_reference_picker(automation)
    assert automation.eval(
        """
        return ['canvas', 'project', 'library', 'local'].every(
          tab => !!document.querySelector(`[data-testid=reference-tab-${tab}]`)
        )
        """
    )
    click(automation, "[data-testid=reference-tab-project]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=reference-asset-{project_b_asset['id']}]')"
        ),
        "project tab shows current project asset",
    )
    click(automation, "[data-testid=reference-tab-library]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=reference-library-item-{global_item['id']}]')"
            f" && !!document.querySelector('[data-testid=reference-library-item-{project_b_media['id']}]')"
            f" && !document.querySelector('[data-testid=reference-library-item-{project_a_media['id']}]')"
            f" && !document.querySelector('[data-testid=reference-library-item-{project_text_item['id']}]')"
        ),
        "merged library reference items exclude other project",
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
        )
        and not automation.eval(
            "return !!document.querySelector('[data-testid=reference-picker-dialog]')"
        ),
        "library item draft reference",
    )
    ticket07.set_prompt(automation, "本地编辑待撤销")
    wait_until(
        automation,
        lambda: ticket07.get_draft(
            automation, reference_target
        )["prompt"]
        == "本地编辑待撤销",
        "local prompt edit",
    )
    ticket07.configuration.press_prompt_key(automation, "z")
    wait_until(
        automation,
        lambda: (
            ticket07.get_draft(automation, reference_target)["prompt"]
            != "本地编辑待撤销"
            and all(
                any(
                    slot["kind"] == kind
                    for slot in ticket07.get_draft(
                        automation, reference_target
                    )["references"]
                )
                for kind in ("node_reference", "independent_asset")
            )
        ),
        "dock undo preserves node reference",
    )
    ticket07.close_config(automation)

    project_library_target = ticket07.add_node(automation, "image")
    ticket07.open_config(automation, project_library_target)
    ticket07.click_text(
        automation, ".configuration-mode-tabs button", "参考生图"
    )
    wait_until(
        automation,
        lambda: ticket07.get_draft(
            automation, project_library_target
        )["input_mode"]
        == "reference",
        "project library target reference input mode",
    )
    ticket07.open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-library]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=reference-library-item-{project_b_media['id']}]')"
        ),
        "project scoped library item visible",
    )
    click(
        automation,
        f"[data-testid=reference-library-item-{project_b_media['id']}]",
    )
    wait_until(
        automation,
        lambda: any(
            slot["kind"] == "independent_asset"
            for slot in ticket07.get_draft(
                automation, project_library_target
            )["references"]
        )
        and not automation.eval(
            "return !!document.querySelector('[data-testid=reference-picker-dialog]')"
        ),
        "project scoped library pick applied",
    )
    assert "1/" in (
        automation.eval(
            "return document.querySelector('.configuration-quota')?.textContent??''"
        )
    )
    ticket07.close_config(automation)

    clear_canvas_selection(automation)
    before_auto_prompt_nodes = set(ticket04.node_ids(automation))
    open_library(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
    click(automation, "[data-testid=library-item-filter-prompts]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-prompt-{saved_prompt['id']}]')"
        ),
        "global prompt card without selection",
    )
    assert (
        automation.eval(
            f"return document.querySelector('[data-testid=library-prompt-apply-{saved_prompt['id']}]')?.textContent?.trim()??''"
        )
        == "新建图片节点"
    )
    click(
        automation,
        f"[data-testid=library-prompt-apply-{saved_prompt['id']}]",
    )
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !document.querySelector('[data-testid=library-modal]') && document.querySelectorAll('.react-flow__node').length==={len(before_auto_prompt_nodes) + 1}"
        ),
        "saved prompt auto-create node",
    )
    auto_prompt_node = next(
        value
        for value in ticket04.node_ids(automation)
        if value not in before_auto_prompt_nodes
    )
    wait_until(
        automation,
        lambda: ticket07.get_draft(automation, auto_prompt_node)["prompt"]
        == "跨项目复用镜头提示词",
        "auto-created prompt draft",
    )

    prompt_target = ticket07.add_node(automation, "image")
    ticket07.open_config(automation, prompt_target)
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-id=\"{prompt_target}\"].selected')"
        ),
        "prompt target selected",
    )
    ticket07.set_prompt(automation, "保留的本地草稿")
    wait_until(
        automation,
        lambda: ticket07.get_draft(automation, prompt_target)["prompt"]
        == "保留的本地草稿",
        "prompt target local draft",
    )
    open_library(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
    click(automation, "[data-testid=library-item-filter-prompts]")
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !!document.querySelector('[data-testid=library-prompt-{saved_prompt['id']}]')"
        ),
        "global prompt card",
    )
    assert (
        automation.eval(
            f"return document.querySelector('[data-testid=library-prompt-apply-{saved_prompt['id']}]')?.textContent?.trim()??''"
        )
        == "应用到选中节点"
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
    assert (
        automation.eval(
            "return document.querySelector('[data-testid=saved-prompt-detail-apply]')?.textContent?.trim()??''"
        )
        == "应用到选中节点"
    )
    click(automation, "[aria-label=关闭提示词详情]")
    wait_until(
        automation,
        lambda: automation.eval(
            "return !document.querySelector('[data-testid=saved-prompt-detail-dialog]')"
        ),
        "saved prompt detail close",
    )
    click(
        automation,
        f"[data-testid=library-prompt-apply-{saved_prompt['id']}]",
    )
    cancel_draft_overwrite(automation)
    wait_until(
        automation,
        lambda: automation.eval(
            "return !!document.querySelector('[data-testid=library-modal]')"
        ),
        "library stays open after saved prompt overwrite cancel",
    )
    wait_until(
        automation,
        lambda: ticket07.get_draft(automation, prompt_target)["prompt"]
        == "保留的本地草稿",
        "saved prompt overwrite cancel preserves draft",
    )
    wait_until(
        automation,
        lambda: automation.eval(
            f"return !document.querySelector('[data-testid=library-prompt-apply-{saved_prompt['id']}]')?.disabled"
        ),
        "saved prompt apply button ready after cancel",
    )
    click(
        automation,
        f"[data-testid=library-prompt-apply-{saved_prompt['id']}]",
    )
    confirm_draft_overwrite(automation)
    wait_until(
        automation,
        lambda: ticket07.get_draft(
            automation, prompt_target
        )["prompt"]
        == "跨项目复用镜头提示词",
        "saved prompt apply",
    )
    wait_until(
        automation,
        lambda: automation.eval(
            "return !document.querySelector('[data-testid=library-modal]')"
        ),
        "library close after saved prompt apply",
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
    # Workspace 先于异步加载的节点挂载，重开项目后先等待目标节点进入 DOM
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{output_node}\"]')",
        f"reopened project node {output_node}",
    )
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
    delete_via_menu(
        automation, f"library-item-menu-{state['cleanup_item_id']}", "删除"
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
    click(automation, "[data-testid=library-folder-all]")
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
