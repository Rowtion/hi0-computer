import Foundation
import MacShellCore
import XCTest

final class MacShellCoreTests: XCTestCase {
    // MARK: - ShellStrings

    func testNormalizeLocale() {
        XCTAssertEqual(ShellStrings.normalizeLocale(nil), "en")
        XCTAssertEqual(ShellStrings.normalizeLocale(""), "en")
        XCTAssertEqual(ShellStrings.normalizeLocale("   "), "en")
        XCTAssertEqual(ShellStrings.normalizeLocale("en-US"), "en")
        XCTAssertEqual(ShellStrings.normalizeLocale("fr_FR"), "en")
        XCTAssertEqual(ShellStrings.normalizeLocale("zh"), "zh-Hans")
        XCTAssertEqual(ShellStrings.normalizeLocale("zh-Hans"), "zh-Hans")
        XCTAssertEqual(ShellStrings.normalizeLocale("zh_CN"), "zh-Hans")
        XCTAssertEqual(ShellStrings.normalizeLocale("  ZH_TW \n"), "zh-Hans")
    }

    func testForLocaleEnglishAndChinese() {
        let enStandalone = ShellStrings.forLocale("en", appName: "Hi0 Computer", isExternalHub: false)
        XCTAssertEqual(enStandalone.openSpace, "Open Hi0 Window")
        XCTAssertEqual(enStandalone.runtimeRunning, "Running in Background")
        XCTAssertEqual(enStandalone.quitHi0, "Quit Hi0 Computer")
        XCTAssertEqual(enStandalone.quitConfirmTitle, "Quit Hi0 Computer?")
        XCTAssertTrue(enStandalone.quitConfirmMessage.contains("container session"))

        let enExternal = ShellStrings.forLocale("en", appName: "Hi0 Preview", isExternalHub: true)
        XCTAssertEqual(enExternal.runtimeRunning, "Attached to External Preview")
        XCTAssertEqual(enExternal.quitHi0, "Quit Hi0 Preview")
        XCTAssertTrue(enExternal.quitConfirmMessage.contains("external preview service"))

        let zhStandalone = ShellStrings.forLocale("zh-Hans", appName: "Hi0 Computer", isExternalHub: false)
        XCTAssertEqual(zhStandalone.openSpace, "打开 Hi0 窗口")
        XCTAssertEqual(zhStandalone.runtimeRunning, "后台运行中")
        XCTAssertEqual(zhStandalone.quitHi0, "退出 Hi0 Computer")
        XCTAssertEqual(zhStandalone.quitConfirmAction, "退出")
        XCTAssertEqual(zhStandalone.cancel, "取消")

        let zhExternal = ShellStrings.forLocale("zh-Hans", appName: "Hi0 预览", isExternalHub: true)
        XCTAssertEqual(zhExternal.runtimeRunning, "已连接外部预览服务")
        XCTAssertEqual(zhExternal.quitConfirmTitle, "确定退出 Hi0 预览 吗？")
        XCTAssertTrue(zhExternal.quitConfirmMessage.contains("外部预览服务"))
    }

    // MARK: - resolveHi0DataDirInfo & resolveHi0LogDir

    func testResolveHi0DataDirInfoDefault() {
        let fakeHome = URL(fileURLWithPath: "/tmp/hi0-test-home", isDirectory: true)
        let info = resolveHi0DataDirInfo(
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(
            info.url.path,
            fakeHome.appendingPathComponent("Library/Application Support/Hi0").standardizedFileURL.path
        )
        XCTAssertFalse(info.isCustomOverride)

        let logDir = resolveHi0LogDir(
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(
            logDir.path,
            fakeHome.appendingPathComponent("Library/Logs/Hi0").standardizedFileURL.path
        )
    }

    func testResolveHi0DataDirInfoEnvironmentOverrideAndPrecedence() {
        let fakeHome = URL(fileURLWithPath: "/tmp/hi0-test-home", isDirectory: true)
        let info = resolveHi0DataDirInfo(
            environment: ["HI0_DATA_DIR": "  /tmp/hi0-custom-data  "],
            plistDataDir: "/tmp/hi0-plist-data",
            homeDirectory: fakeHome
        )
        XCTAssertEqual(info.url.path, "/tmp/hi0-custom-data")
        XCTAssertTrue(info.isCustomOverride)

        let logDir = resolveHi0LogDir(
            environment: ["HI0_DATA_DIR": "/tmp/hi0-custom-data"],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(logDir.path, "/tmp/hi0-custom-data/logs")
    }

    func testResolveHi0DataDirInfoPlistFallbackAndMatchingDefault() {
        let fakeHome = URL(fileURLWithPath: "/tmp/hi0-test-home", isDirectory: true)
        let plistInfo = resolveHi0DataDirInfo(
            environment: ["HI0_DATA_DIR": "   "],
            plistDataDir: "/tmp/hi0-plist-data",
            homeDirectory: fakeHome
        )
        XCTAssertEqual(plistInfo.url.path, "/tmp/hi0-plist-data")
        XCTAssertTrue(plistInfo.isCustomOverride)

        let defaultPath = fakeHome.appendingPathComponent("Library/Application Support/Hi0").standardizedFileURL.path
        let sameAsDefault = resolveHi0DataDirInfo(
            environment: ["HI0_DATA_DIR": defaultPath],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(sameAsDefault.url.path, defaultPath)
        XCTAssertFalse(sameAsDefault.isCustomOverride)
    }

    // MARK: - isLSUIElementBundle

    func testIsLSUIElementBundle() {
        XCTAssertTrue(isLSUIElementBundle(infoValue: true))
        XCTAssertFalse(isLSUIElementBundle(infoValue: false))
        XCTAssertTrue(isLSUIElementBundle(infoValue: NSNumber(value: 1)))
        XCTAssertFalse(isLSUIElementBundle(infoValue: NSNumber(value: 0)))
        XCTAssertTrue(isLSUIElementBundle(infoValue: "true"))
        XCTAssertTrue(isLSUIElementBundle(infoValue: "1"))
        XCTAssertTrue(isLSUIElementBundle(infoValue: "yes"))
        XCTAssertFalse(isLSUIElementBundle(infoValue: "false"))
        XCTAssertFalse(isLSUIElementBundle(infoValue: "FALSE"))
        XCTAssertFalse(isLSUIElementBundle(infoValue: "0"))
        XCTAssertFalse(isLSUIElementBundle(infoValue: " no "))
        XCTAssertTrue(isLSUIElementBundle(infoValue: ""))
        XCTAssertTrue(isLSUIElementBundle(infoValue: "   "))
        XCTAssertTrue(isLSUIElementBundle(infoValue: nil))
    }

    // MARK: - SingleInstanceLock flock contention

    func testSingleInstanceLockFlockContentionAndRelease() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hi0-lock-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let firstLock = SingleInstanceLock.acquire(in: tempDir)
        XCTAssertNotNil(firstLock)
        XCTAssertEqual(firstLock?.isLocked, true)
        defer { firstLock?.release() }

        let expectedLockPath = tempDir.appendingPathComponent(".hi0-shell.lock").path
        XCTAssertEqual(firstLock?.lockPath, expectedLockPath)

        var contentionCalled = false
        var contendedPath: String?
        var contendedPid: pid_t?
        let secondLock = SingleInstanceLock.acquire(in: tempDir) { lockPath, existingPid in
            contentionCalled = true
            contendedPath = lockPath
            contendedPid = existingPid
        }
        XCTAssertNil(secondLock, "Second lock acquisition on the same directory must fail under flock contention")
        XCTAssertTrue(contentionCalled)
        XCTAssertEqual(contendedPath, expectedLockPath)
        XCTAssertEqual(contendedPid, ProcessInfo.processInfo.processIdentifier)

        firstLock?.release()
        XCTAssertEqual(firstLock?.isLocked, false)

        let thirdLock = SingleInstanceLock.acquire(in: tempDir)
        XCTAssertNotNil(thirdLock, "Lock acquisition must succeed after previous holder releases")
        XCTAssertEqual(thirdLock?.isLocked, true)
        thirdLock?.release()
    }

    // MARK: - ShellWakeCommand decoding

    func testShellWakeCommandDecoding() throws {
        let fullJSON = #"{"action":"wake","focus":true,"force":false,"reason":"agent_prompt","sessionKey":"sess-42"}"#
        let decoded = try JSONDecoder().decode(ShellWakeCommand.self, from: Data(fullJSON.utf8))
        XCTAssertEqual(
            decoded,
            ShellWakeCommand(
                action: "wake",
                focus: true,
                force: false,
                reason: "agent_prompt",
                sessionKey: "sess-42"
            )
        )

        let minimalJSON = #"{"action":"show"}"#
        let minimal = try JSONDecoder().decode(ShellWakeCommand.self, from: Data(minimalJSON.utf8))
        XCTAssertEqual(minimal.action, "show")
        XCTAssertNil(minimal.focus)
        XCTAssertNil(minimal.force)
        XCTAssertNil(minimal.reason)
        XCTAssertNil(minimal.sessionKey)

        let fromLine = ShellWakeCommand.decode(fromLine: "\(hi0ShellCommandPrefix)\(fullJSON)\n")
        XCTAssertEqual(fromLine, decoded)
        XCTAssertNil(ShellWakeCommand.decode(fromLine: "regular stdout log line"))
        XCTAssertNil(ShellWakeCommand.decode(fromLine: "\(hi0ShellCommandPrefix){not-json"))
    }

    // MARK: - ExternalHubConfig parsing

    func testExternalHubConfigValidLoopbackAndTokens() {
        let res = resolveExternalHubSetting(
            environment: [
                "HI0_EXTERNAL_HUB_URL": "http://127.0.0.1:18443/console?sessionToken=sess-abc&viewerToken=view-xyz"
            ],
            plistExternalHubURL: nil
        )
        XCTAssertNil(res.invalidReason)
        XCTAssertEqual(res.config?.baseURL.absoluteString, "http://127.0.0.1:18443")
        XCTAssertEqual(res.config?.host, "127.0.0.1")
        XCTAssertEqual(res.config?.port, 18443)
        XCTAssertEqual(res.config?.inlineSessionToken, "sess-abc")
        XCTAssertEqual(res.config?.inlineViewerToken, "view-xyz")

        let localhostRes = resolveExternalHubSetting(
            environment: [
                "HI0_EXTERNAL_HUB_URL": "http://LOCALHOST/?token=tok-fallback"
            ],
            plistExternalHubURL: nil
        )
        XCTAssertNil(localhostRes.invalidReason)
        XCTAssertEqual(localhostRes.config?.host, "localhost")
        XCTAssertEqual(localhostRes.config?.port, 80)
        XCTAssertNil(localhostRes.config?.inlineSessionToken)
        XCTAssertEqual(localhostRes.config?.inlineViewerToken, "tok-fallback")
    }

    func testExternalHubConfigDisableAndStandaloneOverrides() {
        for disabled in ["", "   ", "0", "false", "FALSE", "none", "None"] {
            let res = resolveExternalHubSetting(
                environment: ["HI0_EXTERNAL_HUB_URL": disabled],
                plistExternalHubURL: "http://127.0.0.1:18080"
            )
            XCTAssertNil(res.config, "Expected disabled for '\(disabled)'")
            XCTAssertNil(res.invalidReason, "Expected no invalidReason for '\(disabled)'")
        }

        let standalonePortOverride = resolveExternalHubSetting(
            environment: ["HI0_HUB_PORT": "19001"],
            plistExternalHubURL: "http://127.0.0.1:18080"
        )
        XCTAssertNil(standalonePortOverride.config)
        XCTAssertNil(standalonePortOverride.invalidReason)

        let plistFallback = resolveExternalHubSetting(
            environment: [:],
            plistExternalHubURL: "http://127.0.0.1:18080"
        )
        XCTAssertNil(plistFallback.invalidReason)
        XCTAssertEqual(plistFallback.config?.port, 18080)
    }

    func testExternalHubConfigRejectsInvalidSchemeHostAndProtectedPort() {
        let httpsRes = resolveExternalHubSetting(
            environment: ["HI0_EXTERNAL_HUB_URL": "https://127.0.0.1:18080"],
            plistExternalHubURL: nil
        )
        XCTAssertNil(httpsRes.config)
        XCTAssertNotNil(httpsRes.invalidReason)

        let remoteHostRes = resolveExternalHubSetting(
            environment: ["HI0_EXTERNAL_HUB_URL": "http://example.com:18080"],
            plistExternalHubURL: nil
        )
        XCTAssertNil(remoteHostRes.config)
        XCTAssertNotNil(remoteHostRes.invalidReason)

        let protectedPortRes = resolveExternalHubSetting(
            environment: ["HI0_EXTERNAL_HUB_URL": "http://127.0.0.1:17700"],
            plistExternalHubURL: nil
        )
        XCTAssertNil(protectedPortRes.config)
        XCTAssertNotNil(protectedPortRes.invalidReason)
        XCTAssertTrue(protectedPortRes.invalidReason?.contains("17700") == true)
    }

    func testDecodeShellControlCommandNotifyAndWake() {
        let notifyLine = "\(hi0ShellCommandPrefix){\"action\":\"notify\",\"id\":\"completed:sess-1:1\",\"kind\":\"task_completed\",\"title\":\"Task completed\",\"body\":\"Report finished.\",\"sessionId\":\"sess-1\",\"targetView\":\"session\",\"timestamp\":1700000000000}\n"
        guard case .notify(let notify)? = decodeShellControlCommand(fromLine: notifyLine) else {
            return XCTFail("Expected .notify command")
        }
        XCTAssertEqual(notify.id, "completed:sess-1:1")
        XCTAssertEqual(notify.kind, "task_completed")
        XCTAssertEqual(notify.sessionId, "sess-1")
        XCTAssertEqual(notify.targetView, "session")

        let wakeLine = "\(hi0ShellCommandPrefix){\"action\":\"show_window\",\"focus\":true,\"force\":false,\"reason\":\"takeover\"}\n"
        guard case .wake(let wake)? = decodeShellControlCommand(fromLine: wakeLine) else {
            return XCTFail("Expected .wake command")
        }
        XCTAssertEqual(wake.focus, true)
        XCTAssertEqual(wake.reason, "takeover")

        XCTAssertNil(decodeShellControlCommand(fromLine: "\(hi0ShellCommandPrefix){\"action\":\"unknown\"}"))
    }

    func testShouldSuppressNativeNotificationAndClickScript() {
        XCTAssertTrue(shouldSuppressNativeNotification(
            isWindowFocused: true,
            activeSessionId: "sess-1",
            notificationSessionId: "sess-1",
            targetView: "session"
        ))
        XCTAssertFalse(shouldSuppressNativeNotification(
            isWindowFocused: true,
            activeSessionId: "sess-1",
            notificationSessionId: "sess-2",
            targetView: "session"
        ))
        XCTAssertFalse(shouldSuppressNativeNotification(
            isWindowFocused: false,
            activeSessionId: "sess-1",
            notificationSessionId: "sess-1",
            targetView: "session"
        ))
        XCTAssertTrue(shouldSuppressNativeNotification(
            isWindowFocused: true,
            activeSessionId: nil,
            notificationSessionId: nil,
            targetView: "folder_approval"
        ))

        let script = buildNotificationClickScript(
            target: NotificationClickTarget(sessionId: "sess-42", approvalId: nil, targetView: "session")
        )
        XCTAssertNotNil(script)
        XCTAssertTrue(script?.contains("__hi0OpenNotificationTarget") == true)
        XCTAssertTrue(script?.contains("sess-42") == true)
    }
}
