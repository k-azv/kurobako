"""批量导出真实桌面 E2E 闭环（多选右键真实磁盘导出、同 Blob 去重与同名防覆盖）"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from e2e import db, dom, media_fixtures, providers
from e2e.harness import Automation, wait_for


def _managed_blob_path(db_path: Path, asset_id: str) -> tuple[str, Path]:
    rows = db.query_readonly(
        db_path,
        "SELECT b.id AS blob_id, b.relative_path AS rel FROM project_assets pa JOIN blobs b ON b.id = pa.blob_id WHERE pa.id = ?",
        (asset_id,),
    )
    assert len(rows) == 1 and rows[0]["rel"], (asset_id, rows)
    return str(rows[0]["blob_id"]), db_path.parent / "media" / str(rows[0]["rel"])


def verify_batch_export_flow(
    automation: Automation,
    pid: int,
    temp_path: Path,
    fixtures: dict[str, Any],
    *,
    deselect: Callable[[Automation], None],
    select_box: Callable[[Automation, list[str]], None],
) -> None:
    export_project = dom.create_project(automation, "Batch Export")
    provider_id = providers.ensure_minimax_provider(
        automation,
        name="MiniMax 验收账号",
        models=("image-01",),
    )
    db_path = db.database_path_for_pid(pid)

    batch_src = temp_path / "batch-src"
    batch_src.mkdir(parents=True, exist_ok=True)
    v1_path = media_fixtures.write_png(batch_src / "开场画面-V1.png", 12, 8, (201, 91, 64))
    v2_path = media_fixtures.write_png(batch_src / "开场画面-V2.png", 16, 10, (54, 134, 188))
    vid_path = batch_src / "运镜视频.mp4"
    vid_path.write_bytes(fixtures["video"].read_bytes())
    aud_path = batch_src / "环境音效.wav"
    aud_path.write_bytes(fixtures["audio"].read_bytes())

    # 构造多版本图片节点（V1/V2 均含生成元数据，当前选用 V2）及共享 V2 Blob 的副本节点
    img_primary = dom.add_node_at(automation, "image", 180, 160)
    v1_asset = dom.import_node_media(automation, img_primary, v1_path)
    temp_node = dom.add_node_at(automation, "image", 920, 440)
    v2_asset = dom.import_node_media(automation, temp_node, v2_path)
    for aid in (v1_asset, v2_asset):
        db.insert_asset_metadata(
            db_path,
            asset_id=aid,
            project_id=export_project,
            provider_id=provider_id,
            model_id="image-01",
            input_mode="text-to-image",
            prompt_text="batch export scene",
        )
    versions = db.insert_generation_versions(db_path, img_primary, [v1_asset, v2_asset])
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", img_primary, versions[-1]["id"])
    wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(img_primary)})).current_asset_id==={json.dumps(v2_asset)};",
        "batch export primary selects V2",
    )
    dom.node_context(automation, temp_node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{temp_node}"]', "batch export temp node deleted", absent=True)
    dom.rename_node(automation, img_primary, "开场画面")

    img_dup = str(
        dom.mygo_call(automation, "Projects.CreateCanvasNodeFromAsset", export_project, v2_asset, 420, 120)["node"]["id"]
    )
    dom.wait_selector(automation, f'[data-id="{img_dup}"]', "batch export duplicate node")
    dom.rename_node(automation, img_dup, "开场画面副本")

    aud_node = dom.add_node_at(automation, "audio", 180, 360)
    aud_asset = dom.import_node_media(automation, aud_node, aud_path)
    dom.rename_node(automation, aud_node, "环境音效")

    txt_node = dom.add_node_at(automation, "text", 420, 360)
    dom.open_text_editor(automation, txt_node)
    dom.type_in_editor(automation, "第一幕 雨夜街道镜头")
    dom.close_text_editor(automation)
    dom.flush_pending(automation)
    dom.rename_node(automation, txt_node, "分镜剧本")

    vid_node = dom.add_node_at(automation, "video", 840, 240)
    vid_asset = dom.import_node_media(automation, vid_node, vid_path)
    dom.rename_node(automation, vid_node, "运镜视频")

    # 固定无重叠布局，确保框选精确覆盖前 4 个节点而排除右侧 vid_node
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        export_project,
        [
            {"id": img_primary, "x": 120, "y": 120, "z_index": 1},
            {"id": img_dup, "x": 400, "y": 120, "z_index": 2},
            {"id": aud_node, "x": 120, "y": 320, "z_index": 3},
            {"id": txt_node, "x": 400, "y": 320, "z_index": 4},
            {"id": vid_node, "x": 860, "y": 220, "z_index": 5},
        ],
    )
    dom.flush_pending(automation)
    dom.wait_node_positions(
        automation,
        {
            img_primary: (120.0, 120.0),
            img_dup: (400.0, 120.0),
            aud_node: (120.0, 320.0),
            txt_node: (400.0, 320.0),
            vid_node: (860.0, 220.0),
        },
        "batch export arranged nodes",
    )
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "batch export fit view")
    dom.flush_pending(automation)
    dom.wait_for_saved(automation)

    v1_blob, _ = _managed_blob_path(db_path, v1_asset)
    v2_blob, v2_managed_path = _managed_blob_path(db_path, v2_asset)
    dup_blob, _ = _managed_blob_path(db_path, str(dom.get_node(automation, img_dup)["current_asset_id"]))
    _, aud_managed_path = _managed_blob_path(db_path, aud_asset)
    _, vid_managed_path = _managed_blob_path(db_path, vid_asset)
    assert v2_blob == dup_blob and v1_blob != v2_blob, (v1_blob, v2_blob, dup_blob)

    expected_text_body = str(dom.get_node(automation, txt_node)["text_body"])
    assert "第一幕 雨夜街道镜头" in expected_text_body, expected_text_body

    undo_before = dom.mygo_call(automation, "Undo.State", export_project)
    project_before = dom.mygo_call(automation, "Projects.GetProject", export_project)

    # 1. 多选右键「导出选中成果…」：仅预勾选中节点、同 Blob 去重、预置同名文件零修改并自动 (2) 编号
    selection_out = temp_path / "batch-out-selection"
    selection_out.mkdir(parents=True, exist_ok=True)
    sentinel_bytes = b"external-existing-file-must-not-be-overwritten"
    (selection_out / "开场画面.png").write_bytes(sentinel_bytes)

    deselect(automation)
    selected_targets = [img_primary, img_dup, aud_node, txt_node]
    select_box(automation, selected_targets)
    wait_for(
        automation,
        "return [...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id).sort().join(',')==="
        f"{json.dumps(','.join(sorted(selected_targets)))};",
        "batch export multi selection",
    )
    dom.context_menu(automation, f'[data-id="{img_primary}"]')
    dom.wait_selector(automation, "[data-testid=selection-context-menu]", "selection context menu", visible=True)
    dom.wait_selector(automation, "[data-testid=selection-context-export]", "selection export item", visible=True)
    assert automation.eval(
        "return document.querySelector('[data-testid=selection-context-export]')?.getAttribute('aria-disabled')!=='true';"
    )
    dom.click(automation, "[data-testid=selection-context-export]")
    dom.wait_selector(automation, "[data-testid=batch-export-dialog]", "batch export dialog (selection)", visible=True)
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=\"batch-export-check-{img_primary}\"]');",
        "batch export candidates loaded (selection)",
    )
    selection_state = automation.eval(
        f"""
        const checked = id => document.querySelector(`[data-testid="batch-export-check-${{id}}"]`)?.getAttribute('aria-checked');
        return {{
          canvasTab: document.querySelector('[data-testid=batch-export-source-canvas]')?.getAttribute('aria-selected'),
          genOnly: document.querySelector('[data-testid=batch-export-generated-only]')?.getAttribute('aria-pressed'),
          primary: checked({json.dumps(img_primary)}),
          dup: checked({json.dumps(img_dup)}),
          aud: checked({json.dumps(aud_node)}),
          txt: checked({json.dumps(txt_node)}),
          vid: checked({json.dumps(vid_node)}),
          dupBadge: !!document.querySelector({json.dumps(f'[data-testid="batch-export-dup-{img_dup}"]')}),
          summary: document.querySelector('[data-testid=batch-export-summary]')?.textContent?.trim() ?? '',
          submit: document.querySelector('[data-testid=batch-export-submit]')?.textContent?.trim() ?? '',
        }};
        """
    )
    assert selection_state["canvasTab"] == "true" and selection_state["genOnly"] == "false", selection_state
    assert selection_state["primary"] == "true" and selection_state["dup"] == "true", selection_state
    assert selection_state["aud"] == "true" and selection_state["txt"] == "true", selection_state
    assert selection_state["vid"] == "false" and selection_state["dupBadge"] is True, selection_state
    assert "将导出 3 个文件" in selection_state["summary"] and "已合并 1 项重复" in selection_state["summary"], selection_state
    assert "选择目录并导出（3）" in selection_state["submit"], selection_state

    dom.install_native_responses(automation, {"MediaFiles.ChooseExportDirectory": str(selection_out)})
    dom.click(automation, "[data-testid=batch-export-submit]")
    dom.wait_selector(automation, "[data-testid=batch-export-result]", "batch export result (selection)", visible=True)
    result_text = dom.text_of(automation, "[data-testid=batch-export-result]")
    assert "成功 3 项" in result_text and "跳过重复 1 项" in result_text and str(selection_out) in result_text, result_text
    assert sorted(p.name for p in selection_out.iterdir()) == sorted(
        ["开场画面.png", "开场画面 (2).png", "环境音效.wav", "分镜剧本.md"]
    ), sorted(p.name for p in selection_out.iterdir())
    media_fixtures.assert_export_matches(selection_out / "开场画面.png", sentinel_bytes)
    media_fixtures.assert_export_matches(selection_out / "开场画面 (2).png", v2_managed_path)
    media_fixtures.assert_export_matches(selection_out / "环境音效.wav", aud_managed_path)
    media_fixtures.assert_export_matches(selection_out / "分镜剧本.md", expected_text_body.encode("utf-8"))
    dom.click(automation, "[data-testid=batch-export-done]")
    dom.wait_selector(automation, "[data-testid=batch-export-dialog]", "batch export dialog closed", absent=True)

    # 校验整批导出零副作用且单文件「另存为」不受影响
    assert dom.mygo_call(automation, "Undo.State", export_project) == undo_before
    assert dom.mygo_call(automation, "Projects.GetProject", export_project)["updated_at"] == project_before["updated_at"]
    deselect(automation)
    single_out = temp_path / "single-after-batch.mp4"
    dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(single_out)})
    dom.node_context(automation, vid_node, "node-context-export")
    media_fixtures.wait_export_bytes(single_out, vid_managed_path)
