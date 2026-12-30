"""Single-flight, lock-free desktop app discovery cache with stat-only warm validation."""

from __future__ import annotations

import os
import stat
import threading
import time
from collections.abc import Callable

DesktopDirStatSignature = tuple[tuple[bool, int, int], ...]
DesktopAppsCacheKey = tuple[tuple[str, ...], DesktopDirStatSignature, str]


def clone_desktop_entry(entry: dict) -> dict:
    cloned = dict(entry)
    if isinstance(entry.get("execCmd"), list):
        cloned["execCmd"] = list(entry["execCmd"])
    if isinstance(entry.get("wmAppIds"), list):
        cloned["wmAppIds"] = list(entry["wmAppIds"])
    return cloned


def stat_desktop_dirs(dirs: tuple[str, ...]) -> DesktopDirStatSignature:
    """Read stat-only metadata (exists, st_mtime_ns, st_ctime_ns) for desktop app dirs."""
    sig: list[tuple[bool, int, int]] = []
    for directory in dirs:
        try:
            st = os.stat(directory)
        except OSError:
            sig.append((False, 0, 0))
            continue
        if not stat.S_ISDIR(st.st_mode):
            sig.append((False, 0, 0))
            continue
        sig.append((True, st.st_mtime_ns, st.st_ctime_ns))
    return tuple(sig)


def list_desktop_dirs(
    dirs: tuple[str, ...],
    dir_stat_signature: DesktopDirStatSignature | None = None,
) -> list[tuple[str, list[str]]]:
    """List filenames in existing desktop app directories."""
    dir_entries: list[tuple[str, list[str]]] = []
    for idx, directory in enumerate(dirs):
        if (
            dir_stat_signature is not None
            and idx < len(dir_stat_signature)
            and not dir_stat_signature[idx][0]
        ):
            continue
        try:
            names = os.listdir(directory)
        except OSError:
            continue
        dir_entries.append((directory, names))
    return dir_entries


class _DesktopAppsFlight:
    __slots__ = ("cache_key", "done", "entries", "error", "generation")

    def __init__(self, cache_key: DesktopAppsCacheKey, generation: int) -> None:
        self.cache_key = cache_key
        self.generation = generation
        self.done = False
        self.entries: tuple[dict, ...] | None = None
        self.error: BaseException | None = None


class DesktopAppsCache:
    """Thread-safe single-flight cache for parsed .desktop application entries."""

    def __init__(
        self,
        lock: threading.Lock | None = None,
        cond: threading.Condition | None = None,
    ) -> None:
        self.lock = lock if lock is not None else threading.Lock()
        self.cond = cond if cond is not None else threading.Condition(self.lock)
        self.key: DesktopAppsCacheKey | None = None
        self.ts: float = 0.0
        self.entries: tuple[dict, ...] = ()
        self.generation: int = 0
        self.inflight: _DesktopAppsFlight | None = None

    def invalidate(self) -> None:
        with self.cond:
            self.key = None
            self.ts = 0.0
            self.entries = ()
            self.generation += 1

    def get_or_refresh(
        self,
        *,
        dirs: tuple[str, ...],
        search_path: str,
        ttl_sec: float,
        parse_desktop_file: Callable[[str], dict | None],
        monotonic: Callable[[], float] = time.monotonic,
    ) -> tuple[dict, ...]:
        dir_stat_signature = stat_desktop_dirs(dirs)
        cache_key: DesktopAppsCacheKey = (dirs, dir_stat_signature, search_path)

        while True:
            with self.cond:
                now = monotonic()
                if self.key == cache_key and (now - self.ts) < ttl_sec:
                    return self.entries

                flight = self.inflight
                if flight is not None:
                    # Serve prior cached entries immediately during a TTL refresh for the same key.
                    if self.key == cache_key and flight.cache_key == cache_key:
                        return self.entries
                    while not flight.done:
                        self.cond.wait()
                    if flight.error is not None:
                        raise flight.error
                    if (
                        flight.entries is not None
                        and flight.cache_key == cache_key
                        and self.generation == flight.generation
                    ):
                        return flight.entries
                    continue

                flight = _DesktopAppsFlight(cache_key, self.generation)
                self.inflight = flight
                break

        # Release lock before directory listing, stat/isfile checks, and .desktop parsing.
        try:
            dir_entries = list_desktop_dirs(dirs, dir_stat_signature)
            parsed: list[dict] = []
            for directory, names in dir_entries:
                for fname in sorted(names):
                    if not fname.endswith(".desktop"):
                        continue
                    fpath = os.path.join(directory, fname)
                    if not os.path.isfile(fpath):
                        continue
                    entry = parse_desktop_file(fpath)
                    if not entry:
                        continue
                    parsed.append(entry)
            scanned_entries = tuple(parsed)
        except BaseException as err:
            with self.cond:
                flight.error = err
                flight.done = True
                if self.inflight is flight:
                    self.inflight = None
                self.cond.notify_all()
            raise

        completed_at = monotonic()
        with self.cond:
            flight.entries = scanned_entries
            flight.done = True
            if self.generation == flight.generation:
                self.key = cache_key
                self.ts = completed_at
                self.entries = scanned_entries
            if self.inflight is flight:
                self.inflight = None
            self.cond.notify_all()
        return scanned_entries
