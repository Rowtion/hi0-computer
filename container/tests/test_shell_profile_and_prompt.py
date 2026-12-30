import ast
import json
import os
import re
import shlex
import stat
import subprocess
import tempfile
import unittest

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
REPO_ROOT = os.path.abspath(os.path.join(CONTAINER_DIR, ".."))
PROFILE_SH = os.path.join(CONTAINER_DIR, "configs", "hi0-profile.sh")
ENTRYPOINT_SH = os.path.join(CONTAINER_DIR, "entrypoint.sh")
VM_DRIVER_TS = os.path.join(REPO_ROOT, "packages", "wland-hub", "src", "vm-driver.ts")


def _extract_vm_driver_prompt_sh() -> str:
    with open(VM_DRIVER_TS, encoding="utf-8") as f:
        text = f.read()
    match = re.search(
        r"const HI0_CLEAN_SHELL_PROMPT_SH = \[(.*?)\]\.join\('\\n'\);",
        text,
        re.DOTALL,
    )
    if match is None:
        raise AssertionError("HI0_CLEAN_SHELL_PROMPT_SH not found in vm-driver.ts")
    lines: list[str] = []
    for raw_line in match.group(1).splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        if stripped.endswith(","):
            stripped = stripped[:-1].strip()
        lines.append(ast.literal_eval(stripped))
    return "\n".join(lines)


def _make_logging_shim(bin_dir: str, name: str, log_file: str) -> str:
    path = os.path.join(bin_dir, name)
    script = f'#!/bin/sh\nprintf "%s %s\\n" "{name}" "$*" >> "{log_file}"\nexit 99\n'
    with open(path, "w", encoding="utf-8") as f:
        f.write(script)
    os.chmod(path, stat.S_IRWXU | stat.S_IRGRP | stat.S_IXGRP)
    return path


def _read_if_exists(path: str) -> str:
    if not os.path.exists(path):
        return ""
    with open(path, encoding="utf-8") as f:
        return f.read()


class TestShellProfileAndPrompt(unittest.TestCase):
    def test_profile_double_sourcing_is_idempotent_and_guard_is_not_exported(
        self,
    ) -> None:
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": "/tmp",
        }
        cmd = (
            'PS1="$ "\n'
            f'. "{PROFILE_SH}"\n'
            "umask 0077\n"
            f'. "{PROFILE_SH}"\n'
            'exported="no"\n'
            'if env | grep -q "^_HI0_PROFILE_LOADED="; then exported="yes"; fi\n'
            'printf "%s|%s|%s|%s" "${_HI0_PROFILE_LOADED-UNSET}" "$exported" "$(umask)" "$PROMPT_COMMAND"\n'
        )
        proc = subprocess.run(
            ["bash", "--norc", "--noprofile", "-c", cmd],
            check=False,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        loaded, exported, current_umask, prompt_cmd = proc.stdout.split("|", 3)
        self.assertEqual(loaded, "1")
        self.assertEqual(exported, "no")
        self.assertEqual(current_umask, "0077")
        self.assertEqual(prompt_cmd.count("__hi0_update_ps1"), 1)

    def test_child_interactive_subshell_still_sets_up_aliases_and_prompt(
        self,
    ) -> None:
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": "/tmp",
        }
        child_script = (
            'PS1="$ "\n'
            f'. "{PROFILE_SH}"\n'
            'has_fn="no"; declare -F __hi0_update_ps1 >/dev/null 2>&1 && has_fn="yes"\n'
            "ls_alias=$(alias ls 2>/dev/null || true)\n"
            'printf "%s|%s|%s" "$has_fn" "$PROMPT_COMMAND" "$ls_alias"\n'
        )
        parent_script = (
            'PS1="$ "\n'
            f'. "{PROFILE_SH}"\n'
            f"bash --norc --noprofile -c {shlex.quote(child_script)}\n"
        )
        proc = subprocess.run(
            ["bash", "--norc", "--noprofile", "-c", parent_script],
            check=False,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        has_fn, prompt_cmd, ls_alias = proc.stdout.split("|", 2)
        self.assertEqual(has_fn, "yes")
        self.assertIn("__hi0_update_ps1", prompt_cmd)
        self.assertIn("--color=auto", ls_alias)

    def test_non_git_prompt_and_profile_startup_fork_neither_git_nor_grep(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = os.path.join(tmp, "shims")
            work_dir = os.path.join(tmp, "non-git-dir")
            os.makedirs(shim_dir)
            os.makedirs(work_dir)
            log_file = os.path.join(tmp, "forks.log")
            _make_logging_shim(shim_dir, "git", log_file)
            _make_logging_shim(shim_dir, "grep", log_file)

            env = {
                "PATH": f"{shim_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                "HOME": tmp,
            }
            script = (
                f'cd "{work_dir}"\n'
                'PS1="$ "\n'
                f'. "{PROFILE_SH}"\n'
                f'. "{PROFILE_SH}"\n'
                "__hi0_update_ps1\n"
                "__hi0_update_ps1\n"
                'printf "%s" "$PS1"\n'
            )
            proc = subprocess.run(
                ["bash", "--norc", "--noprofile", "-c", script],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertFalse(
                os.path.exists(log_file),
                f"Expected zero git/grep forks, saw: {_read_if_exists(log_file)}",
            )
            self.assertIn("\\W", proc.stdout)
            self.assertIn("❯", proc.stdout)
            self.assertNotIn("\\033[90m", proc.stdout)

    def test_prompt_git_branch_subdir_detached_head_worktree_and_relative_gitdir(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            real_git = subprocess.run(
                ["which", "git"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            repo_dir = os.path.join(tmp, "repo")
            sub_dir = os.path.join(repo_dir, "a", "b")
            wt_dir = os.path.join(tmp, "wt")
            os.makedirs(sub_dir)

            git_env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": tmp,
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
            }
            subprocess.run(
                [real_git, "init", "-b", "main", repo_dir],
                check=True,
                env=git_env,
                capture_output=True,
            )
            with open(os.path.join(repo_dir, "file.txt"), "w", encoding="utf-8") as f:
                f.write("hello\n")
            subprocess.run(
                [real_git, "-C", repo_dir, "add", "file.txt"],
                check=True,
                env=git_env,
                capture_output=True,
            )
            subprocess.run(
                [real_git, "-C", repo_dir, "commit", "-m", "init"],
                check=True,
                env=git_env,
                capture_output=True,
            )
            short_sha = subprocess.run(
                [real_git, "-C", repo_dir, "rev-parse", "--short=7", "HEAD"],
                check=True,
                env=git_env,
                capture_output=True,
                text=True,
            ).stdout.strip()

            # Create a worktree on branch wt/feature
            subprocess.run(
                [
                    real_git,
                    "-C",
                    repo_dir,
                    "worktree",
                    "add",
                    "-b",
                    "wt/feature",
                    wt_dir,
                ],
                check=True,
                env=git_env,
                capture_output=True,
            )
            wt_sub = os.path.join(wt_dir, "nested")
            os.makedirs(wt_sub)

            # Create a relative gitdir pointer (submodule style) without trailing newline
            rel_repo = os.path.join(tmp, "submod")
            rel_gitdir = os.path.join(tmp, "modules", "submod")
            os.makedirs(rel_repo)
            os.makedirs(rel_gitdir)
            with open(os.path.join(rel_repo, ".git"), "w", encoding="utf-8") as f:
                f.write("gitdir: ../modules/submod")
            with open(os.path.join(rel_gitdir, "HEAD"), "w", encoding="utf-8") as f:
                f.write("ref: refs/heads/sub/branch")

            # Prepare logging git shim so any git fork is recorded
            shim_dir = os.path.join(tmp, "shims")
            os.makedirs(shim_dir)
            log_file = os.path.join(tmp, "git-forks.log")
            _make_logging_shim(shim_dir, "git", log_file)
            run_env = {
                "PATH": f"{shim_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                "HOME": tmp,
            }

            def _run_ps1(cwd: str) -> str:
                script = (
                    f'cd "{cwd}"\n'
                    'PS1="$ "\n'
                    f'. "{PROFILE_SH}"\n'
                    "__hi0_update_ps1\n"
                    'printf "%s" "$PS1"\n'
                )
                proc = subprocess.run(
                    ["bash", "--norc", "--noprofile", "-c", script],
                    check=False,
                    env=run_env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                return proc.stdout

            # 1. Normal repo root and nested subdir -> branch "main", zero git forks
            self.assertIn("main", _run_ps1(repo_dir))
            self.assertIn("main", _run_ps1(sub_dir))

            # 2. Worktree root and nested subdir -> branch "wt/feature", zero git forks
            self.assertIn("wt/feature", _run_ps1(wt_dir))
            self.assertIn("wt/feature", _run_ps1(wt_sub))

            # 3. Relative gitdir without trailing newlines -> branch "sub/branch", zero git forks
            self.assertIn("sub/branch", _run_ps1(rel_repo))

            # 4. Detached HEAD -> 7-char short SHA, zero git forks
            subprocess.run(
                [real_git, "-C", repo_dir, "checkout", "--detach", "HEAD"],
                check=True,
                env=git_env,
                capture_output=True,
            )
            self.assertIn(short_sha, _run_ps1(repo_dir))
            self.assertFalse(
                os.path.exists(log_file),
                f"Expected zero git forks, saw: {_read_if_exists(log_file)}",
            )

            # 5. Fallback when .git exists but HEAD is unparseable -> at most one git call
            weird_repo = os.path.join(tmp, "weird")
            os.makedirs(os.path.join(weird_repo, ".git"))
            with open(
                os.path.join(weird_repo, ".git", "HEAD"), "w", encoding="utf-8"
            ) as f:
                f.write("ref: refs/heads/.invalid\n")
            os.unlink(os.path.join(weird_repo, ".git", "HEAD"))
            with open(
                os.path.join(weird_repo, ".git", "HEAD"), "w", encoding="utf-8"
            ) as f:
                f.write("ref: refs/other/custom\n")
            _run_ps1(weird_repo)
            with open(log_file, encoding="utf-8") as f:
                fallback_calls = [line for line in f.read().splitlines() if line]
            self.assertEqual(len(fallback_calls), 1)

    def test_gpu_json_pure_sh_parser_variants_and_gsk_renderer_skip(
        self,
    ) -> None:
        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            entry_text = f.read()
        with open(PROFILE_SH, encoding="utf-8") as f:
            profile_text = f.read()

        entry_block = re.search(
            r"(_hi0_gpu_active=0\n.*?unset _hi0_gpu_active)",
            entry_text,
            re.DOTALL,
        )
        profile_block = re.search(
            r"(_hi0_gpu_active=0\n.*?unset _hi0_gpu_active)",
            profile_text,
            re.DOTALL,
        )
        assert entry_block is not None
        assert profile_block is not None
        self.assertNotIn("grep", entry_block.group(1))
        self.assertNotIn("grep", profile_block.group(1))

        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = os.path.join(tmp, "shims")
            os.makedirs(shim_dir)
            log_file = os.path.join(tmp, "grep.log")
            _make_logging_shim(shim_dir, "grep", log_file)
            gpu_json = os.path.join(tmp, "gpu.json")

            def _eval(snippet: str, extra_env: dict[str, str] | None = None) -> str:
                patched = snippet.replace("/run/hi0-gui/gpu.json", gpu_json)
                env = {
                    "PATH": f"{shim_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                    "HOME": tmp,
                }
                if extra_env:
                    env.update(extra_env)
                proc = subprocess.run(
                    [
                        "sh",
                        "-eu",
                        "-c",
                        f'{patched}\nprintf "%s" "${{GSK_RENDERER-UNSET}}"',
                    ],
                    check=False,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                return proc.stdout

            cases = [
                ('{"available":true,"active":true,"backend":"d3d12"}', "UNSET"),
                ('{\n  "active" :   true  \n}', "UNSET"),
                ('{"active":trueish}', "cairo"),
                (json.dumps({"active": False}), "cairo"),
            ]
            for payload, expected in cases:
                with open(gpu_json, "w", encoding="utf-8") as f:
                    f.write(payload)
                for label, snippet in (
                    ("entrypoint", entry_block.group(1)),
                    ("profile", profile_block.group(1)),
                ):
                    self.assertEqual(
                        _eval(snippet),
                        expected,
                        f"{label} failed on payload {payload!r}",
                    )

            # Profile skips reading gpu.json when GSK_RENDERER is already set
            self.assertEqual(
                _eval(profile_block.group(1), {"GSK_RENDERER": "gl"}),
                "gl",
            )
            self.assertFalse(os.path.exists(log_file))

    def test_vm_driver_clean_shell_prompt_syntax_guard_and_git_lookup(
        self,
    ) -> None:
        prompt_sh = _extract_vm_driver_prompt_sh()
        self.assertIn("_HI0_PROMPT_LOADED", prompt_sh)
        self.assertNotIn("git symbolic-ref", prompt_sh)

        with tempfile.TemporaryDirectory() as tmp:
            prompt_file = os.path.join(tmp, "hi0-prompt.sh")
            with open(prompt_file, "w", encoding="utf-8") as f:
                f.write(prompt_sh)

            syntax = subprocess.run(
                ["sh", "-n", prompt_file],
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(syntax.returncode, 0, syntax.stderr)

            shim_dir = os.path.join(tmp, "shims")
            work_dir = os.path.join(tmp, "plain")
            os.makedirs(shim_dir)
            os.makedirs(work_dir)
            log_file = os.path.join(tmp, "vm-git.log")
            _make_logging_shim(shim_dir, "git", log_file)

            # Fake git repo with detached HEAD (no trailing newline)
            fake_repo = os.path.join(tmp, "fake-repo")
            os.makedirs(os.path.join(fake_repo, ".git"))
            with open(
                os.path.join(fake_repo, ".git", "HEAD"), "w", encoding="utf-8"
            ) as f:
                f.write("a83c4fac2d7bc803e0da68c3024fc03d72774326")

            env = {
                "PATH": f"{shim_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                "HOME": tmp,
            }
            script = (
                f'cd "{work_dir}"\n'
                'PS1="$ "\n'
                f'. "{prompt_file}"\n'
                f'. "{prompt_file}"\n'
                "__hi0_update_ps1\n"
                'ps1_plain="$PS1"\n'
                f'cd "{fake_repo}"\n'
                "__hi0_update_ps1\n"
                'ps1_detached="$PS1"\n'
                'exported="no"\n'
                'if env | grep -q "^_HI0_PROMPT_LOADED="; then exported="yes"; fi\n'
                'printf "%s|%s|%s|%s" "$exported" "$PROMPT_COMMAND" "$ps1_plain" "$ps1_detached"\n'
            )
            proc = subprocess.run(
                ["bash", "--norc", "--noprofile", "-c", script],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            exported, prompt_cmd, ps1_plain, ps1_detached = proc.stdout.split("|", 3)
            self.assertEqual(exported, "no")
            self.assertEqual(prompt_cmd.count("__hi0_update_ps1"), 1)
            self.assertNotIn("\\033[90m", ps1_plain)
            self.assertIn("a83c4fa", ps1_detached)
            self.assertFalse(os.path.exists(log_file))


if __name__ == "__main__":
    unittest.main()
