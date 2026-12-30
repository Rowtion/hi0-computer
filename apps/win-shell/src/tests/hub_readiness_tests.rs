use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::{
    ensure_hub_child_started, make_test_hub_state, shutdown_hub, spawn_dummy_long_lived_child,
    wait_for_hub_readiness, HubReadinessOutcome, HubSpawnTransition, HubStatusProbe,
};

#[test]
fn slow_start_signal_after_poll_interval_skips_blocking_premature_probe() {
    let hub_state = make_test_hub_state(18130);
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
    let is_listening = Arc::new(AtomicBool::new(false));

    // Emit listening signal well after poll_interval (20ms) to simulate a slow Node.js bind.
    let notify_signal = Arc::clone(&signal);
    let listening_bg = Arc::clone(&is_listening);
    let notifier = thread::spawn(move || {
        thread::sleep(Duration::from_millis(80));
        listening_bg.store(true, Ordering::SeqCst);
        notify_signal.notify();
    });

    let probe_calls = AtomicUsize::new(0);
    let premature_probes = AtomicUsize::new(0);
    let started = Instant::now();
    let outcome = wait_for_hub_readiness(
        18130,
        Some(gen),
        &hub_state,
        &terminating,
        &signal,
        40,
        Duration::from_millis(20),
        true,
        |_port| {
            probe_calls.fetch_add(1, Ordering::SeqCst);
            if !is_listening.load(Ordering::SeqCst) {
                // Simulate a 900ms blocking Winsock loopback connect on a closed port.
                premature_probes.fetch_add(1, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(900));
                return None;
            }
            Some(expected_probe)
        },
    );
    notifier.join().unwrap();

    assert_eq!(outcome, HubReadinessOutcome::Ready(expected_probe));
    assert_eq!(premature_probes.load(Ordering::SeqCst), 0);
    assert_eq!(probe_calls.load(Ordering::SeqCst), 1);
    assert!(
        started.elapsed() < Duration::from_millis(450),
        "expected readiness to complete promptly without hitting 900ms blocking probe, elapsed={:?}",
        started.elapsed()
    );

    shutdown_hub(&hub_state);
}

#[test]
fn bounded_fallback_polls_without_signal_and_respects_initial_wait_window() {
    let hub_state = make_test_hub_state(18131);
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
    let first_probe_elapsed = Mutex::new(None);
    let started = Instant::now();

    // max_attempts=16, poll_interval=20ms => max_budget=320ms, fallback_delay=80ms.
    let outcome = wait_for_hub_readiness(
        18131,
        Some(gen),
        &hub_state,
        &terminating,
        &signal,
        16,
        Duration::from_millis(20),
        true,
        |_port| {
            let mut first = first_probe_elapsed.lock().unwrap();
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
    let first_probe = first_probe_elapsed
        .lock()
        .unwrap()
        .expect("fallback probe should have run");
    assert!(
        first_probe >= Duration::from_millis(60),
        "expected initial probe to wait for bounded fallback window, first_probe={first_probe:?}"
    );

    shutdown_hub(&hub_state);
}

#[test]
fn readiness_cancels_immediately_when_child_exits_during_signal_wait() {
    let hub_state = make_test_hub_state(18132);
    let spawn_lock = Mutex::new(());
    let terminating = Arc::new(AtomicBool::new(false));

    // Case 1: Crash monitor clears guard.child and notifies listening_signal.
    let transition1 = ensure_hub_child_started(
        &hub_state,
        &spawn_lock,
        &terminating,
        None,
        |_port, _token| Ok(spawn_dummy_long_lived_child()),
        |_stdout| {},
    )
    .expect("spawn 1 should succeed");
    let gen1 = match transition1 {
        HubSpawnTransition::Spawned { generation, .. } => generation,
        other => panic!("expected Spawned, got {other:?}"),
    };
    let signal1 = Arc::clone(&hub_state.lock().unwrap().listening_signal);
    let state_for_clear = Arc::clone(&hub_state);
    let clear_thread = thread::spawn(move || {
        thread::sleep(Duration::from_millis(25));
        let exited = {
            let mut guard = state_for_clear.lock().unwrap();
            let child = guard.child.take();
            guard.shell_owns_hub = false;
            guard.loaded = false;
            guard.listening_signal.notify();
            child
        };
        if let Some(mut child) = exited {
            let _ = child.kill();
            let _ = child.wait();
        }
    });

    let probe_calls1 = AtomicUsize::new(0);
    let started1 = Instant::now();
    let outcome1 = wait_for_hub_readiness(
        18132,
        Some(gen1),
        &hub_state,
        &terminating,
        &signal1,
        20,
        Duration::from_millis(500),
        true,
        |_port| {
            probe_calls1.fetch_add(1, Ordering::SeqCst);
            None
        },
    );
    clear_thread.join().unwrap();
    assert_eq!(outcome1, HubReadinessOutcome::Cancelled);
    assert_eq!(probe_calls1.load(Ordering::SeqCst), 0);
    assert!(
        started1.elapsed() < Duration::from_millis(300),
        "expected immediate cancel when guard.child is cleared, elapsed={:?}",
        started1.elapsed()
    );

    // Case 2: Child process exits and stdout EOF notifies listening_signal before crash monitor
    // clears guard.child; readiness must still cancel without probing the dead process.
    let transition2 = ensure_hub_child_started(
        &hub_state,
        &spawn_lock,
        &terminating,
        None,
        |_port, _token| Ok(spawn_dummy_long_lived_child()),
        |_stdout| {},
    )
    .expect("spawn 2 should succeed");
    let gen2 = match transition2 {
        HubSpawnTransition::Spawned { generation, .. } => generation,
        other => panic!("expected Spawned, got {other:?}"),
    };
    let signal2 = Arc::clone(&hub_state.lock().unwrap().listening_signal);
    let state_for_exit = Arc::clone(&hub_state);
    let exit_thread = thread::spawn(move || {
        thread::sleep(Duration::from_millis(25));
        {
            let mut guard = state_for_exit.lock().unwrap();
            if let Some(ref mut child) = guard.child {
                let _ = child.kill();
                let _ = child.wait();
            }
            guard.listening_signal.notify();
        }
    });

    let probe_calls2 = AtomicUsize::new(0);
    let started2 = Instant::now();
    let outcome2 = wait_for_hub_readiness(
        18132,
        Some(gen2),
        &hub_state,
        &terminating,
        &signal2,
        20,
        Duration::from_millis(500),
        true,
        |_port| {
            probe_calls2.fetch_add(1, Ordering::SeqCst);
            None
        },
    );
    exit_thread.join().unwrap();
    assert_eq!(outcome2, HubReadinessOutcome::Cancelled);
    assert_eq!(probe_calls2.load(Ordering::SeqCst), 0);
    assert!(
        started2.elapsed() < Duration::from_millis(300),
        "expected immediate cancel on exited child + EOF signal, elapsed={:?}",
        started2.elapsed()
    );

    shutdown_hub(&hub_state);
}

#[test]
fn reused_running_hub_probes_immediately_without_waiting_for_signal() {
    let hub_state = make_test_hub_state(18133);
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
        18133,
        Some(gen),
        &hub_state,
        &terminating,
        &signal,
        10,
        Duration::from_millis(500),
        false,
        |_port| {
            probe_calls.fetch_add(1, Ordering::SeqCst);
            Some(expected_probe)
        },
    );

    assert_eq!(outcome, HubReadinessOutcome::Ready(expected_probe));
    assert_eq!(probe_calls.load(Ordering::SeqCst), 1);
    assert!(
        started.elapsed() < Duration::from_millis(100),
        "expected ReusedRunning path to probe immediately, elapsed={:?}",
        started.elapsed()
    );

    shutdown_hub(&hub_state);
}
