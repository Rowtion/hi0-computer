#!/usr/bin/env python3
"""Deterministic builder for the standalone Nordic-accented Papirus-Dark icon pack.

Builds `/usr/share/icons/Papirus-Dark` directly from pinned upstream release
`PapirusDevelopmentTeam/papirus-icon-theme` (`20260801`) with:
- Mandatory SHA-256 verification and preserved upstream `LICENSE` + `AUTHORS`;
- Self-contained single-directory merge (eliminating `../Papirus` external links
  while keeping `48x48/categories -> apps` and size aliases as 0-block symlinks);
- `nordic` (`#81A1C1` / `#5E81AC`) default folder palette with 24 other color
  palettes stripped;
- File-cabinet `system-file-manager.svg` unified across `thunar.svg`,
  `Thunar.svg`, and `org.xfce.thunar.svg`;
- Scheme B desktop-GUI allowlist pruning + zero broken symlinks + `Type=Scalable`
  `index.theme` + `gtk-update-icon-cache`, strictly <= 25.0 MiB on ext4 (4 KiB blocks).
"""

from __future__ import annotations

import argparse
import hashlib
import math
import os
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

PAPIRUS_TAG = "20260801"
PAPIRUS_URL = (
    "https://codeload.github.com/PapirusDevelopmentTeam/"
    f"papirus-icon-theme/tar.gz/refs/tags/{PAPIRUS_TAG}"
)
PAPIRUS_SHA256 = "646f622e9e7e9e65eef9d0ab58999d4920ddb33d98e6a75232627cfe3bd508f9"

DEFAULT_OUTPUT_DIR = "/usr/share/icons/Papirus-Dark"
DEFAULT_MAX_EXT4_MIB = 25.0
DEFAULT_NON_ALLOWLIST_MAX_BYTES = 4000

CORE_48_SUBDIRS: tuple[str, ...] = (
    "apps",
    "mimetypes",
    "places",
    "devices",
    "status",
    "emblems",
)
DARK_16_SUBDIRS: tuple[str, ...] = (
    "actions",
    "places",
    "devices",
)
TOP_LEVEL_SIZE_SYMLINKS: tuple[tuple[str, str], ...] = (
    ("64x64", "48x48"),
    ("32x32", "48x48"),
    ("24x24", "16x16"),
    ("22x22", "16x16"),
    ("symbolic", "16x16/symbolic"),
)

FOLDER_COLOR_VARIANTS: frozenset[str] = frozenset(
    {
        "adwaita",
        "black",
        "blue",
        "bluegrey",
        "breeze",
        "brown",
        "carmine",
        "cyan",
        "darkcyan",
        "deeporange",
        "green",
        "grey",
        "indigo",
        "magenta",
        "nordic",
        "orange",
        "palebrown",
        "paleorange",
        "pink",
        "red",
        "teal",
        "violet",
        "white",
        "yaru",
        "yellow",
    }
)

KEEP_APP_KEYWORDS: tuple[str, ...] = (
    "chromium",
    "chrome",
    "firefox",
    "brave",
    "epiphany",
    "web",
    "browser",
    "foot",
    "terminal",
    "konsole",
    "alacritty",
    "kitty",
    "wezterm",
    "xterm",
    "thunar",
    "file-manager",
    "nautilus",
    "nemo",
    "dolphin",
    "pcmanfm",
    "libreoffice",
    "soffice",
    "gimp",
    "inkscape",
    "blender",
    "krita",
    "darktable",
    "code",
    "vscodium",
    "vscode",
    "zed",
    "sublime",
    "neovim",
    "vim",
    "emacs",
    "gedit",
    "mousepad",
    "kate",
    "geany",
    "meld",
    "papers",
    "evince",
    "okular",
    "zathura",
    "loupe",
    "eog",
    "gthumb",
    "ristretto",
    "feh",
    "imv",
    "mpv",
    "vlc",
    "celluloid",
    "totem",
    "audacity",
    "obs",
    "kdenlive",
    "settings",
    "preferences",
    "system",
    "utilities",
    "accessories",
    "multimedia",
    "applications-",
    "network",
    "bluetooth",
    "audio",
    "pavucontrol",
    "pipewire",
    "synaptic",
    "package",
    "software",
    "flatpak",
    "docker",
    "podman",
    "git",
    "github",
    "python",
    "rust",
    "golang",
    "nodejs",
    "telegram",
    "discord",
    "slack",
    "signal",
    "thunderbird",
    "transmission",
    "qbittorrent",
    "remmina",
    "calculator",
    "galculator",
    "calendar",
    "clock",
    "screenshot",
    "flameshot",
    "baobab",
    "disks",
    "gparted",
    "htop",
    "btop",
    "file-roller",
    "xarchiver",
    "xfce",
    "gtk",
    "gnome",
    "debian",
    "wayland",
)

DISTRO_DROP_TOKENS: tuple[str, ...] = (
    "kali-",
    "yast",
    "mx-",
    "deepin-",
    "manjaro",
    "mint",
    "ubuntu",
    "opensuse",
    "fedora",
    "archlinux",
    "distributor-logo-",
    "endeavouros",
    "garuda",
    "pop-os",
    "zorin",
    "solus",
    "mageia",
    "gentoo",
    "void",
    "nixos",
    "slackware",
    "bodhi",
    "antix",
    "parrot",
    "qubes",
    "tails",
    "trisquel",
    "steamos",
    "steam_icon_",
    "lutris_",
)

CONTEXT_BY_SECTION: dict[str, str] = {
    "actions": "Actions",
    "apps": "Applications",
    "categories": "Categories",
    "devices": "Devices",
    "emblems": "Emblems",
    "emotes": "Emotes",
    "mimetypes": "MimeTypes",
    "places": "Places",
    "status": "Status",
    "up-to-32": "Status",
}


def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(256 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def download_and_verify_tarball(
    dest_path: str,
    *,
    url: str = PAPIRUS_URL,
    expected_sha256: str = PAPIRUS_SHA256,
) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "hi0-container-build/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest_path, "wb") as out:
        shutil.copyfileobj(resp, out)
    actual = sha256_file(dest_path)
    if expected_sha256 and actual != expected_sha256:
        raise ValueError(
            f"SHA-256 mismatch for {url}: expected {expected_sha256}, got {actual}"
        )


def _map_member_destination(rel_path: str) -> str | None:
    if rel_path in ("LICENSE", "AUTHORS"):
        return rel_path
    for sub in CORE_48_SUBDIRS:
        prefix = f"Papirus/48x48/{sub}/"
        if rel_path == prefix.rstrip("/") or rel_path.startswith(prefix):
            return rel_path[len("Papirus/") :]
    for sub in DARK_16_SUBDIRS:
        prefix = f"Papirus-Dark/16x16/{sub}/"
        if rel_path == prefix.rstrip("/") or rel_path.startswith(prefix):
            return rel_path[len("Papirus-Dark/") :]
    sym_prefix = "Papirus/16x16/symbolic/"
    if rel_path == sym_prefix.rstrip("/") or rel_path.startswith(sym_prefix):
        return rel_path[len("Papirus/") :]
    return None


def _is_confined_child(root_dir: str, candidate: str) -> bool:
    root_abs = os.path.abspath(root_dir)
    cand_abs = os.path.abspath(candidate)
    return cand_abs == root_abs or cand_abs.startswith(root_abs + os.sep)


def stream_extract_merged_subset(tarball_path: str, output_dir: str) -> None:
    os.makedirs(os.path.join(output_dir, "48x48"), exist_ok=True)
    os.makedirs(os.path.join(output_dir, "16x16"), exist_ok=True)

    with tarfile.open(tarball_path, "r:gz") as tf:
        for member in tf:
            parts = member.name.split("/", 1)
            if len(parts) < 2 or not parts[1]:
                continue
            mapped = _map_member_destination(parts[1])
            if mapped is None:
                continue
            if ".." in mapped.split("/"):
                raise ValueError(f"Unsafe archive member path: {member.name}")
            dest_path = os.path.join(output_dir, mapped)
            if not _is_confined_child(output_dir, dest_path):
                raise ValueError(f"Archive path escapes output dir: {member.name}")

            if member.isdir():
                os.makedirs(dest_path, exist_ok=True)
            elif member.issym():
                link_target = member.linkname
                if os.path.isabs(link_target) or "Papirus" in link_target:
                    continue
                resolved_target = os.path.normpath(
                    os.path.join(os.path.dirname(dest_path), link_target)
                )
                if not _is_confined_child(output_dir, resolved_target):
                    raise ValueError(
                        f"Symlink target escapes output dir: {member.name} -> {link_target}"
                    )
                os.makedirs(os.path.dirname(dest_path), exist_ok=True)
                if os.path.lexists(dest_path):
                    os.unlink(dest_path)
                os.symlink(link_target, dest_path)
            elif member.isfile():
                os.makedirs(os.path.dirname(dest_path), exist_ok=True)
                extracted = tf.extractfile(member)
                if extracted is None:
                    continue
                with extracted, open(dest_path, "wb") as out_f:
                    shutil.copyfileobj(extracted, out_f)
                os.chmod(dest_path, 0o644)

    cat_link = os.path.join(output_dir, "48x48", "categories")
    if os.path.lexists(cat_link):
        if os.path.isdir(cat_link) and not os.path.islink(cat_link):
            shutil.rmtree(cat_link)
        else:
            os.unlink(cat_link)
    os.symlink("apps", cat_link)

    for link_name, target in TOP_LEVEL_SIZE_SYMLINKS:
        lp = os.path.join(output_dir, link_name)
        if os.path.lexists(lp):
            os.unlink(lp)
        os.symlink(target, lp)


def apply_nordic_folders(output_dir: str) -> tuple[int, int]:
    retargeted = 0
    removed = 0
    non_nordic_colors = FOLDER_COLOR_VARIANTS - {"nordic"}

    for rel_places in ("48x48/places", "16x16/places"):
        places_dir = os.path.join(output_dir, rel_places)
        if not os.path.isdir(places_dir):
            continue
        for fn in sorted(os.listdir(places_dir)):
            fp = os.path.join(places_dir, fn)
            if not os.path.islink(fp):
                continue
            target = os.readlink(fp)
            if (
                "-blue-" in target
                or target == "folder-blue.svg"
                or target.startswith("user-blue-")
                or target == "user-blue.svg"
            ):
                nordic_target = (
                    target.replace("-blue-", "-nordic-")
                    .replace("folder-blue.svg", "folder-nordic.svg")
                    .replace("user-blue-", "user-nordic-")
                    .replace("user-blue.svg", "user-nordic.svg")
                )
                if os.path.lexists(os.path.join(places_dir, nordic_target)):
                    os.unlink(fp)
                    os.symlink(nordic_target, fp)
                    retargeted += 1

        for fn in sorted(os.listdir(places_dir)):
            low = fn.lower()
            if any(
                low.startswith(
                    (
                        f"folder-{color}.",
                        f"folder-{color}-",
                        f"user-{color}.",
                        f"user-{color}-",
                    )
                )
                for color in non_nordic_colors
            ):
                os.unlink(os.path.join(places_dir, fn))
                removed += 1

    return retargeted, removed


def unify_thunar_file_cabinet_icon(output_dir: str) -> None:
    apps_dir = os.path.join(output_dir, "48x48", "apps")
    cabinet = os.path.join(apps_dir, "system-file-manager.svg")
    if not os.path.exists(cabinet):
        raise RuntimeError(f"Missing required base icon: {cabinet}")
    for alias in ("thunar.svg", "Thunar.svg", "org.xfce.thunar.svg"):
        alias_path = os.path.join(apps_dir, alias)
        if os.path.lexists(alias_path):
            os.unlink(alias_path)
        os.symlink("system-file-manager.svg", alias_path)


def prune_apps_scheme_b(
    output_dir: str,
    *,
    non_allowlist_max_bytes: int = DEFAULT_NON_ALLOWLIST_MAX_BYTES,
) -> int:
    apps_dir = os.path.join(output_dir, "48x48", "apps")
    pruned = 0
    for fn in sorted(os.listdir(apps_dir)):
        fp = os.path.join(apps_dir, fn)
        if os.path.islink(fp) or not fn.endswith(".svg"):
            continue
        low = fn.lower()
        if any(kw in low for kw in KEEP_APP_KEYWORDS):
            continue
        is_foreign_distro = ("debian" not in low) and any(
            low.startswith(tok) or tok in low for tok in DISTRO_DROP_TOKENS
        )
        if is_foreign_distro or os.lstat(fp).st_size > non_allowlist_max_bytes:
            os.unlink(fp)
            pruned += 1
    return pruned


def sweep_broken_symlinks(output_dir: str) -> int:
    removed_total = 0
    for _ in range(6):
        removed_round = 0
        for dirpath, dirnames, filenames in os.walk(output_dir, followlinks=False):
            for name in (*dirnames, *filenames):
                fp = os.path.join(dirpath, name)
                if os.path.islink(fp) and not os.path.exists(fp):
                    os.unlink(fp)
                    removed_round += 1
                    removed_total += 1
        if removed_round == 0:
            break
    return removed_total


def write_index_theme(output_dir: str) -> None:
    dir_entries: list[tuple[str, int, int, int, str]] = []

    for sub in DARK_16_SUBDIRS:
        if os.path.isdir(os.path.join(output_dir, "16x16", sub)):
            dir_entries.append((f"16x16/{sub}", 16, 16, 24, CONTEXT_BY_SECTION[sub]))

    for sub in (*CORE_48_SUBDIRS, "categories"):
        if os.path.lexists(os.path.join(output_dir, "48x48", sub)):
            dir_entries.append((f"48x48/{sub}", 48, 16, 512, CONTEXT_BY_SECTION[sub]))

    sym_root = os.path.join(output_dir, "16x16", "symbolic")
    if os.path.isdir(sym_root):
        for sub in sorted(os.listdir(sym_root)):
            sp = os.path.join(sym_root, sub)
            if os.path.isdir(sp):
                ctx = CONTEXT_BY_SECTION.get(sub, "Status")
                dir_entries.append((f"16x16/symbolic/{sub}", 16, 8, 512, ctx))

    directories_csv = ",".join(d[0] for d in dir_entries)
    lines = [
        "[Icon Theme]",
        "Name=Papirus-Dark",
        "Comment=Papirus-Dark standalone icon theme (Nordic folders)",
        "Inherits=Adwaita,hicolor",
        "Example=folder",
        "FollowsColorScheme=true",
        f"Directories={directories_csv}",
        "",
    ]
    for rel_dir, size, min_size, max_size, context in dir_entries:
        lines.extend(
            [
                f"[{rel_dir}]",
                f"Context={context}",
                f"Size={size}",
                f"MinSize={min_size}",
                f"MaxSize={max_size}",
                "Type=Scalable",
                "",
            ]
        )

    with open(os.path.join(output_dir, "index.theme"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines))


def run_icon_cache(output_dir: str, *, skip_if_missing: bool = False) -> bool:
    binary = shutil.which("gtk-update-icon-cache")
    if not binary:
        if skip_if_missing:
            return False
        raise RuntimeError("gtk-update-icon-cache not found on PATH")
    subprocess.run([binary, "-f", "-t", output_dir], check=True)
    return True


def estimate_ext4_4k_bytes(root_dir: str) -> int:
    """Measure 4 KiB-block-aligned ext4 disk allocation (and compare with `du -sk`)."""
    block = 4096
    seen_inodes: set[tuple[int, int]] = set()
    total = 0
    for dirpath, dirnames, filenames in os.walk(root_dir, followlinks=False):
        st_dir = os.lstat(dirpath)
        total += max(block, math.ceil(st_dir.st_size / block) * block)
        for name in (*dirnames, *filenames):
            fp = os.path.join(dirpath, name)
            if os.path.isdir(fp) and not os.path.islink(fp):
                continue
            st = os.lstat(fp)
            key = (st.st_dev, st.st_ino)
            if st.st_nlink > 1 and key in seen_inodes:
                continue
            seen_inodes.add(key)
            if os.path.islink(fp):
                # ext4 stores symlinks < 60 bytes inline inside the inode (0 data blocks)
                if st.st_size >= 60:
                    total += block
            else:
                if st.st_size > 0:
                    total += math.ceil(st.st_size / block) * block
    du_bin = shutil.which("du")
    if du_bin:
        out = subprocess.check_output([du_bin, "-sk", root_dir], text=True).strip()
        du_bytes = int(out.split()[0]) * 1024
        return max(total, du_bytes)
    return total


def verify_output_invariants(
    output_dir: str,
    *,
    max_ext4_mib: float = DEFAULT_MAX_EXT4_MIB,
    require_cache: bool = True,
) -> float:
    for required in ("LICENSE", "AUTHORS", "index.theme"):
        if not os.path.isfile(os.path.join(output_dir, required)):
            raise AssertionError(f"Missing required file: {required}")
    if require_cache and not os.path.isfile(
        os.path.join(output_dir, "icon-theme.cache")
    ):
        raise AssertionError("Missing icon-theme.cache")

    cat_link = os.path.join(output_dir, "48x48", "categories")
    if not os.path.islink(cat_link) or os.readlink(cat_link) != "apps":
        raise AssertionError("48x48/categories must remain a relative symlink -> apps")

    for link_name, target in TOP_LEVEL_SIZE_SYMLINKS:
        lp = os.path.join(output_dir, link_name)
        if not os.path.islink(lp) or os.readlink(lp) != target:
            raise AssertionError(f"Expected symlink {link_name} -> {target}")

    folder_svg = os.path.join(output_dir, "48x48", "places", "folder.svg")
    if not os.path.islink(folder_svg) or "nordic" not in os.readlink(folder_svg):
        raise AssertionError("48x48/places/folder.svg must point to folder-nordic.svg")

    for th in ("thunar.svg", "Thunar.svg", "org.xfce.thunar.svg"):
        tp = os.path.join(output_dir, "48x48", "apps", th)
        if not os.path.islink(tp) or os.readlink(tp) != "system-file-manager.svg":
            raise AssertionError(
                f"48x48/apps/{th} must point to system-file-manager.svg"
            )

    broken: list[str] = []
    external: list[str] = []
    for dirpath, dirnames, filenames in os.walk(output_dir, followlinks=False):
        for name in (*dirnames, *filenames):
            fp = os.path.join(dirpath, name)
            if os.path.islink(fp):
                raw_target = os.readlink(fp)
                if "Papirus" in raw_target:
                    external.append(f"{fp} -> {raw_target}")
                if not os.path.exists(fp):
                    broken.append(f"{fp} -> {raw_target}")
    if external:
        raise AssertionError(f"Found cross-Papirus symlinks: {external[:5]}")
    if broken:
        raise AssertionError(f"Found broken symlinks ({len(broken)}): {broken[:5]}")

    if os.path.abspath(output_dir) == DEFAULT_OUTPUT_DIR:
        icons_parent = os.path.dirname(DEFAULT_OUTPUT_DIR)
        for forbidden in ("Papirus", "Papirus-Light", "ePapirus", "ePapirus-Dark"):
            if os.path.lexists(os.path.join(icons_parent, forbidden)):
                raise AssertionError(
                    f"Forbidden sibling Papirus directory exists: {forbidden}"
                )

    ext4_mib = estimate_ext4_4k_bytes(output_dir) / (1024 * 1024)
    if ext4_mib > max_ext4_mib:
        raise AssertionError(
            f"Papirus-Dark ext4 4KiB size {ext4_mib:.2f} MiB exceeds budget {max_ext4_mib:.2f} MiB"
        )
    return ext4_mib


def build_papirus_dark_nordic(
    output_dir: str,
    *,
    tarball_path: str | None = None,
    expected_sha256: str | None = PAPIRUS_SHA256,
    non_allowlist_max_bytes: int = DEFAULT_NON_ALLOWLIST_MAX_BYTES,
    max_ext4_mib: float = DEFAULT_MAX_EXT4_MIB,
    skip_cache_if_missing: bool = False,
) -> dict[str, int | float | bool]:
    with tempfile.TemporaryDirectory(prefix="hi0-papirus-") as tmp_dir:
        archive = tarball_path
        if archive is None:
            archive = os.path.join(tmp_dir, "papirus.tar.gz")
            download_and_verify_tarball(
                archive,
                url=PAPIRUS_URL,
                expected_sha256=expected_sha256 or "",
            )
        elif expected_sha256:
            actual = sha256_file(archive)
            if actual != expected_sha256:
                raise ValueError(
                    f"SHA-256 mismatch for {archive}: expected {expected_sha256}, got {actual}"
                )

        stage_out = os.path.join(tmp_dir, "Papirus-Dark")
        stream_extract_merged_subset(archive, stage_out)
        retargeted, removed_colors = apply_nordic_folders(stage_out)
        unify_thunar_file_cabinet_icon(stage_out)
        pruned_apps = prune_apps_scheme_b(
            stage_out, non_allowlist_max_bytes=non_allowlist_max_bytes
        )
        broken_cleaned = sweep_broken_symlinks(stage_out)
        write_index_theme(stage_out)
        cache_built = run_icon_cache(stage_out, skip_if_missing=skip_cache_if_missing)

        if os.path.lexists(output_dir):
            if os.path.islink(output_dir) or os.path.isfile(output_dir):
                os.unlink(output_dir)
            else:
                shutil.rmtree(output_dir)
        os.makedirs(os.path.dirname(os.path.abspath(output_dir)), exist_ok=True)
        shutil.move(stage_out, output_dir)

    ext4_mib = verify_output_invariants(
        output_dir,
        max_ext4_mib=max_ext4_mib,
        require_cache=cache_built,
    )
    return {
        "retargetedNordic": retargeted,
        "removedColorFolders": removed_colors,
        "prunedApps": pruned_apps,
        "cleanedBrokenSymlinks": broken_cleaned,
        "cacheBuilt": cache_built,
        "ext4MiB": round(ext4_mib, 2),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build standalone Nordic Papirus-Dark icon theme (<= 25 MiB ext4)."
    )
    parser.add_argument(
        "--output",
        default=DEFAULT_OUTPUT_DIR,
        help=f"Destination icon theme directory (default: {DEFAULT_OUTPUT_DIR})",
    )
    parser.add_argument(
        "--tarball",
        default=None,
        help="Optional pre-downloaded tarball path (still verified against --sha256).",
    )
    parser.add_argument(
        "--sha256",
        default=PAPIRUS_SHA256,
        help="Expected SHA-256 hex digest (pass empty string to skip only in synthetic tests).",
    )
    parser.add_argument(
        "--max-mib",
        type=float,
        default=DEFAULT_MAX_EXT4_MIB,
        help="Maximum allowed ext4 4KiB block footprint in MiB.",
    )
    parser.add_argument(
        "--max-app-svg-bytes",
        type=int,
        default=DEFAULT_NON_ALLOWLIST_MAX_BYTES,
        help="Maximum size in bytes for non-allowlisted 48x48 app SVGs.",
    )
    args = parser.parse_args(argv)
    stats = build_papirus_dark_nordic(
        args.output,
        tarball_path=args.tarball,
        expected_sha256=args.sha256 or None,
        non_allowlist_max_bytes=args.max_app_svg_bytes,
        max_ext4_mib=args.max_mib,
    )
    print(f"[build_papirus_dark_nordic] OK -> {args.output}: {stats}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
