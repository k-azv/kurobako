"""域 7：多版本胶片条、音频悬浮抽屉抢占、快览跨版导航、Asset Metadata 应用与统一项目时间线撤销"""

from __future__ import annotations

import json
from pathlib import Path
import threading
import time
from typing import Any

from e2e import db, dom, harness, providers
from e2e.fake_provider import FakeProviderServer
from e2e.media_fixtures import make_mp4, write_png, write_wav
from e2e.remote_desktop import KEY_ENTER, KEY_SPACE, RemoteDesktopSession, install_focus_probe, tab_roundtrip
from e2e.undo_flow import (
    click_receipt_undo_and_wait_notice,
    el_click as _el_click,
    switch_version as _switch_version,
    verify_panel_undo_after_version_switch,
    verify_receipt_redo_shortcut_loop,
    wait_clickable_undo_notice,
    wait_receipt_icon_label,
)


LOCKED_PROMPT = "锁定版本菜单"


class _VersionSuiteProvider(FakeProviderServer):
    """在真实媒体协议上增加锁定门闩，验证任务锁定态版本菜单与查看器实时跟随完成"""

    def __init__(self) -> None:
        super().__init__()
        self.lock_started = threading.Event()
        self.release_lock = threading.Event()

    def record_image(self, prompt: str, raw: str = "") -> tuple[int, bytes, str]:
        if LOCKED_PROMPT in prompt:
            self.lock_started.set()
            if not self.release_lock.wait(30):
                raise AssertionError("timed out releasing locked version generation")
        return super().record_image(prompt, raw)


def _node_versions(automation: harness.Automation, node_id: str) -> list[dict[str, Any]]:
    return dom.mygo_call(automation, "Nodes.ListNodeVersions", node_id)


def _ensure_minimax(automation: harness.Automation, base_url: str) -> str:
    return providers.ensure_minimax_provider(
        automation,
        base_url=base_url,
        name="MiniMax 验收账号",
        models=("speech-2.8-turbo", "image-01", "MiniMax-H3"),
    )


def _generate_version(automation: harness.Automation, node_id: str, expected_count: int, label: str) -> list[dict[str, Any]]:
    dom.click(automation, "[aria-label=生成]")

    def _ready() -> list[dict[str, Any]] | None:
        node = dom.get_node(automation, node_id)
        versions = _node_versions(automation, node_id)
        if node["version_count"] == expected_count and len(versions) == expected_count and node["current_asset_id"] and node["selected_version_id"] == versions[-1]["id"]:
            return versions
        return None

    versions = harness.wait_until(_ready, label, timeout=40.0)
    dom.wait_node_lock(automation, node_id, locked=False)
    return versions


def _wait_versions(automation: harness.Automation, node_id: str, count: int, label: str) -> list[dict[str, Any]]:
    return harness.wait_until(
        lambda: v if len(v := _node_versions(automation, node_id)) == count and all(x.get("media", {}).get("media_url") for x in v) else None,
        label,
        timeout=30.0,
    )


def _open_config(automation: harness.Automation, node_id: str) -> None:
    dom.open_config(automation, node_id, click_fraction=(0.82, 0.18))


def _ensure_strip(automation: harness.Automation, node_id: str) -> None:
    if not dom.exists(automation, f"[data-testid=version-strip-{node_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{node_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{node_id}]", f"version strip {node_id}")


def _open_viewer_card(automation: harness.Automation, node_id: str) -> None:
    r = dom.rect_of(automation, f'[data-id="{node_id}"] .node-main-card')
    dom.double_click(automation, f'[data-id="{node_id}"] .node-main-card', point=(r["left"] + r["width"] * 0.82, r["top"] + r["height"] * 0.18))
    dom.wait_selector(automation, "[aria-label=媒体查看器]", "media viewer")


def _pointer_version_click(automation: harness.Automation, selector: str, *, double: bool = False, interval_ms: int = 70) -> None:
    automation.eval(
        f"const target=document.querySelector({json.dumps(selector)});if(!target)throw new Error('missing pointer target '+{json.dumps(selector)});"
        "target.focus({preventScroll:true});target.scrollIntoView({block:'nearest',inline:'nearest'});"
        "const rect=target.getBoundingClientRect();let x=0,y=0,hit=null;"
        "for(const [fx,fy] of [[0.32,0.42],[0.5,0.5],[0.22,0.28],[0.5,0.28]]){"
        "x=rect.left+rect.width*fx;y=rect.top+rect.height*fy;const c=document.elementFromPoint(x,y);if(c&&target.contains(c)){hit=c;break;}}"
        "if(!hit)throw new Error('pointer target obscured');"
        "const b={bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y};"
        "const send=d=>{const p={...b,detail:d,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "hit.dispatchEvent(new PointerEvent('pointerdown',{...p,buttons:1}));hit.dispatchEvent(new MouseEvent('mousedown',{...b,detail:d,buttons:1}));"
        "hit.dispatchEvent(new PointerEvent('pointerup',p));hit.dispatchEvent(new MouseEvent('mouseup',{...b,detail:d}));"
        "hit.dispatchEvent(new MouseEvent('click',{...b,detail:d}));};"
        f"send(1);if({str(double).lower()}){{await new Promise(res=>setTimeout(res,{interval_ms}));send(2);hit.dispatchEvent(new MouseEvent('dblclick',{{...b,detail:2}}));}}"
        "return true;"
    )


def _press_shift_f10(automation: harness.Automation, selector: str) -> None:
    res = automation.eval(
        "const open=document.querySelector('.ui-menu-popup');"
        "if(open){(document.activeElement||open).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));"
        "await new Promise(res=>setTimeout(res,100));}"
        f"const t=document.querySelector({json.dumps(selector)});if(!t)throw new Error('missing context target '+{json.dumps(selector)});"
        "const f=t.querySelector('.version-thumbnail-select')||t.querySelector('.audio-version-play')||t;"
        "f.focus();const ev=new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true});t.dispatchEvent(ev);return ev.defaultPrevented;"
    )
    assert res, (selector, res)


def _pointer_contextmenu(automation: harness.Automation, selector: str) -> None:
    res = automation.eval(
        f"const t=document.querySelector({json.dumps(selector)});if(!t)throw new Error('missing context target '+{json.dumps(selector)});"
        "const r=t.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);"
        "if(!hit||!t.contains(hit))throw new Error('context target obscured');"
        "const ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:x,clientY:y});"
        "hit.dispatchEvent(ev);return ev.defaultPrevented;"
    )
    assert res, (selector, res)


def _select_box(automation: harness.Automation, selected_ids: list[str]) -> None:
    bounds = automation.eval(
        f"const rects={json.dumps(selected_ids)}.map(id=>document.querySelector('[data-id=\"'+id+'\"]').getBoundingClientRect());"
        "return {left:Math.min(...rects.map(r=>r.left))-18,top:Math.min(...rects.map(r=>r.top))-18,"
        "right:Math.max(...rects.map(r=>r.right))+18,bottom:Math.max(...rects.map(r=>r.bottom))+18};"
    )
    automation.eval(
        "const pane=document.querySelector('.react-flow__pane');pane.setPointerCapture=()=>{};pane.releasePointerCapture=()=>{};"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
        f"pane.dispatchEvent(new PointerEvent('pointerdown',{{...b,buttons:1,clientX:{bounds['left']},clientY:{bounds['top']}}}));"
        f"pane.dispatchEvent(new PointerEvent('pointermove',{{...b,buttons:1,clientX:{(bounds['left']+bounds['right'])/2},clientY:{(bounds['top']+bounds['bottom'])/2}}}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        f"pane.dispatchEvent(new PointerEvent('pointermove',{{...b,buttons:1,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        f"pane.dispatchEvent(new PointerEvent('pointerup',{{...b,buttons:0,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));"
        f"pane.dispatchEvent(new MouseEvent('click',{{...b,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));return true;"
    )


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
        harness.wait_for(automation, "return document.querySelector('[data-testid=asset-usage-dialog]')?.dataset.tier==='2';", "tier 2 deletion dialog")
        dom.click(automation, "[data-testid=confirm-detach-delete]")
    dom.wait_selector(automation, sel, "library asset deleted", absent=True)
    dom.close_library(automation)


def _handle_config_overwrite(automation: harness.Automation, source_label: str, label: str, fragments: tuple[str, ...], *, accept: bool) -> None:
    harness.wait_for(
        automation,
        "const d=document.querySelector('[data-testid=config-overwrite-dialog]'),c=document.querySelector('[data-testid=config-overwrite-confirm]');"
        "return Boolean(d)&&d.contains(document.activeElement)&&Boolean(c)&&!c.disabled;",
        label,
        timeout=20.0,
    )
    state = automation.eval(
        "const d=document.querySelector('[data-testid=config-overwrite-dialog]');"
        "return {title:d.querySelector('.config-overwrite-title')?.textContent?.trim()??'',"
        "desc:d.querySelector('.config-overwrite-description')?.textContent?.trim()??'',"
        "source:d.querySelector('.config-overwrite-source')?.textContent?.trim()??'',"
        "summary:d.querySelector('.config-overwrite-summary')?.textContent??'',"
        "summaryLabel:d.querySelector('.config-overwrite-summary')?.getAttribute('aria-label')??'',"
        "wires:d.querySelector('.config-overwrite-wires')?.textContent?.trim()??'',"
        "active:document.activeElement?.getAttribute('data-testid')??''};"
    )
    assert state["title"] == "覆盖当前配置？" and "会改写当前配置" in state["desc"] and state["summaryLabel"] == "配置变更摘要", state
    assert state["active"] == "config-overwrite-cancel" and source_label in state["source"] and "保留当前画布连线" in state["wires"], state
    for frag in fragments:
        assert frag in state["summary"], (frag, state)
    dom.click(automation, "[data-testid=config-overwrite-confirm]" if accept else "[data-testid=config-overwrite-cancel]")
    dom.wait_selector(automation, "[data-testid=config-overwrite-dialog]", f"{label} close", absent=True)


def _viewer_state(automation: harness.Automation) -> dict[str, Any]:
    return automation.eval(
        "const v=document.querySelector('[data-testid=media-viewer]');if(!v)throw new Error('media viewer closed');"
        "const u=v.querySelector('[data-testid=viewer-use-version]'),p=v.querySelector('[data-testid=viewer-version-previous]'),n=v.querySelector('[data-testid=viewer-version-next]');"
        "return {status:v.querySelector('[data-testid=viewer-version-status]')?.textContent?.replace(/\\s+/g,' ').trim()??'',"
        "selected:v.querySelector('[data-testid=viewer-version-selected]')?.textContent?.trim()??'',"
        "hasUse:Boolean(u),useDisabled:Boolean(u?.disabled),previousDisabled:Boolean(p?.disabled),nextDisabled:Boolean(n?.disabled),"
        "metadata:Boolean(v.querySelector('[data-testid=viewer-metadata-panel]'))};"
    )


def _wait_menu(automation: harness.Automation, first_test_id: str = "version-context-preview") -> None:
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=version-context-menu]')&&document.activeElement?.getAttribute('data-testid')==={json.dumps(first_test_id)};",
        "version context menu",
    )


def _menu_disabled_map(automation: harness.Automation) -> dict[str, bool]:
    items = automation.eval(
        "return [...document.querySelectorAll('[data-testid=version-context-menu] [role=menuitem]')].map(i=>({id:i.getAttribute('data-testid'),"
        "dis:i.hasAttribute('data-disabled')||i.getAttribute('aria-disabled')==='true'||i.disabled===true}));"
    )
    return {x["id"]: bool(x["dis"]) for x in items}


def _verify_audio_drawer_and_preemption(
    automation: harness.Automation, provider_id: str, temp_path: Path, env: dict[str, str], ctx: harness.SuiteContext, db_path: Path
) -> tuple[str, list[dict[str, Any]]]:
    audio_id = dom.add_node_at(automation, "audio", 620, 150)
    _open_config(automation, audio_id)
    dom.choose_model(automation, provider_id, "speech-2.8-turbo")
    dom.set_prompt(automation, "音频版本一")
    dom.wait_config(automation, audio_id, lambda d: dom.config_prompt_text(d) == "音频版本一", "audio v1 prompt")
    _generate_version(automation, audio_id, 1, "audio v1")
    dom.set_prompt(automation, "音频版本二")
    dom.wait_config(automation, audio_id, lambda d: dom.config_prompt_text(d) == "音频版本二", "audio v2 prompt")
    audio_versions = _generate_version(automation, audio_id, 2, "audio v2")
    audio_v1, audio_v2 = audio_versions
    assert [v["version_number"] for v in audio_versions] == [1, 2] and audio_v1["output_asset_id"] != audio_v2["output_asset_id"]
    dom.wait_selector(automation, f"[data-testid=version-trigger-{audio_id}]", "audio version trigger")

    card_before = dom.rect_of(automation, f'[data-id="{audio_id}"] .node-main-card')
    collapsed = automation.eval(
        f"const c=document.querySelector('[data-id=\"{audio_id}\"] .node-main-card'),sel=document.querySelector('[data-id=\"{audio_id}\"] .audio-version-selector'),"
        "bk=sel.querySelector('.audio-version-lip.is-back'),fr=sel.querySelector('.audio-version-lip.is-front'),gr=fr.querySelector('.audio-version-grip');"
        "const cr=c.getBoundingClientRect(),br=bk.getBoundingClientRect(),frr=fr.getBoundingClientRect();"
        "return {cardZ:+getComputedStyle(c).zIndex,selZ:+getComputedStyle(sel).zIndex,bkZ:+getComputedStyle(bk).zIndex,frZ:+getComputedStyle(fr).zIndex,"
        "cardB:cr.bottom,bkT:br.top,bkB:br.bottom,frT:frr.top,frB:frr.bottom,gripW:gr.getBoundingClientRect().width};"
    )
    assert collapsed["cardZ"] == 6 and collapsed["selZ"] == 4 and collapsed["bkZ"] == 4 and collapsed["frZ"] == 3, collapsed
    assert abs(collapsed["bkB"] - collapsed["cardB"]) <= 1 and collapsed["frT"] > collapsed["bkT"] and collapsed["frB"] > collapsed["bkB"] + 2, collapsed
    assert abs(collapsed["gripW"] - 28) <= 1.5, collapsed

    dom.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{audio_id}]", "audio version drawer")
    time.sleep(0.45)
    drawer_style = automation.eval(
        f"const c=document.querySelector('[data-id=\"{audio_id}\"] .node-main-card').getBoundingClientRect(),"
        f"sel=document.querySelector('[data-id=\"{audio_id}\"] .audio-version-selector'),"
        f"d=document.querySelector('[data-testid=audio-version-drawer-{audio_id}]'),dr=d.getBoundingClientRect(),ds=getComputedStyle(d),"
        "tracks=[...d.querySelectorAll('.audio-version-track')],col=d.querySelector('.audio-version-collapse'),cr=col.getBoundingClientRect();"
        "return {card:{left:c.left,top:c.top,width:c.width,height:c.height},drTop:dr.top,cardBottom:c.bottom,"
        "selZ:+getComputedStyle(sel).zIndex,exp:sel.classList.contains('is-expanded'),bg:ds.backgroundColor,bw:ds.borderTopWidth,"
        "bs:ds.boxShadow,bf:ds.backdropFilter,pad:ds.paddingTop,col:{w:cr.width,h:cr.height,top:cr.top,bg:getComputedStyle(col).backgroundColor},"
        "tracks:tracks.map(t=>{const r=t.getBoundingClientRect(),s=getComputedStyle(t),w=t.querySelector('.audio-version-wave')?.getBoundingClientRect(),"
        "p=t.querySelector('.audio-version-play')?.getBoundingClientRect();"
        "return {top:r.top,bottom:r.bottom,bg:s.backgroundColor,rad:s.borderRadius,ww:w?.width??0,pw:p?.width??0};})};"
    )
    assert all(abs(drawer_style["card"][k] - card_before[k]) < 0.5 for k in ("left", "top", "width", "height")), drawer_style
    assert drawer_style["exp"] and drawer_style["selZ"] == 16 and drawer_style["bg"] == "rgba(0, 0, 0, 0)", drawer_style
    assert drawer_style["bw"] == "0px" and drawer_style["bs"] == "none" and drawer_style["bf"] in ("none", "") and drawer_style["pad"] == "0px", drawer_style
    assert len(drawer_style["tracks"]) == 2 and drawer_style["drTop"] >= drawer_style["cardBottom"] - 1, drawer_style
    for i, tr in enumerate(drawer_style["tracks"]):
        assert tr["ww"] > 24 and tr["pw"] > 18 and tr["rad"] == "12px" and tr["bg"] in ("rgba(16, 19, 26, 0.86)", "rgb(27, 32, 43)"), tr
        if i:
            assert tr["top"] - drawer_style["tracks"][i - 1]["bottom"] >= 5, drawer_style
    assert abs(drawer_style["col"]["w"] - 52) <= 1 and abs(drawer_style["col"]["h"] - 14) <= 1 and drawer_style["col"]["bg"] == "rgb(18, 21, 28)", drawer_style
    assert drawer_style["col"]["top"] >= drawer_style["tracks"][-1]["bottom"] + 3, drawer_style
    assert automation.eval(f"return document.querySelectorAll('[data-testid=audio-version-drawer-{audio_id}] audio').length;") == 0

    dom.real_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(automation, f"const a=document.querySelector('.audio-version-track[data-version-id=\"{audio_v1['id']}\"] audio');return Boolean(a)&&!a.paused&&a.currentTime>0;", "audio audition play")
    dom.real_click(automation, f"[data-testid=version-audio-play-{audio_v1['id']}]")
    harness.wait_for(automation, f"const a=document.querySelector('.audio-version-track[data-version-id=\"{audio_v1['id']}\"] audio');return Boolean(a)&&a.paused;", "audio audition pause")

    other_wav = write_wav(temp_path / "media" / "other-audio.wav", frequency=880, duration_ms=65000)
    dom.install_native_responses(automation, {"MediaFiles.ChooseMedia": str(other_wav)})
    before_nodes = set(dom.node_ids(automation))
    _el_click(automation, "[data-testid=toolbar-import]")
    harness.wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(before_nodes) + 1};", "second audio import")
    other_id = (set(dom.node_ids(automation)) - before_nodes).pop()
    long_asset_id = dom.get_node(automation, other_id)["current_asset_id"]
    other_sel = f'[data-id="{other_id}"] .node-main-card audio'
    track_sel = f'[data-testid=audio-version-drawer-{audio_id}] .audio-version-track[data-version-id="{audio_v1["id"]}"] audio'
    automation.eval(
        f"const o=document.querySelector({json.dumps(other_sel)}),t=document.querySelector({json.dumps(track_sel)});"
        "o.loop=true;t.loop=true;o.currentTime=0;t.currentTime=0;window.__otherAud=o;window.__trackAud=t;return true;"
    )
    harness.wait_for(automation, "return window.__otherAud.readyState>=1 && window.__trackAud.readyState>=1;", "other audio ready")
    for btn, cond, lbl in (
        (f"[data-testid=audio-play-{other_id}]", "!o.paused && o.currentTime>0 && t.paused", "other preempts track"),
        (f"[data-testid=version-audio-play-{audio_v1['id']}]", "!t.paused && t.currentTime>0 && o.paused", "track preempts other"),
        (f"[data-testid=audio-play-{other_id}]", "!o.paused && o.currentTime>0 && t.paused", "other reclaims"),
        (f"[data-testid=audio-play-{other_id}]", "o.paused", "other pause before delete"),
    ):
        dom.real_click(automation, btn)
        harness.wait_for(automation, f"const o=window.__otherAud,t=window.__trackAud;return {cond};", lbl)

    dom.deselect_canvas(automation)
    dom.click(automation, f'[data-id="{other_id}"]')
    harness.wait_for(automation, f"return document.querySelector('[data-id=\"{other_id}\"]').classList.contains('selected');", "select other audio")
    dom.canvas_key(automation, "Delete")
    harness.wait_for(automation, f"return !document.querySelector('[data-id=\"{other_id}\"]')&&document.querySelectorAll('.react-flow__node').length===1;", "delete other audio")

    if not dom.exists(automation, f"[data-testid=audio-version-drawer-{audio_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{audio_id}]")
        dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{audio_id}]", "reopen audio drawer")
    assert automation.eval(f"return document.querySelectorAll('[data-testid=audio-version-drawer-{audio_id}] audio').length;") == 0
    play_sel = f"[data-testid=version-audio-play-{audio_v1['id']}]"
    with RemoteDesktopSession(env) as rd:
        for _ in range(3):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.2)
        assert automation.eval(
            f"const btn=document.querySelector({json.dumps(play_sel)});if(!btn)return false;window.__audPlayBtn=btn;btn.focus();return document.activeElement===btn&&document.hasFocus();"
        )
        rd.press_keycode(KEY_ENTER)
        harness.wait_for(
            automation,
            f"const a=document.querySelector({json.dumps(track_sel)});"
            "return Boolean(a)&&!a.paused&&a.currentTime>0&&document.activeElement===window.__audPlayBtn;",
            "keyboard Enter starts audio audition and preserves focus",
        )
        rd.press_keycode(KEY_SPACE)
        harness.wait_for(
            automation,
            f"const a=document.querySelector({json.dumps(track_sel)});"
            "return Boolean(a)&&a.paused&&document.activeElement===window.__audPlayBtn;",
            "keyboard Space pauses audio audition and preserves focus",
        )
    main_sel = f'[data-id="{audio_id}"] .node-main-card audio'
    automation.eval(
        f"document.querySelector('.ticket-canvas').focus();const m=document.querySelector({json.dumps(main_sel)}),t=document.querySelector({json.dumps(track_sel)});"
        "m.loop=true;t.loop=true;m.currentTime=0;t.currentTime=0;window.__mainAud=m;window.__trackAud=t;return true;"
    )
    harness.wait_for(automation, "return window.__mainAud.readyState>=1 && window.__trackAud.readyState>=1;", "main audio ready")
    for btn, cond, lbl in (
        (f"[data-testid=version-audio-play-{audio_v1['id']}]", "!t.paused && t.currentTime>0 && m.paused", "track preempts main"),
        (f"[data-testid=audio-play-{audio_id}]", "!m.paused && m.currentTime>0 && t.paused", "main preempts track"),
        (f"[data-testid=version-audio-play-{audio_v1['id']}]", "!t.paused && t.currentTime>0 && m.paused", "track reclaims main"),
        (f"[data-testid=audio-play-{audio_id}]", "!m.paused && m.currentTime>0 && t.paused", "main reclaims before collapse"),
    ):
        dom.real_click(automation, btn)
        harness.wait_for(automation, f"const m=window.__mainAud,t=window.__trackAud;return {cond};", lbl)

    dom.click(automation, f"[data-testid=version-collapse-{audio_id}]")
    harness.wait_for(
        automation,
        f"const m=document.querySelector({json.dumps(main_sel)});return !document.querySelector('[data-testid=audio-version-drawer-{audio_id}]')&&!window.__trackAud.isConnected&&Boolean(m)&&!m.paused;",
        "main keeps playing after drawer collapse",
    )
    automation.eval(f"const m=document.querySelector({json.dumps(main_sel)});if(m){{m.loop=false;m.pause();}}return true;")

    # 满滚动列表、长时长与 V10+ 版本的静息贴右对齐、可信指针悬停整屉联动对齐与 Tab 聚焦展开
    extra_versions = db.insert_generation_versions(db_path, audio_id, [audio_v1["output_asset_id"], long_asset_id, audio_v2["output_asset_id"]], start_version=10)
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", audio_id, extra_versions[0]["id"])
    _wait_versions(automation, audio_id, 5, "five audio versions")
    _open_config(automation, audio_id)
    dom.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    harness.wait_for(
        automation,
        f"const dr=document.querySelector('[data-testid=audio-version-drawer-{audio_id}]'),dk=document.querySelector('[data-testid=node-configuration-dock]');"
        "return Boolean(dr&&dk)&&dr.querySelectorAll('.audio-version-track').length===5&&dk.dataset.placement==='below'&&dk.getBoundingClientRect().top>=dr.getBoundingClientRect().bottom+9;",
        "configuration dock below 5-version audio drawer",
    )
    with RemoteDesktopSession(env) as rd:
        rd.move_pointer(automation, 16.0, 16.0)
        automation.eval("document.activeElement?.blur?.();return true;")
        time.sleep(0.28)
        rest = automation.eval(
            f"const d=document.querySelector('[data-testid=audio-version-drawer-{audio_id}]'),l=d.querySelector('.audio-version-list');"
            "const rows=[...d.querySelectorAll('.audio-version-track')].map(t=>({"
            "tr:t.getBoundingClientRect().right,mr:t.querySelector('.audio-version-meta').getBoundingClientRect().right,"
            "aw:t.querySelector('.audio-version-actions').getBoundingClientRect().width,"
            "op:getComputedStyle(t.querySelector('.audio-version-actions')).opacity,"
            "title:t.querySelector('[data-testid^=version-apply-]').title}));"
            "return {sh:l.scrollHeight,ch:l.clientHeight,rows};"
        )
        assert rest["sh"] > rest["ch"] and all(r["aw"] < 0.5 and r["op"] == "0" and abs((r["tr"] - 10) - r["mr"]) <= 1.2 and r["title"] == "应用配置" for r in rest["rows"]), rest
        ctx.capture_scene(automation, "05-audio-drawer-resting.png")

        pt = automation.eval(f"const r=document.querySelector('[data-testid=audio-version-drawer-{audio_id}]').getBoundingClientRect();return {{x:r.left+r.width/2,y:r.top+18}};")
        rd.move_pointer(automation, float(pt["x"]), float(pt["y"]))
        time.sleep(0.28)
        exp = automation.eval(
            f"const d=document.querySelector('[data-testid=audio-version-drawer-{audio_id}]'),dr=d.getBoundingClientRect(),"
            "dk=document.querySelector('[data-testid=node-configuration-dock]').getBoundingClientRect();"
            "const rows=[...d.querySelectorAll('.audio-version-track')].map(t=>({"
            "sel:t.classList.contains('is-selected'),"
            "aw:t.querySelector('.audio-version-actions').getBoundingClientRect().width,"
            "apL:t.querySelector('[data-testid^=version-apply-]').getBoundingClientRect().left,"
            "apW:t.querySelector('[data-testid^=version-apply-]').getBoundingClientRect().width,"
            "wvR:t.querySelector('.audio-version-wave').getBoundingClientRect().right,"
            "delW:(t.querySelector('[data-testid^=version-delete-]')?.getBoundingClientRect().width)??0}));"
            "return {drB:dr.bottom,dkT:dk.top,rows};"
        )
        assert exp["dkT"] >= exp["drB"] + 9 and len(exp["rows"]) == 5, exp
        assert all(abs(r["aw"] - 38) <= 0.5 and abs(r["delW"] - 18) <= 0.5 for r in exp["rows"]), exp
        assert max(r["apL"] for r in exp["rows"]) - min(r["apL"] for r in exp["rows"]) <= 0.5, exp
        assert max(r["wvR"] for r in exp["rows"]) - min(r["wvR"] for r in exp["rows"]) <= 0.5, exp
        ctx.capture_scene(automation, "02-audio-version-drawer-and-dock.png")

        rd.move_pointer(automation, 16.0, 16.0)
        time.sleep(0.28)
        assert automation.eval(f"return document.querySelector('[data-testid=audio-version-drawer-{audio_id}] .audio-version-actions').getBoundingClientRect().width;") < 0.5
        automation.eval(f"document.querySelector('[data-testid=audio-version-drawer-{audio_id}] .audio-version-track').focus();return true;")
        rd.press_tab()
        time.sleep(0.28)
        assert abs(automation.eval(f"return document.querySelector('[data-testid=audio-version-drawer-{audio_id}] .audio-version-actions').getBoundingClientRect().width;") - 38) <= 0.5

    db.delete_generation_versions(db_path, [v["id"] for v in extra_versions])
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", audio_id, audio_v2["id"])
    _wait_versions(automation, audio_id, 2, "restore 2 audio versions")
    dom.click(automation, f"[data-testid=version-collapse-{audio_id}]")
    dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{audio_id}]", "audio drawer collapse", absent=True)
    dom.close_config(automation)
    return audio_id, audio_versions


def _verify_image_versions_and_undo(
    automation: harness.Automation, fake: _VersionSuiteProvider, project_id: str, provider_id: str, temp_path: Path, env: dict[str, str], ctx: harness.SuiteContext
) -> dict[str, Any]:
    text_source = dom.add_node_at(automation, "text", 150, 430)
    image_id = dom.add_node_at(automation, "image", 430, 430)
    reference_node = dom.add_node_at(automation, "image", 710, 430)
    dom.open_text_editor(automation, text_source)
    dom.type_in_editor(automation, "版本一的文本引用")
    dom.close_text_editor(automation)
    harness.wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(text_source)})).text_body.includes('版本一的文本引用');", "text source body")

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
    dom.wait_config(automation, image_id, lambda d: any(r["kind"] == "independent_asset" and r["asset_id"] == ref_asset for r in d["references"]), "image independent ref")
    dom.insert_prompt_ref(automation, "版本一")
    dom.insert_prompt_ref(automation, "deleted")
    dom.wait_config(automation, image_id, lambda d: len(dom.config_prompt_refs(d)) == 2, "image v1 structured refs")
    image_v1 = _generate_version(automation, image_id, 1, "image v1")[0]
    assert not dom.exists(automation, f"[data-testid=version-trigger-{image_id}]")

    # 生成信息以归档素材名渲染结构化引用标签，并与直接输入行悬停联动；应用配置仍走后续往返链路
    dom.close_config(automation)
    _open_viewer_card(automation, image_id)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "v1 viewer metadata toggle")
    dom.click(automation, "[data-testid=viewer-metadata-toggle]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "v1 viewer metadata panel")
    text_name = dom.get_node(automation, text_source)["name"]
    prompt_display = dom.text_of(automation, "[data-testid=viewer-metadata-prompt]")
    assert "@deleted-reference" in prompt_display and f"@{text_name}" in prompt_display, prompt_display
    assert dom.text_of(automation, "[data-testid=viewer-prompt-ref-1]") == "@deleted-reference"
    assert "deleted-reference.png" in dom.text_of(automation, "[data-testid=metadata-input-1]")
    automation.eval(
        "const p=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "if(p)p.scrollTop=p.scrollHeight;"
        "document.querySelector('[data-testid=viewer-prompt-ref-1]')?.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));"
        "return true;"
    )
    harness.wait_for(automation, "return document.querySelector('[data-testid=metadata-input-1]')?.dataset.highlighted==='true';", "viewer prompt ref highlights direct input")
    automation.eval("await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true;")
    ctx.capture_visual(automation, "07-viewer-direct-inputs-highlight.png")
    dom.close_viewer(automation)
    _open_config(automation, image_id)
    ref_slot_id = next(s["id"] for s in dom.get_config(automation, image_id)["references"] if s.get("asset_id") == ref_asset)
    _el_click(automation, f'[data-testid=prompt-ref-pill][data-slot-id="{ref_slot_id}"] [data-testid=prompt-ref-remove]')
    dom.wait_config(automation, image_id, lambda d: len(dom.config_prompt_refs(d)) == 1, "remove asset prompt ref")
    _el_click(automation, f'[data-slot-asset="{ref_asset}"] .reference-slot-remove')
    dom.wait_config(automation, image_id, lambda d: all(r["kind"] != "independent_asset" for r in d["references"]), "remove independent ref")
    time.sleep(0.25)
    dom.set_prompt(automation, "版本二提示词")
    if not dom.exists(automation, "[data-testid=configuration-toggle-prompt_optimizer]"):
        dom.click(automation, "[data-testid=configuration-parameters-trigger]")
        dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "parameter popover prompt_optimizer")
    dom.click(automation, "[data-testid=configuration-toggle-prompt_optimizer]")
    if dom.exists(automation, "[data-testid=configuration-parameter-popover]"):
        dom.click(automation, "[data-testid=configuration-parameters-trigger]")
        dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "parameter popover close", absent=True)
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "版本二提示词" and d["params"].get("prompt_optimizer") == "true", "image v2 config")
    image_v1, image_v2 = _generate_version(automation, image_id, 2, "image v2")
    for v in (image_v1, image_v2):
        assert abs(v["media"]["width"] / v["media"]["height"] - 16 / 9) < 0.01, v
    harness.wait_for(automation, f"return document.querySelector('[data-testid=version-trigger-{image_id}]')?.getAttribute('aria-expanded')==='false';", "image version trigger")

    dom.close_config(automation)
    before_node, before_config = dom.get_node(automation, image_id), dom.get_config(automation, image_id)
    dom.click(automation, f"[data-testid=version-trigger-{image_id}]")
    dom.wait_selector(automation, f"[data-testid=version-strip-{image_id}]", "image version strip")
    ctx.capture_scene(automation, "01-image-version-strip.png")
    assert dom.get_node(automation, image_id)["selected_version_id"] == before_node["selected_version_id"]
    assert dom.get_config(automation, image_id)["prompt"] == before_config["prompt"]

    # 统一项目时间线：参数修改 -> 切换版本并应用配置 -> 生成面板外框 Ctrl+Z 撤回版本切换且保留旧参数
    _open_config(automation, image_id)
    verify_panel_undo_after_version_switch(automation, image_id, image_v1, image_v2, ref_asset=ref_asset, ref_name=ref_name)

    v1_req = [item for item in fake.image_requests if "版本一提示词" in item.get("prompt", "")]
    v2_req = [item for item in fake.image_requests if "版本二提示词" in item.get("prompt", "")]
    assert len(v1_req) == 1 and json.loads(v1_req[0]["raw"]).get("subject_reference"), v1_req
    assert len(v2_req) == 1 and not json.loads(v2_req[0]["raw"]).get("subject_reference"), v2_req

    # 合并回执 [↺] 点击同步撤回版本切换与配置应用
    _switch_version(automation, image_id, image_v1, True, "image switch for receipt undo", ("版本二提示词", "版本一提示词", ref_name))
    wait_receipt_icon_label(automation, "已切换至 V1 并应用配置", "撤销版本切换与配置应用", "receipt ready for undo button")
    click_receipt_undo_and_wait_notice(automation, "已撤销版本切换与配置应用", "receipt undo button")
    harness.wait_until(
        lambda: dom.get_node(automation, image_id)["selected_version_id"] == image_v2["id"]
        and dom.config_prompt_text(cfg_after_button := dom.get_config(automation, image_id)) == "版本二提示词"
        and cfg_after_button["params"].get("aspect_ratio") == "4:3"
        and all(r["kind"] != "independent_asset" for r in cfg_after_button["references"]),
        "receipt undo button reverts version and config",
        timeout=20.0,
    )

    verify_receipt_redo_shortcut_loop(automation, image_id, image_v1, "版本一提示词", ref_asset, image_v2, "版本二提示词", "4:3", env)

    # 同配置双版本节点：配置原本一致时切版本并应用配置仍显示合并回执并由 [↺] 同步撤回
    mirror_id = dom.add_node_at(automation, "image", 930, 210)
    _open_config(automation, mirror_id)
    dom.choose_model(automation, provider_id, "image-01")
    dom.set_prompt(automation, "同配置版本提示词")
    dom.wait_config(automation, mirror_id, lambda d: dom.config_prompt_text(d) == "同配置版本提示词", "mirror v1 prompt")
    mirror_v1 = _generate_version(automation, mirror_id, 1, "mirror v1")[0]
    mirror_v2 = _generate_version(automation, mirror_id, 2, "mirror v2")[1]
    assert mirror_v1["output_asset_id"] != mirror_v2["output_asset_id"]
    _ensure_strip(automation, mirror_id)
    _switch_version(automation, mirror_id, mirror_v1, True, "mirror switch v1 with identical config", expect_preview=False)
    wait_receipt_icon_label(automation, "已切换至 V1 并应用配置", "撤销版本切换与配置应用", "identical-config switch receipt")
    click_receipt_undo_and_wait_notice(automation, "已撤销版本切换与配置应用", "identical-config receipt undo")
    harness.wait_until(lambda: dom.get_node(automation, mirror_id)["selected_version_id"] == mirror_v2["id"], "identical-config receipt undo restores v2", timeout=20.0)
    assert dom.config_prompt_text(dom.get_config(automation, mirror_id)) == "同配置版本提示词"
    dom.close_config(automation)

    # 其他节点新编辑使旧回执立即收起
    _switch_version(automation, image_id, image_v1, True, "image switch for other-node receipt", ("版本二提示词", "版本一提示词", ref_name))
    wait_receipt_icon_label(automation, "已切换至 V1 并应用配置", "撤销版本切换与配置应用", "receipt before other-node edit")
    dom.rename_node(automation, reference_node, "参考图节点改名")
    dom.wait_selector(automation, "[data-testid=config-apply-notice]", "receipt cleared by other node edit", absent=True, timeout=3.0)

    # 参考节点先建立配置，再用于验证提示词编辑会话提交使旧回执立即收起
    _open_config(automation, reference_node)
    dom.choose_model(automation, provider_id, "image-01")
    dom.set_prompt(automation, "参考节点基线提示词")
    dom.wait_config(automation, reference_node, lambda d: dom.config_prompt_text(d) == "参考节点基线提示词", "reference node baseline prompt")
    dom.close_config(automation)
    dom.flush_pending(automation)

    _switch_version(automation, image_id, image_v2, True, "image switch for prompt session receipt", ("版本一提示词", "版本二提示词"))
    wait_receipt_icon_label(automation, "已切换至 V2 并应用配置", "撤销版本切换与配置应用", "receipt before prompt session commit")
    _open_config(automation, reference_node)
    harness.wait_for(
        automation,
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;return Boolean(ed&&ed.isEditable);",
        "reference prompt editor editable",
    )
    head_before_prompt = dom.mygo_call(automation, "Undo.State", project_id)
    dom.set_prompt(automation, "参考节点会话提交提示词")
    dom.wait_config(automation, reference_node, lambda d: dom.config_prompt_text(d) == "参考节点会话提交提示词", "reference prompt draft saved")
    draft_state = dom.mygo_call(automation, "Undo.State", project_id)
    assert draft_state["depth"] == head_before_prompt["depth"] and draft_state["head_command_id"] == head_before_prompt["head_command_id"], (draft_state, head_before_prompt)
    assert dom.exists(automation, "[data-testid=config-apply-notice]"), "prompt draft autosave must not clear receipt"
    dom.close_config(automation)
    dom.flush_pending(automation)
    harness.wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project_id)});return s.depth==={head_before_prompt['depth'] + 1}&&s.head_command_id!=={json.dumps(head_before_prompt.get('head_command_id',''))};",
        "prompt session commit pushes one undo step",
        timeout=20.0,
    )
    dom.wait_selector(automation, "[data-testid=config-apply-notice]", "receipt cleared by prompt session commit", absent=True, timeout=3.0)

    # 大查看器共享入口同步承接合并切换回执，并在其他节点编辑导致栈顶变更时立即收起
    _switch_version(automation, mirror_id, mirror_v1, True, "mirror switch for viewer shared receipt", expect_preview=False)
    wait_receipt_icon_label(automation, "已切换至 V1 并应用配置", "撤销版本切换与配置应用", "mirror receipt before viewer")
    _open_viewer_card(automation, mirror_id)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "mirror viewer metadata toggle")
    dom.click(automation, "[data-testid=viewer-metadata-toggle]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "mirror viewer metadata panel")
    harness.wait_for(automation, "const b=document.querySelector('[data-testid=viewer-apply-undo]');return !!b&&b.getAttribute('aria-label')==='撤销版本切换与配置应用'&&b.getAttribute('title')==='撤销版本切换与配置应用';", "viewer shared receipt label")
    assert not dom.exists(automation, "[data-testid=config-apply-notice]")
    dom.mygo_call(automation, "Nodes.RenameNode", reference_node, "查看器外部编辑")
    dom.wait_selector(automation, "[data-testid=viewer-apply-undo]", "viewer shared receipt cleared by other node edit", absent=True, timeout=3.0)
    dom.close_viewer(automation)
    dom.wait_selector(automation, "[data-testid=config-apply-notice]", "no stale receipt after viewer close", absent=True, timeout=1.0)

    # 恢复后续独立应用配置断言所需的当前配置基线
    _open_config(automation, image_id)
    dom.set_prompt(automation, "版本一提示词后续本地修改")
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "版本一提示词后续本地修改", "restore degraded baseline prompt")
    dom.close_config(automation)
    dom.flush_pending(automation)
    _open_config(automation, image_id)

    _ensure_strip(automation, image_id)
    _el_click(automation, f"[data-testid=version-apply-{image_v2['id']}]")
    _handle_config_overwrite(automation, "版本 V2", "reset config to v2", ("版本一提示词后续本地修改", "版本二提示词"), accept=True)
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "版本二提示词" and all(r["kind"] != "independent_asset" for r in d["references"]), "config v2")
    _ensure_strip(automation, image_id)
    v1_apply_id = image_v1["id"]
    assert automation.eval(f"return document.querySelector('[data-testid=version-apply-{v1_apply_id}]')?.title;") == "应用配置"
    _el_click(automation, f"[data-testid=version-apply-{image_v1['id']}]")
    _handle_config_overwrite(automation, "版本 V1", "apply v1 from strip", ("版本二提示词", "版本一提示词", ref_name), accept=True)
    harness.wait_for(automation, "return document.querySelector('[data-testid=config-apply-notice]')?.textContent.includes('已应用 V1 配置');", "strip apply receipt")
    ctx.capture_scene(automation, "06-image-strip-apply-receipt.png")
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "版本一提示词" and len(dom.config_prompt_refs(d)) == 2 and any(r["asset_id"] == ref_asset for r in d["references"]), "config v1")
    assert dom.get_node(automation, image_id)["selected_version_id"] == image_v2["id"]
    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True, focus=True)
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "版本二提示词" and all(r["kind"] != "independent_asset" for r in d["references"]), "dock undo applied config")
    assert dom.get_node(automation, image_id)["selected_version_id"] == image_v2["id"]

    # 单跳 Asset Metadata 面板跳过已删除参考并绑定本次应用的原位撤销
    dom.node_context(automation, reference_node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{reference_node}"]', "ref node deleted", absent=True)
    _delete_project_asset(automation, ref_asset, confirm_detach=True)
    _switch_version(automation, image_id, image_v1, False, "switch v1 for metadata viewer")
    dom.close_config(automation)

    _open_viewer_card(automation, image_id)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "viewer metadata toggle")
    dom.click(automation, "[data-testid=viewer-metadata-toggle]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "viewer metadata panel")
    panel_text = dom.text_of(automation, "[data-testid=viewer-metadata-panel]")
    assert "版本一提示词" in panel_text and ref_name in panel_text and dom.exists(automation, "[data-testid^=metadata-input-removed-]"), panel_text
    assert dom.text_of(automation, "[data-testid=viewer-prompt-ref-invalid]") == "@deleted-reference", panel_text
    automation.eval(
        "const p=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "if(p)p.scrollTop=0;"
        "await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));"
        "return true;"
    )
    ctx.capture_visual(automation, "06-viewer-generation-info.png")

    with RemoteDesktopSession(env) as rd:
        assert dom.text_of(automation, "[data-testid=viewer-apply-config]") == "应用配置"
        before_apply_config = dom.get_config(automation, image_id)
        rd.click_selector(automation, "[data-testid=viewer-apply-config]")
        _handle_config_overwrite(automation, "版本 V1", "viewer apply cancel", ("版本二提示词", "版本一提示词", ref_name, "已删除"), accept=False)
        assert dom.exists(automation, "[aria-label=媒体查看器]") and not dom.exists(automation, "[data-testid=viewer-apply-feedback]")
        assert dom.get_config(automation, image_id)["revision"] == before_apply_config["revision"]
        harness.wait_for(automation, "return !document.querySelector('[data-testid=viewer-apply-config]')?.disabled;", "viewer apply ready")

        rd.click_selector(automation, "[data-testid=viewer-apply-config]")
        _handle_config_overwrite(automation, "版本 V1", "viewer apply confirm", ("版本二提示词", "版本一提示词", ref_name, "已删除"), accept=True)
        harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-apply-feedback]')?.textContent.includes('已应用配置')&&!!document.querySelector('[data-testid=viewer-apply-undo]');", "viewer apply feedback and undo")
        assert not dom.exists(automation, "[data-testid=config-apply-notice]")
        ctx.capture_scene(automation, "03-viewer-metadata-apply.png")
        harness.wait_for(
            automation,
            "return !document.querySelector('[data-testid=viewer-apply-config]')?.disabled&&!document.querySelector('[data-testid=viewer-apply-undo]')?.disabled;",
            "viewer apply and undo interactive",
        )
        install_focus_probe(automation)
        tab_roundtrip(automation, rd, "[data-testid=viewer-apply-undo]", "viewer apply undo")
        automation.eval("document.querySelector('[data-testid=viewer-apply-config]').focus({preventScroll:true});return true;")
        rd.press_tab()
        harness.wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='viewer-apply-undo';", "Tab reaches viewer undo")
        rd.click_selector(automation, "[data-testid=viewer-apply-undo]")
        dom.wait_selector(automation, "[data-testid=viewer-apply-undo]", "viewer undo cleared", absent=True)
        dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "版本二提示词" and d["params"].get("prompt_optimizer") == "true", "viewer undo config apply")

        # 3.2s 行内成功文案自动清除不影响关闭查看器后 6s 撤销回执承接，并验证 reload-failed 模态内重读恢复
        rd.click_selector(automation, "[data-testid=viewer-apply-config]")
        _handle_config_overwrite(automation, "版本 V1", "viewer apply ttl", ("版本二提示词", "版本一提示词", ref_name, "已删除"), accept=True)
        harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-apply-feedback]')?.textContent.includes('已应用配置');", "viewer apply ttl shown")
        dom.wait_selector(automation, "[data-testid=viewer-apply-feedback]", "viewer inline feedback auto-cleared at 3.2s", absent=True, timeout=5.5)
        assert dom.exists(automation, "[data-testid=viewer-apply-undo]")
        dom.close_viewer(automation)
        harness.wait_for(automation, "const t=document.querySelector('[data-testid=config-apply-notice]')?.textContent??'';return t.includes('已应用 V1 配置')&&t.includes('已跳过 1 项已删除参考');", "viewer config apply notice handoff")
        dom.click(automation, "[data-testid=undo-config-apply]")
        dom.wait_selector(automation, "[data-testid=config-apply-notice]", "config apply notice cleared", absent=True)
        harness.wait_for(automation, "return document.querySelector('[data-testid=canvas-notice]')?.textContent.includes('已撤销本次应用');", "undo canvas notice")

        _open_viewer_card(automation, image_id)
        dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "viewer metadata toggle reopen")
        dom.click(automation, "[data-testid=viewer-metadata-toggle]")
        dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "viewer metadata panel reopen")
        automation.eval(
            "(()=>{const h=window.webkit.messageHandlers.mygo,orig=h.postMessage.bind(h);"
            "window.__e2eFailReload={orig,armed:true};h.postMessage=(msg)=>{try{const p=JSON.parse(msg.slice(msg.indexOf('{')));"
            "if(window.__e2eFailReload?.armed&&p.m==='Projects.GetCanvas'){window.__mygo.receive([{t:'reply',k:p.k,id:p.id,ok:false,e:'simulated reload error'}]);return;}}catch{}return orig(msg);};return true;})()"
        )
        rd.click_selector(automation, "[data-testid=viewer-apply-config]")
        _handle_config_overwrite(automation, "版本 V1", "viewer reload fail", ("版本二提示词", "版本一提示词", ref_name, "已删除"), accept=True)
        harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-apply-feedback]')?.textContent.includes('画布重读失败')&&!!document.querySelector('[data-testid=viewer-retry-reload]')&&!!document.querySelector('[data-testid=viewer-reload-undo]');", "viewer reload-failed controls")
        automation.eval("if(window.__e2eFailReload){window.webkit.messageHandlers.mygo.postMessage=window.__e2eFailReload.orig;delete window.__e2eFailReload;}return true;")
        automation.eval("document.querySelector('[data-testid=viewer-apply-config]').focus({preventScroll:true});return true;")
        rd.press_tab()
        harness.wait_for(automation, "return document.activeElement?.getAttribute('data-testid')==='viewer-retry-reload';", "Tab reaches viewer retry reload")
        rd.press_keycode(KEY_ENTER)
        harness.wait_for(automation, "return !document.querySelector('[data-testid=viewer-retry-reload]')&&document.querySelector('[data-testid=viewer-apply-feedback]')?.textContent.includes('已应用 V1 配置')&&!!document.querySelector('[data-testid=viewer-apply-undo]');", "viewer retry reload recovered")
    dom.close_viewer(automation)
    harness.wait_for(automation, "return document.querySelector('[data-testid=config-apply-notice]')?.textContent.includes('已应用 V1 配置');", "viewer handoff config apply notice")
    _open_config(automation, image_id)
    reapplied = dom.get_config(automation, image_id)
    assert dom.config_prompt_text(reapplied) == "版本一提示词" and reapplied["params"].get("prompt_optimizer") == "false", reapplied
    assert all(s["kind"] != "independent_asset" for s in reapplied["references"]) and any(s.get("source_node_id") == text_source for s in reapplied["references"]), reapplied
    assert any(t.get("fallback_label") == "deleted-reference" for t in dom.config_prompt_refs(reapplied)), reapplied

    # V1..V5 横向胶片条自动滚到最新、删除至 1 版收起且浮舱保持打开
    _switch_version(automation, image_id, image_v2, False, "switch v2 before deleting v1")
    _ensure_strip(automation, image_id)
    dom.click(automation, f"[data-testid=version-delete-{image_v1['id']}]")
    dom.wait_selector(automation, "[data-testid=version-delete-dialog]", "delete v1 dialog")
    dom.click(automation, "[data-testid=version-delete-confirm]")
    _wait_versions(automation, image_id, 1, "delete v1")
    assert any(a["id"] == image_v1["output_asset_id"] for a in dom.mygo_call(automation, "Assets.ListProjectAssets", project_id))

    for idx, p in ((2, "版本三提示词"), (3, "版本四提示词"), (4, "版本五提示词")):
        dom.set_prompt(automation, p)
        dom.wait_config(automation, image_id, lambda d, want=p: dom.config_prompt_text(d) == want, f"prompt {p}")
        versions = _generate_version(automation, image_id, idx, f"image v{idx+1}")
    image_v2, image_v3, image_v4, image_v5 = versions
    assert [v["version_number"] for v in versions] == [2, 3, 4, 5] and dom.get_node(automation, image_id)["next_version_number"] == 6

    _ensure_strip(automation, image_id)
    harness.wait_for(
        automation,
        f"const s=document.querySelector('[data-testid=version-strip-{image_id}] .version-strip-scroll');"
        "return Boolean(s)&&s.querySelectorAll('.version-thumbnail').length===4&&s.scrollWidth>s.clientWidth&&s.scrollLeft>=s.scrollWidth-s.clientWidth-2;",
        "four version strip scrolled to latest",
    )
    scroll_state = automation.eval(
        f"const s=document.querySelector('[data-testid=version-strip-{image_id}] .version-strip-scroll'),"
        "ts=[...s.querySelectorAll('.version-thumbnail')],last=ts[ts.length-1].getBoundingClientRect();"
        "return {lastId:ts[ts.length-1].dataset.versionId,lastRight:last.right,vpRight:s.getBoundingClientRect().right};"
    )
    assert scroll_state["lastId"] == image_v5["id"] and scroll_state["lastRight"] <= scroll_state["vpRight"] + 1, scroll_state

    for idx, ver in enumerate((image_v2, image_v3, image_v4)):
        _el_click(automation, f"[data-testid=version-delete-{ver['id']}]")
        dom.wait_selector(automation, "[data-testid=version-delete-dialog]", f"delete v{ver['version_number']} dialog")
        dom.click(automation, "[data-testid=version-delete-confirm]")
        dom.wait_selector(automation, "[data-testid=version-delete-dialog]", "delete dialog close", absent=True)
        _wait_versions(automation, image_id, 3 - idx, f"delete v{ver['version_number']}")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-testid=version-strip-{image_id}]')&&!document.querySelector('[data-testid=version-trigger-{image_id}]');",
        "single version collapses selector",
    )
    assert automation.eval("return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId;") == image_id
    assert dom.config_prompt_text(dom.get_config(automation, image_id)) == "版本五提示词"
    dom.close_config(automation)
    return {"text_source": text_source, "image_id": image_id, "image_v5": image_v5}


def _verify_pointer_viewer_and_menus(automation: harness.Automation, fake: _VersionSuiteProvider, db_path: Path, temp_path: Path) -> None:
    dom.create_project(automation, "生成版本菜单验收")
    provider_id = _ensure_minimax(automation, fake.base_url)
    dom.click(automation, "[data-testid=zoom-level]")

    # 视频版本快速预览夹具（DB 注入双 MP4 版本）
    video_id = dom.add_node_at(automation, "video", 760, 430)
    asset_nodes = [dom.add_node_at(automation, "video", 970, 550), dom.add_node_at(automation, "video", 970, 700)]
    assets = []
    for idx, nid in enumerate(asset_nodes, start=1):
        mp4 = temp_path / "media" / f"version-preview-{idx}.mp4"
        make_mp4(mp4, color="0x4d7ea8" if idx == 1 else "0x7a5f48", duration=1.5)
        assets.append(dom.import_node_media(automation, nid, mp4))
    video_versions = db.insert_generation_versions(db_path, video_id, assets)
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", video_id, video_versions[-1]["id"])
    _ensure_strip(automation, video_id)
    v_v1 = video_versions[0]
    _pointer_version_click(automation, f'[data-version-id="{v_v1["id"]}"] .version-thumbnail-select', double=True)
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "video quick preview viewer")
    st = _viewer_state(automation)
    assert st["status"].startswith("V1 / 共 2 版") and st["hasUse"], st
    dom.press_key(automation, "[data-testid=media-viewer-stage]", "ArrowRight", focus=True)
    harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V2 / 共 2 版');", "video viewer ArrowRight")
    st = _viewer_state(automation)
    assert st["selected"] == "当前选用" and not st["hasUse"], st
    dom.press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(automation, f"return !document.querySelector('[data-testid=media-viewer]')&&Boolean(document.activeElement?.closest('[data-version-id=\"{v_v1['id']}\"]'));", "video viewer focus return")
    dom.close_config(automation)

    # 图片版本右键菜单、指针单/双击区分、信息面板跨版保持、底栏选用与任务锁定实时更新
    image_id = dom.add_node_at(automation, "image", 430, 220)
    _open_config(automation, image_id)
    dom.choose_model(automation, provider_id, "image-01")
    dom.set_prompt(automation, "图片版本一")
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "图片版本一", "menu img v1 prompt")
    _generate_version(automation, image_id, 1, "menu img v1")
    dom.set_prompt(automation, "图片版本二")
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "图片版本二", "menu img v2 prompt")
    img_v1, img_v2 = _generate_version(automation, image_id, 2, "menu img v2")
    _ensure_strip(automation, image_id)

    _pointer_contextmenu(automation, f'[data-version-id="{img_v1["id"]}"]')
    _wait_menu(automation)
    assert dom.text_of(automation, "[data-testid=version-context-apply]") == "应用配置"
    assert _menu_disabled_map(automation) == {"version-context-preview": False, "version-context-switch": False, "version-context-apply": False, "version-context-branch": False, "version-context-delete": False}
    seq = automation.eval(
        "return [...document.querySelectorAll('[data-testid=version-context-menu] [role=menuitem],[data-testid=version-context-menu] [role=separator]')]"
        ".map(el=>el.getAttribute('role')==='separator'?'separator':el.getAttribute('data-testid'));"
    )
    assert seq == ["version-context-preview", "separator", "version-context-switch", "version-context-apply", "version-context-branch", "separator", "version-context-delete"], seq
    dom.press_escape(automation, "[data-testid=version-context-menu]")
    harness.wait_for(automation, f"return !document.querySelector('[data-testid=version-context-menu]')&&Boolean(document.activeElement?.closest('[data-version-id=\"{img_v1['id']}\"]'));", "menu escape focus return")

    _press_shift_f10(automation, f'[data-version-id="{img_v2["id"]}"]')
    _wait_menu(automation)
    assert _menu_disabled_map(automation) == {"version-context-preview": False, "version-context-switch": True, "version-context-apply": False, "version-context-branch": False, "version-context-delete": True}
    dom.press_escape(automation, "[data-testid=version-context-menu]")
    dom.wait_selector(automation, "[data-testid=version-context-menu]", "menu close", absent=True)

    _press_shift_f10(automation, f'[data-version-id="{img_v1["id"]}"]')
    _wait_menu(automation)
    dom.click(automation, "[data-testid=version-context-switch]")
    dom.wait_selector(automation, "[data-testid=version-switch-apply-checkbox]", "menu switch dialog")
    dom.click(automation, "[data-testid=version-switch-confirm]")
    harness.wait_until(lambda: dom.get_node(automation, image_id)["selected_version_id"] == img_v1["id"], "menu switch to v1")
    assert dom.config_prompt_text(dom.get_config(automation, image_id)) == "图片版本二"

    _open_config(automation, image_id)
    dom.set_prompt(automation, "切换后保留的草稿")
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "切换后保留的草稿", "config preserved")
    _ensure_strip(automation, image_id)
    _press_shift_f10(automation, f'[data-version-id="{img_v2["id"]}"]')
    _wait_menu(automation)
    dom.click(automation, "[data-testid=version-context-apply]")
    _handle_config_overwrite(automation, "版本 V2", "version menu apply overwrite", ("切换后保留的草稿", "图片版本二"), accept=True)
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == "图片版本二", "menu apply config")
    assert dom.get_node(automation, image_id)["selected_version_id"] == img_v1["id"]

    v1_sel = f'[data-version-id="{img_v1["id"]}"] .version-thumbnail-select'
    v2_sel = f'[data-version-id="{img_v2["id"]}"] .version-thumbnail-select'
    _ensure_strip(automation, image_id)
    _pointer_version_click(automation, v2_sel)
    assert not dom.exists(automation, "[data-testid=version-switch-dialog]")
    dom.press_escape(automation, ".ticket-canvas")
    dom.wait_selector(automation, f"[data-testid=version-strip-{image_id}]", "escape closes strip", absent=True)
    time.sleep(0.75)
    assert not dom.exists(automation, "[data-testid=version-switch-dialog]")

    _ensure_strip(automation, image_id)
    _pointer_version_click(automation, v2_sel)
    dom.wait_selector(automation, "[data-testid=version-switch-dialog]", "single click delayed switch", timeout=5.0)
    assert not dom.exists(automation, "[data-testid=media-viewer]") and dom.get_node(automation, image_id)["selected_version_id"] == img_v1["id"]
    dom.press_escape(automation, "[data-testid=version-switch-dialog]")
    harness.wait_for(automation, f"return !document.querySelector('[data-testid=version-switch-dialog]')&&Boolean(document.activeElement?.closest('[data-version-id=\"{img_v2['id']}\"]'));", "cancel single click switch")

    _pointer_version_click(automation, v1_sel, double=True, interval_ms=300)
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "double click quick preview")
    st = _viewer_state(automation)
    assert st["status"].startswith("V1 / 共 2 版") and st["selected"] == "当前选用" and not st["hasUse"] and st["previousDisabled"] and not st["nextDisabled"], st
    dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "viewer metadata toggle")
    dom.click(automation, "[data-testid=viewer-metadata-toggle]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "viewer metadata panel")
    dom.press_key(automation, "[data-testid=media-viewer-stage]", "ArrowRight", focus=True)
    harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V2 / 共 2 版');", "viewer nav to V2")
    st = _viewer_state(automation)
    assert st["selected"] == "" and st["hasUse"] and not st["useDisabled"] and st["metadata"], st
    assert dom.get_node(automation, image_id)["selected_version_id"] == img_v1["id"]

    dom.click(automation, "[data-testid=viewer-use-version]")
    dom.wait_selector(automation, "[data-testid=version-switch-dialog]", "viewer use version confirm")
    assert not bool(automation.eval("return document.querySelector('[data-testid=version-switch-apply-checkbox]').getAttribute('aria-checked') === 'true';"))
    dom.click(automation, "[data-testid=version-switch-confirm]")
    harness.wait_until(lambda: dom.get_node(automation, image_id)["selected_version_id"] == img_v2["id"], "viewer use version applied")
    harness.wait_for(
        automation,
        "const v=document.querySelector('[data-testid=media-viewer]');return !document.querySelector('[data-testid=version-switch-dialog]')&&"
        "Boolean(v?.querySelector('[data-testid=viewer-metadata-panel]'))&&Boolean(v?.querySelector('[data-testid=viewer-version-selected]'))&&!v?.querySelector('[data-testid=viewer-use-version]');",
        "viewer metadata refreshed on use",
    )
    dom.press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(automation, "return !!document.querySelector('[data-testid=media-viewer]')&&!document.querySelector('[data-testid=viewer-metadata-panel]');", "viewer metadata escape layer")
    dom.press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(automation, f"return !document.querySelector('[data-testid=media-viewer]')&&Boolean(document.activeElement?.closest('[data-version-id=\"{img_v1['id']}\"]'));", "viewer close focus return")

    # 预置节点 B 配置，供锁定节点 A 只读面板外框 Ctrl+Z 撤回其栈顶操作
    _open_config(automation, video_id)
    dom.choose_model(automation, provider_id, "MiniMax-H3")
    dom.set_prompt(automation, "锁定基线提示词")
    dom.wait_config(automation, video_id, lambda d: dom.config_prompt_text(d) == "锁定基线提示词", "locked baseline prompt")
    dom.close_config(automation)
    dom.flush_pending(automation)

    _open_config(automation, image_id)
    dom.set_prompt(automation, LOCKED_PROMPT)
    dom.wait_config(automation, image_id, lambda d: dom.config_prompt_text(d) == LOCKED_PROMPT, "locked prompt")
    dom.click(automation, "[aria-label=生成]")
    assert fake.lock_started.wait(15), "locked generation did not reach provider"
    dom.wait_node_lock(automation, image_id, locked=True)

    # 节点 A 生成锁定只读时，在面板外框按 Ctrl+Z 仍可撤回节点 B 的栈顶操作
    dom.close_config(automation)
    _open_config(automation, video_id)
    dom.set_prompt(automation, "锁定期间节点B编辑")
    dom.wait_config(automation, video_id, lambda d: dom.config_prompt_text(d) == "锁定期间节点B编辑", "locked B edit")
    dom.close_config(automation)
    dom.flush_pending(automation)
    _open_config(automation, image_id)
    harness.wait_for(
        automation,
        f"const d=document.querySelector('[data-testid=node-configuration-dock]');return d?.dataset.nodeId==={json.dumps(image_id)}&&d.dataset.readOnly==='true';",
        "task-locked configuration panel readOnly",
    )
    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True, focus=True)
    dom.wait_config(automation, video_id, lambda d: dom.config_prompt_text(d) == "锁定基线提示词", "locked panel shell undo reverts other node")
    wait_clickable_undo_notice(automation, "编辑节点配置", "locked panel shell undo notice")
    dom.wait_node_lock(automation, image_id, locked=True)

    _ensure_strip(automation, image_id)
    _press_shift_f10(automation, f'[data-version-id="{img_v2["id"]}"]')
    _wait_menu(automation)
    assert _menu_disabled_map(automation) == {"version-context-preview": False, "version-context-switch": True, "version-context-apply": True, "version-context-branch": False, "version-context-delete": True}
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "locked viewer open")
    dom.press_key(automation, "[data-testid=media-viewer-stage]", "ArrowLeft", focus=True)
    harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V1 / 共 2 版');", "locked viewer V1")
    fake.release_lock.set()
    dom.wait_node_lock(automation, image_id, locked=False)
    harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V1 / 共 3 版')&&!!document.querySelector('[data-testid=viewer-use-version]');", "viewer follows completion")
    dom.press_key(automation, "[data-testid=media-viewer-stage]", "ArrowRight", focus=True)
    dom.press_key(automation, "[data-testid=media-viewer-stage]", "ArrowRight", focus=True)
    harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V3 / 共 3 版')&&!!document.querySelector('[data-testid=viewer-version-selected]');", "viewer V3 selected")
    dom.press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(automation, f"return !document.querySelector('[data-testid=media-viewer]')&&Boolean(document.activeElement?.closest('[data-version-id=\"{img_v2['id']}\"]'));", "locked viewer focus return")
    dom.close_config(automation)

    # 音频版本右键菜单、锚定删除确认与删至 1 版焦点回落主卡
    audio_menu_id = dom.add_node_at(automation, "audio", 760, 220)
    _open_config(automation, audio_menu_id)
    dom.choose_model(automation, provider_id, "speech-2.8-turbo")
    dom.set_prompt(automation, "菜单音频一")
    dom.wait_config(automation, audio_menu_id, lambda d: dom.config_prompt_text(d) == "菜单音频一", "menu audio v1")
    _generate_version(automation, audio_menu_id, 1, "menu audio v1")
    dom.set_prompt(automation, "菜单音频二")
    dom.wait_config(automation, audio_menu_id, lambda d: dom.config_prompt_text(d) == "菜单音频二", "menu audio v2")
    aud_v1, aud_v2 = _generate_version(automation, audio_menu_id, 2, "menu audio v2")
    dom.close_config(automation)

    dom.click(automation, f"[data-testid=version-trigger-{audio_menu_id}]")
    dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{audio_menu_id}]", "menu audio drawer")
    _pointer_version_click(automation, f'.audio-version-track[data-version-id="{aud_v1["id"]}"]', double=True)
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "audio viewer open")
    dom.press_key(automation, "[data-testid=media-viewer-stage]", "ArrowRight", focus=True)
    harness.wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V2 / 共 2 版');", "audio viewer V2")
    dom.press_escape(automation, "[data-testid=media-viewer-stage]")
    harness.wait_for(automation, f"return !document.querySelector('[data-testid=media-viewer]')&&Boolean(document.activeElement?.closest('[data-version-id=\"{aud_v1['id']}\"]'));", "audio viewer focus return")

    _press_shift_f10(automation, f'[data-version-id="{aud_v1["id"]}"]')
    _wait_menu(automation)
    dom.click(automation, "[data-testid=version-context-switch]")
    dom.wait_selector(automation, "[data-testid=version-switch-dialog]", "audio switch dialog")
    dom.click(automation, "[data-testid=version-switch-confirm]")
    harness.wait_until(lambda: dom.get_node(automation, audio_menu_id)["selected_version_id"] == aud_v1["id"], "audio menu switch")
    harness.wait_for(automation, f"return Boolean(document.activeElement?.closest('[data-version-id=\"{aud_v1['id']}\"]'));", "audio switch focus return")

    _press_shift_f10(automation, f'[data-version-id="{aud_v2["id"]}"]')
    _wait_menu(automation)
    dom.click(automation, "[data-testid=version-context-delete]")
    harness.wait_for(automation, "const d=document.querySelector('[data-testid=version-delete-dialog]');return Boolean(d)&&d.contains(document.activeElement);", "audio delete dialog")
    del_info = automation.eval(
        "const d=document.querySelector('[data-testid=version-delete-dialog]');"
        "return {title:d.querySelector('.version-dialog-title')?.textContent?.trim()??'',desc:d.querySelector('.version-dialog-description')?.textContent?.trim()??'',preview:Boolean(d.querySelector('[data-testid=version-delete-preview]'))};"
    )
    assert del_info == {"title": f"删除版本 V{aud_v2['version_number']}", "desc": "仅移除此生成版本记录，本项目素材本体仍会保留", "preview": True}, del_info
    dom.press_escape(automation, "[data-testid=version-delete-dialog]")
    harness.wait_for(automation, f"return !document.querySelector('[data-testid=version-delete-dialog]')&&Boolean(document.activeElement?.closest('[data-version-id=\"{aud_v2['id']}\"]'));", "audio delete escape focus")

    _press_shift_f10(automation, f'[data-version-id="{aud_v2["id"]}"]')
    _wait_menu(automation)
    dom.click(automation, "[data-testid=version-context-delete]")
    dom.wait_selector(automation, "[data-testid=version-delete-dialog]", "audio delete confirm dialog")
    dom.click(automation, "[data-testid=version-delete-confirm]")
    _wait_versions(automation, audio_menu_id, 1, "audio delete to 1")
    harness.wait_for(automation, f"return document.activeElement?.getAttribute('data-canvas-main-card')==={json.dumps(audio_menu_id)};", "audio last version delete focus fallback")


def _verify_delete_and_undo_recovery(
    automation: harness.Automation, project_id: str, provider_id: str, text_source: str, image_id: str, image_v5: dict[str, Any], temp_path: Path
) -> dict[str, str]:
    _select_box(automation, [text_source, image_id])
    harness.wait_for(automation, f"return ['{text_source}','{image_id}'].every(id=>document.querySelector('[data-id=\"'+id+'\"]').classList.contains('selected'));", "batch select")
    dom.canvas_key(automation, "Delete")
    harness.wait_for(automation, f"return !document.querySelector('[data-id=\"{text_source}\"]')&&!document.querySelector('[data-id=\"{image_id}\"]');", "batch delete")
    assert not dom.canvas_edges(automation) and any(a["id"] == image_v5["output_asset_id"] for a in dom.mygo_call(automation, "Assets.ListProjectAssets", project_id))
    dom.canvas_key(automation, "z", control=True)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{text_source}\"]')&&!!document.querySelector('[data-id=\"{image_id}\"]')&&!!document.querySelector('.react-flow__edge[data-id=\"{text_source}->{image_id}\"]');",
        "batch undo restore",
    )
    img_rec = dom.get_node(automation, image_id)
    assert img_rec["selected_version_id"] == image_v5["id"] and img_rec["current_asset_id"] == image_v5["output_asset_id"]
    img_config = dom.get_config(automation, image_id)
    assert dom.config_prompt_text(img_config) == "版本五提示词" and any(s["kind"] == "node_reference" and s["source_node_id"] == text_source for s in img_config["references"])

    restore_node = dom.add_node_at(automation, "image", 300, 670)
    _open_config(automation, restore_node)
    dom.choose_model(automation, provider_id, "image-01")
    dom.set_prompt(automation, "待恢复节点")
    dom.wait_config(automation, restore_node, lambda d: dom.config_prompt_text(d) == "待恢复节点", "restore node prompt")
    _generate_version(automation, restore_node, 1, "restore node v1")
    dom.click_text(automation, ".configuration-mode-tabs button", "参考生图")
    dom.wait_config(automation, restore_node, lambda d: d["input_mode"] == "reference", "restore node ref mode")
    dom.close_config(automation)

    spare_node = dom.add_node_at(automation, "image", 650, 670)
    spare_asset = dom.import_node_media(automation, spare_node, write_png(temp_path / "media" / "spare-ref.png", 160, 90, (143, 92, 63)))
    _open_config(automation, restore_node)
    dom.click(automation, "[aria-label=添加参考素材]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "ref picker")
    dom.click(automation, "[data-testid=reference-tab-project]")
    dom.wait_selector(automation, f"[data-testid=reference-asset-{spare_asset}]", "spare project asset")
    dom.click(automation, f"[data-testid=reference-asset-{spare_asset}]")
    dom.wait_config(automation, restore_node, lambda d: any(r["kind"] == "independent_asset" and r["asset_id"] == spare_asset for r in d["references"]), "restore node spare ref")
    dom.close_config(automation)
    _select_box(automation, [restore_node, spare_node])
    harness.wait_for(automation, f"return ['{restore_node}','{spare_node}'].every(id=>document.querySelector('[data-id=\"'+id+'\"]').classList.contains('selected'));", "select restore batch")
    dom.canvas_key(automation, "Delete")
    harness.wait_for(automation, f"return !document.querySelector('[data-id=\"{restore_node}\"]')&&!document.querySelector('[data-id=\"{spare_node}\"]');", "delete restore batch")
    _delete_project_asset(automation, spare_asset)
    dom.canvas_key(automation, "z", control=True)
    dom.wait_selector(automation, f'[data-id="{restore_node}"]', "best effort restore")
    assert not dom.exists(automation, f'[data-id="{spare_node}"]')
    assert all(s.get("asset_id") != spare_asset for s in dom.get_config(automation, restore_node)["references"])
    harness.wait_for(automation, "const n=document.querySelector('[data-testid=canvas-notice]')?.textContent??'';return n.includes('已恢复')&&n.includes('跳过');", "best effort notice")

    pure_node = dom.add_node_at(automation, "image", 960, 720)
    pure_asset = dom.import_node_media(automation, pure_node, write_png(temp_path / "media" / "pure-media.png", 320, 180, (67, 114, 87)))
    dom.node_context(automation, pure_node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{pure_node}"]', "delete pure node", absent=True)
    _delete_project_asset(automation, pure_asset)
    dom.canvas_key(automation, "z", control=True)
    harness.wait_for(automation, "return document.querySelector('[data-testid=canvas-notice]')?.textContent.includes('素材已删除，无法撤销');", "pure media restore rejected")
    assert not dom.exists(automation, f'[data-id="{pure_node}"]')
    return {"restore_node": restore_node, "pure_node": pure_node}


def run(ctx: harness.SuiteContext) -> None:
    """运行域 7 桌面无头验收（多版本、查看器快览导航、音频抢占、统一项目时间线撤销与跨重启持久化）"""
    with _VersionSuiteProvider() as fake:
        try:

            def run_first(automation: harness.Automation, _window: int, pid: int, temp_path: Path, env: dict[str, str]) -> dict[str, Any]:
                project_id = dom.create_project(automation, "多版本与查看器验收")
                provider_id = _ensure_minimax(automation, fake.base_url)
                dom.click(automation, "[data-testid=zoom-level]")
                harness.wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)-1)<0.01;", "zoom 1.0")

                db_path = db.database_path_for_pid(pid)
                audio_id, audio_versions = _verify_audio_drawer_and_preemption(automation, provider_id, temp_path, env, ctx, db_path)
                img_state = _verify_image_versions_and_undo(automation, fake, project_id, provider_id, temp_path, env, ctx)
                undo_state = _verify_delete_and_undo_recovery(
                    automation, project_id, provider_id, img_state["text_source"], img_state["image_id"], img_state["image_v5"], temp_path
                )

                dom.flush_pending(automation)
                ctx.capture_scene(automation, "04-before-restart.png")
                _verify_pointer_viewer_and_menus(automation, fake, db.database_path_for_pid(pid), temp_path)

                dom.flush_pending(automation)
                automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true;")
                automation.menu("文件", "退出 Kurobako")
                return {
                    "project": project_id,
                    "audio": audio_id,
                    "audio_versions": [v["id"] for v in audio_versions],
                    "image": img_state["image_id"],
                    "text": img_state["text_source"],
                    "selected_version": img_state["image_v5"]["id"],
                    "current_asset": img_state["image_v5"]["output_asset_id"],
                    **undo_state,
                }

            def run_restart(automation: harness.Automation, _window: int, _pid: int, state: dict[str, Any], _temp_path: Path, _env: dict[str, str]) -> None:
                dom.open_project(automation, state["project"])
                dom.wait_selector(automation, f'[data-id="{state["image"]}"]', "restart image node")
                dom.wait_selector(automation, f'[data-id="{state["text"]}"]', "restart text node")

                versions = _node_versions(automation, state["image"])
                assert [v["version_number"] for v in versions] == [5] and [v["id"] for v in versions] == [state["selected_version"]], versions
                rec = dom.get_node(automation, state["image"])
                assert rec["selected_version_id"] == state["selected_version"] and rec["current_asset_id"] == state["current_asset"] and rec["next_version_number"] == 6
                assert dom.config_prompt_text(dom.get_config(automation, state["image"])) == "版本五提示词"
                assert f"{state['text']}->{state['image']}" in dom.canvas_edges(automation)
                assert any(r["source_node_id"] == state["text"] for r in rec["node_references"])
                assert dom.exists(automation, f'[data-id="{state["restore_node"]}"]') and not dom.exists(automation, f'[data-id="{state["pure_node"]}"]')

                assert [v["id"] for v in _node_versions(automation, state["audio"])] == state["audio_versions"]
                dom.wait_selector(automation, f"[data-testid=version-trigger-{state['audio']}]", "restart audio version trigger")
                dom.click(automation, "[data-testid=zoom-fit]")
                time.sleep(0.35)
                assert not dom.exists(automation, f"[data-testid=version-trigger-{state['image']}]")
                dom.click(automation, f"[data-testid=version-trigger-{state['audio']}]")
                dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{state['audio']}]", "restart audio version drawer")
                time.sleep(0.25)
                ctx.capture_screenshot(automation)
                dom.flush_pending(automation)
                automation.eval("window.__kurobakoE2EConfirmQuit=()=>true;return true;")
                automation.menu("文件", "退出 Kurobako")

            harness.run_two_phase_suite(
                ctx,
                run_first,
                run_restart,
            )
            _verify_short_viewport_feedback(ctx, fake.base_url)
        finally:
            fake.release_lock.set()


def _verify_short_viewport_feedback(ctx: harness.SuiteContext, provider_url: str) -> None:
    def _flow(automation: harness.Automation, _w: int, _p: int, temp_path: Path, _env: dict[str, str]) -> None:
        project = dom.create_project(automation, "Short Receipt 860x560")
        provider_id = _ensure_minimax(automation, provider_url)
        img_id = dom.add_node_at(automation, "image", 240, 40)
        _open_config(automation, img_id)
        dom.choose_model(automation, provider_id, "image-01")
        dom.set_prompt(automation, "短视口版本一")
        dom.wait_config(automation, img_id, lambda d: dom.config_prompt_text(d) == "短视口版本一", "short v1 prompt")
        versions = _generate_version(automation, img_id, 1, "short v1")
        dom.set_prompt(automation, "短视口版本二")
        dom.wait_config(automation, img_id, lambda d: dom.config_prompt_text(d) == "短视口版本二", "short v2 prompt")
        versions = _generate_version(automation, img_id, 2, "short v2")
        dom.set_prompt(automation, "短视口待覆盖配置")
        dom.wait_config(automation, img_id, lambda d: dom.config_prompt_text(d) == "短视口待覆盖配置", "short pending prompt")

        _ensure_strip(automation, img_id)
        _el_click(automation, f"[data-testid=version-apply-{versions[0]['id']}]")
        _handle_config_overwrite(automation, "版本 V1", "short apply v1", ("短视口待覆盖配置", "短视口版本一"), accept=True)
        dom.wait_selector(automation, "[data-testid=config-apply-notice]", "short receipt")

        automation.eval(
            "(()=>{const h=window.webkit.messageHandlers.mygo,orig=h.postMessage.bind(h);"
            "h.postMessage=(msg)=>{try{const p=JSON.parse(msg.slice(msg.indexOf('{')));"
            "if(p.m==='Nodes.PreviewConfigOverwrite'){h.postMessage=orig;window.__mygo.receive([{t:'reply',k:p.k,id:p.id,ok:false,e:'short viewport preview fail'}]);return;}}catch{}return orig(msg);};return true;})()"
        )
        _el_click(automation, f"[data-testid=version-apply-{versions[1]['id']}]")
        dom.wait_selector(automation, "[data-testid=version-apply-error]", "short apply error")
        harness.wait_for(
            automation,
            "const r=s=>document.querySelector(s)?.getBoundingClientRect(),"
            "settled=s=>{const e=document.querySelector(s);return Boolean(e)&&e.getAnimations().every(a=>a.playState!=='running');},"
            "dk=r('[data-testid=node-configuration-dock]'),fb=r('[data-testid=canvas-bottom-feedback]');"
            "return Boolean(dk&&fb)&&dk.bottom<=fb.top-8&&settled('[data-testid=version-apply-error]')&&settled('[data-testid=config-apply-notice]');",
            "short viewport error layout settled",
        )
        layout = automation.eval(
            "const r=s=>document.querySelector(s)?.getBoundingClientRect()||null;"
            "document.querySelector('[data-testid=configuration-generate]')?.scrollIntoView({block:'nearest'});"
            "await new Promise(requestAnimationFrame);"
            "const dk=r('[data-testid=node-configuration-dock]'),fb=r('[data-testid=canvas-bottom-feedback]'),"
            "bar=r('[data-testid=canvas-view-controls]'),gen=r('[data-testid=configuration-generate]'),"
            "err=r('[data-testid=version-apply-error]'),nt=r('[data-testid=config-apply-notice]'),"
            "undo=r('[data-testid=undo-config-apply]'),errClose=r('[data-testid=dismiss-version-apply-error]');"
            "const hit=(rc,sel)=>Boolean(rc&&document.elementFromPoint(rc.left+rc.width/2,rc.top+rc.height/2)?.closest(sel));"
            "return {vw:innerWidth,vh:innerHeight,dkB:dk.bottom,fbT:fb.top,fbB:fb.bottom,barT:bar.top,barB:bar.bottom,"
            "errT:err.top,errB:err.bottom,ntT:nt.top,ntB:nt.bottom,genB:gen.bottom,hitGen:hit(gen,'[data-testid=configuration-generate]'),"
            "hitUndo:hit(undo,'[data-testid=undo-config-apply]'),hitErrClose:hit(errClose,'[data-testid=dismiss-version-apply-error]'),hitBar:hit(bar,'[data-testid=canvas-view-controls]')};"
        )
        assert layout["vw"] == 860 and layout["vh"] == 560, layout
        assert layout["dkB"] <= layout["fbT"] - 8 and layout["fbB"] <= layout["barT"] - 8 and layout["barB"] <= layout["vh"] - 8, layout
        assert abs(layout["errT"] - layout["ntT"]) <= 1 and abs(layout["errB"] - layout["ntB"]) <= 1, layout
        assert layout["genB"] <= layout["dkB"] + 0.5, layout
        assert layout["hitGen"] and layout["hitUndo"] and layout["hitErrClose"] and layout["hitBar"], layout
        ctx.capture_scene(automation, "07-short-viewport-bottom-feedback.png")
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")

    harness.run_two_phase_suite(ctx, _flow, None, content_size="860x560")
