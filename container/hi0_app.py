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
import tempfile
import zipfile
import zlib

_SELF_DIR = os.path.dirname(os.path.realpath(__file__))
if _SELF_DIR not in sys.path:
    sys.path.insert(0, _SELF_DIR)

from hi0_guest.sys_utils import (
    DISABLE_DEV_SHM_USAGE_FLAG,
    ELECTRON_BASE_FLAGS,
    build_electron_shm_wrapper_lines,
)

USER_APPS_ROOT = os.environ.get("HI0_USER_APPS_DIR", "/opt/hi0-apps/user")


def _parse_positive_float_env(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if val > 0 else default
    except ValueError:
        return default


TAR_EXTRACT_TIMEOUT_SECONDS = _parse_positive_float_env(
    "HI0_APP_EXTRACT_TIMEOUT", 120.0
)
MAX_ARCHIVE_MEMBERS = 50_000
MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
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
ELECTRON_FLAGS = ELECTRON_BASE_FLAGS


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


def _resolve_slug(app_id: str | None, fallback: str) -> str:
    if app_id is not None:
        return app_id.strip()
    return slugify_app_id(fallback)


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
        try:
            exe = (shlex.split(embedded_exec) or [""])[0]
        except ValueError:
            exe = ""
        if exe:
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


def _atomic_write_text(path: str, content: str, mode: int) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(
        prefix=f".{os.path.basename(path)}.",
        suffix=".tmp",
        dir=parent,
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except Exception:
        try:
            if os.path.lexists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _copy_icon_to_store(icon_src: str | None, slug: str, icons_dir: str) -> str | None:
    if not icon_src or not os.path.isfile(icon_src):
        return icon_src
    ext = os.path.splitext(icon_src)[1].lower()
    if ext not in ICON_EXTS:
        return None
    target = os.path.join(icons_dir, f"{slug}{ext}")
    if os.path.abspath(icon_src) != os.path.abspath(target):
        fd, tmp_path = tempfile.mkstemp(
            prefix=f".{slug}.",
            suffix=f"{ext}.tmp",
            dir=icons_dir,
        )
        os.close(fd)
        try:
            shutil.copy2(icon_src, tmp_path)
            os.replace(tmp_path, target)
        except Exception:
            try:
                if os.path.lexists(tmp_path):
                    os.unlink(tmp_path)
            except OSError:
                pass
            raise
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
    quoted_cmd = " ".join(shlex.quote(t) for t in cmd)
    exec_lines = (
        build_electron_shm_wrapper_lines(quoted_cmd)
        if electron and DISABLE_DEV_SHM_USAGE_FLAG not in cmd
        else [f'exec {quoted_cmd} "$@"']
    )
    lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        *WAYLAND_WRAPPER_ENV,
        *([f"cd {shlex.quote(cwd)}"] if cwd else []),
        *exec_lines,
    ]
    _atomic_write_text(wrapper_path, "\n".join(lines) + "\n", 0o755)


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
    _atomic_write_text(desktop_path, "\n".join(lines) + "\n", 0o644)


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


def _validate_zip_members(zf: zipfile.ZipFile, stage: str) -> str | None:
    infos = zf.infolist()
    if len(infos) > MAX_ARCHIVE_MEMBERS:
        return f"Archive exceeds maximum member limit ({len(infos)} > {MAX_ARCHIVE_MEMBERS})"
    stage_real = os.path.realpath(stage)
    total_bytes = 0
    for info in infos:
        raw_name = info.filename
        if "\x00" in raw_name:
            return f"Unsafe zip member path: {raw_name!r}"
        normalized = raw_name.replace("\\", "/")
        parts = [p for p in normalized.split("/") if p]
        if (
            normalized.startswith("/")
            or os.path.isabs(raw_name)
            or ".." in parts
            or (parts and ":" in parts[0])
        ):
            return f"Unsafe zip member path: {raw_name}"
        target_real = os.path.realpath(os.path.join(stage_real, normalized))
        try:
            in_stage = os.path.commonpath([stage_real, target_real]) == stage_real
        except ValueError:
            in_stage = False
        if not in_stage:
            return f"Unsafe zip member path: {raw_name}"
        if info.file_size < 0:
            return f"Invalid zip member size for: {raw_name}"
        total_bytes += info.file_size
        if total_bytes > MAX_ARCHIVE_BYTES:
            return f"Archive exceeds maximum uncompressed size ({total_bytes} > {MAX_ARCHIVE_BYTES} bytes)"
    return None


def _validate_staged_tree(stage: str) -> str | None:
    members = 0
    total_bytes = 0
    for root, dirs, files in os.walk(stage):
        members += len(dirs) + len(files)
        if members > MAX_ARCHIVE_MEMBERS:
            return f"Archive exceeds maximum member limit ({members} > {MAX_ARCHIVE_MEMBERS})"
        for fname in files:
            full = os.path.join(root, fname)
            try:
                if not os.path.islink(full):
                    total_bytes += os.path.getsize(full)
            except OSError:
                continue
            if total_bytes > MAX_ARCHIVE_BYTES:
                return f"Archive exceeds maximum uncompressed size ({total_bytes} > {MAX_ARCHIVE_BYTES} bytes)"
    return None


def _extract_archive_to_stage(
    abs_archive: str,
    stage: str,
    base_hint: str,
    *,
    timeout: float,
) -> str | None:
    if abs_archive.lower().endswith(".zip"):
        try:
            with zipfile.ZipFile(abs_archive, "r") as zf:
                err = _validate_zip_members(zf, stage)
                if err:
                    return err
                zf.extractall(stage)
        except (
            zipfile.BadZipFile,
            zipfile.LargeZipFile,
            zlib.error,
            OSError,
            RuntimeError,
        ) as exc:
            return f"Failed to extract zip archive {base_hint}: {exc}"
        return None

    try:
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
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return f"Archive extraction timed out after {timeout:g}s: {base_hint}"
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()
        if len(detail) > 400:
            detail = detail[:400] + "..."
        return (
            f"Failed to extract archive {base_hint}: {detail}"
            if detail
            else f"Failed to extract archive {base_hint} (exit code {exc.returncode})"
        )
    except OSError as exc:
        return f"Failed to extract archive {base_hint}: {exc}"
    return _validate_staged_tree(stage)


def install_archive(
    archive_path: str,
    *,
    name: str | None = None,
    app_id: str | None = None,
    explicit_exec: str | None = None,
    icon_path: str | None = None,
    root: str | None = None,
    timeout: float | None = None,
) -> dict:
    abs_archive = os.path.abspath(archive_path)
    if not os.path.isfile(abs_archive):
        return {"ok": False, "error": f"Archive not found: {archive_path}"}
    dirs, base_hint = ensure_user_app_dirs(root), os.path.basename(abs_archive)
    slug = _resolve_slug(app_id, name or base_hint)
    if not SAFE_SLUG_RE.match(slug):
        return {"ok": False, "error": f"Invalid app id: {slug}"}
    effective_timeout = (
        TAR_EXTRACT_TIMEOUT_SECONDS if timeout is None else float(timeout)
    )
    stage, final_dir = (
        os.path.join(dirs["apps"], f".stage-{slug}-{os.getpid()}"),
        os.path.join(dirs["apps"], slug),
    )
    backup_dir = os.path.join(dirs["apps"], f".backup-{slug}-{os.getpid()}")
    shutil.rmtree(stage, ignore_errors=True)
    os.makedirs(stage, exist_ok=True)
    try:
        extract_err = _extract_archive_to_stage(
            abs_archive, stage, base_hint, timeout=effective_timeout
        )
        if extract_err:
            return {"ok": False, "error": extract_err}

        entries = [e for e in os.listdir(stage) if e != "__MACOSX"]
        if not entries:
            return {"ok": False, "error": f"Archive is empty: {base_hint}"}
        src_root = (
            os.path.join(stage, entries[0])
            if len(entries) == 1 and os.path.isdir(os.path.join(stage, entries[0]))
            else stage
        )

        # Validate entrypoint, desktop metadata, and icon on staged files before touching final_dir.
        embedded = _parse_embedded_desktop(src_root)
        if explicit_exec:
            if os.path.isabs(explicit_exec):
                staged_entry: str | None = explicit_exec
                final_entry_bin = explicit_exec
            else:
                src_real = os.path.realpath(src_root)
                cand_entry = os.path.join(src_root, explicit_exec)
                cand_real = os.path.realpath(cand_entry)
                try:
                    in_src = os.path.commonpath([src_real, cand_real]) == src_real
                except ValueError:
                    in_src = False
                if not in_src:
                    return {
                        "ok": False,
                        "error": f"Invalid --exec path outside archive root: {explicit_exec}",
                    }
                staged_entry = cand_entry
                final_entry_bin = os.path.join(
                    final_dir, os.path.relpath(cand_entry, src_root)
                )
        else:
            staged_entry = detect_archive_entrypoint(src_root, hint=name or base_hint)
            if staged_entry:
                src_real = os.path.realpath(src_root)
                entry_real = os.path.realpath(staged_entry)
                try:
                    in_src = os.path.commonpath([src_real, entry_real]) == src_real
                except ValueError:
                    in_src = False
                final_entry_bin = (
                    os.path.join(final_dir, os.path.relpath(staged_entry, src_root))
                    if in_src
                    else staged_entry
                )
            else:
                final_entry_bin = ""

        if not staged_entry or not os.path.isfile(staged_entry):
            return {
                "ok": False,
                "error": f"No runnable executable was auto-detected in {base_hint}. Re-run with --exec <relative-binary>.",
            }

        try:
            os.chmod(
                staged_entry,
                os.stat(staged_entry).st_mode
                | stat.S_IXUSR
                | stat.S_IXGRP
                | stat.S_IXOTH,
            )
        except OSError:
            pass

        electron = is_electron_dir(src_root)
        title = name or embedded.get("name") or humanize_title(slug)
        detected_icon = (
            detect_archive_icon(src_root, hint=slug) if not icon_path else None
        )
        final_icon_src = (
            icon_path
            if icon_path
            else (
                os.path.join(final_dir, os.path.relpath(detected_icon, src_root))
                if detected_icon
                else None
            )
        )

        # Swap existing installation to a sibling backup so we can roll back on any failure.
        shutil.rmtree(backup_dir, ignore_errors=True)
        had_existing = os.path.lexists(final_dir)
        moved_new = False
        try:
            if had_existing:
                shutil.move(final_dir, backup_dir)
            shutil.move(src_root, final_dir)
            moved_new = True
            result = _finalize_app(
                dirs,
                slug,
                title,
                [final_entry_bin],
                cwd=final_dir,
                icon_src=final_icon_src,
                comment=embedded.get("comment") or f"Installed from {base_hint}",
                source_kind="archive",
                install_dir=final_dir,
                electron=electron,
                extra={"electron": electron, "entrypoint": final_entry_bin},
            )
        except (OSError, shutil.Error) as exc:
            if moved_new and os.path.lexists(final_dir):
                shutil.rmtree(final_dir, ignore_errors=True)
            if (
                had_existing
                and os.path.lexists(backup_dir)
                and not os.path.lexists(final_dir)
            ):
                try:
                    os.rename(backup_dir, final_dir)
                except OSError:
                    shutil.move(backup_dir, final_dir)
            return {
                "ok": False,
                "error": f"Failed to install archive {base_hint}: {exc}",
            }
        else:
            if had_existing:
                shutil.rmtree(backup_dir, ignore_errors=True)
            return result
    finally:
        shutil.rmtree(stage, ignore_errors=True)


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
    slug = _resolve_slug(app_id, name or base_hint)
    if not SAFE_SLUG_RE.match(slug):
        return {"ok": False, "error": f"Invalid app id: {slug}"}
    app_dir = os.path.join(dirs["apps"], slug)
    os.makedirs(app_dir, exist_ok=True)
    dest_bin = os.path.join(app_dir, f"{slug}.AppImage")
    if os.path.abspath(abs_src) != os.path.abspath(dest_bin):
        fd, tmp_bin = tempfile.mkstemp(
            prefix=f".{slug}.",
            suffix=".AppImage.tmp",
            dir=app_dir,
        )
        os.close(fd)
        try:
            shutil.copy2(abs_src, tmp_bin)
            os.chmod(tmp_bin, 0o755)
            os.replace(tmp_bin, dest_bin)
        except (OSError, shutil.Error) as exc:
            try:
                if os.path.lexists(tmp_bin):
                    os.unlink(tmp_bin)
            except OSError:
                pass
            return {
                "ok": False,
                "error": f"Failed to install AppImage {base_hint}: {exc}",
            }
    else:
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
    slug = _resolve_slug(app_id, clean_name)
    if not SAFE_SLUG_RE.match(slug):
        return {"ok": False, "error": f"Invalid app id: {slug}"}
    try:
        tokens = shlex.split(clean_exec)
    except ValueError as exc:
        return {"ok": False, "error": f"Invalid --exec command: {exc}"}
    if not tokens:
        return {"ok": False, "error": "Invalid --exec command"}
    dirs = ensure_user_app_dirs(root)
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
    err = {
        "register": "Register failed",
        "remove": "Remove failed",
    }.get(args.command, "Install failed")
    ok_msg = ""
    try:
        if args.command == "register":
            res = register_native_app(
                name=args.name,
                exec_spec=args.exec_cmd,
                app_id=args.id,
                cwd=args.cwd,
                icon_path=args.icon,
                description=args.description or "",
            )
            ok_msg = f"[hi0-app] Registered: {args.name}"
        elif args.command == "remove":
            res = remove_user_app(args.app_id)
            ok_msg = f"[hi0-app] Removed: {args.app_id}"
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
            ok_msg = f"[hi0-app] Installed: {res.get('title')} (id={res.get('id')})"
    except Exception as exc:  # noqa: BLE001
        res = {"ok": False, "error": str(exc) or exc.__class__.__name__}

    if not res.get("ok") and not res.get("error"):
        res = {**res, "ok": False, "error": "Unknown error"}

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
