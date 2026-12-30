"""共享画布最小设定卡验收：资源库创建设定卡并在提示词 @ 一步挂载为聚合槽位卡"""

from __future__ import annotations

import base64
import json
from pathlib import Path

from . import dom, providers
from .harness import Automation, wait_for
from .media_fixtures import write_png

PROMPT_INPUT = "[data-testid=configuration-prompt-input]"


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


def verify_design_sheet_mention(
    automation: Automation, temp_path: Path, project: str
) -> None:
    """在共享画布中验证挂载设定卡创建聚合槽位卡的独有结果"""
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)

    provider_id = providers.ensure_minimax_provider(
        automation,
        base_url="http://127.0.0.1:1",
        name="Design Sheet MiniMax",
        models=("MiniMax-H3-Image",),
    )
    front = write_png(temp_path / "linxia-front.png", 320, 180, (92, 148, 196))
    side = write_png(temp_path / "linxia-side.png", 320, 180, (196, 128, 92))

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
    dom.close_library(automation)

    node_id = dom.add_node(automation, "image")
    dom.open_config(automation, node_id)
    dom.choose_model(automation, provider_id, "MiniMax-H3-Image")
    _switch_to_reference_mode(automation, node_id)
    dom.set_prompt(automation, "站台")
    dom.wait_config(automation, node_id, lambda cfg: dom.config_prompt_text(cfg) == "站台", "baseline prompt")

    automation.eval(
        f"const ed=document.querySelector({json.dumps(PROMPT_INPUT)})?.editor;"
        "if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
        "ed.commands.focus('end');ed.commands.insertContent(' @林夏');return true;"
    )
    candidate_sel = f'[data-testid=prompt-mention-item][data-source=design_sheet][data-design-sheet-id="{sheet_id}"]'
    dom.wait_selector(automation, "[data-testid=prompt-mention-group-design-sheets]", "design sheet mention group")
    dom.wait_selector(automation, candidate_sel, "design sheet mention candidate")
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
    assert "林夏" in slot_text and "2" in slot_text, slot_text
    assert any(
        slot["id"] == slot_id and slot.get("design_sheet_id") == sheet_id
        for slot in dom.get_config(automation, node_id)["references"]
    )
    dom.close_config(automation)
    dom.flush_pending(automation)
