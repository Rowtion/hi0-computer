"""AT-SPI2 semantic tree observer & pre-action actionability gate for native Wayland apps."""

from __future__ import annotations

import math
import re
import threading
import time
from collections import deque
from collections.abc import Callable
from typing import Any, Protocol, TypeGuard


class AtspiBridgeError(RuntimeError):
    """Normalized error raised when an AT-SPI2 D-Bus call fails fatally."""


_ATSPI_ERRORS: tuple[type[BaseException], ...] = (
    AttributeError,
    LookupError,
    OSError,
    RuntimeError,
    TypeError,
    ValueError,
)
try:
    from gi.repository import GLib as _GLib

    _ATSPI_ERRORS = (*_ATSPI_ERRORS, _GLib.Error)
except ImportError:
    pass


class _AtspiWindow(Protocol):
    def get_role_name(self) -> str | None: ...
    def get_child_count(self) -> int: ...


class _InterfacesUnset:
    """Sentinel distinguishing omitted interfaces from unavailable get_interfaces()."""


_IFACES_UNSET = _InterfacesUnset()


_ATSPI_REVERSE_DNS_TLDS = frozenset(
    {"org", "com", "net", "io", "app", "de", "uk", "md", "eu", "fr", "ch", "edu", "gov"}
)

_ATSPI_ALIAS_GROUPS: tuple[frozenset[str], ...] = (
    frozenset(
        {
            "libreoffice",
            "libreofficewriter",
            "libreofficecalc",
            "libreofficeimpress",
            "libreofficedraw",
            "libreofficestartcenter",
            "soffice",
            "sofficebin",
            "swriter",
            "scalc",
            "simpress",
            "sdraw",
        }
    ),
    frozenset({"gnome2048", "twentyfortyeight", "gnometwentyfortyeight", "2048"}),
    frozenset({"dbeaver", "dbeaverce", "java", "swt"}),
    frozenset({"aisleriot", "sol", "solitaire"}),
    frozenset({"gimp", "gnugimp"}),
    frozenset({"gnometexteditor", "texteditor"}),
    frozenset({"gnomesystemmonitor", "systemmonitor"}),
    frozenset({"gnomecalculator", "calculator", "galculator"}),
    frozenset({"gnomemines", "mines"}),
    frozenset({"fileroller", "archivemanager"}),
    frozenset({"papers", "evince", "documentviewer"}),
    frozenset({"eog", "eyeofgnome", "imageviewer"}),
    frozenset({"xournalpp", "xournal"}),
    frozenset({"thunderbird", "thunderbirdesr"}),
    frozenset({"zotero", "zoterobin"}),
    frozenset({"keepassxc", "keepass"}),
    frozenset({"sqlitebrowser", "dbbrowserforsqlite"}),
)


def _strip_atspi_suffixes(clean: str) -> str:
    s = clean.strip().lower()
    for ext in (".desktop", ".bin", ".real", ".exe"):
        s = s.removesuffix(ext)
    s = re.sub(r"(?:[-_\s]+v?\d+(?:\.\d+)+|[-_\s]+v?\d{1,2})$", "", s)
    for flavor in ("-esr", "-ce", "-gtk", "-qt", "-wayland"):
        if s.endswith(flavor) and len(s) > len(flavor) + 1:
            s = s[: -len(flavor)]
    return s


def _normalize_atspi_token(raw: str) -> str:
    clean = (raw or "").strip().lower().removesuffix(".desktop")
    parts = [p for p in clean.split(".") if p]
    if len(parts) >= 2 and parts[0] in _ATSPI_REVERSE_DNS_TLDS:
        clean = parts[-1]
    clean = _strip_atspi_suffixes(clean)
    return re.sub(r"[^a-z0-9]+", "", clean)


def _atspi_candidate_tokens(raw: str) -> set[str]:
    clean = (raw or "").strip().lower()
    if not clean:
        return set()
    clean = clean.removesuffix(".desktop")
    tokens: set[str] = set()
    primary = _normalize_atspi_token(clean)
    if primary:
        tokens.add(primary)
    stripped_full = _strip_atspi_suffixes(clean)
    stripped_alnum = re.sub(r"[^a-z0-9]+", "", stripped_full)
    if stripped_alnum:
        tokens.add(stripped_alnum)
    raw_alnum = re.sub(r"[^a-z0-9]+", "", clean)
    if raw_alnum:
        tokens.add(raw_alnum)
    parts = [p for p in clean.split(".") if p]
    if len(parts) >= 2 and parts[0] in _ATSPI_REVERSE_DNS_TLDS:
        post_tld = re.sub(r"[^a-z0-9]+", "", "".join(parts[1:]))
        if post_tld:
            tokens.add(post_tld)
        last_seg = re.sub(r"[^a-z0-9]+", "", _strip_atspi_suffixes(parts[-1]))
        if last_seg:
            tokens.add(last_seg)
    if "-" in stripped_full:
        head = re.sub(r"[^a-z0-9]+", "", stripped_full.split("-", 1)[0])
        if head == "libreoffice":
            tokens.add(head)
    return tokens


def _atspi_app_matches(filter_raw: str, app_name_raw: str) -> bool:
    needle = (filter_raw or "").strip().lower()
    app_lower = (app_name_raw or "").strip().lower()
    if not needle:
        return True
    if not app_lower:
        return False
    if needle == app_lower:
        return True
    f_tokens = _atspi_candidate_tokens(filter_raw)
    a_tokens = _atspi_candidate_tokens(app_name_raw)
    if not f_tokens or not a_tokens:
        return False
    if f_tokens & a_tokens:
        return True
    for group in _ATSPI_ALIAS_GROUPS:
        if (f_tokens & group) and (a_tokens & group):
            return True
    for ft in f_tokens:
        for at in a_tokens:
            if min(len(ft), len(at)) >= 4 and (ft in at or at in ft):
                return True
    return False


def _normalize_atspi_title(raw: str) -> str:
    clean = (raw or "").strip().lower()
    if not clean:
        return ""
    clean = re.sub(r"[\u2010-\u2015\u2212\-—–•·|]+", " ", clean)
    return re.sub(r"\s+", " ", clean).strip()


def _atspi_title_matches(title_filter: str, win_title: str) -> bool:
    tf = _normalize_atspi_title(title_filter)
    if not tf:
        return True
    wt = _normalize_atspi_title(win_title)
    if not wt:
        return False
    return tf in wt or wt in tf


class AtspiBridge:
    """Thread-safe lazy AT-SPI2 semantic tree observer & action executor with bounded D-Bus timeouts."""

    DBUS_CALL_TIMEOUT_MS = 1500
    DBUS_STARTUP_TIMEOUT_MS = 3000
    DEFAULT_LIST_TIMEOUT_SEC = 3.0
    DEFAULT_OBSERVE_TIMEOUT_SEC = 5.0
    DEFAULT_ACT_TIMEOUT_SEC = 5.0
    APP_COOLDOWN_SEC = 12.0
    APP_COOLDOWN_FAILURE_THRESHOLD = 2
    _BATCH_CACHE_FLAG_NAMES: tuple[str, ...] = (
        "PARENT",
        "CHILDREN",
        "NAME",
        "DESCRIPTION",
        "STATES",
        "ROLE",
        "INTERFACES",
    )
    _TEXT_BEARING_ROLES = frozenset(
        {
            "text",
            "entry",
            "search box",
            "password text",
            "document text",
            "document web",
            "paragraph",
            "terminal",
            "label",
            "accel label",
            "static",
            "heading",
            "status bar",
            "caption",
            "link",
            "table cell",
            "list item",
            "tree item",
            "combo box",
            "spin button",
            "push button",
            "toggle button",
            "menu button",
            "menu item",
            "check menu item",
            "radio menu item",
            "check box",
            "radio button",
            "page tab",
            "column header",
            "row header",
        }
    )

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._atspi: Any = None
        self._app_timeout_streaks: dict[str, int] = {}
        self._app_cooldowns: dict[str, float] = {}
        self._app_idx_names: dict[int, str] = {}
        self._last_desktop_app_count: int | None = None
        self._state_diff = AppStateDiffTracker()

    def _reconcile_desktop_app_count(self, app_count: int) -> None:
        if (
            self._last_desktop_app_count is not None
            and self._last_desktop_app_count != app_count
        ):
            self._app_idx_names.clear()
            for key in [k for k in self._app_cooldowns if k.startswith("idx:")]:
                self._app_cooldowns.pop(key, None)
            for key in [k for k in self._app_timeout_streaks if k.startswith("idx:")]:
                self._app_timeout_streaks.pop(key, None)
        self._last_desktop_app_count = app_count

    @staticmethod
    def _is_timeout_error(err: BaseException) -> bool:
        if isinstance(err, TimeoutError):
            return True
        msg = str(err).lower()
        return any(
            needle in msg for needle in ("timed out", "timeout", "noreply", "no reply")
        )

    @staticmethod
    def _app_cooldown_key(app_idx: int | None, app_name: str = "") -> str | None:
        clean = (app_name or "").strip().lower()
        if clean:
            return f"name:{clean}"
        if app_idx is not None:
            return f"idx:{app_idx}"
        return None

    def _is_app_in_cooldown(self, key: str | None, now: float | None = None) -> bool:
        if not key:
            return False
        until = self._app_cooldowns.get(key)
        if until is None:
            return False
        cur = time.monotonic() if now is None else now
        if cur >= until:
            self._app_cooldowns.pop(key, None)
            self._app_timeout_streaks.pop(key, None)
            return False
        return True

    def _record_app_timeout(self, key: str | None, now: float | None = None) -> bool:
        if not key:
            return False
        streak = self._app_timeout_streaks.get(key, 0) + 1
        self._app_timeout_streaks[key] = streak
        if streak >= max(1, int(self.APP_COOLDOWN_FAILURE_THRESHOLD)):
            cur = time.monotonic() if now is None else now
            self._app_cooldowns[key] = cur + max(0.05, float(self.APP_COOLDOWN_SEC))
            return True
        return False

    def _record_app_success(self, key: str | None) -> None:
        if not key:
            return
        self._app_timeout_streaks.pop(key, None)

    def _acquire_lock(self, timeout_sec: float) -> None:
        if not self._lock.acquire(timeout=max(0.05, float(timeout_sec))):
            raise TimeoutError("AT-SPI2 bridge timed out waiting for hung D-Bus app")

    @classmethod
    def _batch_cache_mask(cls, atspi_mod: Any) -> Any:
        cache_enum = getattr(atspi_mod, "Cache", None)
        if cache_enum is None:
            return None
        mask: Any = None
        for flag_name in cls._BATCH_CACHE_FLAG_NAMES:
            flag = getattr(cache_enum, flag_name, None)
            if flag is not None:
                mask = flag if mask is None else (mask | flag)
        if mask is None:
            mask = getattr(cache_enum, "DEFAULT", None)
        return mask

    @staticmethod
    def _clear_cache(atspi_mod: Any, acc: Any) -> None:
        if acc is None:
            return
        accessible_cls = getattr(atspi_mod, "Accessible", None)
        clear_fn = (
            getattr(accessible_cls, "clear_cache", None)
            if accessible_cls is not None
            else None
        )
        try:
            if callable(clear_fn):
                clear_fn(acc)
            elif callable(getattr(acc, "clear_cache", None)):
                acc.clear_cache()
        except _ATSPI_ERRORS:
            pass

    def _configure_batch_cache(
        self, atspi_mod: Any, acc: Any, *, clear: bool = False
    ) -> None:
        if acc is None:
            return
        mask = self._batch_cache_mask(atspi_mod)
        if mask is not None:
            accessible_cls = getattr(atspi_mod, "Accessible", None)
            set_mask_fn = (
                getattr(accessible_cls, "set_cache_mask", None)
                if accessible_cls is not None
                else None
            )
            try:
                if callable(set_mask_fn):
                    set_mask_fn(acc, mask)
                elif callable(getattr(acc, "set_cache_mask", None)):
                    acc.set_cache_mask(mask)
            except _ATSPI_ERRORS:
                pass
        if clear:
            self._clear_cache(atspi_mod, acc)

    @staticmethod
    def _safe_interfaces(acc: Any) -> frozenset[str] | None:
        getter = getattr(acc, "get_interfaces", None)
        if not callable(getter):
            return None
        try:
            raw = getter()
        except _ATSPI_ERRORS:
            return None
        if raw is None or isinstance(raw, (str, bytes)):
            return None
        try:
            return frozenset(
                str(item).strip().lower().rsplit(".", 1)[-1]
                for item in raw
                if item is not None and str(item).strip()
            )
        except _ATSPI_ERRORS:
            return None

    def _lib(self):
        if self._atspi is not None:
            return self._atspi
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi

        if hasattr(Atspi, "set_timeout"):
            try:
                Atspi.set_timeout(
                    self.DBUS_CALL_TIMEOUT_MS, self.DBUS_STARTUP_TIMEOUT_MS
                )
            except _ATSPI_ERRORS:
                pass
        try:
            desktop = Atspi.get_desktop(0)
            if desktop is not None:
                self._configure_batch_cache(Atspi, desktop, clear=False)
        except _ATSPI_ERRORS:
            pass
        self._atspi = Atspi
        return Atspi

    def _safe_rect(
        self,
        acc,
        coord_type,
        *,
        interfaces: frozenset[str] | None | _InterfacesUnset = _IFACES_UNSET,
    ) -> dict | None:
        ifaces = (
            self._safe_interfaces(acc)
            if isinstance(interfaces, _InterfacesUnset)
            else interfaces
        )
        if ifaces is not None and "component" not in ifaces:
            return None
        try:
            Atspi = self._lib()
            comp = acc.get_component_iface()
            if comp is None:
                return None
            ext = Atspi.Component.get_extents(comp, coord_type)
            x, y, w, h = int(ext.x), int(ext.y), int(ext.width), int(ext.height)
            if x <= -1_000_000_000 or y <= -1_000_000_000 or w < 0 or h < 0:
                return None
            return {"x": x, "y": y, "width": w, "height": h}
        except _ATSPI_ERRORS:
            return None

    def _safe_text(
        self,
        acc,
        *,
        interfaces: frozenset[str] | None | _InterfacesUnset = _IFACES_UNSET,
        role: str | None = None,
    ) -> str:
        ifaces = (
            self._safe_interfaces(acc)
            if isinstance(interfaces, _InterfacesUnset)
            else interfaces
        )
        if ifaces is not None:
            if "text" not in ifaces:
                return ""
        else:
            resolved_role = role
            if resolved_role is None:
                role_getter = getattr(acc, "get_role_name", None)
                if callable(role_getter):
                    try:
                        resolved_role = str(role_getter() or "")
                    except _ATSPI_ERRORS:
                        resolved_role = ""
            if resolved_role and resolved_role.lower() not in self._TEXT_BEARING_ROLES:
                return ""
        try:
            Atspi = self._lib()
            ti = acc.get_text_iface()
            if ti is None:
                return ""
            count = Atspi.Text.get_character_count(ti)
            if count <= 0:
                return ""
            return str(Atspi.Text.get_text(ti, 0, min(count, 2000)))
        except _ATSPI_ERRORS:
            return ""

    def _safe_actions(
        self,
        acc,
        *,
        interfaces: frozenset[str] | None | _InterfacesUnset = _IFACES_UNSET,
    ) -> list[str]:
        out: list[str] = []
        ifaces = (
            self._safe_interfaces(acc)
            if isinstance(interfaces, _InterfacesUnset)
            else interfaces
        )
        if ifaces is not None and "action" not in ifaces:
            return out
        try:
            Atspi = self._lib()
            ai = acc.get_action_iface()
            if ai is None:
                return out
            n = Atspi.Action.get_n_actions(ai)
            for i in range(n):
                nm = Atspi.Action.get_action_name(ai, i)
                out.append(str(nm or f"action_{i}"))
        except _ATSPI_ERRORS:
            pass
        return out

    def _safe_states(self, acc) -> list[str]:
        out: list[str] = []
        try:
            ss = acc.get_state_set()
            if ss is None:
                return out
            for s in ss.get_states():
                out.append(str(s.value_nick))
        except _ATSPI_ERRORS:
            pass
        return out

    def _safe_labelled_by_name(
        self,
        acc,
        *,
        get_name: Callable[[Any], str] | None = None,
        get_text: Callable[[Any], str] | None = None,
    ) -> str:
        try:
            Atspi = self._lib()
            rels = acc.get_relation_set()
            if not rels:
                return ""
            parts: list[str] = []
            for rel in rels:
                if rel is None:
                    continue
                try:
                    if rel.get_relation_type() != Atspi.RelationType.LABELLED_BY:
                        continue
                    n_targets = rel.get_n_targets()
                except _ATSPI_ERRORS:
                    continue
                for ti in range(min(int(n_targets or 0), 4)):
                    try:
                        target = rel.get_target(ti)
                        if target is None:
                            continue
                        tname = (
                            get_name(target)
                            if get_name is not None
                            else str(target.get_name() or "")
                        ).strip()
                        if not tname:
                            tname = (
                                get_text(target)
                                if get_text is not None
                                else self._safe_text(target)
                            ).strip()
                        tname = tname.rstrip(":").strip()
                        if tname and tname not in parts:
                            parts.append(tname)
                    except _ATSPI_ERRORS:
                        continue
            return " ".join(parts).strip()
        except _ATSPI_ERRORS:
            return ""

    def _safe_child_label_name(
        self,
        acc,
        depth: int = 0,
        *,
        get_child_count: Callable[[Any], int] | None = None,
        get_child_at: Callable[[Any, int], Any] | None = None,
        get_role: Callable[[Any], str] | None = None,
        get_name: Callable[[Any], str] | None = None,
        get_text: Callable[[Any], str] | None = None,
    ) -> str:
        if depth > 2:
            return ""
        try:
            cnt = (
                get_child_count(acc)
                if get_child_count is not None
                else int(acc.get_child_count() or 0)
            )
        except _ATSPI_ERRORS:
            return ""
        parts: list[str] = []
        for ci in range(min(cnt, 6)):
            try:
                ch = (
                    get_child_at(acc, ci)
                    if get_child_at is not None
                    else acc.get_child_at_index(ci)
                )
                if ch is None:
                    continue
                crole = (
                    get_role(ch)
                    if get_role is not None
                    else str(ch.get_role_name() or "")
                ).lower()
                if crole in ("label", "text", "accel label", "static"):
                    raw_name = (
                        get_name(ch)
                        if get_name is not None
                        else str(ch.get_name() or "")
                    )
                    cname = (
                        raw_name.strip()
                        or (
                            get_text(ch)
                            if get_text is not None
                            else self._safe_text(ch)
                        ).strip()
                    )
                    if cname and cname not in parts:
                        parts.append(cname)
                elif depth < 2 and crole in (
                    "panel",
                    "filler",
                    "box",
                    "frame",
                    "grouping",
                ):
                    nested = self._safe_child_label_name(
                        ch,
                        depth + 1,
                        get_child_count=get_child_count,
                        get_child_at=get_child_at,
                        get_role=get_role,
                        get_name=get_name,
                        get_text=get_text,
                    )
                    if nested and nested not in parts:
                        parts.append(nested)
            except _ATSPI_ERRORS:
                continue
        return " ".join(parts).strip()

    def _safe_value(
        self,
        acc,
        role: str = "",
        *,
        interfaces: frozenset[str] | None | _InterfacesUnset = _IFACES_UNSET,
    ) -> dict | None:
        if role not in ("spin button", "slider", "dial", "progress bar", "scroll bar"):
            return None
        ifaces = (
            self._safe_interfaces(acc)
            if isinstance(interfaces, _InterfacesUnset)
            else interfaces
        )
        if ifaces is not None and "value" not in ifaces:
            return None
        try:
            Atspi = self._lib()
            vi = acc.get_value_iface()
            if vi is None:
                return None
            cur = float(Atspi.Value.get_current_value(vi))
            if not math.isfinite(cur):
                return None
            info: dict[str, float] = {"value": round(cur, 4)}
            try:
                lo = float(Atspi.Value.get_minimum_value(vi))
                hi = float(Atspi.Value.get_maximum_value(vi))
                if math.isfinite(lo) and math.isfinite(hi) and hi >= lo:
                    info["minValue"] = round(lo, 4)
                    info["maxValue"] = round(hi, 4)
            except _ATSPI_ERRORS:
                pass
            return info
        except _ATSPI_ERRORS:
            return None

    def list_apps(self, timeout_sec: float = DEFAULT_LIST_TIMEOUT_SEC) -> list[dict]:
        deadline = time.monotonic() + max(0.05, float(timeout_sec))
        self._acquire_lock(timeout_sec)
        try:
            Atspi = self._lib()
            try:
                desktop = Atspi.get_desktop(0)
            except _ATSPI_ERRORS as err:
                raise AtspiBridgeError(
                    f"Failed to access AT-SPI desktop: {err}"
                ) from err
            if desktop is None:
                return []
            self._configure_batch_cache(Atspi, desktop, clear=True)
            apps: list[dict] = []
            try:
                app_count = int(desktop.get_child_count() or 0)
            except _ATSPI_ERRORS:
                return apps
            self._reconcile_desktop_app_count(app_count)
            for i in range(app_count):
                if time.monotonic() >= deadline:
                    break
                if self._is_app_in_cooldown(f"idx:{i}"):
                    continue
                known_name = self._app_idx_names.get(i, "")
                if known_name and self._is_app_in_cooldown(
                    self._app_cooldown_key(i, known_name)
                ):
                    continue
                try:
                    app = desktop.get_child_at_index(i)
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        self._record_app_timeout(self._app_cooldown_key(i, known_name))
                    continue
                if app is None:
                    continue
                self._configure_batch_cache(Atspi, app, clear=True)
                app_timed_out = False
                try:
                    app_name = str(app.get_name() or "")
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        app_timed_out = True
                    app_name = ""
                app_key = self._app_cooldown_key(i, app_name or known_name)
                if app_name:
                    self._app_idx_names[i] = app_name
                if self._is_app_in_cooldown(app_key):
                    continue
                if app_timed_out or time.monotonic() >= deadline:
                    self._record_app_timeout(app_key)
                    if time.monotonic() >= deadline:
                        break
                    continue
                wins: list[dict] = []
                try:
                    win_count = int(app.get_child_count() or 0)
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        app_timed_out = True
                    win_count = 0
                for j in range(win_count):
                    if time.monotonic() >= deadline:
                        app_timed_out = True
                        break
                    try:
                        win = app.get_child_at_index(j)
                        if win is None:
                            continue
                        wins.append(
                            {
                                "index": j,
                                "name": str(win.get_name() or ""),
                                "role": str(win.get_role_name() or ""),
                                "bounds": self._safe_rect(win, Atspi.CoordType.WINDOW),
                            }
                        )
                    except _ATSPI_ERRORS as err:
                        if self._is_timeout_error(err) or time.monotonic() >= deadline:
                            app_timed_out = True
                        continue
                if app_timed_out or time.monotonic() >= deadline:
                    self._record_app_timeout(app_key)
                    if time.monotonic() >= deadline:
                        break
                else:
                    self._record_app_success(app_key)
                pid = None
                try:
                    pid = int(app.get_process_id())
                except _ATSPI_ERRORS:
                    pass
                apps.append(
                    {
                        "index": i,
                        "name": app_name,
                        "pid": pid,
                        "windows": wins,
                    }
                )
            return apps
        finally:
            self._lock.release()

    def observe(
        self,
        app_filter: str | None = None,
        window_title: str | None = None,
        max_nodes: int = 80,
        pid: int | None = None,
        query: str | None = None,
        include_offscreen: bool = False,
        timeout_sec: float = DEFAULT_OBSERVE_TIMEOUT_SEC,
        diff: bool = False,
    ) -> dict:
        deadline = time.monotonic() + max(0.05, float(timeout_sec))
        self._acquire_lock(timeout_sec)
        try:
            Atspi = self._lib()
            try:
                desktop = Atspi.get_desktop(0)
            except _ATSPI_ERRORS as err:
                raise AtspiBridgeError(
                    f"Failed to access AT-SPI desktop: {err}"
                ) from err
            if desktop is None:
                return {
                    "appName": app_filter or "",
                    "windowTitle": window_title or "",
                    "windowBounds": None,
                    "nodes": [],
                }
            self._configure_batch_cache(Atspi, desktop, clear=True)
            needle = (app_filter or "").strip()
            title_needle = (window_title or "").strip()
            query_needle = (query or "").strip().lower()
            limit = max(1, min(int(max_nodes), 240))
            max_visited = 3200
            visited = 0
            target_pid = (
                pid
                if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0
                else None
            )
            truncated_reasons: set[str] = set()
            pinned_by_id: dict[int, Any] = {}
            interfaces_cache: dict[int, frozenset[str] | None] = {}
            states_cache: dict[int, tuple[list[str], frozenset[str]]] = {}
            role_cache: dict[int, str] = {}
            name_cache: dict[int, str] = {}
            text_cache: dict[int, str] = {}
            bounds_cache: dict[int, dict | None] = {}
            child_count_cache: dict[int, int] = {}
            children_cache: dict[int, dict[int, object | None]] = {}

            def _pin(acc: Any) -> int:
                acc_id = id(acc)
                pinned_by_id.setdefault(acc_id, acc)
                return acc_id

            def _cached_interfaces(acc) -> frozenset[str] | None:
                acc_id = _pin(acc)
                if acc_id in interfaces_cache:
                    return interfaces_cache[acc_id]
                val = self._safe_interfaces(acc)
                interfaces_cache[acc_id] = val
                return val

            def _cached_states(acc) -> tuple[list[str], frozenset[str]]:
                acc_id = _pin(acc)
                hit = states_cache.get(acc_id)
                if hit is not None:
                    return hit
                st_list = self._safe_states(acc)
                hit = (st_list, frozenset(st_list))
                states_cache[acc_id] = hit
                return hit

            def _cached_role(acc) -> str:
                acc_id = _pin(acc)
                hit = role_cache.get(acc_id)
                if hit is not None:
                    return hit
                try:
                    val = str(acc.get_role_name() or "")
                except _ATSPI_ERRORS:
                    val = ""
                role_cache[acc_id] = val
                return val

            def _cached_name(acc) -> str:
                acc_id = _pin(acc)
                hit = name_cache.get(acc_id)
                if hit is not None:
                    return hit
                try:
                    val = str(acc.get_name() or "")
                except _ATSPI_ERRORS:
                    val = ""
                name_cache[acc_id] = val
                return val

            def _cached_text(acc, role: str | None = None) -> str:
                acc_id = _pin(acc)
                hit = text_cache.get(acc_id)
                if hit is not None:
                    return hit
                ifaces = _cached_interfaces(acc)
                resolved_role = (
                    role
                    if role is not None
                    else (_cached_role(acc) if ifaces is None else None)
                )
                val = self._safe_text(acc, interfaces=ifaces, role=resolved_role)
                text_cache[acc_id] = val
                return val

            def _cached_bounds(acc) -> dict | None:
                acc_id = _pin(acc)
                if acc_id in bounds_cache:
                    return bounds_cache[acc_id]
                val = self._safe_rect(
                    acc, Atspi.CoordType.WINDOW, interfaces=_cached_interfaces(acc)
                )
                bounds_cache[acc_id] = val
                return val

            def _cached_child_count(acc) -> int:
                acc_id = _pin(acc)
                hit = child_count_cache.get(acc_id)
                if hit is not None:
                    return hit
                try:
                    cnt = int(acc.get_child_count() or 0)
                except _ATSPI_ERRORS:
                    cnt = 0
                child_count_cache[acc_id] = cnt
                return cnt

            def _cached_child_at(acc, idx: int):
                acc_id = _pin(acc)
                cmap = children_cache.get(acc_id)
                if cmap is None:
                    cmap = {}
                    children_cache[acc_id] = cmap
                if idx in cmap:
                    return cmap[idx]
                try:
                    ch = acc.get_child_at_index(idx)
                except _ATSPI_ERRORS:
                    ch = None
                if ch is not None:
                    _pin(ch)
                cmap[idx] = ch
                return ch

            desktop_count = _cached_child_count(desktop)
            self._reconcile_desktop_app_count(desktop_count)
            desktop_apps: list[tuple[int, Any]] = []
            desktop_apps_loaded = False
            cooldown_skipped = False

            def _resolve_app_name(app_idx: int, app_obj: Any) -> tuple[str, bool]:
                acc_id = _pin(app_obj)
                known = self._app_idx_names.get(app_idx, "")
                hit = name_cache.get(acc_id)
                if hit is not None:
                    return hit, False
                timed_out = False
                try:
                    val = str(app_obj.get_name() or "")
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        timed_out = True
                    val = ""
                if time.monotonic() >= deadline:
                    timed_out = True
                    truncated_reasons.add("timeout")
                name_cache[acc_id] = val
                if val:
                    self._app_idx_names[app_idx] = val
                if timed_out:
                    self._record_app_timeout(
                        self._app_cooldown_key(app_idx, val or known)
                    )
                return val, timed_out

            def _get_desktop_apps() -> list[tuple[int, Any]]:
                nonlocal desktop_apps_loaded, cooldown_skipped
                if desktop_apps_loaded:
                    return desktop_apps
                for i in range(desktop_count):
                    if time.monotonic() >= deadline:
                        truncated_reasons.add("timeout")
                        break
                    if self._is_app_in_cooldown(f"idx:{i}"):
                        cooldown_skipped = True
                        continue
                    known_name = self._app_idx_names.get(i, "")
                    if known_name and self._is_app_in_cooldown(
                        self._app_cooldown_key(i, known_name)
                    ):
                        cooldown_skipped = True
                        continue
                    app = _cached_child_at(desktop, i)
                    if time.monotonic() >= deadline:
                        truncated_reasons.add("timeout")
                        self._record_app_timeout(self._app_cooldown_key(i, known_name))
                        break
                    if app is not None:
                        self._configure_batch_cache(Atspi, app, clear=True)
                        desktop_apps.append((i, app))
                desktop_apps_loaded = True
                return desktop_apps

            target_apps = []
            if target_pid is not None:
                for i, app in _get_desktop_apps():
                    if time.monotonic() >= deadline:
                        truncated_reasons.add("timeout")
                        break
                    app_name, name_timed_out = _resolve_app_name(i, app)
                    app_key = self._app_cooldown_key(
                        i, app_name or self._app_idx_names.get(i, "")
                    )
                    if self._is_app_in_cooldown(app_key):
                        cooldown_skipped = True
                        continue
                    if name_timed_out:
                        continue
                    try:
                        app_pid = int(app.get_process_id())
                    except _ATSPI_ERRORS as err:
                        if self._is_timeout_error(err) or time.monotonic() >= deadline:
                            self._record_app_timeout(app_key)
                        app_pid = None
                    if app_pid == target_pid:
                        target_apps.append((i, app, app_name))

            if not target_apps and time.monotonic() < deadline:
                for i, app in _get_desktop_apps():
                    if time.monotonic() >= deadline:
                        truncated_reasons.add("timeout")
                        break
                    app_name, name_timed_out = _resolve_app_name(i, app)
                    if needle and not _atspi_app_matches(needle, app_name):
                        continue
                    app_key = self._app_cooldown_key(
                        i, app_name or self._app_idx_names.get(i, "")
                    )
                    if self._is_app_in_cooldown(app_key):
                        cooldown_skipped = True
                        continue
                    if name_timed_out:
                        continue
                    target_apps.append((i, app, app_name))

            if not target_apps and title_needle and time.monotonic() < deadline:
                for i, app in _get_desktop_apps():
                    if time.monotonic() >= deadline:
                        truncated_reasons.add("timeout")
                        break
                    app_name, name_timed_out = _resolve_app_name(i, app)
                    app_key = self._app_cooldown_key(
                        i, app_name or self._app_idx_names.get(i, "")
                    )
                    if self._is_app_in_cooldown(app_key):
                        cooldown_skipped = True
                        continue
                    if name_timed_out:
                        continue
                    win_count = _cached_child_count(app)
                    for wi in range(win_count):
                        if time.monotonic() >= deadline:
                            truncated_reasons.add("timeout")
                            self._record_app_timeout(app_key)
                            break
                        win = _cached_child_at(app, wi)
                        if win is None:
                            continue
                        if _atspi_title_matches(title_needle, _cached_name(win)):
                            target_apps.append((i, app, app_name))
                            break

            if not target_apps:
                is_timed_out = "timeout" in truncated_reasons
                out_empty: dict = {
                    "appName": app_filter or "",
                    "windowTitle": window_title or "",
                    "windowBounds": None,
                    "nodes": [],
                }
                if is_timed_out:
                    out_empty.update(
                        {
                            "complete": False,
                            "truncated": True,
                            "truncatedReasons": ["timeout"],
                        }
                    )
                elif cooldown_skipped:
                    out_empty.update(
                        {
                            "complete": False,
                            "truncated": True,
                            "truncatedReasons": ["app_cooldown"],
                        }
                    )
                return out_empty

            interactive_roles = {
                "push button",
                "toggle button",
                "menu button",
                "menu item",
                "check menu item",
                "radio menu item",
                "menu",
                "menu bar",
                "check box",
                "radio button",
                "text",
                "entry",
                "search box",
                "password text",
                "document text",
                "document web",
                "paragraph",
                "combo box",
                "spin button",
                "slider",
                "page tab",
                "page tab list",
                "link",
                "list",
                "list box",
                "list item",
                "table",
                "tree table",
                "table cell",
                "tree item",
                "row",
                "column header",
                "terminal",
                "icon",
                "label",
                "heading",
                "tool bar",
                "scroll bar",
                "status bar",
            }

            nodes: list[dict] = []
            low_priority_nodes: list[dict] = []
            hidden_query_matches: list[dict] = []
            offscreen_skipped = 0
            modal_blocking = False
            modal_title = ""
            picked_app = ""
            picked_win = ""
            picked_bounds = None

            def _has_mapped_bounds(
                rect: dict[str, Any] | None,
            ) -> TypeGuard[dict[str, Any]]:
                return bool(
                    rect
                    and rect.get("width", 0) > 0
                    and rect.get("height", 0) > 0
                    and rect.get("x", -1_000_000_000) > -1_000_000
                    and rect.get("y", -1_000_000_000) > -1_000_000
                )

            def _is_offscreen_of_window(
                rect: dict | None, win_rect: dict | None
            ) -> bool:
                if not _has_mapped_bounds(rect) or not _has_mapped_bounds(win_rect):
                    return False
                wx, wy = int(win_rect["x"]), int(win_rect["y"])
                ww, wh = int(win_rect["width"]), int(win_rect["height"])
                rx, ry = int(rect["x"]), int(rect["y"])
                rw, rh = int(rect["width"]), int(rect["height"])
                tol = 4
                # In AT-SPI CoordType.WINDOW, coordinates are window-relative (origin 0,0), while
                # some toolkits report win_rect at screen origin (wx, wy). Only prune when strictly
                # outside both [0..W, 0..H] and [wx..wx+W, wy..wy+H] so zero in-view nodes are dropped.
                min_x = min(0, wx) - tol
                min_y = min(0, wy) - tol
                max_x = max(ww, wx + ww) + tol
                max_y = max(wh, wy + wh) + tol
                return (
                    (rx + rw <= min_x)
                    or (rx >= max_x)
                    or (ry + rh <= min_y)
                    or (ry >= max_y)
                )

            _DIALOG_ROLES = frozenset(
                {"dialog", "alert", "file chooser", "color chooser", "font chooser"}
            )
            _ALWAYS_BLOCKING_WINDOW_ROLES = frozenset(
                {"file chooser", "color chooser", "font chooser"}
            )
            _POPUP_ROLES = frozenset(
                {"menu", "popup menu", "menu bar", "combo box", "window", "tooltip"}
            )
            _OFFSCREEN_LEAF_ROLES = frozenset(
                {
                    "row",
                    "list item",
                    "tree item",
                    "table cell",
                    "icon",
                    "page tab",
                    "push button",
                    "toggle button",
                    "menu button",
                    "check box",
                    "radio button",
                    "label",
                    "paragraph",
                }
            )

            _PURE_LAYOUT_ROLES = frozenset(
                {
                    "panel",
                    "filler",
                    "frame",
                    "grouping",
                    "scroll pane",
                    "viewport",
                    "split pane",
                    "layered pane",
                    "root pane",
                    "glass pane",
                    "separator",
                }
            )

            def _is_blocking_top_level_modal(w_obj) -> bool:
                _, st = _cached_states(w_obj)
                if "defunct" in st or ("showing" not in st and "visible" not in st):
                    return False
                wrole = _cached_role(w_obj).lower()
                return "modal" in st or wrole in _ALWAYS_BLOCKING_WINDOW_ROLES

            def _is_closed_menu_container(
                role_str: str, st_set: frozenset[str] | set[str], acc_obj
            ) -> bool:
                if role_str not in ("menu", "popup menu"):
                    return False
                if "expanded" in st_set or "selected" in st_set:
                    return False
                c_count = _cached_child_count(acc_obj)
                if c_count <= 0:
                    return False
                for probe_idx in range(min(c_count, 5)):
                    probe_child = _cached_child_at(acc_obj, probe_idx)
                    if probe_child is None:
                        continue
                    _, pst = _cached_states(probe_child)
                    if "showing" in pst:
                        return False
                    prect = _cached_bounds(probe_child)
                    if _has_mapped_bounds(prect):
                        return False
                return True

            def walk_bfs(
                root_win,
                root_path: list[int],
                cur_win_bounds: dict | None = None,
                *,
                detect_nested_modal: bool = False,
                fallback_modal_title: str = "",
            ) -> bool:
                nonlocal visited, offscreen_skipped, modal_blocking, modal_title
                nested_modal_found = False
                can_detect_nested_modal = (
                    detect_nested_modal
                    and _cached_role(root_win).lower() not in _DIALOG_ROLES
                )
                queue: deque[tuple[Any, int | None, list[int], int, bool]] = deque(
                    [(root_win, None, root_path, 1, False)]
                )

                def _enqueue_children(
                    parent,
                    parent_path: list[int],
                    parent_depth: int,
                    child_in_popup: bool,
                ) -> None:
                    if len(nodes) >= limit and queue:
                        return
                    cnt = _cached_child_count(parent)
                    if cnt > 120:
                        truncated_reasons.add("child_cap")
                    for ci in range(min(cnt, 120)):
                        queue.append(
                            (
                                parent,
                                ci,
                                [*parent_path, ci],
                                parent_depth + 1,
                                child_in_popup,
                            )
                        )

                while queue and visited < max_visited:
                    if time.monotonic() >= deadline:
                        truncated_reasons.add("timeout")
                        break
                    if len(nodes) >= limit:
                        if can_detect_nested_modal:
                            modal_hit: tuple[Any, list[int]] | None = None
                            probed_top = 0
                            while (
                                queue
                                and queue[0][3] == 2
                                and probed_top < 32
                                and time.monotonic() < deadline
                            ):
                                p_acc, c_idx, p_path, _p_depth, _p_popup = (
                                    queue.popleft()
                                )
                                probed_top += 1
                                cand = (
                                    _cached_child_at(p_acc, c_idx)
                                    if c_idx is not None
                                    else p_acc
                                )
                                if cand is None:
                                    continue
                                _, cand_st = _cached_states(cand)
                                if (
                                    "defunct" not in cand_st
                                    and "modal" in cand_st
                                    and ("showing" in cand_st or "visible" in cand_st)
                                    and _cached_child_count(cand) > 0
                                ):
                                    modal_hit = (cand, p_path)
                                    break
                            if modal_hit is not None:
                                m_acc, m_path = modal_hit
                                modal_blocking = True
                                modal_title = (
                                    _cached_name(m_acc) or fallback_modal_title
                                )
                                nested_modal_found = True
                                can_detect_nested_modal = False
                                nodes.clear()
                                low_priority_nodes.clear()
                                offscreen_skipped = 0
                                truncated_reasons.intersection_update({"timeout"})
                                cur_win_bounds = _cached_bounds(m_acc) or cur_win_bounds
                                queue.clear()
                                queue.append((m_acc, None, m_path, 1, False))
                                continue
                        truncated_reasons.add("node_limit")
                        break
                    parent_or_acc, child_idx, path, depth, in_popup = queue.popleft()
                    if depth > 32:
                        truncated_reasons.add("depth_cap")
                        continue
                    if child_idx is not None:
                        acc = _cached_child_at(parent_or_acc, child_idx)
                        if acc is None:
                            continue
                    else:
                        acc = parent_or_acc
                    visited += 1
                    states, state_set = _cached_states(acc)
                    if "defunct" in state_set:
                        continue
                    role = _cached_role(acc)

                    role_low = role.lower()
                    next_in_popup = in_popup or (role_low in _POPUP_ROLES)

                    is_visible_state = "showing" in state_set or "visible" in state_set

                    # Inline nested modal detection (depth <= 3 below root_win, i.e. 2 <= depth <= 4):
                    # strict modal-state gate so non-modal GtkInfoBar / ARIA alerts never hide main UI.
                    if (
                        can_detect_nested_modal
                        and 2 <= depth <= 4
                        and "modal" in state_set
                        and is_visible_state
                        and _cached_child_count(acc) > 0
                    ):
                        modal_blocking = True
                        modal_title = _cached_name(acc) or fallback_modal_title
                        nested_modal_found = True
                        can_detect_nested_modal = False
                        nodes.clear()
                        low_priority_nodes.clear()
                        offscreen_skipped = 0
                        truncated_reasons.intersection_update({"timeout"})
                        cur_win_bounds = _cached_bounds(acc) or cur_win_bounds
                        queue.clear()
                        queue.append((acc, None, path, 1, False))
                        visited -= 1
                        continue

                    if not query_needle and not is_visible_state:
                        _enqueue_children(acc, path, depth, next_in_popup)
                        continue

                    is_interactive_role = role in interactive_roles
                    is_editable = "editable" in state_set
                    is_focusable = "focusable" in state_set
                    is_cheap_meaningful = (
                        is_interactive_role or is_editable or is_focusable
                    )

                    if (
                        not query_needle
                        and depth > 2
                        and role_low in _PURE_LAYOUT_ROLES
                        and not is_editable
                        and not is_focusable
                    ):
                        _enqueue_children(acc, path, depth, next_in_popup)
                        continue

                    # Fast viewport check BEFORE expensive D-Bus text/action/relation queries:
                    # skip scrolled-away offscreen leaf rows/items unless query, popup menu, or include_offscreen is active.
                    bounds: dict | None = None
                    need_bounds = (
                        bool(query_needle)
                        or depth <= 2
                        or is_cheap_meaningful
                        or role_low in _OFFSCREEN_LEAF_ROLES
                        or "showing" not in state_set
                    )
                    if need_bounds:
                        bounds = _cached_bounds(acc)
                        if (
                            depth > 1
                            and not query_needle
                            and not include_offscreen
                            and not next_in_popup
                            and _is_offscreen_of_window(bounds, cur_win_bounds)
                        ):
                            if role_low in _OFFSCREEN_LEAF_ROLES:
                                offscreen_skipped += 1
                                continue
                            _enqueue_children(acc, path, depth, next_in_popup)
                            continue

                    mapped = _has_mapped_bounds(bounds)
                    is_showing = "showing" in state_set or (
                        mapped and "visible" in state_set
                    )
                    if not query_needle and not is_showing:
                        if _is_closed_menu_container(role, state_set, acc):
                            truncated_reasons.add("collapsed_menu_skipped")
                            continue
                        _enqueue_children(acc, path, depth, next_in_popup)
                        continue

                    try:
                        actions = self._safe_actions(
                            acc, interfaces=_cached_interfaces(acc)
                        )
                        if (
                            not query_needle
                            and depth > 2
                            and not is_cheap_meaningful
                            and not actions
                        ):
                            if _is_closed_menu_container(role, state_set, acc):
                                truncated_reasons.add("collapsed_menu_skipped")
                                continue
                            _enqueue_children(acc, path, depth, next_in_popup)
                            continue

                        if not need_bounds:
                            bounds = _cached_bounds(acc)
                            if (
                                not query_needle
                                and not include_offscreen
                                and not next_in_popup
                                and _is_offscreen_of_window(bounds, cur_win_bounds)
                            ):
                                _enqueue_children(acc, path, depth, next_in_popup)
                                continue

                        name = self._resolve_node_name(
                            acc,
                            role,
                            include_description=False,
                            get_child_count=_cached_child_count,
                            get_child_at=_cached_child_at,
                            get_role=_cached_role,
                            get_name=_cached_name,
                            get_text=_cached_text,
                        )
                        text = _cached_text(acc, role=role_low)
                        screen_bounds = None
                    except _ATSPI_ERRORS:
                        continue
                    is_meaningful = (
                        is_cheap_meaningful
                        or len(actions) > 0
                        or (depth <= 2 and (name or text))
                    )
                    has_content = bool(
                        name.strip()
                        or text.strip()
                        or actions
                        or "editable" in state_set
                        or "focusable" in state_set
                        or role
                        in (
                            "text",
                            "entry",
                            "terminal",
                            "document text",
                            "push button",
                            "toggle button",
                        )
                    )

                    if is_meaningful and has_content:
                        try:
                            desc = str(acc.get_description() or "")
                        except _ATSPI_ERRORS:
                            desc = ""
                        if not name.strip() and desc.strip():
                            name = self._fallback_description_name(role, desc)
                        val_info = self._safe_value(
                            acc, role, interfaces=_cached_interfaces(acc)
                        )
                        enriched_actions = list(actions)
                        if (
                            "editable" in state_set
                            and "set_text" not in enriched_actions
                        ):
                            enriched_actions.append("set_text")
                        if val_info and "set_value" not in enriched_actions:
                            enriched_actions.append("set_value")
                        if query_needle:
                            if query_needle in f"{role} {name} {text} {desc}".lower():
                                rec = {
                                    "path": path,
                                    "role": role,
                                    "name": name,
                                    "description": desc,
                                    "text": text,
                                    "actions": enriched_actions,
                                    "states": states[:12],
                                    "bounds": bounds,
                                    "screenBounds": screen_bounds,
                                }
                                if val_info:
                                    rec.update(val_info)
                                if is_showing:
                                    nodes.append(rec)
                                elif len(hidden_query_matches) < limit:
                                    hidden_query_matches.append(rec)
                        elif is_showing:
                            rec = {
                                "path": path,
                                "role": role,
                                "name": name,
                                "description": desc,
                                "text": text,
                                "actions": enriched_actions,
                                "states": states[:12],
                                "bounds": bounds,
                                "screenBounds": screen_bounds,
                            }
                            if val_info:
                                rec.update(val_info)
                            is_nameless_button = (
                                role
                                in (
                                    "push button",
                                    "toggle button",
                                    "menu button",
                                    "icon",
                                )
                                and not name.strip()
                                and not text.strip()
                                and not desc.strip()
                            )
                            if is_nameless_button:
                                if len(low_priority_nodes) < limit:
                                    low_priority_nodes.append(rec)
                            else:
                                nodes.append(rec)

                    if not query_needle and _is_closed_menu_container(
                        role, state_set, acc
                    ):
                        truncated_reasons.add("collapsed_menu_skipped")
                        continue

                    _enqueue_children(acc, path, depth, next_in_popup)
                if queue and visited >= max_visited:
                    truncated_reasons.add("visit_budget")
                return nested_modal_found

            all_windows: list[tuple[int, int, str, _AtspiWindow, str]] = []
            matched_windows: list[tuple[int, int, str, _AtspiWindow, str]] = []
            for app_idx, app, app_name in target_apps:
                win_count = _cached_child_count(app)
                for wi in range(win_count):
                    win = _cached_child_at(app, wi)
                    if win is None:
                        continue
                    wtitle = _cached_name(win)
                    entry = (app_idx, wi, app_name, win, wtitle)
                    all_windows.append(entry)
                    if not title_needle or _atspi_title_matches(title_needle, wtitle):
                        matched_windows.append(entry)

            def _win_priority(
                item: tuple[int, int, str, _AtspiWindow, str],
            ) -> tuple[int, int]:
                _, wi_idx, _, w_obj, _ = item
                _, st = _cached_states(w_obj)
                rect = _cached_bounds(w_obj)
                wrole = _cached_role(w_obj).lower()
                is_showing = "showing" in st or "visible" in st
                has_area = bool(
                    rect and rect.get("width", 0) > 0 and rect.get("height", 0) > 0
                )
                score = 0
                if is_showing and ("modal" in st or wrole in _DIALOG_ROLES):
                    score += 12
                if "active" in st:
                    score += 10
                if "showing" in st:
                    score += 4
                if "visible" in st:
                    score += 2
                if has_area:
                    score += 2
                if _cached_child_count(w_obj) > 0:
                    score += 1
                return (score, wi_idx if (is_showing and has_area) else -wi_idx)

            if not matched_windows and all_windows:
                best_win = max(all_windows, key=_win_priority)
                matched_windows = [best_win]
            elif len(matched_windows) > 1:
                matched_windows.sort(key=_win_priority, reverse=True)

            # Dialogs-first policy: when a showing blocking modal/chooser dialog sits over one or more
            # background windows of the same app (even if caller passed the main window's title),
            # list only the blocking dialog's controls so the agent resolves it instead of clicking blocked UI.
            if not query_needle and len(all_windows) > 1:
                active_app_idxs = (
                    {item[0] for item in matched_windows}
                    if matched_windows
                    else {item[0] for item in all_windows}
                )
                same_app_windows = [
                    item for item in all_windows if item[0] in active_app_idxs
                ]
                matched_already_modal = bool(matched_windows) and all(
                    _is_blocking_top_level_modal(item[3]) for item in matched_windows
                )
                if not matched_already_modal and len(same_app_windows) > 1:
                    modal_wins = [
                        item
                        for item in same_app_windows
                        if _is_blocking_top_level_modal(item[3])
                    ]
                    if modal_wins and len(modal_wins) < len(same_app_windows):
                        modal_wins.sort(key=_win_priority, reverse=True)
                        matched_windows = modal_wins
                        modal_blocking = True
                        modal_title = modal_wins[0][4]

            timed_out_app_keys: set[str] = set()
            observed_app_keys: set[str] = set()
            for app_idx, wi, app_name, win, wtitle in matched_windows:
                if time.monotonic() >= deadline:
                    truncated_reasons.add("timeout")
                    break
                cur_app_key = self._app_cooldown_key(app_idx, app_name)
                had_timeout_before = "timeout" in truncated_reasons
                cur_win_bounds = _cached_bounds(win)
                if not picked_app:
                    picked_app = app_name
                    picked_win = wtitle
                    picked_bounds = cur_win_bounds
                found_nested = walk_bfs(
                    win,
                    [app_idx, wi],
                    cur_win_bounds,
                    detect_nested_modal=(not query_needle and not modal_blocking),
                    fallback_modal_title=wtitle,
                )
                if cur_app_key:
                    if (
                        "timeout" in truncated_reasons and not had_timeout_before
                    ) or time.monotonic() >= deadline:
                        timed_out_app_keys.add(cur_app_key)
                    else:
                        observed_app_keys.add(cur_app_key)
                if found_nested or len(nodes) >= limit:
                    break

            for key in timed_out_app_keys:
                self._record_app_timeout(key)
            for key in observed_app_keys - timed_out_app_keys:
                self._record_app_success(key)

            if query_needle and len(nodes) < limit and hidden_query_matches:
                nodes.extend(hidden_query_matches[: limit - len(nodes)])
            elif not query_needle and len(nodes) < limit and low_priority_nodes:
                nodes.extend(low_priority_nodes[: limit - len(nodes)])

            label_candidates: list[tuple[str, float, float, float]] = []
            for rec in nodes:
                if rec.get("role") != "label":
                    continue
                ltext = (
                    str(rec.get("name") or rec.get("text") or "")
                    .strip()
                    .rstrip(":")
                    .strip()
                )
                lb = rec.get("bounds")
                if not ltext or not _has_mapped_bounds(lb):
                    continue
                lcy = float(lb["y"]) + float(lb["height"]) * 0.5
                label_candidates.append(
                    (ltext, float(lb["x"]), float(lb["x"]) + float(lb["width"]), lcy)
                )

            if label_candidates:
                unnamed_input_roles = {
                    "spin button",
                    "slider",
                    "text",
                    "entry",
                    "combo box",
                    "search box",
                    "password text",
                }
                for rec in nodes:
                    if (
                        rec.get("role") not in unnamed_input_roles
                        or str(rec.get("name") or "").strip()
                    ):
                        continue
                    cb = rec.get("bounds")
                    if not _has_mapped_bounds(cb):
                        continue
                    cx = float(cb["x"])
                    cy = float(cb["y"]) + float(cb["height"]) * 0.5
                    row_tol = max(14.0, float(cb["height"]) * 0.65)
                    best_text = ""
                    best_score = 1e9
                    for ltext, lx, lright, lcy in label_candidates:
                        dy = abs(lcy - cy)
                        if dy > row_tol:
                            continue
                        dx = cx - lright if lright <= cx + 8 else (lx - cx) + 200.0
                        if dx < -80.0:
                            continue
                        score = dy * 4.0 + abs(dx)
                        if score < best_score:
                            best_score = score
                            best_text = ltext
                    if best_text:
                        rec["name"] = best_text

            sorted_reasons = sorted(truncated_reasons)
            is_truncated = len(sorted_reasons) > 0
            out = {
                "appName": picked_app or (target_apps[0][2] if target_apps else ""),
                "windowTitle": picked_win,
                "windowBounds": picked_bounds,
                "nodes": nodes,
                "complete": not is_truncated,
                "truncated": is_truncated,
                "nodesObserved": visited,
                "truncatedReasons": sorted_reasons,
                "offscreenSkipped": offscreen_skipped,
                "modalBlocking": modal_blocking,
            }
            if modal_blocking and modal_title:
                out["modalTitle"] = modal_title
            if diff:
                diff_pid = target_pid if target_pid is not None else 0
                diff_win_id = f"{out['appName']}:{picked_win}"
                out["stateDiff"] = self._state_diff.compute_diff(
                    diff_pid, diff_win_id, nodes
                )
            return out
        finally:
            self._lock.release()

    @staticmethod
    def _check_actionability(states: list[str], action: str) -> dict | None:
        if not states:
            return None
        st = set(states)
        if "defunct" in st:
            return {
                "ok": False,
                "stale": True,
                "errorCode": "NODE_DEFUNCT",
                "error": "AT-SPI node is defunct (re-observe required)",
            }
        if action in ("click", "activate", "set_text") and (
            ("enabled" not in st and "sensitive" not in st) or ("disabled" in st)
        ):
            return {
                "ok": False,
                "errorCode": "NODE_DISABLED",
                "error": "Target control is disabled or insensitive",
                "states": states[:12],
            }
        if action in ("click", "focus") and (
            "showing" not in st and "visible" not in st
        ):
            return {
                "ok": False,
                "errorCode": "NODE_HIDDEN",
                "error": "Target control is hidden or not showing",
                "states": states[:12],
            }
        return None

    _LABELLED_BY_ROLES = frozenset(
        {
            "spin button",
            "slider",
            "text",
            "entry",
            "combo box",
            "check box",
            "radio button",
            "toggle button",
            "push button",
            "menu button",
            "menu item",
            "search box",
            "password text",
        }
    )
    _CHILD_LABEL_ROLES = frozenset(
        {
            "push button",
            "toggle button",
            "menu button",
            "check box",
            "radio button",
            "menu item",
            "check menu item",
            "radio menu item",
            "page tab",
        }
    )
    _DESC_FALLBACK_ROLES = frozenset(
        {
            "push button",
            "toggle button",
            "menu button",
            "check box",
            "radio button",
            "spin button",
            "slider",
            "combo box",
        }
    )

    @classmethod
    def _fallback_description_name(cls, role: str, desc: str) -> str:
        if role.lower() not in cls._DESC_FALLBACK_ROLES:
            return ""
        clean = desc.strip()
        if not clean:
            return ""
        first_line = clean.splitlines()[0].strip()
        return first_line if 0 < len(first_line) <= 64 else ""

    def _resolve_node_name(
        self,
        node,
        role: str,
        *,
        include_description: bool = True,
        get_child_count: Callable[[Any], int] | None = None,
        get_child_at: Callable[[Any, int], Any] | None = None,
        get_role: Callable[[Any], str] | None = None,
        get_name: Callable[[Any], str] | None = None,
        get_text: Callable[[Any], str] | None = None,
    ) -> str:
        role_low = role.lower()
        if get_name is not None:
            name = get_name(node)
        else:
            try:
                name = str(node.get_name() or "")
            except _ATSPI_ERRORS:
                name = ""
        if not name.strip() and role_low in self._LABELLED_BY_ROLES:
            name = self._safe_labelled_by_name(
                node, get_name=get_name, get_text=get_text
            )
        if not name.strip() and role_low in self._CHILD_LABEL_ROLES:
            name = self._safe_child_label_name(
                node,
                get_child_count=get_child_count,
                get_child_at=get_child_at,
                get_role=get_role,
                get_name=get_name,
                get_text=get_text,
            )
        if include_description and not name.strip():
            try:
                desc = str(node.get_description() or "")
            except _ATSPI_ERRORS:
                desc = ""
            if desc.strip():
                name = self._fallback_description_name(role_low, desc)
        return name

    def _resolve_live_identity(self, node) -> tuple[str, str]:
        try:
            role = str(node.get_role_name() or "").strip()
        except _ATSPI_ERRORS:
            role = ""
        name = self._resolve_node_name(node, role, include_description=True).strip()
        return role, name

    def act(
        self,
        path: list[int],
        action: str,
        text: str | None = None,
        expected_role: str | None = None,
        expected_name: str | None = None,
        timeout_sec: float = DEFAULT_ACT_TIMEOUT_SEC,
    ) -> dict:
        budget = max(0.05, float(timeout_sec))
        deadline = time.monotonic() + budget
        self._acquire_lock(budget)
        try:
            app_idx: int | None = path[0] if path else None
            resolved_app_name = (
                self._app_idx_names.get(app_idx, "") if app_idx is not None else ""
            )

            def _record_act_timeout() -> None:
                key = self._app_cooldown_key(app_idx, resolved_app_name)
                self._record_app_timeout(key)

            def _record_act_success() -> None:
                key = self._app_cooldown_key(app_idx, resolved_app_name)
                self._record_app_success(key)

            def _check_deadline(stage: str) -> None:
                if time.monotonic() >= deadline:
                    _record_act_timeout()
                    raise TimeoutError(
                        f"AT-SPI2 act timed out during {stage} after {budget:.2f}s"
                    )

            _check_deadline("lock acquisition")

            if app_idx is not None:
                if self._is_app_in_cooldown(f"idx:{app_idx}"):
                    raise TimeoutError(
                        f"AT-SPI2 app at index {app_idx} is in cooldown after repeated timeouts"
                    )
                if resolved_app_name and self._is_app_in_cooldown(
                    self._app_cooldown_key(app_idx, resolved_app_name)
                ):
                    raise TimeoutError(
                        f"AT-SPI2 app '{resolved_app_name}' is in cooldown after repeated timeouts"
                    )

            Atspi = self._lib()
            try:
                node = Atspi.get_desktop(0)
            except _ATSPI_ERRORS as err:
                if self._is_timeout_error(err) or time.monotonic() >= deadline:
                    _record_act_timeout()
                    raise TimeoutError(
                        f"AT-SPI2 act timed out accessing desktop: {err}"
                    ) from err
                raise AtspiBridgeError(
                    f"Failed to access AT-SPI desktop: {err}"
                ) from err
            if node is None:
                raise AtspiBridgeError("AT-SPI desktop unavailable")
            self._clear_cache(Atspi, node)

            for hop_i, idx in enumerate(path):
                _check_deadline("path resolution")
                try:
                    child_count = int(node.get_child_count() or 0)
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        _record_act_timeout()
                        raise TimeoutError(
                            f"AT-SPI2 act timed out during path resolution: {err}"
                        ) from err
                    return {
                        "ok": False,
                        "stale": True,
                        "errorCode": "NODE_VANISHED",
                        "error": f"AT-SPI node vanished during path resolution: {err}",
                    }
                if idx < 0 or idx >= child_count:
                    return {
                        "ok": False,
                        "stale": True,
                        "errorCode": "NODE_PATH_EXPIRED",
                        "error": "AT-SPI node path expired",
                    }
                _check_deadline("path resolution")
                try:
                    node = node.get_child_at_index(idx)
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        _record_act_timeout()
                        raise TimeoutError(
                            f"AT-SPI2 act timed out during path resolution: {err}"
                        ) from err
                    return {
                        "ok": False,
                        "stale": True,
                        "errorCode": "NODE_VANISHED",
                        "error": f"AT-SPI child vanished during path resolution: {err}",
                    }
                if node is None:
                    return {
                        "ok": False,
                        "stale": True,
                        "errorCode": "NODE_VANISHED",
                        "error": "AT-SPI child vanished",
                    }
                if hop_i == 0:
                    self._clear_cache(Atspi, node)
                if hop_i == 0 and self._app_cooldowns and not resolved_app_name:
                    try:
                        resolved_app_name = str(node.get_name() or "")
                    except _ATSPI_ERRORS:
                        resolved_app_name = ""
                    if resolved_app_name and app_idx is not None:
                        self._app_idx_names[app_idx] = resolved_app_name
                        if self._is_app_in_cooldown(
                            self._app_cooldown_key(app_idx, resolved_app_name)
                        ):
                            raise TimeoutError(
                                f"AT-SPI2 app '{resolved_app_name}' is in cooldown after repeated timeouts"
                            )

            _check_deadline("actionability check")
            bounds = self._safe_rect(node, Atspi.CoordType.WINDOW)
            screen_bounds = self._safe_rect(node, Atspi.CoordType.SCREEN)
            live_states = self._safe_states(node)
            gate_err = self._check_actionability(live_states, action)
            if gate_err is not None:
                _record_act_success()
                return {**gate_err, "bounds": bounds, "screenBounds": screen_bounds}

            # Pre-action identity recheck: refuse to act if the element at `path` changed role or label
            # (e.g. a dialog swapped buttons or a list re-sorted between observe and act).
            exp_role = (expected_role or "").strip()
            exp_name = re.sub(r"\s+", " ", (expected_name or "").strip())
            if exp_role or exp_name:
                _check_deadline("identity check")
                live_role, live_name_raw = self._resolve_live_identity(node)
                _check_deadline("identity check")
                live_name = re.sub(r"\s+", " ", live_name_raw)
                if exp_role and (
                    not live_role or live_role.lower() != exp_role.lower()
                ):
                    _record_act_success()
                    return {
                        "ok": False,
                        "stale": True,
                        "errorCode": "ELEMENT_MISMATCH",
                        "error": (
                            f"AT-SPI node role changed (expected '{exp_role}', got '{live_role}'); "
                            "re-observe required."
                        ),
                        "expectedRole": exp_role,
                        "actualRole": live_role,
                        "bounds": bounds,
                        "screenBounds": screen_bounds,
                    }
                check_name_roles = {
                    "push button",
                    "toggle button",
                    "menu button",
                    "menu item",
                    "check menu item",
                    "radio menu item",
                    "check box",
                    "radio button",
                    "page tab",
                    "list item",
                    "tree item",
                    "link",
                    "combo box",
                    "spin button",
                    "slider",
                    "text",
                    "entry",
                    "search box",
                    "document text",
                    "table cell",
                    "password text",
                }
                if (
                    exp_name
                    and live_role.lower() in check_name_roles
                    and live_name.lower() != exp_name.lower()
                ):
                    _record_act_success()
                    return {
                        "ok": False,
                        "stale": True,
                        "errorCode": "ELEMENT_MISMATCH",
                        "error": (
                            f"AT-SPI node name changed (expected '{exp_name}', got '{live_name}'); "
                            "re-observe required."
                        ),
                        "expectedName": exp_name,
                        "actualName": live_name,
                        "bounds": bounds,
                        "screenBounds": screen_bounds,
                    }

            if action == "focus":
                _check_deadline("focus")
                try:
                    comp = node.get_component_iface()
                    if comp is not None and Atspi.Component.grab_focus(comp):
                        _record_act_success()
                        return {
                            "ok": True,
                            "method": "atspi_grab_focus",
                            "bounds": bounds,
                            "screenBounds": screen_bounds,
                        }
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        _record_act_timeout()
                        raise TimeoutError(
                            f"AT-SPI2 act timed out during focus: {err}"
                        ) from err
                _record_act_success()
                return {
                    "ok": False,
                    "fallbackNeeded": True,
                    "bounds": bounds,
                    "screenBounds": screen_bounds,
                }

            if action == "set_text":
                val = "" if text is None else str(text)

                def _try_set_node(target_node) -> dict | None:
                    _check_deadline("set_text")
                    try:
                        num = float(val.strip())
                    except ValueError:
                        num = None
                    if num is not None and math.isfinite(num):
                        try:
                            vi = target_node.get_value_iface()
                            if vi is not None and Atspi.Value.set_current_value(
                                vi, num
                            ):
                                return {
                                    "ok": True,
                                    "method": "atspi_value",
                                    "actionName": "set_current_value",
                                    "value": num,
                                    "bounds": bounds,
                                    "screenBounds": screen_bounds,
                                }
                        except _ATSPI_ERRORS as err:
                            if (
                                self._is_timeout_error(err)
                                or time.monotonic() >= deadline
                            ):
                                _record_act_timeout()
                                raise TimeoutError(
                                    f"AT-SPI2 act timed out during set_text value: {err}"
                                ) from err
                    _check_deadline("set_text")
                    try:
                        before_val = self._safe_text(target_node)
                        node_role_l = str(target_node.get_role_name() or "").lower()
                        is_pw = "password" in node_role_l
                        et = target_node.get_editable_text_iface()
                        if et is not None and Atspi.EditableText.set_text_contents(
                            et, val
                        ):
                            after_val = self._safe_text(target_node)
                            type_verification = verify_typed_text(
                                before_val,
                                after_val,
                                val,
                                is_password=is_pw,
                                cleared=True,
                            )
                            return {
                                "ok": True,
                                "method": "atspi_editable_text",
                                "actionName": "set_text_contents",
                                "bounds": bounds,
                                "screenBounds": screen_bounds,
                                "typeVerification": type_verification,
                            }
                    except _ATSPI_ERRORS as err:
                        if self._is_timeout_error(err) or time.monotonic() >= deadline:
                            _record_act_timeout()
                            raise TimeoutError(
                                f"AT-SPI2 act timed out during set_text: {err}"
                            ) from err
                    return None

                direct_res = _try_set_node(node)
                if direct_res is not None:
                    _record_act_success()
                    return direct_res

                _check_deadline("set_text child probe")
                try:
                    c_cnt = min(int(node.get_child_count() or 0), 6)
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        _record_act_timeout()
                        raise TimeoutError(
                            f"AT-SPI2 act timed out during set_text child probe: {err}"
                        ) from err
                    c_cnt = 0
                for ci in range(c_cnt):
                    _check_deadline("set_text child probe")
                    try:
                        child = node.get_child_at_index(ci)
                    except _ATSPI_ERRORS as err:
                        if self._is_timeout_error(err) or time.monotonic() >= deadline:
                            _record_act_timeout()
                            raise TimeoutError(
                                f"AT-SPI2 act timed out during set_text child probe: {err}"
                            ) from err
                        child = None
                    if child is None:
                        continue
                    child_res = _try_set_node(child)
                    if child_res is not None:
                        _record_act_success()
                        return child_res

                _record_act_success()
                return {
                    "ok": False,
                    "fallbackNeeded": True,
                    "bounds": bounds,
                    "screenBounds": screen_bounds,
                }

            available_actions: list[str] = []
            _check_deadline("action dispatch")
            try:
                ai = node.get_action_iface()
            except _ATSPI_ERRORS as err:
                if self._is_timeout_error(err) or time.monotonic() >= deadline:
                    _record_act_timeout()
                    raise TimeoutError(
                        f"AT-SPI2 act timed out resolving action interface: {err}"
                    ) from err
                ai = None
            if ai is not None:
                try:
                    n_act = int(Atspi.Action.get_n_actions(ai) or 0)
                except _ATSPI_ERRORS as err:
                    if self._is_timeout_error(err) or time.monotonic() >= deadline:
                        _record_act_timeout()
                        raise TimeoutError(
                            f"AT-SPI2 act timed out reading action count: {err}"
                        ) from err
                    n_act = 0
                if n_act > 0:
                    chosen: int | None = None
                    chosen_name = ""
                    for idx in range(n_act):
                        _check_deadline("action dispatch")
                        try:
                            nm = str(Atspi.Action.get_action_name(ai, idx) or "")
                        except _ATSPI_ERRORS as err:
                            if (
                                self._is_timeout_error(err)
                                or time.monotonic() >= deadline
                            ):
                                _record_act_timeout()
                                raise TimeoutError(
                                    f"AT-SPI2 act timed out reading action name: {err}"
                                ) from err
                            continue
                        available_actions.append(nm)
                        low = nm.lower()
                        if any(
                            k in low
                            for k in (
                                "scroll",
                                "copy",
                                "cut",
                                "paste",
                                "delete",
                                "zoom",
                                "popup",
                                "menu",
                            )
                        ):
                            continue
                        if any(
                            k in low
                            for k in (
                                "click",
                                "activate",
                                "press",
                                "toggle",
                                "open",
                                "push",
                            )
                        ):
                            chosen = idx
                            chosen_name = nm
                            break
                    if chosen is not None:
                        _check_deadline("action dispatch")
                        try:
                            if Atspi.Action.do_action(ai, chosen):
                                _record_act_success()
                                return {
                                    "ok": True,
                                    "method": "atspi_do_action",
                                    "actionName": chosen_name,
                                    "bounds": bounds,
                                    "screenBounds": screen_bounds,
                                }
                        except _ATSPI_ERRORS as err:
                            if (
                                self._is_timeout_error(err)
                                or time.monotonic() >= deadline
                            ):
                                _record_act_timeout()
                                raise TimeoutError(
                                    f"AT-SPI2 act timed out executing action: {err}"
                                ) from err

            _check_deadline("selection fallback")
            try:
                parent = node.get_parent()
                if parent is not None and len(path) >= 1:
                    sel = parent.get_selection_iface()
                    if sel is not None and Atspi.Selection.select_child(
                        sel, int(path[-1])
                    ):
                        _record_act_success()
                        return {
                            "ok": True,
                            "method": "atspi_selection",
                            "actionName": "select_child",
                            "bounds": bounds,
                            "screenBounds": screen_bounds,
                        }
            except _ATSPI_ERRORS as err:
                if self._is_timeout_error(err) or time.monotonic() >= deadline:
                    _record_act_timeout()
                    raise TimeoutError(
                        f"AT-SPI2 act timed out during selection fallback: {err}"
                    ) from err

            _check_deadline("focus fallback")
            try:
                role = str(node.get_role_name() or "").lower()
                if role in (
                    "text",
                    "entry",
                    "search box",
                    "document text",
                    "terminal",
                    "spin button",
                    "combo box",
                ):
                    comp = node.get_component_iface()
                    if comp is not None and Atspi.Component.grab_focus(comp):
                        _record_act_success()
                        return {
                            "ok": True,
                            "method": "atspi_grab_focus",
                            "actionName": "focus",
                            "bounds": bounds,
                            "screenBounds": screen_bounds,
                        }
            except _ATSPI_ERRORS as err:
                if self._is_timeout_error(err) or time.monotonic() >= deadline:
                    _record_act_timeout()
                    raise TimeoutError(
                        f"AT-SPI2 act timed out during focus fallback: {err}"
                    ) from err

            _record_act_success()
            return {
                "ok": False,
                "fallbackNeeded": True,
                "availableActions": available_actions,
                "error": (
                    f"Node has no click/activate AT-SPI action (available: {', '.join(available_actions)})"
                    if available_actions
                    else "Node exposes no click/activate AT-SPI action"
                ),
                "bounds": bounds,
                "screenBounds": screen_bounds,
            }
        finally:
            self._lock.release()


# ── Tier-2 Execution Acceleration Primitives (Phase 2.4) ──────────────────────
# 1. Visible-row viewport culling for large scrollable tables/lists (<20ms on 5K+ rows).
# 2. Incremental AppStateDiff keyed by (pid, window_id) with rounded coordinates + vanished_refs.
# 3. 3-state TypeVerification ("landed" | "failed" | "unverifiable").


def cull_scrollable_rows(
    rows: list[dict[str, Any]],
    viewport_top: float,
    viewport_bottom: float,
    *,
    margin_px: float = 40.0,
    max_visible: int = 200,
    assume_sorted: bool = False,
) -> tuple[list[dict[str, Any]], int]:
    """Culls offscreen rows inside a scrollable container to the visible viewport band.

    Uses O(log N) binary search when ``assume_sorted=True`` and an exact linear viewport
    clip pass otherwise (never silently dropping visible rows on sticky-header, grid, or
    unsorted tables while keeping 5,000+ rows well under 20ms).

    Returns ``(visible_rows, culled_count)``.
    """
    total = len(rows)
    if total == 0:
        return ([], 0)
    lo_y = viewport_top - max(0.0, margin_px)
    hi_y = viewport_bottom + max(0.0, margin_px)
    cap = max(1, max_visible)

    def _row_y_range(row: dict[str, Any]) -> tuple[float, float] | None:
        raw_y = row.get("y")
        if raw_y is None:
            raw_y = row.get("top")
        if not isinstance(raw_y, (int, float)):
            return None
        raw_h = row.get("height", row.get("h", 0.0))
        h = float(raw_h) if isinstance(raw_h, (int, float)) and raw_h > 0 else 0.0
        y = float(raw_y)
        return (y, y + h)

    visible: list[dict[str, Any]] = []
    if assume_sorted and total >= 32:
        # Binary search for first row whose bottom >= lo_y
        left, right = 0, total
        while left < right:
            mid = (left + right) // 2
            yr = _row_y_range(rows[mid])
            if yr is not None and yr[1] < lo_y:
                left = mid + 1
            else:
                right = mid
        idx = left
        while idx < total and len(visible) < cap:
            row = rows[idx]
            yr = _row_y_range(row)
            if yr is None:
                visible.append(row)
            elif yr[0] > hi_y:
                break
            elif yr[1] >= lo_y:
                visible.append(row)
            idx += 1
        return (visible, total - len(visible))

    for row in rows:
        yr = _row_y_range(row)
        if yr is None or (yr[1] >= lo_y and yr[0] <= hi_y):
            visible.append(row)
            if len(visible) >= cap:
                break
    return (visible, total - len(visible))


def _round_coord(val: Any) -> int:
    if isinstance(val, (int, float)) and math.isfinite(val):
        return round(float(val) / 2.0) * 2
    return 0


def _node_diff_signature(node: dict[str, Any]) -> tuple[Any, ...]:
    states = node.get("states")
    norm_states = (
        tuple(sorted(str(s) for s in states)) if isinstance(states, list) else ()
    )
    return (
        str(node.get("role", "")),
        str(node.get("name", "")),
        str(node.get("value", "")),
        bool(node.get("checked", False)),
        bool(node.get("selected", False)),
        bool(node.get("disabled", False)),
        _round_coord(node.get("x", node.get("left", 0))),
        _round_coord(node.get("y", node.get("top", 0))),
        _round_coord(node.get("width", node.get("w", 0))),
        _round_coord(node.get("height", node.get("h", 0))),
        norm_states,
    )


class AppStateDiffTracker:
    """Computes incremental AX diffs keyed by ``(pid, window_id)`` with rounded coordinates."""

    def __init__(self, *, max_windows: int = 64) -> None:
        self._max_windows = max(4, max_windows)
        self._prev_by_window: dict[tuple[int, str], dict[str, tuple[Any, ...]]] = {}

    def compute_diff(
        self,
        pid: int,
        window_id: str,
        nodes: list[dict[str, Any]],
    ) -> dict[str, Any]:
        key = (int(pid), str(window_id))
        prev = self._prev_by_window.get(key)
        curr_sigs: dict[str, tuple[Any, ...]] = {}
        curr_nodes_by_ref: dict[str, dict[str, Any]] = {}
        for idx, node in enumerate(nodes):
            ref = str(node.get("ref") or f"n{idx}")
            curr_sigs[ref] = _node_diff_signature(node)
            curr_nodes_by_ref[ref] = node

        if (
            len(self._prev_by_window) >= self._max_windows
            and key not in self._prev_by_window
        ):
            oldest_key = next(iter(self._prev_by_window))
            self._prev_by_window.pop(oldest_key, None)
        self._prev_by_window[key] = curr_sigs

        if prev is None:
            return {
                "full": True,
                "pid": int(pid),
                "windowId": str(window_id),
                "added": list(nodes),
                "changed": [],
                "vanished_refs": [],
                "unchanged_count": 0,
            }

        added: list[dict[str, Any]] = []
        changed: list[dict[str, Any]] = []
        unchanged_count = 0
        for ref, sig in curr_sigs.items():
            prev_sig = prev.get(ref)
            if prev_sig is None:
                added.append(curr_nodes_by_ref[ref])
            elif prev_sig != sig:
                changed.append(curr_nodes_by_ref[ref])
            else:
                unchanged_count += 1

        vanished_refs = [ref for ref in prev if ref not in curr_sigs]
        return {
            "full": False,
            "pid": int(pid),
            "windowId": str(window_id),
            "added": added,
            "changed": changed,
            "vanished_refs": vanished_refs,
            "unchanged_count": unchanged_count,
        }

    def invalidate(self, pid: int, window_id: str | None = None) -> None:
        if window_id is None:
            for k in [k for k in self._prev_by_window if k[0] == int(pid)]:
                self._prev_by_window.pop(k, None)
        else:
            self._prev_by_window.pop((int(pid), str(window_id)), None)


def verify_typed_text(
    before_value: str | None,
    after_value: str | None,
    expected_text: str,
    *,
    readable: bool = True,
    is_password: bool = False,
    cleared: bool = False,
) -> dict[str, Any]:
    """3-state TypeVerification (``landed | failed | unverifiable``) for GUI typing."""
    if is_password or not readable or after_value is None:
        return {
            "status": "unverifiable",
            "reason": "password_field_masked"
            if is_password
            else "target_value_unreadable",
            "expectedText": expected_text,
        }
    expected = expected_text or ""
    if not expected:
        return {
            "status": "landed",
            "reason": "empty_noop",
            "expectedText": expected,
        }
    before_str = before_value or ""
    if after_value == before_str and not cleared:
        return {
            "status": "failed",
            "reason": "value_unchanged",
            "beforeValue": before_str,
            "afterValue": after_value,
            "expectedText": expected,
        }
    if after_value == expected or (
        expected in after_value and after_value != before_str
    ):
        return {
            "status": "landed",
            "reason": "value_confirmed",
            "beforeValue": before_str,
            "afterValue": after_value,
            "expectedText": expected,
        }
    return {
        "status": "failed",
        "reason": "value_unchanged" if after_value == before_str else "value_mismatch",
        "beforeValue": before_str,
        "afterValue": after_value,
        "expectedText": expected,
    }
