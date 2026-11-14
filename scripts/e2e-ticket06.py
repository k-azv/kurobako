#!/usr/bin/env python3
import base64
import importlib.util
import json
import re
import subprocess
import time
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "ticket04", Path(__file__).with_name("e2e-ticket04.py")
)
previous = importlib.util.module_from_spec(spec)
spec.loader.exec_module(previous)
harness = previous.harness

spec = importlib.util.spec_from_file_location(
    "ticket03", Path(__file__).with_name("e2e-ticket03.py")
)
references = importlib.util.module_from_spec(spec)
spec.loader.exec_module(references)


def click(automation, selector):
    previous.click(automation, selector)


def node_ids(automation):
    return previous.node_ids(automation)


def canvas_nodes(automation, project):
    return automation.eval(
        f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).nodes"
    )


def node_by_type(automation, project, kind):
    for record in canvas_nodes(automation, project):
        if record["node"]["type"] == kind:
            return record["node"]["id"]
    raise AssertionError(f"missing {kind} node")


def get_node(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})"
    )


def get_draft(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(node_id)})"
    )


def wait_draft(automation, node_id, condition, label):
    expression = condition("value")
    harness.wait_for(
        automation,
        f"return (async()=>{{const value=await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(node_id)});return {expression};}})()",
        label,
    )


def add_node(automation, kind):
    before = set(node_ids(automation))
    click(automation, "[data-testid=toolbar-add]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=add-{kind}]')",
        "create menu",
    )
    click(automation, f"[data-testid=add-{kind}]")
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={len(before) + 1}",
        f"{kind} node creation",
    )
    return next(value for value in node_ids(automation) if value not in before)


def add_node_at(automation, kind, client_x, client_y):
    before = set(node_ids(automation))
    automation.eval(
        f"""
        const pane=document.querySelector('.react-flow__pane');
        pane.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,clientX:{client_x},clientY:{client_y},
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=context-add-{kind}]')",
        "scene create menu",
    )
    click(automation, f"[data-testid=context-add-{kind}]")
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==="
        f"{len(before) + 1}",
        "scene node creation",
    )
    return next(value for value in node_ids(automation) if value not in before)


def import_node_media(automation, node_id, path):
    record = get_node(automation, node_id)
    previous_asset = record["current_asset_id"]
    menu = "node-context-replace" if previous_asset else "node-context-import"
    previous.install_native_responses(
        automation,
        {
            "MediaFiles.ChooseImage": str(path),
            "MediaFiles.ChooseMedia": str(path),
        },
    )
    previous.node_context(automation, node_id, menu)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).current_asset_id!=={json.dumps(previous_asset)}",
        "node media import",
    )
    return get_node(automation, node_id)["current_asset_id"]


def open_config(automation, node_id, click_fraction=(0.5, 0.5)):
    ready = automation.eval(
        f"""const node=document.querySelector('[data-id="{node_id}"] .node-main-card');
        if(!node)return false;
        const r=node.getBoundingClientRect();
        const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        return r.width>80 && Boolean(hit?.closest('[data-id="{node_id}"] .node-main-card'))"""
    )
    if not ready:
        click(automation, "[data-testid=zoom-fit]")
        time.sleep(0.35)
    harness.wait_for(
        automation,
        f"""const node=document.querySelector('[data-id="{node_id}"] .node-main-card');
        if(!node)return false;
        const r=node.getBoundingClientRect();
        const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        return r.width>80 && hit && Boolean(hit.closest('[data-id="{node_id}"] .node-main-card'))""",
        "configuration node ready",
    )
    selector = f'[data-id="{node_id}"] .node-main-card'
    fraction_x, fraction_y = click_fraction
    automation.eval(
        f"""
        const card=document.querySelector({json.dumps(selector)});
        if(!card)throw new Error('missing configuration node');
        const bounds=card.getBoundingClientRect();
        const x=bounds.left+bounds.width*{fraction_x};
        const y=bounds.top+bounds.height*{fraction_y};
        const target=document.elementFromPoint(x,y);
        if(!target||!target.closest({json.dumps(selector)}))throw new Error('configuration node obscured');
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y,detail:1}};
        target.dispatchEvent(new PointerEvent('pointerdown',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
        target.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1}}));
        target.dispatchEvent(new PointerEvent('pointerup',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true}}));
        target.dispatchEvent(new MouseEvent('mouseup',base));
        target.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==={json.dumps(node_id)}",
        "configuration dock",
    )
    time.sleep(0.32)


def close_config(automation):
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]')?.dispatchEvent("
        "new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration close",
    )


def set_prompt(automation, value):
    automation.eval(
        f"""
        const input=document.querySelector('.node-configuration textarea[aria-label=提示词]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,{json.dumps(value)});
        input.dispatchEvent(new Event('input',{{bubbles:true}}));
        return true
        """
    )


def click_text(automation, selector, text):
    automation.eval(
        f"""
        const element=[...document.querySelectorAll({json.dumps(selector)})]
          .find(value=>value.textContent.trim()==={json.dumps(text)});
        if(!element)throw new Error('missing text '+{json.dumps(text)});
        element.click();
        return true
        """
    )


def select_option(automation, trigger, label):
    click(automation, trigger)
    harness.wait_for(
        automation,
        f"return [...document.querySelectorAll('[role=option]')].some(value=>value.textContent.trim()==={json.dumps(label)})",
        f"option {label}",
    )
    click_text(automation, "[role=option]", label)
    time.sleep(0.25)


def open_reference_picker(automation):
    click(automation, "[aria-label=添加参考素材]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=reference-picker-dialog]')",
        "reference picker",
    )


def choose_picker_asset(automation, asset_id):
    click(automation, f"[data-testid=reference-asset-{asset_id}]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]')",
        "reference picker close",
    )


def press_escape(automation, selector):
    automation.eval(
        f"""
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing escape target '+{json.dumps(selector)});
        target.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Escape',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def drag_slot(automation, source, target):
    automation.eval(
        f"""
        const source=document.querySelector('[data-testid=reference-slot-{source}]');
        const target=document.querySelector('[data-testid=reference-slot-{target}]');
        if(!source||!target)throw new Error('missing slots');
        const s=source.getBoundingClientRect(),t=target.getBoundingClientRect();
        const sx=s.left+s.width/2,sy=s.top+s.height/2,tx=t.left+t.width/2,ty=t.top+t.height/2;
        const base={{bubbles:true,cancelable:true,pointerId:19,pointerType:'mouse',isPrimary:true}};
        source.dispatchEvent(new PointerEvent('pointerdown',{{...base,button:0,buttons:1,clientX:sx,clientY:sy}}));
        for(let step=1;step<=4;step++){{
          document.dispatchEvent(new PointerEvent('pointermove',{{
            ...base,buttons:1,
            clientX:sx+(tx-sx)*step/4,
            clientY:sy+(ty-sy)*step/4,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        window.__slotOverlay=!!document.querySelector('.reference-slot-drag-overlay');
        document.dispatchEvent(new PointerEvent('pointerup',{{
          ...base,button:0,buttons:0,clientX:tx,clientY:ty,
        }}));
        return true
        """
    )
    assert automation.eval("return window.__slotOverlay===true")


def keyboard_reorder_slot(automation, slot):
    automation.eval(
        f"""
        const item=document.querySelector('[data-testid=reference-slot-{slot}]');
        if(!item)throw new Error('missing slot keyboard target');
        item.focus();
        const press=async(code)=>{{
          item.dispatchEvent(new KeyboardEvent('keydown',{{
            code,key:code,bubbles:true,cancelable:true,
          }}));
          await new Promise(resolve=>setTimeout(resolve,40));
        }};
        await press('Space');
        await press('ArrowRight');
        await press('Space');
        return true
        """
    )


def assert_configuration_shell(automation):
    shell = automation.eval(
        """
        const dock=document.querySelector('[data-testid=node-configuration-dock]');
        return {
          text:dock?.textContent ?? '',
          close:!!dock?.querySelector('[aria-label=关闭生成配置]'),
        }
        """
    )
    assert "已保存" not in shell["text"], shell
    assert "正在保存" not in shell["text"], shell
    assert shell["close"] is False, shell


def assert_quota(automation, labels):
    chips = automation.eval(
        """
        return [...document.querySelectorAll(
          '.configuration-quota .quota-chip'
        )].map(chip=>({
          label:chip.getAttribute('aria-label')??'',
          svg:!!chip.querySelector('svg'),
          text:chip.textContent.trim(),
          numericSpans:[...chip.querySelectorAll('span')].length,
        }))
        """
    )
    assert len(chips) == len(labels), chips
    for chip, label in zip(chips, labels):
        assert chip["svg"], chip
        assert label in chip["label"], chip
        assert re.fullmatch(r"\d+/\d+", chip["text"]), chip
        assert chip["numericSpans"] == 1, chip


def independent_assets(draft):
    return [
        slot["asset_id"]
        for slot in draft["references"]
        if slot["kind"] == "independent_asset"
    ]


def flow(automation, window, _pid, screenshot):
    project = harness.create_project(automation, "Ticket 06")

    image = add_node(automation, "image")
    video = add_node(automation, "video")
    text = add_node(automation, "text")
    paths = previous.samples()
    original = str(paths["primary"][0])
    replacement = str(paths["replacement"][0])
    scene_video_path = previous.MEDIA_DIR / "scene-config.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x355f6b:size=160x90:rate=24",
            "-t",
            "2",
            "-c:v",
            "libx264",
            str(scene_video_path),
        ],
        check=True,
    )
    source_asset = import_node_media(automation, image, original)

    references.connect(automation, image, video)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1",
        "node reference edge",
    )

    open_config(automation, video)
    geometry = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{video}"]').getBoundingClientRect();
        const dock=document.querySelector('[data-testid=node-configuration-dock]').getBoundingClientRect();
        const canvas=document.querySelector('.flow-canvas').getBoundingClientRect();
        return {{
          width:dock.width,topGap:dock.top-node.bottom,
          bottomGap:node.top-dock.bottom,
          centerGap:Math.abs((dock.left+dock.width/2)-(node.left+node.width/2)),
          canvasWidth:canvas.width,
        }}
        """
    )
    assert abs(geometry["width"] - 556) < 1, geometry
    assert (
        abs(geometry["topGap"] - 12) < 1.5
        or abs(geometry["bottomGap"] - 12) < 1.5
    ), geometry
    assert geometry["centerGap"] < 1.5, geometry
    assert_configuration_shell(automation)
    assert automation.eval(
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===0"
    )
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='omni-reference'",
        "omni reference mode",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===3",
        "omni quota chips",
    )
    assert_quota(automation, ["图片参考", "视频参考", "音频参考"])
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='text-to-video'",
        "text video mode",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===0",
        "quota hidden without media limits",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-slot-asset]')?.dataset.slotAsset==="
        + json.dumps(source_asset),
        "linked reference slot",
    )

    open_reference_picker(automation)
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=reference-picker-dialog]')"
        ".textContent.includes('当前输入模式不支持媒体参考')",
        "empty reference mode",
    )
    assert automation.eval(
        "return document.querySelectorAll('[data-testid^=reference-asset-]').length===0"
    )
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "empty reference close layer",
    )

    references.connect(automation, text, video)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===2 && "
        "!!document.querySelector('[aria-label=断开文本引用]')",
        "text reference pill",
    )
    automation.eval(
        f"await window.mygo.call('Nodes.UpdateTextNodeBody',{json.dumps(text)},'来源文本实时刷新');"
        "return true"
    )
    harness.wait_for(
        automation,
        "return [...document.querySelectorAll('.configuration-text-pill span')]"
        ".some(element=>element.textContent.includes('来源文本实时刷新'))",
        "source node resource refresh",
    )
    click(automation, "[aria-label=断开文本引用]")
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].every("
        "slot=>slot['kind']!='node_reference'||slot['source_node_id']!="
        + json.dumps(text)
        + ")",
        "text reference removal",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1 && "
        "!document.querySelector('[aria-label=断开文本引用]')",
        "text reference edge removal",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].some("
        "slot=>slot['kind']=='node_reference'&&slot['source_node_id']=="
        + json.dumps(text)
        + ")",
        "text reference undo",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===2 && "
        "!!document.querySelector('[aria-label=断开文本引用]')",
        "text reference edge undo",
    )
    click(automation, "[aria-label=断开文本引用]")
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===1",
        "text reference cleanup",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1",
        "text reference cleanup edge",
    )

    set_prompt(automation, "视频提示词")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='视频提示词'",
        "prompt save",
    )
    automation.eval(
        "window.__sameDock=document.querySelector('[data-testid=node-configuration-dock]');return true"
    )
    references.real_click(automation, f'[data-id="{video}"] .node-main-card')
    time.sleep(0.36)
    assert automation.eval(
        "return document.querySelector('[data-testid=node-configuration-dock]')===window.__sameDock"
    )
    assert get_draft(automation, video)["prompt"] == "视频提示词"

    open_reference_picker(automation)
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "reference picker escape layer",
    )
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{video}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-context-menu]')",
        "node context menu",
    )
    automation.eval(
        "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-context-menu]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "context menu escape layer",
    )

    click(automation, "[aria-label='移除参考素材 1']")
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===0",
        "reference removal",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===0",
        "edge removal",
    )
    references.connect(automation, image, video)
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===1",
        "reference reconnect",
    )

    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='omni-reference'",
        "omni input mode",
    )

    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-canvas]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
        "canvas source assets",
    )
    assert not automation.eval(
        "return document.querySelector('[data-testid=reference-picker-dialog]').textContent.includes('文本节点')"
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].filter(slot=>slot['kind']=='independent_asset').length===1",
        "canvas independent asset",
    )

    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
        "project assets",
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===3",
        "project independent asset",
    )

    previous.install_native_responses(automation, {"MediaFiles.ChooseMedia": replacement})
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-local]")
    click(automation, ".reference-local-upload")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]')",
        "local reference close",
    )
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.length===4",
        "local independent asset",
    )
    replacement_asset = get_draft(automation, video)["references"][3]["asset_id"]

    automation.eval(
        previous.file_event_script(
            "dropped-reference.png", 5, 2, ".configuration-slots"
        )
    )
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.length===5",
        "dropped reference",
    )
    before_order = [
        slot["asset_id"] for slot in get_draft(automation, video)["references"]
    ]
    assert len(set(before_order)) >= 3, before_order
    drag_slot(automation, 1, 5)
    expected_order = before_order[1:] + [before_order[0]]
    harness.wait_for(
        automation,
        "return JSON.stringify((await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.map(slot=>slot.asset_id))==="
        + json.dumps(
            json.dumps(expected_order, separators=(",", ":"))
        ),
        "slot reorder",
    )
    pointer_order = [
        slot["asset_id"] for slot in get_draft(automation, video)["references"]
    ]

    keyboard_reorder_slot(automation, 1)
    harness.wait_for(
        automation,
        "return JSON.stringify((await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.map(slot=>slot.asset_id))!=="
        + json.dumps(json.dumps(pointer_order, separators=(",", ":"))),
        "keyboard slot reorder",
    )
    keyboard_order = [
        slot["asset_id"] for slot in get_draft(automation, video)["references"]
    ]
    assert keyboard_order != pointer_order, keyboard_order
    assert sorted(keyboard_order) == sorted(pointer_order), (
        keyboard_order,
        pointer_order,
    )
    close_config(automation)

    quota_video = add_node_at(automation, "video", 300, 520)
    open_config(automation, quota_video)
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['input_mode']=='first-frame'",
        "quota first frame mode",
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-local]")
    harness.wait_for(
        automation,
        "return document.querySelector('.reference-local-upload small')"
        "?.textContent.trim()==='支持图片'",
        "quota local support hint",
    )
    assets_before_incompatible = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    automation.eval(
        """
        const target=document.querySelector('.configuration-slots');
        const file=new File([new Uint8Array([0,1,2,3])],'incompatible.wav',{type:'audio/wav'});
        const data={types:['Files'],files:[file],dropEffect:'copy'};
        const event=new Event('drop',{bubbles:true,cancelable:true});
        Object.defineProperty(event,'dataTransfer',{value:data});
        target.dispatchEvent(event);
        return true
        """
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('当前输入模式不接受该媒体类型')",
        "incompatible reference rejection",
    )
    assets_after_incompatible = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    assert assets_after_incompatible == assets_before_incompatible
    click(automation, "[data-testid=reference-tab-canvas]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
        "quota source asset",
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['references'].length==1",
        "quota first reference",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[aria-label=\\'图片参考 1/1\\']')",
        "quota first reference full",
    )
    click(automation, "[aria-label=添加参考素材]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "document.querySelector('.configuration-feedback')"
        ".textContent.includes('该输入模式最多支持 1 个图片参考')",
        "quota blocks reference picker",
    )
    assets_before_quota_drop = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    automation.eval(
        previous.file_event_script(
            "quota-second.png", 5, 2, ".configuration-slots"
        )
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('该输入模式最多支持 1 个图片参考')",
        "quota blocks local drop",
    )
    assert len(get_draft(automation, quota_video)["references"]) == 1
    assets_after_quota_drop = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    assert assets_after_quota_drop == assets_before_quota_drop

    click_text(automation, ".configuration-mode-tabs button", "首尾帧图生视频")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['input_mode']=='first-last-frame'",
        "quota first last mode",
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
        "quota project asset",
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['references'].length==2",
        "quota boundary reference",
    )
    select_option(automation, "[aria-label='参考素材 2 用途']", "尾帧")
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(quota_video)
        + ")).references[1].role==='last_frame'",
        "quota slot role",
    )
    click(automation, "[aria-label=添加参考素材]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "document.querySelector('.configuration-feedback')"
        ".textContent.includes('该输入模式最多支持 2 个图片参考')",
        "quota boundary blocks picker",
    )
    close_config(automation)
    previous.node_context(automation, quota_video, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{quota_video}\"]')",
        "quota node cleanup",
    )

    scene_video = add_node_at(automation, "video", 528, 250)
    import_node_media(automation, scene_video, scene_video_path)
    harness.wait_for(
        automation,
        f"const video=document.querySelector('[data-id=\"{scene_video}\"] video');"
        "return video && video.paused && video.readyState>=1 && "
        f"!document.querySelector('[data-testid=video-scrubber-{scene_video}]')",
        "scene video paused",
    )
    open_config(automation, scene_video, (0.82, 0.18))
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        scene_video,
        lambda value: "value['input_mode']=='omni-reference'",
        "scene reference mode",
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-canvas]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=reference-asset-{source_asset}]')",
        "scene reference asset",
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        scene_video,
        lambda value: "value['references'].length===1",
        "scene reference slot",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===3 && "
        "document.querySelectorAll('[data-slot-asset]').length===1",
        "scene configuration",
    )
    assert_configuration_shell(automation)
    assert_quota(automation, ["图片参考", "视频参考", "音频参考"])
    assert not automation.eval(
        "return !!document.querySelector('.configuration-feedback')"
    )
    harness.capture_scene(
        automation,
        window,
        "kurobako-scene-04-config-dock.png",
    )
    close_config(automation)
    previous.node_context(automation, scene_video, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{scene_video}\"]')",
        "scene node cleanup",
    )
    open_config(automation, video)

    before_model_switch = independent_assets(get_draft(automation, video))
    select_option(automation, "[aria-label=模型]", "演示文生视频配置")
    wait_draft(
        automation,
        video,
        lambda value: "value['model_id']=='demo-video-text'",
        "model switch",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.configuration-feedback')",
        "compatibility feedback",
    )
    assert independent_assets(get_draft(automation, video)) == before_model_switch
    select_option(automation, "[aria-label=模型]", "演示视频配置")
    wait_draft(
        automation,
        video,
        lambda value: "value['model_id']=='demo-video'",
        "model restore",
    )

    select_option(automation, "[aria-label=时长]", "时长 10")
    wait_draft(
        automation,
        video,
        lambda value: "value['params']['duration']=='10'",
        "parameter save",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    wait_draft(
        automation,
        video,
        lambda value: "value['params']['duration']=='5'",
        "draft undo",
    )
    click(automation, "[aria-label=生成]")
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-notice')"
        "?.textContent.includes('生成任务执行将在下一阶段接入') && "
        "!document.querySelector('.configuration-feedback')"
        "?.textContent.includes('生成任务执行将在下一阶段接入')",
        "generation placeholder",
    )
    close_config(automation)

    references.real_click(automation, f'[data-id="{video}"] .node-main-card')
    automation.eval(
        "document.querySelector('[data-testid=toolbar-library]').focus();"
        "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));"
        "return true"
    )
    time.sleep(0.35)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    )

    open_config(automation, video)
    automation.eval(
        "document.querySelector('[data-testid=toolbar-library]').focus();"
        "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));"
        "return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "escape outside canvas closes configuration",
    )

    open_config(automation, text)
    harness.wait_for(
        automation,
        "return document.querySelector('[aria-label=模型]')?.textContent.includes('演示文本配置')",
        "text model",
    )
    set_prompt(automation, "扩写第三镜")
    wait_draft(
        automation,
        text,
        lambda value: "value['model_id']=='demo-text' && value['prompt']=='扩写第三镜'",
        "text draft",
    )
    close_config(automation)

    switched = add_node(automation, "audio")
    open_config(automation, switched)
    set_prompt(automation, "旧音频草稿")
    wait_draft(
        automation,
        switched,
        lambda value: "value['model_id']=='demo-audio' && value['prompt']=='旧音频草稿'",
        "previous type draft",
    )
    select_option(automation, "[aria-label=节点类型]", "文本")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(switched)})).type==='text'",
        "node type switch",
    )
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(switched)})).model_id==='demo-text'",
        "switched text draft",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    time.sleep(0.35)
    switched_draft = get_draft(automation, switched)
    assert switched_draft["model_id"] == "demo-text", switched_draft
    assert switched_draft["prompt"] == "", switched_draft
    close_config(automation)
    open_config(automation, switched)
    previous.node_context(automation, switched, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{switched}\"]') && "
        "!document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration target deletion",
    )
    time.sleep(0.3)
    assert not automation.eval(
        "return !!document.querySelector('.canvas-error')"
    ), "deleting the configured node left a canvas error"

    before_source_change = independent_assets(get_draft(automation, video))
    replacement_asset_id = import_node_media(automation, image, replacement)
    assert replacement_asset_id != source_asset
    source_changed = get_draft(automation, video)
    assert independent_assets(source_changed) == before_source_change
    open_config(automation, image)
    previous.node_context(automation, image, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{image}\"]') && "
        "!document.querySelector('[data-testid=node-configuration-dock]')",
        "source node deletion",
    )
    time.sleep(0.3)
    assert not automation.eval(
        "return !!document.querySelector('.canvas-error')"
    ), "deleting a referenced node left a canvas error"
    after_source_delete = get_draft(automation, video)
    assert independent_assets(after_source_delete) == before_source_change
    assert all(
        slot["kind"] != "node_reference"
        for slot in after_source_delete["references"]
    )

    open_config(automation, video)
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('[data-slot-asset]').length==={len(before_source_change)}",
        "independent slots after source removal",
    )
    close_config(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    expected = get_draft(automation, video)
    automation.eval(
        "document.querySelector('[data-testid=back-to-projects]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid^=project-card-]')",
        "project close",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
    )
    harness.wait_for(
        automation, "return !!document.querySelector('.ticket-canvas')", "project reopen"
    )
    actual = get_draft(automation, video)
    for field in ("prompt", "model_id", "input_mode", "params"):
        assert actual[field] == expected[field], (field, actual[field], expected[field])
    for field in ("kind", "source_node_id", "asset_id", "role"):
        assert [slot.get(field) for slot in actual["references"]] == [
            slot.get(field) for slot in expected["references"]
        ], field

    open_config(automation, video)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('[data-slot-asset]').length>0",
        "restored configuration slots",
    )
    capture = automation.call("capture", {"window": window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture["png"]))
    automation.menu("文件", "退出 Kurobako")
    return project, video, expected


def restart(automation, project, target, expected):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
    )
    harness.wait_for(
        automation, "return !!document.querySelector('.ticket-canvas')", "project reopen"
    )
    actual = get_draft(automation, target)
    for field in ("prompt", "model_id", "input_mode", "params"):
        assert actual[field] == expected[field], (field, actual[field], expected[field])
    for field in ("kind", "source_node_id", "asset_id", "role"):
        assert [slot.get(field) for slot in actual["references"]] == [
            slot.get(field) for slot in expected["references"]
        ], field
    automation.menu("文件", "退出 Kurobako")


harness.run_flow = flow
harness.verify_restart = restart

if __name__ == "__main__":
    raise SystemExit(harness.main("ticket06"))
