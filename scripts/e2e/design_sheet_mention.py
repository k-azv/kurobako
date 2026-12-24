"""真实桌面验证资源库设定卡创建、提示词 @ 一步挂载、双层撤销/重做与编辑实时同步闭环"""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import time

from . import dom, providers
from .harness import Automation, SuiteContext, isolated_desktop, launch_and_run, make_app_env, wait_for
from .media_fixtures import write_png
from .remote_desktop import KEY_Z, RemoteDesktopSession

PROMPT_INPUT = "[data-testid=configuration-prompt-input]"
DOCK = "[data-testid=node-configuration-dock]"


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _wait_prompt_ready(automation: Automation, expected_text: str, label: str) -> None:
    wait_for(
        automation,
        f"const el=document.querySelector({json.dumps(PROMPT_INPUT)});"
        "return Boolean(el?.editor?.isEditable)&&el.getAttribute('aria-disabled')==='false';",
        f"{label} editable",
    )
    wait_for(
        automation,
        f"const ed=document.querySelector({json.dumps(PROMPT_INPUT)})?.editor;"
        f"return Boolean(ed)&&ed.state.doc.textContent==={json.dumps(expected_text)};",
        label,
    )


def _add_local_media_item(automation: Automation, path: Path, expected_count: int) -> None:
    thumb_url = "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode("ascii")
    dom.install_native_responses(
        automation,
        {
            "MediaFiles.ChooseDesignSheetMedia": {
                "path": str(path),
                "name": path.name,
                "kind": "image",
                "mime_type": "image/png",
                "thumbnail_url": thumb_url,
            }
        },
    )
    dom.click(automation, "[data-testid=design-sheet-add-local-file]")
    wait_for(
        automation,
        f"return document.querySelectorAll('[data-testid^=design-sheet-draft-item-]').length==={expected_count};",
        f"design sheet draft item count {expected_count}",
    )
    wait_for(
        automation,
        f"const tiles=[...document.querySelectorAll('[data-testid^=design-sheet-draft-item-]')];"
        f"return tiles.length==={expected_count}&&Boolean(tiles[{expected_count - 1}].querySelector('img'));",
        f"design sheet draft thumbnail rendered {expected_count}",
    )


def _switch_to_reference_mode(automation: Automation, node_id: str) -> None:
    dom.wait_selector(automation, "[data-testid=configuration-mode-tabs]", "mode tabs")
    clicked = automation.eval(
        "const tabs=[...document.querySelectorAll('[data-testid=configuration-mode-tabs] button')];"
        "const target=tabs.find(btn=>(btn.textContent||'').includes('参考')||(btn.textContent||'').toLowerCase().includes('reference'));"
        "if(!target)return false;target.click();return true;"
    )
    assert clicked, "reference mode tab not found on MiniMax-H3-Image"
    dom.wait_config(
        automation,
        node_id,
        lambda cfg: cfg.get("input_mode") == "reference"
        and bool((cfg.get("reference_admission") or {}).get("design_sheet_accepted")),
        "image reference mode design_sheet_accepted",
    )


def _run_design_sheet_mention_flow(automation: Automation, temp_path: Path, env: dict[str, str]) -> None:
    project = dom.create_project(automation, f"Design Sheet Mention {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    provider_id = providers.ensure_minimax_provider(
        automation,
        base_url="http://127.0.0.1:1",
        name="Design Sheet MiniMax",
        models=("MiniMax-H3-Image",),
    )

    front = write_png(temp_path / "linxia-front.png", 320, 180, (92, 148, 196))
    side = write_png(temp_path / "linxia-side.png", 320, 180, (196, 128, 92))
    back = write_png(temp_path / "linxia-back.png", 320, 180, (112, 188, 134))

    # 1. 在资源库新建设定卡（2 张参考图 + 特征描述）
    dom.open_library(automation, "project")
    dom.click(automation, "[data-testid=library-create-design-sheet]")
    dom.wait_selector(automation, "[data-testid=design-sheet-editor]", "design sheet editor open")
    dom.set_input(automation, "design-sheet-name-input", "林夏")
    dom.set_input(automation, "design-sheet-description-input", "银发红瞳，深蓝水手服外套")
    _add_local_media_item(automation, front, 1)
    _add_local_media_item(automation, side, 2)
    dom.click(automation, "[data-testid=design-sheet-save-submit]")
    dom.wait_selector(automation, "[data-testid=design-sheet-editor]", "design sheet editor closed", absent=True)
    wait_for(
        automation,
        f"const list=await window.mygo.call('Library.ListDesignSheets',{json.dumps(project)});"
        "return list.length===1&&list[0].name==='林夏'&&list[0].items.length===2;",
        "design sheet persisted in library",
    )
    sheet_id = str(dom.mygo_call(automation, "Library.ListDesignSheets", project)[0]["id"])
    dom.wait_selector(automation, f"[data-testid=library-design-sheet-{sheet_id}]", "design sheet card visible")
    dom.close_library(automation)

    # 2. 画布新建图片节点并切换至参考生图模式
    node_id = dom.add_node(automation, "image")
    dom.open_config(automation, node_id)
    dom.choose_model(automation, provider_id, "MiniMax-H3-Image")
    _switch_to_reference_mode(automation, node_id)
    dom.set_prompt(automation, "站台")
    dom.wait_config(automation, node_id, lambda cfg: dom.config_prompt_text(cfg) == "站台", "baseline prompt")
    dom.close_config(automation)
    dom.flush_pending(automation)
    undo_base = dom.mygo_call(automation, "Undo.State", project)

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        dom.open_config(automation, node_id)
        _wait_prompt_ready(automation, "站台", "baseline prompt reopened")

        # 3. 提示词输入 @ 搜索并一步挂载设定卡
        automation.eval(
            f"const ed=document.querySelector({json.dumps(PROMPT_INPUT)})?.editor;"
            "if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
            "ed.commands.focus('end');ed.commands.insertContent(' @林夏');return true;"
        )
        candidate_sel = f'[data-testid=prompt-mention-item][data-source=design_sheet][data-design-sheet-id="{sheet_id}"]'
        dom.wait_selector(automation, "[data-testid=prompt-mention-group-design-sheets]", "design sheet mention group")
        dom.wait_selector(automation, candidate_sel, "design sheet mention candidate")
        candidate_text = str(automation.eval(f"return document.querySelector({json.dumps(candidate_sel)})?.textContent||'';"))
        assert "·" not in candidate_text, f"unexpected middle dot in mention row: {candidate_text!r}"
        dom.prompt_editor_key(automation, "Enter")
        dom.wait_selector(automation, "[data-testid=prompt-mention-menu]", "mention menu closed", absent=True)

        wait_for(
            automation,
            "const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
            "return Boolean(pill)&&pill.dataset.valid==='true'&&Boolean(pill.dataset.slotId);",
            "valid design sheet pill inserted",
        )
        pills = dom.prompt_pills(automation)
        assert len(pills) == 1 and pills[0]["label"] == "林夏" and pills[0]["valid"], pills
        slot_id = pills[0]["slotID"]
        slot_sel = f'[data-slot-kind=design_sheet][data-slot-id="{slot_id}"]'
        dom.wait_selector(automation, slot_sel, "aggregate design sheet slot rendered")
        slot_text = str(automation.eval(f"return document.querySelector({json.dumps(slot_sel)})?.textContent||'';"))
        assert "林夏" in slot_text and "2" in slot_text and "·" not in slot_text, slot_text

        # 4. 输入框持焦局部 Ctrl+Z / Ctrl+Shift+Z（撤胶囊保留聚合槽位）
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            "return document.querySelectorAll('[data-testid=prompt-ref-pill]').length===0;",
            "local undo removes design sheet pill",
        )
        assert "@林夏" in dom.prompt_text(automation), dom.prompt_text(automation)
        assert dom.exists(automation, slot_sel), "local undo keeps mounted design sheet slot"

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
            f"return Boolean(pill)&&pill.dataset.slotId==={json.dumps(slot_id)}&&pill.dataset.valid==='true';",
            "local redo restores valid design sheet pill",
        )

        # 5. 失焦后项目级两步撤销 / 重做对称往返
        automation.eval(f"document.querySelector({json.dumps(DOCK)})?.focus();return true;")
        dom.wait_config_idle(automation)
        undo_after_blur = dom.mygo_call(automation, "Undo.State", project)
        assert undo_after_blur["depth"] == undo_base["depth"] + 2 and undo_after_blur["next_kind"] == "edit_config", undo_after_blur

        rd.press_keycode(KEY_Z, ctrl=True)
        dom.wait_config(
            automation,
            node_id,
            lambda cfg: dom.config_prompt_text(cfg) == "站台" and not dom.config_prompt_refs(cfg),
            "project undo step 1 reverts prompt",
        )
        wait_for(
            automation,
            "return document.querySelectorAll('[data-testid=prompt-ref-pill]').length===0;",
            "project undo step 1 removes pill",
        )
        assert dom.exists(automation, slot_sel), "project undo step 1 keeps design sheet slot"

        rd.press_keycode(KEY_Z, ctrl=True)
        dom.wait_config(
            automation,
            node_id,
            lambda cfg: not any(slot["id"] == slot_id for slot in cfg.get("references", [])),
            "project undo step 2 unmounts design sheet slot",
        )
        dom.wait_selector(automation, slot_sel, "aggregate slot removed after project undo step 2", absent=True)

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        dom.wait_config(
            automation,
            node_id,
            lambda cfg: any(slot["id"] == slot_id and slot.get("design_sheet_id") == sheet_id for slot in cfg.get("references", [])),
            "project redo step 1 restores design sheet slot with original ID",
        )
        dom.wait_selector(automation, slot_sel, "aggregate slot restored after project redo step 1")
        assert not dom.prompt_pills(automation)

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
            f"return Boolean(pill)&&pill.dataset.slotId==={json.dumps(slot_id)}&&pill.dataset.valid==='true';",
            "project redo step 2 restores valid design sheet pill",
        )

        # 6. 回到资源库编辑设定卡名称与媒体项（2 张 -> 3 张），核验画布节点实时同步
        dom.open_library(automation, "project")
        card_sel = f"[data-testid=library-design-sheet-{sheet_id}]"
        dom.wait_selector(automation, card_sel, "design sheet card ready for edit")
        dom.double_click(automation, card_sel, guard=card_sel)
        dom.wait_selector(automation, "[data-testid=design-sheet-editor]", "design sheet edit mode open")
        dom.set_input(automation, "design-sheet-name-input", "林夏定妆")
        _add_local_media_item(automation, back, 3)
        dom.click(automation, "[data-testid=design-sheet-save-submit]")
        dom.wait_selector(automation, "[data-testid=design-sheet-editor]", "design sheet edit saved", absent=True)
        dom.close_library(automation)

        dom.wait_selector(automation, slot_sel, "aggregate slot present after library edit")
        wait_for(
            automation,
            f"const slot=document.querySelector({json.dumps(slot_sel)});"
            "const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
            "return Boolean(slot)&&slot.textContent.includes('林夏定妆')&&slot.textContent.includes('3')"
            f"&&Boolean(pill)&&pill.dataset.slotId==={json.dumps(slot_id)}&&pill.dataset.valid==='true'"
            "&&pill.textContent.includes('林夏定妆');",
            "aggregate slot and inline pill synced live after library edit",
        )
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def verify_design_sheet_mention(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-design-sheet-mention-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        with isolated_desktop(temp_path, env, content_size="1280x860"):
            launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / "design-sheet-mention.log",
                lambda automation, _w, _p: _run_design_sheet_mention_flow(automation, temp_path, env),
            )
