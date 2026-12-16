"""域 4：服务商管理、模型与音色发现、生成面板锚定、参考拖拽排序、保存门禁与窄视口布局"""

from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess
import time
from typing import Any

from e2e import db, dom, fake_provider, media_fixtures, undo_flow
from e2e.harness import Automation, SuiteContext, run_two_phase_suite, wait_for
from e2e.remote_desktop import KEY_ENTER, RemoteDesktopSession

LONG_MEDIA_PROVIDER = "跨区域低延迟官方媒体服务商完整可读超长名称验收账号"


def _create_provider(
    automation: Automation,
    name: str,
    *,
    track: str = "text",
    protocol: str = "openai_chat",
    base_url: str = "",
    api_key: str = "e2e-key",
    manual_models: list[str] | None = None,
) -> dict[str, Any]:
    if track == "media" and base_url:
        return dom.mygo_call(
            automation,
            "Generation.CreateProvider",
            {
                "name": name,
                "track": "media",
                "preset_id": "minimax",
                "site_id": "cn",
                "protocol": "",
                "base_url": base_url,
                "api_key": api_key,
                "manual_models": [],
            },
        )
    dom.open_provider_manager(automation)
    dom.click(automation, "[data-testid=provider-new-button]")
    if dom.exists(automation, "[data-testid=provider-dirty-dialog][data-open]"):
        dom.click(automation, "[data-testid=provider-dirty-discard]")
        dom.wait_selector(automation, "[data-testid=provider-dirty-dialog][data-open]", "discard dirty", absent=True)
    dom.set_input(automation, "provider-name-input", name)
    if track == "text":
        dom.click(automation, "[data-testid=provider-track-text]")
        dom.click(automation, "[data-testid=provider-custom]")
        dom.set_select(automation, "provider-protocol", protocol)
    if base_url:
        dom.set_input(automation, "provider-base-url-input", base_url)
    dom.set_input(automation, "provider-api-key-input", api_key)
    for model in manual_models or []:
        dom.set_input(automation, "provider-manual-model-input", model)
        dom.click(automation, "[data-testid=provider-add-manual-model]")
    dom.click(automation, "[data-testid=provider-save-button]")
    wait_for(automation, f"return (await window.mygo.call('Generation.ListProviders')).some(p=>p.name==={json.dumps(name)});", f"save {name}")
    return next(p for p in dom.mygo_call(automation, "Generation.ListProviders") if p["name"] == name)


def _open_reference_picker(automation: Automation) -> None:
    dom.click(automation, "[aria-label=添加参考素材]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker")


def _choose_picker_asset(automation: Automation, asset_id: str) -> None:
    dom.click(automation, f"[data-testid=reference-asset-{asset_id}]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker close", absent=True)


def _assert_add_open(automation: Automation) -> None:
    """媒体配额已满或模式只接受部分类型时，+ 仍应打开四来源参考拾取器"""
    disabled = automation.eval(
        "const b=document.querySelector('[data-testid=reference-slot-add]');if(!b)throw new Error('missing add trigger');"
        "const disabled=b.disabled;b.click();return disabled;"
    )
    assert disabled is False
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker")
    assert dom.count(automation, "[data-testid^=reference-tab-]") == 4
    dom.press_escape(automation, "[data-testid=reference-picker-dialog]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "reference picker close", absent=True)


def _assert_blocked_candidate(automation: Automation, tab: str, asset_id: str, rejection: str) -> None:
    _open_reference_picker(automation)
    dom.click(automation, f"[data-testid=reference-tab-{tab}]")
    dom.wait_selector(automation, f"[data-testid=reference-asset-{asset_id}]", "blocked picker candidate")
    state = automation.eval(
        f"const c=document.querySelector('[data-testid=reference-asset-{asset_id}]');c.focus();"
        "const db=c.getAttribute('aria-describedby'),r=db?document.getElementById(db)?.textContent?.trim()??'':'';c.click();"
        "return {foc:document.activeElement===c,dis:c.getAttribute('aria-disabled'),r,dialog:!!document.querySelector('[data-testid=reference-picker-dialog]')};"
    )
    assert state["foc"] and state["dis"] == "true" and rejection in state["r"] and state["dialog"], state
    dom.press_escape(automation, "[data-testid=reference-picker-dialog]")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "blocked picker close", absent=True)


def _select_reference_with_keyboard(automation: Automation, env: dict[str, str], asset_id: str) -> None:
    with RemoteDesktopSession(env) as rd:
        for _ in range(3):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.15)
        focused = automation.eval(
            f"const c=document.querySelector('[data-testid=reference-asset-{asset_id}]');if(!c)return false;c.focus();"
            "return document.activeElement===c;"
        )
        assert focused, "blocked reference candidate is not focusable"
        rd.press_keycode(KEY_ENTER)


def _drag_slot_hold(
    automation: Automation,
    source: int,
    target: int,
    *,
    offset_x: float = 0.0,
    offset_y: float = 0.0,
    pointer_id: int = 19,
    settle_target: bool = False,
) -> dict[str, Any]:
    settle_expr = (
        "&&Math.abs(new DOMMatrixReadOnly(getComputedStyle(t).transform).m41-(sr.left-tr.left))<0.5"
        if settle_target
        else ""
    )
    state = automation.eval(
        f"const s=document.querySelector('[data-testid=reference-slot-{source}]'),t=document.querySelector('[data-testid=reference-slot-{target}]');"
        "if(!s||!t)throw new Error('missing slots');"
        "const settled=()=>[s,t].every(x=>getComputedStyle(x).transform==='none');"
        "const d0=performance.now()+2000;while(!settled()&&performance.now()<d0)await new Promise(r=>requestAnimationFrame(r));"
        f"const sr=s.getBoundingClientRect(),tr=t.getBoundingClientRect(),sx=sr.left+sr.width/2,sy=sr.top+sr.height/2,tx=tr.left+tr.width/2+({offset_x}),ty=tr.top+tr.height/2+({offset_y});"
        f"const b={{bubbles:true,cancelable:true,pointerId:{pointer_id},pointerType:'mouse',isPrimary:true}};"
        "s.dispatchEvent(new PointerEvent('pointerdown',{...b,button:0,buttons:1,clientX:sx,clientY:sy}));"
        "for(let i=1;i<=8;i++){document.dispatchEvent(new PointerEvent('pointermove',{...b,buttons:1,clientX:sx+(tx-sx)*i/8,clientY:sy+(ty-sy)*i/8}));"
        "await new Promise(r=>requestAnimationFrame(r));await new Promise(r=>setTimeout(r,16));}"
        "const atTarget=()=>{const ov=document.querySelector('.reference-slot-drag-overlay');if(!ov?.parentElement)return false;"
        "const mo=new DOMMatrixReadOnly(ov.parentElement.style.transform||'none'),ms=new DOMMatrixReadOnly(s.style.transform||'none');"
        f"return Math.abs(mo.m41-(tx-sx))<1&&Math.abs(mo.m42-(ty-sy))<1&&Math.abs(ms.m41-(tr.left-sr.left))<1{settle_expr};}};"
        "const d1=performance.now()+2000;while(!atTarget()&&performance.now()<d1)await new Promise(r=>requestAnimationFrame(r));"
        "const ov=document.querySelector('.reference-slot-drag-overlay');"
        "const rm=t.querySelector('.reference-slot-remove');"
        "return {ready:atTarget(),tx,ty,hasOverlay:!!ov,hasLinked:!!ov?.querySelector('[role=img][aria-label=\"画布连线引用\"]'),"
        "overlayPointerEvents:ov?.parentElement?getComputedStyle(ov.parentElement).pointerEvents:'',"
        "removeClassSuppressed:rm?!rm.className.includes('group-hover:opacity-100'):false};"
    )
    if not state["ready"]:
        automation.eval(
            f"document.dispatchEvent(new PointerEvent('pointercancel',{{bubbles:true,cancelable:true,pointerId:{pointer_id},pointerType:'mouse',isPrimary:true,button:0,buttons:0,clientX:{state['tx']},clientY:{state['ty']}}}));return true;"
        )
        raise AssertionError(f"slot {source} did not reach {target}: {state}")
    return state


def _release_drag_and_probe(automation: Automation, count: int, tx: float, ty: float, *, pointer_id: int = 19) -> dict[str, Any]:
    return automation.eval(
        f"const b={{bubbles:true,cancelable:true,pointerId:{pointer_id},pointerType:'mouse',isPrimary:true,button:0,buttons:0,clientX:{tx},clientY:{ty}}};"
        "document.dispatchEvent(new PointerEvent('pointerup',b));"
        "await new Promise(r=>requestAnimationFrame(r));"
        f"const idx=Array.from({{length:{count}}},(_,i)=>i+1);"
        "const slots=idx.map(i=>document.querySelector(`[data-testid=reference-slot-${i}]`));"
        "const ovs=[...document.querySelectorAll('.reference-slot-drag-overlay')];"
        "const ov=ovs[0]??null;"
        "return {assets:slots.map(el=>el?.dataset.slotAsset??null),"
        "captions:idx.map(i=>document.querySelector(`[data-testid=reference-slot-${i}-caption]`)?.textContent?.trim()??''),"
        "transforms:slots.map(el=>el?getComputedStyle(el).transform:''),"
        "hasOverlay:!!ov,overlayCount:ovs.length,"
        "overlayPointerEvents:ov?.parentElement?getComputedStyle(ov.parentElement).pointerEvents:'',"
        "overlayHasLinked:!!ov?.querySelector('[role=img][aria-label=\"画布连线引用\"]')};"
    )


def _assert_config_roundtrip(actual: dict[str, Any], expected: dict[str, Any]) -> None:
    assert actual["prompt"] == expected["prompt"], (actual["prompt"], expected["prompt"])
    for field in ("id", "kind", "source_node_id", "asset_id", "role"):
        assert [s.get(field) for s in actual["references"]] == [s.get(field) for s in expected["references"]], field


def _assert_slot_captions(captions: list[str], image_name: str, label: str) -> None:
    """通用参考槽位脚标显示来源可读名并按 54px 可用宽度中间截断，不再显示图N"""
    assert len(captions) == 5 and all(captions) and captions.count(image_name) == 3, (label, captions)
    assert sum(c.startswith("repl") for c in captions) == 1 and any(c.endswith("ent") for c in captions), (label, captions)
    assert sum(c.startswith("drop") for c in captions) == 1 and any(c.endswith("ref") for c in captions), (label, captions)
    assert all(not c.startswith("图") for c in captions), (label, captions)


def _release_eccentric_and_redrag(
    automation: Automation, count: int, first_tx: float, first_ty: float, second_source: int, second_target: int
) -> dict[str, Any]:
    """偏心释放后首帧断言落位动画存在，并在落位结束前立即二次起拖，校验全程浮层数量 <= 1 且二次正常落位"""
    return automation.eval(
        f"const b1={{bubbles:true,cancelable:true,pointerId:19,pointerType:'mouse',isPrimary:true,button:0,buttons:0,clientX:{first_tx},clientY:{first_ty}}};"
        "document.dispatchEvent(new PointerEvent('pointerup',b1));"
        "await new Promise(r=>requestAnimationFrame(r));"
        f"const idx=Array.from({{length:{count}}},(_,i)=>i+1);"
        "const readSlots=()=>idx.map(i=>document.querySelector(`[data-testid=reference-slot-${i}]`));"
        "const readCaptions=()=>idx.map(i=>document.querySelector(`[data-testid=reference-slot-${i}-caption]`)?.textContent?.trim()??'');"
        "const ovs1=[...document.querySelectorAll('.reference-slot-drag-overlay')];"
        "const ov1=ovs1[0]??null;"
        "const dist=(a,b)=>a&&b?Math.hypot(a.left-b.left,a.top-b.top):0;"
        f"const target1Rect=document.querySelector('[data-testid=reference-slot-{second_source}]')?.getBoundingClientRect()??null;"
        "const first={assets:readSlots().map(el=>el?.dataset.slotAsset??null),captions:readCaptions(),"
        "hasOverlay:!!ov1,overlayCount:ovs1.length,"
        "overlayDistToTarget:dist(ov1?.getBoundingClientRect()??null,target1Rect),"
        "overlayPointerEvents:ov1?.parentElement?getComputedStyle(ov1.parentElement).pointerEvents:'',"
        "overlayHasLinked:!!ov1?.querySelector('[role=img][aria-label=\"画布连线引用\"]')};"
        f"const s2=document.querySelector('[data-testid=reference-slot-{second_source}]'),t2=document.querySelector('[data-testid=reference-slot-{second_target}]');"
        "if(!s2||!t2)throw new Error('missing second drag slots');"
        "const sr2=s2.getBoundingClientRect(),tr2=t2.getBoundingClientRect();"
        "const sx2=sr2.left+sr2.width/2,sy2=sr2.top+sr2.height/2,tx2=tr2.left+tr2.width/2-14,ty2=tr2.top+tr2.height/2+8;"
        "const b2={bubbles:true,cancelable:true,pointerId:21,pointerType:'mouse',isPrimary:true};"
        "let maxOverlayCount=ovs1.length;"
        "const track=()=>maxOverlayCount=Math.max(maxOverlayCount,document.querySelectorAll('.reference-slot-drag-overlay').length);"
        "s2.dispatchEvent(new PointerEvent('pointerdown',{...b2,button:0,buttons:1,clientX:sx2,clientY:sy2}));track();"
        "document.dispatchEvent(new PointerEvent('pointermove',{...b2,buttons:1,clientX:sx2-8,clientY:sy2}));track();"
        "await new Promise(r=>requestAnimationFrame(r));track();"
        "for(let i=1;i<=6;i++){document.dispatchEvent(new PointerEvent('pointermove',{...b2,buttons:1,clientX:sx2+(tx2-sx2)*i/6,clientY:sy2+(ty2-sy2)*i/6}));"
        "track();await new Promise(r=>requestAnimationFrame(r));track();}"
        "const atTarget2=()=>{const ov=document.querySelector('.reference-slot-drag-overlay');if(!ov?.parentElement)return false;"
        "const mo=new DOMMatrixReadOnly(ov.parentElement.style.transform||'none'),ms=new DOMMatrixReadOnly(s2.style.transform||'none');"
        "return Math.abs(mo.m41-(tx2-sx2))<1&&Math.abs(mo.m42-(ty2-sy2))<1&&Math.abs(ms.m41-(tr2.left-sr2.left))<1;};"
        "const d2=performance.now()+2000;while(!atTarget2()&&performance.now()<d2){await new Promise(r=>requestAnimationFrame(r));track();}"
        "const ready2=atTarget2();"
        "document.dispatchEvent(new PointerEvent('pointerup',{...b2,button:0,buttons:0,clientX:tx2,clientY:ty2}));"
        "await new Promise(r=>requestAnimationFrame(r));track();"
        "const ovs2=[...document.querySelectorAll('.reference-slot-drag-overlay')];"
        "const ov2=ovs2[0]??null;"
        f"const target2Rect=document.querySelector('[data-testid=reference-slot-{second_target}]')?.getBoundingClientRect()??null;"
        "const distStart=dist(ov2?.getBoundingClientRect()??null,target2Rect);"
        "await new Promise(r=>setTimeout(r,55));await new Promise(r=>requestAnimationFrame(r));"
        "const ov2Mid=document.querySelector('.reference-slot-drag-overlay');"
        "const distMid=ov2Mid?dist(ov2Mid.getBoundingClientRect(),target2Rect):0;"
        "const second={ready:ready2,assets:readSlots().map(el=>el?.dataset.slotAsset??null),captions:readCaptions(),"
        "hasOverlay:!!ov2,overlayCount:ovs2.length,"
        "overlayDistStart:distStart,overlayDistMid:distMid,"
        "overlayPointerEvents:ov2?.parentElement?getComputedStyle(ov2.parentElement).pointerEvents:''};"
        "return {first,second,maxOverlayCount};"
    )


def _probe_fast_release_sibling_flip(automation: Automation, target: int) -> dict[str, Any]:
    """在兄弟槽位 200ms 过渡中途快速松手，校验释放首帧不回弹也不瞬跳并平滑收敛"""
    return automation.eval(
        f"const s1=document.querySelector('[data-testid=reference-slot-1]'),s2=document.querySelector('[data-testid=reference-slot-2]'),t=document.querySelector('[data-testid=reference-slot-{target}]');"
        "if(!s1||!s2||!t)throw new Error('missing flip slots');"
        "const settled=()=>[s1,s2,t].every(x=>getComputedStyle(x).transform==='none');"
        "const d0=performance.now()+2000;while(!settled()&&performance.now()<d0)await new Promise(r=>requestAnimationFrame(r));"
        "const s1BeforeLeft=s1.getBoundingClientRect().left,s2BeforeLeft=s2.getBoundingClientRect().left;"
        "const sr=s1.getBoundingClientRect(),tr=t.getBoundingClientRect(),sx=sr.left+sr.width/2,sy=sr.top+sr.height/2,tx=tr.left+tr.width/2,ty=tr.top+tr.height/2;"
        "const b={bubbles:true,cancelable:true,pointerId:23,pointerType:'mouse',isPrimary:true};"
        "s1.dispatchEvent(new PointerEvent('pointerdown',{...b,button:0,buttons:1,clientX:sx,clientY:sy}));"
        "document.dispatchEvent(new PointerEvent('pointermove',{...b,buttons:1,clientX:sx+8,clientY:sy}));"
        "await new Promise(r=>requestAnimationFrame(r));"
        "document.dispatchEvent(new PointerEvent('pointermove',{...b,buttons:1,clientX:tx,clientY:ty}));"
        "const midStart=performance.now();let midLeft=s2.getBoundingClientRect().left;"
        "while(performance.now()-midStart<160){await new Promise(r=>requestAnimationFrame(r));midLeft=s2.getBoundingClientRect().left;"
        "if(midLeft<s2BeforeLeft-6&&midLeft>s1BeforeLeft+12)break;}"
        "document.dispatchEvent(new PointerEvent('pointerup',{...b,button:0,buttons:0,clientX:tx,clientY:ty}));"
        "const commitStart=performance.now();"
        "while(s2.dataset.testid!=='reference-slot-1'&&performance.now()-commitStart<200){await new Promise(r=>setTimeout(r,0));}"
        "const firstFrameLeft=s2.getBoundingClientRect().left;"
        "const firstFrameRunningAnims=s2.getAnimations().filter(a=>a.playState==='running').length;"
        "const d1=performance.now()+1000;"
        "while(performance.now()<d1){if(Math.abs(s2.getBoundingClientRect().left-s1BeforeLeft)<=1&&getComputedStyle(s2).transform==='none')break;await new Promise(r=>requestAnimationFrame(r));}"
        "const settledLeft=s2.getBoundingClientRect().left;"
        "return {movedTestid:s2.dataset.testid,s1BeforeLeft,s2BeforeLeft,midLeft,firstFrameLeft,firstFrameRunningAnims,settledLeft,settledTransform:getComputedStyle(s2).transform};"
    )


def _measure_footer(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "const f=document.querySelector('[data-testid=configuration-footer]'),d=document.querySelector('[data-testid=node-configuration-dock]'),"
        "tr=document.querySelector('[data-testid=configuration-model-trigger]'),nm=document.querySelector('.configuration-model-name'),"
        "pv=document.querySelector('.configuration-model-provider'),gen=f.querySelector('[data-testid=configuration-generate]'),"
        "r=el=>el.getBoundingClientRect(),fr=r(f),cs=[...f.children].map(r);"
        "return {vw:innerWidth,vh:innerHeight,dw:r(d).width,dl:r(d).left,tl:r(tr).left,gl:gen?r(gen).left:0,"
        "fcw:f.clientWidth,fsw:f.scrollWidth,fch:f.clientHeight,fsh:f.scrollHeight,tw:r(tr).width,"
        "nw:r(nm).width,pw:pv?r(pv).width:0,singleLine:f.clientHeight<=40,"
        "within:cs.every(v=>v.bottom<=fr.bottom+1&&v.right<=fr.right+1)};"
    )


def _assert_stable_anchors(before: dict[str, Any], after: dict[str, Any], label: str) -> None:
    assert before["vw"] == after["vw"], (label, before, after)
    for k in ("dw", "dl", "tl", "gl"):
        assert abs(after[k] - before[k]) <= 1, (label, k, before, after)


def _verify_provider_manager(automation: Automation, stub: fake_provider.FakeProviderServer, db_path: Path, project: str, locked_node: str) -> dict[str, Any]:
    dom.real_click(automation, "[data-testid=hud-providers-button]")
    dom.wait_selector(automation, "[data-testid=provider-manager-dialog]", "provider dialog")
    dom.press_escape(automation, "[data-testid=provider-manager-dialog]")
    dom.wait_selector(automation, "[data-testid=provider-manager-dialog]", "provider dialog close", absent=True)

    # 桌面端媒体与 LLM 分类及服务类型切换时弹窗尺寸与位置保持稳定
    dom.open_provider_manager(automation)
    wait_for(
        automation,
        "const d=document.querySelector('[data-testid=provider-manager-dialog]');const s=d&&getComputedStyle(d);"
        "return !!s&&!d.hasAttribute('data-starting-style')&&(s.transform==='none'||s.transform==='matrix(1, 0, 0, 1, 0, 0)');",
        "provider dialog settled",
    )
    dom.click(automation, "[data-testid=provider-new-button]")
    box_js = (
        "const r=document.querySelector('[data-testid=provider-manager-dialog]').getBoundingClientRect();"
        "return {w:r.width,h:r.height,t:r.top,l:r.left};"
    )
    b_media = automation.eval(box_js)
    assert not dom.exists(automation, "[data-testid=provider-base-url-input]")
    dom.click(automation, "[data-testid=provider-track-text]")
    wait_for(automation, "return document.querySelector('[data-testid=provider-track-text]')?.getAttribute('aria-pressed')==='true';", "llm track")
    b_llm_custom = automation.eval(box_js)
    assert dom.exists(automation, "[data-testid=provider-protocol]") and dom.exists(automation, "[data-testid=provider-base-url-input]")
    dom.click(automation, "[data-testid=provider-preset-minimax]")
    dom.wait_selector(automation, "[data-testid=provider-site-cn]", "minimax site")
    b_llm_preset = automation.eval(box_js)
    assert not dom.exists(automation, "[data-testid=provider-protocol]") and not dom.exists(automation, "[data-testid=provider-base-url-input]")
    for label, box in (("llm-custom", b_llm_custom), ("llm-preset", b_llm_preset)):
        for k in ("w", "h", "t", "l"):
            assert abs(box[k] - b_media[k]) <= 1, (label, k, b_media, box)

    # 780px 单列切换与表单几何稳定性
    for _ in range(4):
        automation.menu("显示", "放大")
    wait_for(automation, "return innerWidth<780;", "narrow <780px")
    try:
        g0 = automation.eval(
            "const r=el=>document.querySelector(el).getBoundingClientRect();"
            "return {vw:innerWidth,lb:r('[data-testid=provider-list]').bottom,et:r('[data-testid=provider-editor]').top,"
            "pt:r('[data-testid=provider-preset-minimax]').top,ct:r('[data-testid=provider-custom]').top};"
        )
        assert g0["vw"] < 780 and g0["lb"] <= g0["et"] + 1, g0
        dom.click(automation, "[data-testid=provider-custom]")
        wait_for(automation, "return document.querySelector('[data-testid=provider-custom]')?.getAttribute('aria-pressed')==='true';", "custom text")
        g1 = automation.eval("const r=el=>document.querySelector(el).getBoundingClientRect();return {pt:r('[data-testid=provider-preset-minimax]').top,ct:r('[data-testid=provider-custom]').top};")
        assert abs(g0["pt"] - g1["pt"]) < 1 and abs(g0["ct"] - g1["ct"]) < 1, (g0, g1)
    finally:
        automation.menu("显示", "实际大小")
        wait_for(automation, "return innerWidth===1280&&innerHeight===860;", "restore 1280x860")

    manual_model = "manual-e2e-model-with-a-deliberately-long-identifier-for-footer"
    provider = _create_provider(
        automation, "跨区域低延迟文本服务商长名称验收节点", track="text", protocol="openai_chat", base_url=stub.base_url, api_key="stub-api-key", manual_models=[manual_model]
    )
    dom.click(automation, "[data-testid=provider-ping-button]")
    wait_for(automation, "return document.querySelector('[data-testid=provider-feedback]')?.textContent.includes('连通性测试成功');", "text ping")
    dom.click(automation, "[data-testid=provider-discover-models]")
    wait_for(automation, "return [...document.querySelectorAll('[data-testid=provider-model-list]')].some(l=>l.textContent.includes('remote-e2e-model'));", "discover models")
    summary = dom.mygo_call(automation, "Generation.GetProviderSummary", provider["id"])
    assert manual_model in summary["models"] and "remote-e2e-model" in summary["models"], summary

    # 未保存密钥修改 -> Ping 使用新密钥 -> 放弃确认恢复已保存状态
    dom.set_input(automation, "provider-api-key-input", "replacement-key")
    before_req = len(stub.requests)
    dom.click(automation, "[data-testid=provider-ping-button]")
    wait_for(automation, f"return !document.querySelector('[data-testid=provider-ping-button]')?.disabled;", "ping done")
    assert len(stub.requests) > before_req and stub.requests[-1]["authorization"] == "Bearer replacement-key"
    dom.click(automation, "[data-testid=provider-edit-shortcut]")
    dom.wait_selector(automation, "[data-testid=provider-dirty-dialog][data-open]", "dirty dialog")
    dom.click(automation, "[data-testid=provider-dirty-discard]")
    dom.wait_selector(automation, "[data-testid=provider-dirty-dialog][data-open]", "dirty closed", absent=True)
    assert automation.eval("return document.querySelector('[data-testid=provider-api-key-input]').value==='';")

    dom.set_input(automation, "provider-base-url-input", stub.base_url + "/moved")
    dom.click(automation, "[data-testid=provider-ping-button]")
    wait_for(automation, "return document.querySelector('[data-testid=provider-feedback]')?.textContent.includes('连通性测试成功');", "moved ping")
    assert stub.requests[-1]["path"] == "/moved/models" and stub.requests[-1]["authorization"] == "Bearer stub-api-key"
    dom.click(automation, "[data-testid=provider-save-button]")
    wait_for(automation, f"return (await window.mygo.call('Generation.GetProviderSummary',{json.dumps(provider['id'])})).base_url==={json.dumps(stub.base_url + '/moved')};", "moved save")

    # 删除确认二次点击
    temp = _create_provider(automation, "待删除服务商", base_url=stub.base_url, api_key="tmp", manual_models=["tmp-m"])
    dom.click(automation, f"[data-testid=provider-item-{temp['id']}]")
    dom.click(automation, "[data-testid=provider-delete-button]")
    wait_for(automation, "const b=document.querySelector('[data-testid=provider-delete-button]');return b?.dataset.confirming==='true'&&b.textContent.includes('确认删除');", "delete confirm")
    dom.click(automation, "[data-testid=provider-delete-button]")
    wait_for(automation, f"return !(await window.mygo.call('Generation.ListProviders')).some(p=>p.id==={json.dumps(temp['id'])});", "provider deleted")

    media_provider = _create_provider(automation, "MiniMax 验收账号", track="media", api_key="minimax-key")
    long_media = _create_provider(automation, LONG_MEDIA_PROVIDER, track="media", api_key="long-key")
    dom.close_provider_manager(automation)

    # generation_tasks 锁定连接字段与删除、密钥轮换同账号门禁
    with db.temporary_task_lock(db_path, project_id=project, node_id=locked_node, node_kind="video", status="queued", provider_id=media_provider["id"]):
        dom.open_provider_manager(automation)
        dom.wait_selector(automation, "[data-testid=provider-lock-refreshing]", "provider lock refresh settled", absent=True)
        dom.wait_selector(automation, f"[data-testid=provider-item-{media_provider['id']}] [data-testid=provider-lock]", "provider lock badge")
        dom.click(automation, f"[data-testid=provider-item-{media_provider['id']}]")
        assert automation.eval("return document.querySelector('[data-testid=provider-site-cn]').disabled&&document.querySelector('[data-testid=provider-delete-button]').disabled;")
        dom.set_input(automation, "provider-api-key-input", "rotated-key")
        dom.wait_selector(automation, "[data-testid=provider-confirm-same-account]", "same account gate")
        dom.click(automation, "[data-testid=provider-save-button]")
        wait_for(automation, "return document.querySelector('[data-testid=provider-feedback][role=alert]')?.textContent.includes('同一账号');", "same account error")
    dom.click(automation, "[aria-label=关闭服务商管理]")
    dom.wait_selector(automation, "[data-testid=provider-dirty-dialog][data-open]", "dirty on close")
    dom.click(automation, "[data-testid=provider-dirty-discard]")
    dom.wait_selector(automation, "[data-testid=provider-manager-dialog]", "manager close", absent=True)
    dom.open_provider_manager(automation)
    dom.wait_selector(automation, "[data-testid=provider-lock-refreshing]", "provider unlock refresh settled", absent=True)
    dom.wait_selector(automation, f"[data-testid=provider-item-{media_provider['id']}] [data-testid=provider-lock]", "provider lock badge cleared", absent=True)
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=provider-site-cn]')?.disabled&&!document.querySelector('[data-testid=provider-delete-button]')?.disabled;",
        "provider controls unlocked",
    )
    dom.close_provider_manager(automation)
    return {"text_provider": provider, "manual_model": manual_model, "media_provider_id": media_provider["id"], "long_media_id": long_media["id"]}


def _verify_voice_discovery_and_fallback(automation: Automation, stub: fake_provider.FakeProviderServer) -> None:
    vp1 = _create_provider(automation, "本地音色服务商", track="media", base_url=stub.base_url, api_key="voice-key")
    vp2 = _create_provider(automation, "本地音色服务商 B", track="media", base_url=stub.base_url, api_key="voice-key")
    dom.close_provider_manager(automation)

    audio = dom.add_node(automation, "audio")
    dom.open_config(automation, audio)
    dom.choose_model(automation, vp1["id"], "speech-2.8-turbo")
    dom.click(automation, "[data-testid=configuration-dynamic-voice_id]")
    dom.wait_selector(automation, "[data-testid=dynamic-option-popover]", "voice popover")
    dom.click(automation, "[data-testid=refresh-options-button]")
    wait_for(automation, "return [...document.querySelectorAll('.configuration-dynamic-options [role=option]')].some(o=>o.textContent.includes('Alice Stub Voice'));", "remote voice")
    assert stub.voice_refreshes >= 1
    dom.set_input(automation, "", "Alice", selector="[aria-label=搜索音色]")
    wait_for(automation, "return document.querySelector('.configuration-dynamic-status')?.textContent.includes('个匹配音色');", "voice search")
    dom.press_key(automation, "[aria-label=搜索音色]", "ArrowDown")
    wait_for(automation, "return !!document.querySelector('[aria-label=搜索音色]')?.getAttribute('aria-activedescendant');", "voice active")
    dom.press_key(automation, "[aria-label=搜索音色]", "Enter")
    dom.wait_config(automation, audio, lambda d: d["params"].get("voice_id") == "stub-voice-alice", "voice selected")

    dom.choose_model(automation, vp2["id"], "speech-2.8-turbo")
    dom.choose_model(automation, vp1["id"], "speech-2.8-turbo")
    dom.wait_config(automation, audio, lambda d: d["params"].get("voice_id") == "stub-voice-alice", "voice stash restore")

    stub.stop()
    dom.click(automation, "[data-testid=configuration-dynamic-voice_id]")
    dom.click(automation, "[data-testid=refresh-options-button]")
    wait_for(automation, "return document.querySelector('.configuration-option-note')?.textContent.includes('已使用缓存音色');", "voice cache fallback")
    dom.close_config(automation)
    dom.node_context(automation, audio, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{audio}"]', "voice audio cleanup", absent=True)


def _verify_config_dock_and_references(
    ctx: SuiteContext, automation: Automation, project: str, temp_path: Path, env: dict[str, str], media_provider_id: str, text_provider: dict[str, Any], manual_model: str
) -> tuple[str, str, str]:
    image = dom.add_node(automation, "image")
    video = dom.add_node(automation, "video")
    text = dom.add_node(automation, "text")
    dom.rename_node(automation, text, "来源文本")
    primary = media_fixtures.write_png(temp_path / "primary.png", 7, 3, (213, 103, 72))
    replacement = media_fixtures.write_png(temp_path / "replacement.png", 3, 5, (62, 123, 156))
    scene_mp4 = temp_path / "scene-config.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=0x355f6b:size=160x90:rate=24", "-t", "2", "-c:v", "libx264", str(scene_mp4)],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
    )
    source_asset = dom.import_node_media(automation, image, primary)
    video_asset = dom.mygo_call(automation, "Assets.ImportMediaFile", project, str(scene_mp4))

    dom.connect_nodes(automation, image, video)
    dom.wait_edges_and_refs(automation, 1, {video: 1})
    dom.open_config(automation, video)
    dom.click_text(automation, ".configuration-mode-tabs button", "文生视频")
    dom.wait_config(automation, video, lambda d: d.get("input_mode") == "text-to-video", "t2v mode")

    # 居中锚定与 <588px 窄底栏收缩
    geom = automation.eval(
        f"const n=document.querySelector('[data-id=\"{video}\"]').getBoundingClientRect(),"
        "dock=document.querySelector('[data-testid=node-configuration-dock]'),d=dock.getBoundingClientRect(),"
        "z=Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom);"
        "return {w:d.width,vw:innerWidth,tg:d.top-n.bottom,bg:n.top-d.bottom,cg:Math.abs((d.left+d.width/2)-(n.left+n.width/2)),placement:dock.dataset.placement,aboveGap:12+23*z};"
    )
    assert min(556, geom["vw"] - 32) <= geom["w"] <= geom["vw"] - 32 and geom["cg"] < 1.5, geom
    assert abs((geom["bg"] if geom["placement"] == "above" else geom["tg"]) - (geom["aboveGap"] if geom["placement"] == "above" else 12)) < 1.5, geom

    dom.close_config(automation)
    for _ in range(6):
        automation.menu("显示", "放大")
    wait_for(automation, "return innerWidth<588;", "narrow <588px")
    try:
        dom.open_config(automation, video)
        wait_for(automation, "const d=document.querySelector('[data-testid=node-configuration-dock]');return d&&Math.abs(d.getBoundingClientRect().width-Math.min(556,innerWidth-32))<=1;", "narrow dock", timeout=5.0)
        nm = _measure_footer(automation)
        assert nm["singleLine"] and nm["fsw"] <= nm["fcw"] + 1, nm
    finally:
        dom.close_config(automation)
        automation.menu("显示", "实际大小")
        wait_for(automation, "return innerWidth===1280&&innerHeight===860;", "restore 1280x860")
        dom.open_config(automation, video)

    # 模式切换与文本连线混排、更新、断开与撤销
    dom.click_text(automation, ".configuration-mode-tabs button", "全能参考")
    dom.wait_config(automation, video, lambda d: d.get("input_mode") == "omni-reference", "omni mode")
    wait_for(automation, "return document.querySelectorAll('.configuration-quota .quota-chip').length===3;", "quota chips")

    dom.connect_nodes(automation, text, video)
    dom.wait_edges_and_refs(automation, 2, {video: 2})
    dom.mygo_call(automation, "Nodes.UpdateTextNodeBody", text, "来源文本实时刷新")
    wait_for(automation, "return [...document.querySelectorAll('.configuration-text-pill span')].some(s=>s.textContent.includes('来源文本'));", "text pill name")
    assert "来源文本实时刷新" not in dom.text_of(automation, ".configuration-text-pill")
    wait_for(automation, "const p=document.querySelector('.configuration-text-pill');p?.dispatchEvent(new MouseEvent('mouseleave'));p?.dispatchEvent(new MouseEvent('mouseenter'));const t=document.querySelector('.ui-tooltip-popup');return (t?.textContent??'').includes('来源文本实时刷新');", "text pill body tooltip")
    automation.eval("document.querySelector('.configuration-text-pill')?.dispatchEvent(new MouseEvent('mouseleave'));return true;")
    dom.click(automation, "[aria-label=断开文本引用]")
    dom.wait_edges_and_refs(automation, 1, {video: 1})
    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True)
    dom.wait_edges_and_refs(automation, 2, {video: 2})
    dom.click(automation, "[aria-label=断开文本引用]")
    dom.wait_edges_and_refs(automation, 1, {video: 1})

    # 提示词历史撤销/重做由编辑器本地处理且不切换输入模式，本地历史耗尽后继续 Ctrl+Z 不穿透至画布
    undo_flow.verify_prompt_editor_local_undo_isolation(
        automation, project, video, env, base_prompt="模式历史基准", appended_prompt="追加一", expected_mode_label="全能参考"
    )

    # 模型切换暂存与恢复
    dom.click_text(automation, ".configuration-mode-tabs button", "文生视频")
    dom.wait_config(automation, video, lambda d: d.get("input_mode") == "text-to-video", "t2v mode")
    dom.select_option(automation, "[aria-label=时长]", "15 秒")
    dom.wait_config(automation, video, lambda d: d["params"].get("duration") == "15", "stash 15s")
    dom.select_option(automation, "[data-testid=configuration-model-trigger]", "MiniMax-Hailuo-02")
    dom.wait_config(automation, video, lambda d: d.get("model_id") == "MiniMax-Hailuo-02", "switch hailuo-02")
    dom.select_option(automation, "[data-testid=configuration-model-trigger]", "MiniMax-H3")
    dom.wait_config(automation, video, lambda d: d.get("model_id") == "MiniMax-H3" and d["params"].get("duration") == "15", "restore h3 15s")

    # 本项目素材重复挂载 + File/uri-list 拖入 + @dnd-kit 拖拽排序
    dom.click_text(automation, ".configuration-mode-tabs button", "全能参考")
    dom.wait_config(automation, video, lambda d: d.get("input_mode") == "omni-reference", "omni for 4 sources")
    for _ in range(2):
        _open_reference_picker(automation)
        dom.click(automation, "[data-testid=reference-tab-project]")
        dom.wait_selector(automation, f"[data-testid=reference-asset-{source_asset}]", "project asset")
        _choose_picker_asset(automation, source_asset)
    dom.wait_config(automation, video, lambda d: len(d["references"]) == 3, "project refs")

    dom.install_native_responses(automation, {"MediaFiles.ChooseMedia": str(replacement)})
    _open_reference_picker(automation)
    dom.click(automation, "[data-testid=reference-tab-local]")
    dom.click(automation, ".reference-local-upload")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "local close", absent=True)
    dom.wait_config(automation, video, lambda d: len(d["references"]) == 4, "local ref")
    rep_asset = dom.get_config(automation, video)["references"][3]["asset_id"]

    drop_png = media_fixtures.write_png(temp_path / "dropped-ref.png", 5, 2, (92, 145, 91))
    dom.dispatch_file_event(automation, drop_png, ".configuration-slots")
    dom.wait_config(automation, video, lambda d: len(d["references"]) == 5, "file drop ref")

    before_order = [s["asset_id"] for s in dom.get_config(automation, video)["references"]]
    image_name = dom.get_node(automation, image)["name"]
    dom.wait_config_idle(automation)
    expected_after_first = before_order[1:] + [before_order[0]]
    expected_after_second = [before_order[1], before_order[0], *before_order[2:]]
    dom.install_mygo_interceptor(automation, "__e2eHoldOmniReorder", "Nodes.UpdateNodeConfig")
    try:
        held_state = _drag_slot_hold(automation, 1, 5, offset_x=18.0, offset_y=-10.0)
        assert held_state["hasOverlay"] and held_state["hasLinked"] and held_state["overlayPointerEvents"] == "none" and held_state["removeClassSuppressed"], held_state
        ctx.capture_scene(automation, "kurobako-scene-reference-drag-overlay.png")

        chain_probe = _release_eccentric_and_redrag(automation, 5, held_state["tx"], held_state["ty"], 5, 2)
        first_frame = chain_probe["first"]
        assert first_frame["assets"] == expected_after_first, first_frame
        _assert_slot_captions(first_frame["captions"], image_name, "omni reorder")
        assert first_frame["hasOverlay"] and first_frame["overlayCount"] == 1, first_frame
        assert first_frame["overlayDistToTarget"] > 2.0, first_frame
        assert first_frame["overlayPointerEvents"] == "none" and first_frame["overlayHasLinked"], first_frame

        # 落位与首次 IPC 未完成时连续快速重拖，全程最多仅 1 个浮层且二次释放沿目标槽位方向收敛
        assert chain_probe["maxOverlayCount"] <= 1, chain_probe
        fast_frame = chain_probe["second"]
        assert fast_frame["assets"] == expected_after_second, fast_frame
        _assert_slot_captions(fast_frame["captions"], image_name, "omni fast reorder")
        assert fast_frame["hasOverlay"] and fast_frame["overlayCount"] == 1 and fast_frame["overlayPointerEvents"] == "none", fast_frame
        assert fast_frame["overlayDistStart"] > 4.0 and fast_frame["overlayDistMid"] < fast_frame["overlayDistStart"] - 1.0, fast_frame
    finally:
        dom.release_mygo_interceptor(automation, "__e2eHoldOmniReorder")
    dom.wait_selector(automation, ".reference-slot-drag-overlay", "omni overlay unmount", absent=True)
    dom.wait_config(automation, video, lambda d: [s["asset_id"] for s in d["references"]] == expected_after_second, "dnd reorder 1->5 then 5->2")
    dom.wait_config_idle(automation)
    ctx.capture_scene(automation, "kurobako-scene-reference-omni-settled.png")

    # 快速松手时兄弟槽位仍在 200ms 过渡中途，首帧不回弹也不瞬跳并平滑收敛
    expected_after_flip = [expected_after_second[1], expected_after_second[2], expected_after_second[3], expected_after_second[0], expected_after_second[4]]
    dom.install_mygo_interceptor(automation, "__e2eHoldFastFlip", "Nodes.UpdateNodeConfig")
    try:
        flip_probe = _probe_fast_release_sibling_flip(automation, 4)
        assert flip_probe["movedTestid"] == "reference-slot-1", flip_probe
        assert flip_probe["s1BeforeLeft"] + 12 < flip_probe["midLeft"] < flip_probe["s2BeforeLeft"] - 6, flip_probe
        assert flip_probe["midLeft"] - 8.0 <= flip_probe["firstFrameLeft"] <= flip_probe["midLeft"] + 1.0, flip_probe
        assert flip_probe["firstFrameLeft"] > flip_probe["s1BeforeLeft"] + 5.0, flip_probe
        assert flip_probe["firstFrameRunningAnims"] >= 1, flip_probe
        assert abs(flip_probe["settledLeft"] - flip_probe["s1BeforeLeft"]) <= 1.0 and flip_probe["settledTransform"] == "none", flip_probe
    finally:
        dom.release_mygo_interceptor(automation, "__e2eHoldFastFlip")
    dom.wait_selector(automation, ".reference-slot-drag-overlay", "fast flip overlay unmount", absent=True)
    dom.wait_config(automation, video, lambda d: [s["asset_id"] for s in d["references"]] == expected_after_flip, "fast flip 1->4")
    dom.wait_config_idle(automation)

    # 生成面板内 prompt well 拦截 uri-list，slots 接收 uri-list
    uri_dropped = automation.eval(
        "const t=document.querySelector('.configuration-prompt-well'),ev=new Event('drop',{bubbles:true,cancelable:true});"
        f"Object.defineProperty(ev,'dataTransfer',{{value:{{types:['text/uri-list'],files:[],items:[],getData:k=>k==='text/uri-list'?{json.dumps(replacement.resolve().as_uri())}:''}}}});"
        "t.dispatchEvent(ev);return ev.defaultPrevented;"
    )
    assert uri_dropped is True
    automation.eval(
        "const t=document.querySelector('.configuration-slots'),b=t.getBoundingClientRect(),ev=new Event('drop',{bubbles:true,cancelable:true});"
        f"Object.defineProperties(ev,{{clientX:{{value:b.left+b.width/2}},clientY:{{value:b.top+b.height/2}},dataTransfer:{{value:{{types:['text/uri-list'],files:[],items:[],dropEffect:'copy',getData:k=>k==='text/uri-list'?{json.dumps(replacement.resolve().as_uri())}:''}}}}}});"
        "t.dispatchEvent(ev);return true;"
    )
    dom.wait_config(automation, video, lambda d: len(d["references"]) == 6, "uri drop ref")
    dom.close_config(automation)

    # 首尾帧 @dnd-kit 拖拽交换槽位角色跟随 + 配额超限拒绝主路径
    quota_v = dom.add_node_at(automation, "video", 300, 520)
    dom.open_config(automation, quota_v)
    dom.click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    dom.wait_config(automation, quota_v, lambda d: d.get("input_mode") == "first-frame", "first-frame mode")
    # 仍可添加图片时，不兼容的视频候选保持可聚焦并保留拒绝原因
    _assert_blocked_candidate(automation, "project", video_asset["id"], "当前输入模式不接受该媒体类型")
    _open_reference_picker(automation)
    dom.click(automation, "[data-testid=reference-tab-canvas]")
    dom.wait_selector(automation, f"[data-testid=reference-asset-{source_asset}]", "ff asset")
    _select_reference_with_keyboard(automation, env, source_asset)
    dom.wait_config(automation, quota_v, lambda d: len(d["references"]) == 1, "ff added by keyboard")
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "ff picker close", absent=True)
    _assert_add_open(automation)
    close_focus = automation.eval(
        "const d=document.querySelector('[data-testid=node-configuration-dock]');"
        "return {inDock:!!d&&d.contains(document.activeElement),body:document.activeElement===document.body};"
    )
    assert close_focus["inDock"] and not close_focus["body"], close_focus

    dom.click_text(automation, ".configuration-mode-tabs button", "首尾帧图生视频")
    dom.wait_config(automation, quota_v, lambda d: d.get("input_mode") == "first-last-frame", "flf mode")
    _open_reference_picker(automation)
    dom.click(automation, "[data-testid=reference-tab-project]")
    dom.wait_selector(automation, f"[data-testid=reference-asset-{rep_asset}]", "flf 2nd asset")
    _choose_picker_asset(automation, rep_asset)
    dom.wait_config(automation, quota_v, lambda d: len(d["references"]) == 2, "flf 2 refs")
    before_flf = dom.get_config(automation, quota_v)["references"]
    dom.wait_config_idle(automation)
    dom.install_mygo_interceptor(automation, "__e2eHoldFlfReorder", "Nodes.UpdateNodeConfig")
    try:
        flf_hold = _drag_slot_hold(automation, 1, 2, settle_target=True)
        assert flf_hold["hasOverlay"] and flf_hold["overlayPointerEvents"] == "none", flf_hold
        flf_frame = _release_drag_and_probe(automation, 2, flf_hold["tx"], flf_hold["ty"])
        assert flf_frame["assets"] == [before_flf[1]["asset_id"], before_flf[0]["asset_id"]], flf_frame
        assert flf_frame["captions"] == ["首帧", "尾帧"], flf_frame
        assert flf_frame["transforms"] == ["none", "none"], flf_frame
        if flf_frame["hasOverlay"]:
            assert flf_frame["overlayPointerEvents"] == "none", flf_frame
    finally:
        dom.release_mygo_interceptor(automation, "__e2eHoldFlfReorder")
    dom.wait_selector(automation, ".reference-slot-drag-overlay", "flf overlay unmount", absent=True)
    dom.wait_config(
        automation,
        quota_v,
        lambda d: d["references"][0]["role"] == "first_frame"
        and d["references"][1]["role"] == "last_frame"
        and d["references"][0]["asset_id"] == before_flf[1]["asset_id"]
        and d["references"][1]["asset_id"] == before_flf[0]["asset_id"],
        "first-last drag swap keeps roles",
    )
    dom.wait_config_idle(automation)
    ctx.capture_scene(automation, "kurobako-scene-reference-flf-settled.png")
    # 2/2 媒体配额已满时 + 仍可打开四来源拾取器，画布节点页签中的非空文本节点可点选并建立真实节点引用
    _assert_add_open(automation)
    _open_reference_picker(automation)
    dom.click(automation, "[data-testid=reference-tab-canvas]")
    dom.wait_selector(automation, f'[data-testid=reference-picker-dialog] [data-node-id="{image}"]', "full quota media card")
    full_quota = automation.eval(
        "const d=document.querySelector('[data-testid=reference-picker-dialog]'),m=d.querySelector('[data-node-id=\"" + image + "\"]'),t=d.querySelector('[data-node-id=\"" + text + "\"]');"
        "return {tabs:d.querySelectorAll('[data-testid^=reference-tab-]').length,mediaBlocked:m?.getAttribute('aria-disabled')==='true',"
        "textBlocked:t?.getAttribute('aria-disabled')==='true',textListed:!!t,tabsVisible:[...d.querySelectorAll('[data-testid^=reference-tab-]')].every(v=>v.getBoundingClientRect().width>0)};"
    )
    assert full_quota["tabs"] == 4 and full_quota["mediaBlocked"] and full_quota["textListed"] and not full_quota["textBlocked"] and full_quota["tabsVisible"], full_quota
    dom.wait_dialog_settled(automation, "[data-testid=reference-picker-dialog]", "picker dialog settled")
    ctx.capture_visual(automation, "03-picker-4-tabs-full-quota.png")
    dom.click(automation, f'[data-testid=reference-picker-dialog] [data-node-id="{text}"]')
    dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "full quota picker close", absent=True)
    dom.wait_config(automation, quota_v, lambda d: len(d["references"]) == 3, "full quota text node ref")
    dom.wait_edges_and_refs(automation, 3, {quota_v: 2}, check_config=False)
    assert f"{text}->{quota_v}" in dom.canvas_edges(automation), dom.canvas_edges(automation)
    # 面板内通过画布节点拾取添加引用后，面板外框 Ctrl+Z 立即撤回本次引用且保留既有模式与槽位
    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True, focus=True)
    dom.wait_edges_and_refs(automation, 2, {quota_v: 1}, check_config=False)
    dom.wait_config(
        automation,
        quota_v,
        lambda d: len(d["references"]) == 2 and d["input_mode"] == "first-last-frame"
        and [s["role"] for s in d["references"]] == ["first_frame", "last_frame"]
        and [s["asset_id"] for s in d["references"]] == [before_flf[1]["asset_id"], before_flf[0]["asset_id"]],
        "picker node reference panel undo",
    )
    assert f"{text}->{quota_v}" not in dom.canvas_edges(automation) and f"{image}->{quota_v}" in dom.canvas_edges(automation)
    wait_for(automation, "return document.querySelector('[data-testid=canvas-notice]')?.textContent.includes('添加连线');", "picker node reference undo notice")
    dom.close_config(automation)
    dom.node_context(automation, quota_v, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{quota_v}"]', "quota node cleanup", absent=True)

    # 图片配额已满但视频仍可加入时，超配额候选卡仍可聚焦并保留拒绝原因
    over_v = dom.add_node_at(automation, "video", 300, 180)
    dom.open_config(automation, over_v)
    dom.click_text(automation, ".configuration-mode-tabs button", "全能参考")
    dom.wait_config(automation, over_v, lambda d: d.get("input_mode") == "omni-reference", "over-quota omni")
    automation.eval(
        f"for(let i=0;i<9;i++){{const d=await window.mygo.call('Nodes.GetNodeConfig',{json.dumps(over_v)});"
        f"const p=await window.mygo.call('Nodes.PlanNodeConfigEdit',{json.dumps(over_v)},{{operation:'add_independent_asset',config:d,source_types:{{}},asset_id:{json.dumps(source_asset)},kind:'image'}});"
        f"await window.mygo.call('Nodes.UpdateNodeConfig',{json.dumps(over_v)},{{expected_revision:d.revision,references:p.references}});}}"
        "return true;"
    )
    wait_for(automation, "return document.querySelectorAll('[data-slot-asset]').length===9;", "seeded image quota")
    dom.wait_config_idle(automation)
    assert automation.eval("return document.querySelector('[data-testid=reference-slot-add]').disabled===false;")
    _assert_blocked_candidate(automation, "canvas", source_asset, "该输入模式最多支持 9 个图片参考")
    dom.close_config(automation)
    dom.node_context(automation, over_v, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{over_v}"]', "over-quota node cleanup", absent=True)

    # scene-04 截图节点
    scene_v = dom.add_node_at(automation, "video", 528, 250)
    dom.import_node_media(automation, scene_v, scene_mp4)
    dom.open_config(automation, scene_v, click_fraction=(0.82, 0.18))
    dom.click_text(automation, ".configuration-mode-tabs button", "全能参考")
    dom.wait_config(automation, scene_v, lambda d: d.get("input_mode") == "omni-reference", "scene omni")
    _open_reference_picker(automation)
    dom.click(automation, "[data-testid=reference-tab-canvas]")
    _choose_picker_asset(automation, source_asset)
    wait_for(automation, "return document.querySelectorAll('.configuration-quota .quota-chip').length===3&&document.querySelectorAll('[data-slot-asset]').length===1;", "scene dock ready")
    ctx.capture_scene(automation, "kurobako-scene-04-config-dock.png")
    dom.close_config(automation)
    dom.node_context(automation, scene_v, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{scene_v}"]', "scene node cleanup", absent=True)

    # Nodes.SubmitNodeTask 非回环/无执行驱动显式失败主路径
    dom.open_config(automation, video)
    dom.connect_nodes(automation, text, video)
    dom.wait_edges_and_refs(automation, 2, {video: 2}, check_config=False)
    dom.wait_config(automation, video, lambda d: len(d["references"]) == 7, "submit text ref")
    dom.install_mygo_interceptor(automation, "__e2eSubmit")
    try:
        dom.click(automation, "[aria-label=生成]")
        wait_for(
            automation,
            "const d=document.querySelector('[data-testid=node-configuration-dock]');"
            "const msg=(d?.querySelector('.configuration-feedback')?.textContent||'')+(d?.querySelector('[data-testid^=task-failure-details-] p')?.textContent||'');"
            "return msg.includes('所选模型的执行服务不可用')||msg.includes('非回环网络请求已被拦截')||msg.includes('当前仅允许访问本机服务地址');",
            "explicit submit failure",
        )
        observed = dom.release_mygo_interceptor(automation, "__e2eSubmit")
    finally:
        dom.release_mygo_interceptor(automation, "__e2eSubmit")
    assert "Nodes.ValidateNodeConfig" in observed["calls"] and "Nodes.SubmitNodeTask" in observed["calls"], observed
    assert observed["calls"].index("Nodes.ValidateNodeConfig") < observed["calls"].index("Nodes.SubmitNodeTask"), observed
    dom.click(automation, "[aria-label=断开文本引用]")
    dom.wait_edges_and_refs(automation, 1, {video: 1}, check_config=False)
    dom.wait_config(automation, video, lambda d: len(d["references"]) == 6, "cleanup text ref")
    dom.close_config(automation)

    # 1280x860 下验证长文本模型底栏不溢出
    t_footer = dom.add_node(automation, "text")
    dom.open_config(automation, t_footer)
    dom.choose_model(automation, text_provider["id"], manual_model)
    dom.wait_config_idle(automation)
    fm = _measure_footer(automation)
    assert fm["nw"] >= 40 and fm["pw"] >= 40 and fm["singleLine"] and fm["fsh"] <= fm["fch"] + 1 and fm["fsw"] <= fm["fcw"] + 1 and fm["within"], fm
    dom.close_config(automation)
    dom.node_context(automation, t_footer, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{t_footer}"]', "footer text cleanup", absent=True)

    return video, source_asset, str(replacement)


def _verify_prompt_reference_lifecycle(
    ctx: SuiteContext, automation: Automation, temp_path: Path, media_provider_id: str, env: dict[str, str]
) -> str:
    """@ 行内引用、组合事件、原子删除、同名槽位区分、拖拽保名、断线红态与撤销复活

    原生 OS 中文输入法在隔离无头 WebKitGTK 中不可用，组合事件用 DOM CompositionEvent 覆盖；真实输入法候选窗与按键时序仍需人工真机抽验
    """
    hero = dom.add_node_at(automation, "image", 980, 120)
    script = dom.add_node_at(automation, "text", 980, 360)
    target = dom.add_node_at(automation, "video", 620, 520)
    hero_png = media_fixtures.write_png(temp_path / "主角设定_正脸_超长名称版本.png", 9, 5, (188, 126, 82))
    hero_asset = dom.import_node_media(automation, hero, hero_png)
    dom.rename_node(automation, hero, "主角设定_正脸_超长名称版本")
    dom.open_text_editor(automation, script)
    dom.type_in_editor(automation, "镜头缓慢推进，霓虹雨夜")
    dom.close_text_editor(automation)
    dom.rename_node(automation, script, "分镜脚本")
    dom.connect_nodes(automation, hero, target)
    dom.connect_nodes(automation, script, target)
    dom.wait_edges_and_refs(automation, 3, {target: 2})
    dom.open_config(automation, target)
    dom.choose_model(automation, media_provider_id, "MiniMax-H3")
    dom.click_text(automation, ".configuration-mode-tabs button", "全能参考")
    dom.wait_config(automation, target, lambda d: d.get("input_mode") == "omni-reference", "lifecycle omni")
    for _ in range(2):
        _open_reference_picker(automation)
        dom.click(automation, "[data-testid=reference-tab-project]")
        dom.wait_selector(automation, f"[data-testid=reference-asset-{hero_asset}]", "lifecycle hero asset")
        _choose_picker_asset(automation, hero_asset)
    dom.wait_config(automation, target, lambda d: len(d["references"]) == 4, "lifecycle references")
    dom.set_prompt(automation, "让")
    dom.wait_config(automation, target, lambda d: dom.config_prompt_text(d) == "让", "lifecycle prompt")
    assert dom.count(automation, ".configuration-slots [data-slot-asset]") == 3
    assert dom.count(automation, ".configuration-text-pill") == 1
    assert automation.eval("return document.querySelector('[data-testid=reference-slot-add]').disabled===false;")
    # 同素材同名的节点引用与独立槽位并列，Tooltip 仅在实际截断时补全名，@ 菜单补充槽位区分
    ctx.capture_visual(automation, "01-panel-default.png")
    with RemoteDesktopSession(env) as rd:
        slot = dom.rect_of(automation, "[data-testid=reference-slot-1]")
        rd.move_pointer(automation, slot["left"] + slot["width"] / 2, slot["top"] + 8)
        wait_for(automation, "const t=document.querySelector('.ui-tooltip-popup');return t&&t.textContent.trim()==='主角设定_正脸_超长名称版本'&&!t.textContent.includes('画布节点');", "slot zero-redundancy tooltip")
        ctx.capture_visual(automation, "02-tooltip-zero-redundancy.png")
        rd.move_pointer(automation, 16.0, 16.0)
    dom.type_prompt_mention(automation, "")
    mention_items = dom.prompt_mention_items(automation)
    assert len(mention_items) == 4 and sum("槽位" in item["text"] for item in mention_items) >= 2, mention_items
    ctx.capture_visual(automation, "04-mention-menu-disambiguation.png")
    dom.type_prompt_text(automation, "分镜")
    wait_for(automation, "return document.querySelectorAll('[data-testid=prompt-mention-item]').length===1;", "mention filtered to text ref")
    dom.prompt_editor_key(automation, "Enter")
    dom.wait_selector(automation, "[data-testid=prompt-mention-menu]", "mention menu close", absent=True)
    text_slot_id = next(s["id"] for s in dom.get_config(automation, target)["references"] if s.get("source_node_id") == script)
    assert dom.prompt_pills(automation) == [{"slotID": text_slot_id, "label": "分镜脚本", "valid": True}], dom.prompt_pills(automation)
    # 组合输入期间不打开候选菜单且不丢 token，组合结束结算后落盘
    automation.eval(
        "const ed=document.querySelector('[data-testid=configuration-prompt-input]')?.editor;"
        "ed.view.dom.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
        "ed.view.dispatch(ed.state.tr.insertText('@中文').scrollIntoView());return true;"
    )
    assert not dom.exists(automation, "[data-testid=prompt-mention-menu]")
    automation.eval(
        "const ed=document.querySelector('[data-testid=configuration-prompt-input]')?.editor;"
        "ed.view.dom.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'@中文'}));return true;"
    )
    dom.wait_config(automation, target, lambda d: "@中文" in dom.config_prompt_text(d), "composition prompt persisted")
    time.sleep(0.6)  # allow-sleep: ProseMirror 忽略 compositionend 后 500ms 内的首个 keydown（Safari/WebKit 语义）
    # Backspace 原子删除整块引用标签，不残留 slot_id
    dom.caret_after_last_prompt_ref(automation)
    dom.prompt_editor_key(automation, "Backspace")
    wait_for(automation, "return document.querySelectorAll('[data-testid=prompt-ref-pill]').length===0;", "prompt ref atomic delete")
    dom.wait_config(automation, target, lambda d: not dom.config_prompt_refs(d) and dom.config_prompt_text(d) == "让@中文", "atomic delete persisted")
    dom.insert_prompt_ref(automation, "分镜")
    dom.insert_prompt_ref(automation, "主角设定")
    dom.wait_config(automation, target, lambda d: len(dom.config_prompt_refs(d)) == 2, "reinserted prompt refs")
    wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===false&&g?.dataset.generateState==='ready';", "lifecycle ready")
    # 真实指针拖拽重排只调整槽位顺序，不改写具名行内引用字面与 slot_id
    pills_before = dom.prompt_pills(automation)
    media_before = [s["id"] for s in dom.get_config(automation, target)["references"] if s["id"] != text_slot_id]
    held = _drag_slot_hold(automation, 1, 3)
    frame = _release_drag_and_probe(automation, 3, held["tx"], held["ty"])
    assert not frame["hasOverlay"] or frame["overlayPointerEvents"] == "none", frame
    expected_media = [media_before[1], media_before[2], media_before[0]]
    dom.wait_config(automation, target, lambda d: [s["id"] for s in d["references"] if s["id"] != text_slot_id] == expected_media, "lifecycle reorder keeps slot identity")
    dom.wait_selector(automation, ".reference-slot-drag-overlay", "lifecycle overlay unmount", absent=True)
    assert dom.prompt_pills(automation) == pills_before, (pills_before, dom.prompt_pills(automation))
    # 断开文本引用：原标签保留快照并转红，提交被拦截；撤销恢复原 slot_id 后标签复活
    dom.click(automation, "[aria-label=断开文本引用]")
    wait_for(automation, f"const p=document.querySelector('[data-testid=prompt-ref-pill][data-slot-id=\"{text_slot_id}\"]');return p?.dataset.valid==='false'&&p.textContent.includes('分镜脚本');", "invalid prompt ref pill")
    wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===true&&g?.dataset.generateState==='invalid';", "invalid ref blocks submit")
    assert "移除或断开" in dom.text_of(automation, "[data-testid=configuration-feedback]")
    ctx.capture_visual(automation, "05-invalid-ref-state.png")
    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True, focus=True)
    dom.wait_edges_and_refs(automation, 3, {target: 2}, check_config=False)
    wait_for(automation, f"return document.querySelector('[data-testid=prompt-ref-pill][data-slot-id=\"{text_slot_id}\"]')?.dataset.valid==='true';", "undo revives prompt ref")
    dom.wait_config(automation, target, lambda d: len(d["references"]) == 4, "undo restores text slot")
    wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===false&&g?.dataset.generateState==='ready';", "undo restores ready")
    dom.close_config(automation)
    return target


def _verify_save_gates(automation: Automation, pid: int, project: str, db_path: Path, replacement: Path) -> None:
    gate = dom.add_node(automation, "video")
    dom.open_config(automation, gate)
    dom.click_text(automation, ".configuration-mode-tabs button", "全能参考")
    dom.wait_config(automation, gate, lambda d: d.get("input_mode") == "omni-reference", "gate omni")
    dom.wait_config_idle(automation)

    try:
        # 参考本地上传写入失败：回收孤儿上传素材并显示保存失败，阻止生成提交
        db.set_config_save_failure(db_path, True)
        dom.install_native_responses(automation, {"MediaFiles.ChooseMedia": str(replacement)})
        before_ids = {a["id"] for a in dom.mygo_call(automation, "Assets.ListProjectAssets", project)}
        dom.install_mygo_interceptor(automation, "__e2eHoldConfigWrite", "Nodes.UpdateNodeConfig")
        try:
            _open_reference_picker(automation)
            dom.click(automation, "[data-testid=reference-tab-local]")
            dom.click(automation, ".reference-local-upload")
            wait_for(automation, "return (window.__e2eHoldConfigWrite?.heldCalls?.length??0)>=1;", "held node config write after local upload")
            mid_ids = {a["id"] for a in dom.mygo_call(automation, "Assets.ListProjectAssets", project)}
            added_ids = mid_ids - before_ids
            assert len(added_ids) == 1, (before_ids, mid_ids)
            added_asset_id = next(iter(added_ids))
            observed_write = dom.release_mygo_interceptor(automation, "__e2eHoldConfigWrite")
        finally:
            dom.release_mygo_interceptor(automation, "__e2eHoldConfigWrite")
        assert observed_write["heldCalls"] and observed_write["heldCalls"][0]["method"] == "Nodes.UpdateNodeConfig", observed_write
        wait_for(automation, "const e=document.querySelector('[data-testid=configuration-feedback]');return Boolean(e&&e.textContent.includes('失败'));", "reference upload save failure feedback")
        wait_for(automation, "return !document.querySelector('[data-testid=reference-picker-dialog]') || !!document.querySelector('[data-testid=reference-picker-dialog] [role=alert]');", "failed local reference upload feedback")
        if dom.exists(automation, "[data-testid=reference-picker-dialog]"):
            dom.press_escape(automation, "[data-testid=reference-picker-dialog]")
            dom.wait_selector(automation, "[data-testid=reference-picker-dialog]", "close picker after failed upload", absent=True)
        after_ids = {a["id"] for a in dom.mygo_call(automation, "Assets.ListProjectAssets", project)}
        assert added_asset_id not in after_ids and after_ids == before_ids, (added_asset_id, before_ids, after_ids)
        dom.install_mygo_interceptor(automation, "__e2eGateSubmit", "Nodes.SubmitNodeTask")
        try:
            dom.click(automation, "[aria-label=生成]")
            time.sleep(0.25)
        finally:
            observed = dom.release_mygo_interceptor(automation, "__e2eGateSubmit")
        assert "Nodes.SubmitNodeTask" not in observed["calls"] and not observed["heldCalls"], observed
        dom.click(automation, "[data-testid=clear-mutation-error]")
        dom.wait_selector(automation, "[data-testid=configuration-feedback]", "mutation error cleared", absent=True)
        db.set_config_save_failure(db_path, False)
        _open_reference_picker(automation)
        dom.click(automation, "[data-testid=reference-tab-local]")
        dom.click(automation, ".reference-local-upload")
        dom.wait_config(automation, gate, lambda d: len(d["references"]) == 1, "upload reference after save recovery")
        dom.wait_config_idle(automation)

        # 提示词编辑会话保存失败：禁用生成与离开门禁，恢复后原位重试落盘
        db.set_config_save_failure(db_path, True)
        dom.set_prompt(automation, "失败暂停期间提示词")
        wait_for(automation, "const e=document.querySelector('[data-testid=configuration-feedback]');return e&&e.textContent.includes('节点配置保存失败');", "save failure error")
        wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===true&&g?.dataset.generateState==='invalid';", "save failure disables generate")
        dom.install_mygo_interceptor(automation, "__e2eGateSubmit", "Nodes.SubmitNodeTask")
        try:
            dom.click(automation, "[aria-label=生成]")
            time.sleep(0.25)
        finally:
            observed = dom.release_mygo_interceptor(automation, "__e2eGateSubmit")
        assert "Nodes.SubmitNodeTask" not in observed["calls"] and not observed["heldCalls"], observed

        dom.click(automation, "[data-testid=back-to-projects]")
        time.sleep(0.3)
        assert dom.exists(automation, "[data-testid=workspace]"), "failed config must block returning to projects"
        automation.menu("文件", "退出 Kurobako")
        time.sleep(0.5)
        assert automation.eval("return 1+1;") == 2, "failed config must block quitting"

        db.set_config_save_failure(db_path, False)
        dom.click(automation, "[data-testid=retry-config-save]")
        dom.wait_selector(automation, "[data-testid=retry-config-save]", "retry clears save error", absent=True)
        dom.wait_config(automation, gate, lambda d: dom.config_prompt_text(d) == "失败暂停期间提示词", "retry persists config")
        dom.click(automation, "[data-testid=retry-save]")
        dom.wait_for_saved(automation)
        dom.close_config(automation)

        # Esc 卸载配置面板时仍保留失败草稿，卸载重试会话落盘结算失败后阻断离开并可恢复
        dom.open_config(automation, gate)
        dom.wait_config_idle(automation)
        db.set_config_save_failure(db_path, True)
        dom.set_prompt(automation, "卸载门禁期间提示词")
        wait_for(automation, "const e=document.querySelector('[data-testid=configuration-feedback]');return e&&e.textContent.includes('节点配置保存失败');", "save failure before unmount")
        dom.install_mygo_interceptor(automation, "__e2eHoldUnmountWrite", "Nodes.CommitPromptEdit")
        try:
            dom.close_config(automation)
            wait_for(
                automation,
                "return (window.__e2eHoldUnmountWrite?.heldCalls?.length??0)>=1;",
                "unmount prompt session retry initiated",
            )
            observed_unmount = dom.release_mygo_interceptor(automation, "__e2eHoldUnmountWrite")
        finally:
            dom.release_mygo_interceptor(automation, "__e2eHoldUnmountWrite")
        assert observed_unmount["heldCalls"] and observed_unmount["heldCalls"][0]["method"] == "Nodes.CommitPromptEdit", observed_unmount
        assert automation.eval("try{await window.kurobakoFlushPending();return false;}catch{return true;}") is True
        dom.wait_selector(automation, "[data-testid=retry-detached-prompt-save]", "detached prompt error after Esc")
        dom.click(automation, "[data-testid=back-to-projects]")
        wait_for(automation, "const s=document.querySelector('[data-testid=save-status]');const b=document.querySelector('[data-testid=back-to-projects]');return s?.dataset.state==='error'&&b?.disabled===false;", "detached failed config blocks back-to-projects")
        assert dom.exists(automation, "[data-testid=workspace]"), "detached failed config must block returning to projects"
        automation.menu("文件", "退出 Kurobako")
        time.sleep(0.5)
        assert automation.eval("return 1+1;") == 2, "detached failed config must block quitting"

        db.set_config_save_failure(db_path, False)
        dom.click(automation, "[data-testid=retry-detached-prompt-save]")
        dom.wait_selector(automation, "[data-testid=retry-detached-prompt-save]", "detached retry clears error", absent=True)
        dom.click(automation, "[data-testid=retry-save]")
        dom.wait_for_saved(automation)
        dom.open_config(automation, gate)
        dom.wait_config_idle(automation)
        dom.wait_config(automation, gate, lambda d: dom.config_prompt_text(d) == "卸载门禁期间提示词", "reopened config retains prompt")
        assert dom.prompt_text(automation) == "卸载门禁期间提示词"
        assert not dom.exists(automation, "[data-testid=retry-config-save]")
        dom.close_config(automation)
    finally:
        db.clear_config_save_failure(db_path)

    dom.node_context(automation, gate, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{gate}"]', "gate cleanup", absent=True)


def _verify_generate_readiness(automation: Automation) -> None:
    node = dom.add_node(automation, "video")
    dom.open_config(automation, node)
    dom.click_text(automation, ".configuration-mode-tabs button", "文生视频")
    dom.wait_config(automation, node, lambda d: d.get("input_mode") == "text-to-video", "readiness t2v")
    dom.wait_config_idle(automation)
    wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===true&&g?.dataset.generateState==='incomplete';", "empty prompt incomplete")
    assert not dom.exists(automation, "[data-testid=configuration-feedback]")

    dom.select_option(automation, "[aria-label=时长]", "15 秒")
    dom.select_option(automation, "[aria-label=分辨率]", "2K")
    dom.wait_config(
        automation,
        node,
        lambda d: d["params"].get("duration") == "15" and d["params"].get("resolution") == "2K",
        "2K 15s params",
    )
    dom.wait_config_idle(automation)
    wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===true&&g?.dataset.generateState==='invalid';", "2K 15s invalid")
    assert not dom.exists(automation, "[data-testid=configuration-feedback]")

    dom.select_option(automation, "[aria-label=时长]", "10 秒")
    dom.set_prompt(automation, "就绪态提示词")
    dom.wait_config(
        automation,
        node,
        lambda d: dom.config_prompt_text(d) == "就绪态提示词" and d["params"].get("duration") == "10",
        "readiness ready config",
    )
    wait_for(automation, "const d=document.querySelector('[data-testid=node-configuration-dock]');return d&&d.dataset.configSaving==='false';", "readiness config saving settled")
    wait_for(automation, "const g=document.querySelector('[data-testid=configuration-generate]');return g?.disabled===false&&g?.dataset.generateState==='ready';", "generate ready")
    assert not dom.exists(automation, "[data-testid=configuration-feedback]")

    dom.close_config(automation)
    dom.node_context(automation, node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{node}"]', "readiness node cleanup", absent=True)


def _run_first(ctx: SuiteContext, automation: Automation, _w: int, pid: int, temp_path: Path, env: dict[str, str]) -> dict[str, Any]:
    db_path = db.database_path_for_pid(pid)
    project = dom.create_project(automation, "Config and Providers")
    temp_video = dom.add_node(automation, "video")

    with fake_provider.FakeProviderServer(voices=[{"voice_id": "stub-voice-alice", "voice_name": "Alice Stub Voice"}]) as stub:
        discovery = _verify_provider_manager(automation, stub, db_path, project, temp_video)
        _verify_voice_discovery_and_fallback(automation, stub)

    dom.node_context(automation, temp_video, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{temp_video}"]', "temp video cleanup", absent=True)

    video, _asset, replacement = _verify_config_dock_and_references(
        ctx, automation, project, temp_path, env, discovery["media_provider_id"], discovery["text_provider"], discovery["manual_model"]
    )
    _verify_save_gates(automation, pid, project, db_path, Path(replacement))
    _verify_generate_readiness(automation)
    prompt_node = _verify_prompt_reference_lifecycle(ctx, automation, temp_path, discovery["media_provider_id"], env)
    undo_flow.verify_prompt_editing_session_and_undo_notice(automation, project, env, discovery["media_provider_id"])

    # IME 组合输入结束在 flush 时落盘并跨重启一致
    dom.open_config(automation, video)
    dom.wait_config_idle(automation)
    expected = dom.get_config(automation, video)
    tokens = expected["prompt"]
    if tokens and tokens[-1].get("type") == "text":
        tokens[-1]["text"] = tokens[-1].get("text", "") + "退出前确认"
    else:
        tokens.append({"type": "text", "text": "退出前确认"})
    saved_prompt = automation.eval(
        "const i=document.querySelector('[data-testid=configuration-prompt-input]');i.focus();"
        "i.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
        "i.editor.commands.insertContentAt(i.editor.state.doc.content.size-1,'退出前确认');"
        "i.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'退出前确认'}));"
        f"await window.kurobakoFlushPending();return (await window.mygo.call('Nodes.GetNodeConfig',{json.dumps(video)})).prompt;"
    )
    assert saved_prompt == expected["prompt"], (saved_prompt, expected["prompt"])
    prompt_expected = dom.get_config(automation, prompt_node)
    automation.menu("文件", "退出 Kurobako")
    return {"project": project, "video": video, "expected": expected, "prompt_node": prompt_node, "prompt_expected": prompt_expected}


def _run_restart(ctx: SuiteContext, automation: Automation, _w: int, _p: int, state: dict[str, Any], _tp: Path, _env: dict[str, str]) -> None:
    dom.open_project(automation, state["project"])
    actual = dom.get_config(automation, state["video"])
    expected = state["expected"]
    for field in ("model_id", "input_mode", "params"):
        assert actual[field] == expected[field], (field, actual[field], expected[field])
    _assert_config_roundtrip(actual, expected)
    _assert_config_roundtrip(dom.get_config(automation, state["prompt_node"]), state["prompt_expected"])
    ctx.capture_screenshot(automation)
    automation.menu("文件", "退出 Kurobako")


def _run_short_footer(ctx: SuiteContext) -> None:
    def _flow(automation: Automation, _w: int, _p: int, temp_path: Path, _env: dict[str, str]) -> None:
        project = dom.create_project(automation, "Short Footer 860x560")
        media_p = _create_provider(automation, "MiniMax 验收账号", track="media", api_key="k1")
        long_model = "text-model-with-an-extremely-long-identifier-" + ("segment-" * 7)
        text_p = _create_provider(automation, "超长文本服务商名称用于窄视口配置底栏宽度验收", track="text", base_url="http://127.0.0.1:9", api_key="k2", manual_models=[long_model])
        dom.close_provider_manager(automation)

        video = dom.add_node(automation, "video")
        dom.mygo_call(automation, "Projects.UpdateNodePositions", project, [{"id": video, "x": 300, "y": 40, "z_index": 1}])
        dom.open_config(automation, video)
        dom.choose_model(automation, media_p["id"], "MiniMax-H3")
        dom.wait_config_idle(automation)
        hud = automation.eval(
            "const r=s=>{const e=document.querySelector(s);return e?e.getBoundingClientRect():null};"
            "const b=r('[data-testid=canvas-view-controls]'),f=r('[data-testid=canvas-bottom-feedback]'),"
            "dEl=document.querySelector('[data-testid=node-configuration-dock]'),d=dEl?.getBoundingClientRect(),g=r('[data-testid=configuration-generate]');"
            "return {vw:innerWidth,vh:innerHeight,bt:b.top,bb:b.bottom,fh:f.height,fb:f.bottom,dt:d.top,db:d.bottom,"
            "dMaxH:parseFloat(dEl.style.maxHeight||'0'),dScrollH:dEl.scrollHeight,dClientH:dEl.clientHeight,"
            "gb:g.bottom,genVisible:g.bottom<=d.bottom+1&&g.bottom<=b.top-8,"
            "barHit:!!document.elementFromPoint((b.left+b.right)/2,b.top+b.height/2)?.closest('[data-testid=canvas-view-controls]'),"
            "genHit:!!document.elementFromPoint((g.left+g.right)/2,g.top+g.height/2)?.closest('[data-testid=configuration-generate]')};"
        )
        assert (
            hud["vw"] == 860
            and hud["vh"] == 560
            and hud["fh"] == 0
            and hud["bb"] <= hud["vh"] - 8
            and hud["db"] <= hud["bt"] - 8
            and abs(hud["dt"] + hud["dMaxH"] - (hud["vh"] - 72)) <= 1.5
            and hud["dScrollH"] <= hud["dClientH"] + 1
            and hud["genVisible"]
            and hud["barHit"]
            and hud["genHit"]
        ), hud
        ctx.capture_scene(automation, "kurobako-scene-config-short-bottom-hud.png")
        m0 = _measure_footer(automation)
        assert m0["vw"] == 860 and m0["vh"] == 560 and m0["singleLine"] and m0["fsh"] <= m0["fch"] + 1 and m0["fsw"] <= m0["fcw"] + 1 and m0["within"], m0
        dom.choose_model(automation, media_p["id"], "MiniMax-Hailuo-02")
        dom.wait_config_idle(automation)
        _assert_stable_anchors(m0, _measure_footer(automation), "860x560 model switch")
        dom.click_text(automation, ".configuration-mode-tabs button", "文生视频")
        dom.wait_config_idle(automation)
        m1 = _measure_footer(automation)
        dom.click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
        dom.wait_config_idle(automation)
        _assert_stable_anchors(m1, _measure_footer(automation), "860x560 mode switch")
        dom.close_config(automation)

        # 860x560 短视口下反馈条与生成面板同屏时三者矩形零交叠且均可点击
        img = dom.add_node(automation, "image")
        dom.mygo_call(automation, "Projects.UpdateNodePositions", project, [{"id": img, "x": 60, "y": 40, "z_index": 2}])
        short_png = media_fixtures.write_png(temp_path / "short-hud.png", 6, 6, (90, 140, 180))
        dom.import_node_media(automation, img, short_png)
        export_out = temp_path / "short-hud-export.png"
        dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(export_out)})
        dom.node_context(automation, img, "node-context-export")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=media-export-feedback][data-placement=canvas]')?.dataset.state==='saved';",
            "860x560 export feedback visible",
        )
        dom.open_config(automation, video)
        dom.wait_config_idle(automation)
        wait_for(
            automation,
            "const f=document.querySelector('[data-testid=canvas-bottom-feedback]'),d=document.querySelector('[data-testid=node-configuration-dock]');"
            "return !!f&&!!d&&d.getBoundingClientRect().bottom<=f.getBoundingClientRect().top-8;",
            "860x560 dock clears visible feedback",
        )
        short_with_fb = automation.eval(
            "const r=s=>{const e=document.querySelector(s);return e?e.getBoundingClientRect():null};"
            "const b=r('[data-testid=canvas-view-controls]'),f=r('[data-testid=canvas-bottom-feedback]'),"
            "d=r('[data-testid=node-configuration-dock]'),g=r('[data-testid=configuration-generate]');"
            "return {db:d.bottom,ft:f.top,fb:f.bottom,bt:b.top,bb:b.bottom,vh:innerHeight,"
            "barHit:!!document.elementFromPoint((b.left+b.right)/2,b.top+b.height/2)?.closest('[data-testid=canvas-view-controls]'),"
            "dockHit:!!document.elementFromPoint((g.left+g.right)/2,g.top+g.height/2)?.closest('[data-testid=node-configuration-dock]')};"
        )
        assert (
            short_with_fb["db"] <= short_with_fb["ft"] - 8
            and short_with_fb["fb"] <= short_with_fb["bt"] - 8
            and short_with_fb["bb"] <= short_with_fb["vh"] - 8
            and short_with_fb["barHit"]
            and short_with_fb["dockHit"]
        ), short_with_fb
        dom.close_config(automation)

        text_node = dom.add_node(automation, "text")
        dom.open_config(automation, text_node)
        dom.choose_model(automation, text_p["id"], long_model)
        dom.wait_config_idle(automation)
        tm = _measure_footer(automation)
        assert tm["vw"] == 860 and tm["vh"] == 560 and tm["nw"] >= 40 and tm["pw"] >= 40 and tm["singleLine"] and tm["fsh"] <= tm["fch"] + 1, tm
        dom.close_config(automation)
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")

    run_two_phase_suite(ctx, _flow, None, content_size="860x560")


def run(ctx: SuiteContext) -> None:
    run_two_phase_suite(
        ctx,
        lambda a, w, p, tp, env: _run_first(ctx, a, w, p, tp, env),
        lambda a, w, p, st, tp, env: _run_restart(ctx, a, w, p, st, tp, env),
    )
    _run_short_footer(ctx)
