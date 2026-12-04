#!/usr/bin/env python3
"""Desktop acceptance for generation-version context menus."""

import argparse
import importlib.util
import json
import os
import platform
import sqlite3
import subprocess
import threading
import time
import uuid
from pathlib import Path

import e2e_harness as harness


ROOT = Path(__file__).resolve().parent.parent
LOCKED_PROMPT = "锁定版本菜单"


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ticket10 = load_module("version_menu_ticket10", Path(__file__).with_name("e2e-ticket10.py"))
ui = ticket10.ui


class VersionMenuProvider(ticket10.FakeProvider):
    def __init__(self):
        super().__init__()
        self.lock_started = threading.Event()
        self.release_lock = threading.Event()

    def submit(self, payload):
        if str(payload.get("prompt", "")) == LOCKED_PROMPT:
            self.lock_started.set()
            if not self.release_lock.wait(30):
                raise AssertionError("timed out releasing locked version generation")
        return super().submit(payload)


def menu_items(automation):
    return automation.eval(
        """
        return [...document.querySelectorAll(
          '[data-testid=version-context-menu] [role=menuitem]'
        )].map(item=>({
          testID:item.getAttribute('data-testid'),
          label:item.textContent.trim(),
          disabled:item.hasAttribute('data-disabled') ||
            item.getAttribute('aria-disabled')==='true' ||
            item.disabled===true,
        }))
        """
    )


def menu_sequence(automation):
    return automation.eval(
        """
        return [...document.querySelectorAll(
          '[data-testid=version-context-menu] [role=menuitem],'
          + ' [data-testid=version-context-menu] [role=separator]'
        )].map(item=>item.getAttribute('role')==='separator'
          ? 'separator'
          : item.getAttribute('data-testid'))
        """
    )


def wait_version_menu(automation, first_test_id=None):
    expected_focus = (
        f"document.activeElement?.getAttribute('data-testid')==={json.dumps(first_test_id)}"
        if first_test_id
        else "Boolean(document.activeElement?.closest('[data-testid=version-context-menu]'))"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=version-context-menu]') && "
        + expected_focus,
        "version context menu",
    )


def press_shift_f10(automation, selector):
    return automation.eval(
        f"""
        const openMenu=document.querySelector('.ui-menu-popup');
        if (openMenu) {{
          (document.activeElement || openMenu).dispatchEvent(
            new KeyboardEvent('keydown',{{
              key:'Escape',code:'Escape',bubbles:true,cancelable:true,
            }})
          );
          await new Promise(resolve=>setTimeout(resolve,100));
        }}
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing context target '+{json.dumps(selector)});
        target.focus();
        const event=new KeyboardEvent('keydown',{{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }});
        target.dispatchEvent(event);
        return {{prevented:event.defaultPrevented}}
        """
    )


def pointer_contextmenu(automation, selector):
    return automation.eval(
        f"""
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing context target '+{json.dumps(selector)});
        const rect=target.getBoundingClientRect();
        const x=rect.left+rect.width/2;
        const y=rect.top+rect.height/2;
        const hit=document.elementFromPoint(x,y);
        if(!hit||!target.contains(hit))throw new Error('context target obscured');
        const event=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:x,clientY:y,
        }});
        hit.dispatchEvent(event);
        return {{
          prevented:event.defaultPrevented,
          target:hit.className,
          x,y,
        }}
        """
    )


def pointer_version_click(automation, selector, *, double=False, interval_ms=70):
    return automation.eval(
        f"""
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing pointer target '+{json.dumps(selector)});
        target.focus({{preventScroll:true}});
        target.scrollIntoView({{block:'nearest',inline:'nearest'}});
        const rect=target.getBoundingClientRect();
        let x=0,y=0,hit=null;
        for (const [fx,fy] of [[0.32,0.42],[0.5,0.5],[0.22,0.28],[0.5,0.28]]) {{
          x=rect.left+rect.width*fx;
          y=rect.top+rect.height*fy;
          const candidate=document.elementFromPoint(x,y);
          if(candidate&&target.contains(candidate)){{
            hit=candidate;
            break;
          }}
        }}
        if(!hit)throw new Error(
          'pointer target obscured rect='+JSON.stringify(rect)+
          ' hit='+(document.elementFromPoint(
            rect.left+rect.width/2,rect.top+rect.height/2
          )?.className ?? 'none')
        );
        const base={{
          bubbles:true,cancelable:true,view:window,button:0,
          clientX:x,clientY:y,
        }};
        const send=(detail)=>{{
          hit.dispatchEvent(new PointerEvent('pointerdown',{{
            ...base,detail,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1,
          }}));
          hit.dispatchEvent(new MouseEvent('mousedown',{{...base,detail,buttons:1}}));
          hit.dispatchEvent(new PointerEvent('pointerup',{{
            ...base,detail,pointerId:1,pointerType:'mouse',isPrimary:true,
          }}));
          hit.dispatchEvent(new MouseEvent('mouseup',{{...base,detail}}));
          hit.dispatchEvent(new MouseEvent('click',{{...base,detail}}));
        }};
        send(1);
        if ({str(double).lower()}) {{
          await new Promise(resolve=>setTimeout(resolve,{interval_ms}));
          send(2);
          hit.dispatchEvent(new MouseEvent('dblclick',{{...base,detail:2}}));
        }}
        return true
        """
    )


def wait_pointer_switch_window():
    time.sleep(0.75)


def click_canvas_pane(automation):
    automation.eval(
        """
        const pane=document.querySelector('.react-flow__pane');
        if(!pane)throw new Error('missing canvas pane');
        const base={
          bubbles:true,cancelable:true,view:window,button:0,
          clientX:8,clientY:8,detail:1,
        };
        pane.dispatchEvent(new PointerEvent('pointerdown',{
          ...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1,
        }));
        pane.dispatchEvent(new MouseEvent('mousedown',{...base,buttons:1}));
        pane.dispatchEvent(new PointerEvent('pointerup',{
          ...base,pointerId:1,pointerType:'mouse',isPrimary:true,
        }));
        pane.dispatchEvent(new MouseEvent('mouseup',base));
        pane.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )


def assert_pointer_switch_cancelled(automation, node_id, label):
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-testid=version-strip-{node_id}]')",
        f"{label} version strip close",
    )
    wait_pointer_switch_window()
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=version-switch-dialog]')"
    ), f"{label} re-opened the switch dialog"


def wait_viewer(automation):
    harness.wait_for(
        automation,
        "return !!document.querySelector('.media-viewer') && "
        "!!document.querySelector('[data-testid=media-viewer-stage]')",
        "media viewer",
    )


def viewer_state(automation):
    return automation.eval(
        """
        const viewer=document.querySelector('.media-viewer');
        if(!viewer)throw new Error('media viewer is not open');
        const status=viewer.querySelector('[data-testid=viewer-version-status]');
        const selected=viewer.querySelector('[data-testid=viewer-version-selected]');
        const use=viewer.querySelector('[data-testid=viewer-use-version]');
        const previous=viewer.querySelector('[data-testid=viewer-version-previous]');
        const next=viewer.querySelector('[data-testid=viewer-version-next]');
        return {
          status:status?.textContent?.replace(/\\s+/g,' ').trim() ?? '',
          selected:selected?.textContent?.trim() ?? '',
          hasUse:Boolean(use),
          useDisabled:Boolean(use?.disabled),
          previousDisabled:Boolean(previous?.disabled),
          nextDisabled:Boolean(next?.disabled),
          metadata:Boolean(viewer.querySelector('[data-testid=viewer-metadata-panel]')),
        }
        """
    )


def navigate_viewer(automation, key):
    automation.eval(
        f"""
        const stage=document.querySelector('[data-testid=media-viewer-stage]');
        if(!stage)throw new Error('missing viewer stage');
        stage.focus();
        stage.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def close_viewer(automation):
    ui.click(automation, ".media-viewer [aria-label=关闭]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer')",
        "media viewer close",
    )


def press_escape(automation, selector):
    return automation.eval(
        f"""
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing escape target '+{json.dumps(selector)});
        const event=new KeyboardEvent('keydown',{{
          key:'Escape',code:'Escape',bubbles:true,cancelable:true,
        }});
        target.dispatchEvent(event);
        return {{prevented:event.defaultPrevented}}
        """
    )


def focus_version(automation, version_id):
    automation.eval(
        f"""
        const item=document.querySelector(
          '[data-version-id="{version_id}"]'
        );
        if(!item)throw new Error('missing version {version_id}');
        const target=item.querySelector('.version-thumbnail-select') ||
          item.querySelector('.audio-version-play') || item;
        target.focus();
        return document.activeElement===target
        """
    )


def assert_menu_disabled(automation, expected):
    items = menu_items(automation)
    assert len(items) == 4, items
    actual = {
        value["testID"]: value["disabled"]
        for value in items
    }
    assert actual == expected, items
    return items


def open_version_delete_from_menu(automation, version):
    version_id = version["id"]
    focus_version(automation, version_id)
    result = press_shift_f10(automation, f'[data-version-id="{version_id}"]')
    assert result["prevented"], result
    wait_version_menu(automation, "version-context-preview")
    ui.click(automation, "[data-testid=version-context-delete]")
    harness.wait_for(
        automation,
        "const dialog=document.querySelector('[data-testid=version-delete-dialog]');"
        "return Boolean(dialog) && Boolean(dialog.contains(document.activeElement))",
        f"version V{version['version_number']} delete dialog",
    )
    return automation.eval(
        """
        const dialog=document.querySelector('[data-testid=version-delete-dialog]');
        return {
          title:dialog.querySelector('.version-dialog-title')?.textContent?.trim() ?? '',
          description:dialog.querySelector('.version-dialog-description')?.textContent?.trim() ?? '',
          preview:Boolean(dialog.querySelector('[data-testid=version-delete-preview]')),
        }
        """
    )


def open_version_switch_from_menu(automation, version_id):
    focus_version(automation, version_id)
    result = press_shift_f10(automation, f'[data-version-id="{version_id}"]')
    assert result["prevented"], result
    wait_version_menu(automation, "version-context-preview")
    ui.click(automation, "[data-testid=version-context-switch]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=version-switch-apply-checkbox]') && "
        "Boolean(document.activeElement?.closest('[data-testid=version-switch-dialog]'))",
        "version switch dialog focus",
    )


def dialog_focus_state(automation):
    return automation.eval(
        """
        const dialog=document.querySelector('[data-testid=version-switch-dialog]');
        const viewport=dialog?.closest('.version-dialog-viewport');
        const active=document.activeElement;
        return {
          activeTestID:active?.getAttribute('data-testid') ?? '',
          activeTag:active?.tagName ?? '',
          inside:Boolean(active && dialog && dialog.contains(active)),
          dialogFocused:active===dialog,
          viewport:Boolean(viewport),
          focusGuardCount:viewport?.querySelectorAll(
            '[data-base-ui-focus-guard]'
          ).length ?? 0,
          focusables:[...dialog.querySelectorAll(
            'button:not([disabled]),input:not([disabled]),' +
            'select:not([disabled]),textarea:not([disabled]),' +
            'a[href],[tabindex]:not([tabindex="-1"])'
          )].map(element=>
            element.getAttribute('data-testid') || element.tagName
          ),
          strip:Boolean(document.querySelector('[data-testid^=version-strip-]')),
          configuration:Boolean(document.querySelector(
            '[data-testid=node-configuration-dock]'
          )),
        }
        """
    )


def press_tab(automation, test_id, shift=False):
    return automation.eval(
        f"""
        const dialog=document.querySelector('[data-testid=version-switch-dialog]');
        const target=dialog.querySelector(
          '[data-testid={test_id}]'
        );
        if(!target)throw new Error('missing tab target {test_id}');
        target.focus();
        let documentReceived=false;
        const listener=()=>{{documentReceived=true}};
        document.addEventListener('keydown',listener);
        const event=new KeyboardEvent('keydown',{{
          key:'Tab',code:'Tab',shiftKey:{str(shift).lower()},
          bubbles:true,cancelable:true,
        }});
        target.dispatchEvent(event);
        document.removeEventListener('keydown',listener);
        await new Promise(resolve=>requestAnimationFrame(resolve));
        const active=document.activeElement;
        return {{
          prevented:event.defaultPrevented,
          documentReceived,
          inside:Boolean(active && dialog && dialog.contains(active)),
          activeTestID:active?.getAttribute('data-testid') ?? '',
          activeTag:active?.tagName ?? '',
        }}
        """
    )


def focus_guard_boundary(automation, forward):
    return automation.eval(
        f"""
        const dialog=document.querySelector('[data-testid=version-switch-dialog]');
        const viewport=dialog.closest('.version-dialog-viewport');
        const guards=[...viewport.querySelectorAll(
          '[data-base-ui-focus-guard]'
        )];
        if(guards.length!==2)throw new Error(
          'expected two version dialog focus guards, got '+guards.length
        );
        const guard={"guards[1]" if forward else "guards[0]"};
        guard.focus();
        await new Promise(resolve=>setTimeout(resolve,100));
        const active=document.activeElement;
        return {{
          inside:Boolean(active && dialog.contains(active)),
          activeTestID:active?.getAttribute('data-testid') ?? '',
          activeTag:active?.tagName ?? '',
        }}
        """
    )


def verify_dialog_isolation(automation, version_id):
    initial = dialog_focus_state(automation)
    assert initial["inside"], initial
    assert initial["dialogFocused"], initial
    assert initial["viewport"], initial
    assert initial["focusGuardCount"] == 2, initial
    assert initial["focusables"] == [
        "version-switch-apply-checkbox",
        "version-switch-cancel",
        "version-switch-confirm",
    ], initial
    assert initial["strip"], initial
    assert initial["configuration"], initial

    for test_id in initial["focusables"]:
        state = press_tab(automation, test_id)
        assert not state["documentReceived"], state
        assert state["inside"], state
        assert state["activeTestID"] == test_id, state
    state = focus_guard_boundary(automation, True)
    assert state["inside"] and state["activeTestID"] == "version-switch-apply-checkbox", state
    state = focus_guard_boundary(automation, False)
    assert state["inside"] and state["activeTestID"] == "version-switch-confirm", state

    shortcut = automation.eval(
        """
        const dialog=document.querySelector('[data-testid=version-switch-dialog]');
        dialog.focus();
        let documentReceived=false;
        const listener=()=>{documentReceived=true};
        document.addEventListener('keydown',listener);
        const event=new KeyboardEvent('keydown',{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        });
        dialog.dispatchEvent(event);
        document.removeEventListener('keydown',listener);
        return {
          documentReceived,
          menu:Boolean(document.querySelector('[data-testid=version-context-menu]')),
        }
        """
    )
    assert shortcut == {"documentReceived": False, "menu": False}, shortcut

    mask = automation.eval(
        f"""
        const node=document.querySelector('[data-version-id="{version_id}"]')
          .closest('.react-flow__node');
        const rect=node.getBoundingClientRect();
        const x=rect.left+5;
        const y=rect.top+5;
        const target=document.elementFromPoint(x,y);
        if(!target)throw new Error('missing mask target');
        const event=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:x,clientY:y,
        }});
        target.dispatchEvent(event);
        return {{
          prevented:event.defaultPrevented,
          target:target.className,
          dialog:!!document.querySelector('[data-testid=version-switch-dialog]'),
          menus:document.querySelectorAll(
            '[data-testid=version-context-menu],[data-testid=node-context-menu]'
          ).length,
        }}
        """
    )
    assert mask["prevented"] and not mask["menus"] and mask["dialog"], mask
    assert "version-dialog-viewport" in mask["target"], mask

    inside_dialog = automation.eval(
        """
        const dialog=document.querySelector('[data-testid=version-switch-dialog]');
        const title=dialog.querySelector('.version-dialog-title');
        const event=new MouseEvent('contextmenu',{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:0,clientY:0,
        });
        title.dispatchEvent(event);
        return {
          prevented:event.defaultPrevented,
          dialog:!!document.querySelector('[data-testid=version-switch-dialog]'),
          menu:Boolean(document.querySelector('[data-testid=version-context-menu]')),
        }
        """
    )
    assert inside_dialog == {
        "prevented": True,
        "dialog": True,
        "menu": False,
    }, inside_dialog


def menu_switch_and_verify(
    automation,
    node_id,
    version,
    apply_config,
    expected_prompt,
):
    open_version_switch_from_menu(automation, version["id"])
    checked = automation.eval(
        "return document.querySelector("
        "'[data-testid=version-switch-apply-checkbox]').checked"
    )
    assert not checked, "version switching must not default to applying config"
    if apply_config:
        ui.click(automation, "[data-testid=version-switch-apply-checkbox]")
    ui.click(automation, "[data-testid=version-switch-confirm]")
    ticket10.wait_node(
        automation,
        node_id,
        lambda value: value["selected_version_id"] == version["id"]
        and value["current_asset_id"] == version["output_asset_id"],
        f"switch to version {version['version_number']}",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=version-switch-apply-checkbox]') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{version['id']}\"]'))",
        "version switch focus return",
    )
    prompt = ticket10.node_draft(automation, node_id)["prompt"]
    assert prompt == expected_prompt, (prompt, expected_prompt)


def wait_task_lock(automation, node_id):
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{node_id}"] .canvas-node');
        return Boolean(node) && node.dataset.taskLocked==='true'
        """,
        "node task lock",
    )


def verify_video_quick_preview(automation, pid):
    video_id = ui.add_node_at(automation, "video", 760, 430)
    asset_nodes = [
        ui.add_node_at(automation, "video", 970, 550),
        ui.add_node_at(automation, "video", 970, 700),
    ]
    media_directory = ui.previous.MEDIA_DIR
    media_directory.mkdir(parents=True, exist_ok=True)
    assets = []
    for index, node_id in enumerate(asset_nodes, start=1):
        path = media_directory / f"version-preview-{index}.mp4"
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                f"color=c={'0x4d7ea8' if index == 1 else '0x7a5f48'}:s=320x180:r=12",
                "-t",
                "1.5",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                str(path),
            ],
            check=True,
        )
        assets.append(ui.import_node_media(automation, node_id, path))

    versions = [
        {
            "id": uuid.uuid4().hex.upper(),
            "version_number": index,
            "output_asset_id": asset_id,
            "created_at": int(time.time() * 1000) + index,
        }
        for index, asset_id in enumerate(assets, start=1)
    ]
    with sqlite3.connect(ui.app_config_database(pid), timeout=5) as connection:
        project_id = connection.execute(
            "SELECT project_id FROM nodes WHERE id=?", (video_id,)
        ).fetchone()[0]
        connection.executemany(
            """
            INSERT INTO generation_versions(
              id,project_id,node_id,task_id,version_number,output_asset_id,created_at
            ) VALUES(?,?,?,NULL,?,?,?)
            """,
            [
                (
                    value["id"],
                    project_id,
                    video_id,
                    value["version_number"],
                    value["output_asset_id"],
                    value["created_at"],
                )
                for value in versions
            ],
        )
        connection.commit()
    automation.eval(
        f"await window.mygo.call('Nodes.SelectNodeVersion',"
        f"{json.dumps(video_id)},{json.dumps(versions[-1]['id'])});return true"
    )
    ticket10.ensure_version_strip(automation, video_id)
    video_v1 = versions[0]
    pointer_version_click(
        automation,
        f'[data-version-id="{video_v1["id"]}"] .version-thumbnail-select',
        double=True,
    )
    wait_viewer(automation)
    state = viewer_state(automation)
    assert state["status"].startswith("V1 / 共 2 版"), state
    assert state["hasUse"], state
    navigate_viewer(automation, "ArrowRight")
    harness.wait_for(
        automation,
        "const viewer=document.querySelector('.media-viewer');"
        "return viewer?.querySelector('[data-testid=viewer-version-status]')"
        ".textContent.includes('V2 / 共 2 版')",
        "video viewer navigation",
    )
    state = viewer_state(automation)
    assert state["selected"] == "当前选用", state
    assert not state["hasUse"], state
    press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{video_v1['id']}\"]'))",
        "video viewer close focus return",
    )
    ui.close_config(automation)


def flow(automation, _window, _pid, fake):
    harness.create_project(automation, "生成版本菜单验收")
    provider_id = ui.ensure_minimax_provider(automation)
    ui.click(automation, "[data-testid=zoom-level]")
    verify_video_quick_preview(automation, _pid)

    image_id = ui.add_node_at(automation, "image", 430, 220)
    ticket10.open_config(automation, image_id)
    ui.choose_model(automation, provider_id, "image-01")
    ui.set_prompt(automation, "图片版本一")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='图片版本一'",
        "image version one prompt",
    )
    image_versions = ticket10.generate_version(automation, image_id, 1, "image version one")
    ui.set_prompt(automation, "图片版本二")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='图片版本二'",
        "image version two prompt",
    )
    image_versions = ticket10.generate_version(automation, image_id, 2, "image version two")
    image_v1, image_v2 = image_versions
    ticket10.ensure_version_strip(automation, image_id)

    result = pointer_contextmenu(
        automation,
        f'[data-version-id="{image_v1["id"]}"]',
    )
    assert result["prevented"], result
    wait_version_menu(automation, "version-context-preview")
    assert_menu_disabled(
        automation,
        {
            "version-context-preview": False,
            "version-context-switch": False,
            "version-context-apply": False,
            "version-context-delete": False,
        },
    )
    assert menu_sequence(automation) == [
        "version-context-preview",
        "separator",
        "version-context-switch",
        "version-context-apply",
        "separator",
        "version-context-delete",
    ]
    escaped = press_escape(automation, "[data-testid=version-context-menu]")
    assert escaped["prevented"], escaped
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=version-context-menu]') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{image_v1['id']}\"]'))",
        "version menu focus return",
    )

    focus_version(automation, image_v2["id"])
    result = press_shift_f10(
        automation,
        f'[data-version-id="{image_v2["id"]}"]',
    )
    assert result["prevented"], result
    wait_version_menu(automation, "version-context-preview")
    assert_menu_disabled(
        automation,
        {
            "version-context-preview": False,
            "version-context-switch": True,
            "version-context-apply": False,
            "version-context-delete": True,
        },
    )
    press_escape(automation, "[data-testid=version-context-menu]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=version-context-menu]')",
        "selected version menu close",
    )

    open_version_switch_from_menu(automation, image_v1["id"])
    verify_dialog_isolation(automation, image_v1["id"])
    escaped = press_escape(automation, "[data-testid=version-switch-dialog]")
    assert escaped["prevented"], escaped
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=version-switch-dialog]') && "
        "!!document.querySelector('[data-testid^=version-strip-]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{image_v1['id']}\"]'))",
        "dialog escape preserves canvas layers",
    )

    menu_switch_and_verify(
        automation,
        image_id,
        image_v1,
        False,
        "图片版本二",
    )
    ticket10.open_config(automation, image_id)

    ui.set_prompt(automation, "切换后保留的草稿")
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='切换后保留的草稿'",
        "draft preserved after version switch",
    )
    ticket10.ensure_version_strip(automation, image_id)
    focus_version(automation, image_v2["id"])
    result = press_shift_f10(
        automation,
        f'[data-version-id="{image_v2["id"]}"]',
    )
    assert result["prevented"], result
    wait_version_menu(automation, "version-context-preview")
    ui.click(automation, "[data-testid=version-context-apply]")
    ticket10.accept_draft_overwrite(
        automation,
        "版本 V2",
        "version menu apply overwrite confirm",
        ("切换后保留的草稿", "图片版本二"),
    )
    harness.wait_for(
        automation,
        f"""
        return (await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(image_id)}))
          .prompt==='图片版本二' &&
          (await window.mygo.call('Nodes.GetNode',{json.dumps(image_id)}))
          .selected_version_id==={json.dumps(image_v1["id"])}
        """,
        "apply exact image version config",
    )
    if automation.eval(
        "return !!document.querySelector('[data-testid=version-context-menu]')"
    ):
        press_escape(automation, "[data-testid=version-context-menu]")
        harness.wait_for(
            automation,
            "return !document.querySelector('[data-testid=version-context-menu]')",
            "close version menu after config apply",
        )

    image_v1_selector = (
        f'[data-version-id="{image_v1["id"]}"] .version-thumbnail-select'
    )
    image_v2_selector = (
        f'[data-version-id="{image_v2["id"]}"] .version-thumbnail-select'
    )
    ticket10.ensure_version_strip(automation, image_id)
    pointer_version_click(automation, image_v2_selector)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=version-switch-dialog]')"
    ), "pointer click opened the switch dialog before the double-click window"
    press_escape(automation, ".ticket-canvas")
    assert_pointer_switch_cancelled(automation, image_id, "escape")
    ticket10.ensure_version_strip(automation, image_id)

    pointer_version_click(automation, image_v2_selector)
    click_canvas_pane(automation)
    assert_pointer_switch_cancelled(automation, image_id, "canvas pane")
    ticket10.ensure_version_strip(automation, image_id)

    pointer_version_click(automation, image_v2_selector)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=version-switch-dialog]')"
    ), "single click opened the switch dialog before the double-click window"
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=version-switch-dialog]') && "
        "!document.querySelector('.media-viewer')",
        "pointer single click opens delayed switch confirmation",
    )
    assert automation.eval(
        f"""
        const node=await window.mygo.call('Nodes.GetNode',{json.dumps(image_id)});
        return node.selected_version_id==={json.dumps(image_v1["id"])}
        """
    ), "single click changed the selected version before confirmation"
    press_escape(automation, "[data-testid=version-switch-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=version-switch-dialog]') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{image_v2['id']}\"]'))",
        "pointer single click switch cancellation",
    )

    pointer_version_click(automation, image_v1_selector, double=True, interval_ms=300)
    wait_viewer(automation)
    state = viewer_state(automation)
    assert state["status"].startswith("V1 / 共 2 版"), state
    assert state["selected"] == "当前选用", state
    assert not state["hasUse"], state
    assert state["previousDisabled"], state
    assert not state["nextDisabled"], state
    assert automation.eval(
        f"""
        const node=await window.mygo.call('Nodes.GetNode',{json.dumps(image_id)});
        return node.selected_version_id==={json.dumps(image_v1["id"])}
        """
    ), "opening the viewer changed the selected version"

    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-toggle]')",
        "viewer metadata availability",
    )
    ui.click(automation, "[data-testid=viewer-metadata-toggle]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-panel]')",
        "viewer metadata panel",
    )
    navigate_viewer(automation, "ArrowRight")
    harness.wait_for(
        automation,
        "const viewer=document.querySelector('.media-viewer');"
        "return viewer?.querySelector('[data-testid=viewer-version-status]')"
        ".textContent.includes('V2 / 共 2 版')",
        "viewer keyboard navigation to V2",
    )
    state = viewer_state(automation)
    assert state["selected"] == "", state
    assert state["hasUse"] and not state["useDisabled"], state
    assert state["metadata"], state
    assert automation.eval(
        f"""
        const node=await window.mygo.call('Nodes.GetNode',{json.dumps(image_id)});
        return node.selected_version_id==={json.dumps(image_v1["id"])}
        """
    ), "viewer navigation changed the selected version"

    ui.click(automation, "[data-testid=viewer-use-version]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=version-switch-dialog]')",
        "viewer selection confirmation",
    )
    assert not automation.eval(
        "return document.querySelector("
        "'[data-testid=version-switch-apply-checkbox]').checked"
    )
    ui.click(automation, "[data-testid=version-switch-confirm]")
    ticket10.wait_node(
        automation,
        image_id,
        lambda value: value["selected_version_id"] == image_v2["id"],
        "viewer selection switch",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=version-switch-dialog]') && "
        "!!document.querySelector('.media-viewer')",
        "viewer selection confirmation close",
    )
    harness.wait_for(
        automation,
        "const viewer=document.querySelector('.media-viewer');"
        "return !!viewer?.querySelector('[data-testid=viewer-metadata-panel]') && "
        "!!viewer?.querySelector('[data-testid=viewer-version-selected]') && "
        "!viewer?.querySelector('[data-testid=viewer-use-version]')",
        "viewer selection marker and metadata refresh",
    )
    assert ticket10.node_draft(automation, image_id)["prompt"] == "图片版本二"

    press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('.media-viewer') && "
        "!document.querySelector('[data-testid=viewer-metadata-panel]')",
        "viewer metadata escape layer",
    )
    press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{image_v1['id']}\"]'))",
        "viewer close focus return",
    )

    ticket10.open_config(automation, image_id)
    ui.set_prompt(automation, LOCKED_PROMPT)
    ui.wait_draft(
        automation,
        image_id,
        lambda value: "value['prompt']=='锁定版本菜单'",
        "locked generation prompt",
    )
    ui.click(automation, "[aria-label=生成]")
    assert fake.lock_started.wait(15), "locked generation did not reach provider"
    wait_task_lock(automation, image_id)
    ticket10.ensure_version_strip(automation, image_id)
    focus_version(automation, image_v2["id"])
    result = press_shift_f10(
        automation,
        f'[data-version-id="{image_v2["id"]}"]',
    )
    assert result["prevented"], result
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=version-context-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='version-context-preview'",
        "locked version preview menu focus",
    )
    assert_menu_disabled(
        automation,
        {
            "version-context-preview": False,
            "version-context-switch": True,
            "version-context-apply": True,
            "version-context-delete": True,
        },
    )
    ui.click(automation, "[data-testid=version-context-preview]")
    wait_viewer(automation)
    navigate_viewer(automation, "ArrowLeft")
    harness.wait_for(
        automation,
        "const viewer=document.querySelector('.media-viewer');"
        "return viewer?.querySelector('[data-testid=viewer-version-status]')"
        ".textContent.includes('V1 / 共 2 版')",
        "locked viewer navigation",
    )
    state = viewer_state(automation)
    assert state["selected"] == "", state
    assert not state["hasUse"], state
    fake.release_lock.set()
    ticket10.wait_node_unlocked(automation, image_id)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.ListNodeVersions',"
        f"{json.dumps(image_id)})).length===3",
        "locked generation completion",
    )
    harness.wait_for(
        automation,
        "const viewer=document.querySelector('.media-viewer');"
        "const status=viewer?.querySelector('[data-testid=viewer-version-status]');"
        "return status?.textContent.includes('V1 / 共 3 版') && "
        "!!viewer?.querySelector('[data-testid=viewer-use-version]')",
        "open viewer follows completion without moving the preview",
    )
    state = viewer_state(automation)
    assert state["selected"] == "", state
    assert state["hasUse"] and not state["useDisabled"], state
    navigate_viewer(automation, "ArrowRight")
    navigate_viewer(automation, "ArrowRight")
    harness.wait_for(
        automation,
        "const viewer=document.querySelector('.media-viewer');"
        "const status=viewer?.querySelector('[data-testid=viewer-version-status]');"
        "return status?.textContent.includes('V3 / 共 3 版') && "
        "!!viewer?.querySelector('[data-testid=viewer-version-selected]') && "
        "!viewer?.querySelector('[data-testid=viewer-use-version]')",
        "open viewer reflects the completed selected version",
    )
    press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{image_v2['id']}\"]'))",
        "locked viewer close focus return",
    )

    audio_id = ui.add_node_at(automation, "audio", 760, 220)
    ticket10.open_config(automation, audio_id)
    ui.choose_model(automation, provider_id, "speech-2.8-turbo")
    ui.set_prompt(automation, "音频版本一")
    ui.wait_draft(
        automation,
        audio_id,
        lambda value: "value['prompt']=='音频版本一'",
        "audio version one prompt",
    )
    audio_versions = ticket10.generate_version(
        automation,
        audio_id,
        1,
        "audio version one",
    )
    ui.set_prompt(automation, "音频版本二")
    ui.wait_draft(
        automation,
        audio_id,
        lambda value: "value['prompt']=='音频版本二'",
        "audio version two prompt",
    )
    audio_versions = ticket10.generate_version(
        automation,
        audio_id,
        2,
        "audio version two",
    )
    audio_v1, audio_v2 = audio_versions
    ui.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=audio-version-drawer-{audio_id}]')",
        "audio version drawer",
    )
    ui.close_config(automation)
    ui.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=audio-version-drawer-{audio_id}]')",
        "reopen audio version drawer",
    )
    pointer_version_click(
        automation,
        f'.audio-version-track[data-version-id="{audio_v1["id"]}"]',
        double=True,
    )
    wait_viewer(automation)
    state = viewer_state(automation)
    assert state["status"].startswith("V1 / 共 2 版"), state
    assert state["hasUse"], state
    navigate_viewer(automation, "ArrowRight")
    harness.wait_for(
        automation,
        "const viewer=document.querySelector('.media-viewer');"
        "return viewer?.querySelector('[data-testid=viewer-version-status]')"
        ".textContent.includes('V2 / 共 2 版')",
        "audio viewer navigation",
    )
    state = viewer_state(automation)
    assert state["selected"] == "当前选用", state
    assert not state["hasUse"], state
    press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{audio_v1['id']}\"]'))",
        "audio viewer close focus return",
    )

    focus_version(automation, audio_v1["id"])
    result = press_shift_f10(
        automation,
        f'[data-version-id="{audio_v1["id"]}"]',
    )
    assert result["prevented"], result
    wait_version_menu(automation, "version-context-preview")
    assert_menu_disabled(
        automation,
        {
            "version-context-preview": False,
            "version-context-switch": False,
            "version-context-apply": False,
            "version-context-delete": False,
        },
    )
    ui.click(automation, "[data-testid=version-context-switch]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=version-switch-dialog]') && "
        "Boolean(document.activeElement?.closest('[data-testid=version-switch-dialog]'))",
        "audio version switch dialog",
    )
    ui.click(automation, "[data-testid=version-switch-confirm]")
    ticket10.wait_node(
        automation,
        audio_id,
        lambda value: value["selected_version_id"] == audio_v1["id"],
        "audio version switch",
    )
    harness.wait_for(
        automation,
        f"return Boolean(document.activeElement?.closest("
        f"'[data-version-id=\"{audio_v1['id']}\"]'))",
        "audio version focus return",
    )

    focus_version(automation, audio_v1["id"])
    result = press_shift_f10(
        automation,
        f'[data-version-id="{audio_v1["id"]}"]',
    )
    assert result["prevented"], result
    wait_version_menu(automation, "version-context-preview")
    assert_menu_disabled(
        automation,
        {
            "version-context-preview": False,
            "version-context-switch": True,
            "version-context-apply": False,
            "version-context-delete": True,
        },
    )
    press_escape(automation, "[data-testid=version-context-menu]")

    delete_dialog = open_version_delete_from_menu(automation, audio_v2)
    assert delete_dialog["title"] == f"删除版本 V{audio_v2['version_number']}", delete_dialog
    assert (
        delete_dialog["description"]
        == "仅移除此生成版本记录，本项目素材本体仍会保留"
    ), delete_dialog
    assert delete_dialog["preview"], delete_dialog
    escaped = press_escape(automation, "[data-testid=version-delete-dialog]")
    assert escaped["prevented"], escaped
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=version-delete-dialog]') && "
        f"Boolean(document.activeElement?.closest('[data-version-id=\"{audio_v2['id']}\"]'))",
        "version delete escape focus return",
    )
    assert len(ticket10.node_versions(automation, audio_id)) == 2

    open_version_delete_from_menu(automation, audio_v2)
    ui.click(automation, "[data-testid=version-delete-confirm]")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.ListNodeVersions',"
        f"{json.dumps(audio_id)})).length===1",
        "delete exact audio version",
    )
    remaining = ticket10.node_versions(automation, audio_id)
    assert remaining[0]["id"] == audio_v1["id"], remaining
    harness.wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-canvas-main-card')"
        f"==={json.dumps(audio_id)}",
        "last version delete focus fallback",
    )

    automation.eval("await window.kurobakoFlushPending();return true")
    automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true")
    automation.menu("文件", "退出 Kurobako")


def main():
    parser = argparse.ArgumentParser(
        description="Run the generation-version context menu acceptance flow"
    )
    parser.add_argument(
        "app",
        nargs="?",
        help="path to an existing debug build with embedded frontend assets",
    )
    parser.add_argument("--screenshot", default=None, help="unused compatibility option")
    args = parser.parse_args()

    with harness.short_temp_dir("kb-version-menu-") as temp:
        temp_path = Path(temp)
        if args.app:
            app = Path(args.app).resolve()
            if not app.is_file():
                parser.error(f"app does not exist: {app}")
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
        fake = VersionMenuProvider()
        thread = threading.Thread(target=fake.serve_forever, daemon=True)
        thread.start()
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

        try:
            with harness.isolated_session_bus(temp_path, env):
                with harness.status_notifier_watcher(temp_path, env):
                    with harness.isolated_display(temp_path, env, False):
                        harness.launch_and_run(
                            app,
                            env,
                            socket_path,
                            temp_path / "app.log",
                            lambda automation, window_id, pid: flow(
                                automation,
                                window_id,
                                pid,
                                fake,
                            ),
                        )
        finally:
            fake.release_lock.set()
            fake.shutdown()
            fake.server_close()
            thread.join(timeout=2)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
