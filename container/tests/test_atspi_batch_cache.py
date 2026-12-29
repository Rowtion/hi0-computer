"""Unit tests and synthetic RPC benchmark for AT-SPI2 batch caching and query deferral."""

from __future__ import annotations

import sys
import time
import types
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from hi0_guest.atspi_bridge import AtspiBridge


class _FakeState:
    def __init__(self, nick: str) -> None:
        self.value_nick = nick


class _FakeStateSet:
    def __init__(self, states: list[str]) -> None:
        self._states = [_FakeState(s) for s in states]

    def get_states(self) -> list[_FakeState]:
        return self._states


class _FakeExt:
    def __init__(self, x: int, y: int, w: int, h: int) -> None:
        self.x, self.y, self.width, self.height = x, y, w, h


class _FakeCacheFlags:
    NONE = 0
    PARENT = 1 << 0
    CHILDREN = 1 << 1
    NAME = 1 << 2
    DESCRIPTION = 1 << 3
    STATES = 1 << 4
    ROLE = 1 << 5
    INTERFACES = 1 << 6
    DEFAULT = PARENT | CHILDREN | NAME | DESCRIPTION | STATES | ROLE | INTERFACES


class _SimulatedAppCache:
    """Models libatspi's per-application batch cache and D-Bus RPC counter."""

    def __init__(self, rpc_counts: dict[str, int]) -> None:
        self.rpc_counts = rpc_counts
        self.cache_mask: int = 0
        self.set_mask_calls: list[int] = []
        self.clear_cache_calls: int = 0
        self._cache_populated: bool = False
        self._snapshot: dict[int, dict[str, Any]] = {}

    def bump(self, op: str) -> None:
        self.rpc_counts[op] = self.rpc_counts.get(op, 0) + 1
        self.rpc_counts["__total__"] = self.rpc_counts.get("__total__", 0) + 1

    def set_mask(self, mask: int) -> None:
        self.cache_mask = int(mask)
        self.set_mask_calls.append(int(mask))

    def clear(self) -> None:
        self.clear_cache_calls += 1
        self._cache_populated = False
        self._snapshot.clear()

    def ensure_cached_prop(
        self, node: _BatchAcc, flag: int, prop: str, live_val: Any
    ) -> Any:
        if self.cache_mask & flag:
            if not self._cache_populated:
                # Single org.a11y.atspi.Cache.GetItems batch round-trip for the app
                self.bump("Cache.GetItems")
                self._cache_populated = True
            node_snap = self._snapshot.setdefault(id(node), {})
            if prop not in node_snap:
                node_snap[prop] = live_val
            return node_snap[prop]
        self.bump(f"dbus:{prop}")
        return live_val


class _BatchAcc:
    """Accessible node double supporting simulated libatspi batch caching and RPC counting."""

    def __init__(
        self,
        role: str,
        name: str,
        *,
        app_cache: _SimulatedAppCache,
        states: list[str] | None = None,
        bounds: tuple[int, int, int, int] | None = (0, 0, 800, 600),
        children: list[_BatchAcc] | None = None,
        actions: list[str] | None = None,
        text: str = "",
        description: str = "",
        value: tuple[float, float, float] | None = None,
        interfaces: list[str] | None = None,
        relations: list[Any] | None = None,
        pid: int = 1234,
    ) -> None:
        self._role = role
        self._name = name
        self._cache = app_cache
        self._states = (
            list(states)
            if states is not None
            else ["showing", "visible", "enabled", "sensitive"]
        )
        self._bounds = bounds
        self._children = list(children or [])
        self._actions = list(actions or [])
        self._text = text
        self._description = description
        self._value = value
        self._interfaces = list(interfaces) if interfaces is not None else None
        self._relations = list(relations or [])
        self._pid = pid
        self.direct_calls: dict[str, int] = {}

    def _record_direct(self, name: str) -> None:
        self.direct_calls[name] = self.direct_calls.get(name, 0) + 1
        self._cache.bump(f"dbus:{name}")

    def get_interfaces(self) -> list[str]:
        if self._interfaces is None:
            raise AttributeError("get_interfaces unavailable")
        return list(
            self._cache.ensure_cached_prop(
                self, _FakeCacheFlags.INTERFACES, "interfaces", list(self._interfaces)
            )
        )

    def get_role_name(self) -> str:
        return str(
            self._cache.ensure_cached_prop(
                self, _FakeCacheFlags.ROLE, "role", self._role
            )
        )

    def get_name(self) -> str:
        return str(
            self._cache.ensure_cached_prop(
                self, _FakeCacheFlags.NAME, "name", self._name
            )
        )

    def get_description(self) -> str:
        return str(
            self._cache.ensure_cached_prop(
                self, _FakeCacheFlags.DESCRIPTION, "description", self._description
            )
        )

    def get_state_set(self) -> _FakeStateSet:
        st = self._cache.ensure_cached_prop(
            self, _FakeCacheFlags.STATES, "states", list(self._states)
        )
        return _FakeStateSet(st)

    def get_child_count(self) -> int:
        children = self._cache.ensure_cached_prop(
            self, _FakeCacheFlags.CHILDREN, "children", list(self._children)
        )
        return len(children)

    def get_child_at_index(self, idx: int) -> _BatchAcc:
        children = self._cache.ensure_cached_prop(
            self, _FakeCacheFlags.CHILDREN, "children", list(self._children)
        )
        return children[idx]

    def get_component_iface(self) -> tuple[int, int, int, int] | None:
        self._record_direct("get_component_iface")
        return self._bounds

    def get_text_iface(self) -> str | None:
        self._record_direct("get_text_iface")
        return self._text if self._text else None

    def get_action_iface(self) -> list[str] | None:
        self._record_direct("get_action_iface")
        return self._actions if self._actions else None

    def get_value_iface(self) -> tuple[float, float, float] | None:
        self._record_direct("get_value_iface")
        return self._value

    def get_relation_set(self) -> list[Any]:
        self._record_direct("get_relation_set")
        return self._relations

    def get_process_id(self) -> int:
        self._record_direct("get_process_id")
        return self._pid


def _make_batch_atspi(desktop: _BatchAcc) -> Any:
    class FakeAtspi:
        Cache = _FakeCacheFlags

        class CoordType:
            WINDOW = 1
            SCREEN = 0

        class RelationType:
            LABELLED_BY = 1

        class Accessible:
            @staticmethod
            def set_cache_mask(acc: _BatchAcc, mask: int) -> None:
                acc._cache.set_mask(mask)

            @staticmethod
            def clear_cache(acc: _BatchAcc) -> None:
                acc._cache.clear()

        class Component:
            @staticmethod
            def get_extents(comp: tuple[int, int, int, int], _ct: int) -> _FakeExt:
                return _FakeExt(*comp)

        class Text:
            @staticmethod
            def get_character_count(ti: str) -> int:
                return len(ti)

            @staticmethod
            def get_text(ti: str, start: int, end: int) -> str:
                return ti[start:end]

        class Action:
            @staticmethod
            def get_n_actions(ai: list[str]) -> int:
                return len(ai)

            @staticmethod
            def get_action_name(ai: list[str], i: int) -> str:
                return ai[i]

        class Value:
            @staticmethod
            def get_current_value(vi: tuple[float, float, float]) -> float:
                return vi[0]

            @staticmethod
            def get_minimum_value(vi: tuple[float, float, float]) -> float:
                return vi[1]

            @staticmethod
            def get_maximum_value(vi: tuple[float, float, float]) -> float:
                return vi[2]

        @staticmethod
        def set_timeout(_call_ms: int, _startup_ms: int) -> None:
            pass

        @staticmethod
        def get_desktop(_idx: int) -> _BatchAcc:
            return desktop

    return FakeAtspi


class AtspiBatchCacheTests(unittest.TestCase):
    def test_lib_configures_desktop_batch_cache_mask(self) -> None:
        rpc_counts: dict[str, int] = {}
        desktop_cache = _SimulatedAppCache(rpc_counts)
        desktop = _BatchAcc(
            "desktop frame", "main", app_cache=desktop_cache, interfaces=["Accessible"]
        )
        fake_atspi = _make_batch_atspi(desktop)

        fake_gi = types.ModuleType("gi")
        fake_gi.require_version = lambda _ns, _ver: None  # type: ignore[attr-defined]
        fake_gi_repo = types.ModuleType("gi.repository")
        fake_gi_repo.Atspi = fake_atspi  # type: ignore[attr-defined]

        bridge = AtspiBridge()
        with mock.patch.dict(
            sys.modules, {"gi": fake_gi, "gi.repository": fake_gi_repo}
        ):
            mod = bridge._lib()

        self.assertIs(mod, fake_atspi)
        self.assertEqual(desktop_cache.cache_mask, _FakeCacheFlags.DEFAULT)
        self.assertGreaterEqual(len(desktop_cache.set_mask_calls), 1)

    def test_observe_and_list_apps_enable_cache_and_clear_between_calls(self) -> None:
        rpc_counts: dict[str, int] = {}
        desktop_cache = _SimulatedAppCache(rpc_counts)
        app_cache = _SimulatedAppCache(rpc_counts)

        btn = _BatchAcc(
            "push button",
            "Save Draft",
            app_cache=app_cache,
            bounds=(20, 20, 100, 30),
            actions=["click"],
            interfaces=["Accessible", "Component", "Action"],
        )
        win = _BatchAcc(
            "frame",
            "Writer",
            app_cache=app_cache,
            states=["showing", "visible", "active", "enabled"],
            bounds=(0, 0, 800, 600),
            children=[btn],
            interfaces=["Accessible", "Component"],
        )
        app = _BatchAcc(
            "application",
            "libreoffice-writer",
            app_cache=app_cache,
            children=[win],
            interfaces=["Accessible", "Application"],
            pid=4242,
        )
        desktop = _BatchAcc(
            "desktop frame",
            "main",
            app_cache=desktop_cache,
            children=[app],
            interfaces=["Accessible"],
        )

        bridge = AtspiBridge()
        bridge._atspi = _make_batch_atspi(desktop)

        # list_apps configures and clears cache on desktop + app
        apps = bridge.list_apps()
        self.assertEqual(len(apps), 1)
        self.assertEqual(apps[0]["name"], "libreoffice-writer")
        self.assertEqual(desktop_cache.cache_mask, _FakeCacheFlags.DEFAULT)
        self.assertEqual(app_cache.cache_mask, _FakeCacheFlags.DEFAULT)
        self.assertEqual(desktop_cache.clear_cache_calls, 1)
        self.assertEqual(app_cache.clear_cache_calls, 1)

        # First observe sees initial label
        obs1 = bridge.observe(app_filter="libreoffice")
        self.assertIn("Save Draft", [n["name"] for n in obs1["nodes"]])
        self.assertEqual(desktop_cache.clear_cache_calls, 2)
        self.assertEqual(app_cache.clear_cache_calls, 2)

        # Mutate live UI state; second observe MUST call clear_cache() and return fresh text
        btn._name = "Saved!"
        obs2 = bridge.observe(app_filter="libreoffice")
        names2 = [n["name"] for n in obs2["nodes"]]
        self.assertIn("Saved!", names2)
        self.assertNotIn("Save Draft", names2)
        self.assertEqual(desktop_cache.clear_cache_calls, 3)
        self.assertEqual(app_cache.clear_cache_calls, 3)

    def test_interface_gating_skips_absent_text_action_component_value_rpcs(
        self,
    ) -> None:
        rpc_counts: dict[str, int] = {}
        desktop_cache = _SimulatedAppCache(rpc_counts)
        app_cache = _SimulatedAppCache(rpc_counts)

        # Button with Action + Component only (no Text, no Value)
        btn = _BatchAcc(
            "push button",
            "Apply",
            app_cache=app_cache,
            bounds=(20, 20, 90, 28),
            actions=["click"],
            interfaces=["Accessible", "Component", "Action"],
        )
        # Entry with Component + Text only (no Action, no Value)
        entry = _BatchAcc(
            "entry",
            "Filename",
            app_cache=app_cache,
            states=["showing", "visible", "enabled", "editable", "focusable"],
            bounds=(20, 60, 240, 28),
            text="report.odt",
            interfaces=["Accessible", "Component", "Text"],
        )
        # Spin button with Component + Value only (no Text, no Action)
        spin = _BatchAcc(
            "spin button",
            "Copies",
            app_cache=app_cache,
            states=["showing", "visible", "enabled", "focusable"],
            bounds=(20, 100, 120, 28),
            value=(3.0, 1.0, 99.0),
            interfaces=["Accessible", "Component", "Value"],
        )
        # Label with Text only (no Component, no Action, no Value)
        no_comp_label = _BatchAcc(
            "label",
            "Status Ready",
            app_cache=app_cache,
            text="Status Ready",
            interfaces=["Accessible", "Text"],
        )
        # Slider omitting Value interface should skip get_value_iface
        valueless_slider = _BatchAcc(
            "slider",
            "Zoom",
            app_cache=app_cache,
            bounds=(20, 140, 150, 24),
            value=(50.0, 0.0, 100.0),
            interfaces=["Accessible", "Component"],
        )
        win = _BatchAcc(
            "frame",
            "Print",
            app_cache=app_cache,
            states=["showing", "visible", "active", "enabled"],
            bounds=(0, 0, 800, 600),
            children=[btn, entry, spin, no_comp_label, valueless_slider],
            interfaces=["Accessible", "Component"],
        )
        app = _BatchAcc(
            "application",
            "gtk-app",
            app_cache=app_cache,
            children=[win],
            interfaces=["Accessible", "Application"],
        )
        desktop = _BatchAcc(
            "desktop frame",
            "main",
            app_cache=desktop_cache,
            children=[app],
            interfaces=["Accessible"],
        )

        bridge = AtspiBridge()
        bridge._atspi = _make_batch_atspi(desktop)

        obs = bridge.observe(app_filter="gtk-app", max_nodes=40)
        by_name = {n["name"]: n for n in obs["nodes"]}

        self.assertEqual(by_name["Apply"]["actions"], ["click"])
        self.assertEqual(by_name["Filename"]["text"], "report.odt")
        self.assertEqual(by_name["Copies"]["value"], 3.0)
        self.assertEqual(by_name["Status Ready"]["bounds"], None)
        self.assertNotIn("value", by_name["Zoom"])

        # Regression assertions: absent interfaces MUST incur 0 D-Bus interface calls
        self.assertEqual(btn.direct_calls.get("get_text_iface", 0), 0)
        self.assertEqual(btn.direct_calls.get("get_value_iface", 0), 0)
        self.assertEqual(entry.direct_calls.get("get_action_iface", 0), 0)
        self.assertEqual(entry.direct_calls.get("get_value_iface", 0), 0)
        self.assertEqual(spin.direct_calls.get("get_text_iface", 0), 0)
        self.assertEqual(spin.direct_calls.get("get_action_iface", 0), 0)
        self.assertEqual(no_comp_label.direct_calls.get("get_component_iface", 0), 0)
        self.assertEqual(no_comp_label.direct_calls.get("get_action_iface", 0), 0)
        self.assertEqual(valueless_slider.direct_calls.get("get_value_iface", 0), 0)
        self.assertEqual(valueless_slider.direct_calls.get("get_text_iface", 0), 0)

    def test_deferral_skips_labelled_by_and_child_label_for_filtered_nodes(
        self,
    ) -> None:
        rpc_counts: dict[str, int] = {}
        desktop_cache = _SimulatedAppCache(rpc_counts)
        app_cache = _SimulatedAppCache(rpc_counts)

        # Hidden unnamed button -> skipped by visibility filter
        hidden_child_lbl = _BatchAcc(
            "label", "Hidden Child", app_cache=app_cache, interfaces=["Accessible"]
        )
        hidden_btn = _BatchAcc(
            "push button",
            "",
            app_cache=app_cache,
            states=["enabled"],
            bounds=(10, 10, 80, 24),
            children=[hidden_child_lbl],
            interfaces=["Accessible", "Component", "Action"],
            actions=["click"],
        )
        # Offscreen unnamed button -> skipped by viewport filter
        offscreen_child_lbl = _BatchAcc(
            "label", "Offscreen Child", app_cache=app_cache, interfaces=["Accessible"]
        )
        offscreen_btn = _BatchAcc(
            "push button",
            "",
            app_cache=app_cache,
            bounds=(10, 1400, 80, 24),
            children=[offscreen_child_lbl],
            interfaces=["Accessible", "Component", "Action"],
            actions=["click"],
        )
        # Pure layout panel at depth > 2 -> skipped by layout filter
        deep_panel = _BatchAcc(
            "panel",
            "",
            app_cache=app_cache,
            bounds=(0, 0, 800, 600),
            interfaces=["Accessible", "Component"],
        )
        visible_btn = _BatchAcc(
            "push button",
            "OK",
            app_cache=app_cache,
            bounds=(20, 20, 80, 24),
            actions=["click"],
            interfaces=["Accessible", "Component", "Action"],
        )
        container = _BatchAcc(
            "panel",
            "Main",
            app_cache=app_cache,
            bounds=(0, 0, 800, 600),
            children=[hidden_btn, offscreen_btn, deep_panel, visible_btn],
            interfaces=["Accessible", "Component"],
        )
        win = _BatchAcc(
            "frame",
            "Dialog",
            app_cache=app_cache,
            states=["showing", "visible", "active", "enabled"],
            bounds=(0, 0, 800, 600),
            children=[container],
            interfaces=["Accessible", "Component"],
        )
        app = _BatchAcc(
            "application",
            "test-app",
            app_cache=app_cache,
            children=[win],
            interfaces=["Accessible", "Application"],
        )
        desktop = _BatchAcc(
            "desktop frame",
            "main",
            app_cache=desktop_cache,
            children=[app],
            interfaces=["Accessible"],
        )

        bridge = AtspiBridge()
        bridge._atspi = _make_batch_atspi(desktop)

        with (
            mock.patch.object(
                bridge, "_safe_labelled_by_name", wraps=bridge._safe_labelled_by_name
            ) as spy_labelled,
            mock.patch.object(
                bridge, "_safe_child_label_name", wraps=bridge._safe_child_label_name
            ) as spy_child_lbl,
        ):
            obs = bridge.observe(app_filter="test-app")

        self.assertIn("OK", [n["name"] for n in obs["nodes"]])
        self.assertEqual(spy_labelled.call_count, 0)
        self.assertEqual(spy_child_lbl.call_count, 0)
        self.assertEqual(hidden_btn.direct_calls.get("get_relation_set", 0), 0)
        self.assertEqual(offscreen_btn.direct_calls.get("get_relation_set", 0), 0)
        self.assertEqual(deep_panel.direct_calls.get("get_relation_set", 0), 0)

    def test_fallback_without_cache_or_interfaces_restricts_text_to_text_bearing_roles(
        self,
    ) -> None:
        calls: dict[str, int] = {}

        class LegacyAcc:
            def __init__(
                self,
                role: str,
                name: str,
                *,
                children: list[LegacyAcc] | None = None,
                text: str = "",
                bounds: tuple[int, int, int, int] = (0, 0, 400, 300),
            ) -> None:
                self._role = role
                self._name = name
                self._children = children or []
                self._text = text
                self._bounds = bounds

            def get_role_name(self) -> str:
                return self._role

            def get_name(self) -> str:
                return self._name

            def get_description(self) -> str:
                return ""

            def get_state_set(self) -> _FakeStateSet:
                return _FakeStateSet(["showing", "visible", "enabled"])

            def get_child_count(self) -> int:
                return len(self._children)

            def get_child_at_index(self, idx: int) -> LegacyAcc:
                return self._children[idx]

            def get_component_iface(self) -> tuple[int, int, int, int]:
                return self._bounds

            def get_text_iface(self) -> str | None:
                calls[self._role] = calls.get(self._role, 0) + 1
                return self._text if self._text else None

            def get_action_iface(self) -> None:
                return None

            def get_value_iface(self) -> None:
                return None

            def get_relation_set(self) -> list[Any]:
                return []

        scrollbar = LegacyAcc("scroll bar", "VScroll", bounds=(380, 0, 16, 300))
        entry = LegacyAcc("entry", "Search", text="hello", bounds=(10, 10, 200, 28))
        win = LegacyAcc("frame", "Legacy", children=[scrollbar, entry])
        app = LegacyAcc("application", "legacy-app", children=[win])
        desktop = LegacyAcc("desktop frame", "main", children=[app])

        class LegacyAtspi:
            class CoordType:
                WINDOW = 1
                SCREEN = 0

            class Component:
                @staticmethod
                def get_extents(comp: tuple[int, int, int, int], _ct: int) -> _FakeExt:
                    return _FakeExt(*comp)

            class Text:
                @staticmethod
                def get_character_count(ti: str) -> int:
                    return len(ti)

                @staticmethod
                def get_text(ti: str, start: int, end: int) -> str:
                    return ti[start:end]

            @staticmethod
            def get_desktop(_idx: int) -> LegacyAcc:
                return desktop

        bridge = AtspiBridge()
        bridge._atspi = LegacyAtspi

        obs = bridge.observe(app_filter="legacy-app")
        by_name = {n["name"]: n for n in obs["nodes"]}
        self.assertEqual(by_name["Search"]["text"], "hello")
        # Non-text-bearing roles (frame, scroll bar) skipped get_text_iface()
        self.assertEqual(calls.get("frame", 0), 0)
        self.assertEqual(calls.get("scroll bar", 0), 0)
        self.assertEqual(calls.get("entry", 0), 1)

    def test_benchmark_batch_cache_reduces_rpcs_by_over_70_percent_and_handles_3200_nodes(
        self,
    ) -> None:
        def build_rich_tree(
            n_panels: int,
            items_per_panel: int,
            *,
            enable_interfaces: bool,
        ) -> tuple[_BatchAcc, dict[str, int]]:
            rpc_counts: dict[str, int] = {}
            desktop_cache = _SimulatedAppCache(rpc_counts)
            app_cache = _SimulatedAppCache(rpc_counts)

            panels: list[_BatchAcc] = []
            for p in range(n_panels):
                children: list[_BatchAcc] = []
                for idx in range(items_per_panel):
                    # Mix of offscreen rows, hidden items, layout panels, and visible controls
                    if idx % 4 == 0:
                        children.append(
                            _BatchAcc(
                                "list item",
                                f"OffRow-{p}-{idx}",
                                app_cache=app_cache,
                                bounds=(10, 1200 + idx * 24, 240, 22),
                                interfaces=(
                                    ["Accessible", "Component"]
                                    if enable_interfaces
                                    else None
                                ),
                            )
                        )
                    elif idx % 4 == 1:
                        children.append(
                            _BatchAcc(
                                "panel",
                                "",
                                app_cache=app_cache,
                                bounds=(0, 0, 800, 600),
                                interfaces=(
                                    ["Accessible", "Component"]
                                    if enable_interfaces
                                    else None
                                ),
                            )
                        )
                    elif idx % 4 == 2:
                        children.append(
                            _BatchAcc(
                                "push button",
                                f"Hidden-{p}-{idx}",
                                app_cache=app_cache,
                                states=["enabled"],
                                bounds=(10, 10, 80, 24),
                                actions=["click"],
                                interfaces=(
                                    ["Accessible", "Component", "Action"]
                                    if enable_interfaces
                                    else None
                                ),
                            )
                        )
                    else:
                        children.append(
                            _BatchAcc(
                                "label",
                                f"Visible-{p}-{idx}",
                                app_cache=app_cache,
                                bounds=(10, 20 + (idx % 10) * 24, 180, 22),
                                interfaces=(
                                    ["Accessible", "Component"]
                                    if enable_interfaces
                                    else None
                                ),
                            )
                        )
                panels.append(
                    _BatchAcc(
                        "panel",
                        f"Section-{p}",
                        app_cache=app_cache,
                        bounds=(0, 0, 800, 600),
                        children=children,
                        interfaces=(
                            ["Accessible", "Component"] if enable_interfaces else None
                        ),
                    )
                )

            win = _BatchAcc(
                "frame",
                "Rich Desktop App",
                app_cache=app_cache,
                states=["showing", "visible", "active", "enabled"],
                bounds=(0, 0, 800, 600),
                children=panels,
                interfaces=["Accessible", "Component"] if enable_interfaces else None,
            )
            app = _BatchAcc(
                "application",
                "rich-app",
                app_cache=app_cache,
                children=[win],
                interfaces=["Accessible", "Application"] if enable_interfaces else None,
            )
            desktop = _BatchAcc(
                "desktop frame",
                "main",
                app_cache=desktop_cache,
                children=[app],
                interfaces=["Accessible"] if enable_interfaces else None,
            )
            return desktop, rpc_counts

        # 1. Compare ~1,000-node tree: uncached/ungated baseline vs batch-cached + interface-gated
        desktop_cached, cached_rpcs = build_rich_tree(20, 50, enable_interfaces=True)
        bridge_cached = AtspiBridge()
        bridge_cached._atspi = _make_batch_atspi(desktop_cached)
        obs_cached = bridge_cached.observe(app_filter="rich-app", max_nodes=240)

        desktop_uncached, uncached_rpcs = build_rich_tree(
            20, 50, enable_interfaces=False
        )
        uncached_atspi = _make_batch_atspi(desktop_uncached)
        # Remove Cache/Accessible so baseline runs without batch caching or interface gating
        delattr(uncached_atspi, "Cache")
        delattr(uncached_atspi, "Accessible")
        bridge_uncached = AtspiBridge()
        bridge_uncached._atspi = uncached_atspi
        obs_uncached = bridge_uncached.observe(app_filter="rich-app", max_nodes=240)

        self.assertEqual(len(obs_cached["nodes"]), len(obs_uncached["nodes"]))
        self.assertGreaterEqual(obs_cached["nodesObserved"], 900)
        reduction = 1.0 - (
            cached_rpcs["__total__"] / max(1, uncached_rpcs["__total__"])
        )
        self.assertGreaterEqual(
            reduction,
            0.70,
            f"Expected >=70% RPC reduction, got {reduction * 100:.1f}% "
            f"(cached={cached_rpcs['__total__']}, uncached={uncached_rpcs['__total__']})",
        )

        # 2. Rich 3,200-node tree completes well below DEFAULT_OBSERVE_TIMEOUT_SEC without timeout
        desktop_3200, _ = build_rich_tree(64, 50, enable_interfaces=True)
        bridge_3200 = AtspiBridge()
        bridge_3200._atspi = _make_batch_atspi(desktop_3200)
        t0 = time.monotonic()
        obs_3200 = bridge_3200.observe(app_filter="rich-app", max_nodes=240)
        elapsed_3200 = time.monotonic() - t0
        self.assertNotIn("timeout", obs_3200["truncatedReasons"])
        self.assertLess(elapsed_3200, AtspiBridge.DEFAULT_OBSERVE_TIMEOUT_SEC * 0.2)


if __name__ == "__main__":
    unittest.main()
