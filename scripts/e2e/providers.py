"""共享供应商注册表、IPC 夹具与真实磁盘 providers.json 保护态辅助"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Iterable

from . import db, dom, harness
from .harness import Automation


def providers_dir(pid: int) -> Path:
    return db.database_path_for_pid(pid).parent


def providers_config_path(pid: int) -> Path:
    return providers_dir(pid) / "providers.json"


def providers_backup_path(pid: int) -> Path:
    return providers_dir(pid) / "providers.json.bak"


def catalog(automation: Automation) -> dict[str, Any]:
    return dom.mygo_call(automation, "Generation.GetRegistryCatalog")


def providers_state(automation: Automation) -> dict[str, Any]:
    return dom.mygo_call(automation, "Generation.GetProvidersState")


def list_providers(automation: Automation) -> list[dict[str, Any]]:
    return providers_state(automation).get("providers", [])


def find_provider(automation: Automation, provider_id: str) -> dict[str, Any] | None:
    return next((p for p in list_providers(automation) if p["id"] == provider_id), None)


def builtin_model_inputs(automation: Automation, model_ids: Iterable[str], *, enabled: bool = True) -> list[dict[str, Any]]:
    catalog_data = catalog(automation)
    kinds: dict[str, str] = {}
    for preset in catalog_data.get("presets", []):
        for model in preset.get("builtin_models", []):
            kinds.setdefault(model["model_id"], model["node_kind"])
    inputs: list[dict[str, Any]] = []
    for model_id in model_ids:
        kind = kinds.get(model_id)
        if kind is None:
            raise AssertionError(f"unknown builtin model {model_id!r}")
        inputs.append({"model_id": model_id, "node_kind": kind, "source": "builtin", "enabled": enabled})
    return inputs


def create_minimax_provider(
    automation: Automation,
    name: str,
    *,
    base_url: str = "",
    site_id: str = "cn",
    api_key: str = "e2e-key",
    models: Iterable[str] = ("MiniMax-H3", "MiniMax-H3-Max", "image-01", "speech-2.8-turbo"),
) -> dict[str, Any]:
    if base_url:
        site_id = ""
    return dom.mygo_call(
        automation,
        "Generation.CreateProvider",
        {
            "name": name,
            "preset_id": "minimax",
            "site_id": site_id,
            "base_url": base_url,
            "api_key": api_key,
            "models": builtin_model_inputs(automation, models),
        },
    )


def ensure_minimax_provider(
    automation: Automation,
    *,
    base_url: str = "",
    name: str = "MiniMax 验收账号",
    models: Iterable[str] = ("MiniMax-H3", "MiniMax-H3-Max", "image-01", "speech-2.8-turbo"),
) -> str:
    for provider in list_providers(automation):
        if provider.get("preset_id") == "minimax":
            return str(provider["id"])
    created = create_minimax_provider(automation, name, base_url=base_url, models=models)
    return str(created["id"])


def create_custom_text_provider(
    automation: Automation,
    name: str,
    *,
    protocol: str,
    base_url: str,
    model_id: str,
    api_key: str = "e2e-key",
    alias: str = "",
    text_overrides: dict[str, Any] | None = None,
    extra_models: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    binding = protocol if "/" in protocol else f"llm/{protocol}"
    models: list[dict[str, Any]] = [
        {
            "model_id": model_id,
            "node_kind": "text",
            "source": "manual",
            "enabled": True,
            "binding": binding,
            **({"alias": alias} if alias else {}),
            **({"text_overrides": text_overrides} if text_overrides else {}),
        }
    ]
    if extra_models:
        models.extend(extra_models)
    return dom.mygo_call(
        automation,
        "Generation.CreateProvider",
        {
            "name": name,
            "preset_id": "",
            "site_id": "",
            "base_url": base_url,
            "api_key": api_key,
            "models": models,
        },
    )


def ping_saved_provider(automation: Automation, provider_id: str) -> dict[str, Any]:
    provider = find_provider(automation, provider_id)
    if provider is None:
        raise AssertionError(f"missing provider {provider_id}")
    draft_models = [
        {
            "model_id": model["model_id"],
            "node_kind": model["node_kind"],
            "binding": model["binding"],
            "enabled": model["enabled"],
        }
        for model in provider.get("models", [])
    ]
    return dom.mygo_call(
        automation,
        "Generation.PingProvider",
        {
            "provider_id": provider_id,
            "preset_id": provider["preset_id"],
            "site_id": provider["site_id"],
            "base_url": provider["base_url"],
            "api_key_mode": "stored",
            "models": draft_models,
        },
    )


def update_provider_models(automation: Automation, provider_id: str, model_ids: Iterable[str]) -> dict[str, Any]:
    provider = find_provider(automation, provider_id)
    if provider is None:
        raise AssertionError(f"missing provider {provider_id}")
    return dom.mygo_call(
        automation,
        "Generation.UpdateProvider",
        {
            "id": provider_id,
            "name": provider["name"],
            "site_id": provider["site_id"],
            "base_url": provider["base_url"],
            "api_key_mode": "keep",
            "models": builtin_model_inputs(automation, model_ids),
        },
    )


def corrupt_providers_files(pid: int) -> tuple[Path, Path]:
    return corrupt_providers_files_at(providers_dir(pid))


def corrupt_providers_files_at(directory: Path) -> tuple[Path, Path]:
    primary, backup = directory / "providers.json", directory / "providers.json.bak"
    primary.parent.mkdir(parents=True, exist_ok=True)
    primary.write_text('{"schema_version": 1, "providers": [{"id": "broken"', encoding="utf-8")
    backup.write_text('{"schema_version": 0, "providers": []}', encoding="utf-8")
    return primary, backup


def write_providers_config(pid: int, raw: str | bytes) -> None:
    write_providers_config_at(providers_dir(pid), raw)


def write_providers_config_at(directory: Path, raw: str | bytes) -> None:
    target = directory / "providers.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(raw, bytes):
        target.write_bytes(raw)
    else:
        target.write_text(raw, encoding="utf-8")


def wait_provider_ping_status(automation: Automation, status: str, label: str, *, timeout: float = 20.0) -> str:
    def check() -> str | None:
        value = automation.eval(
            "const el=document.querySelector('[data-testid=providers-ping-status]');"
            "return el ? {status:el.dataset.status||'',text:el.textContent||''} : null;"
        )
        if value and value["status"] == status:
            return str(value["text"])
        return None

    return str(harness.wait_until(check, label, timeout=timeout))
