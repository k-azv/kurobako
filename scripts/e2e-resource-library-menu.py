#!/usr/bin/env python3
"""Desktop acceptance for resource-library menus and project-asset placement"""

import importlib.util
import json
import time
from pathlib import Path

import e2e_harness as harness


def load_script(name, file_name):
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).with_name(file_name)
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ticket07 = load_script("resource_menu_ticket07", "e2e-ticket07.py")
ticket08 = load_script("resource_menu_ticket08", "e2e-ticket08.py")
ticket02 = ticket07.canvas

click = ticket07.click
press_escape = ticket07.press_escape


def wait_for(automation, expression, label):
    harness.wait_for(automation, expression, label)


def context_menu(automation, selector, x_fraction=0.5, y_fraction=0.5):
    event = automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const x=bounds.left+bounds.width*{x_fraction};
        const y=bounds.top+bounds.height*{y_fraction};
        const target=document.elementFromPoint(x,y);
        if(!target||!target.closest({json.dumps(selector)})){{
          throw new Error('contextmenu target is obscured');
        }}
        const value=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:x,clientY:y,
        }});
        const dispatched=target.dispatchEvent(value);
        return {{dispatched,prevented:value.defaultPrevented}};
        """
    )
    assert event == {"dispatched": False, "prevented": True}, (
        selector,
        event,
    )


def keyboard_menu(automation, selector):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        element.focus();
        element.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'ContextMenu',code:'ContextMenu',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def menu_labels(automation, menu_test_id):
    return automation.eval(
        f"""
        return [...document.querySelectorAll(
          '[data-testid={menu_test_id}] [role=menuitem]'
        )].map(item=>item.textContent.trim())
        """
    )


def wait_menu(automation, menu_test_id, first_label):
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid={menu_test_id}]') && "
        "document.activeElement?.matches('[role=menuitem]') && "
        f"document.activeElement.textContent.trim()==={json.dumps(first_label)}",
        f"menu {menu_test_id}",
    )


def wait_menu_closed(automation, menu_test_id):
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid={menu_test_id}]')",
        f"menu close {menu_test_id}",
    )


def dispatch_active_key(automation, key):
    automation.eval(
        f"""
        const element=document.activeElement;
        if(!element)throw new Error('missing active element');
        element.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},code:{json.dumps(key)},
          bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def install_call_failure(automation, method, message):
    automation.eval(
        f"""
        (() => {{
          const handler=window.webkit?.messageHandlers?.mygo;
          if(!handler)throw new Error('missing mygo bridge');
          const original=handler.postMessage.bind(handler);
          const state={{
            handler,original,method:{json.dumps(method)},
            message:{json.dumps(message)},failed:false,restored:false,
          }};
          const restore=()=>{{
            if(state.restored)return;
            state.restored=true;
            handler.postMessage=original;
          }};
          handler.postMessage=(encoded)=>{{
            if(!state.failed&&typeof encoded==='string'){{
              try {{
                const offset=encoded.indexOf('{{');
                if(offset>=0){{
                  const payload=JSON.parse(encoded.slice(offset));
                  if(payload?.t==='call'&&payload.m===state.method){{
                    state.failed=true;
                    restore();
                    window.__mygo.receive({{
                      t:'reply',k:payload.k,id:payload.id,
                      ok:false,e:state.message,
                    }});
                    return;
                  }}
                }}
              }} catch {{}}
            }}
            return original(encoded);
          }};
          window.__kurobakoCallFailure=state;
          return true;
        }})()
        """
    )


def release_call_failure(automation):
    return automation.eval(
        """
        (() => {
          const state=window.__kurobakoCallFailure;
          if(!state)return {failed:false};
          state.handler.postMessage=state.original;
          const failed=state.failed;
          delete window.__kurobakoCallFailure;
          return {failed};
        })()
        """
    )


def hold_next_call(automation, method):
    automation.eval(
        f"""
        (() => {{
          const handler=window.webkit?.messageHandlers?.mygo;
          if(!handler)throw new Error('missing mygo bridge');
          const original=handler.postMessage.bind(handler);
          const state={{
            method:{json.dumps(method)},
            held:false,
            release:null,
          }};
          handler.postMessage=(encoded)=>{{
            if(!state.held&&typeof encoded==='string'){{
              try {{
                const offset=encoded.indexOf('{{');
                if(offset>=0){{
                  const payload=JSON.parse(encoded.slice(offset));
                  if(payload?.t==='call'&&payload.m===state.method){{
                    state.held=true;
                    state.release=()=>{{
                      handler.postMessage=original;
                      original(encoded);
                    }};
                    return;
                  }}
                }}
              }} catch {{}}
            }}
            return original(encoded);
          }};
          window.__kurobakoHeldCall=state;
          return true;
        }})()
        """
    )


def release_held_call(automation):
    return automation.eval(
        """
        (() => {
          const state=window.__kurobakoHeldCall;
          if(!state||!state.held||!state.release)return {released:false};
          state.held=false;
          state.release();
          delete window.__kurobakoHeldCall;
          return {released:true};
        })()
        """
    )


def open_asset_menu(automation, asset_id, keyboard=False):
    selector = f"[data-testid=library-asset-{asset_id}]"
    menu_test_id = f"library-asset-context-menu-{asset_id}"
    if keyboard:
        keyboard_menu(automation, selector)
    else:
        context_menu(automation, selector, 0.5, 0.58)
    wait_menu(automation, menu_test_id, "预览")
    return menu_test_id


def verify_library_menu_isolation(automation, project_id):
    folder_id = ticket08.create_folder(
        automation, project_id, "project", "菜单隔离"
    )
    card = f"[data-testid=library-folder-card-{folder_id}]"
    menu_test_id = f"library-folder-context-menu-{folder_id}"
    context_menu(automation, card, 0.28, 0.5)
    wait_menu(automation, menu_test_id, "打开")
    assert menu_labels(automation, menu_test_id) == [
        "打开",
        "重命名",
        "移动到…",
        "删除空目录",
    ]

    dispatch_active_key(automation, "Delete")
    time.sleep(0.1)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=library-delete-dialog]')"
    )
    assert automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    )

    press_escape(automation, f"[data-testid={menu_test_id}]")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid={menu_test_id}]') && "
        "!!document.querySelector('[data-testid=library-modal]') && "
        f"document.activeElement?.matches({json.dumps(card)})",
        "folder menu escape restores card focus",
    )

    keyboard_menu(automation, card)
    wait_menu(automation, menu_test_id, "打开")
    press_escape(automation, f"[data-testid={menu_test_id}]")
    wait_menu_closed(automation, menu_test_id)
    assert automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    )

    automation.eval(
        f"""
        const card=document.querySelector({json.dumps(card)});
        card.focus();
        card.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Enter',code:'Enter',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=library-folder-{folder_id}].is-active')",
        "folder card remains interactive after menu escape",
    )
    click(automation, "[data-testid=library-folder-root]")


def canvas_snapshot(automation, project_id):
    return automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project_id)})"
    )


def asset_exists(automation, asset_id):
    return automation.eval(
        f"""
        try {{
          await window.mygo.call('Assets.GetAsset',{json.dumps(asset_id)});
          return true;
        }} catch {{
          return false;
        }}
        """
    )


def new_canvas_node(automation, project_id, before_ids):
    snapshot = canvas_snapshot(automation, project_id)
    created = [
        value for value in snapshot["nodes"] if value["node"]["id"] not in before_ids
    ]
    assert len(created) == 1, created
    return snapshot, created[0]


def verify_normal_asset_add(automation, project_id, asset_id):
    before_ids = set(ticket07.previous.node_ids(automation))
    canvas_center = automation.eval(
        """
        const bounds=document.querySelector('.ticket-canvas').getBoundingClientRect();
        return [bounds.left+bounds.width/2,bounds.top+bounds.height/2]
        """
    )
    menu_test_id = open_asset_menu(automation, asset_id)
    click(automation, f"[data-testid=library-asset-context-add-{asset_id}]")
    wait_menu_closed(automation, menu_test_id)
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library closes after asset add",
    )
    wait_for(
        automation,
        f"return [...document.querySelectorAll('.react-flow__node')].length==="
        f"{len(before_ids) + 1}",
        "asset add creates one canvas node",
    )

    _snapshot, created = new_canvas_node(automation, project_id, before_ids)
    assert created["node"]["type"] == "image", created
    assert created["node"]["current_asset_id"] == asset_id, created
    assert asset_exists(automation, asset_id)

    placement = automation.eval(
        f"""
        const zoom=Number(
          document.querySelector('[data-testid=workspace]').dataset.viewportZoom
        );
        const bounds=document.querySelector(
          '[data-id="{created["node"]["id"]}"]'
        ).getBoundingClientRect();
        const [expectedX,expectedY]={json.dumps(canvas_center)};
        return {{
          zoom,
          expectedLeft:expectedX-112*zoom,
          expectedTop:expectedY-63*zoom,
          actualLeft:bounds.left,
          actualTop:bounds.top,
        }}
        """
    )
    assert abs(placement["actualLeft"] - placement["expectedLeft"]) < 2, placement
    assert abs(placement["actualTop"] - placement["expectedTop"]) < 2, placement

    ticket02.canvas_key(automation, "z", control=True)
    wait_for(
        automation,
        f"return [...document.querySelectorAll('.react-flow__node')].length==="
        f"{len(before_ids)}",
        "asset add undo removes only the new node",
    )
    assert asset_exists(automation, asset_id)
    return created["node"]["id"]


def verify_atomic_create_failure(automation, project_id, asset_id):
    before_ids = {
        value["node"]["id"] for value in canvas_snapshot(automation, project_id)["nodes"]
    }
    install_call_failure(
        automation,
        "Projects.CreateCanvasNodeFromAsset",
        "e2e 创建失败",
    )
    menu_test_id = open_asset_menu(automation, asset_id)
    click(automation, f"[data-testid=library-asset-context-add-{asset_id}]")
    wait_for(
        automation,
        "return document.querySelector('.library-error')"
        "?.textContent.includes('e2e 创建失败') && "
        "!!document.querySelector('[data-testid=library-modal]')",
        "create failure remains in library",
    )
    wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=library-asset-add-{asset_id}]').disabled",
        "create failure releases asset operation",
    )
    state = release_call_failure(automation)
    assert state["failed"], state
    actual_ids = {
        value["node"]["id"]
        for value in canvas_snapshot(automation, project_id)["nodes"]
    }
    assert actual_ids == before_ids
    assert asset_exists(automation, asset_id)
    wait_menu_closed(automation, menu_test_id)


def verify_close_reopen_during_create(automation, project_id, asset_id):
    before_ids = set(ticket07.previous.node_ids(automation))
    ticket08.open_library(automation, "assets")
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=library-asset-{asset_id}]')",
        "asset card before delayed create",
    )
    hold_next_call(automation, "Projects.CreateCanvasNodeFromAsset")
    menu_test_id = open_asset_menu(automation, asset_id)
    click(automation, f"[data-testid=library-asset-context-add-{asset_id}]")
    wait_menu_closed(automation, menu_test_id)
    wait_for(
        automation,
        "return window.__kurobakoHeldCall?.held===true",
        "first atomic create held",
    )
    wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Projects.GetCanvas',{json.dumps(project_id)})).nodes.length==="
        f"{len(before_ids)}",
        "held create has not persisted a node",
    )

    ticket08.close_library(automation)
    ticket08.open_library(automation, "assets")
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=library-asset-add-{asset_id}]')"
        "?.disabled===true",
        "reopened library keeps asset operation locked",
    )
    click(automation, f"[data-testid=library-asset-add-{asset_id}]")
    time.sleep(0.2)
    wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Projects.GetCanvas',{json.dumps(project_id)})).nodes.length==="
        f"{len(before_ids)}",
        "second add does not persist while first create is held",
    )

    released = release_held_call(automation)
    assert released["released"], released
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=library-asset-add-{asset_id}]')"
        ".disabled && !!document.querySelector('[data-testid=library-modal]') && "
        f"document.querySelectorAll('.react-flow__node').length==="
        f"{len(before_ids) + 1}",
        "old add result does not close reopened library",
    )
    assert automation.eval(
        "return document.querySelectorAll('.react-flow__node').length==="
        f"{len(before_ids) + 1}"
    )
    ticket08.close_library(automation)
    ticket02.canvas_key(automation, "z", control=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==="
        f"{len(before_ids)}",
        "delayed add undo restores prior node count",
    )
    assert asset_exists(automation, asset_id)


def verify_reload_failure(automation, project_id, asset_id):
    before_ids = {
        value["node"]["id"] for value in canvas_snapshot(automation, project_id)["nodes"]
    }
    install_call_failure(
        automation,
        "Projects.GetCanvas",
        "e2e 画布刷新失败",
    )
    menu_test_id = open_asset_menu(automation, asset_id)
    click(automation, f"[data-testid=library-asset-context-add-{asset_id}]")
    wait_menu_closed(automation, menu_test_id)
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]') && "
        "document.querySelector('[data-testid=canvas-notice]')"
        "?.textContent.includes('素材已添加到画布，但画布刷新失败')",
        "reload failure is a committed-add notice",
    )
    state = release_call_failure(automation)
    assert state["failed"], state
    _snapshot, created = new_canvas_node(automation, project_id, before_ids)
    assert created["node"]["current_asset_id"] == asset_id, created
    assert asset_exists(automation, asset_id)

    ticket02.canvas_key(automation, "z", control=True)
    wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Projects.GetCanvas',{json.dumps(project_id)})).nodes.length==="
        f"{len(before_ids)}",
        "refresh-failed add is still undoable",
    )
    assert asset_exists(automation, asset_id)
    return created["node"]["id"]


def verify_detach_confirmation_ownership(automation, project_id, image_path, extra_output):
    def import_image(keep_node):
        node_id = ticket07.add_node(automation, "image")
        ticket07.import_node_media(automation, node_id, image_path)
        asset_id = ticket07.node_record(automation, node_id)["current_asset_id"]
        if not keep_node:
            delete_node(node_id)
        return node_id, asset_id

    def delete_node(node_id):
        ticket07.previous.node_context(automation, node_id, "node-context-delete")
        wait_for(
            automation,
            f"return !document.querySelector('[data-id=\"{node_id}\"]')",
            "fixture node removed",
        )

    def delete_button(asset_id):
        return f"[data-testid=library-asset-{asset_id}] .library-asset-delete"

    def open_confirmation(asset_id, output_id):
        click(automation, delete_button(asset_id))
        wait_for(
            automation,
            f"return !!document.querySelector('[data-testid=asset-usage-output-{output_id}]')",
            "history confirmation belongs to the requested asset",
        )

    node_a, output_a = import_image(True)
    node_b, output_b = import_image(True)
    _, asset_a = import_image(False)
    _, asset_b = import_image(False)
    ticket07.record_asset_metadata(automation, project_id, output_a, asset_a, "reference A")
    ticket07.record_asset_metadata(automation, project_id, output_b, asset_b, "reference B")

    ticket08.open_library(automation, "assets")
    dialog = "[data-testid=asset-usage-dialog]"
    confirm = "[data-testid=confirm-detach-delete]"
    open_confirmation(asset_a, output_a)
    hold_next_call(automation, "Assets.DeleteProjectAsset")
    click(automation, confirm)
    wait_for(automation, "return window.__kurobakoHeldCall?.held===true", "detach pending")
    press_escape(automation, dialog)
    wait_for(
        automation,
        f"return !document.querySelector({json.dumps(dialog)}) && "
        f"document.querySelector({json.dumps(delete_button(asset_a))})?.disabled===true",
        "dismissed confirmation retains its in-flight asset lock",
    )

    open_confirmation(asset_b, output_b)
    ticket07.record_asset_metadata(
        automation, project_id, extra_output, asset_a, "expanded reference A"
    )
    assert release_held_call(automation)["released"]
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(delete_button(asset_a))})?.disabled===false",
        "completed operation releases only its own asset lock",
    )
    assert automation.eval(
        f"return document.querySelector({json.dumps(confirm)})?.disabled===false && "
        f"!!document.querySelector('[data-testid=asset-usage-output-{output_b}]') && "
        f"!document.querySelector('[data-testid=asset-usage-output-{extra_output}]')"
    )
    press_escape(automation, dialog)
    wait_for(automation, f"return !document.querySelector({json.dumps(dialog)})", "B closed")
    open_confirmation(asset_a, extra_output)
    press_escape(automation, dialog)
    wait_for(automation, f"return !document.querySelector({json.dumps(dialog)})", "A closed")
    ticket08.close_library(automation)
    delete_node(node_a)
    delete_node(node_b)


def flow(automation, window, _pid, screenshot):
    project_id = harness.create_project(automation, "Resource Asset Menu")
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=workspace]') && "
        "!!document.querySelector('.ticket-canvas')",
        "resource-menu workspace",
    )

    verify_library_menu_isolation(automation, project_id)
    ticket08.close_library(automation)

    image_path = ticket07.previous.samples()["primary"][0]
    image_node = ticket07.add_node(automation, "image")
    ticket07.import_node_media(automation, image_node, image_path)
    asset_id = ticket07.node_record(automation, image_node)["current_asset_id"]

    ticket08.open_library(automation, "assets")
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=library-asset-{asset_id}]')",
        "project asset card",
    )
    menu_test_id = open_asset_menu(automation, asset_id)
    assert menu_labels(automation, menu_test_id) == [
        "预览",
        "添加到画布",
        "保存到资源库",
        "删除素材",
    ]
    harness.capture_window(automation, window, screenshot)
    dispatch_active_key(automation, "Delete")
    time.sleep(0.1)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=asset-usage-dialog]')"
    )

    press_escape(automation, f"[data-testid={menu_test_id}]")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid={menu_test_id}]') && "
        "!!document.querySelector('[data-testid=library-modal]') && "
        f"document.activeElement?.matches("
        f"'[data-testid=library-asset-{asset_id}]')",
        "asset menu escape restores card focus",
    )

    open_asset_menu(automation, asset_id, keyboard=True)
    press_escape(
        automation, f"[data-testid=library-asset-context-menu-{asset_id}]"
    )
    wait_menu_closed(automation, f"library-asset-context-menu-{asset_id}")
    assert automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    )

    open_asset_menu(automation, asset_id)
    click(automation, f"[data-testid=library-asset-context-preview-{asset_id}]")
    ticket07.wait_viewer(automation)
    assert automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    )
    press_escape(automation, "[aria-label=媒体查看器]")
    wait_for(
        automation,
        "return !document.querySelector('[aria-label=媒体查看器]') && "
        "!!document.querySelector('[data-testid=library-modal]')",
        "asset preview returns to library",
    )

    open_asset_menu(automation, asset_id)
    click(automation, f"[data-testid=library-asset-context-save-{asset_id}]")
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=save-library-dialog]')",
        "asset menu opens save dialog",
    )
    press_escape(automation, "[data-testid=save-library-dialog]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=save-library-dialog]') && "
        "!!document.querySelector('[data-testid=library-modal]')",
        "save dialog returns to library",
    )

    added_node = verify_normal_asset_add(automation, project_id, asset_id)
    wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{added_node}\"]')",
        "normal asset add undo in DOM",
    )

    verify_close_reopen_during_create(automation, project_id, asset_id)

    ticket08.open_library(automation, "assets")
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=library-asset-{asset_id}]')",
        "asset card before create failure",
    )
    verify_atomic_create_failure(automation, project_id, asset_id)
    ticket08.close_library(automation)

    ticket08.open_library(automation, "assets")
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=library-asset-{asset_id}]')",
        "asset card before reload failure",
    )
    verify_reload_failure(automation, project_id, asset_id)
    verify_detach_confirmation_ownership(automation, project_id, image_path, asset_id)

    automation.menu("文件", "退出 Kurobako")
    return project_id, "Resource Asset Menu", {
        "asset_id": asset_id,
        "source_node_id": image_node,
    }


def verify_restart(automation, project_id, _name, state):
    asset_id = state["asset_id"]
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=project-card-{project_id}]')",
        "resource asset project after restart",
    )
    click(automation, f"[data-testid=project-card-{project_id}]")
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=workspace]')",
        "resource asset workspace after restart",
    )
    nodes = canvas_snapshot(automation, project_id)["nodes"]
    assert {value["node"]["id"] for value in nodes} == {state["source_node_id"]}
    assert nodes[0]["node"]["current_asset_id"] == asset_id
    ticket08.open_library(automation, "assets")
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=library-asset-{asset_id}]')",
        "project asset survives add undo after restart",
    )
    ticket08.close_library(automation)
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(
        harness.main("resource-library-menu", flow, verify_restart)
    )
