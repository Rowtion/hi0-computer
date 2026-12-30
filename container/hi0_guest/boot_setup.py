"""Consolidated root boot setup for the Hi0 container runtime.

Runs once as PID 1 root via ``python3 -I`` before ``hi0-firewall.sh`` and
capability-dropped session launch, replacing per-path shell fork loops and
multiple cold-started Python helpers with a single precompiled module.
"""

from __future__ import annotations

import base64
import errno
import glob
import grp
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
import time
from collections.abc import Iterable, Mapping
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from typing import Any, NamedTuple

GUI_UID = 1000
GUI_GID = 1000
LAUNCHER_UID = 1001
LAUNCHER_GID = 1001

_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_OPT_APP_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_MOUNT_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_MOUNTINFO_OCTAL_RE = re.compile(r"\\([0-7]{3})")
_WSL_MOUNT_MAX_WORKERS = 4

# Per-category timeout budgets sized to keep worst-case guest boot setup well
# inside the 20s entrypoint outer timeout and the 30s Hub readiness deadline.
_TIMEOUT_EXIT_CODE = 124
_UMOUNT_TIMEOUT_SEC = 3.0
_MOUNT_DRVFS_TIMEOUT_SEC = 6.0
_SHM_REMOUNT_TIMEOUT_SEC = 3.0
_WSL_MOUNT_POOL_TIMEOUT_SEC = 10.0
_USER_GROUP_TIMEOUT_SEC = 5.0
_PROBE_TIMEOUT_SEC = 3.0
_SETFACL_TIMEOUT_SEC = 5.0
_LDCONFIG_TIMEOUT_SEC = 10.0

_ROOT_SYS_DIRS = (
    "/opt/hi0-apps",
    "/opt/hi0-apps/apt-cache",
    "/opt/hi0-apps/apt-cache/partial",
    "/opt/hi0-apps/opt",
)

_USER_MKDIR_DIRS = (
    "/opt/hi0-apps/user",
    "/opt/hi0-apps/user/bin",
    "/opt/hi0-apps/user/apps",
    "/opt/hi0-apps/user/applications",
    "/opt/hi0-apps/user/icons",
    "/opt/hi0-apps/user/npm-global/bin",
    "/opt/hi0-apps/user/pnpm",
    "/opt/hi0-apps/user/pipx",
    "/opt/hi0-apps/user/python/bin",
    "/opt/hi0-apps/user/R/library",
    "/opt/hi0-apps/user/uv/tools",
    "/opt/hi0-apps/user/uv/cache",
    "/opt/hi0-apps/user/bun/bin",
    "/opt/hi0-apps/user/cargo/bin",
    "/opt/hi0-apps/user/rustup",
    "/opt/hi0-apps/user/go/bin",
    "/opt/hi0-apps/user/go/pkg/mod",
    "/opt/hi0-apps/user/mise/shims",
    "/opt/hi0-apps/user/mise/cache",
    "/opt/hi0-apps/user/dotfiles/gh",
    "/opt/hi0-apps/user/dotfiles/ssh",
    "/opt/hi0-apps/user/dotfiles/kube",
    "/opt/hi0-apps/user/dotfiles/aws",
    "/opt/hi0-apps/user/agents/claude",
    "/opt/hi0-apps/user/agents/codex",
    "/opt/hi0-apps/user/agents/openclaw",
    "/opt/hi0-apps/user/agents/opencode",
    "/opt/hi0-apps/user/agents/antigravity",
)

_USER_SKELETON_CHOWN_DIRS = (
    "/opt/hi0-apps/user",
    "/opt/hi0-apps/user/bin",
    "/opt/hi0-apps/user/apps",
    "/opt/hi0-apps/user/applications",
    "/opt/hi0-apps/user/icons",
    "/opt/hi0-apps/user/npm-global",
    "/opt/hi0-apps/user/npm-global/bin",
    "/opt/hi0-apps/user/pnpm",
    "/opt/hi0-apps/user/pipx",
    "/opt/hi0-apps/user/python",
    "/opt/hi0-apps/user/python/bin",
    "/opt/hi0-apps/user/R",
    "/opt/hi0-apps/user/R/library",
    "/opt/hi0-apps/user/uv",
    "/opt/hi0-apps/user/uv/tools",
    "/opt/hi0-apps/user/uv/cache",
    "/opt/hi0-apps/user/bun",
    "/opt/hi0-apps/user/bun/bin",
    "/opt/hi0-apps/user/cargo",
    "/opt/hi0-apps/user/cargo/bin",
    "/opt/hi0-apps/user/rustup",
    "/opt/hi0-apps/user/go",
    "/opt/hi0-apps/user/go/bin",
    "/opt/hi0-apps/user/go/pkg",
    "/opt/hi0-apps/user/go/pkg/mod",
    "/opt/hi0-apps/user/mise",
    "/opt/hi0-apps/user/mise/shims",
    "/opt/hi0-apps/user/mise/cache",
    "/opt/hi0-apps/user/agents",
    "/opt/hi0-apps/user/agents/claude",
    "/opt/hi0-apps/user/agents/codex",
    "/opt/hi0-apps/user/agents/openclaw",
    "/opt/hi0-apps/user/agents/opencode",
    "/opt/hi0-apps/user/agents/antigravity",
    "/opt/hi0-apps/user/dotfiles",
    "/opt/hi0-apps/user/dotfiles/gh",
    "/opt/hi0-apps/user/dotfiles/ssh",
    "/opt/hi0-apps/user/dotfiles/kube",
    "/opt/hi0-apps/user/dotfiles/aws",
)

_USER_RECURSIVE_MIGRATION_DIRS = (
    "/opt/hi0-apps/user/bin",
    "/opt/hi0-apps/user/apps",
    "/opt/hi0-apps/user/applications",
    "/opt/hi0-apps/user/icons",
    "/opt/hi0-apps/user/npm-global",
    "/opt/hi0-apps/user/pnpm",
    "/opt/hi0-apps/user/pipx",
    "/opt/hi0-apps/user/python",
    "/opt/hi0-apps/user/R",
    "/opt/hi0-apps/user/uv",
    "/opt/hi0-apps/user/bun",
    "/opt/hi0-apps/user/cargo",
    "/opt/hi0-apps/user/rustup",
    "/opt/hi0-apps/user/go",
    "/opt/hi0-apps/user/mise",
    "/opt/hi0-apps/user/dotfiles",
    "/opt/hi0-apps/user/agents",
)

_USER_CHMOD_0755_DIRS = (
    "/opt/hi0-apps/user",
    "/opt/hi0-apps/user/bin",
    "/opt/hi0-apps/user/apps",
    "/opt/hi0-apps/user/applications",
    "/opt/hi0-apps/user/icons",
    "/opt/hi0-apps/user/python",
    "/opt/hi0-apps/user/python/bin",
    "/opt/hi0-apps/user/npm-global",
    "/opt/hi0-apps/user/npm-global/bin",
    "/opt/hi0-apps/user/pnpm",
    "/opt/hi0-apps/user/pipx",
    "/opt/hi0-apps/user/R",
    "/opt/hi0-apps/user/R/library",
    "/opt/hi0-apps/user/uv",
    "/opt/hi0-apps/user/uv/tools",
    "/opt/hi0-apps/user/uv/cache",
    "/opt/hi0-apps/user/bun",
    "/opt/hi0-apps/user/bun/bin",
    "/opt/hi0-apps/user/cargo",
    "/opt/hi0-apps/user/cargo/bin",
    "/opt/hi0-apps/user/rustup",
    "/opt/hi0-apps/user/go",
    "/opt/hi0-apps/user/go/bin",
    "/opt/hi0-apps/user/go/pkg",
    "/opt/hi0-apps/user/go/pkg/mod",
    "/opt/hi0-apps/user/mise",
    "/opt/hi0-apps/user/mise/shims",
    "/opt/hi0-apps/user/mise/cache",
    "/opt/hi0-apps/user/dotfiles",
)

_USER_CHMOD_0755_SET = frozenset(_USER_CHMOD_0755_DIRS)
_USER_CHMOD_0700_SET = frozenset(
    (
        "/opt/hi0-apps/user/agents",
        "/opt/hi0-apps/user/dotfiles/ssh",
    )
)

_USER_DOTFILES = (
    "/opt/hi0-apps/user/dotfiles/gitconfig",
    "/opt/hi0-apps/user/dotfiles/npmrc",
    "/opt/hi0-apps/user/dotfiles/bash_history",
)

_PERSIST_DIR_LINKS = (
    ("/workspace/downloads", "/home/guiuser/Downloads"),
    ("/opt/hi0-apps/user/applications", "/home/guiuser/.local/share/applications"),
    ("/opt/hi0-apps/user/icons", "/home/guiuser/.local/share/icons"),
    ("/opt/hi0-apps/user/agents/claude", "/home/guiuser/.claude"),
    ("/opt/hi0-apps/user/agents/codex", "/home/guiuser/.codex"),
    ("/opt/hi0-apps/user/agents/openclaw", "/home/guiuser/.openclaw"),
    ("/opt/hi0-apps/user/agents/opencode", "/home/guiuser/.config/opencode"),
    ("/opt/hi0-apps/user/agents/antigravity", "/home/guiuser/.config/Antigravity"),
    ("/opt/hi0-apps/user/dotfiles/gh", "/home/guiuser/.config/gh"),
    ("/opt/hi0-apps/user/dotfiles/kube", "/home/guiuser/.kube"),
    ("/opt/hi0-apps/user/dotfiles/aws", "/home/guiuser/.aws"),
    ("/opt/hi0-apps/user/dotfiles/ssh", "/home/guiuser/.ssh"),
)

_PERSIST_FILE_LINKS = (
    ("/opt/hi0-apps/user/dotfiles/gitconfig", "/home/guiuser/.gitconfig"),
    ("/opt/hi0-apps/user/dotfiles/npmrc", "/home/guiuser/.npmrc"),
)

_STATE_DIRS = (
    "/var/lib/hi0-state",
    "/var/lib/hi0-state/browser-profile",
    "/var/lib/hi0-state/config",
    "/var/lib/hi0-state/config/chromium",
    "/var/lib/hi0-state/config/gtk-3.0",
    "/var/lib/hi0-state/config/gtk-4.0",
    "/var/lib/hi0-state/config/foot",
    "/var/lib/hi0-state/local-share",
)

_EXT4_CACHE_DIRS = (
    "/var/cache/hi0-ext4",
    "/var/cache/hi0-ext4/npm",
    "/var/cache/hi0-ext4/pnpm-store",
    "/var/cache/hi0-ext4/uv",
    "/var/cache/hi0-ext4/pip",
    "/var/cache/hi0-ext4/cargo",
    "/var/cache/hi0-ext4/tmp",
    "/home/agent",
    "/home/agent/work",
)

_STATE_SEED_LINKS = (
    ("/var/lib/hi0-state/browser-profile", "/var/lib/hi0-browser-profile"),
    ("/var/lib/hi0-state/config/chromium", "/home/guiuser/.config/chromium"),
    ("/var/lib/hi0-state/config/gtk-3.0", "/home/guiuser/.config/gtk-3.0"),
    ("/var/lib/hi0-state/config/gtk-4.0", "/home/guiuser/.config/gtk-4.0"),
    ("/var/lib/hi0-state/config/foot", "/home/guiuser/.config/foot"),
    ("/var/lib/hi0-state/local-share", "/home/guiuser/.local/share/hi0-desktop"),
)


def _format_cmd_for_log(cmd: list[str]) -> str:
    """Format a subprocess argv as a single bounded line without leaking env/secrets."""
    rendered = " ".join(" ".join(str(arg).split()) for arg in cmd)
    if len(rendered) > 240:
        return f"{rendered[:237]}..."
    return rendered


def _run_bounded(
    cmd: list[str],
    *,
    timeout: float,
    stdout: int | None = None,
    stderr: int | None = None,
    context: str = "",
) -> tuple[int, bool]:
    """Run ``cmd`` with an explicit timeout, logging diagnostics to stderr on timeout.

    Returns ``(returncode, timed_out)``.
    """
    try:
        res = subprocess.run(
            cmd,
            stdout=stdout,
            stderr=stderr,
            check=False,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        ctx_suffix = f" ({context})" if context else ""
        sys.stderr.write(
            f"[hi0-boot] subprocess timed out after {timeout:g}s{ctx_suffix}: "
            f"{_format_cmd_for_log(cmd)}\n"
        )
        sys.stderr.flush()
        return _TIMEOUT_EXIT_CODE, True
    return res.returncode, False


def _strip_trailing_slashes(path: str) -> str:
    stripped = path.rstrip("/")
    if not stripped:
        return "/" if path.startswith("/") else ""
    return stripped


def resolve_parent_dir(path: str) -> str:
    """Return parent directory of ``path`` handling trailing/repeated slashes."""
    if not path:
        return "."
    cur = _strip_trailing_slashes(path)
    if cur == "/":
        return "/"
    if "/" not in cur:
        return "."
    parent = cur.rsplit("/", 1)[0].rstrip("/")
    return parent if parent else "/"


def _is_cacheable_path(path: str) -> bool:
    return (
        path.startswith("/")
        and "//" not in path
        and "/./" not in path
        and "/../" not in path
        and not path.endswith(("/.", "/.."))
    )


def _invalidate_stat_cache(
    stat_cache: dict[str, os.stat_result] | None,
    path: str,
    *,
    recursive: bool = False,
) -> None:
    if stat_cache is None:
        return
    norm = _strip_trailing_slashes(path)
    if not norm:
        return
    stat_cache.pop(norm, None)
    if recursive:
        prefix = "/" if norm == "/" else f"{norm}/"
        for key in [k for k in stat_cache if k.startswith(prefix)]:
            stat_cache.pop(key, None)


def _lstat_cached(
    path: str, stat_cache: dict[str, os.stat_result] | None
) -> os.stat_result:
    if stat_cache is not None and path in stat_cache:
        return stat_cache[path]
    st = os.lstat(path)
    if (
        stat_cache is not None
        and _is_cacheable_path(path)
        and not stat.S_ISLNK(st.st_mode)
    ):
        stat_cache[path] = st
    return st


def path_has_no_symlinks(
    path: str, *, stat_cache: dict[str, os.stat_result] | None = None
) -> bool:
    """Return True only if ``path`` and all of its existing parent components are non-symlinks."""
    if not path:
        return True
    cur = _strip_trailing_slashes(path)
    if cur in ("/", "."):
        return True
    while cur and cur not in ("/", "."):
        if stat_cache is None or cur not in stat_cache:
            try:
                st = os.lstat(cur)
            except FileNotFoundError:
                pass
            except OSError:
                return False
            else:
                if stat.S_ISLNK(st.st_mode):
                    return False
                if stat_cache is not None and _is_cacheable_path(cur):
                    stat_cache[cur] = st
        if "/" not in cur:
            break
        nxt = cur.rsplit("/", 1)[0].rstrip("/")
        if not nxt or nxt == cur:
            break
        cur = nxt
    return True


def _unlink_if_symlink(
    path: str, *, stat_cache: dict[str, os.stat_result] | None = None
) -> None:
    _invalidate_stat_cache(stat_cache, path, recursive=True)
    try:
        st = os.lstat(path)
    except OSError:
        return
    if stat.S_ISLNK(st.st_mode):
        try:
            os.unlink(path)
        except OSError:
            pass


def _replace_symlink(
    src: str, dst: str, *, stat_cache: dict[str, os.stat_result] | None = None
) -> None:
    _invalidate_stat_cache(stat_cache, dst, recursive=True)
    try:
        st = os.lstat(dst)
    except FileNotFoundError:
        try:
            os.symlink(src, dst)
        except OSError:
            pass
        return
    except OSError:
        return
    if stat.S_ISLNK(st.st_mode):
        try:
            if os.readlink(dst) == src:
                return
        except OSError:
            pass
    tmp = f"{dst}.hi0tmp.{os.getpid()}"
    try:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        os.symlink(src, tmp)
        os.replace(tmp, dst)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def safe_mkdir(
    *paths: str, stat_cache: dict[str, os.stat_result] | None = None
) -> None:
    """Create directories only when neither the leaf nor any parent is a symlink."""
    for raw in paths:
        p = _strip_trailing_slashes(raw)
        if not p or p == "/":
            continue
        if not path_has_no_symlinks(p, stat_cache=stat_cache):
            continue
        if stat_cache is not None:
            st = stat_cache.get(p)
            if st is not None and stat.S_ISDIR(st.st_mode):
                continue
        try:
            os.makedirs(p, exist_ok=True)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, p)


def safe_chown(
    uid: int,
    gid: int,
    *paths: str,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    """Change ownership without following symlinks when no component is a symlink."""
    if os.geteuid() != 0:
        return
    for raw in paths:
        p = _strip_trailing_slashes(raw)
        if not p or not path_has_no_symlinks(p, stat_cache=stat_cache):
            continue
        try:
            st = _lstat_cached(p, stat_cache)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            continue
        if st.st_uid == uid and st.st_gid == gid:
            continue
        try:
            os.lchown(p, uid, gid)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, p)


def safe_chmod(
    mode: int,
    *paths: str,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    """Change file/dir mode without following symlinks when no component is a symlink."""
    for raw in paths:
        p = _strip_trailing_slashes(raw)
        if not p or not path_has_no_symlinks(p, stat_cache=stat_cache):
            continue
        try:
            st = _lstat_cached(p, stat_cache)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            continue
        if stat.S_IMODE(st.st_mode) == mode:
            continue
        try:
            fd = os.open(p, os.O_RDONLY | _O_NOFOLLOW)
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EPERM):
                try:
                    st2 = os.lstat(p)
                    if not stat.S_ISLNK(st2.st_mode):
                        os.chmod(p, mode)
                        _invalidate_stat_cache(stat_cache, p)
                except OSError:
                    pass
            continue
        try:
            os.fchmod(fd, mode)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, p)
        finally:
            os.close(fd)


def _ensure_dir(
    path: str,
    *,
    uid: int | None = None,
    gid: int | None = None,
    mode: int | None = None,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    """Create a directory and align its ownership/mode in a single stat pass."""
    p = _strip_trailing_slashes(path)
    if not p or p == "/":
        return
    if not path_has_no_symlinks(p, stat_cache=stat_cache):
        return
    st = stat_cache.get(p) if stat_cache is not None else None
    if st is None or not stat.S_ISDIR(st.st_mode):
        try:
            os.makedirs(p, exist_ok=True)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, p)
            try:
                st = _lstat_cached(p, stat_cache)
            except OSError:
                return
    if st is None:
        try:
            st = _lstat_cached(p, stat_cache)
        except OSError:
            return
    if stat.S_ISLNK(st.st_mode):
        return
    if (
        uid is not None
        and gid is not None
        and os.geteuid() == 0
        and (st.st_uid != uid or st.st_gid != gid)
    ):
        try:
            os.lchown(p, uid, gid)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, p)
    if mode is not None and stat.S_IMODE(st.st_mode) != mode:
        safe_chmod(mode, p, stat_cache=stat_cache)


def safe_ensure_user_file(
    mode: int,
    *paths: str,
    uid: int = GUI_UID,
    gid: int = GUI_GID,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    """Create missing regular files atomically with O_NOFOLLOW or align existing ones."""
    is_root = os.geteuid() == 0
    for raw in paths:
        p = _strip_trailing_slashes(raw)
        if not p or not path_has_no_symlinks(p, stat_cache=stat_cache):
            continue
        try:
            fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _O_NOFOLLOW, mode)
        except FileExistsError:
            try:
                st = _lstat_cached(p, stat_cache)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            if is_root and (st.st_uid != uid or st.st_gid != gid):
                try:
                    os.lchown(p, uid, gid)
                except OSError:
                    pass
                else:
                    _invalidate_stat_cache(stat_cache, p)
            if stat.S_IMODE(st.st_mode) != mode:
                safe_chmod(mode, p, stat_cache=stat_cache)
        except OSError:
            continue
        else:
            try:
                if is_root:
                    os.fchown(fd, uid, gid)
                os.fchmod(fd, mode)
            except OSError:
                pass
            finally:
                os.close(fd)
            _invalidate_stat_cache(stat_cache, p)


def _chown_recursive_nofollow(
    root: str,
    uid: int,
    gid: int,
    *,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    if os.geteuid() != 0:
        return
    p = _strip_trailing_slashes(root)
    if not p or not path_has_no_symlinks(p, stat_cache=stat_cache):
        return
    try:
        st = _lstat_cached(p, stat_cache)
    except OSError:
        return
    if not stat.S_ISDIR(st.st_mode):
        return
    _invalidate_stat_cache(stat_cache, p, recursive=True)
    try:
        os.lchown(p, uid, gid)
    except OSError:
        pass
    for dirpath, dirnames, filenames in os.walk(p, followlinks=False):
        for name in dirnames:
            full = os.path.join(dirpath, name)
            try:
                os.lchown(full, uid, gid)
            except OSError:
                pass
        for name in filenames:
            full = os.path.join(dirpath, name)
            try:
                os.lchown(full, uid, gid)
            except OSError:
                pass


def link_persist_dir(
    src: str,
    dst: str,
    uid: int = GUI_UID,
    gid: int = GUI_GID,
    *,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    """Bind ``dst`` -> ``src`` as a symlink, refusing symlinked parent dirs."""
    dst_clean = _strip_trailing_slashes(dst)
    parent = resolve_parent_dir(dst_clean)
    if not path_has_no_symlinks(parent, stat_cache=stat_cache):
        return
    safe_mkdir(parent, stat_cache=stat_cache)
    needs_lchown = True
    try:
        st = os.lstat(dst_clean)
    except FileNotFoundError:
        try:
            os.symlink(src, dst_clean)
        except OSError:
            pass
    except OSError:
        return
    else:
        if stat.S_ISLNK(st.st_mode):
            try:
                target_matches = os.readlink(dst_clean) == src
            except OSError:
                target_matches = False
            if target_matches:
                needs_lchown = st.st_uid != uid or st.st_gid != gid
            else:
                _replace_symlink(src, dst_clean, stat_cache=stat_cache)
        elif stat.S_ISDIR(st.st_mode):
            try:
                if not os.listdir(dst_clean):
                    os.rmdir(dst_clean)
                    _invalidate_stat_cache(stat_cache, dst_clean, recursive=True)
                    os.symlink(src, dst_clean)
            except OSError:
                pass
    if needs_lchown and os.geteuid() == 0:
        try:
            os.lchown(dst_clean, uid, gid)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, dst_clean, recursive=True)


def link_persist_file(
    src: str,
    dst: str,
    uid: int = GUI_UID,
    gid: int = GUI_GID,
    *,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    """Bind file ``dst`` -> ``src`` as a symlink, refusing symlinked parent dirs."""
    dst_clean = _strip_trailing_slashes(dst)
    parent = resolve_parent_dir(dst_clean)
    if not path_has_no_symlinks(parent, stat_cache=stat_cache):
        return
    safe_mkdir(parent, stat_cache=stat_cache)
    needs_lchown = True
    try:
        st = os.lstat(dst_clean)
    except FileNotFoundError:
        try:
            os.symlink(src, dst_clean)
        except OSError:
            pass
    except OSError:
        return
    else:
        if stat.S_ISLNK(st.st_mode):
            try:
                target_matches = os.readlink(dst_clean) == src
            except OSError:
                target_matches = False
            if target_matches:
                needs_lchown = st.st_uid != uid or st.st_gid != gid
            else:
                _replace_symlink(src, dst_clean, stat_cache=stat_cache)
        elif stat.S_ISREG(st.st_mode) and st.st_size == 0:
            try:
                os.unlink(dst_clean)
                _invalidate_stat_cache(stat_cache, dst_clean, recursive=True)
                os.symlink(src, dst_clean)
            except OSError:
                pass
    if needs_lchown and os.geteuid() == 0:
        try:
            os.lchown(dst_clean, uid, gid)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, dst_clean, recursive=True)


def seed_and_link_persist_dir(
    src: str,
    dst: str,
    uid: int = GUI_UID,
    gid: int = GUI_GID,
    *,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> None:
    """Seed empty persistent ``src`` from existing ``dst`` and bind ``dst`` -> ``src``."""
    src_clean = _strip_trailing_slashes(src)
    dst_clean = _strip_trailing_slashes(dst)
    parent = resolve_parent_dir(dst_clean)
    if not path_has_no_symlinks(
        src_clean, stat_cache=stat_cache
    ) or not path_has_no_symlinks(parent, stat_cache=stat_cache):
        return
    safe_mkdir(src_clean, parent, stat_cache=stat_cache)
    needs_lchown = True
    try:
        st = os.lstat(dst_clean)
    except FileNotFoundError:
        try:
            os.symlink(src_clean, dst_clean)
        except OSError:
            pass
    except OSError:
        return
    else:
        if stat.S_ISLNK(st.st_mode):
            try:
                target_matches = os.readlink(dst_clean) == src_clean
            except OSError:
                target_matches = False
            if target_matches:
                needs_lchown = st.st_uid != uid or st.st_gid != gid
            else:
                _replace_symlink(src_clean, dst_clean, stat_cache=stat_cache)
        elif stat.S_ISDIR(st.st_mode) and path_has_no_symlinks(
            dst_clean, stat_cache=stat_cache
        ):
            try:
                if not os.listdir(src_clean) and os.listdir(dst_clean):
                    shutil.copytree(
                        dst_clean, src_clean, symlinks=True, dirs_exist_ok=True
                    )
                    _chown_recursive_nofollow(
                        src_clean, uid, gid, stat_cache=stat_cache
                    )
                shutil.rmtree(dst_clean)
                _invalidate_stat_cache(stat_cache, dst_clean, recursive=True)
                _replace_symlink(src_clean, dst_clean, stat_cache=stat_cache)
            except OSError:
                pass
    if needs_lchown and os.geteuid() == 0:
        try:
            os.lchown(dst_clean, uid, gid)
        except OSError:
            pass
        else:
            _invalidate_stat_cache(stat_cache, dst_clean, recursive=True)


def ensure_gtk_bookmark(
    bookmarks_path: str = "/home/guiuser/.config/gtk-3.0/bookmarks",
    entry: str = "file:///host Host Workspace",
    uid: int = GUI_UID,
    gid: int = GUI_GID,
    *,
    stat_cache: dict[str, os.stat_result] | None = None,
) -> bool:
    """Ensure ``entry`` exists in GTK bookmarks without following symlinks or calling ``su``."""
    p = _strip_trailing_slashes(bookmarks_path)
    parent = resolve_parent_dir(p)
    try:
        pst = _lstat_cached(parent, stat_cache)
    except OSError:
        return False
    if not stat.S_ISDIR(pst.st_mode) or not path_has_no_symlinks(
        p, stat_cache=stat_cache
    ):
        return False

    existing = ""
    try:
        st = _lstat_cached(p, stat_cache)
    except FileNotFoundError:
        pass
    except OSError:
        return False
    else:
        if not stat.S_ISREG(st.st_mode):
            return False
        try:
            rfd = os.open(p, os.O_RDONLY | _O_NOFOLLOW)
        except OSError:
            return False
        try:
            with os.fdopen(rfd, "r", encoding="utf-8", errors="ignore") as f:
                existing = f.read()
        except OSError:
            return False
        if entry in existing.splitlines():
            return False

    try:
        wfd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND | _O_NOFOLLOW, 0o644)
    except OSError:
        return False
    try:
        prefix = "\n" if existing and not existing.endswith("\n") else ""
        os.write(wfd, f"{prefix}{entry}\n".encode())
        if os.geteuid() == 0:
            os.fchown(wfd, uid, gid)
        os.fchmod(wfd, 0o644)
    except OSError:
        return False
    finally:
        os.close(wfd)
    _invalidate_stat_cache(stat_cache, p)
    return True


def _migrate_legacy_gui_dotfiles(
    *, stat_cache: dict[str, os.stat_result] | None = None
) -> None:
    legacy_root = "/opt/hi0-apps/user/gui-dotfiles"
    new_root = "/opt/hi0-apps/user/dotfiles"
    try:
        lst = os.lstat(legacy_root)
        nst = _lstat_cached(new_root, stat_cache)
    except OSError:
        return
    if not (
        stat.S_ISDIR(lst.st_mode)
        and stat.S_ISDIR(nst.st_mode)
        and path_has_no_symlinks(legacy_root, stat_cache=stat_cache)
        and path_has_no_symlinks(new_root, stat_cache=stat_cache)
    ):
        return

    for name in ("gitconfig", "npmrc"):
        src = os.path.join(legacy_root, name)
        dst = os.path.join(new_root, name)
        if not path_has_no_symlinks(
            src, stat_cache=stat_cache
        ) or not path_has_no_symlinks(dst, stat_cache=stat_cache):
            continue
        try:
            src_st = _lstat_cached(src, stat_cache)
        except OSError:
            continue
        if not stat.S_ISREG(src_st.st_mode) or src_st.st_size <= 0:
            continue
        try:
            dst_st: os.stat_result | None = _lstat_cached(dst, stat_cache)
        except FileNotFoundError:
            dst_st = None
        except OSError:
            continue
        if dst_st is not None and (stat.S_ISLNK(dst_st.st_mode) or dst_st.st_size > 0):
            continue
        try:
            rfd = os.open(src, os.O_RDONLY | _O_NOFOLLOW)
            try:
                with os.fdopen(rfd, "rb") as rf:
                    data = rf.read()
            except OSError:
                continue
            wfd = os.open(
                dst,
                os.O_WRONLY | os.O_CREAT | os.O_TRUNC | _O_NOFOLLOW,
                stat.S_IMODE(src_st.st_mode) or 0o600,
            )
            try:
                os.write(wfd, data)
                os.fchmod(wfd, stat.S_IMODE(src_st.st_mode) or 0o600)
                if os.geteuid() == 0:
                    os.fchown(wfd, src_st.st_uid, src_st.st_gid)
            finally:
                os.close(wfd)
            _invalidate_stat_cache(stat_cache, dst)
        except OSError:
            pass

    legacy_ssh = os.path.join(legacy_root, "ssh")
    new_ssh = os.path.join(new_root, "ssh")
    try:
        lssh = os.lstat(legacy_ssh)
        nssh = _lstat_cached(new_ssh, stat_cache)
    except OSError:
        return
    if (
        stat.S_ISDIR(lssh.st_mode)
        and stat.S_ISDIR(nssh.st_mode)
        and path_has_no_symlinks(legacy_ssh, stat_cache=stat_cache)
        and path_has_no_symlinks(new_ssh, stat_cache=stat_cache)
    ):
        try:
            if not os.listdir(new_ssh):
                shutil.copytree(legacy_ssh, new_ssh, symlinks=True, dirs_exist_ok=True)
                _chown_recursive_nofollow(
                    new_ssh, GUI_UID, GUI_GID, stat_cache=stat_cache
                )
                safe_chmod(0o700, new_ssh, stat_cache=stat_cache)
        except OSError:
            pass


class _MountInfoEntry(NamedTuple):
    fs_type: str
    mount_source: str
    vfs_options: frozenset[str]
    super_options: frozenset[str]


def _unescape_mountinfo_path(raw: str) -> str:
    """Decode procfs octal escapes (e.g. \\040, \\011, \\134) in mountinfo paths."""
    return _MOUNTINFO_OCTAL_RE.sub(lambda m: chr(int(m.group(1), 8)), raw)


def _parse_mount_options(raw: str) -> frozenset[str]:
    """Split a comma-separated mountinfo options field into a frozenset."""
    return frozenset(opt for opt in raw.split(",") if opt)


def _normalize_windows_mount_source(path: str, *, unescape_procfs: bool = False) -> str:
    """Normalize a Windows drvfs mount source path for comparison.

    Optionally decodes procfs octal escapes, normalizes slash separators, and
    strips non-root trailing slashes while preserving drive roots (``C:/``),
    POSIX root (``/``), and UNC prefixes (``//server/share``).
    """
    decoded = _unescape_mountinfo_path(path) if unescape_procfs else path
    if not decoded:
        return ""
    normalized = decoded.replace("\\", "/")
    if normalized.startswith("//") and not normalized.startswith("///"):
        rest = re.sub(r"/+", "/", normalized[2:]).rstrip("/")
        return f"//{rest}" if rest else "//"
    normalized = re.sub(r"/+", "/", normalized)
    if normalized == "/":
        return "/"
    if len(normalized) == 3 and normalized[0].isalpha() and normalized[1:] == ":/":
        return normalized
    return normalized.rstrip("/")


def _read_mounted_targets(
    mountinfo_path: str = "/proc/self/mountinfo",
) -> dict[str, _MountInfoEntry | None] | None:
    """Return mount metadata keyed by normalized mount point, or None if unreadable.

    Malformed or stacked entries for a mount point map to ``None`` so callers
    still treat the target as mounted and force a clean remount.
    """
    try:
        with open(mountinfo_path, encoding="utf-8", errors="surrogateescape") as f:
            lines = f.read().splitlines()
    except OSError:
        return None
    targets: dict[str, _MountInfoEntry | None] = {}
    for line in lines:
        parts = line.split(" ")
        if len(parts) < 5:
            continue
        mount_point = _strip_trailing_slashes(_unescape_mountinfo_path(parts[4]))
        if not mount_point:
            continue
        if mount_point in targets:
            # Stacked/duplicate mounts on the same target: force clean remount.
            targets[mount_point] = None
            continue
        if len(parts) < 6:
            targets[mount_point] = None
            continue
        try:
            sep_idx = parts.index("-", 6)
        except ValueError:
            targets[mount_point] = None
            continue
        if len(parts) != sep_idx + 4:
            targets[mount_point] = None
            continue
        fs_type = parts[sep_idx + 1]
        mount_source = _unescape_mountinfo_path(parts[sep_idx + 2])
        if not fs_type or not mount_source:
            targets[mount_point] = None
            continue
        targets[mount_point] = _MountInfoEntry(
            fs_type=fs_type,
            mount_source=mount_source,
            vfs_options=_parse_mount_options(parts[5]),
            super_options=_parse_mount_options(parts[sep_idx + 3]),
        )
    return targets


def _drvfs_mount_matches(
    entry: _MountInfoEntry | None,
    win_path: str,
    *,
    read_only: bool,
    require_metadata: bool = True,
) -> bool:
    """Return True only if an active mountinfo entry satisfies all drvfs requirements."""
    if entry is None or entry.fs_type != "drvfs":
        return False
    expected_source = _normalize_windows_mount_source(win_path)
    actual_source = _normalize_windows_mount_source(entry.mount_source)
    if not expected_source or actual_source != expected_source:
        return False
    expected_mode = "ro" if read_only else "rw"
    disallowed_mode = "rw" if read_only else "ro"
    if (
        expected_mode not in entry.vfs_options
        or disallowed_mode in entry.vfs_options
        or expected_mode not in entry.super_options
        or disallowed_mode in entry.super_options
    ):
        return False
    if f"uid={GUI_UID}" not in entry.super_options:
        return False
    if f"gid={GUI_GID}" not in entry.super_options:
        return False
    return not (require_metadata and "metadata" not in entry.super_options)


def _mount_drvfs_target(
    win_path: str,
    target: str,
    *,
    read_only: bool,
    mounted_targets: Mapping[str, _MountInfoEntry | None] | None,
    mount_timeout: float = _MOUNT_DRVFS_TIMEOUT_SEC,
    umount_timeout: float = _UMOUNT_TIMEOUT_SEC,
) -> int:
    """Unmount active target if needed and mount a Windows directory via drvfs."""
    if not path_has_no_symlinks(target):
        return 1
    norm_target = _strip_trailing_slashes(target)
    if (
        mounted_targets is not None
        and norm_target in mounted_targets
        and _drvfs_mount_matches(
            mounted_targets[norm_target],
            win_path,
            read_only=read_only,
            require_metadata=True,
        )
    ):
        return 0
    if mounted_targets is None or norm_target in mounted_targets:
        _, umount_timed_out = _run_bounded(
            ["umount", target],
            timeout=umount_timeout,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            context=f"target={target}",
        )
        if umount_timed_out:
            return _TIMEOUT_EXIT_CODE
    suffix = ",ro" if read_only else ""
    rc, timed_out = _run_bounded(
        [
            "mount",
            "-t",
            "drvfs",
            win_path,
            target,
            "-o",
            f"metadata,uid=1000,gid=1000,umask=022{suffix}",
        ],
        timeout=mount_timeout,
        context=f"target={target}",
    )
    if timed_out:
        return _TIMEOUT_EXIT_CODE
    if rc != 0:
        fallback_rc, _ = _run_bounded(
            [
                "mount",
                "-t",
                "drvfs",
                win_path,
                target,
                "-o",
                f"uid=1000,gid=1000,umask=022{suffix}",
            ],
            timeout=mount_timeout,
            context=f"target={target}",
        )
        return fallback_rc
    return 0


def setup_wsl_mounts(
    *,
    mountinfo_path: str = "/proc/self/mountinfo",
    workspace_dir: str = "/workspace",
    projects_dir: str = "/projects",
    max_workers: int = _WSL_MOUNT_MAX_WORKERS,
    mount_timeout: float = _WSL_MOUNT_POOL_TIMEOUT_SEC,
) -> None:
    """Mount explicitly authorized Windows host directories via drvfs in WSL2 mode."""
    if os.environ.get("HI0_WSL_MODE") != "1":
        return

    shm_size = (os.environ.get("HI0_SHM_SIZE") or "").strip()
    if shm_size and os.path.isdir("/dev/shm"):
        _run_bounded(
            ["mount", "-o", f"remount,size={shm_size}", "/dev/shm"],
            timeout=_SHM_REMOUNT_TIMEOUT_SEC,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            context="target=/dev/shm",
        )

    # Each entry is (win_path, target, read_only, fatal).
    mount_specs: list[tuple[str, str, bool, bool]] = []

    ws_b64 = os.environ.get("HI0_MOUNT_WORKSPACE_B64") or ""
    ws_raw = os.environ.get("HI0_MOUNT_WORKSPACE_WIN") or ""
    if ws_b64 or ws_raw:
        if not path_has_no_symlinks(workspace_dir):
            raise SystemExit(1)
        safe_mkdir(workspace_dir)
        ws_path = ""
        if ws_b64:
            try:
                ws_path = base64.b64decode(ws_b64).decode("utf-8").strip()
            except (ValueError, UnicodeDecodeError):
                ws_path = ""
        if not ws_path:
            ws_path = ws_raw.strip()
        if ws_path:
            mount_specs.append((ws_path, workspace_dir, False, True))

    projects_b64 = os.environ.get("HI0_MOUNT_PROJECTS_B64") or ""
    if projects_b64 and path_has_no_symlinks(projects_dir):
        safe_mkdir(projects_dir)
        try:
            raw = base64.b64decode(projects_b64).decode("utf-8")
            items = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            items = []
        if isinstance(items, list):
            seen_mount_names: set[str] = set()
            for item in items:
                if not isinstance(item, dict):
                    continue
                win_path = str(item.get("winPath") or "").strip()
                mount_name = str(item.get("mountName") or "").strip()
                read_only = bool(item.get("readOnly"))
                if (
                    not win_path
                    or not mount_name
                    or mount_name in (".", "..")
                    or not _MOUNT_NAME_RE.match(mount_name)
                    or mount_name in seen_mount_names
                ):
                    continue
                target = os.path.join(projects_dir, mount_name)
                if not path_has_no_symlinks(target):
                    continue
                safe_mkdir(target)
                seen_mount_names.add(mount_name)
                mount_specs.append((win_path, target, read_only, False))

    if not mount_specs:
        return

    mounted_targets = _read_mounted_targets(mountinfo_path)
    per_mount_timeout = min(_MOUNT_DRVFS_TIMEOUT_SEC, mount_timeout)
    per_umount_timeout = min(_UMOUNT_TIMEOUT_SEC, mount_timeout)

    if len(mount_specs) == 1:
        win_path, target, read_only, fatal = mount_specs[0]
        rc = _mount_drvfs_target(
            win_path,
            target,
            read_only=read_only,
            mounted_targets=mounted_targets,
            mount_timeout=per_mount_timeout,
            umount_timeout=per_umount_timeout,
        )
        if fatal and rc != 0:
            raise SystemExit(rc)
        if not fatal and rc == _TIMEOUT_EXIT_CODE:
            sys.stderr.write(
                f"[hi0-boot] skipping timed-out non-fatal mount {target}\n"
            )
            sys.stderr.flush()
        return

    worker_count = max(1, min(max_workers, len(mount_specs)))
    fatal_rc: int | None = None
    timed_out_any = False
    deadline = time.monotonic() + mount_timeout
    executor = ThreadPoolExecutor(max_workers=worker_count)
    try:
        futures = [
            (
                target,
                fatal,
                executor.submit(
                    _mount_drvfs_target,
                    win_path,
                    target,
                    read_only=read_only,
                    mounted_targets=mounted_targets,
                    mount_timeout=per_mount_timeout,
                    umount_timeout=per_umount_timeout,
                ),
            )
            for win_path, target, read_only, fatal in mount_specs
        ]
        for target, fatal, fut in futures:
            remaining = max(0.0, deadline - time.monotonic())
            try:
                rc = fut.result(timeout=remaining)
            except FutureTimeoutError:
                timed_out_any = True
                action = "fatal" if fatal else "non-fatal, skipping"
                sys.stderr.write(
                    f"[hi0-boot] mount timed out after {mount_timeout:g}s for "
                    f"{target} ({action})\n"
                )
                sys.stderr.flush()
                if fatal and fatal_rc is None:
                    fatal_rc = _TIMEOUT_EXIT_CODE
                    break
                continue
            if rc == _TIMEOUT_EXIT_CODE:
                timed_out_any = True
            if fatal and rc != 0 and fatal_rc is None:
                fatal_rc = rc
                break
            if not fatal and rc == _TIMEOUT_EXIT_CODE:
                sys.stderr.write(
                    f"[hi0-boot] skipping timed-out non-fatal mount {target}\n"
                )
                sys.stderr.flush()
    finally:
        executor.shutdown(wait=not timed_out_any, cancel_futures=True)
    if fatal_rc is not None:
        raise SystemExit(fatal_rc)


def setup_filesystem() -> None:
    """Create persistent directories, align ownership/modes, migrate dotfiles, and bind symlinks."""
    stat_cache: dict[str, os.stat_result] = {}

    _ensure_dir(
        "/run/hi0-gui", uid=GUI_UID, gid=GUI_GID, mode=0o700, stat_cache=stat_cache
    )
    _ensure_dir("/host", uid=GUI_UID, gid=GUI_GID, mode=0o755, stat_cache=stat_cache)
    safe_mkdir(
        "/workspace/input",
        "/workspace/downloads",
        "/workspace/out",
        stat_cache=stat_cache,
    )

    # System/root-owned trees under /opt/hi0-apps: NEVER writable by guiuser
    for sys_dir in _ROOT_SYS_DIRS:
        _unlink_if_symlink(sys_dir, stat_cache=stat_cache)
    for sys_dir in _ROOT_SYS_DIRS:
        _ensure_dir(sys_dir, uid=0, gid=0, mode=0o755, stat_cache=stat_cache)

    # Persistent user-owned developer toolchains, CLI caches, dotfiles & agent configs
    _unlink_if_symlink("/opt/hi0-apps/user", stat_cache=stat_cache)
    for user_dir in _USER_SKELETON_CHOWN_DIRS:
        if user_dir in _USER_CHMOD_0700_SET:
            mode: int | None = 0o700
        elif user_dir in _USER_CHMOD_0755_SET:
            mode = 0o755
        else:
            mode = None
        _ensure_dir(
            user_dir, uid=GUI_UID, gid=GUI_GID, mode=mode, stat_cache=stat_cache
        )

    # Native ext4 package/build caches & fast local scratch workspace (avoids WSL2 drvfs 8.4x slowdown)
    for cache_dir in _EXT4_CACHE_DIRS:
        _ensure_dir(
            cache_dir, uid=GUI_UID, gid=GUI_GID, mode=0o755, stat_cache=stat_cache
        )

    _migrate_legacy_gui_dotfiles(stat_cache=stat_cache)
    safe_ensure_user_file(0o600, *_USER_DOTFILES, stat_cache=stat_cache)

    perms_stamp = "/opt/hi0-apps/.hi0-perms-v4"
    if not os.path.isfile(perms_stamp):
        for udir in _USER_RECURSIVE_MIGRATION_DIRS:
            _chown_recursive_nofollow(udir, GUI_UID, GUI_GID, stat_cache=stat_cache)
        _unlink_if_symlink(perms_stamp, stat_cache=stat_cache)
        if path_has_no_symlinks(perms_stamp, stat_cache=stat_cache):
            try:
                fd = os.open(
                    perms_stamp,
                    os.O_WRONLY | os.O_CREAT | os.O_TRUNC | _O_NOFOLLOW,
                    0o644,
                )
                try:
                    os.write(fd, b"v4\n")
                    if os.geteuid() == 0:
                        os.fchown(fd, 0, 0)
                    os.fchmod(fd, 0o644)
                finally:
                    os.close(fd)
            except OSError:
                pass

    # Re-link persisted static tarball apps from root-owned /opt/hi0-apps/opt/<appId> -> /opt/<appId>
    opt_root = "/opt/hi0-apps/opt"
    try:
        entries = os.listdir(opt_root)
    except OSError:
        entries = []
    for opt_name in entries:
        if not _OPT_APP_NAME_RE.match(opt_name):
            continue
        opt_dir = os.path.join(opt_root, opt_name)
        try:
            st = _lstat_cached(opt_dir, stat_cache)
        except OSError:
            continue
        if not stat.S_ISDIR(st.st_mode):
            continue
        dst = os.path.join("/opt", opt_name)
        try:
            dst_st = os.lstat(dst)
        except FileNotFoundError:
            _replace_symlink(opt_dir, dst, stat_cache=stat_cache)
        except OSError:
            continue
        else:
            if stat.S_ISLNK(dst_st.st_mode):
                _replace_symlink(opt_dir, dst, stat_cache=stat_cache)

    for src, dst in _PERSIST_DIR_LINKS:
        link_persist_dir(src, dst, stat_cache=stat_cache)
    for src, dst in _PERSIST_FILE_LINKS:
        link_persist_file(src, dst, stat_cache=stat_cache)

    safe_mkdir("/home/guiuser/.local/bin", stat_cache=stat_cache)
    local_dir = "/home/guiuser/.local"
    try:
        lst = _lstat_cached(local_dir, stat_cache)
    except OSError:
        lst = None
    if (
        lst is not None
        and stat.S_ISDIR(lst.st_mode)
        and path_has_no_symlinks(local_dir, stat_cache=stat_cache)
    ):
        if lst.st_uid != GUI_UID or lst.st_gid != GUI_GID:
            _chown_recursive_nofollow(
                local_dir, GUI_UID, GUI_GID, stat_cache=stat_cache
            )
        else:
            safe_chown(
                GUI_UID,
                GUI_GID,
                local_dir,
                "/home/guiuser/.local/bin",
                "/home/guiuser/.local/share",
                stat_cache=stat_cache,
            )
    safe_chmod(
        0o755,
        "/home/guiuser/.local",
        "/home/guiuser/.local/bin",
        stat_cache=stat_cache,
    )

    config_dir = "/home/guiuser/.config"
    try:
        cst = _lstat_cached(config_dir, stat_cache)
    except OSError:
        cst = None
    if (
        cst is not None
        and stat.S_ISDIR(cst.st_mode)
        and path_has_no_symlinks(config_dir, stat_cache=stat_cache)
    ):
        _ensure_dir(
            "/home/guiuser/.config/gtk-3.0",
            uid=GUI_UID,
            gid=GUI_GID,
            stat_cache=stat_cache,
        )
        ensure_gtk_bookmark(
            "/home/guiuser/.config/gtk-3.0/bookmarks", stat_cache=stat_cache
        )
        if cst.st_uid != GUI_UID or cst.st_gid != GUI_GID:
            _chown_recursive_nofollow(
                config_dir, GUI_UID, GUI_GID, stat_cache=stat_cache
            )
        else:
            safe_chown(
                GUI_UID,
                GUI_GID,
                config_dir,
                "/home/guiuser/.config/gtk-3.0",
                stat_cache=stat_cache,
            )

    # Persistent host-backed user state (browser profiles & desktop configs)
    _unlink_if_symlink("/var/lib/hi0-state", stat_cache=stat_cache)
    for state_dir in _STATE_DIRS:
        state_mode = (
            0o700 if state_dir == "/var/lib/hi0-state/browser-profile" else 0o755
        )
        _ensure_dir(
            state_dir,
            uid=GUI_UID,
            gid=GUI_GID,
            mode=state_mode,
            stat_cache=stat_cache,
        )

    for src, dst in _STATE_SEED_LINKS:
        seed_and_link_persist_dir(src, dst, stat_cache=stat_cache)

    if os.path.isdir("/dev/shm"):
        try:
            os.chmod("/dev/shm", 0o1777)
        except OSError:
            pass


def _parse_valid_gid(raw: int | str | None) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    text = str(raw).strip()
    if not text or not text.isdigit():
        return None
    val = int(text)
    return val if val > 0 else None


def ensure_host_groups(
    gids: Iterable[int | str | None],
    *,
    username: str = "guiuser",
    primary_gid: int = GUI_GID,
) -> list[int]:
    """Align supplementary groups for ``username`` skipping primary GID 1000 and duplicates."""
    seen: set[int] = {primary_gid}
    candidate_gids: list[int] = []
    for raw in gids:
        gid = _parse_valid_gid(raw)
        if gid is None or gid in seen:
            continue
        seen.add(gid)
        candidate_gids.append(gid)

    if not candidate_gids:
        return []

    try:
        current_gids = set(os.getgrouplist(username, primary_gid))
    except (OSError, PermissionError):
        current_gids = {primary_gid}

    added: list[int] = []
    for gid in candidate_gids:
        if gid in current_gids:
            continue
        grp_name = ""
        try:
            grp_name = grp.getgrgid(gid).gr_name
        except KeyError:
            grp_name = f"hi0host_{gid}"
            _run_bounded(
                ["groupadd", "--gid", str(gid), grp_name],
                timeout=_USER_GROUP_TIMEOUT_SEC,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            try:
                grp_name = grp.getgrgid(gid).gr_name
            except KeyError:
                grp_name = ""
        if grp_name:
            rc, _ = _run_bounded(
                ["usermod", "-aG", grp_name, username],
                timeout=_USER_GROUP_TIMEOUT_SEC,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if rc == 0:
                current_gids.add(gid)
                added.append(gid)
    return added


def _run_as_guiuser(cmd: list[str]) -> int:
    if shutil.which("setpriv"):
        full = [
            "setpriv",
            f"--reuid={GUI_UID}",
            f"--regid={GUI_GID}",
            "--init-groups",
            "--",
            *cmd,
        ]
    else:
        full = ["runuser", "-u", "guiuser", "--", *cmd]
    rc, _ = _run_bounded(
        full,
        timeout=_PROBE_TIMEOUT_SEC,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return rc


def _can_rw_dir(path: str) -> bool:
    return (
        _run_as_guiuser(
            [
                "/bin/sh",
                "-c",
                'test -r "$1" && test -w "$1" && test -x "$1"',
                "--",
                path,
            ]
        )
        == 0
    )


def _can_rx_dir(path: str) -> bool:
    return (
        _run_as_guiuser(["/bin/sh", "-c", 'test -r "$1" && test -x "$1"', "--", path])
        == 0
    )


def _posix_mode_allows(
    st: os.stat_result,
    *,
    uid: int,
    gids: set[int],
    need_read: bool,
    need_write: bool,
    need_exec: bool,
) -> bool:
    mode = stat.S_IMODE(st.st_mode)
    if st.st_uid == uid:
        r_bit, w_bit, x_bit = stat.S_IRUSR, stat.S_IWUSR, stat.S_IXUSR
    elif st.st_gid in gids:
        r_bit, w_bit, x_bit = stat.S_IRGRP, stat.S_IWGRP, stat.S_IXGRP
    else:
        r_bit, w_bit, x_bit = stat.S_IROTH, stat.S_IWOTH, stat.S_IXOTH
    if need_read and not (mode & r_bit):
        return False
    if need_write and not (mode & w_bit):
        return False
    return not (need_exec and not (mode & x_bit))


def _has_blocking_or_unknown_acl(path: str) -> bool:
    """Return True if path has a POSIX access ACL or xattr inspection fails unexpectedly."""
    listxattr = getattr(os, "listxattr", None)
    if listxattr is None:
        return True
    try:
        attrs = listxattr(path, follow_symlinks=False)
    except OSError as exc:
        unsupported = {
            err
            for err in (
                getattr(errno, "ENOTSUP", None),
                getattr(errno, "EOPNOTSUPP", None),
            )
            if err is not None
        }
        return exc.errno not in unsupported
    return "system.posix_acl_access" in attrs


def _posix_guiuser_can_access(
    path: str,
    *,
    need_read: bool = False,
    need_write: bool = False,
    need_exec: bool = False,
    uid: int = GUI_UID,
    gid: int = GUI_GID,
    gids: set[int] | None = None,
) -> bool:
    """Fast-path POSIX DAC check for guiuser; returns True only when access is unambiguously granted."""
    if not path or not path.startswith("/"):
        return False
    cur = _strip_trailing_slashes(path)
    if not cur:
        return False

    if gids is None:
        try:
            gids = set(os.getgrouplist("guiuser", gid)) | {gid}
        except (OSError, PermissionError):
            return False

    ancestors: list[str] = []
    if cur != "/":
        walk = resolve_parent_dir(cur)
        while True:
            ancestors.append(walk)
            if walk == "/":
                break
            nxt = resolve_parent_dir(walk)
            if nxt == walk:
                break
            walk = nxt

    for anc in reversed(ancestors):
        try:
            ast = os.lstat(anc)
        except OSError:
            return False
        if stat.S_ISLNK(ast.st_mode) or not stat.S_ISDIR(ast.st_mode):
            return False
        if _has_blocking_or_unknown_acl(anc):
            return False
        if not _posix_mode_allows(
            ast,
            uid=uid,
            gids=gids,
            need_read=False,
            need_write=False,
            need_exec=True,
        ):
            return False

    try:
        st = os.lstat(cur)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return False
    if _has_blocking_or_unknown_acl(cur):
        return False
    if not _posix_mode_allows(
        st,
        uid=uid,
        gids=gids,
        need_read=need_read,
        need_write=need_write,
        need_exec=need_exec,
    ):
        return False

    if need_write:
        statvfs = getattr(os, "statvfs", None)
        if statvfs is None:
            return False
        try:
            vfs = statvfs(cur)
        except OSError:
            return False
        st_rdonly = getattr(os, "ST_RDONLY", 1)
        if vfs.f_flag & st_rdonly:
            return False

    return True


def _is_safe_dir(path: str) -> bool:
    if not path_has_no_symlinks(path):
        return False
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISDIR(st.st_mode)


def align_workspace_groups_and_permissions() -> None:
    """Align host GIDs for workspace/dxg and verify guiuser access with a single batched check."""
    candidate_gids: list[int | str | None] = [os.environ.get("HI0_HOST_GID")]
    ws_dirs = ("/workspace/downloads", "/workspace/out", "/workspace/input")
    ws_present = [False, False, False]
    for idx, ws_dir in enumerate(ws_dirs):
        if _is_safe_dir(ws_dir):
            ws_present[idx] = True
            try:
                candidate_gids.append(os.lstat(ws_dir).st_gid)
            except OSError:
                pass
    try:
        dxg_st = os.lstat("/dev/dxg")
        if stat.S_ISCHR(dxg_st.st_mode):
            candidate_gids.append(dxg_st.st_gid)
    except OSError:
        pass

    ensure_host_groups(candidate_gids)

    ws_dl_ok, ws_out_ok, ws_in_ok = ws_present
    if not (ws_dl_ok or ws_out_ok or ws_in_ok):
        return

    try:
        gui_gids: set[int] | None = set(os.getgrouplist("guiuser", GUI_GID)) | {GUI_GID}
    except (OSError, PermissionError):
        gui_gids = None

    if (
        gui_gids is not None
        and (
            not ws_dl_ok
            or _posix_guiuser_can_access(
                "/workspace/downloads",
                need_read=True,
                need_write=True,
                need_exec=True,
                gids=gui_gids,
            )
        )
        and (
            not ws_out_ok
            or _posix_guiuser_can_access(
                "/workspace/out",
                need_read=True,
                need_write=True,
                need_exec=True,
                gids=gui_gids,
            )
        )
        and (
            not ws_in_ok
            or _posix_guiuser_can_access(
                "/workspace/input",
                need_read=True,
                need_exec=True,
                gids=gui_gids,
            )
        )
    ):
        return

    fast_script = (
        'if [ "$1" = "1" ]; then test -r /workspace/downloads && test -w /workspace/downloads && test -x /workspace/downloads || exit 1; fi\n'
        'if [ "$2" = "1" ]; then test -r /workspace/out && test -w /workspace/out && test -x /workspace/out || exit 1; fi\n'
        'if [ "$3" = "1" ]; then test -r /workspace/input && test -x /workspace/input || exit 1; fi\n'
    )
    fast_rc = _run_as_guiuser(
        [
            "/bin/sh",
            "-c",
            fast_script,
            "--",
            "1" if ws_dl_ok else "0",
            "1" if ws_out_ok else "0",
            "1" if ws_in_ok else "0",
        ]
    )
    if fast_rc == 0:
        return

    has_setfacl = bool(shutil.which("setfacl"))
    for ws_dir, present in (
        ("/workspace/downloads", ws_dl_ok),
        ("/workspace/out", ws_out_ok),
    ):
        if not present or _can_rw_dir(ws_dir):
            continue
        try:
            mode = stat.S_IMODE(os.lstat(ws_dir).st_mode)
            os.chmod(ws_dir, mode | 0o070)
        except OSError:
            pass
        if not _can_rw_dir(ws_dir):
            try:
                if os.geteuid() == 0:
                    os.lchown(ws_dir, -1, GUI_GID)
                os.chmod(ws_dir, 0o775)
            except OSError:
                pass
        if not _can_rw_dir(ws_dir) and has_setfacl:
            _run_bounded(
                ["setfacl", "-m", "u:guiuser:rwx", ws_dir],
                timeout=_SETFACL_TIMEOUT_SEC,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                context=f"target={ws_dir}",
            )
        if not _can_rw_dir(ws_dir):
            try:
                os.chmod(ws_dir, 0o777)
            except OSError:
                pass

    if ws_in_ok and not _can_rx_dir("/workspace/input"):
        try:
            mode = stat.S_IMODE(os.lstat("/workspace/input").st_mode)
            os.chmod("/workspace/input", mode | 0o050)
        except OSError:
            pass
        if not _can_rx_dir("/workspace/input"):
            try:
                if os.geteuid() == 0:
                    os.lchown("/workspace/input", -1, GUI_GID)
                os.chmod("/workspace/input", 0o755)
            except OSError:
                pass


def ensure_wsl_ldconfig(
    wsl_lib: str = "/usr/lib/wsl/lib",
    conf_file: str = "/etc/ld.so.conf.d/hi0-wsl-gpu.conf",
    cache_file: str = "/etc/ld.so.cache",
    ldconfig_cmd: list[str] | None = None,
) -> bool:
    """Update WSL2 ldconfig cache only when config/lib changed or cache is missing/empty."""
    if not os.path.isdir(wsl_lib):
        return False
    expected_line = f"{wsl_lib}\n"
    conf_changed = False
    conf_safe = path_has_no_symlinks(conf_file)
    lines: list[str] = []
    if conf_safe:
        try:
            rfd = os.open(conf_file, os.O_RDONLY | _O_NOFOLLOW)
            try:
                rf = os.fdopen(rfd, "r", encoding="utf-8")
            except Exception:
                os.close(rfd)
                raise
            with rf:
                lines = rf.read().splitlines()
        except OSError:
            lines = []
        if wsl_lib not in lines:
            try:
                conf_dir = os.path.dirname(conf_file)
                if conf_dir:
                    safe_mkdir(conf_dir)
                wfd = os.open(
                    conf_file,
                    os.O_WRONLY | os.O_CREAT | os.O_TRUNC | _O_NOFOLLOW,
                    0o644,
                )
                try:
                    os.fchmod(wfd, 0o644)
                    wf = os.fdopen(wfd, "w", encoding="utf-8")
                except Exception:
                    os.close(wfd)
                    raise
                with wf:
                    wf.write(expected_line)
                conf_changed = True
            except OSError:
                pass

    needs_run = conf_changed
    if not needs_run:
        try:
            cache_st = os.stat(cache_file)
            if cache_st.st_size <= 0:
                needs_run = True
            else:
                conf_mtime = os.lstat(conf_file).st_mtime_ns
                lib_mtime = os.stat(wsl_lib).st_mtime_ns
                if (
                    conf_mtime > cache_st.st_mtime_ns
                    or lib_mtime > cache_st.st_mtime_ns
                ):
                    needs_run = True
        except OSError:
            needs_run = True

    if needs_run:
        _, timed_out = _run_bounded(
            ldconfig_cmd or ["ldconfig"],
            timeout=_LDCONFIG_TIMEOUT_SEC,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return not timed_out
    return False


def detect_gpu_and_write_json(
    mode: str | None = None,
    *,
    gpu_dir: str = "/run/hi0-gui",
    dxg_path: str = "/dev/dxg",
    wsl_lib_dir: str = "/usr/lib/wsl/lib",
) -> dict[str, Any]:
    """Detect WSL2 vGPU/CUDA and atomically persist ``/run/hi0-gui/gpu.json``."""
    norm_mode = mode if mode is not None else os.environ.get("HI0_GPU") or "auto"
    norm_mode = norm_mode.strip().lower() or "auto"
    has_dxg = os.path.exists(dxg_path)
    wsl_lib = wsl_lib_dir if os.path.isdir(wsl_lib_dir) else None
    has_d3d12_lib = bool(
        wsl_lib and os.path.isfile(os.path.join(wsl_lib, "libd3d12.so"))
    )
    has_cuda_lib = bool(
        wsl_lib
        and (
            os.path.isfile(os.path.join(wsl_lib, "libcuda.so"))
            or os.path.isfile(os.path.join(wsl_lib, "libcuda.so.1"))
        )
    )
    has_mesa_dri = bool(
        glob.glob("/usr/lib/*/dri/libdril_dri.so")
        or glob.glob("/usr/lib/*/dri/d3d12_dri.so")
        or glob.glob("/usr/lib/*/libgallium-*.so")
    )
    gui_can_access = False
    if has_dxg:
        if _posix_guiuser_can_access(dxg_path, need_read=True, need_write=True):
            gui_can_access = True
        else:
            gui_can_access = (
                _run_as_guiuser(
                    ["/bin/sh", "-c", 'test -r "$1" && test -w "$1"', "--", dxg_path]
                )
                == 0
            )

    adapter = None
    available = has_dxg and has_d3d12_lib and has_mesa_dri and gui_can_access
    reason: str | None = None
    if norm_mode in ("software", "off", "0", "false"):
        active = False
        backend = "software"
        reason = f"disabled by HI0_GPU={norm_mode}"
    elif available:
        active = True
        backend = "d3d12"
    else:
        active = False
        backend = "software"
        if not has_dxg:
            reason = "no /dev/dxg device"
        elif not has_d3d12_lib:
            reason = "missing /usr/lib/wsl/lib/libd3d12.so"
        elif not has_mesa_dri:
            reason = "missing Mesa Gallium DRI driver"
        elif not gui_can_access:
            reason = "guiuser lacks read/write access to /dev/dxg"

    payload: dict[str, Any] = {
        "mode": norm_mode,
        "available": available,
        "active": active,
        "backend": backend,
        "device": dxg_path if has_dxg else None,
        "wslLibDir": wsl_lib,
        "cudaAvailable": bool(has_dxg and has_cuda_lib and gui_can_access),
        "adapter": adapter,
        "reason": reason,
    }

    gpu_json = os.path.join(gpu_dir, "gpu.json")
    if (
        os.path.isdir(gpu_dir)
        and not os.path.islink(gpu_dir)
        and path_has_no_symlinks(gpu_dir)
    ):
        tmp_path = os.path.join(gpu_dir, f".gpu.json.{os.getpid()}.tmp")
        try:
            os.unlink(tmp_path)
        except FileNotFoundError:
            pass
        fd = os.open(
            tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _O_NOFOLLOW, 0o644
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
                f.write("\n")
            if os.geteuid() == 0:
                os.lchown(tmp_path, GUI_UID, GUI_GID)
            os.replace(tmp_path, gpu_json)
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
    return payload


def _read_regular_no_symlink(path: str) -> str:
    try:
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode):
            return ""
        fd = os.open(path, os.O_RDONLY | _O_NOFOLLOW)
        try:
            with os.fdopen(fd, "r", encoding="utf-8", errors="ignore") as f:
                return f.read().strip()
        except OSError:
            try:
                os.close(fd)
            except OSError:
                pass
            return ""
    except OSError:
        return ""


def _ensure_hi0launcher_user() -> None:
    try:
        pwd.getpwnam("hi0launcher")
        return
    except KeyError:
        pass
    _run_bounded(
        ["groupadd", "--gid", str(LAUNCHER_GID), "hi0launcher"],
        timeout=_USER_GROUP_TIMEOUT_SEC,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    _run_bounded(
        [
            "useradd",
            "--uid",
            str(LAUNCHER_UID),
            "--gid",
            str(LAUNCHER_GID),
            "--no-create-home",
            "--shell",
            "/usr/sbin/nologin",
            "hi0launcher",
        ],
        timeout=_USER_GROUP_TIMEOUT_SEC,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def stage_launcher_token(
    *,
    secret_file: str = "/run/hi0-launcher-secrets/token",
    stdin_token: str | None = None,
    dest: str = "/run/hi0-launcher.token",
    env_token: str | None = None,
    launcher_dir: str = "/run/hi0-launcher",
    ensure_user: bool = True,
) -> bool:
    """Isolate launcher token under UID 1001 with atomic O_NOFOLLOW 0600 write."""
    if ensure_user:
        _ensure_hi0launcher_user()
    if launcher_dir:
        safe_mkdir(launcher_dir)
        safe_chown(GUI_UID, LAUNCHER_GID, launcher_dir)
        safe_chmod(0o2750, launcher_dir)

    stdin_val = (
        stdin_token
        if stdin_token is not None
        else os.environ.get("_HI0_TOKEN_STDIN_VAL") or ""
    ).strip()
    env_val = (
        env_token
        if env_token is not None
        else os.environ.get("HI0_LAUNCHER_TOKEN") or ""
    ).strip()

    token = (
        _read_regular_no_symlink(secret_file)
        or stdin_val
        or _read_regular_no_symlink(dest)
        or env_val
    )

    _unlink_if_symlink(dest)
    if not token:
        return False

    tmp = f"{dest}.tmp.{os.getpid()}"
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _O_NOFOLLOW, 0o600)
    try:
        os.write(fd, (token + "\n").encode("utf-8"))
        os.fchmod(fd, 0o600)
        if os.geteuid() == 0:
            os.fchown(fd, LAUNCHER_UID, LAUNCHER_GID)
    except Exception:
        os.close(fd)
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    else:
        os.close(fd)
    os.replace(tmp, dest)
    return True


def main() -> None:
    setup_wsl_mounts()
    setup_filesystem()
    align_workspace_groups_and_permissions()
    try:
        detect_gpu_and_write_json()
    except OSError:
        pass
    stage_launcher_token()


if __name__ == "__main__":
    main()
