"""Hi0 Guest Runtime modular subsystems extracted from `guest_launcher.py`."""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .atspi_bridge import (
        _ATSPI_ALIAS_GROUPS,
        _ATSPI_ERRORS,
        _ATSPI_REVERSE_DNS_TLDS,
        AtspiBridge,
        AtspiBridgeError,
        _atspi_app_matches,
        _atspi_candidate_tokens,
        _atspi_title_matches,
        _normalize_atspi_title,
        _normalize_atspi_token,
        _strip_atspi_suffixes,
    )
    from .dev_ports import (
        _DEV_PORT_RESERVED,
        DEV_TUNNEL_IDLE_TIMEOUT_SEC,
        PROC_NET_TCP_PATHS,
        _is_allowed_dev_port,
        _map_inodes_to_processes,
        _parse_proc_net_bind_ip,
        _parse_proc_net_listen_inodes,
        _relay_bidirectional_sockets,
        _slugify_dev_alias,
        discover_dev_ports,
    )
    from .theme_sync import (
        DEFAULT_THEMES_DIR,
        LOCAL_THEMES_DIR,
        _copy_theme_asset,
        _discover_foot_ptys,
        _parse_foot_osc_palette,
        _resolve_theme_asset,
        _sync_foot_ptys_osc,
        _update_gtk_ini_dark,
        apply_theme,
    )


def launcher_attr(name: str, default: Any = None) -> Any:
    """Resolve an attribute through `guest_launcher` when loaded so unit test monkeypatches apply seamlessly."""
    mod = sys.modules.get("guest_launcher")
    if mod is not None and hasattr(mod, name):
        return getattr(mod, name)
    return default


def set_launcher_attr(name: str, value: Any) -> None:
    """Synchronize shared runtime state back to `guest_launcher` when loaded."""
    mod = sys.modules.get("guest_launcher")
    if mod is not None:
        setattr(mod, name, value)


_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "_ATSPI_ALIAS_GROUPS": ("atspi_bridge", "_ATSPI_ALIAS_GROUPS"),
    "_ATSPI_ERRORS": ("atspi_bridge", "_ATSPI_ERRORS"),
    "_ATSPI_REVERSE_DNS_TLDS": ("atspi_bridge", "_ATSPI_REVERSE_DNS_TLDS"),
    "AtspiBridge": ("atspi_bridge", "AtspiBridge"),
    "AtspiBridgeError": ("atspi_bridge", "AtspiBridgeError"),
    "_atspi_app_matches": ("atspi_bridge", "_atspi_app_matches"),
    "_atspi_candidate_tokens": ("atspi_bridge", "_atspi_candidate_tokens"),
    "_atspi_title_matches": ("atspi_bridge", "_atspi_title_matches"),
    "_normalize_atspi_title": ("atspi_bridge", "_normalize_atspi_title"),
    "_normalize_atspi_token": ("atspi_bridge", "_normalize_atspi_token"),
    "_strip_atspi_suffixes": ("atspi_bridge", "_strip_atspi_suffixes"),
    "_DEV_PORT_RESERVED": ("dev_ports", "_DEV_PORT_RESERVED"),
    "DEV_TUNNEL_IDLE_TIMEOUT_SEC": ("dev_ports", "DEV_TUNNEL_IDLE_TIMEOUT_SEC"),
    "PROC_NET_TCP_PATHS": ("dev_ports", "PROC_NET_TCP_PATHS"),
    "_is_allowed_dev_port": ("dev_ports", "_is_allowed_dev_port"),
    "_map_inodes_to_processes": ("dev_ports", "_map_inodes_to_processes"),
    "_parse_proc_net_bind_ip": ("dev_ports", "_parse_proc_net_bind_ip"),
    "_parse_proc_net_listen_inodes": ("dev_ports", "_parse_proc_net_listen_inodes"),
    "_relay_bidirectional_sockets": ("dev_ports", "_relay_bidirectional_sockets"),
    "_slugify_dev_alias": ("dev_ports", "_slugify_dev_alias"),
    "discover_dev_ports": ("dev_ports", "discover_dev_ports"),
    "DEFAULT_THEMES_DIR": ("theme_sync", "DEFAULT_THEMES_DIR"),
    "LOCAL_THEMES_DIR": ("theme_sync", "LOCAL_THEMES_DIR"),
    "_copy_theme_asset": ("theme_sync", "_copy_theme_asset"),
    "_discover_foot_ptys": ("theme_sync", "_discover_foot_ptys"),
    "_parse_foot_osc_palette": ("theme_sync", "_parse_foot_osc_palette"),
    "_resolve_theme_asset": ("theme_sync", "_resolve_theme_asset"),
    "_sync_foot_ptys_osc": ("theme_sync", "_sync_foot_ptys_osc"),
    "_update_gtk_ini_dark": ("theme_sync", "_update_gtk_ini_dark"),
    "apply_theme": ("theme_sync", "apply_theme"),
}


def __getattr__(name: str) -> Any:
    target = _LAZY_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    import importlib

    submodule_name, attr_name = target
    module = importlib.import_module(f".{submodule_name}", __name__)
    value = getattr(module, attr_name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))


__all__ = [
    "DEFAULT_THEMES_DIR",
    "DEV_TUNNEL_IDLE_TIMEOUT_SEC",
    "LOCAL_THEMES_DIR",
    "PROC_NET_TCP_PATHS",
    "_ATSPI_ALIAS_GROUPS",
    "_ATSPI_ERRORS",
    "_ATSPI_REVERSE_DNS_TLDS",
    "_DEV_PORT_RESERVED",
    "AtspiBridge",
    "AtspiBridgeError",
    "_atspi_app_matches",
    "_atspi_candidate_tokens",
    "_atspi_title_matches",
    "_copy_theme_asset",
    "_discover_foot_ptys",
    "_is_allowed_dev_port",
    "_map_inodes_to_processes",
    "_normalize_atspi_title",
    "_normalize_atspi_token",
    "_parse_foot_osc_palette",
    "_parse_proc_net_bind_ip",
    "_parse_proc_net_listen_inodes",
    "_relay_bidirectional_sockets",
    "_resolve_theme_asset",
    "_slugify_dev_alias",
    "_strip_atspi_suffixes",
    "_sync_foot_ptys_osc",
    "_update_gtk_ini_dark",
    "apply_theme",
    "discover_dev_ports",
    "launcher_attr",
    "set_launcher_attr",
]
