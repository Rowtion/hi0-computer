import CryptoKit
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
        XCTAssertEqual(enStandalone.retry, "Retry")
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
        XCTAssertEqual(zhStandalone.retry, "重试启动")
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

        let crlfLine = ShellWakeCommand.decode(fromLine: "\(hi0ShellCommandPrefix)\(fullJSON)\r\n")
        XCTAssertEqual(crlfLine, decoded)

        let showWindowJSON = #"{"action":"show_window","focus":true,"force":true,"reason":"user_notify","sessionKey":"sess-99"}"#
        let showWindow = ShellWakeCommand.decode(fromLine: "  \(hi0ShellCommandPrefix)\(showWindowJSON)\r\n")
        XCTAssertEqual(
            showWindow,
            ShellWakeCommand(
                action: "show_window",
                focus: true,
                force: true,
                reason: "user_notify",
                sessionKey: "sess-99"
            )
        )

        let powerAssertionOnJSON = #"{"action":"power_assertion","active":true}"#
        let powerAssertionOn = ShellWakeCommand.decode(fromLine: "\(hi0ShellCommandPrefix)\(powerAssertionOnJSON)\r\n")
        XCTAssertEqual(
            powerAssertionOn,
            ShellWakeCommand(
                action: "power_assertion",
                active: true
            )
        )

        let powerAssertionOffJSON = #"{"action":"power_assertion","active":false}"#
        let powerAssertionOff = ShellWakeCommand.decode(fromLine: "\(hi0ShellCommandPrefix)\(powerAssertionOffJSON)\n")
        XCTAssertEqual(
            powerAssertionOff,
            ShellWakeCommand(
                action: "power_assertion",
                active: false
            )
        )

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

    // MARK: - Vault CLI parsing & Keychain service scoping

    func testParseHi0VaultCliArgsValidAndNotRequested() {
        XCTAssertEqual(parseHi0VaultCliArgs([]), .notRequested)
        XCTAssertEqual(parseHi0VaultCliArgs(["Hi0"]), .notRequested)
        XCTAssertEqual(parseHi0VaultCliArgs(["Hi0", "--other"]), .notRequested)

        XCTAssertEqual(
            parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "get", "gemini-api-key"]),
            .valid(Hi0VaultCliRequest(action: "get", account: "gemini-api-key", dataDirOverride: nil))
        )

        XCTAssertEqual(
            parseHi0VaultCliArgs([
                "Hi0",
                "--hi0-vault",
                "set",
                "provider-secrets-v1",
                "--data-dir",
                "  /tmp/hi0-preview  ",
            ]),
            .valid(
                Hi0VaultCliRequest(
                    action: "set",
                    account: "provider-secrets-v1",
                    dataDirOverride: "/tmp/hi0-preview"
                )
            )
        )
    }

    func testParseHi0VaultCliArgsRejectsInvalidAndDanglingDataDir() {
        XCTAssertEqual(parseHi0VaultCliArgs(["Hi0", "--hi0-vault"]), .invalid)
        XCTAssertEqual(parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "get"]), .invalid)
        XCTAssertEqual(parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "   ", "gemini-api-key"]), .invalid)
        XCTAssertEqual(parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "get", "   "]), .invalid)
        XCTAssertEqual(
            parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "get", "gemini-api-key", "--data-dir"]),
            .invalid
        )
        XCTAssertEqual(
            parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "get", "gemini-api-key", "--data-dir", ""]),
            .invalid
        )
        XCTAssertEqual(
            parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "get", "gemini-api-key", "--data-dir", "   \t\n "]),
            .invalid
        )
        XCTAssertEqual(
            parseHi0VaultCliArgs(["Hi0", "--hi0-vault", "get", "gemini-api-key", "--unknown", "value"]),
            .invalid
        )
    }

    func testResolveHi0KeychainServicePreservesDefaultDirectory() {
        let fakeHome = URL(fileURLWithPath: "/tmp/hi0-keychain-home-\(UUID().uuidString)", isDirectory: true)
        let defaultPath = fakeHome.appendingPathComponent("Library/Application Support/Hi0").path

        XCTAssertEqual(
            resolveHi0KeychainService(
                dataDirOverride: nil,
                environment: [:],
                plistDataDir: nil,
                homeDirectory: fakeHome
            ),
            defaultHi0KeychainService
        )

        XCTAssertEqual(
            resolveHi0KeychainService(
                dataDirOverride: defaultPath,
                environment: [:],
                plistDataDir: nil,
                homeDirectory: fakeHome
            ),
            defaultHi0KeychainService
        )

        XCTAssertEqual(
            resolveHi0KeychainService(
                dataDirOverride: defaultPath + "/",
                environment: [:],
                plistDataDir: nil,
                homeDirectory: fakeHome
            ),
            defaultHi0KeychainService
        )

        XCTAssertEqual(
            resolveHi0KeychainService(
                dataDirOverride: "~/Library/Application Support/Hi0/",
                environment: [:],
                plistDataDir: nil,
                homeDirectory: fakeHome
            ),
            defaultHi0KeychainService
        )
    }

    func testResolveHi0KeychainServiceScopesCustomDataDirWithSha256Prefix() {
        let fakeHome = URL(fileURLWithPath: "/tmp/hi0-keychain-home-\(UUID().uuidString)", isDirectory: true)
        let customDir = "/tmp/hi0-custom-vault-\(UUID().uuidString)"
        let service = resolveHi0KeychainService(
            dataDirOverride: customDir,
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )

        let canonical = canonicalizeHi0DataDirPath(customDir, homeDirectory: fakeHome)
        let expectedHash = SHA256.hash(data: Data(canonical.utf8))
            .prefix(8)
            .map { String(format: "%02x", $0) }
            .joined()
        XCTAssertEqual(service, "\(defaultHi0KeychainService).\(expectedHash)")
        XCTAssertEqual(expectedHash.count, 16)
        XCTAssertNotEqual(service, defaultHi0KeychainService)
    }

    func testResolveHi0KeychainServiceCanonicalizesSymlinksAndTrailingSlashes() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory
            .appendingPathComponent("hi0-keychain-symlink-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }

        let fakeHome = root.appendingPathComponent("home", isDirectory: true)
        let realDataDir = root.appendingPathComponent("real-data", isDirectory: true)
        try fm.createDirectory(at: realDataDir, withIntermediateDirectories: true)

        let symlinkDataDir = root.appendingPathComponent("link-data", isDirectory: true)
        try fm.createSymbolicLink(at: symlinkDataDir, withDestinationURL: realDataDir)

        let fromReal = resolveHi0KeychainService(
            dataDirOverride: realDataDir.path,
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        let fromRealTrailingSlash = resolveHi0KeychainService(
            dataDirOverride: realDataDir.path + "/",
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        let fromSymlink = resolveHi0KeychainService(
            dataDirOverride: symlinkDataDir.path,
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        let fromSymlinkTrailingSlash = resolveHi0KeychainService(
            dataDirOverride: symlinkDataDir.path + "/./",
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )

        XCTAssertEqual(fromReal, fromRealTrailingSlash)
        XCTAssertEqual(fromReal, fromSymlink)
        XCTAssertEqual(fromReal, fromSymlinkTrailingSlash)

        // Verify symlinked ancestor resolution even before the nested target directory exists on disk.
        let nonExistentViaReal = realDataDir.appendingPathComponent("nested/not-yet-created").path
        let nonExistentViaSymlink = symlinkDataDir.appendingPathComponent("nested/not-yet-created/").path
        let serviceViaReal = resolveHi0KeychainService(
            dataDirOverride: nonExistentViaReal,
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        let serviceViaSymlink = resolveHi0KeychainService(
            dataDirOverride: nonExistentViaSymlink,
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(serviceViaReal, serviceViaSymlink)
        XCTAssertNotEqual(serviceViaReal, fromReal)

        // Verify /tmp vs /private/tmp equivalence on macOS even before the directory exists.
        let tmpName = "hi0-tmp-nonexistent-\(UUID().uuidString)"
        let viaTmp = resolveHi0KeychainService(
            dataDirOverride: "/tmp/\(tmpName)",
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        let viaPrivateTmp = resolveHi0KeychainService(
            dataDirOverride: "/private/tmp/\(tmpName)/",
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(viaTmp, viaPrivateTmp)
    }

    func testResolveHi0KeychainServiceFallsBackToEnvAndPlistAndDistinguishesCustomDirs() {
        let fakeHome = URL(fileURLWithPath: "/tmp/hi0-keychain-home-\(UUID().uuidString)", isDirectory: true)
        let envDir = "/tmp/hi0-env-dir-\(UUID().uuidString)"
        let plistDir = "/tmp/hi0-plist-dir-\(UUID().uuidString)"
        let cliDir = "/tmp/hi0-cli-dir-\(UUID().uuidString)"

        let fromEnv = resolveHi0KeychainService(
            dataDirOverride: nil,
            environment: ["HI0_DATA_DIR": envDir],
            plistDataDir: plistDir,
            homeDirectory: fakeHome
        )
        let fromEnvExplicit = resolveHi0KeychainService(
            dataDirOverride: envDir,
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(fromEnv, fromEnvExplicit)

        let fromPlist = resolveHi0KeychainService(
            dataDirOverride: nil,
            environment: [:],
            plistDataDir: plistDir,
            homeDirectory: fakeHome
        )
        let fromPlistExplicit = resolveHi0KeychainService(
            dataDirOverride: plistDir,
            environment: [:],
            plistDataDir: nil,
            homeDirectory: fakeHome
        )
        XCTAssertEqual(fromPlist, fromPlistExplicit)

        let fromCli = resolveHi0KeychainService(
            dataDirOverride: cliDir,
            environment: ["HI0_DATA_DIR": envDir],
            plistDataDir: plistDir,
            homeDirectory: fakeHome
        )

        XCTAssertNotEqual(fromEnv, defaultHi0KeychainService)
        XCTAssertNotEqual(fromPlist, defaultHi0KeychainService)
        XCTAssertNotEqual(fromCli, defaultHi0KeychainService)
        XCTAssertNotEqual(fromEnv, fromPlist)
        XCTAssertNotEqual(fromEnv, fromCli)
        XCTAssertNotEqual(fromPlist, fromCli)
    }

    // MARK: - Shell HTML page builders

    func testEscapeHTML() {
        XCTAssertEqual(
            escapeHTML(#"<div class="x">A & B</div>"#),
            "&lt;div class=&quot;x&quot;&gt;A &amp; B&lt;/div&gt;"
        )
    }

    func testBootAndStartupErrorPagesShareTokensChromeAndLocalization() {
        let enStrings = ShellStrings.forLocale("en", appName: "Hi0 Computer", isExternalHub: false)
        let zhStrings = ShellStrings.forLocale("zh-Hans", appName: "Hi0 Computer", isExternalHub: false)

        let bootEn = bootPageHTML(
            locale: "en",
            appDisplayName: #"Hi0 <Preview> & "Test""#,
            strings: enStrings
        )
        XCTAssertTrue(bootEn.contains(#"<html lang="en">"#))
        XCTAssertTrue(bootEn.contains("*, *::before, *::after { box-sizing: border-box; }"))
        XCTAssertTrue(bootEn.contains("--accent: #3888F0;"))
        XCTAssertTrue(bootEn.contains("--accent-hover:"))
        XCTAssertTrue(bootEn.contains("--spinner-track:"))
        XCTAssertTrue(bootEn.contains("user-select: none; -webkit-user-select: none;"))
        XCTAssertTrue(bootEn.contains(#"<div class="drag-strip" id="hi0-drag-strip"></div>"#))
        XCTAssertTrue(bootEn.contains("window.webkit.messageHandlers.hi0WindowDrag.postMessage('drag')"))
        XCTAssertTrue(bootEn.contains("window.webkit.messageHandlers.hi0WindowDrag.postMessage('zoom')"))
        XCTAssertEqual(bootEn.components(separatedBy: "getElementById('hi0-drag-strip')").count - 1, 1)
        XCTAssertTrue(bootEn.contains(#"<h1 class="title">Hi0 &lt;Preview&gt; &amp; &quot;Test&quot;</h1>"#))
        XCTAssertTrue(bootEn.contains("<span>Starting local service…</span>"))

        let bootZh = bootPageHTML(locale: "zh-Hans", appDisplayName: "Hi0 Computer", strings: zhStrings)
        XCTAssertTrue(bootZh.contains(#"<html lang="zh-Hans">"#))
        XCTAssertTrue(bootZh.contains("<span>正在启动本地服务…</span>"))

        let errEn = startupErrorPageHTML(
            locale: "en",
            title: "Startup <Failed>",
            detail: #"Check "logs" & retry"#,
            strings: enStrings
        )
        XCTAssertTrue(errEn.contains(#"<html lang="en">"#))
        XCTAssertTrue(errEn.contains("*, *::before, *::after { box-sizing: border-box; }"))
        XCTAssertTrue(errEn.contains("--accent: #3888F0;"))
        XCTAssertTrue(errEn.contains("background: var(--bg); color: var(--ink);"))
        XCTAssertTrue(errEn.contains("background: var(--card); border: 1px solid var(--border);"))
        XCTAssertTrue(errEn.contains("background: var(--accent);"))
        XCTAssertFalse(errEn.contains("user-select: none"))
        XCTAssertTrue(errEn.contains(#"<div class="drag-strip" id="hi0-drag-strip"></div>"#))
        XCTAssertTrue(errEn.contains("window.webkit.messageHandlers.hi0WindowDrag.postMessage('drag')"))
        XCTAssertTrue(errEn.contains("window.webkit.messageHandlers.hi0WindowDrag.postMessage('zoom')"))
        XCTAssertTrue(errEn.contains("window.webkit.messageHandlers.hi0Retry.postMessage('retry')"))
        XCTAssertEqual(errEn.components(separatedBy: "getElementById('hi0-drag-strip')").count - 1, 1)
        XCTAssertTrue(errEn.contains("<h1>Startup &lt;Failed&gt;</h1>"))
        XCTAssertTrue(errEn.contains(#"<p class="detail">Check &quot;logs&quot; &amp; retry</p>"#))
        XCTAssertTrue(errEn.contains(">Retry</button>"))

        let errZh = startupErrorPageHTML(
            locale: "zh-Hans",
            title: "启动失败",
            detail: "请检查日志",
            strings: zhStrings
        )
        XCTAssertTrue(errZh.contains(#"<html lang="zh-Hans">"#))
        XCTAssertTrue(errZh.contains(">重试启动</button>"))
    }
}
