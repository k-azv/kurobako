"""域 4：设置大模态供应商管理、模型 binding、生成面板求值与只读保护态恢复"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import stat
import sys
from typing import Any, Callable

from e2e import db, dom, providers as provider_lib
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    CAP_POSIX_PERMS,
    Automation,
    SuiteContext,
    isolated_desktop,
    make_app_env,
    start_app,
    wait_for,
    wait_for_exit,
    wait_until,
)


REQUIRED_CAPABILITIES: tuple[str, ...] = ()


# --- 本地选择器与状态等待原语 ---

def _sel(test_id: str) -> str:
    return f"[data-testid={json.dumps(test_id)}]"


def _attr(automation: Automation, test_id: str, name: str) -> str:
    return str(
        automation.eval(
            f"return document.querySelector({json.dumps(_sel(test_id))})?.getAttribute({json.dumps(name)})??'';"
        )
    )


def _wait_attr(
    automation: Automation, test_id: str, name: str, expected: str, label: str, *, timeout: float = 10.0
) -> None:
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel(test_id))})?.getAttribute({json.dumps(name)})==={json.dumps(expected)};",
        label,
        timeout=timeout,
    )


def _wait_provider(
    automation: Automation, predicate: Callable[[dict[str, Any]], bool], label: str
) -> dict[str, Any]:
    def check() -> dict[str, Any] | None:
        for provider in provider_lib.list_providers(automation):
            if predicate(provider):
                return provider
        return None

    return wait_until(check, label, timeout=15.0)


def _model_view(provider: dict[str, Any], model_id: str) -> dict[str, Any]:
    return next(model for model in provider["models"] if model["model_id"] == model_id)


def _model_enabled(automation: Automation, provider_id: str, model_id: str) -> bool:
    provider = provider_lib.find_provider(automation, provider_id)
    if provider is None:
        raise AssertionError(f"missing provider {provider_id}")
    return bool(_model_view(provider, model_id)["enabled"])


def _select_provider_row(automation: Automation, provider_id: str, expected_name: str) -> None:
    dom.click(automation, _sel(f"provider-row-{provider_id}"))
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('providers-name-input'))})?.value==={json.dumps(expected_name)};",
        f"provider row {provider_id} selected",
    )


def _open_picker(automation: Automation) -> None:
    dom.click(automation, _sel("providers-add-button"))
    dom.wait_selector(automation, _sel("providers-picker"), "providers picker")


def _press_option(automation: Automation, selector: str) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing option '+{json.dumps(selector)});"
        "el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerType:'mouse',button:0,buttons:1}));"
        "el.click();return true;"
    )


def _press_option_text(automation: Automation, text: str) -> None:
    automation.eval(
        f"const exp={json.dumps(text)},match=v=>{{const t=v.textContent.trim();return t===exp||t.startsWith(exp+'·')||t.startsWith(exp+' ·');}};"
        "const el=[...document.querySelectorAll('[role=option]')].find(match);if(!el)throw new Error('missing option '+exp);"
        "el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerType:'mouse',button:0,buttons:1}));"
        "el.click();return true;"
    )


def _select_option(automation: Automation, trigger_selector: str, label: str) -> None:
    dom.click(automation, trigger_selector)
    matcher = f"const exp={json.dumps(label)},match=v=>{{const t=v.textContent.trim();return t===exp||t.startsWith(exp+'·')||t.startsWith(exp+' ·');}};"
    wait_for(
        automation,
        f"{matcher}return [...document.querySelectorAll('[role=option]')].some(match);",
        f"option {label}",
    )
    _press_option_text(automation, label)


def _choose_binding(automation: Automation, binding: str, *, check_protocol_grouping: bool = False) -> None:
    dom.click(automation, _sel("provider-model-modal-binding-select"))
    dom.wait_selector(automation, _sel("provider-model-modal-binding-popup"), "model binding popup")
    if check_protocol_grouping:
        dom.wait_selector(automation, _sel("provider-model-modal-protocol-group-minimax"), "protocol group minimax")
        option_text = dom.text_of(automation, _sel(f"provider-model-modal-binding-option-{binding}"))
        assert ("/v1/" in option_text or "/v2/" in option_text) and "·" not in option_text, option_text
    option = _sel(f"provider-model-modal-binding-option-{binding}")
    dom.wait_selector(automation, option, f"binding option {binding}")
    _press_option(automation, option)


def _write_models_dev_cache(config_home: Path) -> None:
    data_dir = config_home / "Kurobako"
    data_dir.mkdir(parents=True, exist_ok=True)
    fetched_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    models = {
        "MiniMax-M3": {
            "id": "MiniMax-M3",
            "name": "MiniMax-M3",
            "vision": True,
            "reasoning": True,
            "supported_efforts": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
            "default_effort": "high",
            "max_output_tokens": 524288,
            "default_protocol": "llm/openai_chat",
        },
        "deepseek-3.2": {
            "id": "deepseek-3.2",
            "name": "DeepSeek 3.2",
            "vision": False,
            "reasoning": True,
            "supported_efforts": ["low", "high", "max"],
            "default_effort": "high",
            "max_output_tokens": 163840,
            "default_protocol": "llm/openai_chat",
        },
    }
    (data_dir / "models_dev_cache.json").write_text(
        json.dumps(
            {"schema_version": 1, "fetched_at": fetched_at, "models": models},
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )


def _add_same_as_text_model(
    automation: Automation,
    *,
    model_id: str,
    alias: str,
    search: str,
    option_id: str,
    expected_label: str,
) -> None:
    _set_filter(automation, "text")
    dom.click(automation, _sel("providers-add-model-button"))
    dom.wait_selector(automation, _sel("provider-model-modal"), "model modal")
    _wait_attr(
        automation, "provider-model-modal-kind-text", "aria-pressed", "true", "model modal kind text"
    )
    assert dom.text_of(automation, _sel("provider-model-modal-same-as-select")).strip() == "无"
    dom.set_input(automation, "provider-model-modal-id", model_id)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('provider-model-modal-same-as-select'))})?.disabled===false;",
        "same-as selector enabled",
    )
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('provider-model-modal-same-as-select'))})?.textContent?.trim()==='无';",
        "same-as unlinked",
    )
    dom.click(automation, _sel("provider-model-modal-same-as-select"))
    dom.wait_selector(automation, _sel("provider-model-modal-same-as-popup"), "same-as popup")
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('provider-model-modal-same-as-search'))})?.placeholder==='搜索模型名称或 ID';",
        "same-as search placeholder",
    )
    dom.set_input(automation, "provider-model-modal-same-as-search", search)
    option = _sel(f"provider-model-modal-same-as-option-{option_id}")
    dom.wait_selector(automation, option, f"same-as option {option_id}")
    _press_option(automation, option)
    dom.wait_selector(automation, _sel("provider-model-modal-same-as-popup"), "same-as popup close", absent=True)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('provider-model-modal-same-as-select'))})?.textContent?.includes({json.dumps(expected_label)})===true;",
        f"same-as {expected_label} selected",
    )
    for level in ("low", "high", "max"):
        dom.wait_selector(automation, _sel(f"provider-model-modal-effort-{level}"), f"effort {level} pill")
    for level in ("off", "minimal", "medium", "xhigh"):
        assert not dom.exists(automation, _sel(f"provider-model-modal-effort-{level}")), level
    dom.set_input(automation, "provider-model-modal-alias", alias)
    dom.click(automation, _sel("provider-model-modal-confirm"))
    dom.wait_selector(automation, _sel(f"provider-model-row-{model_id}"), f"model row {model_id}")
    dom.wait_selector(automation, _sel("provider-model-modal"), "model modal close", absent=True)


def _add_custom_model(
    automation: Automation,
    *,
    filter_kind: str,
    expect_kind: str,
    model_id: str,
    alias: str,
    binding: str | None = None,
    mode: str | None = None,
    configure_text: bool = False,
) -> None:
    dom.click(automation, _sel(f"provider-model-filter-{filter_kind}"))
    _wait_attr(automation, f"provider-model-filter-{filter_kind}", "aria-pressed", "true", f"model filter {filter_kind}")
    dom.click(automation, _sel("providers-add-model-button"))
    dom.wait_selector(automation, _sel("provider-model-modal"), "model modal")
    _wait_attr(
        automation, f"provider-model-modal-kind-{expect_kind}", "aria-pressed", "true", f"model modal kind {expect_kind}"
    )
    if mode:
        assert dom.text_of(automation, _sel("provider-model-modal-mode-builtin")) == "等同于"
        assert dom.text_of(automation, _sel("provider-model-modal-mode-protocol")) == "按协议绑定"
        dom.click(automation, _sel(f"provider-model-modal-mode-{mode}"))
        _wait_attr(automation, f"provider-model-modal-mode-{mode}", "aria-pressed", "true", f"binding mode {mode}")
    if binding:
        _choose_binding(automation, binding, check_protocol_grouping=(mode == "protocol"))
    dom.set_input(automation, "provider-model-modal-id", model_id)
    if configure_text:
        dom.click(automation, _sel("provider-model-modal-vision"))
        _wait_attr(automation, "provider-model-modal-vision", "aria-checked", "true", "vision override on")
        dom.click(automation, _sel("provider-model-modal-reasoning"))
        _wait_attr(automation, "provider-model-modal-reasoning", "aria-checked", "true", "reasoning override on")
        dom.wait_selector(automation, _sel("provider-model-modal-efforts"), "scheme B effort pills")
        expected_efforts = [
            ("off", "Off"),
            ("minimal", "Minimal"),
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("xhigh", "XHigh"),
            ("max", "Max"),
        ]
        for level, label in expected_efforts:
            _wait_attr(automation, f"provider-model-modal-effort-{level}", "aria-pressed", "true", f"effort {level} default on")
            assert dom.text_of(automation, _sel(f"provider-model-modal-effort-{level}")) == label
        dom.click(automation, _sel("provider-model-modal-effort-off"))
        _wait_attr(automation, "provider-model-modal-effort-off", "aria-pressed", "false", "effort off toggled off")
        dom.click(automation, _sel("provider-model-modal-size-32768"))
        wait_for(
            automation,
            f"return document.querySelector({json.dumps(_sel('provider-model-modal-max-output'))})?.value==='32768';",
            "max output size filled",
        )
    dom.set_input(automation, "provider-model-modal-alias", alias)
    dom.click(automation, _sel("provider-model-modal-confirm"))
    dom.wait_selector(automation, _sel(f"provider-model-row-{model_id}"), f"model row {model_id}")
    dom.wait_selector(automation, _sel("provider-model-modal"), "model modal close", absent=True)


def _set_filter(automation: Automation, kind: str) -> None:
    dom.click(automation, _sel(f"provider-model-filter-{kind}"))
    _wait_attr(automation, f"provider-model-filter-{kind}", "aria-pressed", "true", f"model filter {kind}")


def _enable_preset_model(automation: Automation, model_id: str) -> None:
    dom.wait_selector(automation, _sel(f"provider-model-row-{model_id}"), f"preset model {model_id}")
    _wait_attr(automation, f"provider-model-switch-{model_id}", "aria-checked", "false", f"model {model_id} initially off")
    dom.click(automation, _sel(f"provider-model-switch-{model_id}"))
    _wait_attr(automation, f"provider-model-switch-{model_id}", "aria-checked", "true", f"model {model_id} enabled")


def _open_param_popover(automation: Automation) -> None:
    if not dom.exists(automation, _sel("configuration-parameter-popover")):
        dom.click(automation, _sel("configuration-parameters-trigger"))
        dom.wait_selector(automation, _sel("configuration-parameter-popover"), "parameter popover")


def _close_param_popover(automation: Automation) -> None:
    if dom.exists(automation, _sel("configuration-parameter-popover")):
        dom.click(automation, _sel("configuration-parameters-trigger"))
        dom.wait_selector(automation, _sel("configuration-parameter-popover"), "parameter popover close", absent=True)


# --- 画布与设置大模态基础探针 ---

def _create_nodes(automation: Automation) -> dict[str, str]:
    nodes: dict[str, str] = {}
    layout = (
        ("video", "video", 140, 220),
        ("audio", "audio", 410, 220),
        ("text_src", "text", 680, 220),
        ("text_tgt", "text", 950, 220),
    )
    for key, kind, x, y in layout:
        nodes[key] = dom.add_node_at(automation, kind, x, y)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(layout)};", "config nodes")
    dom.connect_nodes(automation, nodes["text_src"], nodes["text_tgt"])
    dom.wait_edges_and_refs(automation, 1, {nodes["text_tgt"]: 1})
    return nodes


def _verify_settings_modal_preserves_canvas(automation: Automation) -> None:
    before = automation.eval(
        """
        const vp=document.querySelector('.react-flow__viewport');
        const node=document.querySelector('.react-flow__node');
        const ws=document.querySelector('[data-testid=workspace]');
        if(!vp||!node||!ws) throw new Error('canvas probe targets missing');
        window.__kbCanvasProbe={vp,node};
        Object.defineProperty(vp,'__e2eMarker',{value:'canvas-alive',configurable:true});
        return {x:ws.dataset.viewportX,y:ws.dataset.viewportY,zoom:ws.dataset.viewportZoom,nodes:document.querySelectorAll('.react-flow__node').length};
        """
    )
    dom.open_settings(automation, "general")
    assert dom.exists(automation, _sel("settings-modal"))
    assert _attr(automation, "settings-nav-general", "aria-current") == "page"
    modal_state = automation.eval(
        """
        const m=document.querySelector('[data-testid=settings-modal]');
        const r=m.getBoundingClientRect();
        const p=window.__kbCanvasProbe, ws=document.querySelector('[data-testid=workspace]');
        return {
          within:r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1,
          sameVp:document.querySelector('.react-flow__viewport')===p.vp,
          sameNode:document.querySelector('.react-flow__node')===p.node,
          vpConnected:p.vp.isConnected,nodeConnected:p.node.isConnected,marker:p.vp.__e2eMarker,
          workspace:!!ws,x:ws.dataset.viewportX,y:ws.dataset.viewportY,zoom:ws.dataset.viewportZoom,
          nodes:document.querySelectorAll('.react-flow__node').length
        };
        """
    )
    assert modal_state["within"] and modal_state["workspace"]
    assert modal_state["sameVp"] and modal_state["sameNode"]
    assert modal_state["vpConnected"] and modal_state["nodeConnected"] and modal_state["marker"] == "canvas-alive"
    for key in ("x", "y", "zoom", "nodes"):
        assert modal_state[key] == before[key], (key, before, modal_state)
    dom.close_settings(automation)
    dom.wait_selector(automation, _sel("settings-modal"), "settings modal close", absent=True)
    still_alive = automation.eval(
        """
        const p=window.__kbCanvasProbe;
        return p.vp.isConnected&&p.node.isConnected&&p.vp===document.querySelector('.react-flow__viewport')&&p.vp.__e2eMarker==='canvas-alive';
        """
    )
    assert still_alive, "canvas unmounted after closing settings"


# --- 供应商设置 UI：零模型 Ping、预设/自定义 binding 与模型目录 ---

def _verify_provider_settings(automation: Automation, fake: FakeProviderServer, pid: int) -> dict[str, str]:
    catalog = provider_lib.catalog(automation)
    builtin_video_binding = next(
        model["binding"]
        for model in catalog["builtin_media_models"]
        if model["node_kind"] == "video" and model["model_id"] == "MiniMax-H3"
    )
    protocol_video_binding = next(
        entry["binding"] for entry in catalog["media_protocols"] if entry["node_kind"] == "video"
    )

    dom.open_provider_manager(automation)
    dom.wait_selector(automation, _sel("providers-empty-state"), "providers empty state")

    # 0 模型自定义草稿：Ping 返回 unsupported 且不阻塞保存，保存后可二次确认删除
    _open_picker(automation)
    dom.wait_selector(automation, _sel("providers-picker-preset-minimax"), "minimax preset option")
    dom.set_input(automation, "providers-picker-search", "不存在的供应商")
    dom.wait_selector(automation, _sel("providers-picker-fallback-custom"), "picker custom fallback")
    dom.set_input(automation, "providers-picker-search", "")
    dom.click(automation, _sel("providers-picker-custom"))
    dom.wait_selector(automation, _sel("provider-detail-form"), "custom draft form")
    dom.set_input(automation, "providers-name-input", "零模型工作台")
    dom.set_input(automation, "providers-base-url-input", "https://relay.example.com/v1")
    dom.set_input(automation, "providers-api-key-input", "zero-key")
    assert dom.text_of(automation, _sel("provider-enabled-model-count")).strip() == "0 已启用"
    assert "暂无模型" in dom.text_of(automation, _sel("provider-models-section"))
    dom.click(automation, _sel("providers-ping-button"))
    ping_text = provider_lib.wait_provider_ping_status(automation, "unsupported", "zero-model ping unsupported")
    assert "无可用探测项 · 可直接保存" in ping_text, ping_text
    assert not dom.exists(automation, _sel("providers-ping-items"))
    assert automation.eval(
        f"return document.querySelector({json.dumps(_sel('providers-save-button'))})?.disabled===false;"
    )
    dom.click(automation, _sel("providers-save-button"))
    zero = _wait_provider(automation, lambda p: p["name"] == "零模型工作台", "zero-model provider saved")
    assert zero["models"] == [] and zero["preset_id"] == "" and zero["site_id"] == "", zero
    assert zero["base_url"] == "https://relay.example.com/v1" and zero["has_api_key"] is True, zero
    dom.wait_selector(automation, _sel(f"provider-row-{zero['id']}"), "zero-model provider row")
    dom.click(automation, _sel("providers-delete-button"))
    dom.wait_selector(automation, _sel("providers-delete-confirm"), "delete confirm")
    dom.click(automation, _sel("providers-delete-confirm-cancel"))
    dom.wait_selector(automation, _sel("providers-delete-confirm"), "delete confirm cancel", absent=True)
    dom.click(automation, _sel("providers-delete-button"))
    dom.wait_selector(automation, _sel("providers-delete-confirm"), "delete confirm reopen")
    dom.click(automation, _sel("providers-delete-confirm-accept"))
    wait_until(lambda: provider_lib.find_provider(automation, zero["id"]) is None, "zero-model provider deleted")
    dom.wait_selector(automation, _sel("providers-empty-state"), "providers empty after delete")

    # 自定义供应商：内置模型 binding、协议 binding、文本 LLM binding 与三态覆写
    _open_picker(automation)
    dom.click(automation, _sel("providers-picker-custom"))
    dom.wait_selector(automation, _sel("provider-detail-form"), "custom binding draft form")
    dom.set_input(automation, "providers-name-input", "绑定工作台")
    dom.set_input(automation, "providers-base-url-input", fake.base_url)
    dom.set_input(automation, "providers-api-key-input", "binding-key")
    _add_custom_model(
        automation, filter_kind="video", expect_kind="video", model_id="relay-video", alias="中继视频",
        binding=builtin_video_binding,
    )
    _add_custom_model(
        automation, filter_kind="video", expect_kind="video", model_id="relay-video-proto", alias="协议视频",
        mode="protocol", binding=protocol_video_binding,
    )
    _add_custom_model(
        automation, filter_kind="text", expect_kind="text", model_id="relay-writer", alias="中继编剧",
        binding="llm/openai_chat", configure_text=True,
    )
    _add_custom_model(
        automation, filter_kind="text", expect_kind="text", model_id="relay-claude", alias="中继 Claude",
        binding="llm/anthropic_messages",
    )
    _add_same_as_text_model(
        automation,
        model_id="magpie/deepseek-fast",
        alias="Magpie DeepSeek",
        search="DeepSeek",
        option_id="deepseek-3.2",
        expected_label="DeepSeek 3.2",
    )
    _set_filter(automation, "image")
    assert not dom.exists(automation, _sel("provider-model-row-relay-writer"))
    assert not dom.exists(automation, _sel("provider-model-row-relay-video"))
    _set_filter(automation, "all")
    writer_row = dom.text_of(automation, _sel("provider-model-row-relay-writer"))
    assert "中继编剧" in writer_row and "relay-writer" in writer_row and "思考" in writer_row and "图片输入" in writer_row, writer_row
    dom.click(automation, _sel("providers-save-button"))
    custom = _wait_provider(automation, lambda p: p["name"] == "绑定工作台", "custom binding provider saved")
    models_by_id = {model["model_id"]: model for model in custom["models"]}
    assert set(models_by_id) == {
        "relay-video",
        "relay-video-proto",
        "relay-writer",
        "relay-claude",
        "magpie/deepseek-fast",
    }, models_by_id
    assert custom["preset_id"] == "" and custom["base_url"] == fake.base_url and custom["has_api_key"] is True
    assert "binding-key" not in json.dumps(provider_lib.providers_state(automation), ensure_ascii=False)
    video_view = models_by_id["relay-video"]
    assert video_view["binding"] == builtin_video_binding and video_view["binding_status"] == "resolved", video_view
    assert video_view["source"] == "manual" and video_view["enabled"] is True
    proto_view = models_by_id["relay-video-proto"]
    assert proto_view["binding"] == protocol_video_binding and proto_view["binding_status"] == "resolved", proto_view
    writer_view = models_by_id["relay-writer"]
    assert writer_view["binding"] == "llm/openai_chat" and writer_view["binding_status"] == "resolved", writer_view
    assert writer_view["configured"] is True, writer_view
    text_view = writer_view["text"]
    expected_efforts = ["minimal", "low", "medium", "high", "xhigh", "max"]
    assert text_view["same_as_status"] == "" and "baseline" not in text_view, text_view
    assert text_view["overrides"] == {
        "vision": True,
        "reasoning": True,
        "disabled_efforts": ["off"],
        "max_output_tokens": 32768,
    }, text_view
    effective = text_view["effective"]
    assert effective["vision"] is True and effective["reasoning"] is True and effective["max_output_tokens"] == 32768, effective
    assert effective["available_efforts"] == ["off", "minimal", "low", "medium", "high", "xhigh", "max"], effective
    assert effective["enabled_efforts"] == expected_efforts, effective
    assert effective["default_effort"] == "high", effective
    claude_view = models_by_id["relay-claude"]
    assert claude_view["binding"] == "llm/anthropic_messages" and claude_view["binding_status"] == "resolved", claude_view
    alias_view = models_by_id["magpie/deepseek-fast"]
    assert alias_view["binding"] == "llm/openai_chat" and alias_view["binding_status"] == "resolved", alias_view
    assert alias_view["display_name"] == "Magpie DeepSeek", alias_view
    alias_text = alias_view["text"]
    assert alias_text["same_as"] == "deepseek-3.2" and alias_text["same_as_status"] == "resolved", alias_text
    assert alias_text["baseline"]["supported_efforts"] == ["low", "high", "max"], alias_text
    assert alias_text["baseline"]["vision"] is False and alias_text["baseline"]["reasoning"] is True, alias_text
    assert "overrides" not in alias_text, alias_text
    alias_effective = alias_text["effective"]
    assert alias_effective["available_efforts"] == ["low", "high", "max"], alias_effective
    assert alias_effective["enabled_efforts"] == ["low", "high", "max"], alias_effective
    assert alias_effective["default_effort"] == "high" and alias_effective["max_output_tokens"] == 163840, alias_effective
    alias_row = dom.text_of(automation, _sel("provider-model-row-magpie/deepseek-fast"))
    assert "Magpie DeepSeek" in alias_row and "OpenAI Chat" in alias_row, alias_row
    assert "关联的" not in alias_row, alias_row
    raw_state = json.loads((provider_lib.providers_dir(pid) / "providers.json").read_text(encoding="utf-8"))
    raw_custom = next(provider for provider in raw_state["providers"] if provider["id"] == custom["id"])
    raw_alias = next(model for model in raw_custom["models"] if model["model_id"] == "magpie/deepseek-fast")
    raw_text = raw_alias["text"]
    assert raw_text["same_as"] == "deepseek-3.2" and raw_text["baseline"]["supported_efforts"] == ["low", "high", "max"], raw_alias

    # 预设草稿默认 0 模型，切换自定义 Base URL 并启用四模型后保存
    _open_picker(automation)
    dom.click(automation, _sel("providers-picker-type-text"))
    _wait_attr(automation, "providers-picker-type-text", "aria-pressed", "true", "picker text filter")
    dom.wait_selector(automation, _sel("providers-picker-preset-minimax"), "minimax preset under text filter")
    dom.click(automation, _sel("providers-picker-type-all"))
    dom.click(automation, _sel("providers-picker-preset-minimax"))
    dom.wait_selector(automation, _sel("provider-detail-form"), "preset draft form")
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('providers-name-input'))})?.value==='MiniMax';",
        "preset default name",
    )
    assert dom.text_of(automation, _sel("provider-enabled-model-count")).strip() == "0 已启用"
    assert not dom.exists(automation, _sel("providers-discovery-refresh-button"))
    _wait_attr(automation, "provider-model-switch-MiniMax-H3", "aria-checked", "false", "preset models initially off")
    dom.set_input(automation, "providers-name-input", "本地 MiniMax 主号")
    dom.set_input(automation, "providers-api-key-input", "local-key")
    dom.click(automation, _sel("provider-site-custom"))
    dom.wait_selector(automation, _sel("providers-base-url-reset"), "preset custom base url reset")
    dom.set_input(automation, "providers-base-url-input", fake.base_url)
    _wait_attr(automation, "provider-site-custom", "aria-pressed", "true", "preset custom site active")
    _set_filter(automation, "video")
    for model_id in ("MiniMax-H3", "MiniMax-H3-Max"):
        _enable_preset_model(automation, model_id)
    _set_filter(automation, "audio")
    _enable_preset_model(automation, "speech-2.8-turbo")
    _set_filter(automation, "text")
    _enable_preset_model(automation, "MiniMax-M3")
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('provider-enabled-model-count'))})?.textContent?.trim()==='4 已启用';",
        "preset enabled count",
    )
    dom.click(automation, _sel("providers-save-button"))
    preset = _wait_provider(automation, lambda p: p["name"] == "本地 MiniMax 主号", "preset provider saved")
    assert preset["preset_id"] == "minimax" and preset["site_id"] == "" and preset["base_url"] == fake.base_url, preset
    assert preset["effective_base_url"] == fake.base_url and preset["has_api_key"] is True
    preset_models = {model["model_id"]: model for model in preset["models"]}
    enabled_ids = {model_id for model_id, view in preset_models.items() if view["enabled"]}
    assert enabled_ids == {"MiniMax-H3", "MiniMax-H3-Max", "speech-2.8-turbo", "MiniMax-M3"}, enabled_ids
    for model_id in enabled_ids:
        view = preset_models[model_id]
        assert view["binding_status"] == "resolved" and view["binding"], view
    assert preset_models["MiniMax-H3"]["binding"].startswith("model/minimax/"), preset_models["MiniMax-H3"]
    assert preset_models["MiniMax-M3"]["binding"] == "llm/openai_chat", preset_models["MiniMax-M3"]
    m3_text = preset_models["MiniMax-M3"]["text"]
    assert m3_text["same_as"] == "MiniMax-M3" and m3_text["same_as_status"] == "resolved", m3_text
    assert m3_text["baseline"]["vision"] is True and m3_text["baseline"]["reasoning"] is True, m3_text
    dom.close_settings(automation)
    dom.wait_selector(automation, _sel("settings-modal"), "provider settings close", absent=True)
    assert automation.eval("return window.__kbCanvasProbe.vp.isConnected&&window.__kbCanvasProbe.node.isConnected;")
    return {"custom": custom["id"], "preset": preset["id"]}


# --- 生成面板：等同模型别名沿用关联模型 Thinking Effort 档位 ---

def _verify_same_as_text_model(automation: Automation, provider_id: str, text_node: str) -> None:
    dom.open_config(automation, text_node)
    dom.choose_model(automation, provider_id, "magpie/deepseek-fast")
    dom.wait_config(
        automation,
        text_node,
        lambda d: d.get("model_id") == "magpie/deepseek-fast"
        and d["evaluated"].get("model_status") == "available",
        "same-as alias model selected",
    )
    dom.wait_selector(automation, _sel("configuration-effort-pill-label"), "same-as effort pill label")
    dom.click(automation, _sel("configuration-model-trigger"))
    dom.wait_selector(automation, _sel("configuration-effort-view"), "same-as effort popover")
    ticks = automation.eval(
        "return [...document.querySelectorAll('[data-testid^=configuration-effort-tick-]')].map(el=>({id:el.getAttribute('data-testid'),label:el.textContent.trim()}));"
    )
    assert [tick["id"] for tick in ticks] == [
        "configuration-effort-tick-low",
        "configuration-effort-tick-high",
        "configuration-effort-tick-max",
    ], ticks
    assert [tick["label"] for tick in ticks] == ["Low", "High", "Max"], ticks
    assert dom.text_of(automation, _sel("configuration-effort-readout")) == "High"
    dom.click(automation, _sel("configuration-model-trigger"))
    dom.wait_selector(automation, _sel("configuration-model-popover"), "same-as model popover close", absent=True)
    dom.close_config(automation)


# --- 生成面板：汇总胶囊、自动吸附、锁定、切模型重置与 Ctrl+Z ---

def _verify_video_panel(automation: Automation, preset_id: str, project_id: str, video_node: str) -> None:
    dom.open_config(automation, video_node)
    dom.choose_model(automation, preset_id, "MiniMax-H3-Max")
    dom.wait_config(automation, video_node, lambda d: d.get("input_mode") == "omni-reference", "video initial mode")
    dom.click_text(automation, ".configuration-mode-tabs button", "文生视频")
    dom.wait_config(automation, video_node, lambda d: d.get("input_mode") == "text-to-video", "video t2v mode")
    trigger = _sel("configuration-parameters-trigger")
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(trigger)})?.textContent?.trim()==='16:9 · 768P · 5 秒';",
        "summary capsule defaults",
    )
    assert _attr(automation, "configuration-parameters-trigger", "aria-label") == "生成参数：16:9 · 768P · 5 秒"

    _open_param_popover(automation)
    dom.click(automation, _sel("configuration-parameter-aspect_ratio"))
    wait_for(
        automation,
        "return [...document.querySelectorAll('[role=option]')].some(o=>o.textContent.trim()==='1:1');",
        "aspect ratio options",
    )
    aspect_labels = automation.eval("return [...document.querySelectorAll('[role=option]')].map(o=>o.textContent.trim());")
    assert "自适应" not in aspect_labels and "16:9" in aspect_labels and "1:1" in aspect_labels, aspect_labels
    _press_option_text(automation, "1:1")
    dom.wait_config(automation, video_node, lambda d: d["params"].get("aspect_ratio") == "1:1", "aspect 1:1")
    _select_option(automation, _sel("configuration-parameter-duration"), "15 秒")
    dom.wait_config(automation, video_node, lambda d: d["params"].get("duration") == "15", "duration 15")
    _select_option(automation, _sel("configuration-parameter-resolution"), "2K")
    snapped = dom.wait_config(
        automation,
        video_node,
        lambda d: d["params"].get("resolution") == "2K" and d["params"].get("duration") == "10",
        "2K auto snap duration",
    )
    duration_param = next(p for p in snapped["evaluated"]["parameters"] if p["key"] == "duration")
    duration_options = {option["value"]: option for option in duration_param["options"]}
    assert duration_options["15"]["disabled"] is True and duration_param["effective_value"] == "10", duration_param
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(trigger)})?.textContent?.trim()==='1:1 · 2K · 10 秒';",
        "summary capsule snapped",
    )
    _close_param_popover(automation)

    # 首帧模式锁定 aspect_ratio=adaptive 并显示来源锁定「跟随首帧」
    dom.click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    locked = dom.wait_config(automation, video_node, lambda d: d.get("input_mode") == "first-frame", "first-frame mode")
    locked_aspect = next(p for p in locked["evaluated"]["parameters"] if p["key"] == "aspect_ratio")
    assert locked_aspect["locked"] is True and locked_aspect["effective_value"] == "adaptive", locked_aspect
    assert locked_aspect["lock_source_code"] == "follow_first_frame", locked_aspect
    dom.wait_selector(automation, _sel("configuration-summary-lock"), "summary lock icon")
    wait_for(
        automation,
        f"const b=document.querySelector({json.dumps(trigger)});return b?.textContent?.includes('自适应')&&(b.getAttribute('title')??'').includes('跟随首帧');",
        "summary lock source tooltip",
    )
    _open_param_popover(automation)
    assert automation.eval(
        f"return document.querySelector({json.dumps(_sel('configuration-parameter-aspect_ratio'))})?.disabled===true;"
    )
    assert dom.text_of(automation, _sel("configuration-lock-source-aspect_ratio")).strip() == "跟随首帧"
    _close_param_popover(automation)

    dom.click_text(automation, ".configuration-mode-tabs button", "文生视频")
    dom.wait_config(
        automation,
        video_node,
        lambda d: d.get("input_mode") == "text-to-video" and d["params"].get("aspect_ratio") == "16:9",
        "text-to-video restores aspect",
    )
    _open_param_popover(automation)
    _select_option(automation, _sel("configuration-parameter-resolution"), "768P")
    dom.wait_config(automation, video_node, lambda d: d["params"].get("resolution") == "768P", "resolution 768P")
    _select_option(automation, _sel("configuration-parameter-duration"), "15 秒")
    dom.wait_config(automation, video_node, lambda d: d["params"].get("duration") == "15", "duration 15 restore")
    _select_option(automation, _sel("configuration-parameter-aspect_ratio"), "1:1")
    dom.wait_config(automation, video_node, lambda d: d["params"].get("aspect_ratio") == "1:1", "aspect 1:1 restore")
    _close_param_popover(automation)

    dom.set_prompt(automation, "切模型保留提示词")
    dom.wait_config(
        automation, video_node, lambda d: dom.config_prompt_text(d) == "切模型保留提示词", "switch prompt"
    )
    dom.flush_pending(automation)
    dom.wait_config_idle(automation)
    before = dom.get_config(automation, video_node)
    assert before["model_id"] == "MiniMax-H3-Max" and before["params"].get("duration") == "15"
    assert before["params"].get("aspect_ratio") == "1:1" and before["params"].get("resolution") == "768P"
    undo_before = dom.mygo_call(automation, "Undo.State", project_id)

    dom.choose_model(automation, preset_id, "MiniMax-H3")
    switched = dom.wait_config(
        automation,
        video_node,
        lambda d: d["model_id"] == "MiniMax-H3"
        and d["params"].get("duration") == "5"
        and d["params"].get("resolution") == "768P"
        and d["params"].get("aspect_ratio") == "16:9"
        and "prompt_expansion_mode" not in d["params"],
        "model switch resets params",
    )
    assert switched.get("input_mode") == "text-to-video", switched
    assert dom.config_prompt_text(switched) == "切模型保留提示词"
    undo_after_switch = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_after_switch["depth"] == undo_before["depth"] + 1, (undo_before, undo_after_switch)

    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True, focus=True)
    restored = dom.wait_config(
        automation,
        video_node,
        lambda d: d["model_id"] == "MiniMax-H3-Max"
        and d.get("input_mode") == "text-to-video"
        and d["params"].get("duration") == "15"
        and d["params"].get("aspect_ratio") == "1:1"
        and d["params"].get("resolution") == "768P"
        and d["params"].get("prompt_expansion_mode") == "balanced",
        "model switch undo restore",
    )
    assert dom.config_prompt_text(restored) == "切模型保留提示词"
    undo_after_restore = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_after_restore["depth"] == undo_before["depth"], (undo_before, undo_after_restore)
    dom.close_config(automation)


# --- 生成面板：音频独立音色胶囊与手输自定义 ID ---

def _verify_audio_panel(
    automation: Automation, fake: FakeProviderServer, preset_id: str, audio_node: str
) -> None:
    dom.open_config(automation, audio_node)
    dom.choose_model(automation, preset_id, "speech-2.8-turbo")
    dom.wait_config(automation, audio_node, lambda d: d.get("model_id") == "speech-2.8-turbo", "audio model")
    dom.wait_selector(automation, _sel("configuration-dynamic-voice_id"), "audio voice capsule")
    dom.wait_selector(automation, _sel("configuration-parameters-trigger"), "audio params capsule")
    assert _attr(automation, "configuration-parameters-trigger", "aria-label") == "参数"
    assert not dom.exists(automation, _sel("configuration-summary-lock"))

    dom.click(automation, _sel("configuration-dynamic-voice_id"))
    dom.wait_selector(automation, _sel("dynamic-option-popover"), "voice popover")
    wait_for(
        automation,
        "const b=document.querySelector('[data-testid=refresh-options-button]');return Boolean(b)&&!b.disabled;",
        "voice refresh button ready",
    )
    with fake.lock:
        refreshes_before = fake.voice_refreshes
    dom.click(automation, _sel("refresh-options-button"))
    wait_until(lambda: fake.voice_refreshes > refreshes_before, "voice options refreshed", timeout=10.0)
    wait_for(
        automation,
        "return [...document.querySelectorAll('.configuration-dynamic-options [role=option]')].some(o=>o.textContent.includes('E2E 磁性男声'));",
        "voice options loaded",
    )
    custom_voice = "克隆音色-未合成-01"
    dom.set_input(automation, "", custom_voice, selector="input[aria-label=搜索音色]")
    dom.wait_selector(automation, _sel("configuration-use-custom-value"), "custom voice action")
    assert custom_voice in dom.text_of(automation, _sel("configuration-use-custom-value"))
    dom.click(automation, _sel("configuration-use-custom-value"))
    dom.wait_config(automation, audio_node, lambda d: d["params"].get("voice_id") == custom_voice, "custom voice selected")
    dom.wait_selector(automation, _sel("dynamic-option-popover"), "voice popover close", absent=True)
    displayed = automation.eval(
        f"return document.querySelector({json.dumps(_sel('configuration-dynamic-voice_id') + ' [data-dynamic-value]')})?.textContent;"
    )
    assert displayed == custom_voice, displayed
    dom.close_config(automation)


# --- 生成面板：disabled 模型原地一键启用 ---

def _verify_disabled_model_enable(
    automation: Automation, preset_id: str, preset_name: str, text_node: str
) -> None:
    dom.open_config(automation, text_node)
    dom.choose_model(automation, preset_id, "MiniMax-M3")
    dom.set_prompt(automation, "禁用保留提示词")
    dom.wait_config(
        automation, text_node, lambda d: dom.config_prompt_text(d) == "禁用保留提示词", "text prompt"
    )
    assert not dom.exists(automation, _sel("configuration-parameter-reasoning_effort"))
    dom.wait_selector(automation, _sel("configuration-effort-pill-label"), "merged effort pill")
    dom.click(automation, _sel("configuration-model-trigger"))
    dom.wait_selector(automation, _sel("configuration-effort-view"), "merged effort popover")
    assert not dom.exists(automation, _sel("config-manage-providers"))
    dom.click(automation, _sel("configuration-switch-model-row"))
    dom.wait_selector(automation, _sel("configuration-models-view"), "merged models view")
    assert not dom.exists(automation, _sel("config-manage-providers"))
    dom.click(automation, _sel("configuration-back-to-effort"))
    dom.wait_selector(automation, _sel("configuration-effort-view"), "back to effort view")
    dom.click(automation, _sel("configuration-effort-tick-medium"))
    dom.wait_config(automation, text_node, lambda d: d["params"].get("reasoning_effort") == "medium", "reasoning medium")
    assert dom.text_of(automation, _sel("configuration-effort-readout")) == "Medium"
    dom.click(automation, _sel("configuration-effort-tick-high"))
    dom.wait_config(automation, text_node, lambda d: d["params"].get("reasoning_effort") == "high", "reasoning high")
    assert dom.text_of(automation, _sel("configuration-effort-readout")) == "High"
    assert dom.text_of(automation, _sel("configuration-effort-pill-label")) == "High"
    dom.click(automation, _sel("configuration-model-trigger"))
    dom.wait_selector(automation, _sel("configuration-model-popover"), "merged popover close", absent=True)
    dom.flush_pending(automation)
    dom.wait_config_idle(automation)
    before = dom.get_config(automation, text_node)
    assert len(before["references"]) == 1 and before["evaluated"]["model_status"] == "available", before
    dom.close_config(automation)

    dom.open_provider_manager(automation)
    _select_provider_row(automation, preset_id, preset_name)
    _set_filter(automation, "text")
    _wait_attr(automation, "provider-model-switch-MiniMax-M3", "aria-checked", "true", "M3 initially enabled")
    dom.click(automation, _sel("provider-model-switch-MiniMax-M3"))
    _wait_attr(automation, "provider-model-switch-MiniMax-M3", "aria-checked", "false", "M3 toggled off")
    dom.wait_selector(automation, _sel("provider-dirty-dot"), "provider dirty dot")
    dom.click(automation, _sel("providers-save-button"))
    wait_until(
        lambda: not _model_enabled(automation, preset_id, "MiniMax-M3"), "M3 disabled persisted", timeout=15.0
    )
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('providers-save-button'))})?.disabled===true;",
        "disabled save settled",
    )
    dom.close_settings(automation)

    dom.open_config(automation, text_node)
    dom.wait_selector(automation, _sel("configuration-model-status-banner"), "disabled model banner")
    wait_for(
        automation,
        "const b=document.querySelector('[data-testid=configuration-model-status-banner]');"
        "return b?.dataset.modelStatus==='disabled'&&b.textContent.includes('当前模型已禁用');",
        "disabled banner content",
    )
    assert _attr(automation, "configuration-model-trigger", "data-model-status") == "disabled"
    assert dom.exists(automation, _sel("configuration-enable-model"))
    assert automation.eval(
        f"return document.querySelector({json.dumps(_sel('configuration-generate'))})?.disabled===true;"
    )
    mid = dom.get_config(automation, text_node)
    assert dom.config_prompt_text(mid) == "禁用保留提示词" and mid["params"].get("reasoning_effort") == "high"
    assert len(mid["references"]) == 1 and mid["revision"] == before["revision"], mid
    dom.click(automation, _sel("configuration-enable-model"))
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=configuration-model-status-banner]');",
        "disabled banner cleared",
    )
    wait_until(lambda: _model_enabled(automation, preset_id, "MiniMax-M3"), "M3 enabled by inline action", timeout=15.0)
    dom.wait_config(automation, text_node, lambda d: d["evaluated"]["model_status"] == "available", "M3 available")
    after = dom.get_config(automation, text_node)
    assert after["provider_id"] == preset_id and after["model_id"] == "MiniMax-M3", after
    assert dom.config_prompt_text(after) == "禁用保留提示词" and after["params"].get("reasoning_effort") == "high"
    assert len(after["references"]) == 1 and after["revision"] == before["revision"], after
    assert _attr(automation, "configuration-model-trigger", "data-model-status") == ""
    dom.close_config(automation)


# --- 供应商在途任务锁与禁用控件 ---

def _verify_task_lock(
    automation: Automation, preset_id: str, preset_name: str, project_id: str, video_node: str, db_path: Path
) -> str:
    new_name = f"{preset_name} 锁定改名"
    with db.temporary_task_lock(
        db_path,
        project_id=project_id,
        node_id=video_node,
        node_kind="video",
        status="queued",
        provider_id=preset_id,
        model_id="MiniMax-H3-Max",
        input_mode="text-to-video",
    ):
        dom.open_provider_manager(automation)
        lock_state = wait_until(
            lambda: p
            if (p := provider_lib.find_provider(automation, preset_id)) is not None and p["active_task_count"] == 1
            else None,
            "provider active task count in state",
            timeout=10.0,
        )
        assert lock_state["active_task_count"] == 1, lock_state
        _select_provider_row(automation, preset_id, preset_name)
        wait_for(
            automation,
            f"const row=document.querySelector({json.dumps(_sel(f'provider-row-{preset_id}'))});"
            "const l=row?.querySelector('[data-testid=provider-task-lock]');"
            "const badge=document.querySelector('[data-testid=provider-active-tasks-badge]');"
            "return Boolean(l)&&l.getAttribute('aria-label')==='有进行中的生成任务'&&(badge?.textContent??'').includes('1 个任务进行中');",
            "provider rail task lock and badge",
        )
        controls = automation.eval(
            """
            const g=id=>document.querySelector(`[data-testid="${id}"]`);
            return {
              siteCustom:g('provider-site-custom')?.disabled===true,
              baseURL:g('providers-base-url-input')?.disabled===true,
              baseURLReset:g('providers-base-url-reset')?.disabled===true,
              del:g('providers-delete-button')?.disabled===true,
              delTitle:g('providers-delete-button')?.getAttribute('title')??'',
              name:g('providers-name-input')?.disabled===false,
              key:g('providers-api-key-input')?.disabled===false
            };
            """
        )
        assert controls["siteCustom"] and controls["baseURL"] and controls["baseURLReset"] and controls["del"], controls
        assert "1 个任务进行中" in controls["delTitle"], controls
        assert controls["name"] and controls["key"], controls
        dom.set_input(automation, "providers-name-input", new_name)
        dom.set_input(automation, "providers-api-key-input", "rotated-key")
        assert not dom.exists(automation, _sel("providers-confirm-same-account"))
        dom.wait_selector(automation, _sel("provider-dirty-dot"), "locked provider dirty dot")
        dom.click(automation, _sel("providers-save-button"))
        updated = wait_until(
            lambda: p
            if (p := provider_lib.find_provider(automation, preset_id)) is not None and p["name"] == new_name
            else None,
            "locked provider rename save",
            timeout=15.0,
        )
        assert updated["active_task_count"] == 1 and updated["has_api_key"] is True, updated
        assert updated["site_id"] == "" and updated["base_url"].startswith("http://127.0.0.1:"), updated
        assert not dom.exists(automation, _sel("providers-form-error"))
        wait_for(
            automation,
            f"return document.querySelector({json.dumps(_sel('providers-save-button'))})?.disabled===true;",
            "locked provider save settled",
        )
        dom.close_settings(automation)
        dom.wait_selector(automation, _sel("settings-modal"), "settings close under lock", absent=True)

    dom.open_provider_manager(automation)
    _select_provider_row(automation, preset_id, new_name)
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=provider-task-lock]')&&!document.querySelector('[data-testid=provider-active-tasks-badge]');",
        "provider lock cleared after task removal",
    )
    unlocked = automation.eval(
        """
        const g=id=>document.querySelector(`[data-testid="${id}"]`);
        return {
          siteCustom:g('provider-site-custom')?.disabled===false,
          baseURL:g('providers-base-url-input')?.disabled===false,
          baseURLReset:g('providers-base-url-reset')?.disabled===false,
          del:g('providers-delete-button')?.disabled===false
        };
        """
    )
    assert all(unlocked.values()), unlocked
    dom.close_settings(automation)
    return new_name


# --- 真实磁盘双损坏只读保护态：重新加载与重置配置退出 ---

def _quit_gracefully(session: Any) -> None:
    session.automation.menu("文件", "退出 Kurobako")
    wait_for_exit(session.process, timeout=15.0)
    session.close(graceful=False)


def _main_phase(
    automation: Automation, pid: int, env: dict[str, str], fake: FakeProviderServer
) -> dict[str, Any]:
    dom.wait_selector(automation, "[data-testid=project-list]", "project list")
    dom.open_settings(automation, "general")
    assert dom.exists(automation, _sel("settings-modal"))
    dom.close_settings(automation)
    dom.wait_selector(automation, _sel("settings-modal"), "home settings close", absent=True)

    project_id = dom.create_project(automation, "配置与供应商验收")
    nodes = _create_nodes(automation)
    _verify_settings_modal_preserves_canvas(automation)
    ids = _verify_provider_settings(automation, fake, pid)
    _verify_same_as_text_model(automation, ids["custom"], nodes["text_src"])
    _verify_video_panel(automation, ids["preset"], project_id, nodes["video"])
    _verify_audio_panel(automation, fake, ids["preset"], nodes["audio"])
    _verify_disabled_model_enable(automation, ids["preset"], "本地 MiniMax 主号", nodes["text_tgt"])
    new_name = _verify_task_lock(
        automation, ids["preset"], "本地 MiniMax 主号", project_id, nodes["video"], db.database_path_for_pid(pid)
    )
    dom.flush_pending(automation)
    return {"project": project_id, "custom": ids["custom"], "preset": ids["preset"], "preset_name": new_name}


def _protection_phase(
    ctx: SuiteContext,
    automation: Automation,
    state: dict[str, Any],
    providers_dir: Path,
    original_primary: bytes,
) -> None:
    expected_ids = {state["custom"], state["preset"]}
    current = provider_lib.providers_state(automation)
    assert current["status"] == "read_only_protected" and current["providers"] == [], current
    protection = current["protection"]
    assert protection and protection["config_path"] == str(providers_dir / "providers.json"), protection
    assert protection["backup_path"] == str(providers_dir / "providers.json.bak"), protection
    files = {file["target"]: file for file in protection["files"]}
    assert set(files) == {"primary", "backup"}, files
    for file in files.values():
        assert file["exists"] is True and file["parse_error"], file
    corrupt_primary = (providers_dir / "providers.json").read_bytes()
    corrupt_backup = (providers_dir / "providers.json.bak").read_bytes()
    assert corrupt_primary != original_primary

    dom.open_project(automation, state["project"])
    dom.open_provider_manager(automation)
    dom.wait_selector(automation, _sel("providers-protection-banner"), "protection banner")
    for test_id in (
        "providers-action-reload",
        "providers-action-open-config",
        "providers-action-copy-agent",
        "providers-action-reset-config",
    ):
        assert dom.exists(automation, _sel(test_id)), test_id
    banner_text = dom.text_of(automation, _sel("providers-protection-banner"))
    assert "无法读取供应商配置 · 只读保护态" in banner_text and "已暂停配置写入与新任务提交" in banner_text
    assert "原文件未被覆盖" in banner_text
    details = dom.text_of(automation, _sel("providers-protection-details"))
    for target in ("primary", "backup"):
        assert files[target]["path"] in details and files[target]["parse_error"] in details
    assert not dom.exists(automation, _sel("providers-empty-state"))
    assert (providers_dir / "providers.json").read_bytes() == corrupt_primary
    assert (providers_dir / "providers.json.bak").read_bytes() == corrupt_backup

    dom.click(automation, _sel("providers-action-copy-agent"))
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(_sel('providers-action-copy-agent'))})?.textContent?.includes('已复制');",
        "copy for Agent feedback",
    )

    # 修复主文件后经「重新加载」退出保护态并恢复供应商
    provider_lib.write_providers_config_at(providers_dir, original_primary)
    assert (providers_dir / "providers.json").read_bytes() == original_primary
    dom.click(automation, _sel("providers-action-reload"))
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=providers-protection-banner]');",
        "protection exited via reload",
    )
    reloaded = wait_until(
        lambda: s
        if (s := provider_lib.providers_state(automation))["status"] == "ready"
        and {p["id"] for p in s["providers"]} == expected_ids
        else None,
        "reload provider state restored",
        timeout=15.0,
    )
    for provider in reloaded["providers"]:
        assert all(model["binding_status"] == "resolved" for model in provider["models"]), provider
    assert (providers_dir / "providers.json").read_bytes() == original_primary
    assert (providers_dir / "providers.json.bak").read_bytes() == corrupt_backup
    wait_for(
        automation,
        "return document.querySelectorAll('[data-testid^=provider-row-]').length===2&&!document.querySelector('[data-testid=providers-protection-banner]');",
        "provider rows restored after reload",
    )

    # 再次真实写入双损坏并经重新加载回到保护态，随后经「重置配置」退出
    primary, backup = provider_lib.corrupt_providers_files_at(providers_dir)
    corrupt_primary = primary.read_bytes()
    corrupt_backup = backup.read_bytes()
    protected_again = dom.mygo_call(automation, "Generation.ReloadProviders")
    assert protected_again["status"] == "read_only_protected" and protected_again["providers"] == [], protected_again
    dom.close_settings(automation)
    dom.wait_selector(automation, _sel("settings-modal"), "settings close before protected reopen", absent=True)
    dom.open_provider_manager(automation)
    dom.wait_selector(automation, _sel("providers-protection-banner"), "protection banner after disk reload")
    assert (providers_dir / "providers.json").read_bytes() == corrupt_primary
    assert (providers_dir / "providers.json.bak").read_bytes() == corrupt_backup

    dom.click(automation, _sel("providers-action-reset-config"))
    dom.wait_selector(automation, _sel("providers-reset-confirm"), "reset confirm")
    dialog_text = dom.text_of(automation, _sel("providers-reset-confirm"))
    assert "重置供应商配置？" in dialog_text and "原损坏文件将备份至" in dialog_text
    templates = [dom.text_of(automation, _sel(f"providers-reset-backup-path-{i}")) for i in range(2)]
    assert any(path.endswith("providers.json.corrupt.<timestamp>") for path in templates), templates
    assert any(path.endswith("providers.json.bak.corrupt.<timestamp>") for path in templates), templates
    dom.click(automation, _sel("providers-reset-confirm-cancel"))
    dom.wait_selector(automation, _sel("providers-reset-confirm"), "reset confirm cancel", absent=True)
    assert dom.exists(automation, _sel("providers-protection-banner"))

    dom.click(automation, _sel("providers-action-reset-config"))
    dom.wait_selector(automation, _sel("providers-reset-confirm"), "reset confirm reopen")
    dom.click(automation, _sel("providers-reset-confirm-accept"))
    dom.wait_selector(automation, _sel("providers-reset-toast"), "reset toast")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=providers-protection-banner]');",
        "protection exited via reset",
    )
    dom.wait_selector(automation, _sel("providers-empty-state"), "providers empty after reset")
    reset_state = provider_lib.providers_state(automation)
    assert reset_state["status"] == "ready" and reset_state["providers"] == [], reset_state
    toast_paths = [dom.text_of(automation, _sel(f"providers-reset-toast-path-{i}")) for i in range(2)]
    assert len(toast_paths) == 2 and all(Path(path).is_file() for path in toast_paths), toast_paths
    archives = {Path(path).name: Path(path).read_bytes() for path in toast_paths}
    assert any(
        name.startswith("providers.json.corrupt.") and data == corrupt_primary
        for name, data in archives.items()
    ), archives
    assert any(
        name.startswith("providers.json.bak.corrupt.") and data == corrupt_backup
        for name, data in archives.items()
    ), archives
    assert not (providers_dir / "providers.json.bak").exists()
    clean = (providers_dir / "providers.json").read_bytes()
    assert json.loads(clean) == {"schema_version": 1, "providers": []}
    if ctx.has_capability(CAP_POSIX_PERMS):
        assert stat.S_IMODE((providers_dir / "providers.json").stat().st_mode) == 0o600
    else:
        ctx.record_skip("providers_file_mode_0600", CAP_POSIX_PERMS, "Windows NTFS does not enforce POSIX 0o600 bits")
    dom.click(automation, _sel("providers-reset-toast-dismiss"))
    dom.wait_selector(automation, _sel("providers-reset-toast"), "reset toast dismiss", absent=True)
    dom.close_settings(automation)


def run(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir() as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        _write_models_dev_cache(temp_path / "config")
        with FakeProviderServer() as fake, isolated_desktop(temp_path, env):
            session = start_app(
                ctx.app, env, socket_path, temp_path / "main.log", wait_selector="[data-testid=project-list]"
            )
            try:
                state = _main_phase(session.automation, session.pid, env, fake)
                _quit_gracefully(session)
            except BaseException:
                session.log_file.flush()
                print(session.log_path.read_text(errors="replace")[-8000:], file=sys.stderr)
                raise
            finally:
                session.close(graceful=False)

            providers_dir = db.database_path(Path(env["XDG_CONFIG_HOME"])).parent
            original_primary = (providers_dir / "providers.json").read_bytes()
            disk_providers = json.loads(original_primary)["providers"]
            assert {provider["id"] for provider in disk_providers} == {state["custom"], state["preset"]}
            provider_lib.corrupt_providers_files_at(providers_dir)

            protected_session = start_app(
                ctx.app,
                env,
                socket_path,
                temp_path / "protection.log",
                wait_selector="[data-testid=project-list]",
            )
            try:
                _protection_phase(ctx, protected_session.automation, state, providers_dir, original_primary)
                _quit_gracefully(protected_session)
            finally:
                protected_session.close(graceful=False)
