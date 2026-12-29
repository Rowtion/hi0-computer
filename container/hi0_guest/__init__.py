"""Hi0 Guest Runtime modular subsystems extracted from `guest_launcher.py`."""

from __future__ import annotations

import sys


def launcher_attr(name: str, default=None):
    """Resolve an attribute through `guest_launcher` when loaded so unit test monkeypatches apply seamlessly."""
    mod = sys.modules.get("guest_launcher")
    if mod is not None and hasattr(mod, name):
        return getattr(mod, name)
    return default


def set_launcher_attr(name: str, value) -> None:
    """Synchronize shared runtime state back to `guest_launcher` when loaded."""
    mod = sys.modules.get("guest_launcher")
    if mod is not None:
        setattr(mod, name, value)


_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "_ATSPI_ERRORS": ("atspi_bridge", "_ATSPI_ERRORS"),
    "AtspiBridge": ("atspi_bridge", "AtspiBridge"),
    "AtspiBridgeError": ("atspi_bridge", "AtspiBridgeError"),
    "_atspi_app_matches": ("atspi_bridge", "_atspi_app_matches"),
    "_atspi_title_matches": ("atspi_bridge", "_atspi_title_matches"),
    "DEV_TUNNEL_IDLE_TIMEOUT_SEC": ("dev_ports", "DEV_TUNNEL_IDLE_TIMEOUT_SEC"),
    "PROC_NET_TCP_PATHS": ("dev_ports", "PROC_NET_TCP_PATHS"),
    "_is_allowed_dev_port": ("dev_ports", "_is_allowed_dev_port"),
    "_map_inodes_to_processes": ("dev_ports", "_map_inodes_to_processes"),
    "_parse_proc_net_listen_inodes": ("dev_ports", "_parse_proc_net_listen_inodes"),
    "_relay_bidirectional_sockets": ("dev_ports", "_relay_bidirectional_sockets"),
    "discover_dev_ports": ("dev_ports", "discover_dev_ports"),
    "DEFAULT_THEMES_DIR": ("theme_sync", "DEFAULT_THEMES_DIR"),
    "LOCAL_THEMES_DIR": ("theme_sync", "LOCAL_THEMES_DIR"),
    "apply_theme": ("theme_sync", "apply_theme"),
}


def __getattr__(name: str):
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
    "_ATSPI_ERRORS",
    "AtspiBridge",
    "AtspiBridgeError",
    "_atspi_app_matches",
    "_atspi_title_matches",
    "_is_allowed_dev_port",
    "_map_inodes_to_processes",
    "_parse_proc_net_listen_inodes",
    "_relay_bidirectional_sockets",
    "apply_theme",
    "discover_dev_ports",
    "launcher_attr",
    "set_launcher_attr",
]
