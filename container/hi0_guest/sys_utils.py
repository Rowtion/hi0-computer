"""Lightweight stdlib-only OS and socket helpers for Hi0 guest daemons.

Keeps imports strictly to ``os`` and ``socket`` so standalone daemons
(``session_supervisor.py``, ``audio_streamer.py``, ``guest_launcher.py``) avoid
pulling in ``shutil``, HTTP framing modules, or ``json`` during cold start.
"""

from __future__ import annotations

import os
import socket


def which_executable(name: str) -> str | None:
    """Lightweight POSIX PATH lookup avoiding eager shutil import."""
    if not name:
        return None
    if os.sep in name:
        return name if os.path.isfile(name) and os.access(name, os.X_OK) else None
    path_env = os.environ.get("PATH")
    if path_env is None:
        path_env = os.defpath
    if not path_env:
        return None
    for directory in path_env.split(os.pathsep):
        candidate = os.path.join(directory or ".", name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def probe_unix_socket(path: str, timeout: float = 0.25) -> bool:
    """Return True if an AF_UNIX stream socket at ``path`` actively accepts connections."""
    if not path:
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(path)
            return True
    except OSError:
        return False
