import FusionCore
import XCTest

final class OrbStateModelTests: XCTestCase {
    // MARK: - L1 Task Slot Allocator

    func testSlotHexColorsAndCapacityConstants() {
        XCTAssertEqual(TaskSlotAllocator.maxConcurrentTasks, 3)
        XCTAssertEqual(OrbTaskSlot.cyan.rawValue, 0)
        XCTAssertEqual(OrbTaskSlot.cyan.colorHex, "#4FD1D9")
        XCTAssertEqual(OrbTaskSlot.blue.rawValue, 1)
        XCTAssertEqual(OrbTaskSlot.blue.colorHex, "#58A0F8")
        XCTAssertEqual(OrbTaskSlot.lavender.rawValue, 2)
        XCTAssertEqual(OrbTaskSlot.lavender.colorHex, "#B084F8")
    }

    func testL1SlotAssignmentCapAndRecycling() {
        var allocator = TaskSlotAllocator()
        XCTAssertEqual(allocator.activeCount, 0)
        XCTAssertTrue(allocator.activeTasks.isEmpty)
        XCTAssertFalse(allocator.isFull)

        // Deterministic 0 -> 1 -> 2 assignment.
        XCTAssertEqual(allocator.allocate(taskId: "t1"), .cyan)
        XCTAssertEqual(allocator.allocate(taskId: "t2"), .blue)
        XCTAssertEqual(allocator.allocate(taskId: "t3"), .lavender)
        XCTAssertEqual(allocator.activeCount, 3)
        XCTAssertTrue(allocator.isFull)
        XCTAssertEqual(allocator.activeTasks.map(\.colorHex), ["#4FD1D9", "#58A0F8", "#B084F8"])

        // 4th concurrent task is rejected while 3 slots are full.
        XCTAssertNil(allocator.allocate(taskId: "t4"))
        XCTAssertEqual(allocator.activeCount, 3)

        // Re-allocating an active task preserves its existing slot without consuming another.
        XCTAssertEqual(allocator.allocate(taskId: "t2"), .blue)
        XCTAssertEqual(allocator.activeCount, 3)

        // Waiting for human / question preserves slot assignment.
        XCTAssertEqual(allocator.updateStatus(taskId: "t2", status: .waitingHuman), .blue)
        XCTAssertEqual(allocator.updateStatus(taskId: "t3", status: .waitingQuestion), .lavender)
        XCTAssertEqual(allocator.slot(for: "t2"), .blue)
        XCTAssertEqual(allocator.slot(for: "t3"), .lavender)
        XCTAssertTrue(allocator.isFull)

        // Settling middle task recycles slot 1 (`blue`) so the next task gets lowest available slot 1.
        XCTAssertNil(allocator.updateStatus(taskId: "t2", status: .done))
        XCTAssertNil(allocator.slot(for: "t2"))
        XCTAssertEqual(allocator.activeCount, 2)
        XCTAssertEqual(allocator.availableSlots, [.blue])

        XCTAssertEqual(allocator.allocate(taskId: "t4"), .blue)
        XCTAssertEqual(allocator.activeTasks.map(\.id), ["t1", "t4", "t3"])

        // Settling via error and cancelled also recycles slots.
        XCTAssertNil(allocator.updateStatus(taskId: "t1", status: .error))
        XCTAssertNil(allocator.updateStatus(taskId: "t3", status: .cancelled))
        XCTAssertEqual(allocator.availableSlots, [.cyan, .lavender])
        XCTAssertEqual(allocator.allocate(taskId: "t5"), .cyan)
    }

    func testL1SyncPreservesExistingSlotsAndFillsLowestAvailable() {
        var allocator = TaskSlotAllocator()
        allocator.allocate(taskId: "a") // cyan (0)
        allocator.allocate(taskId: "b") // blue (1)

        allocator.sync(tasks: [
            (id: "b", status: .waitingHuman, preferredSlot: nil),
            (id: "c", status: .running, preferredSlot: nil),
            (id: "done-task", status: .done, preferredSlot: nil),
        ])

        XCTAssertEqual(allocator.slot(for: "b"), .blue)
        XCTAssertEqual(allocator.slot(for: "c"), .cyan)
        XCTAssertNil(allocator.slot(for: "a"))
        XCTAssertNil(allocator.slot(for: "done-task"))
        XCTAssertEqual(allocator.activeCount, 2)
    }

    // MARK: - L2 Live Interaction & 18s Idle -> Sleep

    func testL2IdleToSleepAfter18SecondsAndNarrationGuardImmunity() {
        var machine = OrbStateMachine(l2State: .idle, now: 100.0)
        XCTAssertEqual(OrbL2State.idleToSleepInterval, 18.0)

        // Just before 18.0s remains idle.
        XCTAssertEqual(machine.effectiveL2State(at: 117.99), .idle)
        machine.tick(at: 117.99)
        XCTAssertEqual(machine.rawL2State, .idle)

        // Hovering suppresses sleep even past 18.0s.
        machine.isHovered = true
        XCTAssertEqual(machine.effectiveL2State(at: 125.0), .idle)
        machine.tick(at: 125.0)
        XCTAssertEqual(machine.rawL2State, .idle)

        // Unhovering after >= 18.0s transitions idle -> sleep.
        machine.isHovered = false
        XCTAssertEqual(machine.effectiveL2State(at: 125.0), .sleep)
        machine.tick(at: 125.0)
        XCTAssertEqual(machine.rawL2State, .sleep)

        // Recording interaction wakes sleep -> idle.
        machine.recordInteraction(at: 130.0)
        XCTAssertEqual(machine.rawL2State, .idle)
        XCTAssertEqual(machine.effectiveL2State(at: 147.9), .idle)
        XCTAssertEqual(machine.effectiveL2State(at: 148.0), .sleep)

        // Narration guard never auto-sleeps even during >30s monologue.
        machine.setVoiceListeningMode(.narrationGuard, at: 150.0)
        XCTAssertEqual(machine.rawL2State, .narrationGuard)
        machine.tick(at: 210.0)
        XCTAssertEqual(machine.effectiveL2State(at: 210.0), .narrationGuard)

        // Switching back to normal returns to listening.
        machine.setVoiceListeningMode(.normal, at: 211.0)
        XCTAssertEqual(machine.rawL2State, .listening)
    }

    // MARK: - L3 Priority Arbitration (needs_you > error)

    func testL3NeedsYouStrictlyOverridesErrorAndFallsBackWhenCleared() {
        var arbiter = OrbAttentionArbiter()
        XCTAssertEqual(arbiter.resolvedOverride, .none)
        XCTAssertNil(arbiter.resolvedOverride.colorHex)
        XCTAssertNil(arbiter.primaryItem)

        let errItem = OrbAttentionItem(
            id: "err-1",
            kind: .error,
            taskId: "t1",
            windowId: "w1",
            reason: "Network timeout",
            createdAt: 10
        )
        let needsYouItem = OrbAttentionItem(
            id: "ny-1",
            kind: .needsYou,
            taskId: "t2",
            windowId: "w2",
            reason: "Human took control of window",
            createdAt: 11
        )

        // Error alone -> .error (#F06A6A)
        arbiter.upsert(errItem)
        XCTAssertEqual(arbiter.resolvedOverride, .error)
        XCTAssertEqual(arbiter.resolvedOverride.colorHex, "#F06A6A")
        XCTAssertEqual(arbiter.primaryItem?.id, "err-1")

        // Simultaneous error + needs_you -> strictly .needsYou (#FBBF24), preserving both pending items.
        arbiter.upsert(needsYouItem)
        XCTAssertEqual(arbiter.resolvedOverride, .needsYou)
        XCTAssertEqual(arbiter.resolvedOverride.colorHex, "#FBBF24")
        XCTAssertEqual(arbiter.primaryItem?.id, "ny-1")
        XCTAssertEqual(arbiter.pendingItems.count, 2)

        // Order independence: error added after needs_you still resolves to .needsYou.
        let errItem2 = OrbAttentionItem(
            id: "err-2",
            kind: .error,
            taskId: "t3",
            reason: "Script failed",
            createdAt: 12
        )
        arbiter.upsert(errItem2)
        XCTAssertEqual(arbiter.resolvedOverride, .needsYou)
        XCTAssertEqual(arbiter.pendingItems.count, 3)

        // Clearing needs_you falls back cleanly to remaining error items.
        arbiter.resolve(id: "ny-1")
        XCTAssertEqual(arbiter.resolvedOverride, .error)
        XCTAssertEqual(arbiter.resolvedOverride.colorHex, "#F06A6A")
        XCTAssertEqual(arbiter.pendingItems.map(\.id), ["err-1", "err-2"])

        // Clearing all errors returns to .none.
        arbiter.resolveAll(taskId: "t1")
        arbiter.resolveAll(taskId: "t3", kind: .error)
        XCTAssertEqual(arbiter.resolvedOverride, .none)
        XCTAssertTrue(arbiter.pendingItems.isEmpty)
    }

    // MARK: - Orthogonal Layer Composition & Standby/Wake Transitions

    func testOrthogonalLayersAndStandbyWakeTransitions() {
        var machine = OrbStateMachine(l2State: .idle, visibilityMode: .docked, now: 0)
        XCTAssertFalse(machine.autoHideAfterIdleEnabled)

        // Active L1 tasks coexist independently with L2 narrationGuard and L3 needsYou.
        machine.slotAllocator.allocate(taskId: "fps-game")
        machine.slotAllocator.allocate(taskId: "flight-search")
        machine.setVoiceListeningMode(.narrationGuard, at: 5)
        machine.attentionArbiter.upsert(OrbAttentionItem(kind: .error, taskId: "flight-search", reason: "Retry"))
        machine.attentionArbiter.upsert(OrbAttentionItem(kind: .needsYou, taskId: "fps-game", reason: "Confirm"))

        let snap = machine.snapshot(at: 6)
        XCTAssertEqual(snap.l1Tasks.count, 2)
        XCTAssertEqual(snap.l2State, .narrationGuard)
        XCTAssertEqual(snap.l3Override, .needsYou)
        XCTAssertEqual(snap.pendingAttentionItems.count, 2)
        XCTAssertTrue(snap.isCapsuleVisible)
        XCTAssertFalse(snap.showsMenuBarStandbyDot)

        // Entering standby hides capsule and shows menubar standby dot.
        machine.enterStandby()
        let standbySnap = machine.snapshot(at: 7)
        XCTAssertEqual(standbySnap.visibilityMode, .standby)
        XCTAssertFalse(standbySnap.isCapsuleVisible)
        XCTAssertTrue(standbySnap.showsMenuBarStandbyDot)
        XCTAssertFalse(standbySnap.springEmergencePending)

        // Wake word transitions standby -> docked with L2 = .listening and spring emergence flag.
        machine.wake(trigger: .wakeWord, at: 10)
        var awakeSnap = machine.snapshot(at: 10)
        XCTAssertEqual(awakeSnap.visibilityMode, .docked)
        XCTAssertTrue(awakeSnap.isCapsuleVisible)
        XCTAssertFalse(awakeSnap.showsMenuBarStandbyDot)
        XCTAssertEqual(awakeSnap.l2State, .listening)
        XCTAssertTrue(awakeSnap.springEmergencePending)

        machine.acknowledgeSpringEmergence()
        XCTAssertFalse(machine.springEmergencePending)

        // Hotkey also wakes from standby.
        machine.setVoiceListeningMode(.standby, at: 12)
        XCTAssertEqual(machine.visibilityMode, .standby)
        machine.wake(trigger: .hotkey, at: 15)
        awakeSnap = machine.snapshot(at: 15)
        XCTAssertEqual(awakeSnap.visibilityMode, .docked)
        XCTAssertEqual(awakeSnap.l2State, .listening)
        XCTAssertTrue(awakeSnap.springEmergencePending)
    }

    func testSpatialAnchorRuleOnWindowOpenAndAutoHideToggle() {
        var machine = OrbStateMachine(l2State: .idle, visibilityMode: .docked, now: 0)

        // Opening a window keeps the orb anchored in docked corner.
        machine.handleWindowOpened()
        XCTAssertEqual(machine.visibilityMode, .docked)
        XCTAssertTrue(machine.isFocusedWindowPresented)
        machine.handleAllWindowsClosed()
        XCTAssertFalse(machine.isFocusedWindowPresented)

        // Centering is allowed only for onboarding / face-to-face voice, and window open returns it to docked.
        machine.enterCenteredMode(reason: .onboarding, at: 2)
        XCTAssertEqual(machine.visibilityMode, .centered)
        machine.handleWindowOpened()
        XCTAssertEqual(machine.visibilityMode, .docked)

        // Default autoHideAfterIdleEnabled = false keeps capsule docked indefinitely.
        machine.tick(at: 2000)
        XCTAssertEqual(machine.rawL2State, .sleep)
        XCTAssertEqual(machine.visibilityMode, .docked)

        // Enabling auto-hide moves to standby only when idle/sleep with no active tasks or L3 overrides.
        machine.autoHideAfterIdleEnabled = true
        machine.autoHideAfterIdleInterval = 60
        machine.slotAllocator.allocate(taskId: "t1")
        machine.tick(at: 2100)
        XCTAssertEqual(machine.visibilityMode, .docked, "Active task blocks idle auto-hide")

        machine.slotAllocator.release(taskId: "t1")
        machine.tick(at: 2100)
        XCTAssertEqual(machine.visibilityMode, .standby)
    }

    // MARK: - Local Offline Wake Word Matcher

    func testWakeWordMatchingAndNormalization() {
        // Default .hiZero
        XCTAssertTrue(WakeWordMatcher.matches("Hi Zero", option: .hiZero))
        XCTAssertTrue(WakeWordMatcher.matches("  hi,   ZERO!! ", option: .hiZero))
        XCTAssertTrue(WakeWordMatcher.matches("Hey, Hi-Zero，帮我查机票", option: .hiZero))
        XCTAssertFalse(WakeWordMatcher.matches("Zero", option: .hiZero))
        XCTAssertFalse(WakeWordMatcher.matches("ohizero", option: .hiZero))
        XCTAssertFalse(WakeWordMatcher.matches("hi zeroing", option: .hiZero))

        // .lingHao ("零号")
        XCTAssertTrue(WakeWordMatcher.matches("零号", option: .lingHao))
        XCTAssertTrue(WakeWordMatcher.matches("你好，零号！帮我打开终端", option: .lingHao))
        XCTAssertTrue(WakeWordMatcher.matches("零 号", option: .lingHao))
        XCTAssertFalse(WakeWordMatcher.matches("Hi Zero", option: .lingHao))

        // .zero ("Zero")
        XCTAssertTrue(WakeWordMatcher.matches("Zero", option: .zero))
        XCTAssertTrue(WakeWordMatcher.matches("ok, zero?", option: .zero))
        XCTAssertTrue(WakeWordMatcher.matches("嘿zero", option: .zero))
        XCTAssertFalse(WakeWordMatcher.matches("subzero", option: .zero))
        XCTAssertFalse(WakeWordMatcher.matches("zeroed", option: .zero))
    }

    func testWakeWordCooldownDebouncePreventsRapidPartialDoubleTriggers() {
        // Cooldown is clamped to >= 1.5s even if caller passes a smaller value.
        var matcher = WakeWordMatcher(option: .hiZero, cooldownInterval: 0.4)
        XCTAssertEqual(matcher.cooldownInterval, 1.5)

        // Incomplete partial transcript does not trigger.
        XCTAssertNil(matcher.evaluate(transcript: "Hi", isFinal: false, at: 10.0))

        // First partial match triggers.
        let first = matcher.evaluate(transcript: "Hi, zero", isFinal: false, at: 10.2)
        XCTAssertNotNil(first)
        XCTAssertEqual(first?.option, .hiZero)
        XCTAssertEqual(first?.matchedPhrase, "Hi Zero")
        XCTAssertFalse(first?.isFinal ?? true)

        // Rapid repeated partial & final callbacks within < 1.5s are suppressed.
        XCTAssertNil(matcher.evaluate(transcript: "Hi zero open", isFinal: false, at: 10.4))
        XCTAssertNil(matcher.evaluate(transcript: "Hi zero open browser", isFinal: true, at: 10.9))
        XCTAssertNil(matcher.evaluate(transcript: "Hi zero", isFinal: false, at: 11.69))

        // At >= 1.5s elapsed, matching resumes.
        let second = matcher.evaluate(transcript: "Hi Zero!", isFinal: true, at: 11.70)
        XCTAssertNotNil(second)
        XCTAssertTrue(second?.isFinal ?? false)

        // Manual reset clears cooldown immediately.
        matcher.resetCooldown()
        XCTAssertNotNil(matcher.evaluate(transcript: "hi zero", isFinal: false, at: 11.80))
    }
}
