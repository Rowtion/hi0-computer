use super::*;

#[test]
fn builds_inno_setup_parameters_without_trailing_slash_or_runas() {
    let params = build_inno_setup_parameters(r"C:\Program Files\Hi0\");
    assert_eq!(
        params,
        r#"/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="C:\Program Files\Hi0" /RELAUNCH"#
    );

    let verbatim = build_inno_setup_parameters(r"\\?\C:\Program Files\Hi0\");
    assert_eq!(
        verbatim,
        r#"/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="C:\Program Files\Hi0" /RELAUNCH"#
    );
}

#[test]
fn strips_windows_verbatim_prefixes() {
    assert_eq!(
        strip_win_verbatim_prefix(Path::new(r"\\?\C:\Users\alice\AppData\Local\Hi0")),
        PathBuf::from(r"C:\Users\alice\AppData\Local\Hi0")
    );
    assert_eq!(
        strip_win_verbatim_prefix(Path::new(r"\\?\UNC\server\share\Hi0")),
        PathBuf::from(r"\\server\share\Hi0")
    );
    assert_eq!(
        strip_win_verbatim_prefix(Path::new(r"C:\Program Files\Hi0")),
        PathBuf::from(r"C:\Program Files\Hi0")
    );
}

#[test]
fn parses_manifest_argument_forms() {
    assert_eq!(
        parse_manifest_arg(&[
            "hi0-updater.exe".into(),
            "--manifest".into(),
            r"C:\stage\update-handoff.json".into()
        ]),
        Some(PathBuf::from(r"C:\stage\update-handoff.json"))
    );
    assert_eq!(
        parse_manifest_arg(&[
            "hi0-updater.exe".into(),
            r"--manifest=C:\stage\update-handoff.json".into()
        ]),
        Some(PathBuf::from(r"C:\stage\update-handoff.json"))
    );
    assert_eq!(parse_manifest_arg(&["hi0-updater.exe".into()]), None);
}

#[test]
fn classifies_shell_exit_wait_results_and_formats_log_messages() {
    assert_eq!(SHELL_EXIT_WAIT_TIMEOUT_MS, 30_000);

    let exited =
        classify_shell_exit_wait_result(WIN32_WAIT_OBJECT_0, 0, SHELL_EXIT_WAIT_TIMEOUT_MS);
    assert_eq!(exited, ShellExitWaitOutcome::Exited);
    assert!(exited.can_launch_installer());
    assert_eq!(exited.format_log_message(Some(1234)), None);

    let timed_out =
        classify_shell_exit_wait_result(WIN32_WAIT_TIMEOUT, 0, SHELL_EXIT_WAIT_TIMEOUT_MS);
    assert_eq!(
        timed_out,
        ShellExitWaitOutcome::TimedOut {
            timeout_ms: SHELL_EXIT_WAIT_TIMEOUT_MS,
        }
    );
    assert!(!timed_out.can_launch_installer());
    let timeout_msg = timed_out
        .format_log_message(Some(4321))
        .expect("timed out should format a log message");
    assert!(timeout_msg.contains("30s (30000ms)"));
    assert!(timeout_msg.contains("4321"));
    assert!(timeout_msg.contains("aborting installer launch"));

    let failed = classify_shell_exit_wait_result(WIN32_WAIT_FAILED, 6, SHELL_EXIT_WAIT_TIMEOUT_MS);
    assert_eq!(failed, ShellExitWaitOutcome::WaitFailed { win32_error: 6 });
    assert!(!failed.can_launch_installer());
    let failed_msg = failed
        .format_log_message(Some(4321))
        .expect("wait failure should format a log message");
    assert!(failed_msg.contains("win32=6"));
    assert!(failed_msg.contains("4321"));
    assert!(failed_msg.contains("aborting installer launch"));

    // Unexpected wait results (e.g. WAIT_ABANDONED = 0x80) also abort installer launch.
    let abandoned = classify_shell_exit_wait_result(0x0000_0080, 0, SHELL_EXIT_WAIT_TIMEOUT_MS);
    assert_eq!(
        abandoned,
        ShellExitWaitOutcome::WaitFailed { win32_error: 0 }
    );
    assert!(!abandoned.can_launch_installer());
}

#[test]
fn decides_com_uninitialize_and_formats_com_init_warnings() {
    assert!(should_uninitialize_com(HRESULT_S_OK));
    assert!(should_uninitialize_com(HRESULT_S_FALSE));
    assert_eq!(format_com_init_warning(HRESULT_S_OK), None);
    assert_eq!(format_com_init_warning(HRESULT_S_FALSE), None);

    assert!(!should_uninitialize_com(HRESULT_RPC_E_CHANGED_MODE));
    let changed_mode_msg = format_com_init_warning(HRESULT_RPC_E_CHANGED_MODE)
        .expect("RPC_E_CHANGED_MODE should produce a warning");
    assert!(changed_mode_msg.contains("RPC_E_CHANGED_MODE"));
    assert!(changed_mode_msg.contains("0x80010106"));
    assert!(changed_mode_msg.contains("skipping CoUninitialize"));

    let e_outofmemory = 0x8007_000E_u32 as i32;
    assert!(!should_uninitialize_com(e_outofmemory));
    let err_msg = format_com_init_warning(e_outofmemory)
        .expect("generic COM failure should produce a warning");
    assert!(err_msg.contains("0x8007000E"));
    assert!(err_msg.contains("skipping CoUninitialize"));
}

#[test]
fn classifies_installer_outcomes_and_formats_update_log_entries() {
    let exe = Path::new(r"C:\stage\Hi0-0.4.1-setup.exe");
    assert!(!InstallerOutcome::Succeeded.needs_recovery_relaunch());
    assert!(InstallerOutcome::Succeeded.should_cleanup_staging());

    let cancelled = InstallerOutcome::UserCancelled {
        win32_error: WIN32_ERROR_CANCELLED,
    };
    assert!(cancelled.needs_recovery_relaunch());
    assert!(cancelled.should_cleanup_staging());
    let msg = cancelled.format_log_message(exe);
    assert!(msg.contains("ERROR_CANCELLED"));
    assert!(msg.contains("1223"));
    assert!(msg.contains("relaunching previous Hi0.exe"));

    let launch_failed = InstallerOutcome::LaunchFailed { win32_error: 5 };
    assert!(launch_failed.needs_recovery_relaunch());
    assert!(launch_failed.should_cleanup_staging());

    assert!(InstallerOutcome::MissingInstaller.needs_recovery_relaunch());
    assert!(InstallerOutcome::MissingInstaller.should_cleanup_staging());

    let non_zero = InstallerOutcome::NonZeroExit { exit_code: 5 };
    assert!(non_zero.needs_recovery_relaunch());
    assert!(non_zero.should_cleanup_staging());
    let msg = non_zero.format_log_message(exe);
    assert!(msg.contains("non-zero code 5"));
    assert!(msg.contains("relaunching previous Hi0.exe"));

    let timed_out = InstallerOutcome::TimedOut {
        timeout_ms: INSTALLER_WAIT_TIMEOUT_MS,
    };
    assert_eq!(INSTALLER_WAIT_TIMEOUT_MS, 300_000);
    assert!(!timed_out.needs_recovery_relaunch());
    assert!(!timed_out.should_cleanup_staging());
    let timeout_msg = timed_out.format_log_message(exe);
    assert!(timeout_msg.contains("timed out after 300s (300000ms)"));
    assert!(timeout_msg.contains("installer may still be running"));
    assert!(timeout_msg.contains("skipping recovery relaunch and staging cleanup"));
    assert!(!timeout_msg.contains("relaunching previous Hi0.exe"));

    assert_eq!(
        classify_installer_wait_result(WIN32_WAIT_TIMEOUT, None, 0, INSTALLER_WAIT_TIMEOUT_MS,),
        InstallerOutcome::TimedOut {
            timeout_ms: INSTALLER_WAIT_TIMEOUT_MS,
        }
    );
    assert_eq!(
        classify_installer_wait_result(WIN32_WAIT_OBJECT_0, Some(0), 0, INSTALLER_WAIT_TIMEOUT_MS,),
        InstallerOutcome::Succeeded
    );
    assert_eq!(
        classify_installer_wait_result(WIN32_WAIT_OBJECT_0, Some(5), 0, INSTALLER_WAIT_TIMEOUT_MS,),
        InstallerOutcome::NonZeroExit { exit_code: 5 }
    );
    assert_eq!(
        classify_installer_wait_result(WIN32_WAIT_OBJECT_0, None, 42, INSTALLER_WAIT_TIMEOUT_MS,),
        InstallerOutcome::LaunchFailed { win32_error: 42 }
    );
    assert_eq!(
        classify_installer_wait_result(WIN32_WAIT_FAILED, None, 6, INSTALLER_WAIT_TIMEOUT_MS,),
        InstallerOutcome::LaunchFailed { win32_error: 6 }
    );

    assert_eq!(format_utc_timestamp(0), "1970-01-01T00:00:00Z");
    assert_eq!(format_utc_timestamp(1_700_000_000), "2023-11-14T22:13:20Z");
}

#[test]
fn appends_timestamped_lines_to_update_log_and_cleans_staged_files() {
    let base = env::temp_dir().join(format!("hi0-updater-unit-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(&base).unwrap();

    let log_path = base.join("logs").join("update.log");
    append_update_log_at(&log_path, "test cancellation error");
    let content = fs::read_to_string(&log_path).unwrap();
    assert!(content.contains("test cancellation error"));
    assert!(content.starts_with('[') && content.contains("Z] "));

    let stage_dir = base.join("hi0-win-update-stage-abc");
    fs::create_dir_all(&stage_dir).unwrap();
    let staged_exe = stage_dir.join("Hi0-0.4.1-setup.exe");
    let manifest = stage_dir.join("update-handoff.json");
    fs::write(&staged_exe, b"MZ_STUB").unwrap();
    fs::write(&manifest, b"{}").unwrap();

    cleanup_staging_and_schedule_self_delete(&staged_exe, &manifest, &stage_dir);
    assert!(!staged_exe.exists());
    assert!(!manifest.exists());
    assert!(!stage_dir.exists());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn builds_outer_quoted_self_delete_raw_arg_with_unescaped_env_quotes() {
    let raw_arg = build_self_delete_cmd_raw_arg();
    assert!(
        raw_arg.starts_with('"') && raw_arg.ends_with('"'),
        "cmd.exe /S /C raw_arg must be wrapped in outer double quotes: {raw_arg}"
    );
    assert!(
        !raw_arg.contains(r#"\""#),
        "raw_arg must not contain backslash-escaped quotes: {raw_arg}"
    );
    assert_eq!(
        raw_arg,
        "\"ping -n 3 127.0.0.1 >nul & del /F /Q \"%HI0_CLEANUP_EXE%\" >nul 2>&1 & rmdir /S /Q \"%HI0_CLEANUP_DIR%\" >nul 2>&1\""
    );
}

#[cfg(windows)]
#[test]
fn self_delete_cmd_removes_temp_file_and_dir_with_spaces() {
    let base = env::temp_dir().join(format!(
        "hi0 updater self delete test {}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&base);
    let stage_dir = base.join("stage dir with spaces");
    fs::create_dir_all(&stage_dir).unwrap();

    let dummy_exe = stage_dir.join("hi0-updater.exe");
    fs::write(&dummy_exe, b"MZ_STUB").unwrap();

    let clean_exe = strip_win_verbatim_prefix(&dummy_exe);
    let clean_stage = strip_win_verbatim_prefix(&stage_dir);
    let mut child = spawn_self_delete_command(&clean_exe, &clean_stage).unwrap();
    let status = child.wait().unwrap();
    assert!(
        status.success(),
        "cmd.exe self-delete exited unsuccessfully: {status}"
    );
    assert!(
        !dummy_exe.exists(),
        "expected dummy updater executable to be removed"
    );
    assert!(
        !stage_dir.exists(),
        "expected staging directory with spaces to be removed"
    );

    let _ = fs::remove_dir_all(&base);
}
