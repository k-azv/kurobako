"""域 4：供应商创建持久化（API Key 脱敏）与同进程运行时只读保护态恢复"""

from __future__ import annotations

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


def _sel(test_id: str) -> str:
    return f"[data-testid={json.dumps(test_id)}]"


def _wait_provider(
    automation: Automation, predicate: Callable[[dict[str, Any]], bool], label: str
) -> dict[str, Any]:
    def check() -> dict[str, Any] | None:
        for provider in provider_lib.list_providers(automation):
            if predicate(provider):
                return provider
        return None

    return wait_until(check, label, timeout=15.0)


def _quit_gracefully(session: Any) -> None:
    session.automation.menu("文件", "退出 Kurobako")
    wait_for_exit(session.process, timeout=15.0)
    session.close(graceful=False)


def _verify_create_and_persist_provider(
    automation: Automation, fake: FakeProviderServer, providers_dir: Path
) -> tuple[str, bytes]:
    dom.open_provider_manager(automation)
    dom.wait_selector(automation, _sel("providers-empty-state"), "providers empty state")
    dom.click(automation, _sel("providers-add-button"))
    dom.wait_selector(automation, _sel("providers-picker"), "providers picker")
    dom.click(automation, _sel("providers-picker-preset-minimax"))
    dom.wait_selector(automation, _sel("provider-detail-form"), "preset draft form")

    dom.set_input(automation, "providers-name-input", "本地 MiniMax 主号")
    dom.set_input(automation, "providers-api-key-input", "secret-e2e-key-01")
    dom.click(automation, _sel("provider-site-custom"))
    dom.set_input(automation, "providers-base-url-input", fake.base_url)
    dom.click(automation, _sel("provider-model-filter-video"))
    dom.click(automation, _sel("provider-model-switch-MiniMax-H3"))
    dom.click(automation, _sel("providers-save-button"))

    saved = _wait_provider(automation, lambda p: p["name"] == "本地 MiniMax 主号", "provider saved")
    assert saved["preset_id"] == "minimax" and saved["base_url"] == fake.base_url and saved["has_api_key"] is True, saved
    # 公开 IPC 返回体禁止泄漏明文 API Key
    assert "secret-e2e-key-01" not in json.dumps(provider_lib.providers_state(automation), ensure_ascii=False)

    primary_path = providers_dir / "providers.json"
    original_primary = primary_path.read_bytes()
    disk_data = json.loads(original_primary)
    assert any(p["id"] == saved["id"] for p in disk_data["providers"]), disk_data
    dom.close_settings(automation)
    dom.wait_selector(automation, _sel("settings-modal"), "settings modal close", absent=True)
    return saved["id"], original_primary


def _verify_runtime_protection_and_recovery(
    ctx: SuiteContext,
    automation: Automation,
    provider_id: str,
    providers_dir: Path,
    original_primary: bytes,
) -> None:
    # 同进程内双损坏 + ReloadProviders 触发运行时只读保护态（省掉额外冷启）
    primary, backup = provider_lib.corrupt_providers_files_at(providers_dir)
    corrupt_primary = primary.read_bytes()
    corrupt_backup = backup.read_bytes()
    protected = dom.mygo_call(automation, "Generation.ReloadProviders")
    assert protected["status"] == "read_only_protected" and protected["providers"] == [], protected
    protection = protected["protection"]
    files = {file["target"]: file for file in protection["files"]}
    assert set(files) == {"primary", "backup"} and all(f["exists"] and f["parse_error"] for f in files.values()), files

    dom.open_provider_manager(automation)
    dom.wait_selector(automation, _sel("providers-protection-banner"), "protection banner")
    banner_text = dom.text_of(automation, _sel("providers-protection-banner"))
    assert "无法读取供应商配置 · 只读保护态" in banner_text and "原文件未被覆盖" in banner_text, banner_text
    details = dom.text_of(automation, _sel("providers-protection-details"))
    for target in ("primary", "backup"):
        assert files[target]["path"] in details and files[target]["parse_error"] in details
    assert not dom.exists(automation, _sel("providers-empty-state"))
    assert primary.read_bytes() == corrupt_primary
    assert backup.read_bytes() == corrupt_backup

    # 修复主文件后经 UI「重新加载」退出保护态并恢复供应商
    provider_lib.write_providers_config_at(providers_dir, original_primary)
    dom.click(automation, _sel("providers-action-reload"))
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=providers-protection-banner]');",
        "protection exited via reload",
    )
    reloaded = wait_until(
        lambda: s
        if (s := provider_lib.providers_state(automation))["status"] == "ready"
        and any(p["id"] == provider_id for p in s["providers"])
        else None,
        "reload provider state restored",
        timeout=15.0,
    )
    assert reloaded["providers"][0]["base_url"] and primary.read_bytes() == original_primary

    # 再次双损坏并重载进入保护态，经「重置配置」生成 .corrupt.<timestamp> 备份并校验 0600 权限
    provider_lib.corrupt_providers_files_at(providers_dir)
    corrupt_primary = primary.read_bytes()
    corrupt_backup = backup.read_bytes()
    assert dom.mygo_call(automation, "Generation.ReloadProviders")["status"] == "read_only_protected"
    dom.close_settings(automation)
    dom.wait_selector(automation, _sel("settings-modal"), "settings close before protected reopen", absent=True)
    dom.open_provider_manager(automation)
    dom.wait_selector(automation, _sel("providers-protection-banner"), "protection banner after reload")

    dom.click(automation, _sel("providers-action-reset-config"))
    dom.wait_selector(automation, _sel("providers-reset-confirm"), "reset confirm")
    dom.click(automation, _sel("providers-reset-confirm-accept"))
    dom.wait_selector(automation, _sel("providers-reset-toast"), "reset toast")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=providers-protection-banner]');",
        "protection exited via reset",
    )
    dom.wait_selector(automation, _sel("providers-empty-state"), "providers empty after reset")

    toast_paths = [dom.text_of(automation, _sel(f"providers-reset-toast-path-{i}")) for i in range(2)]
    assert len(toast_paths) == 2 and all(Path(path).is_file() for path in toast_paths), toast_paths
    archives = {Path(path).name: Path(path).read_bytes() for path in toast_paths}
    assert any(name.startswith("providers.json.corrupt.") and data == corrupt_primary for name, data in archives.items()), archives
    assert any(name.startswith("providers.json.bak.corrupt.") and data == corrupt_backup for name, data in archives.items()), archives
    assert not backup.exists()
    assert json.loads(primary.read_bytes()) == {"schema_version": 1, "providers": []}
    if ctx.has_capability(CAP_POSIX_PERMS):
        assert stat.S_IMODE(primary.stat().st_mode) == 0o600
    else:
        ctx.record_skip("providers_file_mode_0600", CAP_POSIX_PERMS, "Windows NTFS does not enforce POSIX 0o600 bits")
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
        with FakeProviderServer() as fake, isolated_desktop(temp_path, env):
            session = start_app(
                ctx.app, env, socket_path, temp_path / "main.log", wait_selector="[data-testid=project-list]"
            )
            try:
                dom.wait_selector(session.automation, "[data-testid=project-list]", "project list")
                dom.create_project(session.automation, "配置与供应商验收")
                providers_dir = db.database_path(Path(env["XDG_CONFIG_HOME"])).parent
                provider_id, original_primary = _verify_create_and_persist_provider(
                    session.automation, fake, providers_dir
                )
                _verify_runtime_protection_and_recovery(
                    ctx, session.automation, provider_id, providers_dir, original_primary
                )
                _quit_gracefully(session)
            except BaseException:
                session.log_file.flush()
                print(session.log_path.read_text(errors="replace")[-8000:], file=sys.stderr)
                raise
            finally:
                session.close(graceful=False)
