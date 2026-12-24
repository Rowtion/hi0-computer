#!/usr/bin/env python3
"""Hi0 lightweight `.desktop` & archive/AppImage/script registrar (`hi0-app`)."""

from __future__ import annotations

import argparse
import configparser
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import zipfile

USER_APPS_ROOT = os.environ.get("HI0_USER_APPS_DIR", "/opt/hi0-apps/user")
ARCHIVE_SUFFIXES = (
    ".tar.gz",
    ".tgz",
    ".tar.xz",
    ".txz",
    ".tar.bz2",
    ".tbz2",
    ".tar.zst",
    ".tar",
    ".zip",
)
ELECTRON_MARKERS = (
    "resources.pak",
    "chrome-sandbox",
    "libffmpeg.so",
    "snapshot_blob.bin",
)
HELPER_BIN_SKIP = frozenset(
    {
        "chrome-sandbox",
        "chrome_crashpad_handler",
        "crashpad_handler",
        "xdg-open",
        "xdg-mime",
        "xdg-settings",
        "uninstall",
        "uninstaller",
        "nacl_helper",
        "nacl_helper_bootstrap",
    }
)
SAFE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
ICON_EXTS = (".svg", ".png", ".webp", ".jpg", ".jpeg", ".ico")
WAYLAND_WRAPPER_ENV = (
    'export XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-GNOME}" GDK_BACKEND="${GDK_BACKEND:-wayland}" QT_QPA_PLATFORM="${QT_QPA_PLATFORM:-wayland}"',
    'export ELECTRON_OZONE_PLATFORM_HINT="${ELECTRON_OZONE_PLATFORM_HINT:-wayland}" MOZ_ENABLE_WAYLAND="${MOZ_ENABLE_WAYLAND:-1}"',
    'export SDL_VIDEODRIVER="${SDL_VIDEODRIVER:-wayland}" SAL_USE_VCLPLUGIN="${SAL_USE_VCLPLUGIN:-gtk3}" APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}"',
)
ELECTRON_FLAGS = (
    "--no-sandbox",
    "--ozone-platform=wayland",
    "--enable-features=UseOzonePlatform",
    "--disable-gpu-sandbox",
    "--disable-dev-shm-usage",
)


def _paths(root: str | None = None) -> dict[str, str]:
    base = root or USER_APPS_ROOT
    return {
        "root": base,
        **{k: os.path.join(base, k) for k in ("apps", "bin", "applications", "icons")},
    }


def ensure_user_app_dirs(root: str | None = None) -> dict[str, str]:
    dirs = _paths(root)
    for d in dirs.values():
        os.makedirs(d, exist_ok=True)
    return dirs


def slugify_app_id(raw: str) -> str:
    text = (raw or "").strip()
    for suf in (".appimage", *ARCHIVE_SUFFIXES):
        if text.lower().endswith(suf):
            text = text[: -len(suf)]
            break
    cleaned = re.sub(
        r"(?:[-_.](?:linux|arm64|aarch64|x86_64|amd64|v?\d+(?:\.\d+){1,3}))+$",
        "",
        text,
        flags=re.IGNORECASE,
    )
    slug = re.sub(r"[^a-z0-9]+", "-", (cleaned or text).lower()).strip("-")
    return (slug or f"app-{hashlib.sha1((raw or 'app').encode()).hexdigest()[:8]}")[
        :60
    ].rstrip("-")


def humanize_title(raw: str) -> str:
    return (
        " ".join(w.capitalize() for w in slugify_app_id(raw).split("-") if w) or "App"
    )


def is_archive_path(path: str) -> bool:
    return any(path.lower().endswith(s) for s in ARCHIVE_SUFFIXES)


def is_electron_dir(app_dir: str) -> bool:
    return any(os.path.exists(os.path.join(app_dir, m)) for m in ELECTRON_MARKERS)


def _is_elf_or_script(path: str) -> bool:
    try:
        if not os.path.isfile(path) or os.path.islink(path):
            return False
        with open(path, "rb") as f:
            head = f.read(4)
        return head == b"\x7fELF" or head.startswith(b"#!")
    except OSError:
        return False


def _parse_embedded_desktop(app_dir: str) -> dict[str, str]:
    for root, dirs, files in os.walk(app_dir):
        if os.path.relpath(root, app_dir).count(os.sep) > 3:
            dirs[:] = []
            continue
        for fname in sorted(f for f in files if f.endswith(".desktop")):
            cp = configparser.ConfigParser(interpolation=None, strict=False)
            try:
                cp.read(os.path.join(root, fname), encoding="utf-8")
            except (OSError, configparser.Error):
                continue
            if cp.has_section("Desktop Entry") and cp["Desktop Entry"].get("Exec"):
                return {k: v for k, v in cp.items("Desktop Entry") if "[" not in k}
    return {}


def detect_archive_entrypoint(app_dir: str, hint: str = "") -> str | None:
    hint_slug = slugify_app_id(hint or os.path.basename(app_dir))
    hint_tokens = {t for t in hint_slug.split("-") if len(t) >= 2}
    embedded_exec = _parse_embedded_desktop(app_dir).get("exec", "")
    if embedded_exec:
        exe = (shlex.split(embedded_exec) or [""])[0]
        for cand in (
            exe if os.path.isabs(exe) else os.path.join(app_dir, exe),
            os.path.join(app_dir, os.path.basename(exe)),
            os.path.join(app_dir, "bin", os.path.basename(exe)),
        ):
            if os.path.isfile(cand) and _is_elf_or_script(cand):
                return cand
    scored: list[tuple[int, str]] = []
    for d, base in ((app_dir, 40), (os.path.join(app_dir, "bin"), 25)):
        if not os.path.isdir(d):
            continue
        for name in sorted(os.listdir(d)):
            low, full = name.lower(), os.path.join(d, name)
            if (
                low in HELPER_BIN_SKIP
                or ".so." in low
                or low.endswith(
                    (".so", ".pak", ".bin", ".dat", ".json", ".txt", ".html", ".md")
                )
                or not _is_elf_or_script(full)
            ):
                continue
            norm = slugify_app_id(name)
            score = (
                base
                + (15 if os.access(full, os.X_OK) else 0)
                + (20 if low in ("apprun", "run", "start", "launch") else 0)
            )
            score += (
                100
                if norm == hint_slug
                else (
                    60
                    if hint_slug and (hint_slug in norm or norm in hint_slug)
                    else (35 if any(t in norm for t in hint_tokens) else 0)
                )
            )
            scored.append((score, full))
    return min(scored, key=lambda p: (-p[0], len(p[1]), p[1]))[1] if scored else None


def detect_archive_icon(app_dir: str, hint: str = "") -> str | None:
    hint_slug, scored = slugify_app_id(hint or os.path.basename(app_dir)), []
    for root, dirs, files in os.walk(app_dir):
        if os.path.relpath(root, app_dir).count(os.sep) > 5:
            dirs[:] = []
            continue
        dirs[:] = [
            d
            for d in dirs
            if d not in ("locales", "node_modules", "__pycache__", ".git", "extensions")
        ]
        for fname in files:
            low, ext, full = (
                fname.lower(),
                os.path.splitext(fname.lower())[1],
                os.path.join(root, fname),
            )
            if ext not in (".svg", ".png") or not (
                200
                <= (os.path.getsize(full) if os.path.isfile(full) else 0)
                <= 512 * 1024
            ):
                continue
            rel = os.path.relpath(full, app_dir).lower()
            score = (
                10
                + (25 if ext == ".svg" else 0)
                + (80 if hint_slug and hint_slug in low else 0)
                + (35 if any(k in low for k in ("icon", "logo", "app")) else 0)
                + (
                    25
                    if any(k in rel for k in ("256", "512", "scalable", "128"))
                    else 0
                )
                + (20 if any(k in rel for k in ("linux", "pixmaps", "icons")) else 0)
                - (
                    30
                    if any(k in low or k in rel for k in ("tray", "symbolic", "16x16"))
                    else 0
                )
            )
            scored.append((score, full))
    return min(scored, key=lambda p: (-p[0], len(p[1])))[1] if scored else None


def _copy_icon_to_store(icon_src: str | None, slug: str, icons_dir: str) -> str | None:
    if not icon_src or not os.path.isfile(icon_src):
        return icon_src
    ext = os.path.splitext(icon_src)[1].lower()
    if ext not in ICON_EXTS:
        return None
    target = os.path.join(icons_dir, f"{slug}{ext}")
    if os.path.abspath(icon_src) != os.path.abspath(target):
        shutil.copy2(icon_src, target)
    return target


def write_wrapper_script(
    wrapper_path: str,
    exec_cmd: list[str],
    *,
    cwd: str | None = None,
    electron: bool = False,
    appimage: bool = False,
) -> None:
    cmd = list(exec_cmd)
    if electron:
        cmd.extend(f for f in ELECTRON_FLAGS if f not in cmd)
    elif appimage and "--no-sandbox" not in cmd:
        cmd.append("--no-sandbox")
    lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        *WAYLAND_WRAPPER_ENV,
        *([f"cd {shlex.quote(cwd)}"] if cwd else []),
        f'exec {" ".join(shlex.quote(t) for t in cmd)} "$@"',
    ]
    with open(wrapper_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.chmod(wrapper_path, 0o755)


def write_desktop_entry(
    desktop_path: str,
    *,
    name: str,
    exec_path: str,
    icon: str | None = None,
    comment: str = "",
    categories: str = "Application;Utility;",
    cwd: str | None = None,
    source_kind: str = "user",
    install_dir: str | None = None,
) -> None:
    lines = [
        "[Desktop Entry]",
        "Type=Application",
        f"Name={name}",
        f"Exec={shlex.quote(exec_path)} %U",
        "Terminal=false",
        f"Categories={categories}",
        "X-Hi0-Managed=true",
        f"X-Hi0-Source={source_kind}",
    ]
    lines.extend(
        f"{k}={v}"
        for k, v in (
            ("Comment", comment),
            ("Icon", icon),
            ("Path", cwd),
            ("X-Hi0-InstallDir", install_dir),
        )
        if v
    )
    with open(desktop_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.chmod(desktop_path, 0o644)


def _finalize_app(
    dirs: dict[str, str],
    slug: str,
    title: str,
    cmd: list[str],
    *,
    cwd: str | None,
    icon_src: str | None,
    comment: str,
    source_kind: str,
    install_dir: str | None = None,
    electron: bool = False,
    appimage: bool = False,
    extra: dict | None = None,
) -> dict:
    stored_icon = _copy_icon_to_store(icon_src, slug, dirs["icons"])
    wrapper, desktop = (
        os.path.join(dirs["bin"], slug),
        os.path.join(dirs["applications"], f"{slug}.desktop"),
    )
    write_wrapper_script(wrapper, cmd, cwd=cwd, electron=electron, appimage=appimage)
    write_desktop_entry(
        desktop,
        name=title,
        exec_path=wrapper,
        icon=stored_icon,
        comment=comment,
        cwd=cwd,
        source_kind=source_kind,
        install_dir=install_dir,
    )
    return {
        "ok": True,
        "id": slug,
        "title": title,
        "kind": "desktop",
        "wrapper": wrapper,
        "desktopPath": desktop,
        "icon": stored_icon,
        **(
            {"installDir": install_dir}
            if install_dir
            else ({"cwd": cwd} if cwd else {})
        ),
        **(extra or {}),
    }


def install_archive(
    archive_path: str,
    *,
    name: str | None = None,
    app_id: str | None = None,
    explicit_exec: str | None = None,
    icon_path: str | None = None,
    root: str | None = None,
) -> dict:
    abs_archive = os.path.abspath(archive_path)
    if not os.path.isfile(abs_archive):
        return {"ok": False, "error": f"Archive not found: {archive_path}"}
    dirs, base_hint = ensure_user_app_dirs(root), os.path.basename(abs_archive)
    slug = slugify_app_id(app_id or name or base_hint)
    if not SAFE_SLUG_RE.match(slug):
        return {"ok": False, "error": f"Invalid app id: {slug}"}
    stage, final_dir = (
        os.path.join(dirs["apps"], f".stage-{slug}-{os.getpid()}"),
        os.path.join(dirs["apps"], slug),
    )
    shutil.rmtree(stage, ignore_errors=True)
    os.makedirs(stage, exist_ok=True)
    try:
        if abs_archive.lower().endswith(".zip"):
            with zipfile.ZipFile(abs_archive, "r") as zf:
                zf.extractall(stage)
        else:
            subprocess.run(
                [
                    "tar",
                    *(
                        ["--use-compress-program=unzstd", "-xf"]
                        if abs_archive.lower().endswith(".tar.zst")
                        else ["-xf"]
                    ),
                    abs_archive,
                    "-C",
                    stage,
                ],
                check=True,
            )
        entries = [e for e in os.listdir(stage) if e != "__MACOSX"]
        src_root = (
            os.path.join(stage, entries[0])
            if len(entries) == 1 and os.path.isdir(os.path.join(stage, entries[0]))
            else stage
        )
        shutil.rmtree(final_dir, ignore_errors=True)
        shutil.move(src_root, final_dir)
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    embedded = _parse_embedded_desktop(final_dir)
    entry_bin = (
        (
            explicit_exec
            if os.path.isabs(explicit_exec)
            else os.path.join(final_dir, explicit_exec)
        )
        if explicit_exec
        else detect_archive_entrypoint(final_dir, hint=name or base_hint)
    )
    if not entry_bin or not os.path.isfile(entry_bin):
        return {
            "ok": False,
            "error": f"Extracted to {final_dir}, but no runnable executable was auto-detected. Re-run with --exec <relative-binary>.",
            "extractedDir": final_dir,
        }
    try:
        os.chmod(
            entry_bin,
            os.stat(entry_bin).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH,
        )
    except OSError:
        pass
    electron, title = (
        is_electron_dir(final_dir),
        name or embedded.get("name") or humanize_title(slug),
    )
    return _finalize_app(
        dirs,
        slug,
        title,
        [entry_bin],
        cwd=final_dir,
        icon_src=icon_path or detect_archive_icon(final_dir, hint=slug),
        comment=embedded.get("comment") or f"Installed from {base_hint}",
        source_kind="archive",
        install_dir=final_dir,
        electron=electron,
        extra={"electron": electron, "entrypoint": entry_bin},
    )


def install_appimage(
    appimage_path: str,
    *,
    name: str | None = None,
    app_id: str | None = None,
    icon_path: str | None = None,
    root: str | None = None,
) -> dict:
    abs_src = os.path.abspath(appimage_path)
    if not os.path.isfile(abs_src):
        return {"ok": False, "error": f"AppImage not found: {appimage_path}"}
    dirs, base_hint = ensure_user_app_dirs(root), os.path.basename(abs_src)
    slug = slugify_app_id(app_id or name or base_hint)
    app_dir = os.path.join(dirs["apps"], slug)
    os.makedirs(app_dir, exist_ok=True)
    dest_bin = os.path.join(app_dir, f"{slug}.AppImage")
    if os.path.abspath(abs_src) != os.path.abspath(dest_bin):
        shutil.copy2(abs_src, dest_bin)
    os.chmod(dest_bin, 0o755)
    return _finalize_app(
        dirs,
        slug,
        name or humanize_title(slug),
        [dest_bin],
        cwd=app_dir,
        icon_src=icon_path,
        comment=f"AppImage ({base_hint})",
        source_kind="appimage",
        install_dir=app_dir,
        appimage=True,
    )


def register_native_app(
    *,
    name: str,
    exec_spec: str,
    app_id: str | None = None,
    cwd: str | None = None,
    icon_path: str | None = None,
    description: str = "",
    root: str | None = None,
) -> dict:
    clean_name, clean_exec = (name or "").strip(), (exec_spec or "").strip()
    if not clean_name or not clean_exec:
        return {
            "ok": False,
            "error": "Missing --name" if not clean_name else "Missing --exec",
        }
    dirs, slug, tokens = (
        ensure_user_app_dirs(root),
        slugify_app_id(app_id or clean_name),
        shlex.split(clean_exec),
    )
    if not tokens:
        return {"ok": False, "error": "Invalid --exec command"}
    abs_first = os.path.abspath(tokens[0]) if os.path.exists(tokens[0]) else tokens[0]
    resolved_cwd = (
        os.path.abspath(cwd)
        if cwd
        else (os.path.dirname(abs_first) if os.path.isfile(abs_first) else None)
    )
    electron = appimage = False
    if os.path.isfile(abs_first):
        low = abs_first.lower()
        if low.endswith(".py"):
            tokens = ["python3", abs_first, *tokens[1:]]
        elif low.endswith(".sh"):
            tokens = ["bash", abs_first, *tokens[1:]]
        elif low.endswith(".appimage"):
            os.chmod(abs_first, 0o755)
            tokens, appimage = [abs_first, *tokens[1:]], True
        else:
            tokens, electron = (
                [abs_first, *tokens[1:]],
                is_electron_dir(os.path.dirname(abs_first)),
            )
    return _finalize_app(
        dirs,
        slug,
        clean_name,
        tokens,
        cwd=resolved_cwd,
        icon_src=icon_path,
        comment=description or f"Custom app: {clean_name}",
        source_kind="agent-native",
        electron=electron,
        appimage=appimage,
    )


def remove_user_app(app_id: str, *, root: str | None = None) -> dict:
    clean_id = (app_id or "").strip()
    if not clean_id or not SAFE_SLUG_RE.match(clean_id):
        return {"ok": False, "error": f"Invalid app id: {app_id}"}
    dirs, removed = _paths(root), []
    for p in (
        os.path.join(dirs["applications"], f"{clean_id}.desktop"),
        os.path.join(dirs["bin"], clean_id),
        *(os.path.join(dirs["icons"], f"{clean_id}{e}") for e in ICON_EXTS),
    ):
        if os.path.lexists(p):
            os.unlink(p)
            removed.append(p)
    app_dir = os.path.join(dirs["apps"], clean_id)
    if os.path.isdir(app_dir):
        shutil.rmtree(app_dir)
        removed.append(app_dir)
    return (
        {"ok": True, "id": clean_id, "removed": removed}
        if removed
        else {"ok": False, "error": f"No user-installed app found with id: {clean_id}"}
    )


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="hi0-app",
        description="Register local archives, AppImages, and scripts as Hi0 .desktop apps.",
    )
    sub = p.add_subparsers(dest="command", required=True)
    pi = sub.add_parser(
        "install",
        help="Install a local archive (.tar.*/.zip), .AppImage, or script/binary",
    )
    pi.add_argument("source")
    pi.add_argument("--name")
    pi.add_argument("--id")
    pi.add_argument("--exec", dest="exec_bin")
    pi.add_argument("--icon")
    pi.add_argument("--json", action="store_true")
    pr = sub.add_parser(
        "register", help="Register a custom/Agent-built GUI script or binary"
    )
    pr.add_argument("--name", required=True)
    pr.add_argument("--exec", dest="exec_cmd", required=True)
    pr.add_argument("--id")
    pr.add_argument("--cwd")
    pr.add_argument("--icon")
    pr.add_argument("--description")
    pr.add_argument("--json", action="store_true")
    pm = sub.add_parser("remove", help="Remove a user-installed or registered app")
    pm.add_argument("app_id")
    pm.add_argument("--json", action="store_true")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "register":
        res, ok_msg, err = (
            register_native_app(
                name=args.name,
                exec_spec=args.exec_cmd,
                app_id=args.id,
                cwd=args.cwd,
                icon_path=args.icon,
                description=args.description or "",
            ),
            f"[hi0-app] Registered: {args.name}",
            "Register failed",
        )
    elif args.command == "remove":
        res, ok_msg, err = (
            remove_user_app(args.app_id),
            f"[hi0-app] Removed: {args.app_id}",
            "Remove failed",
        )
    else:
        src = args.source.strip()
        if src.lower().endswith(".deb"):
            res = {
                "ok": False,
                "error": f"Install .deb packages directly via `sudo apt-get install -y {shlex.quote(os.path.abspath(src))}`",
            }
        elif src.lower().endswith(".appimage"):
            res = install_appimage(
                src, name=args.name, app_id=args.id, icon_path=args.icon
            )
        elif is_archive_path(src):
            res = install_archive(
                src,
                name=args.name,
                app_id=args.id,
                explicit_exec=args.exec_bin,
                icon_path=args.icon,
            )
        elif os.path.isfile(src):
            res = register_native_app(
                name=args.name or humanize_title(os.path.basename(src)),
                exec_spec=os.path.abspath(src),
                app_id=args.id,
                icon_path=args.icon,
            )
        else:
            res = {
                "ok": False,
                "error": f"Local archive, AppImage, or executable not found: {src} (for APT packages, use `sudo apt-get install -y {src}`)",
            }
        ok_msg, err = (
            f"[hi0-app] Installed: {res.get('title')} (id={res.get('id')})",
            "Install failed",
        )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif res.get("ok"):
        print(
            f"{ok_msg} (id={res.get('id')})" if args.command == "register" else ok_msg
        )
    else:
        print(f"[hi0-app] {err}: {res.get('error')}", file=sys.stderr)
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
