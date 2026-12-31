use super::*;
use crate::runtime::resolve_updates_root_dir;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread;

fn setup_test_tree(label: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf, PathBuf) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let base = env::temp_dir().join(format!(
        "hi0-update-handoff-{label}-{}-{nanos}",
        std::process::id()
    ));
    let updates_root = base.join("downloads").join("updates");
    let stage_dir = updates_root.join("hi0-win-update-stage-abc123");
    let install_dir = base.join("ProgramFiles").join("Hi0");
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::create_dir_all(&install_dir).unwrap();
    let staged_exe = stage_dir.join("Hi0-0.4.2-setup.exe");
    fs::write(&staged_exe, b"MZ_SETUP").unwrap();
    fs::write(install_dir.join("Hi0.exe"), b"MZ_SHELL").unwrap();
    (base, updates_root, stage_dir, staged_exe, install_dir)
}

#[test]
fn pending_handoff_path_honors_hi0_data_dir_matching_updates_root() {
    let fallback = Path::new("/fallback/Hi0");
    assert_eq!(
        resolve_pending_update_handoff_path(Some("  /custom/hi0-data  "), fallback),
        Path::new("/custom/hi0-data").join("pending-update.json")
    );
    assert_eq!(
        resolve_updates_root_dir(Some("  /custom/hi0-data  "), fallback),
        Path::new("/custom/hi0-data")
            .join("downloads")
            .join("updates")
    );
    assert_eq!(
        resolve_pending_update_handoff_path(Some("   "), fallback),
        fallback.join("pending-update.json")
    );
    assert_eq!(
        resolve_pending_update_handoff_path(None, fallback),
        fallback.join("pending-update.json")
    );
}

#[test]
fn custom_hi0_data_dir_places_handoff_and_updates_root_together_and_validates() {
    let (base, _updates_root, stage_dir, staged_exe, install_dir) = setup_test_tree("custom-dir");
    let custom_dir_str = base.to_string_lossy().into_owned();
    let fallback = env::temp_dir().join("unused-fallback");

    let handoff_path = resolve_pending_update_handoff_path(Some(&custom_dir_str), &fallback);
    let updates_root = resolve_updates_root_dir(Some(&custom_dir_str), &fallback);
    assert_eq!(handoff_path, base.join("pending-update.json"));
    assert_eq!(updates_root, base.join("downloads").join("updates"));

    let now_ms = 1_700_000_000_000u64;
    let payload = serde_json::json!({
        "stagedExePath": staged_exe.to_string_lossy(),
        "stagingRootDir": stage_dir.to_string_lossy(),
        "targetInstallDir": install_dir.to_string_lossy(),
        "shellPid": 5555u32,
        "createdAt": now_ms - 1_000
    })
    .to_string();
    fs::write(&handoff_path, payload).unwrap();

    let mut logs = Vec::new();
    let validated =
        consume_pending_update_handoff_from(&handoff_path, 5555, &updates_root, now_ms, |m| {
            logs.push(m.to_string());
        })
        .expect("custom HI0_DATA_DIR handoff should validate");
    assert_eq!(validated.shell_pid, 5555);
    assert!(logs.is_empty());
    assert!(
        !handoff_path.exists(),
        "pending-update.json should be removed after consumption"
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn consume_logs_structured_errors_before_cleaning_stale_handoff_files() {
    let (base, updates_root, stage_dir, staged_exe, install_dir) = setup_test_tree("errors");
    let handoff_path = base.join("pending-update.json");
    let now_ms = 1_700_000_000_000u64;

    // 1. Missing file
    let mut logs = Vec::new();
    let err =
        consume_pending_update_handoff_from(&handoff_path, 4242, &updates_root, now_ms, |m| {
            logs.push(m.to_string());
        })
        .unwrap_err();
    assert!(matches!(err, UpdateHandoffError::MissingFile { .. }));
    assert!(logs.iter().any(|l| l.contains("not found")));

    // 2. Malformed JSON: file exists during logging and is cleaned up afterwards
    fs::write(&handoff_path, "{not-valid-json").unwrap();
    let mut existed_during_log = false;
    let mut logs = Vec::new();
    let err =
        consume_pending_update_handoff_from(&handoff_path, 4242, &updates_root, now_ms, |m| {
            existed_during_log = handoff_path.exists();
            logs.push(m.to_string());
        })
        .unwrap_err();
    assert!(matches!(err, UpdateHandoffError::MalformedJson { .. }));
    assert!(
        existed_during_log,
        "pending-update.json must not be deleted before logging its failure state"
    );
    assert!(
        !handoff_path.exists(),
        "stale handoff file must be cleaned up after failure"
    );
    assert!(logs.iter().any(|l| l.contains("malformed")));

    // 3. PID mismatch
    let pid_mismatch_json = serde_json::json!({
        "stagedExePath": staged_exe.to_string_lossy(),
        "stagingRootDir": stage_dir.to_string_lossy(),
        "targetInstallDir": install_dir.to_string_lossy(),
        "shellPid": 1111u32,
        "createdAt": now_ms - 1_000
    })
    .to_string();
    fs::write(&handoff_path, pid_mismatch_json).unwrap();
    let mut logs = Vec::new();
    let err =
        consume_pending_update_handoff_from(&handoff_path, 4242, &updates_root, now_ms, |m| {
            logs.push(m.to_string());
        })
        .unwrap_err();
    assert_eq!(
        err,
        UpdateHandoffError::ShellPidMismatch {
            expected: 4242,
            actual: Some(1111)
        }
    );
    assert!(!handoff_path.exists());
    assert!(logs.iter().any(|l| l.contains("shell_pid mismatch")));

    // 4. Expired handoff
    let expired_json = serde_json::json!({
        "stagedExePath": staged_exe.to_string_lossy(),
        "stagingRootDir": stage_dir.to_string_lossy(),
        "targetInstallDir": install_dir.to_string_lossy(),
        "shellPid": 4242u32,
        "createdAt": now_ms - 301_000
    })
    .to_string();
    fs::write(&handoff_path, expired_json).unwrap();
    let mut logs = Vec::new();
    let err =
        consume_pending_update_handoff_from(&handoff_path, 4242, &updates_root, now_ms, |m| {
            logs.push(m.to_string());
        })
        .unwrap_err();
    assert!(matches!(err, UpdateHandoffError::Expired { .. }));
    assert!(!handoff_path.exists());
    assert!(logs.iter().any(|l| l.contains("expired")));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn prepare_quit_for_update_fails_before_teardown_when_runner_copy_fails() {
    let handoff = ValidatedUpdateHandoff {
        staged_exe_path: PathBuf::from("/tmp/stage/Hi0-0.4.2-setup.exe"),
        staging_root_dir: PathBuf::from("/tmp/stage"),
        target_install_dir: PathBuf::from("/tmp/install"),
        shell_pid: 4242,
        created_at: 1_700_000_000_000,
    };
    let mut logs = Vec::new();
    let err = prepare_quit_for_update_with(
        || Ok(handoff),
        |_| {
            Err(std::io::Error::new(
                ErrorKind::PermissionDenied,
                "access denied copying hi0-updater.exe",
            ))
        },
        |m| logs.push(m.to_string()),
    )
    .unwrap_err();
    assert!(matches!(err, QuitForUpdatePrepError::PrepareRunner(_)));
    assert!(err.to_string().contains("access denied"));
    assert!(logs
        .iter()
        .any(|l| l.contains("failed to prepare staged updater runner")));
}

#[test]
fn post_teardown_spawn_failure_logs_displays_dialog_and_relaunches_hi0() {
    let prepared = PreparedUpdateHandoff {
        handoff: ValidatedUpdateHandoff {
            staged_exe_path: PathBuf::from("/tmp/stage/Hi0-0.4.2-setup.exe"),
            staging_root_dir: PathBuf::from("/tmp/stage"),
            target_install_dir: PathBuf::from("/tmp/install"),
            shell_pid: 4242,
            created_at: 1_700_000_000_000,
        },
        runner: PreparedUpdateRunner {
            runner_exe_path: PathBuf::from("/tmp/stage/hi0-updater.exe"),
            manifest_path: PathBuf::from("/tmp/stage/update-handoff.json"),
        },
    };
    let mut logs = Vec::new();
    let mut dialog_shown = false;
    let mut relaunched_dir: Option<PathBuf> = None;

    complete_quit_for_update_after_teardown_with(
        &prepared,
        "en",
        |_| {
            Err(std::io::Error::new(
                ErrorKind::PermissionDenied,
                "blocked by antivirus",
            ))
        },
        |m| logs.push(m.to_string()),
        |title, msg| {
            dialog_shown = true;
            assert!(title.contains("Update Failed"));
            assert!(msg.contains("blocked by antivirus"));
            true
        },
        |dir| {
            relaunched_dir = Some(dir.to_path_buf());
            Ok(())
        },
    );

    assert!(dialog_shown, "native error dialog must be displayed");
    assert_eq!(relaunched_dir, Some(PathBuf::from("/tmp/install")));
    assert!(logs
        .iter()
        .any(|l| l.contains("failed to spawn detached updater runner")
            && l.contains("blocked by antivirus")));
    assert!(logs
        .iter()
        .any(|l| l.contains("relaunched Hi0.exe after updater spawn failure")));
}

#[test]
fn sync_shell_pid_with_hub_posts_token_and_pid() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 2048];
        let n = stream.read(&mut buf).unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).into_owned();
        let response =
            "HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}";
        stream.write_all(response.as_bytes()).unwrap();
        req
    });

    sync_shell_pid_with_hub(port, "test-session-token-1234", 98765).expect("sync should succeed");
    let raw_req = server.join().unwrap();
    assert!(raw_req.starts_with("POST /api/system/shell-pid HTTP/1.1\r\n"));
    assert!(raw_req.contains("X-Hi0-Session-Token: test-session-token-1234\r\n"));
    assert!(raw_req.ends_with("{\"shellPid\":98765}"));
}
