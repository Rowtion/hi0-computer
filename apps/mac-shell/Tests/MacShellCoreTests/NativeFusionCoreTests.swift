import XCTest
@testable import MacShellCore

final class NativeFusionCoreTests: XCTestCase {
    func testKeychainVaultHelperDisabledForAdHocBuildsAndEnabledForAppleSignedTeam() {
        XCTAssertFalse(shouldEnableMacKeychainVaultHelper(teamIdentifier: nil, forceEnvValue: nil))
        XCTAssertFalse(shouldEnableMacKeychainVaultHelper(teamIdentifier: "", forceEnvValue: nil))
        XCTAssertFalse(shouldEnableMacKeychainVaultHelper(teamIdentifier: "   ", forceEnvValue: "0"))
        XCTAssertTrue(shouldEnableMacKeychainVaultHelper(teamIdentifier: "ABCDE12345", forceEnvValue: nil))
        XCTAssertTrue(shouldEnableMacKeychainVaultHelper(teamIdentifier: nil, forceEnvValue: "1"))
    }

    func testShouldLaunchNativeFusionByDefaultAndRespectClassicOptOut() {
        XCTAssertTrue(shouldLaunchNativeFusion(env: [:]))
        XCTAssertTrue(shouldLaunchNativeFusion(env: ["HI0_CLASSIC_WINDOW": "0"]))
        XCTAssertFalse(shouldLaunchNativeFusion(env: ["HI0_CLASSIC_WINDOW": "1"]))
        XCTAssertFalse(shouldLaunchNativeFusion(env: ["HI0_CLASSIC_WINDOW": "true"]))
    }

    func testComputeOrbPanelFrameSnapsAllFourCornersWithTopRightSiriClearance() {
        let visible = FusionRect(x: 0, y: 40, width: 1440, height: 835)

        let br = computeOrbPanelFrame(visibleFrame: visible, corner: .bottomRight, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(br.x, 1440 - 320 - 18)
        XCTAssertEqual(br.y, 40 + 18)

        let bl = computeOrbPanelFrame(visibleFrame: visible, corner: .bottomLeft, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(bl.x, 18)
        XCTAssertEqual(bl.y, 40 + 18)

        let tl = computeOrbPanelFrame(visibleFrame: visible, corner: .topLeft, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(tl.x, 18)
        XCTAssertEqual(tl.y, 40 + 835 - 200 - 18)

        let tr = computeOrbPanelFrame(visibleFrame: visible, corner: .topRight, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(tr.x, 1440 - 320 - 18)
        XCTAssertEqual(tr.y, 40 + 835 - 200 - 34, "Top-right must include extra clearance below Siri / Control Center")
    }

    func testComputeOrbPanelFrameSupportsExpandedLiveViewportHeadroom() {
        let visible = FusionRect(x: 0, y: 40, width: 1440, height: 860)
        let expanded = computeOrbPanelFrame(
            visibleFrame: visible,
            corner: .bottomRight,
            contentWidth: 480,
            contentHeight: 640
        )
        XCTAssertEqual(expanded.width, 480)
        XCTAssertEqual(expanded.height, 640)
        XCTAssertEqual(expanded.x, 1440 - 480 - 18)
        XCTAssertEqual(expanded.y, 40 + 18)
    }

    func testNearestFusionCornerMapsAllFourQuadrantsAndMultiMonitorOffsets() {
        let primary = FusionRect(x: 0, y: 40, width: 1440, height: 860)
        XCTAssertEqual(
            nearestFusionCorner(point: FusionPoint(x: 1300, y: 120), visibleFrame: primary),
            .bottomRight
        )
        XCTAssertEqual(
            nearestFusionCorner(point: FusionPoint(x: 120, y: 120), visibleFrame: primary),
            .bottomLeft
        )
        XCTAssertEqual(
            nearestFusionCorner(point: FusionPoint(x: 120, y: 800), visibleFrame: primary),
            .topLeft
        )
        XCTAssertEqual(
            nearestFusionCorner(point: FusionPoint(x: 1300, y: 800), visibleFrame: primary),
            .topRight
        )
        // Exact center favors bottom-right default
        XCTAssertEqual(
            nearestFusionCorner(point: FusionPoint(x: 720, y: 470), visibleFrame: primary),
            .bottomRight
        )

        // Secondary display positioned to the left of primary with negative origin
        let leftDisplay = FusionRect(x: -1920, y: 0, width: 1920, height: 1080)
        XCTAssertEqual(
            nearestFusionCorner(point: FusionPoint(x: -1800, y: 950), visibleFrame: leftDisplay),
            .topLeft
        )
        XCTAssertEqual(
            nearestFusionCorner(point: FusionPoint(x: -120, y: 100), visibleFrame: leftDisplay),
            .bottomRight
        )
    }

    func testEvaluateOrbBoundsUpdateClampsTo640HeightAnd480Width() {
        let grown = evaluateOrbBoundsUpdate(
            currentWidth: 132,
            currentHeight: 132,
            requestedWidth: 540,
            requestedHeight: 720,
            cornerChanged: false,
            immediate: false,
            isInteractionLocked: false
        )
        XCTAssertTrue(grown.shouldUpdateFrame)
        XCTAssertTrue(grown.shouldAnimate)
        XCTAssertEqual(grown.targetWidth, 480)
        XCTAssertEqual(grown.targetHeight, 640)

        let shrunk = evaluateOrbBoundsUpdate(
            currentWidth: 420,
            currentHeight: 540,
            requestedWidth: 64,
            requestedHeight: 64,
            cornerChanged: false,
            immediate: true,
            isInteractionLocked: false
        )
        XCTAssertTrue(shrunk.shouldUpdateFrame)
        XCTAssertFalse(shrunk.shouldAnimate, "immediate flag must disable 0.16s animation")
        XCTAssertEqual(shrunk.targetWidth, 128)
        XCTAssertEqual(shrunk.targetHeight, 128)
    }

    func testEvaluateOrbBoundsUpdateCoalescesTinyCaptionHeightJitterAndRespectsDragLock() {
        // <= 6pt height-only jitter during streaming captions is coalesced
        let jitter = evaluateOrbBoundsUpdate(
            currentWidth: 412,
            currentHeight: 240,
            requestedWidth: 412,
            requestedHeight: 245.5,
            cornerChanged: false,
            immediate: false,
            isInteractionLocked: false
        )
        XCTAssertFalse(jitter.shouldUpdateFrame)
        XCTAssertFalse(jitter.shouldAnimate)
        XCTAssertEqual(jitter.targetHeight, 240)

        // > 6pt height change (e.g. second caption line or viewport) resizes smoothly
        let secondLine = evaluateOrbBoundsUpdate(
            currentWidth: 412,
            currentHeight: 240,
            requestedWidth: 412,
            requestedHeight: 262,
            cornerChanged: false,
            immediate: false,
            isInteractionLocked: false
        )
        XCTAssertTrue(secondLine.shouldUpdateFrame)
        XCTAssertTrue(secondLine.shouldAnimate)
        XCTAssertEqual(secondLine.targetHeight, 262)

        // Immediate flag forces even small height update without animation
        let immediateSmall = evaluateOrbBoundsUpdate(
            currentWidth: 412,
            currentHeight: 240,
            requestedWidth: 412,
            requestedHeight: 245,
            cornerChanged: false,
            immediate: true,
            isInteractionLocked: false
        )
        XCTAssertTrue(immediateSmall.shouldUpdateFrame)
        XCTAssertFalse(immediateSmall.shouldAnimate)
        XCTAssertEqual(immediateSmall.targetHeight, 245)

        // Native drag-over or orb corner-drag locks bounds so the drop target never jumps
        let locked = evaluateOrbBoundsUpdate(
            currentWidth: 132,
            currentHeight: 132,
            requestedWidth: 420,
            requestedHeight: 520,
            cornerChanged: true,
            immediate: true,
            isInteractionLocked: true
        )
        XCTAssertFalse(locked.shouldUpdateFrame)
        XCTAssertEqual(locked.targetWidth, 132)
        XCTAssertEqual(locked.targetHeight, 132)
    }

    func testWakeWordDefaultsToLowCollisionLingHaoAndAvoidsSiriCollision() {
        XCTAssertEqual(FusionWakeWordOption.defaultOption, .lingHao)
        XCTAssertNotEqual(FusionWakeWordOption.defaultOption, .hiZero)
        XCTAssertEqual(FusionWakeWordOption.defaultOption.phrase, "零号")
        XCTAssertEqual(FusionWakeWordGate().option, .lingHao)

        // Default `.lingHao` matches low-collision "零号" variants
        XCTAssertEqual(FusionWakeWordMatcher.matchPhrase(in: "零号"), "零号")
        XCTAssertEqual(FusionWakeWordMatcher.matchPhrase(in: "零号，帮我查机票"), "零号")
        XCTAssertEqual(FusionWakeWordMatcher.matchPhrase(in: "你好 零号"), "零号")
        XCTAssertEqual(FusionWakeWordMatcher.matchPhrase(in: "0号打开浏览器"), "零号")

        // Default `.lingHao` must NOT match Siri-prone "Hi Zero" / "Hey Zero" or unrelated phrases
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: ""))
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: "Hi Zero"))
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: "Hey Zero"))
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: "Hey Siri"))
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: "你好世界"))
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: "零售业报告"))

        // Explicit opt-in `.hiZero` still works with strict whole-word boundaries when chosen
        XCTAssertEqual(FusionWakeWordMatcher.matchPhrase(in: "Hi Zero", option: .hiZero), "hi zero")
        XCTAssertEqual(FusionWakeWordMatcher.matchPhrase(in: "HEY-ZERO", option: .hiZero), "hey zero")
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: "they zeroed out the balance", option: .hiZero))
        XCTAssertNil(FusionWakeWordMatcher.matchPhrase(in: "hi zeros", option: .hiZero))
    }

    func testWakeWordGateEnforcesCooldownAndSuppressesDuringActiveVoice() {
        var gate = FusionWakeWordGate(cooldownSeconds: 2.5)
        XCTAssertEqual(gate.option, .lingHao)

        // Suppressed while Live Duplex Voice is already running
        XCTAssertNil(gate.evaluate(transcript: "零号", now: 10.0, isVoiceActive: true))

        // Triggers when voice is inactive
        XCTAssertEqual(gate.evaluate(transcript: "零号，帮我查日程", now: 10.0, isVoiceActive: false), "零号")

        // Blocked inside 2.5s cooldown window
        XCTAssertNil(gate.evaluate(transcript: "零号", now: 11.2, isVoiceActive: false))
        XCTAssertNil(gate.evaluate(transcript: "你好零号", now: 12.49, isVoiceActive: false))

        // Allowed again once 2.5s cooldown elapses
        XCTAssertEqual(gate.evaluate(transcript: "你好零号", now: 12.5, isVoiceActive: false), "零号")

        gate.reset()
        XCTAssertEqual(gate.evaluate(transcript: "0号", now: 12.6, isVoiceActive: false), "零号")
    }

    func testDropFilePolicyClassifiesUrlsAndTruncatesOversizedText() {
        let urlResult = FusionDropFilePolicy.classifyDroppedText("  https://example.com/docs?q=1  ")
        XCTAssertEqual(urlResult.url, "https://example.com/docs?q=1")
        XCTAssertNil(urlResult.text)

        let textResult = FusionDropFilePolicy.classifyDroppedText("Compare https://a.test and https://b.test")
        XCTAssertNil(textResult.url)
        XCTAssertEqual(textResult.text, "Compare https://a.test and https://b.test")

        let huge = String(repeating: "a", count: FusionDropFilePolicy.maxPlainTextChars + 500)
        let truncated = FusionDropFilePolicy.classifyDroppedText(huge)
        XCTAssertNil(truncated.url)
        XCTAssertEqual(truncated.text?.count, FusionDropFilePolicy.maxPlainTextChars)
    }

    func testShouldTreatAsNeedsOnboardingGuardsConfiguredNativeFusion() {
        XCTAssertFalse(
            shouldTreatAsNeedsOnboarding(
                rawNeedsOnboarding: true,
                isNativeFusionEnabled: true,
                agentConfigured: true,
                onboardingCompleted: false
            )
        )
        XCTAssertTrue(
            shouldTreatAsNeedsOnboarding(
                rawNeedsOnboarding: true,
                isNativeFusionEnabled: true,
                agentConfigured: false,
                onboardingCompleted: false
            )
        )
        XCTAssertTrue(
            shouldTreatAsNeedsOnboarding(
                rawNeedsOnboarding: true,
                isNativeFusionEnabled: false,
                agentConfigured: true,
                onboardingCompleted: false
            )
        )
        XCTAssertFalse(
            shouldTreatAsNeedsOnboarding(
                rawNeedsOnboarding: true,
                isNativeFusionEnabled: false,
                agentConfigured: false,
                onboardingCompleted: true
            )
        )
    }

    func testFormatFusionWindowTitleUsesCleanConsumerTitlesWithoutJargon() {
        XCTAssertEqual(formatFusionWindowTitle(kind: .panel, rawTitle: "", locale: "en"), "Hi0")
        XCTAssertEqual(formatFusionWindowTitle(kind: .panel, rawTitle: "✦ Works", locale: "zh-Hans"), "Hi0")

        XCTAssertEqual(
            formatFusionWindowTitle(kind: .settings, rawTitle: "", locale: "zh-Hans"),
            "Hi0 设置"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .settings, rawTitle: "ignored", locale: "en"),
            "Hi0 Settings"
        )

        XCTAssertEqual(FusionWindowKind.parse("computer"), .computer)
        XCTAssertEqual(FusionWindowKind.computer.defaultSize.width, 1280)
        XCTAssertEqual(FusionWindowKind.computer.defaultSize.height, 800)
        XCTAssertTrue(FusionWindowKind.computer.parksOnClose)
        XCTAssertTrue(FusionWindowKind.browser.parksOnClose)
        XCTAssertTrue(FusionWindowKind.wayland.parksOnClose)
        XCTAssertFalse(FusionWindowKind.artifact.parksOnClose)
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .computer, rawTitle: "", locale: "zh-Hans"),
            "Zero 的电脑"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .computer, rawTitle: "ignored", locale: "en"),
            "Zero's Computer"
        )

        // Opening Zero's Computer switches accessory app to .regular; closing all windows returns to .accessory
        XCTAssertFalse(
            shouldUseRegularActivationPolicyForFusion(
                hasVisibleNativeWindows: false,
                hasVisibleClassicWindow: false,
                isAccessoryUIElement: true
            )
        )
        XCTAssertTrue(
            shouldUseRegularActivationPolicyForFusion(
                hasVisibleNativeWindows: true,
                hasVisibleClassicWindow: false,
                isAccessoryUIElement: true
            )
        )
        XCTAssertTrue(
            shouldUseRegularActivationPolicyForFusion(
                hasVisibleNativeWindows: false,
                hasVisibleClassicWindow: false,
                isAccessoryUIElement: false
            )
        )

        // Corner Spirit Orb auto-yields when Zero's Computer is foreground Key Window outside live voice
        XCTAssertTrue(
            shouldAutoHideOrbForActiveComputerWindow(
                isComputerWindowKey: true,
                isVoiceActive: false,
                isOrbInUserStandby: false
            )
        )
        XCTAssertFalse(
            shouldAutoHideOrbForActiveComputerWindow(
                isComputerWindowKey: true,
                isVoiceActive: true,
                isOrbInUserStandby: false
            ),
            "Active live voice conversation must keep the Spirit Orb visible even when Zero's Computer is key"
        )
        XCTAssertFalse(
            shouldAutoHideOrbForActiveComputerWindow(
                isComputerWindowKey: false,
                isVoiceActive: false,
                isOrbInUserStandby: false
            )
        )
        XCTAssertFalse(
            shouldAutoHideOrbForActiveComputerWindow(
                isComputerWindowKey: true,
                isVoiceActive: false,
                isOrbInUserStandby: true
            )
        )

        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "", locale: "zh-Hans"),
            "Hi0 浏览器"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "", locale: "en"),
            "Hi0 Browser"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "东京机票调研", locale: "zh-Hans"),
            "东京机票调研 — Hi0"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "2048", locale: "en"),
            "2048 — Hi0"
        )
        // Strips leading star prefix and stays idempotent when already formatted
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "✦ 2048 — Hi0", locale: "en"),
            "2048 — Hi0"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "Hi0 浏览器", locale: "zh-Hans"),
            "Hi0 浏览器"
        )

        XCTAssertEqual(
            formatFusionWindowTitle(kind: .artifact, rawTitle: "Q4 营收看板", locale: "zh-Hans"),
            "Q4 营收看板 — Hi0"
        )
        XCTAssertEqual(formatFusionWindowTitle(kind: .artifact, rawTitle: "", locale: "en"), "Hi0")
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .artifact, rawTitle: "✦ Q4 营收看板 — Hi0", locale: "zh-Hans"),
            "Q4 营收看板 — Hi0"
        )

        XCTAssertEqual(
            formatFusionWindowTitle(kind: .wayland, rawTitle: "foot", locale: "zh-Hans"),
            "foot — Hi0"
        )
        XCTAssertEqual(formatFusionWindowTitle(kind: .wayland, rawTitle: "", locale: "en"), "Hi0")
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .wayland, rawTitle: "✦ foot — Hi0", locale: "en"),
            "foot — Hi0"
        )

        XCTAssertEqual(formatFusionWindowTitle(kind: .classic, rawTitle: "", locale: "en"), "Hi0")
        XCTAssertEqual(formatFusionWindowTitle(kind: .classic, rawTitle: "✦ Custom", locale: "en"), "Custom")
    }

    func testFusionPanelGracePolicyUnloadsOnlyAfterHiddenGracePeriod() {
        XCTAssertFalse(FusionPanelGracePolicy.shouldUnloadPanel(isVisible: true, hiddenDurationSeconds: 120))
        XCTAssertFalse(FusionPanelGracePolicy.shouldUnloadPanel(isVisible: false, hiddenDurationSeconds: 59.9))
        XCTAssertTrue(FusionPanelGracePolicy.shouldUnloadPanel(isVisible: false, hiddenDurationSeconds: 60.0))
    }

    func testSystemDragDetectorExpandsOnlyOnRealFileDragsAndIgnoresLinksOrText() {
        XCTAssertTrue(FusionSystemDragDetector.isFileDrag(pasteboardTypes: ["public.file-url", "Apple URL pasteboard type"]))
        XCTAssertTrue(FusionSystemDragDetector.isFileDrag(pasteboardTypes: ["NSFilenamesPboardType"]))
        XCTAssertFalse(FusionSystemDragDetector.isFileDrag(pasteboardTypes: [
            "public.url",
            "public.utf8-plain-text",
            "Apple URL pasteboard type",
            "org.chromium.web-custom-data",
        ]))
        XCTAssertFalse(FusionSystemDragDetector.isFileDrag(pasteboardTypes: ["public.utf8-plain-text"]))
        XCTAssertFalse(FusionSystemDragDetector.isFileDrag(pasteboardTypes: []))

        var detector = FusionSystemDragDetector()
        // Idle sample records baseline
        XCTAssertNil(
            detector.sample(leftMouseDown: false, dragPasteboardChangeCount: 10, isOrbSelfDragging: false) { [] }
        )
        XCTAssertFalse(detector.isActive)

        // Normal click without drag does not trigger
        XCTAssertNil(
            detector.sample(leftMouseDown: true, dragPasteboardChangeCount: 10, isOrbSelfDragging: false) { [] }
        )
        XCTAssertFalse(detector.isActive)

        // Dragging an Electron/browser link or selected text (non-file) MUST NOT trigger auto-expand
        var linkChecks = 0
        XCTAssertNil(
            detector.sample(
                leftMouseDown: true,
                dragPasteboardChangeCount: 11,
                isOrbSelfDragging: false,
                dragPasteboardTypes: {
                    linkChecks += 1
                    return ["public.url", "public.utf8-plain-text", "Apple URL pasteboard type"]
                }
            )
        )
        XCTAssertFalse(detector.isActive)
        XCTAssertEqual(linkChecks, 1)

        // Subsequent ticks during the same ignored link drag do NOT re-query pasteboard types
        XCTAssertNil(
            detector.sample(
                leftMouseDown: true,
                dragPasteboardChangeCount: 11,
                isOrbSelfDragging: false,
                dragPasteboardTypes: {
                    linkChecks += 1
                    return ["public.url"]
                }
            )
        )
        XCTAssertEqual(linkChecks, 1)

        // Release after ignored drag emits nothing
        XCTAssertNil(
            detector.sample(leftMouseDown: false, dragPasteboardChangeCount: 11, isOrbSelfDragging: false) { [] }
        )
        XCTAssertFalse(detector.isActive)

        // Two-step AppKit drag (`clearContents` -> `addTypes` with same changeCount):
        // empty tick holds baseline so next tick with `public.file-url` still triggers!
        XCTAssertNil(
            detector.sample(
                leftMouseDown: true,
                dragPasteboardChangeCount: 12,
                isOrbSelfDragging: false,
                dragPasteboardTypes: { [] }
            )
        )
        XCTAssertFalse(detector.isActive)

        XCTAssertEqual(
            detector.sample(
                leftMouseDown: true,
                dragPasteboardChangeCount: 12,
                isOrbSelfDragging: false,
                dragPasteboardTypes: { ["public.file-url", "NSFilenamesPboardType"] }
            ),
            true
        )
        XCTAssertTrue(detector.isActive)
        // Steady while still dragging
        XCTAssertNil(
            detector.sample(leftMouseDown: true, dragPasteboardChangeCount: 12, isOrbSelfDragging: false) {
                ["public.file-url"]
            }
        )

        // Mouse release collapses drop target and updates baseline
        XCTAssertEqual(
            detector.sample(leftMouseDown: false, dragPasteboardChangeCount: 12, isOrbSelfDragging: false) { [] },
            false
        )
        XCTAssertFalse(detector.isActive)

        // Fast Finder drag (<33ms) between idle tick and pressed tick still triggers immediately
        XCTAssertEqual(
            detector.sample(
                leftMouseDown: true,
                dragPasteboardChangeCount: 13,
                isOrbSelfDragging: false,
                dragPasteboardTypes: { ["public.file-url"] }
            ),
            true
        )
        // Orb self-drag suppresses drop target
        XCTAssertEqual(
            detector.sample(
                leftMouseDown: true,
                dragPasteboardChangeCount: 13,
                isOrbSelfDragging: true,
                dragPasteboardTypes: { ["public.file-url"] }
            ),
            false
        )
        XCTAssertFalse(detector.isActive)
    }
}
