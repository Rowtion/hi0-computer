use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::{
    ensure_hub_child_started, make_test_hub_state, shutdown_hub, spawn_dummy_long_lived_child,
    wait_for_hub_readiness, HubReadinessOutcome, HubSpawnTransition, HubStatusProbe,
};

#[test]
fn readiness_wait_defers_blocking_probe_until_slow_listening_signal_arrives() {
    let hub_state = make_test_hub_state(18141);
    let spawn_lock = Mutex::new(());
    let terminating = Arc::new(AtomicBool::new(false));
    let transition = ensure_hub_child_started(
        &hub_state,
        &spawn_lock,
        &terminating,
        None,
        |_port, _token| Ok(spawn_dummy_long_lived_child()),
        |_stdout| {},
    )
    .expect("spawn should succeed");
    let gen = match transition {
        HubSpawnTransition::Spawned { generation, .. } => generation,
        other => panic!("expected Spawned, got {other:?}"),
    };

    let expected_probe = HubStatusProbe {
        needs_onboarding: false,
        auth_required: true,
    };
    let hub_listening = Arc::new(AtomicBool::new(false));
    let signal = Arc::clone(&hub_state.lock().unwrap().listening_signal);
    let notify_signal = Arc::clone(&signal);
    let mark_listening = Arc::clone(&hub_listening);

    // Signal arrives after multiple 25ms poll intervals (at ~90ms), well within the 200ms fallback
    let notifier = thread::spawn(move || {
        thread::sleep(Duration::from_millis(90));
        mark_listening.store(true, Ordering::SeqCst);
        notify_signal.notify();
    });

    let probe_calls = AtomicUsize::new(0);
    let premature_probes = AtomicUsize::new(0);
    let started = Instant::now();
    let outcome = wait_for_hub_readiness(
        18141,
        Some(gen),
        &hub_state,
        &terminating,
        &signal,
        24,
        Duration::from_millis(25),
        true,
        |_port| {
            probe_calls.fetch_add(1, Ordering::SeqCst);
            if !hub_listening.load(Ordering::SeqCst) {
                premature_probes.fetch_add(1, Ordering::SeqCst);
                // Simulate a blocking Winsock connect_timeout on a closed loopback port
                thread::sleep(Duration::from_millis(400));
                return None;
            }
            Some(expected_probe)
        },
    );
    notifier.join().unwrap();

    assert_eq!(outcome, HubReadinessOutcome::Ready(expected_probe));
    assert_eq!(
        premature_probes.load(Ordering::SeqCst),
        0,
        "must not invoke blocking TCP probe before listening signal arrives"
    );
    assert_eq!(probe_calls.load(Ordering::SeqCst), 1);
    assert!(
        started.elapsed() < Duration::from_millis(350),
        "expected readiness shortly after 90ms signal without 400ms connect stall, elapsed={:?}",
        started.elapsed()
    );

    shutdown_hub(&hub_state);
}

#[test]
fn readiness_wait_falls_back_to_periodic_probing_when_no_signal_arrives() {
    let hub_state = make_test_hub_state(18142);
    let spawn_lock = Mutex::new(());
    let terminating = Arc::new(AtomicBool::new(false));
    let transition = ensure_hub_child_started(
        &hub_state,
        &spawn_lock,
        &terminating,
        None,
        |_port, _token| Ok(spawn_dummy_long_lived_child()),
        |_stdout| {},
    )
    .expect("spawn should succeed");
    let gen = match transition {
        HubSpawnTransition::Spawned { generation, .. } => generation,
        other => panic!("expected Spawned, got {other:?}"),
    };

    let expected_probe = HubStatusProbe {
        needs_onboarding: true,
        auth_required: false,
    };
    let signal = Arc::clone(&hub_state.lock().unwrap().listening_signal);
    let probe_calls = AtomicUsize::new(0);
    let started = Instant::now();
    let first_probe_at = Mutex::new(None::<Duration>);

    // 15 attempts * 20ms => fallback window = (15 / 3) * 20ms = 100ms
    let outcome = wait_for_hub_readiness(
        18142,
        Some(gen),
        &hub_state,
        &terminating,
        &signal,
        15,
        Duration::from_millis(20),
        true,
        |_port| {
            let mut first = first_probe_at.lock().unwrap();
            if first.is_none() {
                *first = Some(started.elapsed());
            }
            let n = probe_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if n >= 2 {
                Some(expected_probe)
            } else {
                None
            }
        },
    );

    assert_eq!(outcome, HubReadinessOutcome::Ready(expected_probe));
    assert_eq!(probe_calls.load(Ordering::SeqCst), 2);
    let first_elapsed = first_probe_at
        .lock()
        .unwrap()
        .expect("fallback probe should have run");
    assert!(
        first_elapsed >= Duration::from_millis(80),
        "expected probing to wait for bounded fallback window (~100ms), first_probe={first_elapsed:?}"
    );

    shutdown_hub(&hub_state);
}

#[test]
fn readiness_wait_cancels_immediately_when_child_exits_during_signal_wait() {
    let hub_state = make_test_hub_state(18143);
    let spawn_lock = Mutex::new(());
    let terminating = Arc::new(AtomicBool::new(false));
    let transition = ensure_hub_child_started(
        &hub_state,
        &spawn_lock,
        &terminating,
        None,
        |_port, _token| Ok(spawn_dummy_long_lived_child()),
        |_stdout| {},
    )
    .expect("spawn should succeed");
    let gen1 = match transition {
        HubSpawnTransition::Spawned { generation, .. } => generation,
        other => panic!("expected Spawned, got {other:?}"),
    };

    // Case 1: Crash monitor clears guard.child and notifies listening_signal
    let signal1 = Arc::clone(&hub_state.lock().unwrap().listening_signal);
    let state_for_crash = Arc::clone(&hub_state);
    let crash_thread = thread::spawn(move || {
        thread::sleep(Duration::from_millis(25));
        let child = {
            let mut guard = state_for_crash.lock().unwrap();
            let child = guard.child.take();
            guard.shell_owns_hub = false;
            guard.loaded = false;
            guard.listening_signal.notify();
            child
        };
        if let Some(mut ch) = child {
            let _ = ch.kill();
            let _ = ch.wait();
        }
    });

    let probe_calls_1 = AtomicUsize::new(0);
    let start_1 = Instant::now();
    let outcome_1 = wait_for_hub_readiness(
        18143,
        Some(gen1),
        &hub_state,
        &terminating,
        &signal1,
        20,
        Duration::from_secs(1),
        true,
        |_port| {
            probe_calls_1.fetch_add(1, Ordering::SeqCst);
            None
        },
    );
    crash_thread.join().unwrap();
    assert_eq!(outcome_1, HubReadinessOutcome::Cancelled);
    assert_eq!(probe_calls_1.load(Ordering::SeqCst), 0);
    assert!(start_1.elapsed() < Duration::from_millis(500));

    // Case 2: Child process exits and stdout EOF notifies listening_signal before guard.child is cleared
    let transition2 = ensure_hub_child_started(
        &hub_state,
        &spawn_lock,
        &terminating,
        None,
        |_port, _token| Ok(spawn_dummy_long_lived_child()),
        |_stdout| {},
    )
    .expect("second spawn should succeed");
    let gen2 = match transition2 {
        HubSpawnTransition::Spawned { generation, .. } => generation,
        other => panic!("expected Spawned, got {other:?}"),
    };
    let signal2 = Arc::clone(&hub_state.lock().unwrap().listening_signal);
    let state_for_eof = Arc::clone(&hub_state);
    let eof_thread = thread::spawn(move || {
        thread::sleep(Duration::from_millis(25));
        let sig = {
            let mut guard = state_for_eof.lock().unwrap();
            if let Some(ref mut ch) = guard.child {
                let _ = ch.kill();
                let _ = ch.wait();
            }
            Arc::clone(&guard.listening_signal)
        };
        sig.notify();
    });

    let probe_calls_2 = AtomicUsize::new(0);
    let start_2 = Instant::now();
    let outcome_2 = wait_for_hub_readiness(
        18143,
        Some(gen2),
        &hub_state,
        &terminating,
        &signal2,
        20,
        Duration::from_secs(1),
        true,
        |_port| {
            probe_calls_2.fetch_add(1, Ordering::SeqCst);
            None
        },
    );
    eof_thread.join().unwrap();
    assert_eq!(outcome_2, HubReadinessOutcome::Cancelled);
    assert_eq!(
        probe_calls_2.load(Ordering::SeqCst),
        0,
        "must not probe a dead process after stdout EOF wakeup"
    );
    assert!(start_2.elapsed() < Duration::from_millis(500));

    shutdown_hub(&hub_state);
}

#[test]
fn readiness_wait_reused_running_probes_immediately_without_signal_wait() {
    let hub_state = make_test_hub_state(18144);
    let spawn_lock = Mutex::new(());
    let terminating = Arc::new(AtomicBool::new(false));
    let transition = ensure_hub_child_started(
        &hub_state,
        &spawn_lock,
        &terminating,
        None,
        |_port, _token| Ok(spawn_dummy_long_lived_child()),
        |_stdout| {},
    )
    .expect("spawn should succeed");
    let gen = match transition {
        HubSpawnTransition::Spawned { generation, .. } => generation,
        other => panic!("expected Spawned, got {other:?}"),
    };

    let expected_probe = HubStatusProbe {
        needs_onboarding: false,
        auth_required: true,
    };
    let signal = Arc::clone(&hub_state.lock().unwrap().listening_signal);
    let probe_calls = AtomicUsize::new(0);
    let started = Instant::now();
    let outcome = wait_for_hub_readiness(
        18144,
        Some(gen),
        &hub_state,
        &terminating,
        &signal,
        10,
        Duration::from_secs(1),
        false,
        |_port| {
            probe_calls.fetch_add(1, Ordering::SeqCst);
            Some(expected_probe)
        },
    );

    assert_eq!(outcome, HubReadinessOutcome::Ready(expected_probe));
    assert_eq!(probe_calls.load(Ordering::SeqCst), 1);
    assert!(started.elapsed() < Duration::from_millis(200));

    shutdown_hub(&hub_state);
}
