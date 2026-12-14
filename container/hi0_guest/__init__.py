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
from .cdp_bridge import (  # noqa: E402
    CDP_BUF_SHRINK_THRESHOLD,
    CdpPipeClient,
    CdpPortProxy,
    MAX_CDP_BATCH_COMMANDS,
    MAX_CDP_FRAME_BYTES,
    MAX_CDP_PORT_CONNS,
    _SimpleCdpWebSocket,
    _sanitize_loopback_ws_path,
    _validate_cdp_port,
    _validate_ws_path,
)
from .dev_ports import (  # noqa: E402
    DEV_TUNNEL_IDLE_TIMEOUT_SEC,
    PROC_NET_TCP_PATHS,
    _DEV_PORT_RESERVED,
    _is_allowed_dev_port,
    _lookup_loopback_peer_uid,
    _map_inodes_to_processes,
    _parse_proc_net_listen_inodes,
    _relay_bidirectional_sockets,
    _resolve_blocked_local_uids,
    _slugify_dev_alias,
    discover_dev_ports,
)
from .theme_sync import (  # noqa: E402
    DEFAULT_THEMES_DIR,
    LOCAL_THEMES_DIR,
    _copy_theme_asset,
    _discover_foot_ptys,
    _foot_supports_sigusr_theme_switch,
    _parse_foot_osc_palette,
    _patch_siyuan_native_frame,
    _resolve_theme_asset,
    _sync_app_themes_and_profiles,
    _sync_foot_ptys_osc,
    _sync_obsidian_config,
    _sync_siyuan_config,
    _update_gtk_ini_dark,
    apply_theme,
)

__all__ = [
    "AtspiBridge",
    "CDP_BUF_SHRINK_THRESHOLD",
    "CdpPipeClient",
    "CdpPortProxy",
    "DEFAULT_THEMES_DIR",
    "DEV_TUNNEL_IDLE_TIMEOUT_SEC",
    "LOCAL_THEMES_DIR",
    "MAX_CDP_BATCH_COMMANDS",
    "MAX_CDP_FRAME_BYTES",
    "MAX_CDP_PORT_CONNS",
    "PROC_NET_TCP_PATHS",
    "_ATSPI_ALIAS_GROUPS",
    "_ATSPI_REVERSE_DNS_TLDS",
    "_DEV_PORT_RESERVED",
    "_SimpleCdpWebSocket",
    "_atspi_app_matches",
    "_atspi_candidate_tokens",
    "_atspi_title_matches",
    "_copy_theme_asset",
    "_discover_foot_ptys",
    "_foot_supports_sigusr_theme_switch",
    "_is_allowed_dev_port",
    "_lookup_loopback_peer_uid",
    "_map_inodes_to_processes",
    "_normalize_atspi_title",
    "_normalize_atspi_token",
    "_parse_foot_osc_palette",
    "_parse_proc_net_listen_inodes",
    "_patch_siyuan_native_frame",
    "_relay_bidirectional_sockets",
    "_resolve_blocked_local_uids",
    "_resolve_theme_asset",
    "_sanitize_loopback_ws_path",
    "_slugify_dev_alias",
    "_strip_atspi_suffixes",
    "_sync_app_themes_and_profiles",
    "_sync_foot_ptys_osc",
    "_sync_obsidian_config",
    "_sync_siyuan_config",
    "_update_gtk_ini_dark",
    "_validate_cdp_port",
    "_validate_ws_path",
    "apply_theme",
    "discover_dev_ports",
    "launcher_attr",
    "set_launcher_attr",
]
