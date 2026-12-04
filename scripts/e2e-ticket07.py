#!/usr/bin/env python3
"""Slice 1 真实桌面集成回归，复用前序 Ticket 的验收流程"""
import base64
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "ticket05", Path(__file__).with_name("e2e-ticket05.py")
)
media = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media)
previous = media.previous
import e2e_harness as harness

spec = importlib.util.spec_from_file_location(
    "ticket06", Path(__file__).with_name("e2e-ticket06.py")
)
configuration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(configuration)

spec = importlib.util.spec_from_file_location(
    "ticket02", Path(__file__).with_name("e2e-ticket02.py")
)
canvas = importlib.util.module_from_spec(spec)
spec.loader.exec_module(canvas)

click = configuration.click
click_text = configuration.click_text
add_node = configuration.add_node
node_record = configuration.get_node
get_draft = configuration.get_draft
import_node_media = configuration.import_node_media
close_config = configuration.close_config
press_escape = configuration.press_escape
set_prompt = configuration.set_prompt
open_reference_picker = configuration.open_reference_picker
choose_picker_asset = configuration.choose_picker_asset
wait_draft = configuration.wait_draft
ensure_minimax_provider = configuration.ensure_minimax_provider


def click_element(automation, selector):
    automation.eval(
        f"const element=document.querySelector({json.dumps(selector)});"
        "if(!element)throw new Error('missing '+"
        f"{json.dumps(selector)});"
        "element.click();return true"
    )


def node_point(automation, node_id, x_fraction=0.82, y_fraction=0.18):
    return automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const bounds=node.getBoundingClientRect();
        return [bounds.left+bounds.width*{x_fraction},bounds.top+bounds.height*{y_fraction}]
        """
    )


def node_click(automation, node_id, detail=1, point=None):
    if point is None:
        point = node_point(automation, node_id)
    automation.eval(
        f"""
        const [x,y]={json.dumps(point)};
        const target=document.elementFromPoint(x,y);
        if(!target||!target.closest('[data-id="{node_id}"] .node-main-card'))throw new Error('node click obscured');
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y,detail:{detail}}};
        target.dispatchEvent(new PointerEvent('pointerdown',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
        target.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1}}));
        target.dispatchEvent(new PointerEvent('pointerup',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true}}));
        target.dispatchEvent(new MouseEvent('mouseup',base));
        target.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )
    return point


def open_config(automation, node_id):
    configuration.open_config(
        automation,
        node_id,
        click_fraction=(0.82, 0.18),
    )


def double_click(automation, selector, point=None, guard=None):
    x = json.dumps(point[0]) if point else "bounds.left+bounds.width/2"
    y = json.dumps(point[1]) if point else "bounds.top+bounds.height/2"
    target_guard = guard or selector
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const x={x},y={y};
        const target=document.elementFromPoint(x,y);
        if(!target||!target.closest({json.dumps(target_guard)}))throw new Error('dblclick obscured');
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y}};
        const send=(detail)=>{{
          target.dispatchEvent(new PointerEvent('pointerdown',{{...base,detail,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
          target.dispatchEvent(new MouseEvent('mousedown',{{...base,detail,buttons:1}}));
          target.dispatchEvent(new PointerEvent('pointerup',{{...base,detail,pointerId:1,pointerType:'mouse',isPrimary:true}}));
          target.dispatchEvent(new MouseEvent('mouseup',{{...base,detail}}));
          target.dispatchEvent(new MouseEvent('click',{{...base,detail}}));
        }};
        send(1);
        await new Promise(resolve=>setTimeout(resolve,60));
        send(2);
        target.dispatchEvent(new MouseEvent('dblclick',{{...base,detail:2}}));
        return true
        """
    )


def double_click_node(automation, node_id, point=None):
    point = point or node_point(automation, node_id)
    selector = f'[data-id="{node_id}"] .node-main-card'
    double_click(automation, selector, point=point, guard=selector)
    return point


def double_click_selector(automation, selector):
    double_click(automation, selector)


def wait_viewer(automation):
    harness.wait_for(
        automation,
        "return !!document.querySelector('[aria-label=媒体查看器]')",
        "media viewer",
    )


def viewer_close(automation):
    click(automation, ".media-viewer [aria-label=关闭]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[aria-label=媒体查看器]')",
        "viewer close",
    )


def drag_vertical_slider(automation, selector, start_fraction, end_fraction):
    media.hit_drag_slider(
        automation,
        selector,
        start_fraction,
        end_fraction,
        vertical=True,
        exit_outside=True,
    )


def verify_viewer_volume(
    automation,
    bar_selector,
    media_selector,
    canvas_media_selector,
    play_selector,
    target_pct,
):
    initial = automation.eval(
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const slider=document.querySelector('[data-testid=viewer-volume-slider] input[type="range"]');
        const value=document.querySelector('[data-testid=viewer-volume-value]');
        const bar=document.querySelector({json.dumps(bar_selector)});
        const wrap=document.querySelector('[data-testid=viewer-volume]');
        return {{
          volume:media?.volume,
          muted:media?.muted,
          sliderNow:slider?.getAttribute('aria-valuenow'),
          valueText:value?.textContent.trim(),
          inBar:Boolean(bar && wrap && bar.contains(wrap)),
          atRightEdge:bar && wrap ? bar.lastElementChild === wrap : false,
        }};
        """
    )
    assert abs(initial["volume"] - 0.25) < 0.001, initial
    assert initial["muted"] is False, initial
    assert initial["sliderNow"] == "50", initial
    assert initial["valueText"] == "50", initial
    assert initial["inBar"] and initial["atRightEdge"], initial

    automation.eval(
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        if(media){{media.loop=true;media.currentTime=0;}}
        return true
        """
    )
    media.hit_click(automation, play_selector)
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        return media && !media.paused && media.currentTime>0
        """,
        "viewer media playing before volume adjustment",
    )

    media.hit_click(automation, "[data-testid=viewer-volume-mute]")
    harness.wait_for(
        automation,
        "const pop=document.querySelector('[data-testid=viewer-volume-popover]');"
        "return document.activeElement===document.querySelector('[data-testid=viewer-volume-mute]') && "
        "pop && parseFloat(getComputedStyle(pop).opacity)>0.99",
        "viewer volume popover open via mute click",
    )
    layout = automation.eval(
        f"""
        const viewer=document.querySelector('.ui-dialog.media-viewer').getBoundingClientRect();
        const stage=document.querySelector('.media-viewer-stage').getBoundingClientRect();
        const bar=document.querySelector({json.dumps(bar_selector)});
        const btnEl=document.querySelector('[data-testid=viewer-volume-mute]');
        const btn=btnEl.getBoundingClientRect();
        const pop=document.querySelector('[data-testid=viewer-volume-popover]');
        const popRect=pop.getBoundingClientRect();
        const barStyle=getComputedStyle(bar);
        const popStyle=getComputedStyle(pop);
        const valStyle=getComputedStyle(document.querySelector('[data-testid=viewer-volume-value]'));
        const barBlur=barStyle.backdropFilter||barStyle.getPropertyValue('-webkit-backdrop-filter');
        const popBlur=popStyle.backdropFilter||popStyle.getPropertyValue('-webkit-backdrop-filter');
        const media=document.querySelector({json.dumps(media_selector)});
        return {{
          paused:media?.paused,
          muted:media?.muted,
          btnColor:getComputedStyle(btnEl).color,
          valFontSize:valStyle.fontSize,
          centerDiff:Math.abs((popRect.left+popRect.width/2)-(btn.left+btn.width/2)),
          aboveBtn:popRect.bottom<btn.top,
          insideStage:popRect.top>=stage.top&&popRect.bottom<=stage.bottom&&popRect.left>=stage.left&&popRect.right<=stage.right,
          insideViewer:popRect.top>=viewer.top&&popRect.bottom<=viewer.bottom&&popRect.left>=viewer.left&&popRect.right<=viewer.right,
          inViewport:popRect.left>=0&&popRect.right<=innerWidth&&popRect.top>=0&&popRect.bottom<=innerHeight,
          sameBg:popStyle.backgroundColor===barStyle.backgroundColor,
          sameBlur:popBlur===barBlur,
          popShadow:popStyle.boxShadow,
          barShadow:barStyle.boxShadow,
        }};
        """
    )
    assert layout["paused"] is False, layout
    assert layout["muted"] is True, layout
    assert layout["btnColor"] != "rgb(229, 148, 148)", layout
    assert layout["valFontSize"] == "11px", layout
    assert layout["centerDiff"] < 1.5, layout
    assert layout["aboveBtn"], layout
    assert layout["insideStage"] and layout["insideViewer"] and layout["inViewport"], layout
    assert layout["sameBg"] and layout["sameBlur"], layout
    assert layout["popShadow"] == layout["barShadow"], layout

    media.hit_click(automation, "[data-testid=viewer-volume-mute]")
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const canvasMedia=document.querySelector({json.dumps(canvas_media_selector)});
        return !media.paused && !media.muted && !canvasMedia.muted &&
          document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim()==='50'
        """,
        "viewer unmute before drag preserves playback",
    )

    fraction = target_pct / 100.0
    drag_vertical_slider(automation, "[data-testid=viewer-volume-slider]", 0.5, fraction)
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const canvasMedia=document.querySelector({json.dumps(canvas_media_selector)});
        const viewerVal=document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim()??'';
        const hudVal=document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()??'';
        const pct=Number(viewerVal);
        const gain=(pct/100)**2;
        return !media.paused && Number.isInteger(pct) &&
          Math.abs(pct-{target_pct})<=2 &&
          hudVal===`${{pct}}%` &&
          Math.abs(media.volume-gain)<0.002 &&
          Math.abs(canvasMedia.volume-gain)<0.002 &&
          !media.muted && !canvasMedia.muted
        """,
        "viewer volume cross-entry sync while playing",
    )
    synced_pct = automation.eval(
        "return Number(document.querySelector('[data-testid=viewer-volume-value]').textContent.trim())"
    )
    synced_gain = (synced_pct / 100.0) ** 2

    media.hit_click(automation, "[data-testid=viewer-volume-mute]")
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const canvasMedia=document.querySelector({json.dumps(canvas_media_selector)});
        const viewerVal=document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim();
        const hudVal=document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim();
        return !media.paused && viewerVal==='0' && hudVal==='0%' && media.muted && canvasMedia.muted &&
          Math.abs(media.volume-{synced_gain})<0.002
        """,
        "viewer mute orthogonal while playing",
    )
    media.hit_click(automation, "[data-testid=viewer-volume-mute]")
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const canvasMedia=document.querySelector({json.dumps(canvas_media_selector)});
        const viewerVal=document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim();
        const hudVal=document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim();
        return !media.paused && viewerVal==={json.dumps(str(synced_pct))} &&
          hudVal==={json.dumps(f"{synced_pct}%")} &&
          !media.muted && !canvasMedia.muted &&
          Math.abs(media.volume-{synced_gain})<0.002
        """,
        "viewer unmute restores while playing",
    )

    # Muted keyboard ArrowDown should unmute and step down from pre-mute synced_pct
    media.hit_click(automation, "[data-testid=viewer-volume-mute]")
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=viewer-volume-mute]')?.getAttribute('aria-pressed')==='true'",
        "viewer remute before arrow down",
    )
    automation.eval(
        """
        const slider=document.querySelector('[data-testid=viewer-volume-slider] input[type="range"]');
        slider.focus();
        if(document.activeElement!==slider)throw new Error('viewer slider did not receive focus');
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const expected=Math.max(0,{synced_pct}-5);
        const val=Number(document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim());
        return !media.paused && !media.muted && val===expected
        """,
        "viewer muted arrow down steps from pre-mute level",
    )

    media.hit_wheel(automation, "[data-testid=viewer-volume]", -120)
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const val=Number(document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim());
        return !media.paused && val==={synced_pct}
        """,
        "viewer wheel volume step while playing",
    )

    # Restore exact 50% via drag + arrow keys while playing so scene screenshot starts at 50%
    drag_vertical_slider(automation, "[data-testid=viewer-volume-slider]", fraction, 0.5)
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        const slider=document.querySelector('[data-testid=viewer-volume-slider] input[type="range"]');
        const val=Number(document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim());
        return !media.paused && slider && Math.abs(val-50)<=2
        """,
        "viewer volume near 50% while playing",
    )
    automation.eval(
        """
        const slider=document.querySelector('[data-testid=viewer-volume-slider] input[type="range"]');
        slider.focus();
        if(document.activeElement!==slider)throw new Error('viewer slider did not receive focus');
        for(let step=0;step<5;step++){
          const current=Number(slider.getAttribute('aria-valuenow'));
          if(current===50)break;
          document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{
            key:current<50?'ArrowUp':'ArrowDown',bubbles:true,cancelable:true
          }));
        }
        return true
        """
    )
    harness.wait_for(
        automation,
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        return !media.paused &&
          document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim()==='50' &&
          document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='50%'
        """,
        "viewer volume restored to 50% while playing",
    )
    automation.eval("document.activeElement?.blur?.();return true")
    media.hit_click(automation, play_selector)
    harness.wait_for(
        automation,
        f"return document.querySelector({json.dumps(media_selector)}).paused",
        "pause viewer media after volume verification",
    )
    automation.eval(
        f"""
        const media=document.querySelector({json.dumps(media_selector)});
        if(media){{media.loop=false;media.currentTime=0;}}
        return true
        """
    )


def assert_layer_keys_isolated(automation, project, selector, label):
    automation.eval("await window.kurobakoFlushPending();return true")
    before = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    automation.eval(
        f"""
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing layer key target');
        target.focus();
        target.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Delete',bubbles:true,cancelable:true,
        }}));
        target.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'z',ctrlKey:true,bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    time.sleep(0.25)
    automation.eval("await window.kurobakoFlushPending();return true")
    after = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert after == before, label


def media_file_event_script(path: Path, target: str, *, paste: bool = False):
    payload = base64.b64encode(path.read_bytes()).decode()
    mime_type = {
        ".png": "image/png",
        ".mp4": "video/mp4",
        ".wav": "audio/wav",
    }[path.suffix.lower()]
    event_name = "paste" if paste else "drop"
    data_name = "clipboardData" if paste else "dataTransfer"
    return f"""
    (() => {{
      const bytes = Uint8Array.from(
        atob({json.dumps(payload)}),
        (character) => character.charCodeAt(0)
      );
      const file = new File([bytes], {json.dumps(path.name)}, {{
        type: {json.dumps(mime_type)},
      }});
      const data = {{ types: ["Files"], files: [file], dropEffect: "copy" }};
      const target = document.querySelector({json.dumps(target)});
      if (!target) throw new Error("missing event target");
      const bounds = target.getBoundingClientRect();
      const event = new Event({json.dumps(event_name)}, {{
        bubbles: true,
        cancelable: true,
      }});
      Object.defineProperties(event, {{
        clientX: {{ value: bounds.left + bounds.width * 0.72 }},
        clientY: {{ value: bounds.top + bounds.height * 0.78 }},
        {json.dumps(data_name)}: {{ value: data }},
      }});
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }})()
    """


def project_asset_count(automation, project):
    return automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )


def verify_mixed_reference_quota(
    automation,
    project,
    source_video,
    source_video_asset,
    image_asset,
    image_path,
    video_path,
):
    quota_video = add_node(automation, "video")
    open_config(automation, quota_video)
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['input_mode']=='omni-reference'",
        "mixed quota omni mode",
    )

    for count in range(1, 11):
        open_reference_picker(automation)
        click(automation, "[data-testid=reference-tab-project]")
        harness.wait_for(
            automation,
            f"return !!document.querySelector("
            f"'[data-testid=reference-asset-{image_asset}]')",
            "mixed quota image asset",
        )
        choose_picker_asset(automation, image_asset)
        wait_draft(
            automation,
            quota_video,
            lambda value: f"value['references'].length=={count}",
            f"mixed quota image {count}",
        )

    assets_before_picker_rejection = project_asset_count(automation, project)
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=reference-asset-{image_asset}]') && "
        f"!!document.querySelector("
        f"'[data-testid=reference-asset-{source_video_asset}]')",
        "mixed quota picker assets",
    )
    click(automation, f"[data-testid=reference-asset-{image_asset}]")
    harness.wait_for(
        automation,
        f"const card=document.querySelector('[data-testid=reference-asset-{image_asset}]');"
        "return !!document.querySelector('[data-testid=reference-picker-dialog]') && "
        "card?.getAttribute('aria-disabled')==='true' && "
        "card.textContent.includes('最多支持 10 个图片参考')",
        "mixed quota picker image disabled",
    )
    assert len(get_draft(automation, quota_video)["references"]) == 10
    choose_picker_asset(automation, source_video_asset)
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['references'].length==11",
        "mixed quota video selection",
    )

    previous.install_native_responses(
        automation, {"MediaFiles.ChooseMedia": str(image_path)}
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-local]")
    click(automation, ".reference-local-upload")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=reference-picker-dialog]') && "
        "document.querySelector('.reference-picker-error')"
        "?.textContent.includes('最多支持 10 个图片参考')",
        "mixed quota local image rejection",
    )
    assert project_asset_count(automation, project) == assets_before_picker_rejection
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]')",
        "mixed quota picker close",
    )

    nodes_before_events = sorted(previous.node_ids(automation))
    video_content_before_events = node_record(automation, source_video)[
        "current_asset_id"
    ]
    assets_before_events = project_asset_count(automation, project)
    assert automation.eval(
        media_file_event_script(image_path, ".configuration-slots")
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        "?.textContent.includes('最多支持 10 个图片参考')",
        "mixed quota image drop rejection",
    )
    assert automation.eval(
        media_file_event_script(image_path, ".configuration-slots", paste=True)
    )
    time.sleep(0.2)
    assert len(get_draft(automation, quota_video)["references"]) == 11
    assert project_asset_count(automation, project) == assets_before_events

    set_prompt(automation, "")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['prompt']==''",
        "prompt plain text paste baseline",
    )
    text_paste_handled = automation.eval(
        """
        const target=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        );
        const event=new Event('paste',{bubbles:true,cancelable:true});
        Object.defineProperty(event,'clipboardData',{
          value:{
            types:['text/plain'],
            files:[],
            items:[],
            getData:()=> '普通文字\\n\\n第二段\\n',
          },
        });
        target.focus();
        target.editor.commands.focus('end');
        target.dispatchEvent(event);
        return event.defaultPrevented;
        """
    )
    assert text_paste_handled is True
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['prompt']=='普通文字\\n\\n第二段\\n'",
        "prompt plain text paste",
    )

    set_prompt(automation, "前后")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['prompt']=='前后'",
        "prompt mid-paragraph paste baseline",
    )
    mid_paste_handled = automation.eval(
        """
        const target=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        );
        target.focus();
        target.editor.commands.setTextSelection(2);
        const event=new Event('paste',{bubbles:true,cancelable:true});
        Object.defineProperty(event,'clipboardData',{
          value:{
            types:['text/plain'],
            files:[],
            items:[],
            getData:()=> '一\\n二',
          },
        });
        target.dispatchEvent(event);
        return event.defaultPrevented;
        """
    )
    assert mid_paste_handled is True
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['prompt']=='前一\\n二后'",
        "prompt mid-paragraph multi-line paste",
    )

    assert automation.eval(
        media_file_event_script(video_path, ".configuration-slots")
    )
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['references'].length==12",
        "mixed quota video drop",
    )
    assert automation.eval(
        media_file_event_script(video_path, ".configuration-slots", paste=True)
    )
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['references'].length==13",
        "mixed quota video paste",
    )
    assert sorted(previous.node_ids(automation)) == nodes_before_events
    assert (
        node_record(automation, source_video)["current_asset_id"]
        == video_content_before_events
    )

    close_config(automation)
    previous.node_context(automation, quota_video, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{quota_video}\"]')",
        "mixed quota node cleanup",
    )


def begin_config_node_drag(automation, node_id, delta_x, delta_y):
    return automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const card=node?.querySelector('.node-main-card');
        if(!node||!card)throw new Error('missing configuration drag node');
        const bounds=card.getBoundingClientRect();
        const startX=bounds.left+28,startY=bounds.top+26;
        const hit=document.elementFromPoint(startX,startY);
        if(!hit||!hit.closest('[data-id="{node_id}"] .node-main-card')){{
          throw new Error('configuration drag target obscured');
        }}
        const base={{
          bubbles:true,cancelable:true,view:window,button:0,
          pointerId:41,pointerType:'mouse',isPrimary:true,
        }};
        hit.dispatchEvent(new PointerEvent('pointerdown',{{
          ...base,buttons:1,clientX:startX,clientY:startY,
        }}));
        hit.dispatchEvent(new MouseEvent('mousedown',{{
          ...base,buttons:1,clientX:startX,clientY:startY,
        }}));
        window.__configDrag={{
          nodeID:{json.dumps(node_id)},
          startX,startY,
          endX:startX+{float(delta_x)},
          endY:startY+{float(delta_y)},
          start:{{left:bounds.left,top:bounds.top}},
        }};
        for(let step=1;step<=6;step++){{
          window.dispatchEvent(new MouseEvent('mousemove',{{
            ...base,buttons:1,
            clientX:startX+{float(delta_x)}*step/6,
            clientY:startY+{float(delta_y)}*step/6,
          }}));
          await new Promise(resolve=>requestAnimationFrame(()=>
            requestAnimationFrame(resolve)
          ));
        }}
        let dock;
        for(let attempt=0;attempt<10;attempt++){{
          dock=document.querySelector('[data-testid=node-configuration-dock]');
          if(dock?.dataset.suspended==='true')break;
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        return {{
          sameDock:dock===window.__configDragDock,
          present:Boolean(dock),
          suspended:dock?.dataset.suspended??null,
          ariaHidden:dock?.getAttribute('aria-hidden')??null,
          inert:dock?.hasAttribute('inert')??false,
          visibility:dock?getComputedStyle(dock).visibility:null,
          pointerEvents:dock?getComputedStyle(dock).pointerEvents:null,
          focusInside:Boolean(
            dock&&document.activeElement&&dock.contains(document.activeElement)
          ),
        }}
        """
    )


def end_config_node_drag(automation):
    automation.eval(
        """
        const state=window.__configDrag;
        if(!state)throw new Error('missing configuration drag state');
        const base={
          bubbles:true,cancelable:true,view:window,button:0,
          pointerId:41,pointerType:'mouse',isPrimary:true,
        };
        window.dispatchEvent(new MouseEvent('mouseup',{
          ...base,buttons:0,clientX:state.endX,clientY:state.endY,
        }));
        window.dispatchEvent(new PointerEvent('pointerup',{
          ...base,buttons:0,clientX:state.endX,clientY:state.endY,
        }));
        return true
        """
    )


def open_library(automation):
    click(automation, "[data-testid=toolbar-library]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=library-modal]')",
        "library modal",
    )


def library_assets(automation):
    click(automation, "[data-testid=library-tab-assets]")
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=library-tab-assets]')?.hasAttribute('data-active')",
        "library assets tab",
    )


def library_asset_card(automation, asset_id):
    return f"[data-testid=library-asset-{asset_id}]"


def begin_library_drag(automation, asset_id, point):
    harness.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(library_asset_card(automation, asset_id))})",
        "library drag asset",
    )
    automation.eval(
        f"""
        const card=document.querySelector({json.dumps(library_asset_card(automation, asset_id))});
        if(!card)throw new Error('missing library asset');
        const bounds=card.getBoundingClientRect();
        const sx=bounds.left+bounds.width/2,sy=bounds.top+bounds.height/2;
        const [tx,ty]={json.dumps(point)};
        const base={{bubbles:true,cancelable:true,pointerId:23,pointerType:'mouse',isPrimary:true}};
        card.dispatchEvent(new PointerEvent('pointerdown',{{...base,button:0,buttons:1,clientX:sx,clientY:sy}}));
        for(let step=1;step<=5;step++){{
          window.dispatchEvent(new PointerEvent('pointermove',{{
            ...base,buttons:1,
            clientX:sx+(tx-sx)*step/5,
            clientY:sy+(ty-sy)*step/5,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        window.__libraryDrag={{
          body:document.body.classList.contains('library-dragging'),
          ghost:!!document.querySelector('.library-drag-ghost'),
          backdrop:!!document.querySelector('.ui-dialog-backdrop.is-dragging-out'),
        }};
        return true
        """
    )
    state = automation.eval("return window.__libraryDrag")
    assert state["body"] and state["ghost"] and state["backdrop"], state


def drag_library_asset(automation, asset_id, point):
    begin_library_drag(automation, asset_id, point)
    automation.eval(
        f"""
        const [targetX,targetY]={json.dumps(point)};
        const base={{bubbles:true,cancelable:true,pointerId:23,pointerType:'mouse',isPrimary:true}};
        window.dispatchEvent(new PointerEvent('pointerup',{{
          ...base,button:0,buttons:0,clientX:targetX,clientY:targetY,
        }}));
        return true
        """
    )


def record_asset_metadata(
    automation,
    project,
    output_asset,
    input_asset,
    prompt,
    *,
    provider_id="e2e-provider",
    model_id="e2e-model",
    input_mode="reference",
    params_json='{"duration":"5"}',
):
    automation.eval(
        f"""
        const input=await window.mygo.call('Assets.GetAsset',{json.dumps(input_asset)});
        await window.mygo.call('Assets.RecordAssetMetadata',{{
          asset_id:{json.dumps(output_asset)},
          project_id:{json.dumps(project)},
          provider_id:{json.dumps(provider_id)},
          model_id:{json.dumps(model_id)},
          input_mode:{json.dumps(input_mode)},
          prompt:{json.dumps(prompt)},
          params_json:{json.dumps(params_json)},
          created_at:0,
          inputs:[{{
            slot_index:0,
            role:'reference',
            kind:'image',
            name:'输入图.png',
            input_asset_id:{json.dumps(input_asset)},
            input_blob_id:input.blob_id,
            removed:false,
          }}],
        }});
        return true
        """
    )


def verify_asset_metadata_and_two_tier_deletion(
    automation,
    project,
    image,
    video,
    image_asset,
    video_asset,
    image_path,
):
    unused_node = add_node(automation, "image")
    import_node_media(automation, unused_node, image_path)
    unused_asset = node_record(automation, unused_node)["current_asset_id"]
    previous.node_context(automation, unused_node, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{unused_node}\"]')",
        "metadata input node cleanup",
    )

    record_asset_metadata(
        automation,
        project,
        image_asset,
        unused_asset,
        "镜头从雨夜街道缓慢推进",
    )
    harness.wait_for(
        automation,
        f"""const canvas=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});
        const record=canvas.nodes.find(value=>value.node.id==={json.dumps(image)});
        return Boolean(record?.node.media?.has_metadata)""",
        "image metadata flag",
    )
    time.sleep(0.2)
    previous.node_context(automation, image, "node-context-metadata")
    wait_viewer(automation)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-panel]') && "
        "!!document.querySelector('[data-testid=viewer-metadata-toggle]')",
        "viewer metadata panel",
    )
    panel_text = automation.eval(
        "return document.querySelector('[data-testid=viewer-metadata-panel]').textContent"
    )
    assert "e2e-model" in panel_text
    assert "e2e-provider" in panel_text
    assert "镜头从雨夜街道缓慢推进" in panel_text
    assert "duration" in panel_text
    assert "输入图.png" in panel_text
    assert automation.eval(
        "return !!document.querySelector('[data-testid=metadata-input-0]')"
    )

    click(automation, "[data-testid=viewer-metadata-toggle]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=viewer-metadata-panel]') && "
        "!!document.querySelector('.media-viewer')",
        "metadata panel collapse",
    )
    click(automation, "[data-testid=viewer-metadata-toggle]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-metadata-panel]')",
        "metadata panel expand",
    )
    press_escape(automation, ".media-viewer")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=viewer-metadata-panel]') && "
        "!!document.querySelector('.media-viewer')",
        "metadata escape layer",
    )
    press_escape(automation, ".media-viewer")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer')",
        "viewer close after metadata layer",
    )

    open_library(automation)
    library_assets(automation)
    click(automation, "[data-testid=library-filter-image]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(library_asset_card(automation, unused_asset))})",
        "metadata input library asset",
    )
    click(
        automation,
        f"{library_asset_card(automation, unused_asset)} .library-asset-delete",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=asset-usage-dialog]')?.dataset.tier==='2'",
        "tier two deletion dialog",
    )
    assert automation.eval(
        f"return !!document.querySelector('[data-testid=asset-usage-output-{image_asset}]')"
    )
    assert "槽位 1" in automation.eval(
        "return document.querySelector('[data-testid=asset-usage-dialog]').textContent"
    )

    record_asset_metadata(
        automation,
        project,
        video_asset,
        unused_asset,
        "视频节点使用同一历史参考",
    )
    click(automation, "[data-testid=confirm-detach-delete]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('.asset-usage-expanded') && "
        f"!!document.querySelector('[data-testid=asset-usage-output-{image_asset}]') && "
        f"!!document.querySelector('[data-testid=asset-usage-output-{video_asset}]')",
        "tier two scope expansion",
    )
    assert "影响范围已变化" in automation.eval(
        "return document.querySelector('.asset-usage-expanded').textContent"
    )
    click(automation, "[data-testid=confirm-detach-delete]")
    harness.wait_for(
        automation,
        f"return !document.querySelector({json.dumps(library_asset_card(automation, unused_asset))}) && "
        "!document.querySelector('[data-testid=asset-usage-dialog]')",
        "confirmed tier two deletion",
    )
    press_escape(automation, "[data-testid=library-modal]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library close after tier two deletion",
    )

    previous.node_context(automation, image, "node-context-metadata")
    wait_viewer(automation)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=metadata-input-removed-0]')",
        "removed metadata input placeholder",
    )
    removed_text = automation.eval(
        "return document.querySelector('[data-testid=metadata-input-removed-0]').textContent"
    )
    assert "输入图.png" in removed_text
    assert "已移除（不可用）" in removed_text
    viewer_close(automation)


def flow(automation, window, _pid, screenshot):
    project = harness.create_project(automation, "Ticket 07")
    harness.set_input(automation, "project-name", "Slice 1 集成回归")
    automation.eval(
        "document.querySelector('[data-testid=project-name]').blur();return true"
    )
    project = automation.eval(
        "return document.querySelector('[data-testid=workspace]').dataset.projectId"
    )
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Projects.GetProject',{json.dumps(project)})).name==='Slice 1 集成回归'",
        "project rename",
    )
    automation.eval(
        "await window.kurobakoFlushPending();"
        "document.querySelector('[data-testid=back-to-projects]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid^=project-card-]')",
        "project list",
    )
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=project-name]')?.value==='Slice 1 集成回归'",
        "reopened project",
    )
    ensure_minimax_provider(automation)

    image_path = previous.samples()["primary"][0]
    sources = [("image", image_path)]
    for kind, extension, source, codec in [
        ("video", ".mp4", "testsrc2=size=160x90:rate=10", "libx264"),
        ("audio", ".wav", "sine=frequency=440", "pcm_s16le"),
    ]:
        path = previous.MEDIA_DIR / ("viewer" + extension)
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                source,
                "-t",
                "10",
                "-c",
                codec,
                str(path),
            ],
            check=True,
        )
        sources.append((kind, path))

    image = add_node(automation, "image")
    video = add_node(automation, "video")
    audio = add_node(automation, "audio")
    text = add_node(automation, "text")
    for node_id, (_, path) in zip((image, video, audio), sources):
        import_node_media(automation, node_id, path)
    image_asset = node_record(automation, image)["current_asset_id"]
    video_asset = node_record(automation, video)["current_asset_id"]
    audio_asset = node_record(automation, audio)["current_asset_id"]

    open_config(automation, video)
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='text-to-video'",
        "video mode without media references",
    )
    open_reference_picker(automation)
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=reference-picker-dialog]')"
        ".textContent.includes('当前输入模式不支持媒体参考')",
        "empty reference mode",
    )
    assert automation.eval(
        "const cards=[...document.querySelectorAll('[data-testid^=reference-asset-]')];"
        "return cards.length>0 && "
        "cards.every(card=>card.getAttribute('aria-disabled')==='true')"
    ), "incompatible cards stay visible but disabled"
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "reference empty close layer",
    )
    close_config(automation)

    open_config(automation, image)
    click_text(automation, ".configuration-mode-tabs button", "参考生图")
    wait_draft(
        automation,
        image,
        lambda value: "value['input_mode']=='reference'",
        "image reference mode",
    )
    open_reference_picker(automation)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{image_asset}]')",
        "compatible canvas asset",
    )
    assert automation.eval(
        f"return document.querySelector('[data-testid=reference-asset-{video_asset}]')"
        ".getAttribute('aria-disabled')==='true' && "
        f"document.querySelector('[data-testid=reference-asset-{audio_asset}]')"
        ".getAttribute('aria-disabled')==='true'"
    ), "incompatible canvas cards stay focusable and disabled"
    references_before_disabled = len(get_draft(automation, image)["references"])
    click(automation, f"[data-testid=reference-asset-{video_asset}]")
    time.sleep(0.15)
    assert automation.eval(
        "return !!document.querySelector('[data-testid=reference-picker-dialog]')"
    ), "disabled reference card closed the picker"
    assert (
        len(get_draft(automation, image)["references"]) == references_before_disabled
    ), "disabled reference card changed the draft"
    assert_layer_keys_isolated(
        automation,
        project,
        "[data-testid=reference-tab-project]",
        "reference picker key isolation",
    )
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{image_asset}]')",
        "compatible project asset",
    )
    assert automation.eval(
        f"return document.querySelector('[data-testid=reference-asset-{video_asset}]')"
        ".getAttribute('aria-disabled')==='true' && "
        f"document.querySelector('[data-testid=reference-asset-{audio_asset}]')"
        ".getAttribute('aria-disabled')==='true'"
    ), "incompatible project cards stay focusable and disabled"
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "reference filter close layer",
    )
    close_config(automation)

    verify_mixed_reference_quota(
        automation,
        project,
        video,
        video_asset,
        image_asset,
        image_path,
        sources[1][1],
    )

    verify_asset_metadata_and_two_tier_deletion(
        automation,
        project,
        image,
        video,
        image_asset,
        video_asset,
        image_path,
    )

    open_config(automation, text)
    double_click_node(automation, text)
    harness.wait_for(
        automation,
        "return !!document.querySelector('.text-editor-window .tiptap') && "
        "!document.querySelector('[data-testid=node-configuration-dock]')",
        "text editor from double click",
    )
    automation.eval(
        """
        const editor=document.querySelector('.text-editor-window .tiptap');
        editor.focus();
        document.execCommand('selectAll');
        document.execCommand('insertText',false,'Slice 1 视频参考文本');
        return true
        """
    )
    harness.wait_for(
        automation,
        "const editor=document.querySelector('.text-editor-window');"
        "return editor && Number(getComputedStyle(editor).opacity)===1",
        "text editor settled",
    )
    time.sleep(0.4)
    editor_geometry = automation.eval(
        """
        const bounds=document.querySelector(
          '.text-editor-window'
        ).getBoundingClientRect();
        return {
          width:bounds.width,
          height:bounds.height,
          left:bounds.left,
          top:bounds.top,
          viewportWidth:innerWidth,
          viewportHeight:innerHeight,
        };
        """
    )
    assert abs(editor_geometry["width"] - 1024) < 1, editor_geometry
    assert 618 <= editor_geometry["height"] <= 621, editor_geometry
    assert abs(
        editor_geometry["left"]
        - (editor_geometry["viewportWidth"] - editor_geometry["width"]) / 2
    ) < 1, editor_geometry
    assert abs(
        editor_geometry["top"]
        - (editor_geometry["viewportHeight"] - editor_geometry["height"]) / 2
    ) < 1, editor_geometry
    harness.capture_scene(
        automation,
        window,
        "kurobako-scene-05-text-editor.png",
    )
    press_escape(automation, ".text-editor-window")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(text)})).text_body.includes('Slice 1 视频参考文本')",
        "text body save",
    )

    for source in (text, image, audio):
        configuration.references.connect(automation, source, video)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===3",
        "three node references",
    )

    open_config(automation, video)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[aria-label=断开文本引用]')",
        "text reference pill",
    )
    click(automation, "[aria-label=断开文本引用]")
    harness.wait_for(
        automation,
        f"""const value=await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(video)});
        return document.querySelectorAll('.react-flow__edge').length===2 &&
          !document.querySelector('[aria-label=断开文本引用]') &&
          value.references.every(slot=>slot.kind!=='node_reference'||slot.source_node_id!=={json.dumps(text)})""",
        "text reference removal",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        f"""const value=await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(video)});
        return document.querySelectorAll('.react-flow__edge').length===3 &&
          !!document.querySelector('[aria-label=断开文本引用]') &&
          value.references.some(slot=>slot.kind==='node_reference'&&slot.source_node_id==={json.dumps(text)})""",
        "text reference undo",
    )
    close_config(automation)

    node_click(automation, video)
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video}\"]').classList.contains('selected')",
        "keyboard menu node selection",
    )
    time.sleep(0.3)
    if automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    ):
        close_config(automation)
    automation.eval(
        """
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-context-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='node-context-preview'",
        "keyboard node menu focus",
    )
    sequence = automation.eval(
        """
        return [...document.querySelectorAll(
          '[data-testid=node-context-menu] [role=menuitem],'
          + ' [data-testid=node-context-menu] [role=separator]'
        )].map(item=>item.getAttribute('role')==='separator'
          ? 'separator'
          : item.getAttribute('data-testid'))
        """
    )
    assert sequence == [
        "node-context-preview",
        "node-context-metadata",
        "separator",
        "node-context-rename",
        "node-context-replace",
        "separator",
        "node-context-save-prompt",
        "node-context-save-library",
        "node-context-export",
        "separator",
        "node-context-delete",
    ], sequence
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-metadata'",
        "keyboard node menu metadata",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-rename'",
        "keyboard node menu rename",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-replace'",
        "keyboard node menu replace",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'End',code:'End',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-delete'",
        "keyboard node menu end",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Home',code:'Home',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-preview'",
        "keyboard node menu home",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-context-menu]') && "
        "document.activeElement?.classList.contains('ticket-canvas')",
        "keyboard node menu close focus",
    )
    previous.set_deselected(automation)
    automation.eval(
        """
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{
          key:'ContextMenu',code:'ContextMenu',bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=canvas-context-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='context-add-text'",
        "keyboard canvas menu focus",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'ArrowUp',code:'ArrowUp',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='context-fit-view'",
        "keyboard canvas menu wrap",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=canvas-context-menu]') && "
        "document.activeElement?.classList.contains('ticket-canvas')",
        "keyboard canvas menu close focus",
    )

    automation.eval(
        f"""
        for(const id of [{json.dumps(video)},{json.dumps(audio)}]) {{
          const player=document.querySelector('[data-id="'+id+'"] video,[data-id="'+id+'"] audio');
          if(player)player.muted=true;
        }}
        return true
        """
    )
    harness.wait_for(
        automation,
        f"""
        return [document.querySelector('[data-id="{video}"] video'),
          document.querySelector('[data-id="{audio}"] audio')]
          .every(player=>Boolean(player?.getAttribute('src')) &&
            player.readyState>=1)
        """,
        "canvas media ready",
    )
    click(automation, f"[data-testid=video-play-{video}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{video}\"] video').paused && "
        f"document.querySelector('[data-id=\"{video}\"] video').currentTime>0",
        "canvas video playback",
    )
    click_element(automation, f"[data-testid=audio-play-{audio}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{audio}\"] audio').paused",
        "canvas audio starts after video",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video}\"] video').paused",
        "starting another node pauses video",
    )
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{audio}\"] audio').paused",
        "canvas audio retains playback",
    )
    click_element(automation, f"[data-testid=audio-play-{audio}]")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{audio}\"] audio').paused",
        "canvas audio pause after coordination",
    )
    click(automation, f"[data-testid=video-play-{video}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{video}\"] video').paused",
        "canvas video resume after coordination",
    )
    time.sleep(0.4)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    )
    click(automation, f"[data-testid=video-play-{video}]")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video}\"] video').paused",
        "canvas video pause",
    )
    automation.eval(
        f"""
        const player=document.querySelector('[data-id="{video}"] video');
        window.__canvasVideoSource=player.getAttribute('src');
        player.src='data:video/mp4;base64,AAAA';
        player.load();
        return true
        """
    )
    harness.wait_for(
        automation,
        f"const player=document.querySelector('[data-id=\"{video}\"] video');"
        "return player.paused && "
        f"!!document.querySelector('[data-id=\"{video}\"] .media-inline-error')",
        "canvas video error",
    )
    automation.eval(
        f"""
        const player=document.querySelector('[data-id="{video}"] video');
        player.src=window.__canvasVideoSource;
        player.load();
        return true
        """
    )
    harness.wait_for(
        automation,
        f"const player=document.querySelector('[data-id=\"{video}\"] video');"
        f"return !document.querySelector('[data-id=\"{video}\"] .media-inline-error') && "
        "player.readyState>=1",
        "canvas video error clear",
    )
    click(automation, f"[data-testid=video-play-{video}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{video}\"] video').paused && "
        f"!!document.querySelector('[data-testid=video-scrubber-{video}]')",
        "canvas video scrubber visible",
    )
    media.click_at(
        automation, f"[data-testid=video-scrubber-{video}] [role=slider]", 0.4
    )
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{video}\"] video').seeking && "
        f"Math.abs(document.querySelector('[data-id=\"{video}\"] video').currentTime-4)<0.4",
        "canvas video seek",
    )
    click(automation, f"[data-testid=video-play-{video}]")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video}\"] video').paused && "
        f"!document.querySelector('[data-testid=video-scrubber-{video}]')",
        "canvas video scrubber hidden",
    )
    open_config(automation, video)
    geometry = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{video}"]').getBoundingClientRect();
        const dock=document.querySelector('[data-testid=node-configuration-dock]').getBoundingClientRect();
        const flow=document.querySelector('.flow-canvas').getBoundingClientRect();
        return {{
          width:dock.width,topGap:dock.top-node.bottom,
          bottomGap:node.top-dock.bottom,
          centerGap:Math.abs((dock.left+dock.width/2)-(node.left+node.width/2)),
          flowWidth:flow.width,left:dock.left,right:dock.right,top:dock.top,
          bottom:dock.bottom,viewportWidth:innerWidth,viewportHeight:innerHeight,
        }}
        """
    )
    configuration.assert_dock_bounds(geometry)
    assert (
        abs(geometry["topGap"] - 12) < 1.5
        or abs(geometry["bottomGap"] - 12) < 1.5
    ), geometry
    assert geometry["centerGap"] < 1.5, geometry
    assert geometry["left"] >= 0 and geometry["right"] <= geometry["viewportWidth"], geometry
    assert geometry["top"] >= 0 and geometry["bottom"] <= geometry["viewportHeight"], geometry
    automation.eval(
        "window.__dock=document.querySelector('[data-testid=node-configuration-dock]');return true"
    )
    node_click(automation, video)
    time.sleep(0.34)
    assert automation.eval(
        "return document.querySelector('[data-testid=node-configuration-dock]')===window.__dock"
    )
    assert abs(
        automation.eval(
            "return document.querySelector('.flow-canvas').getBoundingClientRect().width"
        )
        - geometry["flowWidth"]
    ) < 0.5
    before_move = automation.eval(
        f"const r=document.querySelector('[data-id=\"{video}\"]').getBoundingClientRect();"
        "return [r.left,r.top]"
    )
    click(automation, "[data-testid=zoom-in]")
    harness.wait_for(
        automation,
        f"""const node=document.querySelector('[data-id="{video}"]').getBoundingClientRect();
        const dock=document.querySelector('[data-testid=node-configuration-dock]').getBoundingClientRect();
        return Math.hypot(node.left-{before_move[0]},node.top-{before_move[1]})>7 &&
          (Math.abs(dock.top-node.bottom-12)<1.5 ||
            Math.abs(node.top-dock.bottom-12)<1.5) &&
          Math.abs((dock.left+dock.width/2)-(node.left+node.width/2))<1.5""",
        "configuration anchor follows canvas",
    )

    automation.eval(
        "const input=document.querySelector("
        "'.node-configuration .configuration-prompt-input');"
        "input.focus();return document.activeElement===input"
    )
    set_prompt(automation, "拖动前提示词")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(video)})).prompt==='拖动前提示词'",
        "prompt before configuration drag",
    )
    automation.eval(
        "window.__configDragDock=document.querySelector('[data-testid=node-configuration-dock]');"
        "return true"
    )
    suspended = begin_config_node_drag(automation, video, 96, 42)
    assert suspended["sameDock"], suspended
    assert suspended["present"], suspended
    assert suspended["suspended"] == "true", suspended
    assert suspended["ariaHidden"] == "true", suspended
    assert suspended["inert"], suspended
    assert suspended["visibility"] == "hidden", suspended
    assert suspended["pointerEvents"] == "none", suspended
    assert not suspended["focusInside"], suspended
    end_config_node_drag(automation)
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{video}"]');
        const dock=document.querySelector('[data-testid=node-configuration-dock]');
        const state=window.__configDrag;
        if(!node||!dock||!state||dock!==window.__configDragDock)return false;
        const nodeBounds=node.getBoundingClientRect();
        const dockBounds=dock.getBoundingClientRect();
        const topGap=dockBounds.top-nodeBounds.bottom;
        const bottomGap=nodeBounds.top-dockBounds.bottom;
        return dock.dataset.suspended==='false' &&
          getComputedStyle(dock).visibility==='visible' &&
          Math.abs(nodeBounds.left-state.start.left)>20 &&
          Math.abs(
            (dockBounds.left+dockBounds.width/2)-
            (nodeBounds.left+nodeBounds.width/2)
          )<1.5 && (
            Math.abs(topGap-12)<1.5 || Math.abs(bottomGap-12)<1.5
          );
        """,
        "configuration resumes anchored after drag",
    )
    harness.wait_for(
        automation,
        "return document.activeElement===document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration refocus after drag",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));"
        "return true"
    )
    time.sleep(0.3)
    assert (
        get_draft(automation, video)["prompt"] == "拖动前提示词"
    ), "configuration drag lost the local prompt history"
    assert automation.eval(
        "return document.querySelector('[data-testid=node-configuration-dock]')===window.__configDragDock"
    )
    automation.eval(
        "delete window.__configDrag;delete window.__configDragDock;return true"
    )

    double_click_node(automation, video)
    wait_viewer(automation)
    assert_layer_keys_isolated(
        automation,
        project,
        ".media-viewer [aria-label=关闭]",
        "media viewer key isolation",
    )
    automation.eval(
        """
        const player=document.querySelector('.media-viewer video');
        window.__viewerValidSource=player.getAttribute('src');
        player.src='data:video/mp4;base64,AAAA';
        player.load();
        return true
        """
    )
    harness.wait_for(
        automation,
        "const player=document.querySelector('.media-viewer video');"
        "return player.paused && "
        "document.querySelector('.media-viewer-error')?.textContent.includes('媒体')",
        "viewer media error",
    )
    automation.eval(
        """
        const player=document.querySelector('.media-viewer video');
        player.src=window.__viewerValidSource;
        player.load();
        return true
        """
    )
    harness.wait_for(
        automation,
        "const player=document.querySelector('.media-viewer video');"
        "return !document.querySelector('.media-viewer-error') && player.readyState>=1",
        "viewer media retry",
    )
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    )
    assert automation.eval(
        "return document.querySelector('.media-viewer').getBoundingClientRect().width>700"
    )
    metadata = automation.eval(
        f"return await window.mygo.call('Nodes.GetNode',{json.dumps(video)})"
    )
    viewer_layout = automation.eval(
        """
        const viewer=document.querySelector('.media-viewer');
        const stage=viewer.querySelector('.media-viewer-stage');
        const footer=viewer.querySelector('.viewer-footer');
        const title=footer?.querySelector('.viewer-title');
        const specs=footer?.querySelector('.viewer-specs');
        const actions=[...footer.querySelectorAll('.viewer-actions button')];
        const stageToolsGroup=stage.querySelector('.viewer-stage-tools');
        const stageTools=[...stage.querySelectorAll('.viewer-stage-tools button')];
        const stageRect=stage.getBoundingClientRect();
        const toolsRect=stageToolsGroup?.getBoundingClientRect();
        const selectOf=(element)=>{
          if(!element)return '';
          const style=getComputedStyle(element);
          return style.userSelect||style.webkitUserSelect||
            style.getPropertyValue('user-select');
        };
        return {
          noHeader:!viewer.querySelector('.media-viewer-header'),
          noMeta:!viewer.querySelector('.media-viewer-meta'),
          stageGap:Math.abs(stage.getBoundingClientRect().width-
            viewer.getBoundingClientRect().width),
          title:title?.textContent.trim()??'',
          specs:specs?.textContent??'',
          titleSelect:selectOf(title),
          specsSelect:selectOf(specs),
          actions:actions.map(button=>({
            text:button.textContent.trim(),
            icon:!!button.querySelector('svg'),
          })),
          stageTools:stageTools.map(button=>{
            const b=button.getBoundingClientRect();
            return {
              label:button.getAttribute('aria-label'),
              icon:!!button.querySelector('svg'),
              insetTop:b.top-stageRect.top,
            };
          }),
          stageToolsInsetTop:toolsRect?.top-stageRect.top??null,
          stageToolsInsetRight:toolsRect?stageRect.right-toolsRect.right:null,
        }
        """
    )
    assert viewer_layout["noHeader"], viewer_layout
    assert viewer_layout["noMeta"], viewer_layout
    assert viewer_layout["stageGap"] < 3, viewer_layout
    assert viewer_layout["title"] == metadata["media"]["name"], viewer_layout
    assert (
        f"{metadata['media']['width']}×{metadata['media']['height']}"
        in viewer_layout["specs"]
    ), viewer_layout
    assert "10 fps" in viewer_layout["specs"], viewer_layout
    assert "0:10" in viewer_layout["specs"], viewer_layout
    assert re.search(r"\d+(\.\d+)? (B|KB|MB|GB)", viewer_layout["specs"]), (
        viewer_layout
    )
    assert viewer_layout["titleSelect"] == "text", viewer_layout
    assert viewer_layout["specsSelect"] == "text", viewer_layout
    assert len(viewer_layout["actions"]) == 1, viewer_layout
    assert viewer_layout["actions"][0]["text"] == "", viewer_layout
    assert viewer_layout["actions"][0]["icon"], viewer_layout
    assert [tool["label"] for tool in viewer_layout["stageTools"]] == [
        "另存为",
        "生成信息",
    ], viewer_layout
    assert all(tool["icon"] and tool["insetTop"] < 20 for tool in viewer_layout["stageTools"]), (
        viewer_layout
    )
    assert viewer_layout["stageToolsInsetTop"] < 20, viewer_layout
    assert viewer_layout["stageToolsInsetRight"] < 20, viewer_layout
    assert automation.eval(
        "return !!document.querySelector('[data-testid=viewer-metadata-toggle]')"
        "?.closest('[data-testid=media-viewer-stage]')"
    )
    copied_specs = automation.eval(
        """
        const specs=document.querySelector('.media-viewer .viewer-specs');
        const range=document.createRange();
        range.selectNodeContents(specs);
        const selection=window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString();
        """
    )
    assert "10 fps" in copied_specs, copied_specs
    verify_viewer_volume(
        automation,
        ".media-viewer-video-controls",
        ".media-viewer video",
        f'[data-id="{video}"] video',
        "[data-testid=viewer-video-play]",
        60,
    )
    automation.eval(
        "const player=document.querySelector('.media-viewer video');player.muted=true;return true"
    )
    click(automation, "[data-testid=viewer-video-play]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer video').paused && "
        "document.querySelector('.media-viewer video').currentTime>0",
        "viewer video playback",
    )
    media.click_at(
        automation, "[data-testid=viewer-video-scrubber] [role=slider]", 0.4
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer video').seeking && "
        "Math.abs(document.querySelector('.media-viewer video').currentTime-4)<0.5",
        "viewer video seek",
    )
    click(automation, "[data-testid=viewer-video-play]")
    harness.wait_for(
        automation,
        "return document.querySelector('.media-viewer video').paused",
        "viewer video pause for scene",
    )
    harness.capture_scene(
        automation,
        window,
        "kurobako-scene-08-video-viewer.png",
    )

    automation.eval(
        f"""
        const video=document.querySelector('[data-id="{video}"] video');
        if(!video)throw new Error('missing canvas video');
        window.__offscreenEmptiedCount=0;
        video.addEventListener('emptied',()=>{{
          window.__offscreenEmptiedCount+=1;
        }});
        return true
        """
    )
    automation.eval(
        "document.querySelector('.react-flow__pane').dispatchEvent("
        "new WheelEvent('wheel',{deltaX:10000,deltaY:10000,bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video}\"]').getBoundingClientRect().right<0",
        "video node outside viewport",
    )
    automation.eval(
        "await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame("
        "()=>setTimeout(resolve,250))));return true"
    )
    harness.wait_for(
        automation,
        "return [document.querySelector('.media-viewer video'),"
        f"document.querySelector('[data-id=\"{video}\"] video')]"
        ".every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",
        "viewer retains active stream",
    )
    assert automation.eval("return window.__offscreenEmptiedCount===0")
    export_video = previous.MEDIA_DIR / "export-viewer.mp4"
    previous.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(export_video)}
    )
    click(automation, ".media-viewer [aria-label=另存为]")
    previous.wait_export(export_video, sources[1][1].read_bytes())
    automation.eval(
        "window.__releasedViewerPlayers=["
        "document.querySelector('.media-viewer video'),"
        f"document.querySelector('[data-id=\"{video}\"] video')"
        "];return true"
    )
    viewer_close(automation)
    harness.wait_for(
        automation,
        """const [viewer,node]=window.__releasedViewerPlayers;
        return !viewer.isConnected &&
          !viewer.getAttribute('src') && viewer.readyState===0 && viewer.paused &&
          !node.getAttribute('src') && node.readyState===0 && node.paused""",
        "viewer and offscreen release",
    )
    harness.wait_for(
        automation,
        "return window.__offscreenEmptiedCount>=1",
        "offscreen release empties media",
    )
    assert automation.eval("return window.__offscreenEmptiedCount>=1")
    automation.eval(
        "document.querySelector('.react-flow__pane').dispatchEvent("
        "new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{video}\"] video')?.getAttribute('src'))",
        "canvas viewport restore",
    )
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)
    harness.wait_for(
        automation,
        f"""const r=document.querySelector('[data-id="{audio}"]').getBoundingClientRect();
        return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight""",
        "audio node visible",
    )

    open_config(automation, audio)
    double_click_node(automation, audio)
    wait_viewer(automation)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=viewer-audio-waveform][data-ready=true]')",
        "viewer waveform",
    )
    audio_bar_align = automation.eval(
        """
        const wave=document.querySelector('.media-viewer-waveform').getBoundingClientRect();
        const bar=document.querySelector('.media-viewer-audio-controls').getBoundingClientRect();
        return {
          leftDiff:Math.abs(wave.left-bar.left),
          rightDiff:Math.abs(wave.right-bar.right),
        };
        """
    )
    assert audio_bar_align["leftDiff"] < 2 and audio_bar_align["rightDiff"] < 2, audio_bar_align
    verify_viewer_volume(
        automation,
        ".media-viewer-audio-controls",
        ".media-viewer audio",
        f'[data-id="{audio}"] audio',
        "[data-testid=viewer-audio-play]",
        80,
    )
    click(automation, "[data-testid=viewer-audio-play]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.media-viewer audio').paused && "
        "document.querySelector('.media-viewer audio').currentTime>0",
        "viewer audio playback",
    )
    media.click_at(automation, ".media-viewer-waveform", 0.5)
    harness.wait_for(
        automation,
        "return Math.abs(document.querySelector('.media-viewer audio').currentTime-5)<0.6",
        "viewer audio seek",
    )
    click(automation, "[data-testid=viewer-audio-play]")
    harness.wait_for(
        automation,
        "return document.querySelector('.media-viewer audio').paused",
        "viewer audio pause after seek",
    )
    time.sleep(0.2)
    waveform = automation.eval(
        """
        const root=document.querySelector('[data-testid=viewer-audio-waveform]');
        const shadow=root?.firstElementChild?.shadowRoot;
        const progress=shadow?.querySelector('.progress canvas');
        const wave=shadow?.querySelector('.canvases canvas');
        if(!progress||!wave)return {ready:false};
        const sample=(canvas)=>{
          const data=canvas.getContext('2d')
            .getImageData(0,0,canvas.width,canvas.height).data;
          let bright=0,opaqueBright=0,dark=0;
          for(let index=0;index<data.length;index+=4){
            const r=data[index],g=data[index+1],b=data[index+2],a=data[index+3];
            if(r>=235&&g>=238&&b>=242){
              bright++;
              if(a>=240)opaqueBright++;
            }
            if(r<100&&g<110&&b<125&&a>=240)dark++;
          }
          return {bright,opaqueBright,dark,width:canvas.width,height:canvas.height};
        };
        const wrapper=shadow.querySelector('.progress').getBoundingClientRect();
        const track=shadow.querySelector('.wrapper').getBoundingClientRect();
        return {
          ready:true,
          progress:sample(progress),
          wave:sample(wave),
          ratio:wrapper.width/track.width,
        };
        """
    )
    assert waveform["ready"], waveform
    assert waveform["progress"]["opaqueBright"] > 50, waveform
    assert waveform["wave"]["dark"] > 50, waveform
    assert 0.4 < waveform["ratio"] < 0.65, waveform
    harness.capture_scene(
        automation,
        window,
        "kurobako-scene-06-media-viewer.png",
    )
    export_audio = previous.MEDIA_DIR / "export-viewer.wav"
    previous.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(export_audio)}
    )
    click(automation, ".media-viewer [aria-label=另存为]")
    previous.wait_export(export_audio, sources[2][1].read_bytes())
    capture = automation.call("capture", {"window": window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture["png"]))
    press_escape(automation, "[aria-label=媒体查看器]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[aria-label=媒体查看器]')",
        "viewer escape close",
    )

    open_config(automation, image)
    assert automation.eval(
        "return document.querySelector('[aria-label=节点类型]').disabled===false"
    )
    click(automation, "[aria-label=节点类型]")
    harness.wait_for(
        automation,
        "return [...document.querySelectorAll('[role=option]')]"
        ".map(option=>option.textContent.trim()).join('|')==='图片'",
        "locked node type options",
    )
    press_escape(automation, "[aria-label=节点类型]")
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'[aria-label=节点类型]').getAttribute('aria-expanded')==='false' && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "locked node type popup close",
    )
    double_click_node(automation, image)
    wait_viewer(automation)
    harness.wait_for(
        automation,
        "return document.querySelector('.media-viewer img').naturalWidth===7",
        "full image",
    )
    export_image = previous.MEDIA_DIR / "export-viewer.png"
    previous.install_native_responses(
        automation, {"MediaFiles.ChooseExportPath": str(export_image)}
    )
    click(automation, ".media-viewer [aria-label=另存为]")
    previous.wait_export(export_image, sources[0][1].read_bytes())
    viewer_close(automation)
    previous.node_context(automation, image, "node-context-preview")
    wait_viewer(automation)
    viewer_close(automation)

    open_config(automation, image)
    open_library(automation)
    assert automation.eval(
        "return document.querySelector('[data-testid=library-tab-project]')?.hasAttribute('data-active')"
    )
    library_assets(automation)
    filter_labels = automation.eval(
        "return [...document.querySelectorAll('.library-kind-filters button')]"
        ".map(button=>button.textContent.trim())"
    )
    assert filter_labels == ["全部", "视频", "图片", "音频"], filter_labels
    harness.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(library_asset_card(automation, image_asset))})",
        "scene library assets",
    )
    library_geometry = automation.eval(
        """
        const modal=document.querySelector(
          '[data-testid=library-modal]'
        ).getBoundingClientRect();
        const header=document.querySelector(
          '.library-modal-header'
        );
        const tabs=header?.querySelector('[role=tablist]');
        const close=header?.querySelector('[aria-label=关闭资源库]');
        const title=header?.querySelector('h2');
        const backdrop=document.querySelector('.ui-dialog-backdrop');
        const backdropStyle=backdrop?getComputedStyle(backdrop):null;
        return {
          width:modal.width,
          height:modal.height,
          left:modal.left,
          top:modal.top,
          viewportWidth:innerWidth,
          viewportHeight:innerHeight,
          headerHasTabs:Boolean(tabs),
          headerHasClose:Boolean(close),
          titleHidden:Boolean(title) && title.getBoundingClientRect().width <= 1,
          backdrop:{
            standardSupport:CSS.supports('backdrop-filter','blur(8px)'),
            prefixedSupport:CSS.supports(
              '-webkit-backdrop-filter','blur(8px)'
            ),
            standard:backdropStyle?.backdropFilter??'',
            prefixed:backdropStyle?.getPropertyValue(
              '-webkit-backdrop-filter'
            )??'',
          },
        };
        """
    )
    assert abs(library_geometry["width"] - 860) < 1, library_geometry
    assert abs(library_geometry["height"] - 560) < 1, library_geometry
    assert abs(
        library_geometry["left"]
        - (library_geometry["viewportWidth"] - library_geometry["width"]) / 2
    ) < 1, library_geometry
    assert abs(
        library_geometry["top"]
        - (library_geometry["viewportHeight"] - library_geometry["height"]) / 2
    ) < 1, library_geometry
    assert library_geometry["headerHasTabs"], library_geometry
    assert library_geometry["headerHasClose"], library_geometry
    assert library_geometry["titleHidden"], library_geometry
    print(f"backdrop: {json.dumps(library_geometry['backdrop'])}")
    harness.capture_scene(
        automation,
        window,
        "kurobako-scene-07-library-modal.png",
    )
    assert_layer_keys_isolated(
        automation,
        project,
        "[data-testid=library-filter-image]",
        "library key isolation",
    )
    nodes_before_cancel = set(previous.node_ids(automation))
    cancel_point = automation.eval(
        "const rect=document.querySelector('.react-flow__pane').getBoundingClientRect();"
        "return [rect.left+rect.width*0.7,rect.top+rect.height*0.6]"
    )
    begin_library_drag(automation, image_asset, cancel_point)
    automation.eval(
        """
        const base={bubbles:true,cancelable:true,pointerId:23,pointerType:'mouse',isPrimary:true};
        window.dispatchEvent(new PointerEvent('pointercancel',{...base,buttons:0}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !document.body.classList.contains('library-dragging') && "
        "!document.querySelector('.library-drag-ghost') && "
        "!!document.querySelector('[data-testid=library-modal]')",
        "library pointer cancel",
    )
    begin_library_drag(automation, image_asset, cancel_point)
    press_escape(automation, "[data-testid=library-modal]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]') && "
        "!document.body.classList.contains('library-dragging') && "
        "!document.querySelector('.library-drag-ghost')",
        "library drag escape cancel",
    )
    automation.eval(
        f"""
        const [releaseX,releaseY]={json.dumps(cancel_point)};
        const base={{bubbles:true,cancelable:true,pointerId:23,pointerType:'mouse',isPrimary:true}};
        window.dispatchEvent(new PointerEvent('pointerup',{{
          ...base,button:0,buttons:0,clientX:releaseX,clientY:releaseY,
        }}));
        return true
        """
    )
    time.sleep(0.2)
    assert set(previous.node_ids(automation)) == nodes_before_cancel
    open_library(automation)
    library_assets(automation)
    click(automation, "[data-testid=library-filter-image]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(library_asset_card(automation, image_asset))})",
        "filtered image assets",
    )
    click(
        automation,
        f"{library_asset_card(automation, image_asset)} .library-asset-preview",
    )
    wait_viewer(automation)
    viewer_close(automation)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=library-modal]')",
        "library remains after preview button",
    )
    automation.eval(
        f"""
        const card=document.querySelector(
          {json.dumps(library_asset_card(automation, image_asset))}
        );
        card.focus();
        card.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Enter',code:'Enter',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_viewer(automation)
    viewer_close(automation)
    automation.eval(
        f"""
        const card=document.querySelector(
          {json.dumps(library_asset_card(automation, image_asset))}
        );
        card.focus();
        card.dispatchEvent(new KeyboardEvent('keydown',{{
          key:' ',code:'Space',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_viewer(automation)
    viewer_close(automation)
    double_click_selector(automation, library_asset_card(automation, image_asset))
    wait_viewer(automation)
    assert automation.eval(
        "return !!document.querySelector('[data-testid=library-modal]')"
    )
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    )
    press_escape(automation, "[aria-label=媒体查看器]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[aria-label=媒体查看器]') && "
        "!!document.querySelector('[data-testid=library-modal]') && "
        "!document.querySelector('[data-testid=node-configuration-dock]')",
        "viewer layer close",
    )
    press_escape(automation, "[data-testid=library-modal]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library escape close",
    )

    open_library(automation)
    library_assets(automation)
    occupied_asset_delete = f"{library_asset_card(automation, image_asset)} .library-asset-delete"
    harness.wait_for(
        automation,
        f"return document.querySelector({json.dumps(occupied_asset_delete)})?.disabled===false",
        "occupied image asset delete control",
    )
    click(automation, occupied_asset_delete)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=asset-usage-dialog]')",
        "asset usage dialog",
    )
    assert automation.eval(
        f"return !!document.querySelector('[data-testid=asset-usage-{image}]')"
    )
    image_node_name = node_record(automation, image)["name"]
    harness.wait_for(
        automation,
        f"""
        const row=document.querySelector('[data-testid=asset-usage-{image}]');
        const thumb=row?.querySelector('.asset-usage-thumbnail img');
        const label=row?.getAttribute('aria-label')??'';
        return row?.tagName==='BUTTON' &&
          row.textContent.includes({json.dumps(image_node_name)}) &&
          row.textContent.includes('当前节点内容 · 图片节点') &&
          !row.textContent.includes('画布位置') &&
          row.title==='定位到画布节点' &&
          label.includes({json.dumps(image_node_name)}) &&
          Boolean(thumb?.getAttribute('src')) &&
          Boolean(row.querySelector('.asset-usage-locate-icon'));
        """,
        "tier-1 usage row identity and locate target",
    )
    assert_layer_keys_isolated(
        automation,
        project,
        "[data-testid=asset-usage-dialog] button",
        "asset usage key isolation",
    )
    press_escape(automation, "[data-testid=asset-usage-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=asset-usage-dialog]') && "
        "!!document.querySelector('[data-testid=library-modal]')",
        "usage layer close",
    )
    click(automation, occupied_asset_delete)
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=asset-usage-dialog]')",
        "asset usage reopened for locate",
    )
    click(automation, f"[data-testid=asset-usage-{image}]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=asset-usage-dialog]') && "
        "!document.querySelector('[data-testid=library-modal]') && "
        f"document.querySelector('[data-id=\"{image}\"]')?.classList.contains('selected')",
        "usage row closes both layers and selects node",
    )
    harness.wait_for(
        automation,
        f"return document.activeElement===document.querySelector("
        f"'[data-id=\"{image}\"] .node-main-card')",
        "usage row node DOM focus",
    )
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{image}"]');
        const canvas=document.querySelector('.ticket-canvas');
        if(!node||!canvas)return false;
        const n=node.getBoundingClientRect();
        const c=canvas.getBoundingClientRect();
        return Math.abs((n.left+n.width/2)-(c.left+c.width/2))<3 &&
          Math.abs((n.top+n.height/2)-(c.top+c.height/2))<3
        """,
        "usage row camera focus",
    )

    replacement_path = previous.samples()["replacement"][0]
    import_node_media(automation, image, replacement_path)
    replacement_asset = node_record(automation, image)["current_asset_id"]
    assert replacement_asset != image_asset
    open_library(automation)
    library_assets(automation)
    click(automation, "[data-testid=library-filter-image]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector({json.dumps(library_asset_card(automation, image_asset))})",
        "unused image asset",
    )
    click(
        automation,
        f"{library_asset_card(automation, image_asset)} .library-asset-delete",
    )
    harness.wait_for(
        automation,
        f"return !document.querySelector({json.dumps(library_asset_card(automation, image_asset))})",
        "unused asset delete",
    )
    press_escape(automation, "[data-testid=library-modal]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library close",
    )

    empty_image = add_node(automation, "image")
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    assert automation.eval(
        f"""const r=document.querySelector('[data-id="{empty_image}"]').getBoundingClientRect();
        return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight"""
    )
    empty_point = node_point(automation, empty_image, 0.5, 0.5)
    open_library(automation)
    library_assets(automation)
    assert automation.eval(
        f"""
        const [x,y]={json.dumps(empty_point)};
        const containsPoint=element=>{{
          const r=element.getBoundingClientRect();
          return x>=r.left&&x<=r.right&&y>=r.top&&y<=r.bottom;
        }};
        return containsPoint(document.querySelector('.library-modal')) &&
          containsPoint(document.querySelector('[data-id="{empty_image}"]'));
        """
    ), empty_point
    drag_library_asset(automation, replacement_asset, empty_point)
    harness.wait_for(
        automation,
        "return !document.querySelector('.library-drag-ghost')",
        "library drag cleanup inside modal",
    )
    assert not node_record(automation, empty_image).get("current_asset_id")
    assert automation.eval("return !!document.querySelector('.library-modal')")
    press_escape(automation, "[data-testid=library-modal]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.library-modal')",
        "library close before moving the empty node",
    )
    outside_y = automation.eval("return innerHeight - 80")
    canvas.drag_node(automation, empty_image, 0, outside_y - empty_point[1])
    empty_point = node_point(automation, empty_image, 0.5, 0.5)
    open_library(automation)
    library_assets(automation)
    drag_library_asset(automation, replacement_asset, empty_point)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(empty_image)})).current_asset_id==={json.dumps(replacement_asset)}",
        "library drop into empty node",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library close after node drop",
    )

    overlap_bottom = add_node(automation, "video")
    overlap_top = add_node(automation, "video")
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    bottom_point = node_point(automation, overlap_bottom, 0.5, 0.5)
    canvas.drag_node(automation, overlap_bottom, 0, outside_y - bottom_point[1])
    bottom_point = node_point(automation, overlap_bottom, 0.5, 0.5)
    top_point = node_point(automation, overlap_top, 0.5, 0.5)
    canvas.drag_node(
        automation,
        overlap_top,
        bottom_point[0] - top_point[0],
        bottom_point[1] - top_point[1],
    )
    harness.wait_for(
        automation,
        f"""const bottom=document.querySelector('[data-id="{overlap_bottom}"]').getBoundingClientRect();
        const top=document.querySelector('[data-id="{overlap_top}"]').getBoundingClientRect();
        const x=bottom.left+bottom.width/2,y=bottom.top+bottom.height/2;
        return top.left<=x&&x<=top.right&&top.top<=y&&y<=top.bottom&&
          document.elementsFromPoint(x,y).some(element=>
            Boolean(element.closest('[data-id="{overlap_top}"]')))""",
        "overlapping nodes",
    )
    assert canvas.z_index(automation, overlap_top) > canvas.z_index(
        automation, overlap_bottom
    )
    open_library(automation)
    library_assets(automation)
    drag_library_asset(automation, video_asset, bottom_point)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(overlap_top)})).current_asset_id==={json.dumps(video_asset)}",
        "top overlapping node drop",
    )
    assert not node_record(automation, overlap_bottom).get("current_asset_id")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library close after overlap drop",
    )

    before_drop = set(previous.node_ids(automation))
    pane_point = automation.eval(
        "const r=document.querySelector('.react-flow__pane').getBoundingClientRect();"
        "return [r.left+r.width*0.08,r.top+r.height*0.82]"
    )
    open_library(automation)
    library_assets(automation)
    drag_library_asset(automation, video_asset, pane_point)
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={len(before_drop) + 1}",
        "library drop creates canvas node",
    )
    created = next(
        value for value in previous.node_ids(automation) if value not in before_drop
    )
    created_record = node_record(automation, created)
    assert created_record["type"] == "video"
    assert created_record["current_asset_id"] == video_asset

    automation.eval("await window.kurobakoFlushPending();return true")
    snapshot = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    automation.menu("文件", "退出 Kurobako")
    return project, "Slice 1 集成回归", snapshot


def restart(automation, project, _name, snapshot):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length>="
        f"{len(snapshot['nodes'])} && "
        "[...document.querySelectorAll('.react-flow__node video,.react-flow__node audio')]"
        ".every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",
        "restored media",
    )
    actual = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    for canvas in (actual, snapshot):
        canvas["project"].pop("cover_media_url", None)
        for record in canvas["nodes"]:
            if record["node"].get("media"):
                record["node"]["media"].pop("media_url", None)
            for reference in record["node"].get("node_references", []):
                if reference.get("media"):
                    reference["media"].pop("media_url", None)
    assert actual == snapshot, (actual, snapshot)
    automation.menu("文件", "退出 Kurobako")


def verify_short_viewer_long_audio(app, headed):
    with harness.short_temp_dir("kb-short-") as temp:
        temp_path = Path(temp)
        long_name = (
            "long-audio-recording-2026-session-master-track-01-stereo-"
            "uncompressed-reference-take-" + ("x" * 72) + ".wav"
        )
        long_audio = temp_path / long_name
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=8000",
                "-t",
                "4",
                "-ac",
                "1",
                "-c",
                "pcm_s16le",
                str(long_audio),
            ],
            check=True,
        )
        socket_path = str(temp_path / "automation.sock")
        config_home = temp_path / "config"
        config_home.mkdir()
        data_home = temp_path / "data"
        data_home.mkdir()
        env = os.environ.copy()
        env.update(
            {
                "MYGO_AUTOMATION": socket_path,
                "XDG_CONFIG_HOME": str(config_home),
                "XDG_DATA_HOME": str(data_home),
                "KUROBAKO_LOOPBACK_ONLY": "1",
            }
        )

        def run_short(automation, _window, _pid):
            harness.create_project(automation, "Short Viewer")
            audio_node = add_node(automation, "audio")
            import_node_media(automation, audio_node, long_audio)
            double_click_node(automation, audio_node)
            wait_viewer(automation)
            harness.wait_for(
                automation,
                "return !!document.querySelector('[data-testid=viewer-audio-waveform][data-ready=true]')",
                "short window viewer waveform",
            )
            media.hit_click(automation, "[data-testid=viewer-audio-play]")
            harness.wait_for(
                automation,
                "const audio=document.querySelector('.media-viewer audio');"
                "return audio && !audio.paused && audio.currentTime>0",
                "short window viewer audio playing",
            )
            media.hit_click(automation, "[data-testid=viewer-volume-mute]")
            harness.wait_for(
                automation,
                "const pop=document.querySelector('[data-testid=viewer-volume-popover]');"
                "return pop && parseFloat(getComputedStyle(pop).opacity)>0.99",
                "short window vertical volume popover open",
            )
            bounds = automation.eval(
                """
                const viewer=document.querySelector('.ui-dialog.media-viewer').getBoundingClientRect();
                const stage=document.querySelector('.media-viewer-stage').getBoundingClientRect();
                const footer=document.querySelector('.viewer-footer').getBoundingClientRect();
                const title=document.querySelector('.viewer-title')?.textContent.trim()??'';
                const pop=document.querySelector('[data-testid=viewer-volume-popover]').getBoundingClientRect();
                const audio=document.querySelector('.media-viewer audio');
                return {
                  innerWidth,
                  innerHeight,
                  title,
                  paused:audio?.paused,
                  popTop:pop.top,
                  stageTop:stage.top,
                  popBottom:pop.bottom,
                  stageBottom:stage.bottom,
                  viewerTop:viewer.top,
                  viewerBottom:viewer.bottom,
                  footerBottom:footer.bottom,
                  inViewport:pop.left>=0&&pop.right<=innerWidth&&pop.top>=0&&pop.bottom<=innerHeight,
                };
                """
            )
            if not headed:
                assert bounds["innerWidth"] == 860 and bounds["innerHeight"] == 560, bounds
            assert bounds["title"].startswith("long-audio-recording-2026"), bounds
            assert bounds["paused"] is False, bounds
            assert bounds["popTop"] >= bounds["stageTop"], bounds
            assert bounds["popBottom"] <= bounds["stageBottom"], bounds
            assert bounds["popTop"] >= bounds["viewerTop"], bounds
            assert bounds["popBottom"] <= bounds["viewerBottom"], bounds
            assert bounds["footerBottom"] <= bounds["viewerBottom"] + 0.5, bounds
            assert bounds["inViewport"], bounds
            press_escape(automation, ".media-viewer")
            harness.wait_for(
                automation,
                "return !document.querySelector('.media-viewer')",
                "short viewer close",
            )
            configuration.ensure_minimax_provider(automation)
            long_provider_name = (
                "超长文本服务商名称用于窄视口配置底栏宽度验收"
            )
            long_model_id = (
                "text-model-with-an-extremely-long-identifier-"
                + ("segment-" * 7)
            )
            provider = configuration.create_provider_ui(
                automation,
                long_provider_name,
                track="text",
                protocol="openai_chat",
                base_url="http://127.0.0.1:9",
                api_key="short-viewport-key",
                manual_models=[long_model_id],
            )
            configuration.close_provider_manager(automation)
            text_node = add_node(automation, "text")
            open_config(automation, text_node)
            configuration.choose_model(
                automation,
                provider["id"],
                long_model_id,
            )
            configuration.wait_configuration_idle(automation)
            metrics = configuration.measure_footer_width(automation)
            if not headed:
                assert metrics["viewportWidth"] == 860, metrics
                assert metrics["viewportHeight"] == 560, metrics
            assert metrics["modelNameWidth"] >= 40, metrics
            assert metrics["providerWidth"] >= 40, metrics
            assert (
                metrics["footerScrollHeight"]
                <= metrics["footerClientHeight"] + 1
            ), metrics
            close_config(automation)
            automation.eval("await window.kurobakoFlushPending();return true")
            automation.menu("文件", "退出 Kurobako")

        with harness.isolated_session_bus(temp_path, env):
            with harness.status_notifier_watcher(temp_path, env):
                with harness.isolated_display(temp_path, env, headed):
                    env["KUROBAKO_E2E_CONTENT_SIZE"] = "860x560"
                    harness.launch_and_run(
                        Path(app),
                        env,
                        socket_path,
                        temp_path / "short-viewer.log",
                        run_short,
                    )


def run_children(app, headed):
    verify_short_viewer_long_audio(app, headed)
    env = os.environ.copy()
    for ticket in ("02", "03", "04", "05", "06"):
        command = [
            sys.executable,
            str(Path(__file__).with_name(f"e2e-ticket{ticket}.py")),
            str(app),
        ]
        if headed:
            command.append("--headed")
        subprocess.run(command, check=True, env=env)

if __name__ == "__main__":
    raise SystemExit(harness.main("ticket07", flow, restart, after_run=run_children))
