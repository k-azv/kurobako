#!/usr/bin/env python3
"""媒体查看器舞台菜单的真实桌面验收"""

import importlib.util
import json
import subprocess
import time
from pathlib import Path

import e2e_harness as harness


def load_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).with_name(filename)
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


configuration = load_module("ticket06", "e2e-ticket06.py")
ticket07 = load_module("ticket07", "e2e-ticket07.py")
media = ticket07.media
previous = ticket07.previous

click = configuration.click
press_escape = configuration.press_escape


def contextmenu_stage(automation):
    return automation.eval(
        """
        const stage=document.querySelector('[data-testid=media-viewer-stage]');
        if(!stage)throw new Error('missing media viewer stage');
        const bounds=stage.getBoundingClientRect();
        const x=bounds.right-24;
        const y=bounds.top+bounds.height*0.28;
        const target=document.elementFromPoint(x,y);
        if(!target||!stage.contains(target)){
          throw new Error('stage context menu target obscured');
        }
        const event=new MouseEvent('contextmenu',{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:x,clientY:y,
        });
        const dispatched=target.dispatchEvent(event);
        return {dispatched,prevented:event.defaultPrevented};
        """
    )


def wait_stage_menu(automation):
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-stage-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='viewer-stage-export'",
        "viewer stage menu focus",
    )


def wait_stage_menu_closed(automation):
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=viewer-stage-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='media-viewer-stage'",
        "viewer stage menu close and focus restore",
    )


def open_stage_menu_from_keyboard(automation):
    automation.eval(
        """
        const stage=document.querySelector('[data-testid=media-viewer-stage]');
        if(!stage)throw new Error('missing media viewer stage');
        stage.focus();
        stage.dispatchEvent(new KeyboardEvent('keydown',{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    wait_stage_menu(automation)


def press_active_escape(automation):
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )


def assert_stage_menu_bounds(automation):
    bounds = automation.eval(
        """
        const menu=document.querySelector('[data-testid=viewer-stage-menu]');
        if(!menu)throw new Error('missing viewer stage menu');
        const rect=menu.getBoundingClientRect();
        return {
          left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,
          viewportWidth:innerWidth,viewportHeight:innerHeight,
        };
        """
    )
    assert bounds["left"] >= 0, bounds
    assert bounds["top"] >= 0, bounds
    assert bounds["right"] <= bounds["viewportWidth"], bounds
    assert bounds["bottom"] <= bounds["viewportHeight"], bounds


def record_metadata(automation, project, image_node, image_asset, image_path):
    input_node = configuration.add_node(automation, "image")
    configuration.import_node_media(automation, input_node, image_path)
    input_asset = configuration.get_node(automation, input_node)["current_asset_id"]
    previous.node_context(automation, input_node, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{input_node}\"]')",
        "metadata input node cleanup",
    )
    ticket07.record_asset_metadata(
        automation,
        project,
        image_asset,
        input_asset,
        "雨夜街道上的缓慢推进镜头",
    )
    harness.wait_for(
        automation,
        f"""const canvas=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});
        const record=canvas.nodes.find(value=>value.node.id==={json.dumps(image_node)});
        return Boolean(record?.node.media?.has_metadata)""",
        "viewer metadata availability",
    )


def save_image_to_project_library(automation, asset_id, name):
    ticket07.open_library(automation)
    ticket07.library_assets(automation)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=library-asset-save-{asset_id}]')",
        "library asset save action",
    )
    click(automation, f"[data-testid=library-asset-save-{asset_id}]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=save-library-dialog]')",
        "save library dialog",
    )
    harness.set_input(automation, "save-library-name", name)
    click(automation, "[data-testid=save-library-submit]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=save-library-dialog]')",
        "save library dialog close",
    )
    press_escape(automation, "[data-testid=library-modal]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library close after save",
    )


def project_library_item(automation, project, name):
    snapshot = automation.eval(
        f"return await window.mygo.call('Library.ListLibrary','project',{json.dumps(project)})"
    )
    return next(item for item in snapshot["asset_items"] if item["name"] == name)


def open_library_item(automation, item_id):
    ticket07.open_library(automation)
    click(automation, "[data-testid=library-tab-project]")
    selector = f"[data-testid=library-item-{item_id}]"
    harness.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(selector)})",
        "project library item",
    )
    ticket07.double_click_selector(automation, selector)
    ticket07.wait_viewer(automation)


def select_viewer_specs_and_contextmenu(automation):
    return automation.eval(
        """
        const specs=document.querySelector('.viewer-specs');
        if(!specs)throw new Error('missing viewer specs');
        const range=document.createRange();
        range.selectNodeContents(specs);
        const selection=window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const rect=range.getClientRects()[0]||range.getBoundingClientRect();
        const x=rect.left+Math.min(3,rect.width/2);
        const y=rect.top+rect.height/2;
        const target=document.elementFromPoint(x,y);
        const event=new MouseEvent('contextmenu',{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:x,clientY:y,
        });
        const dispatched=target.dispatchEvent(event);
        const result={
          dispatched,
          prevented:event.defaultPrevented,
          selection:selection.toString(),
          menu:!!document.querySelector('[data-testid=viewer-stage-menu]'),
        };
        selection.removeAllRanges();
        return result;
        """
    )


def right_click_audio_waveform(automation):
    return automation.eval(
        """
        const waveform=document.querySelector('.media-viewer-waveform');
        const audio=document.querySelector('.media-viewer audio');
        if(!waveform||!audio)throw new Error('missing viewer waveform');
        const bounds=waveform.getBoundingClientRect();
        const x=bounds.left+bounds.width*0.5;
        const y=bounds.top+bounds.height*0.5;
        const base={
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:x,clientY:y,
          pointerId:31,pointerType:'mouse',isPrimary:true,
        };
        waveform.dispatchEvent(new PointerEvent('pointerdown',base));
        waveform.dispatchEvent(new PointerEvent('pointerup',{...base,buttons:0}));
        const event=new MouseEvent('contextmenu',base);
        const dispatched=waveform.dispatchEvent(event);
        return {
          dispatched,
          prevented:event.defaultPrevented,
          time:audio.currentTime,
          menu:!!document.querySelector('[data-testid=viewer-stage-menu]'),
        };
        """
    )


def flow(automation, window, _pid, screenshot):
    project = harness.create_project(automation, "Media Viewer Stage Menu")
    image_path = previous.samples()["primary"][0]
    audio_path = previous.MEDIA_DIR / "viewer-stage-menu.wav"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440",
            "-t",
            "5",
            "-c:a",
            "pcm_s16le",
            str(audio_path),
        ],
        check=True,
    )

    image = configuration.add_node(automation, "image")
    configuration.import_node_media(automation, image, image_path)
    image_asset = configuration.get_node(automation, image)["current_asset_id"]
    record_metadata(automation, project, image, image_asset, image_path)

    ticket07.double_click_node(automation, image)
    ticket07.wait_viewer(automation)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-toggle]')",
        "viewer metadata toggle",
    )

    event = contextmenu_stage(automation)
    assert event == {"dispatched": False, "prevented": True}, event
    wait_stage_menu(automation)
    assert_stage_menu_bounds(automation)
    assert automation.eval(
        "return document.querySelector('[data-testid=viewer-stage-metadata]')"
        ".textContent.trim()==='显示生成信息'"
    )
    harness.capture_window(automation, window, Path(screenshot))

    press_active_escape(automation)
    wait_stage_menu_closed(automation)
    assert automation.eval(
        "return !!document.querySelector('[data-testid=viewer-metadata-panel]')===false"
    )

    open_stage_menu_from_keyboard(automation)
    press_active_escape(automation)
    wait_stage_menu_closed(automation)

    event = contextmenu_stage(automation)
    assert event == {"dispatched": False, "prevented": True}, event
    wait_stage_menu(automation)
    click(automation, "[data-testid=viewer-stage-metadata]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=viewer-stage-menu]') && "
        "!!document.querySelector('[data-testid=viewer-metadata-panel]')",
        "viewer metadata menu action",
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='media-viewer-stage'",
        "metadata action focus restore",
    )

    event = contextmenu_stage(automation)
    assert event == {"dispatched": False, "prevented": True}, event
    wait_stage_menu(automation)
    assert automation.eval(
        "return document.querySelector('[data-testid=viewer-stage-metadata]')"
        ".textContent.trim()==='隐藏生成信息'"
    )
    press_active_escape(automation)
    wait_stage_menu_closed(automation)

    selection = select_viewer_specs_and_contextmenu(automation)
    assert selection["dispatched"] is True, selection
    assert selection["prevented"] is False, selection
    assert selection["selection"], selection
    assert selection["menu"] is False, selection

    press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=viewer-metadata-panel]') && "
        "!!document.querySelector('.media-viewer')",
        "viewer metadata escape layer",
    )
    press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer')",
        "viewer escape close",
    )

    ticket07.double_click_node(automation, image)
    ticket07.wait_viewer(automation)
    export_image = previous.MEDIA_DIR / "viewer-stage-menu-project.png"
    previous.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(export_image)}
    )
    event = contextmenu_stage(automation)
    assert event == {"dispatched": False, "prevented": True}, event
    wait_stage_menu(automation)
    click(automation, "[data-testid=viewer-stage-export]")
    previous.wait_export(export_image, image_path.read_bytes())
    ticket07.viewer_close(automation)

    library_name = "舞台菜单项目资源"
    save_image_to_project_library(automation, image_asset, library_name)
    item = project_library_item(automation, project, library_name)
    open_library_item(automation, item["id"])
    assert automation.eval(
        "return !document.querySelector('[data-testid=viewer-metadata-toggle]')"
    )
    event = contextmenu_stage(automation)
    assert event == {"dispatched": False, "prevented": True}, event
    wait_stage_menu(automation)
    assert automation.eval(
        "return !document.querySelector('[data-testid=viewer-stage-metadata]')"
    )
    export_item = previous.MEDIA_DIR / "viewer-stage-menu-library.png"
    previous.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(export_item)}
    )
    click(automation, "[data-testid=viewer-stage-export]")
    previous.wait_export(export_item, image_path.read_bytes())
    ticket07.viewer_close(automation)
    press_escape(automation, "[data-testid=library-modal]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library close after item viewer",
    )

    audio = configuration.add_node(automation, "audio")
    configuration.import_node_media(automation, audio, audio_path)
    ticket07.double_click_node(automation, audio)
    ticket07.wait_viewer(automation)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-audio-waveform][data-ready=true]')",
        "viewer audio waveform ready",
    )
    duration = automation.eval(
        """
        const audio=document.querySelector('.media-viewer audio');
        audio.currentTime=2;
        return audio.duration;
        """
    )
    assert duration > 4, duration
    time.sleep(0.2)
    waveform = right_click_audio_waveform(automation)
    assert waveform["dispatched"] is False, waveform
    assert waveform["prevented"] is True, waveform
    assert waveform["menu"] is False, waveform
    assert abs(waveform["time"] - 2) < 0.25, waveform

    media.click_at(automation, ".media-viewer-waveform", 0.5)
    harness.wait_for(
        automation,
        "return Math.abs(document.querySelector('.media-viewer audio').currentTime-2.5)<0.5",
        "viewer waveform primary seek",
    )
    ticket07.viewer_close(automation)

    automation.eval("await window.kurobakoFlushPending();return true")
    automation.menu("文件", "退出 Kurobako")
    return project, "Media Viewer Stage Menu", None


def restart(automation, project, _renamed, _pending):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "project after restart",
    )
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(
        harness.main("media-viewer-stage-menu", flow, restart)
    )
