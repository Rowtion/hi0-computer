"""Hi0 Guest Runtime modular subsystems extracted from `guest_launcher.py`."""

from __future__ import annotations

import sys
from typing import Any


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


from .atspi_bridge import (  # noqa: E402
    AtspiBridge,
    _ATSPI_ALIAS_GROUPS,
    _ATSPI_REVERSE_DNS_TLDS,
    _atspi_app_matches,
    _atspi_candidate_tokens,
    _atspi_title_matches,
    _normalize_atspi_title,
    _normalize_atspi_token,
    _strip_atspi_suffixes,
)
from .dev_ports import (  # noqa: E402
    DEV_TUNNEL_IDLE_TIMEOUT_SEC,
    PROC_NET_TCP_PATHS,
    _DEV_PORT_RESERVED,
    _is_allowed_dev_port,
    _map_inodes_to_processes,
    _parse_proc_net_bind_ip,
    _parse_proc_net_listen_inodes,
    _relay_bidirectional_sockets,
    _slugify_dev_alias,
    discover_dev_ports,
)
from .theme_sync import (  # noqa: E402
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

__all__ = [
    "AtspiBridge",
    "DEFAULT_THEMES_DIR",
    "DEV_TUNNEL_IDLE_TIMEOUT_SEC",
    "LOCAL_THEMES_DIR",
    "PROC_NET_TCP_PATHS",
    "_ATSPI_ALIAS_GROUPS",
    "_ATSPI_REVERSE_DNS_TLDS",
    "_DEV_PORT_RESERVED",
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
