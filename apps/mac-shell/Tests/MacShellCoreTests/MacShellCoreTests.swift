import Darwin
import Dispatch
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

    // MARK: - HubStdoutBridge

    func testHubStdoutBridgeAsyncTeardownReturnsImmediatelyFlushesAndClosesHandles() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hi0-bridge-async-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let logURL = tempDir.appendingPathComponent("hi0-hub.log")
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL.path, contents: nil))
        let logHandle = try FileHandle(forWritingTo: logURL)
        let pipe = Pipe()
        let readFD = pipe.fileHandleForReading.fileDescriptor
        let logFD = logHandle.fileDescriptor
        let queue = DispatchQueue(label: "com.hi0.test.hub-stdout.async")

        let bridge = HubStdoutBridge(
            readHandle: pipe.fileHandleForReading,
            logHandle: logHandle,
            queue: queue
        )
        bridge.start()

        // Hold the serial queue so any synchronous wait would block.
        let blockerEntered = DispatchSemaphore(value: 0)
        let releaseQueue = DispatchSemaphore(value: 0)
        queue.async {
            blockerEntered.signal()
            _ = releaseQueue.wait(timeout: .now() + 5.0)
        }
        XCTAssertEqual(blockerEntered.wait(timeout: .now() + 2.0), .success)

        try pipe.fileHandleForWriting.write(contentsOf: Data("line-one\npartial-tail".utf8))
        try pipe.fileHandleForWriting.close()

        let startTime = ProcessInfo.processInfo.systemUptime
        bridge.teardown(synchronous: false)
        let elapsed = ProcessInfo.processInfo.systemUptime - startTime
        XCTAssertLessThan(elapsed, 0.2, "Asynchronous teardown must return immediately without blocking the caller")

        releaseQueue.signal()
        XCTAssertTrue(bridge.waitForCompletion(timeout: 2.0))

        let logContents = try String(contentsOf: logURL, encoding: .utf8)
        XCTAssertEqual(logContents, "line-one\npartial-tail\n")

        XCTAssertEqual(Darwin.fcntl(readFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)
        XCTAssertEqual(Darwin.fcntl(logFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)
    }

    func testHubStdoutBridgeAsyncTeardownFlushesPartialBufferWithoutEOF() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hi0-bridge-partial-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let logURL = tempDir.appendingPathComponent("hi0-hub.log")
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL.path, contents: nil))
        let logHandle = try FileHandle(forWritingTo: logURL)
        let pipe = Pipe()
        defer { try? pipe.fileHandleForWriting.close() }
        let readFD = pipe.fileHandleForReading.fileDescriptor
        let logFD = logHandle.fileDescriptor
        let queue = DispatchQueue(label: "com.hi0.test.hub-stdout.partial")

        let bridge = HubStdoutBridge(
            readHandle: pipe.fileHandleForReading,
            logHandle: logHandle,
            queue: queue
        )
        bridge.start()

        // Keep the write end open so draining hits EAGAIN without EOF.
        try pipe.fileHandleForWriting.write(contentsOf: Data("complete-line\nunterminated-tail".utf8))

        bridge.teardown(synchronous: false)
        XCTAssertTrue(bridge.waitForCompletion(timeout: 2.0))

        let logContents = try String(contentsOf: logURL, encoding: .utf8)
        XCTAssertEqual(logContents, "complete-line\nunterminated-tail")

        XCTAssertEqual(Darwin.fcntl(readFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)
        XCTAssertEqual(Darwin.fcntl(logFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)
    }

    func testHubStdoutBridgeOverlappingRestartsIsolateLogsAndHandles() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hi0-bridge-overlap-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let logURL = tempDir.appendingPathComponent("hi0-hub.log")
        let queue = DispatchQueue(label: "com.hi0.test.hub-stdout.overlap")

        // First bridge
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL.path, contents: nil))
        let logHandle1 = try FileHandle(forWritingTo: logURL)
        let pipe1 = Pipe()
        let bridge1 = HubStdoutBridge(
            readHandle: pipe1.fileHandleForReading,
            logHandle: logHandle1,
            queue: queue
        )
        bridge1.start()

        // Pause queue so bridge1's drain/close overlaps with bridge2 startup.
        let blockerEntered = DispatchSemaphore(value: 0)
        let releaseQueue = DispatchSemaphore(value: 0)
        queue.async {
            blockerEntered.signal()
            _ = releaseQueue.wait(timeout: .now() + 5.0)
        }
        XCTAssertEqual(blockerEntered.wait(timeout: .now() + 2.0), .success)

        try pipe1.fileHandleForWriting.write(contentsOf: Data("bridge-one-output\n".utf8))
        try pipe1.fileHandleForWriting.close()
        bridge1.teardown(synchronous: false)

        // Recreate hi0-hub.log at the same path while bridge1 still holds its open descriptor.
        try FileManager.default.removeItem(at: logURL)
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL.path, contents: nil))
        let logHandle2 = try FileHandle(forWritingTo: logURL)
        let logFD2 = logHandle2.fileDescriptor
        let pipe2 = Pipe()
        let bridge2 = HubStdoutBridge(
            readHandle: pipe2.fileHandleForReading,
            logHandle: logHandle2,
            queue: queue
        )
        bridge2.start()

        releaseQueue.signal()
        XCTAssertTrue(bridge1.waitForCompletion(timeout: 2.0))

        // bridge1 finishing must not have closed bridge2's log descriptor.
        XCTAssertNotEqual(Darwin.fcntl(logFD2, F_GETFD), -1)

        try pipe2.fileHandleForWriting.write(contentsOf: Data("bridge-two-output\n".utf8))
        try pipe2.fileHandleForWriting.close()
        bridge2.teardown(synchronous: true, timeout: 2.0)

        let logContents = try String(contentsOf: logURL, encoding: .utf8)
        XCTAssertEqual(logContents, "bridge-two-output\n")
    }

    func testHubStdoutBridgeSynchronousTeardownWaitsAndRespectsBoundedTimeout() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hi0-bridge-sync-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let logURL = tempDir.appendingPathComponent("hi0-hub.log")
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL.path, contents: nil))
        let logHandle = try FileHandle(forWritingTo: logURL)
        let pipe = Pipe()
        let readFD = pipe.fileHandleForReading.fileDescriptor
        let logFD = logHandle.fileDescriptor
        let queue = DispatchQueue(label: "com.hi0.test.hub-stdout.sync")

        let bridge = HubStdoutBridge(
            readHandle: pipe.fileHandleForReading,
            logHandle: logHandle,
            queue: queue
        )
        bridge.start()

        let blockerEntered = DispatchSemaphore(value: 0)
        let releaseQueue = DispatchSemaphore(value: 0)
        queue.async {
            blockerEntered.signal()
            _ = releaseQueue.wait(timeout: .now() + 5.0)
        }
        XCTAssertEqual(blockerEntered.wait(timeout: .now() + 2.0), .success)

        try pipe.fileHandleForWriting.write(contentsOf: Data("final-sync-line\n".utf8))
        try pipe.fileHandleForWriting.close()

        DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) {
            releaseQueue.signal()
        }

        bridge.teardown(synchronous: true, timeout: 2.0)

        let logContents = try String(contentsOf: logURL, encoding: .utf8)
        XCTAssertEqual(logContents, "final-sync-line\n")
        XCTAssertEqual(Darwin.fcntl(readFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)
        XCTAssertEqual(Darwin.fcntl(logFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)

        // Verify bounded timeout returns promptly if queue remains blocked.
        let logURL2 = tempDir.appendingPathComponent("hi0-hub-timeout.log")
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL2.path, contents: nil))
        let logHandle2 = try FileHandle(forWritingTo: logURL2)
        let pipe2 = Pipe()
        defer { try? pipe2.fileHandleForWriting.close() }

        let bridge2 = HubStdoutBridge(
            readHandle: pipe2.fileHandleForReading,
            logHandle: logHandle2,
            queue: queue
        )
        bridge2.start()

        let blocker2Entered = DispatchSemaphore(value: 0)
        let releaseQueue2 = DispatchSemaphore(value: 0)
        queue.async {
            blocker2Entered.signal()
            _ = releaseQueue2.wait(timeout: .now() + 5.0)
        }
        XCTAssertEqual(blocker2Entered.wait(timeout: .now() + 2.0), .success)

        let startTime = ProcessInfo.processInfo.systemUptime
        bridge2.teardown(synchronous: true, timeout: 0.15)
        let elapsed = ProcessInfo.processInfo.systemUptime - startTime
        XCTAssertGreaterThanOrEqual(elapsed, 0.1)
        XCTAssertLessThan(elapsed, 1.0)

        releaseQueue2.signal()
        XCTAssertTrue(bridge2.waitForCompletion(timeout: 2.0))
    }

    func testHubStdoutBridgeIdleTeardownClosesHandles() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hi0-bridge-idle-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let logURL = tempDir.appendingPathComponent("hi0-hub.log")
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL.path, contents: nil))
        let logHandle = try FileHandle(forWritingTo: logURL)
        let pipe = Pipe()
        defer { try? pipe.fileHandleForWriting.close() }
        let readFD = pipe.fileHandleForReading.fileDescriptor
        let logFD = logHandle.fileDescriptor
        let queue = DispatchQueue(label: "com.hi0.test.hub-stdout.idle")

        // Simulate proc.run() throwing before start() is called.
        let bridge = HubStdoutBridge(
            readHandle: pipe.fileHandleForReading,
            logHandle: logHandle,
            queue: queue
        )
        bridge.teardown(synchronous: false)
        XCTAssertTrue(bridge.waitForCompletion(timeout: 2.0))

        XCTAssertEqual(Darwin.fcntl(readFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)
        XCTAssertEqual(Darwin.fcntl(logFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)
    }

    func testHubStdoutBridgeWakeCommandListeningSignalAndOversizedLine() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hi0-bridge-framing-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let logURL = tempDir.appendingPathComponent("hi0-hub.log")
        XCTAssertTrue(FileManager.default.createFile(atPath: logURL.path, contents: nil))
        let logHandle = try FileHandle(forWritingTo: logURL)
        let pipe = Pipe()
        let queue = DispatchQueue(label: "com.hi0.test.hub-stdout.framing")

        var wakeCommands: [ShellWakeCommand] = []
        var listeningCount = 0

        let bridge = HubStdoutBridge(
            readHandle: pipe.fileHandleForReading,
            logHandle: logHandle,
            queue: queue,
            maxLineBufferBytes: 32,
            onWakeCommand: { cmd in
                wakeCommands.append(cmd)
            },
            onListeningSignal: {
                listeningCount += 1
            }
        )
        bridge.start()

        let oversizedLine = String(repeating: "A", count: 80)
        let payload = [
            "\(hi0ShellCommandPrefix){\"action\":\"show_window\",\"focus\":true,\"reason\":\"test\"}\r",
            "\(hi0HubListeningPrefix) http://127.0.0.1:17700",
            oversizedLine,
            "normal-line",
            "",
        ].joined(separator: "\n")

        try pipe.fileHandleForWriting.write(contentsOf: Data(payload.utf8))
        try pipe.fileHandleForWriting.close()
        bridge.teardown(synchronous: true, timeout: 2.0)

        XCTAssertEqual(
            wakeCommands,
            [ShellWakeCommand(action: "show_window", focus: true, force: nil, reason: "test", sessionKey: nil)]
        )
        XCTAssertEqual(listeningCount, 1)

        let logContents = try String(contentsOf: logURL, encoding: .utf8)
        XCTAssertFalse(logContents.contains(hi0ShellCommandPrefix))
        XCTAssertEqual(
            logContents,
            "\(hi0HubListeningPrefix) http://127.0.0.1:17700\n\(oversizedLine)\nnormal-line\n"
        )
    }
}
