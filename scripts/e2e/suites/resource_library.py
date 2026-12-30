"""域 5 桌面 E2E：项目与全局资源库目录树、跨项目复用、SavedPrompt、跨弹窗拖放与两级删除清理"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from e2e import providers
from e2e.db import database_path_for_pid
from e2e.dom import (
    MYGO_BRIDGE_JS,
    add_node,
    back_to_projects,
    canvas_key,
    click,
    click_text,
    close_config,
    close_library,
    close_viewer,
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
    node_ids,
    open_config,
    open_library,
    open_project,
    open_text_editor,
    open_viewer,
    press_escape,
    press_key,
    replace_editor_text,
    set_input,
    set_prompt,
    wait_config,
    wait_selector,
)
from e2e.harness import Automation, SuiteContext, run_two_phase_suite, wait_for, wait_until
from e2e.media_fixtures import wait_export_bytes, write_png


REQUIRED_CAPABILITIES: tuple[str, ...] = ()


# --- 本地辅助原语 ---

def _dom_click(automation: Automation, selector: str) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});"
        f"if(!el)throw new Error('missing '+{json.dumps(selector)});el.click();return true;"
    )


def _library_snapshot(automation: Automation, scope: str, project_id: str = "") -> dict[str, Any]:
    return mygo_call(automation, "Library.ListLibrary", scope, project_id)


def _find_named(values: list[dict[str, Any]], name: str) -> dict[str, Any]:
    for item in values:
        if item["name"] == name:
            return item
    raise AssertionError(f"missing item {name!r}")


def _find_folder(snapshot: dict[str, Any], name: str, parent_id: str = "") -> dict[str, Any]:
    for folder in snapshot["folders"]:
        if folder["name"] == name and folder.get("parent_id", "") == parent_id:
            return folder
    raise AssertionError(f"missing folder {name!r} under {parent_id!r}")


def _node_point(automation: Automation, node_id: str) -> list[float]:
    return automation.eval(
        f"const r=document.querySelector('[data-id=\"{node_id}\"] .node-main-card').getBoundingClientRect();"
        "return [r.left+r.width*0.5,r.top+r.height*0.5];"
    )


def _media_files(media_root: Path) -> set[str]:
    return {str(p.relative_to(media_root)) for p in media_root.rglob("*") if p.is_file()}


def _open_tab(automation: Automation, scope: str) -> None:
    open_library(automation, scope)
    if scope in ("project", "global"):
        wait_selector(automation, "[data-testid=library-folder-root][aria-current=location]", f"{scope} root active")


def _select_folder_option(automation: Automation, trigger_id: str, folder_id: str) -> None:
    click(automation, f"[data-testid={trigger_id}]")
    option_id = f"{trigger_id}-option-{folder_id}" if folder_id else f"{trigger_id}-option-root"
    sel = f".ui-select-popup[data-open] [data-testid={option_id}]"
    wait_selector(automation, sel, f"folder option {option_id}")
    automation.eval(
        f"const o=document.querySelector({json.dumps(sel)});o.scrollIntoView({{block:'nearest'}});"
        "const r=o.getBoundingClientRect(),b={bubbles:true,cancelable:true,view:window,button:0,clientX:r.left+r.width/2,clientY:r.top+r.height/2,detail:1};"
        "o.dispatchEvent(new PointerEvent('pointerdown',{...b,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}));"
        "o.dispatchEvent(new MouseEvent('mousedown',{...b,buttons:1}));"
        "o.dispatchEvent(new PointerEvent('pointerup',{...b,pointerId:1,pointerType:'mouse',isPrimary:true}));"
        "o.dispatchEvent(new MouseEvent('mouseup',b));o.dispatchEvent(new MouseEvent('click',b));return true;"
    )
    wait_selector(automation, ".ui-select-popup[data-open]", "folder select close", absent=True)


def _create_inline_folder(automation: Automation, trigger_id: str, name: str) -> None:
    click(automation, f"[data-testid={trigger_id}-create-toggle]")
    wait_selector(automation, f"[data-testid={trigger_id}-create-input]", "inline folder input")
    set_input(automation, f"{trigger_id}-create-input", name)
    click(automation, f"[data-testid={trigger_id}-create-submit]")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid={trigger_id}-create-input]') && "
        f"(document.querySelector('[data-testid={trigger_id}]')?.textContent??'').includes({json.dumps(name)});",
        f"inline folder {name}",
    )


def _open_popup_menu(automation: Automation, trigger_selector: str) -> None:
    wait_selector(automation, trigger_selector, f"menu trigger {trigger_selector}")
    _dom_click(automation, trigger_selector)
    wait_selector(automation, ".ui-menu-popup [role=menuitem]", "popup menu")


def _click_popup_item(automation: Automation, label: str) -> None:
    wait_for(
        automation,
        f"return [...document.querySelectorAll('.ui-menu-popup [role=menuitem]')].some(el=>el.textContent.trim()==={json.dumps(label)});",
        f"menu item {label}",
    )
    click_text(automation, ".ui-menu-popup [role=menuitem]", label)


def _trigger_asset_menu_action(automation: Automation, asset_id: str, action: str) -> None:
    _open_popup_menu(automation, f"[data-testid=library-asset-menu-{asset_id}]")
    sel = f"[data-testid=library-asset-context-{action}-{asset_id}]"
    wait_selector(automation, sel, f"asset menu {action}")
    click(automation, sel)


def _trigger_asset_delete(automation: Automation, asset_id: str) -> None:
    _open_popup_menu(automation, f"[data-testid=library-asset-menu-{asset_id}]")
    sel = f"[data-testid=library-asset-context-delete-{asset_id}]"
    wait_selector(automation, sel, "asset menu delete")
    click(automation, sel)
    _click_popup_item(automation, "确认删除")


def _install_call_gate(automation: Automation, method: str, *, error: str | None = None, hold: bool = False) -> None:
    automation.eval(
        f"(()=>{{const h={MYGO_BRIDGE_JS},orig=h.postMessage.bind(h);"
        f"const st={{h,orig,method:{json.dumps(method)},err:{json.dumps(error)},hold:{str(hold).lower()},triggered:false,release:null}};"
        "h.postMessage=(enc)=>{if(!st.triggered&&typeof enc==='string'){try{"
        "const p=JSON.parse(enc.slice(enc.indexOf('{')));if(p?.t==='call'&&p.m===st.method){"
        "st.triggered=true;if(st.err!==null){h.postMessage=orig;window.__mygo.receive({t:'reply',k:p.k,id:p.id,ok:false,e:st.err});return;}"
        "if(st.hold){st.release=()=>{h.postMessage=orig;orig(enc);};return;}}}catch{}}return orig(enc);};"
        "window.__kbCallGate=st;return true;})()"
    )


def _release_call_gate(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "(()=>{const st=window.__kbCallGate;if(!st)return {triggered:false,released:false};"
        "st.h.postMessage=st.orig;const triggered=st.triggered,released=Boolean(st.release);"
        "if(st.release)st.release();delete window.__kbCallGate;return {triggered,released};})()"
    )


def _assert_layer_keys_isolated(automation: Automation, project_id: str, selector: str, label: str) -> None:
    flush_pending(automation)
    before = mygo_call(automation, "Projects.GetCanvas", project_id)
    press_key(automation, selector, "Delete", focus=True)
    press_key(automation, selector, "z", control=True, focus=True)
    time.sleep(0.2)
    flush_pending(automation)
    assert mygo_call(automation, "Projects.GetCanvas", project_id) == before, label


def _record_metadata(
    automation: Automation, project_id: str, output_asset_id: str,
    inputs: list[tuple[dict[str, Any], str]], provider_id: str, model_id: str, prompt: str,
) -> None:
    payload = {
        "asset_id": output_asset_id, "project_id": project_id, "provider_id": provider_id,
        "model_id": model_id, "input_mode": "reference",
        "prompt": [{"type": "text", "text": prompt}] if prompt else [],
        "params_json": '{"duration":"5"}', "created_at": 0,
        "inputs": [
            {
                "slot_index": idx, "role": "reference", "kind": "image", "name": name,
                "input_asset_id": asset["id"], "input_blob_id": asset["blob_id"], "removed": False,
            }
            for idx, (asset, name) in enumerate(inputs)
        ],
    }
    mygo_call(automation, "Assets.RecordAssetMetadata", payload)


def _drag_card_to_point(
    automation: Automation, selector: str, point: list[float],
    *, expect_node_id: str | None = None, expect_valid: bool | None = None, release: bool = True,
) -> None:
    wait_selector(automation, selector, f"drag card {selector}")
    automation.eval(
        f"const card=document.querySelector({json.dumps(selector)});card.scrollIntoView({{block:'center',inline:'center'}});"
        "const b=card.getBoundingClientRect(),m=document.querySelector('[data-testid=library-modal]').getBoundingClientRect();"
        f"const sx=b.left+b.width/2,sy=b.top+b.height/2,[tx,ty]={json.dumps(point)};"
        "let ox=sx,oy=sy;if(m.left>24)ox=Math.max(8,m.left-24);else if(innerWidth-m.right>24)ox=Math.min(innerWidth-8,m.right+24);"
        "else if(m.top>24)oy=Math.max(8,m.top-24);else oy=Math.min(innerHeight-8,m.bottom+24);"
        "const base={bubbles:true,cancelable:true,pointerId:41,pointerType:'mouse',isPrimary:true};"
        "card.dispatchEvent(new PointerEvent('pointerdown',{...base,button:0,buttons:1,clientX:sx,clientY:sy}));"
        "for(const [ax,ay] of [[ox,sy],[tx,ty]]){for(let s=1;s<=4;s++){"
        "const cx=(ax===ox?sx+(ox-sx)*s/4:ox+(tx-ox)*s/4),cy=(ax===ox?sy+(oy-sy)*s/4:oy+(ty-oy)*s/4);"
        "window.dispatchEvent(new PointerEvent('pointermove',{...base,buttons:1,clientX:cx,clientY:cy}));"
        "await new Promise(r=>requestAnimationFrame(r));}}await new Promise(r=>requestAnimationFrame(r));"
        f"const tn={json.dumps(expect_node_id)}?document.querySelector('[data-id=\"{expect_node_id or ''}\"]'):null;"
        "window.__kbDragState={body:document.body.classList.contains('library-dragging'),ghost:!!document.querySelector('[data-testid=library-drag-ghost]'),"
        "backdrop:!!document.querySelector('.ui-dialog-backdrop.is-dragging-out'),"
        "valid:tn?tn.classList.contains('is-library-drop-valid'):null,invalid:tn?tn.classList.contains('is-library-drop-invalid'):null};return true;"
    )
    st = automation.eval("return window.__kbDragState;")
    assert st["body"] and st["ghost"] and st["backdrop"], st
    if expect_valid is True:
        assert st["valid"] is True and st["invalid"] is False, st
    elif expect_valid is False:
        assert st["invalid"] is True and st["valid"] is False, st
    if release:
        automation.eval(
            f"const [x,y]={json.dumps(point)};window.dispatchEvent(new PointerEvent('pointerup',{{bubbles:true,cancelable:true,pointerId:41,pointerType:'mouse',isPrimary:true,button:0,buttons:0,clientX:x,clientY:y}}));return true;"
        )
        wait_for(
            automation,
            "return !document.body.classList.contains('library-dragging') && !document.querySelector('[data-testid=library-drag-ghost]') && !document.querySelector('.ui-dialog-backdrop.is-dragging-out');",
            "drag cleanup",
        )


def _drag_inside_modal(automation: Automation, source_sel: str, target_sel: str, expect_folder_id: str | None) -> None:
    wait_selector(automation, source_sel, f"inside drag source {source_sel}")
    wait_selector(automation, target_sel, f"inside drag target {target_sel}")
    automation.eval(
        f"const src=document.querySelector({json.dumps(source_sel)}),dst=document.querySelector({json.dumps(target_sel)});"
        "src.scrollIntoView({block:'center',inline:'center'});dst.scrollIntoView({block:'center',inline:'center'});"
        "const sb=src.getBoundingClientRect(),tb=dst.getBoundingClientRect(),sx=sb.left+sb.width/2,sy=sb.top+sb.height/2,tx=tb.left+tb.width*0.5,ty=tb.top+tb.height*0.5;"
        "const base={bubbles:true,cancelable:true,pointerId:42,pointerType:'mouse',isPrimary:true};"
        "src.dispatchEvent(new PointerEvent('pointerdown',{...base,button:0,buttons:1,clientX:sx,clientY:sy}));"
        "for(let s=1;s<=5;s++){window.dispatchEvent(new PointerEvent('pointermove',{...base,buttons:1,clientX:sx+(tx-sx)*s/5,clientY:sy+(ty-sy)*s/5}));await new Promise(r=>requestAnimationFrame(r));}"
        "await new Promise(r=>requestAnimationFrame(r));"
        f"const exp={json.dumps(expect_folder_id)};window.__kbInside={{tx,ty,body:document.body.classList.contains('library-dragging'),ghost:!!document.querySelector('[data-testid=library-drag-ghost]'),"
        "dropActive:exp!==null?!!document.querySelector(`[data-drop-folder-id=\"${exp}\"][data-drop-active=\"true\"]`):null,"
        "overDrop:[...document.elementsFromPoint(tx,ty)].some(el=>!!el.closest('[data-drop-folder-id]'))};return true;"
    )
    st = automation.eval("return window.__kbInside;")
    assert not st["body"] and st["ghost"], st
    assert (st["dropActive"] is True) if expect_folder_id is not None else (st["overDrop"] is False), st
    automation.eval(
        "const {tx,ty}=window.__kbInside;window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,cancelable:true,pointerId:42,pointerType:'mouse',isPrimary:true,button:0,buttons:0,clientX:tx,clientY:ty}));return true;"
    )
    wait_for(automation, "return !document.querySelector('[data-testid=library-drag-ghost]') && !document.querySelector('[data-drop-active=true]');", "inside drag cleanup")


# --- 阶段校验块 ---

def _verify_filters_geometry_and_menus(ctx: SuiteContext, automation: Automation, project_id: str, image_node: str, image_asset_id: str) -> None:
    open_config(automation, image_node)
    open_library(automation)
    wait_selector(automation, "[data-testid=library-tab-project][data-active]", "default project tab")
    open_library(automation, "assets")
    filters = automation.eval("return [...document.querySelectorAll('[data-testid=library-kind-filters] button')].map(b=>b.textContent.trim());")
    assert filters == ["全部", "视频", "图片", "音频"], filters
    wait_selector(automation, f"[data-testid=library-asset-{image_asset_id}]", "asset card")
    geom = automation.eval(
        "const m=document.querySelector('[data-testid=library-modal]').getBoundingClientRect(),"
        "h=document.querySelector('[data-testid=library-modal-header]'),t=h?.querySelector('h2');"
        "return {w:m.width,h:m.height,l:m.left,t:m.top,vw:innerWidth,vh:innerHeight,"
        "tabs:!!h?.querySelector('[role=tablist]'),close:!!h?.querySelector('[aria-label=关闭资源库]'),hiddenTitle:!!t&&t.getBoundingClientRect().width<=1};"
    )
    assert abs(geom["w"] - 860) < 1 and abs(geom["h"] - 560) < 1 and geom["tabs"] and geom["close"] and geom["hiddenTitle"], geom
    assert abs(geom["l"] - (geom["vw"] - geom["w"]) / 2) < 1 and abs(geom["t"] - (geom["vh"] - geom["h"]) / 2) < 1, geom
    ctx.capture_scene(automation, "kurobako-scene-07-library-modal.png")
    _assert_layer_keys_isolated(automation, project_id, "[data-testid=library-filter-image]", "library key isolation")

    # 卡片右键 / 键盘菜单、Escape 焦点分层、预览与保存弹层返回
    card = f"[data-testid=library-asset-{image_asset_id}]"
    menu_id = f"library-asset-context-menu-{image_asset_id}"
    context_menu(automation, card, x_offset=60, y_offset=60)
    wait_for(automation, f"return !!document.querySelector('[data-testid={menu_id}]') && document.activeElement?.textContent?.trim()==='预览';", "asset menu open")
    labels = automation.eval(f"return [...document.querySelectorAll('[data-testid={menu_id}] [role=menuitem]')].map(el=>el.textContent.trim());")
    assert labels == ["预览", "添加到画布", "保存到资源库", "删除素材"], labels
    press_key(automation, None, "Delete")
    time.sleep(0.1)
    assert not exists(automation, "[data-testid=asset-usage-dialog]")
    press_escape(automation, f"[data-testid={menu_id}]")
    wait_for(automation, f"return !document.querySelector('[data-testid={menu_id}]') && document.activeElement?.matches({json.dumps(card)});", "menu escape restores card focus")

    press_key(automation, card, "ContextMenu", code="ContextMenu", focus=True)
    wait_selector(automation, f"[data-testid={menu_id}]", "keyboard context menu")
    press_escape(automation, f"[data-testid={menu_id}]")
    wait_selector(automation, f"[data-testid={menu_id}]", "keyboard menu close", absent=True)

    # 预览快捷键与菜单项保持资源库打开，Escape 逐层关闭
    _trigger_asset_menu_action(automation, image_asset_id, "preview")
    open_viewer(automation)
    close_viewer(automation)
    assert exists(automation, "[data-testid=library-modal]")
    for key, code in (("Enter", "Enter"), (" ", "Space")):
        press_key(automation, card, key, code=code, focus=True)
        open_viewer(automation)
        close_viewer(automation)
    double_click(automation, card)
    open_viewer(automation)
    assert exists(automation, "[data-testid=library-modal]") and not exists(automation, "[data-testid=node-configuration-dock]")
    press_escape(automation, "[aria-label=媒体查看器]")
    wait_for(automation, "return !document.querySelector('[aria-label=媒体查看器]') && !!document.querySelector('[data-testid=library-modal]');", "viewer escape returns to library")

    context_menu(automation, card, x_offset=60, y_offset=60)
    wait_selector(automation, f"[data-testid=library-asset-context-save-{image_asset_id}]", "save menu item")
    click(automation, f"[data-testid=library-asset-context-save-{image_asset_id}]")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save dialog from card menu")
    press_escape(automation, "[data-testid=save-library-dialog]")
    wait_for(automation, "return !document.querySelector('[data-testid=save-library-dialog]') && !!document.querySelector('[data-testid=library-modal]');", "save dialog escape returns to library")
    close_library(automation)


def _verify_asset_add_and_inflight_gates(automation: Automation, project_id: str, asset_id: str) -> None:
    before = set(node_ids(automation))
    center = automation.eval("const r=document.querySelector('.ticket-canvas').getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2];")
    open_library(automation, "assets")
    card = f"[data-testid=library-asset-{asset_id}]"
    context_menu(automation, card, x_offset=60, y_offset=60)
    wait_selector(automation, f"[data-testid=library-asset-context-add-{asset_id}]", "add menu item")
    click(automation, f"[data-testid=library-asset-context-add-{asset_id}]")
    wait_selector(automation, "[data-testid=library-modal]", "library closes on add", absent=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(before) + 1};", "node created from asset")
    created_id = next(nid for nid in node_ids(automation) if nid not in before)
    assert get_node(automation, created_id)["current_asset_id"] == asset_id
    pos = automation.eval(
        f"const z=Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom),"
        f"b=document.querySelector('[data-id=\"{created_id}\"]').getBoundingClientRect(),[cx,cy]={json.dumps(center)};"
        "return {dl:Math.abs(b.left-(cx-112*z)),dt:Math.abs(b.top-(cy-63*z))};"
    )
    assert pos["dl"] < 2 and pos["dt"] < 2, pos
    canvas_key(automation, "z", control=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(before)};", "undo added asset node")

    # 原子创建失败保留在资源库并释放锁
    open_library(automation, "assets")
    _install_call_gate(automation, "Projects.CreateCanvasNodeFromAsset", error='kurobako_err:{"code":"library_operation_failed"}')
    click(automation, f"[data-testid=library-asset-add-{asset_id}]")
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=library-error]')?.textContent.includes('资源库操作失败') && !document.querySelector('[data-testid=library-asset-add-{asset_id}]').disabled;",
        "create failure unlocks",
    )
    assert _release_call_gate(automation)["triggered"]
    assert len(node_ids(automation)) == len(before)

    # 关闭重开资源库保持在途锁定，旧请求完成不关闭新弹窗
    _install_call_gate(automation, "Projects.CreateCanvasNodeFromAsset", hold=True)
    click(automation, f"[data-testid=library-asset-add-{asset_id}]")
    wait_for(automation, "return window.__kbCallGate?.triggered===true;", "create held")
    close_library(automation)
    open_library(automation, "assets")
    wait_for(automation, f"return document.querySelector('[data-testid=library-asset-add-{asset_id}]')?.disabled===true;", "reopened library stays locked")
    click(automation, f"[data-testid=library-asset-add-{asset_id}]")
    time.sleep(0.15)
    assert len(mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]) == len(before)
    assert _release_call_gate(automation)["released"]
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=library-asset-add-{asset_id}]').disabled && !!document.querySelector('[data-testid=library-modal]') && document.querySelectorAll('.react-flow__node').length==={len(before) + 1};",
        "released create finishes without closing reopened library",
    )
    close_library(automation)
    canvas_key(automation, "z", control=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(before)};", "undo delayed create")


def _verify_library_folders_and_cross_items(
    ctx: SuiteContext, automation: Automation, project_a: str, provider_id: str,
    image_path: Path, alive_path: Path, removed_path: Path, media_root: Path, extra_output_id: str,
) -> dict[str, Any]:
    # 目录创建、树与卡片双入口重命名、菜单与内部拖放移动、非空删除拒绝
    _open_tab(automation, "project")
    click(automation, "[data-testid=library-create-folder]")
    wait_selector(automation, "[data-testid=library-create-folder-input]", "create folder input")
    set_input(automation, "library-create-folder-input", "项目目录")
    press_key(automation, "[data-testid=library-create-folder-input]", "Enter", code="Enter")
    proj_folder = wait_until(lambda: _find_folder(_library_snapshot(automation, "project", project_a), "项目目录")["id"], "project folder")

    click(automation, f"[data-testid=library-folder-{proj_folder}]")
    wait_selector(automation, f"[data-testid=library-folder-{proj_folder}][aria-current=location]", "active project folder")
    click(automation, "[data-testid=library-create-folder]")
    set_input(automation, "library-create-folder-input", "子目录")
    press_key(automation, "[data-testid=library-create-folder-input]", "Enter", code="Enter")
    child_folder = wait_until(lambda: _find_folder(_library_snapshot(automation, "project", project_a), "子目录", proj_folder)["id"], "child folder")

    # 目录卡片右键菜单与 Escape
    card = f"[data-testid=library-folder-card-{child_folder}]"
    fmenu = f"library-folder-context-menu-{child_folder}"
    context_menu(automation, card, x_offset=40, y_offset=20)
    wait_selector(automation, f"[data-testid={fmenu}]", "folder context menu")
    assert automation.eval(f"return [...document.querySelectorAll('[data-testid={fmenu}] [role=menuitem]')].map(e=>e.textContent.trim());") == ["打开", "重命名", "移动到…", "删除空目录"]
    press_escape(automation, f"[data-testid={fmenu}]")
    wait_for(automation, f"return !document.querySelector('[data-testid={fmenu}]') && document.activeElement?.matches({json.dumps(card)});", "folder menu escape focus")

    _open_popup_menu(automation, f"[data-testid=library-folder-card-menu-{child_folder}]")
    _click_popup_item(automation, "重命名")
    wait_selector(automation, f"[data-testid=library-folder-rename-{child_folder}]", "folder rename input")
    set_input(automation, f"library-folder-rename-{child_folder}", "子目录改名")
    press_key(automation, f"[data-testid=library-folder-rename-{child_folder}]", "Enter", code="Enter")
    wait_for(automation, f"return document.querySelector('[data-testid=library-folder-{child_folder}]')?.textContent.includes('子目录改名');", "folder renamed")

    _open_popup_menu(automation, f"[data-testid=library-folder-menu-{child_folder}]")
    _click_popup_item(automation, "移动到…")
    wait_selector(automation, "[data-testid=library-move-dialog]", "move dialog")
    click(automation, "[data-testid=library-move-option-root]")
    click(automation, "[data-testid=library-move-confirm]")
    wait_selector(automation, "[data-testid=library-move-dialog]", "move dialog close", absent=True)
    click(automation, "[data-testid=library-folder-root]")
    wait_selector(automation, card, "moved folder card in root")
    _drag_inside_modal(automation, card, f"[data-testid=library-folder-{proj_folder}]", proj_folder)
    wait_until(lambda: _find_folder(_library_snapshot(automation, "project", project_a), "子目录改名", proj_folder)["id"] == child_folder, "folder moved back via drag")

    # 保存项目媒体与文本到资源库，验证非空目录删除被拒、切换作用域重置目录
    alive_asset = mygo_call(automation, "Assets.ImportMediaFile", project_a, str(alive_path))
    removed_asset = mygo_call(automation, "Assets.ImportMediaFile", project_a, str(removed_path))
    _open_tab(automation, "assets")
    _trigger_asset_menu_action(automation, alive_asset["id"], "save")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save asset dialog")
    set_input(automation, "save-library-name", "项目媒体")
    click(automation, "[data-testid=save-library-scope-project]")
    _select_folder_option(automation, "save-library-folder", proj_folder)
    click(automation, "[data-testid=save-library-submit]")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save asset close", absent=True)

    _open_tab(automation, "project")
    click(automation, f"[data-testid=library-folder-{proj_folder}]")
    _open_popup_menu(automation, f"[data-testid=library-folder-menu-{proj_folder}]")
    _click_popup_item(automation, "删除空目录")
    _click_popup_item(automation, "确认删除")
    wait_for(automation, "return (document.querySelector('[data-testid=library-error]')?.textContent??'').includes('该文件夹不为空');", "non-empty folder reject")

    # 全局目录 + 导入全局媒体 + 重命名/移动
    _open_tab(automation, "global")
    click(automation, "[data-testid=library-create-folder]")
    set_input(automation, "library-create-folder-input", "全局素材")
    press_key(automation, "[data-testid=library-create-folder-input]", "Enter", code="Enter")
    global_folder = wait_until(lambda: _find_folder(_library_snapshot(automation, "global"), "全局素材")["id"], "global folder")
    click(automation, "[data-testid=library-create-folder]")
    set_input(automation, "library-create-folder-input", "全局提示词")
    press_key(automation, "[data-testid=library-create-folder-input]", "Enter", code="Enter")
    prompt_folder = wait_until(lambda: _find_folder(_library_snapshot(automation, "global"), "全局提示词")["id"], "prompt folder")

    click(automation, "[data-testid=library-tab-project]")
    wait_selector(automation, "[data-testid=library-folder-root][aria-current=location]", "switch back resets root")
    _open_tab(automation, "global")
    click(automation, f"[data-testid=library-folder-{global_folder}]")
    install_native_responses(automation, {"MediaFiles.ChooseMedia": str(alive_path)})
    click(automation, "[data-testid=library-import-media]")
    global_item = wait_until(lambda: _find_named(_library_snapshot(automation, "global")["asset_items"], alive_path.name), "global media imported")
    click(automation, "[data-testid=library-folder-all]")
    wait_selector(automation, f"[data-testid=library-item-{global_item['id']}]", "global item in all view")
    _open_popup_menu(automation, f"[data-testid=library-item-menu-{global_item['id']}]")
    _click_popup_item(automation, "重命名")
    wait_selector(automation, f"[data-testid=library-item-rename-{global_item['id']}]", "item rename input")
    set_input(automation, f"library-item-rename-{global_item['id']}", "全局共享图片")
    press_key(automation, f"[data-testid=library-item-rename-{global_item['id']}]", "Enter", code="Enter")
    wait_until(lambda: _find_named(_library_snapshot(automation, "global")["asset_items"], "全局共享图片")["id"] == global_item["id"], "item renamed")
    _drag_inside_modal(automation, f"[data-testid=library-item-{global_item['id']}]", "[data-testid=library-subbar]", None)
    close_library(automation)

    # 文本节点保存项目库（内联建目录 + 两步删除）与全局库（切换作用域重置目录）
    text_node = add_node(automation, "text")
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.25)
    open_text_editor(automation, text_node)
    replace_editor_text(automation, "第一场：雨夜车站在故事里的屏幕")
    press_escape(automation, ".text-editor-window")
    wait_until(lambda: "第一场：雨夜车站" in get_node(automation, text_node)["text_body"], "text saved")

    node_context(automation, text_node, "node-context-save-library")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save text dialog")
    set_input(automation, "save-library-name", "项目剧本片段")
    _create_inline_folder(automation, "save-library-folder", "文本内联目录")
    click(automation, "[data-testid=save-library-submit]")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save text close", absent=True)
    proj_text_item = wait_until(lambda: _find_named(_library_snapshot(automation, "project", project_a)["asset_items"], "项目剧本片段"), "project text item")

    _open_tab(automation, "project")
    click(automation, "[data-testid=library-folder-all]")
    _open_popup_menu(automation, f"[data-testid=library-item-menu-{proj_text_item['id']}]")
    _click_popup_item(automation, "删除")
    _click_popup_item(automation, "确认删除")
    wait_until(lambda: all(i["id"] != proj_text_item["id"] for i in _library_snapshot(automation, "project", project_a)["asset_items"]), "text item deleted")
    close_library(automation)

    node_context(automation, text_node, "node-context-save-library")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save global text")
    set_input(automation, "save-library-name", "全局剧本片段")
    _select_folder_option(automation, "save-library-folder", proj_folder)
    click(automation, "[data-testid=save-library-scope-global]")
    wait_for(automation, "return (document.querySelector('[data-testid=save-library-folder]')?.textContent??'').trim()==='根目录';", "scope switch resets folder")
    _select_folder_option(automation, "save-library-folder", global_folder)
    click(automation, "[data-testid=save-library-submit]")
    wait_selector(automation, "[data-testid=save-library-dialog]", "save global text close", absent=True)

    # 创建第二个输出节点用于二级作用域扩展校验 + 历史元数据绑定
    output_node = add_node(automation, "image")
    output_asset_id = import_node_media(automation, output_node, image_path)
    video_node = add_node(automation, "image")
    video_asset_id = import_node_media(automation, video_node, alive_path)
    model_id = get_config(automation, output_node)["model_id"]
    _record_metadata(automation, project_a, output_asset_id, [(alive_asset, "存活参考.png"), (removed_asset, "已移除参考.png")], provider_id, model_id, "跨项目复用镜头提示词")
    wait_until(lambda: get_node(automation, output_node)["media"].get("has_metadata") is True, "output metadata recorded")

    # 一级删除保护定位与二级删除保护（含作用域扩展）+ 保存提示词断链占位
    _verify_two_tier_deletion(automation, project_a, output_node, output_asset_id, video_asset_id, removed_asset["id"], image_path)

    node_context(automation, output_node, "node-context-save-prompt")
    wait_selector(automation, "[data-testid=save-prompt-dialog]", "save prompt dialog")
    att = automation.eval(
        "const live=document.querySelector('[data-testid=save-prompt-attachment-0] input[type=checkbox]'),"
        "rem=document.querySelector('[data-testid=save-prompt-attachment-removed-1]');"
        "return {lc:live?.checked,ld:live?.disabled,rd:rem?.dataset.removed,rdd:rem?.querySelector('input')?.disabled,rc:rem?.querySelector('input')?.checked,rt:rem?.textContent??''};"
    )
    assert att["lc"] is True and att["ld"] is False and att["rd"] == "true" and att["rdd"] is True and att["rc"] is False and "已移除（不可用）" in att["rt"], att
    ctx.capture_scene(automation, "kurobako-scene-10-save-prompt.png")
    set_input(automation, "save-prompt-name", "全局复用提示词")
    click(automation, "[data-testid=save-prompt-scope-global]")
    _select_folder_option(automation, "save-prompt-folder", prompt_folder)
    _create_inline_folder(automation, "save-prompt-folder", "提示词子目录")
    click(automation, "[data-testid=save-prompt-submit]")
    wait_selector(automation, "[data-testid=save-prompt-dialog]", "save prompt close", absent=True)
    saved_prompt = wait_until(lambda: _find_named(_library_snapshot(automation, "global")["prompts"], "全局复用提示词"), "saved prompt created")
    assert len(saved_prompt["attachments"]) == 1, saved_prompt

    _open_tab(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
    wait_selector(automation, f"[data-testid=library-prompt-{saved_prompt['id']}]", "saved prompt card")
    ctx.capture_scene(automation, "kurobako-scene-09-library.png")
    close_library(automation)

    # 跨资产在途删除确认所属权隔离
    _verify_detach_ownership(automation, project_a, image_path, extra_output_id)

    proj_a_media = _find_named(_library_snapshot(automation, "project", project_a)["asset_items"], "项目媒体")
    return {
        "output_node": output_node, "alive_asset": alive_asset, "global_folder": global_folder,
        "global_item": global_item, "saved_prompt": saved_prompt,
        "proj_a_media": proj_a_media, "proj_text_item": proj_text_item, "media_root": media_root,
    }


def _verify_two_tier_deletion(
    automation: Automation, project_a: str, output_node: str, output_asset_id: str,
    video_asset_id: str, removed_asset_id: str, image_path: Path,
) -> None:
    # 一级删除保护：核对缩略图/节点名/整行定位关闭两层且 DOM 焦点落主卡
    _open_tab(automation, "assets")
    _trigger_asset_delete(automation, output_asset_id)
    wait_selector(automation, "[data-testid=asset-usage-dialog]", "tier 1 usage dialog")
    node_name = get_node(automation, output_node)["name"]
    row_ok = automation.eval(
        f"const r=document.querySelector('[data-testid=asset-usage-{output_node}]');"
        f"return r?.tagName==='BUTTON' && r.textContent.includes({json.dumps(node_name)}) && "
        "r.textContent.includes('当前节点内容 · 图片节点') && r.title==='定位到画布节点' && "
        "Boolean(r.querySelector('[data-testid=asset-usage-thumbnail] img')?.getAttribute('src')) && Boolean(r.querySelector('[data-testid=asset-usage-locate-icon]'));"
    )
    assert row_ok, f"tier 1 usage row invalid for {output_node}"
    _assert_layer_keys_isolated(automation, project_a, "[data-testid=asset-usage-dialog] button", "usage dialog key isolation")
    press_escape(automation, "[data-testid=asset-usage-dialog]")
    wait_for(automation, "return !document.querySelector('[data-testid=asset-usage-dialog]') && !!document.querySelector('[data-testid=library-modal]');", "tier 1 escape")
    _trigger_asset_delete(automation, output_asset_id)
    wait_selector(automation, f"[data-testid=asset-usage-{output_node}]", "tier 1 locate row")
    click(automation, f"[data-testid=asset-usage-{output_node}]")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=asset-usage-dialog]') && !document.querySelector('[data-testid=library-modal]') && "
        f"document.querySelector('[data-id=\"{output_node}\"]')?.classList.contains('selected') && "
        f"document.activeElement===document.querySelector('[data-id=\"{output_node}\"] .node-main-card');",
        "tier 1 locate closes dialogs, selects node, and focuses main card",
    )
    wait_for(
        automation,
        f"const n=document.querySelector('[data-id=\"{output_node}\"]').getBoundingClientRect(),c=document.querySelector('.ticket-canvas').getBoundingClientRect();"
        "return Math.abs((n.left+n.width/2)-(c.left+c.width/2))<3 && Math.abs((n.top+n.height/2)-(c.top+c.height/2))<3;",
        "tier 1 locate centers node",
    )

    # 二级删除保护：历史引用确认前影响范围扩大，确认后查看器展示断链占位
    _open_tab(automation, "assets")
    click(automation, "[data-testid=library-filter-image]")
    wait_selector(automation, f"[data-testid=library-asset-{removed_asset_id}]", "removed asset card")
    _trigger_asset_delete(automation, removed_asset_id)
    wait_for(automation, "return document.querySelector('[data-testid=asset-usage-dialog]')?.dataset.tier==='2';", "tier 2 dialog")
    assert exists(automation, f"[data-testid=asset-usage-output-{output_asset_id}]")
    removed_rec = mygo_call(automation, "Assets.GetAsset", removed_asset_id)
    _record_metadata(automation, project_a, video_asset_id, [(removed_rec, "扩展参考.png")], "p", "m", "视频扩展参考")
    click(automation, "[data-testid=confirm-detach-delete]")
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=asset-usage-expanded]') && !!document.querySelector('[data-testid=asset-usage-output-{output_asset_id}]') && "
        f"!!document.querySelector('[data-testid=asset-usage-output-{video_asset_id}]');",
        "tier 2 scope expanded",
    )
    click(automation, "[data-testid=confirm-detach-delete]")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=library-asset-{removed_asset_id}]') && !document.querySelector('[data-testid=asset-usage-dialog]');",
        "tier 2 deleted",
    )
    close_library(automation)
    node_context(automation, output_node, "node-context-metadata")
    open_viewer(automation)
    wait_selector(automation, "[data-testid=metadata-input-removed-1]", "removed input placeholder")
    assert "已移除（不可用）" in automation.eval("return document.querySelector('[data-testid=metadata-input-removed-1]').textContent;")
    close_viewer(automation)


def _verify_detach_ownership(automation: Automation, project_a: str, image_path: Path, extra_output: str) -> None:
    def make_ref_pair() -> tuple[str, str, str]:
        keep = add_node(automation, "image")
        out_id = import_node_media(automation, keep, image_path)
        temp = add_node(automation, "image")
        ref_id = import_node_media(automation, temp, image_path)
        node_context(automation, temp, "node-context-delete")
        wait_selector(automation, f'[data-id="{temp}"]', "temp node removed", absent=True)
        _record_metadata(automation, project_a, out_id, [(mygo_call(automation, "Assets.GetAsset", ref_id), "ref.png")], "p", "m", "ownership")
        return keep, out_id, ref_id

    keep_a, out_a, ref_a = make_ref_pair()
    keep_b, out_b, ref_b = make_ref_pair()
    _open_tab(automation, "assets")
    _trigger_asset_delete(automation, ref_a)
    wait_selector(automation, f"[data-testid=asset-usage-output-{out_a}]", "dialog A")
    _install_call_gate(automation, "Assets.DeleteProjectAsset", hold=True)
    click(automation, "[data-testid=confirm-detach-delete]")
    wait_for(automation, "return window.__kbCallGate?.triggered===true;", "detach A held")
    press_escape(automation, "[data-testid=asset-usage-dialog]")
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=asset-usage-dialog]') && document.querySelector('[data-testid=library-asset-menu-{ref_a}]')?.disabled===true;",
        "dismissed dialog retains lock on A",
    )
    _trigger_asset_delete(automation, ref_b)
    wait_selector(automation, f"[data-testid=asset-usage-output-{out_b}]", "dialog B")
    _record_metadata(automation, project_a, extra_output, [(mygo_call(automation, "Assets.GetAsset", ref_a), "more.png")], "p", "m", "expanded")
    assert _release_call_gate(automation)["released"]
    wait_for(automation, f"return document.querySelector('[data-testid=library-asset-menu-{ref_a}]')?.disabled===false;", "A lock released")
    assert automation.eval(f"return !document.querySelector('[data-testid=confirm-detach-delete]').disabled && !!document.querySelector('[data-testid=asset-usage-output-{out_b}]') && !document.querySelector('[data-testid=asset-usage-output-{extra_output}]');")
    press_escape(automation, "[data-testid=asset-usage-dialog]")
    close_library(automation)
    for nid in (keep_a, keep_b):
        node_context(automation, nid, "node-context-delete")
        wait_selector(automation, f'[data-id="{nid}"]', "ownership cleanup", absent=True)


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


def _verify_cross_project_b(
    automation: Automation, project_b: str, project_b_asset: dict[str, Any], project_b_path: Path,
    alive_path: Path, state_a: dict[str, Any], provider_primary: str, second_provider: dict[str, Any],
    second_model: dict[str, Any], data_dir: Path,
) -> dict[str, Any]:
    media_root: Path = state_a["media_root"]
    global_item = state_a["global_item"]
    saved_prompt = state_a["saved_prompt"]
    global_folder = state_a["global_folder"]

    files_before_b = _media_files(media_root)
    _open_tab(automation, "global")
    click(automation, f"[data-testid=library-folder-{global_folder}]")
    double_click(automation, f"[data-testid=library-item-{global_item['id']}]")
    open_viewer(automation)
    export_path = data_dir / "global-export.png"
    install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(export_path)})
    click(automation, "[data-testid=media-viewer] [aria-label=另存为]")
    wait_export_bytes(export_path, alive_path.read_bytes())
    close_viewer(automation)

    # 跨弹窗拖放回空白画布、弹窗遮挡不穿透、空节点填充、非空节点拒绝且不新增物理 Blob
    before = set(node_ids(automation))
    pane_pt = automation.eval("const r=document.querySelector('.react-flow__pane').getBoundingClientRect();return [r.left+r.width*0.18,r.top+r.height*0.72];")
    _drag_card_to_point(automation, f"[data-testid=library-item-{global_item['id']}]", pane_pt)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(before) + 1};", "blank drop creates node")
    dropped_node = next(n for n in node_ids(automation) if n not in before)
    assert mygo_call(automation, "Assets.GetAsset", get_node(automation, dropped_node)["current_asset_id"])["blob_id"] == global_item["blob_id"]
    close_library(automation)

    empty_node = add_node(automation, "image")
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.25)
    # 先验证节点留在弹窗覆盖下拖放不穿透，再移到弹窗外拖放填充与拒绝覆盖
    pt_inside = _node_point(automation, empty_node)
    _open_tab(automation, "global")
    click(automation, f"[data-testid=library-folder-{global_folder}]")
    if automation.eval(f"const m=document.querySelector('[data-testid=library-modal]').getBoundingClientRect(),[x,y]={json.dumps(pt_inside)};return x>=m.left&&x<=m.right&&y>=m.top&&y<=m.bottom;"):
        _drag_card_to_point(automation, f"[data-testid=library-item-{global_item['id']}]", pt_inside)
        assert not get_node(automation, empty_node).get("current_asset_id")
    close_library(automation)
    outside_y = automation.eval("return innerHeight - 80;")
    drag_node(automation, empty_node, 0, outside_y - _node_point(automation, empty_node)[1])
    pt_outside = _node_point(automation, empty_node)
    _open_tab(automation, "global")
    click(automation, f"[data-testid=library-folder-{global_folder}]")
    _drag_card_to_point(automation, f"[data-testid=library-item-{global_item['id']}]", pt_outside, expect_node_id=empty_node, expect_valid=True)
    wait_until(lambda: bool(get_node(automation, empty_node).get("current_asset_id")), "empty node filled")
    filled_asset_id = get_node(automation, empty_node)["current_asset_id"]
    assert mygo_call(automation, "Assets.GetAsset", filled_asset_id)["blob_id"] == global_item["blob_id"]

    _open_tab(automation, "global")
    click(automation, f"[data-testid=library-folder-{global_folder}]")
    _drag_card_to_point(automation, f"[data-testid=library-item-{global_item['id']}]", _node_point(automation, empty_node), expect_node_id=empty_node, expect_valid=False)
    wait_for(automation, "return !!document.querySelector('[data-testid=library-error]')?.textContent;", "non-empty drop rejected")
    assert get_node(automation, empty_node)["current_asset_id"] == filled_asset_id
    assert _media_files(media_root) == files_before_b
    close_library(automation)

    # 引用选择器合并展示当前项目库 + 全局库，排除其他项目 A 与文本条目
    proj_b_media = _find_named(_library_snapshot(automation, "project", project_b)["asset_items"], "B 项目素材")
    ref_target = add_node(automation, "image")
    open_config(automation, ref_target)
    click_text(automation, ".configuration-mode-tabs button", "参考生图")
    wait_config(automation, ref_target, lambda d: d.get("input_mode") == "reference", "reference mode")
    click(automation, "[aria-label=添加参考素材]")
    wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker")
    click(automation, "[data-testid=reference-tab-library]")
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-library-item-{global_item['id']}]') && "
        f"!!document.querySelector('[data-testid=reference-library-item-{proj_b_media['id']}]') && "
        f"!document.querySelector('[data-testid=reference-library-item-{state_a['proj_a_media']['id']}]') && "
        f"!document.querySelector('[data-testid=reference-library-item-{state_a['proj_text_item']['id']}]');",
        "merged reference library excludes project A and text",
    )
    click(automation, f"[data-testid=reference-library-item-{global_item['id']}]")
    wait_config(automation, ref_target, lambda d: any(s["kind"] == "independent_asset" for s in d["references"]), "library reference applied")
    close_config(automation)

    # SavedPrompt 无选中自动建节点 + 有选中非空草稿覆盖取消保留/确认覆盖 + 原供应商删除提示重选
    _clear_selection(automation)
    before_auto = set(node_ids(automation))
    _open_tab(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
    click(automation, "[data-testid=library-item-filter-prompts]")
    wait_for(automation, f"return document.querySelector('[data-testid=library-prompt-apply-{saved_prompt['id']}]')?.textContent?.trim()==='新建图片节点';", "auto-create label")
    click(automation, f"[data-testid=library-prompt-apply-{saved_prompt['id']}]")
    wait_for(automation, f"return !document.querySelector('[data-testid=library-modal]') && document.querySelectorAll('.react-flow__node').length==={len(before_auto) + 1};", "auto node created")
    auto_node = next(n for n in node_ids(automation) if n not in before_auto)
    wait_config(automation, auto_node, lambda d: config_prompt_text(d) == "跨项目复用镜头提示词", "auto node prompt")

    prompt_target = add_node(automation, "image")
    open_config(automation, prompt_target)
    set_prompt(automation, "保留的本地草稿")
    wait_config(automation, prompt_target, lambda d: config_prompt_text(d) == "保留的本地草稿", "local config")
    _open_tab(automation, "global")
    click(automation, "[data-testid=library-folder-all]")
    click(automation, "[data-testid=library-item-filter-prompts]")
    double_click(automation, f"[data-testid=library-prompt-{saved_prompt['id']}]")
    wait_selector(automation, "[data-testid=saved-prompt-detail-dialog]", "prompt detail")
    assert automation.eval("return document.querySelector('[data-testid=saved-prompt-detail-apply]')?.textContent?.trim();") == "应用到选中节点"
    click(automation, "[aria-label=关闭提示词详情]")
    wait_selector(automation, "[data-testid=saved-prompt-detail-dialog]", "prompt detail close", absent=True)

    # 取消覆盖保留原草稿与资源库
    click(automation, f"[data-testid=library-prompt-apply-{saved_prompt['id']}]")
    wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='config-overwrite-cancel';", "overwrite preview dialog")
    click(automation, "[data-testid=config-overwrite-cancel]")
    wait_selector(automation, "[data-testid=config-overwrite-dialog]", "overwrite close", absent=True)
    assert exists(automation, "[data-testid=library-modal]") and config_prompt_text(get_config(automation, prompt_target)) == "保留的本地草稿"

    # 确认覆盖应用，提示原供应商已删并重新选型
    wait_for(automation, f"return !document.querySelector('[data-testid=library-prompt-apply-{saved_prompt['id']}]')?.disabled;", "apply enabled")
    click(automation, f"[data-testid=library-prompt-apply-{saved_prompt['id']}]")
    wait_selector(automation, "[data-testid=config-overwrite-confirm]", "overwrite confirm")
    click(automation, "[data-testid=config-overwrite-confirm]")
    wait_selector(automation, "[data-testid=library-modal]", "library closes on apply", absent=True)
    wait_config(automation, prompt_target, lambda d: config_prompt_text(d) == "跨项目复用镜头提示词", "prompt overwritten")
    applied = get_config(automation, prompt_target)
    assert applied["provider_id"] == provider_primary and applied["evaluated"]["model_status"] == "unavailable" and len(applied["references"]) == 1, applied
    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=configuration-model-trigger]'),g=document.querySelector('[data-testid=configuration-generate]');"
        "return !document.querySelector('[data-testid=configuration-feedback]')&&t?.dataset.unavailable==='true'&&"
        "t.textContent.includes('供应商不可用')&&g?.disabled===true&&g?.dataset.generateState==='invalid';",
        "deleted provider unavailable state",
    )
    click(automation, "[data-testid=configuration-model-trigger]")
    opt_sel = f"[data-provider-id={json.dumps(second_provider['id'])}][data-model-id={json.dumps(second_model['model_id'])}]"
    wait_selector(automation, opt_sel, "second provider model")
    click(automation, opt_sel)
    wait_config(automation, prompt_target, lambda d: d.get("provider_id") == second_provider["id"] and config_prompt_text(d) == "跨项目复用镜头提示词" and len(d["references"]) == 1, "reselected provider preserves config")
    wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===false&&g?.dataset.generateState==='ready';", "generate ready after reselect")
    close_config(automation)
    return {"prompt_target": prompt_target, "second_provider_id": second_provider["id"]}


# --- 双进程生命周期入口 ---

def _first_phase(automation: Automation, _window: int, pid: int, temp_path: Path, _env: dict[str, str], ctx: SuiteContext) -> dict[str, Any]:
    project_a = create_project(automation, "Resource Library A")
    p1 = providers.create_minimax_provider(automation, "主媒体供应商", models=("image-01",))["id"]
    fixtures = temp_path / "fixtures"
    image_path = write_png(fixtures / "output.png", 12, 8, (77, 126, 168))
    alive_path = write_png(fixtures / "alive.png", 10, 10, (124, 178, 112))
    removed_path = write_png(fixtures / "removed.png", 10, 10, (192, 108, 92))
    b_path = write_png(fixtures / "b-only.png", 10, 10, (98, 128, 196))

    image_node = add_node(automation, "image")
    image_asset_id = import_node_media(automation, image_node, image_path)
    _verify_filters_geometry_and_menus(ctx, automation, project_a, image_node, image_asset_id)
    _verify_asset_add_and_inflight_gates(automation, project_a, image_asset_id)

    media_root = database_path_for_pid(pid).parent / "media"
    state_a = _verify_library_folders_and_cross_items(ctx, automation, project_a, p1, image_path, alive_path, removed_path, media_root, image_asset_id)

    # 建备用供应商并删除原供应商，再切到项目 B 验收跨项目复用
    p2 = providers.create_minimax_provider(automation, "备用媒体供应商", models=("image-01",))
    second_model = next(m for m in mygo_call(automation, "Generation.ListModels", "image") if m["provider_id"] == p2["id"])
    mygo_call(automation, "Generation.DeleteProvider", p1)

    project_b = create_project(automation, "Resource Library B")
    project_b_asset = mygo_call(automation, "Assets.ImportMediaFile", project_b, str(b_path))
    mygo_call(automation, "Library.SaveProjectAssetToLibrary", {"scope": "project", "project_id": project_b, "folder_id": "", "asset_id": project_b_asset["id"], "name": "B 项目素材"})
    b_state = _verify_cross_project_b(automation, project_b, project_b_asset, b_path, alive_path, state_a, p1, p2, second_model, fixtures)

    # 回项目 A 清理节点占用与引用后导入独立清理样本，删除项目 A 确认全局库存活
    back_to_projects(automation)
    open_project(automation, project_a)
    wait_selector(automation, f'[data-id="{state_a["output_node"]}"]', "output node after reopen")
    node_context(automation, state_a["output_node"], "node-context-delete")
    wait_selector(automation, f'[data-id="{state_a["output_node"]}"]', "output node deleted", absent=True)
    usages = mygo_call(automation, "Assets.AssetUsages", state_a["alive_asset"]["id"])
    output_ids = sorted({u["output_asset_id"] for u in usages if u.get("output_asset_id")})
    mygo_call(automation, "Assets.DeleteProjectAsset", state_a["alive_asset"]["id"], output_ids, True)

    cleanup_src = write_png(fixtures / "cleanup.png", 4, 3, (37, 91, 142))
    files_before = _media_files(media_root)
    cleanup_item = mygo_call(automation, "Library.ImportMediaFile", {"scope": "global", "project_id": "", "folder_id": "", "name": "清理素材", "source_path": str(cleanup_src)})
    new_files = _media_files(media_root) - files_before
    assert len(new_files) == 1, new_files
    cleanup_blob_path = str(media_root / next(iter(new_files)))
    assert Path(cleanup_blob_path).is_file()

    back_to_projects(automation)
    mygo_call(automation, "Projects.DeleteProject", project_a)
    wait_selector(automation, f"[data-testid=project-card-{project_a}]", "project A deleted", absent=True)
    automation.menu("文件", "退出 Kurobako")
    return {
        "project_b": project_b, "global_item_id": state_a["global_item"]["id"],
        "saved_prompt_id": state_a["saved_prompt"]["id"], "cleanup_item_id": cleanup_item["id"],
        "cleanup_blob_path": cleanup_blob_path, **b_state,
    }


def _restart_phase(automation: Automation, _window: int, _pid: int, state: dict[str, Any], _temp: Path, _env: dict[str, str]) -> None:
    open_project(automation, state["project_b"])
    config = get_config(automation, state["prompt_target"])
    assert config_prompt_text(config) == "跨项目复用镜头提示词" and config["provider_id"] == state["second_provider_id"] and len(config["references"]) == 1, config

    global_snap = _library_snapshot(automation, "global")
    assert any(i["id"] == state["global_item_id"] for i in global_snap["asset_items"])
    assert any(p["id"] == state["saved_prompt_id"] for p in global_snap["prompts"])
    assert any(i["id"] == state["cleanup_item_id"] for i in global_snap["asset_items"])

    # 删除最后一个持有者并核对磁盘物理 Blob 文件立即清理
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
