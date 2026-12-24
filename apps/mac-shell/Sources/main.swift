import AVFoundation
import Cocoa
import Darwin
import Security
import WebKit

private struct ShellStrings {
    let openSpace: String
    let hideWindow: String
    let runtimeRunning: String
    let runtimeStarting: String
    let bootStarting: String
    let openInBrowser: String
    let openLogsFolder: String
    let reload: String
    let quitHi0: String
    let editMenu: String
    let undo: String
    let redo: String
    let cut: String
    let copy: String
    let paste: String
    let selectAll: String
    let viewMenu: String
    let enterFullScreen: String
    let windowMenu: String
    let minimize: String
    let zoom: String
    let quitConfirmTitle: String
    let quitConfirmMessage: String
    let quitConfirmAction: String
    let cancel: String

    static func forLocale(
        _ locale: String,
        appName: String = "Hi0 Computer",
        isExternalHub: Bool = false
    ) -> ShellStrings {
        switch locale {
        case "zh-Hans":
            return ShellStrings(
                openSpace: "打开 Hi0 窗口",
                hideWindow: "隐藏 Hi0 窗口",
                runtimeRunning: isExternalHub ? "已连接外部预览服务" : "后台运行中",
                runtimeStarting: isExternalHub ? "正在连接预览服务…" : "正在启动后台服务…",
                bootStarting: isExternalHub ? "正在连接预览服务…" : "正在启动本地服务…",
                openInBrowser: "在浏览器中打开",
                openLogsFolder: "打开日志文件夹",
                reload: "重新加载",
                quitHi0: "退出 \(appName)",
                editMenu: "编辑",
                undo: "撤销",
                redo: "重做",
                cut: "剪切",
                copy: "拷贝",
                paste: "粘贴",
                selectAll: "全选",
                viewMenu: "显示",
                enterFullScreen: "进入全屏幕",
                windowMenu: "窗口",
                minimize: "最小化",
                zoom: "缩放",
                quitConfirmTitle: "确定退出 \(appName) 吗？",
                quitConfirmMessage: isExternalHub
                    ? "预览窗口将关闭，外部预览服务将继续保持运行。"
                    : "后台容器和任务将会停止。",
                quitConfirmAction: "退出",
                cancel: "取消"
            )
        default:
            return ShellStrings(
                openSpace: "Open Hi0 Window",
                hideWindow: "Hide Hi0 Window",
                runtimeRunning: isExternalHub ? "Attached to External Preview" : "Running in Background",
                runtimeStarting: isExternalHub ? "Connecting to Preview Service…" : "Starting Background Service…",
                bootStarting: isExternalHub ? "Connecting to preview service…" : "Starting local service…",
                openInBrowser: "Open in Browser",
                openLogsFolder: "Open Logs Folder",
                reload: "Reload",
                quitHi0: "Quit \(appName)",
                editMenu: "Edit",
                undo: "Undo",
                redo: "Redo",
                cut: "Cut",
                copy: "Copy",
                paste: "Paste",
                selectAll: "Select All",
                viewMenu: "View",
                enterFullScreen: "Enter Full Screen",
                windowMenu: "Window",
                minimize: "Minimize",
                zoom: "Zoom",
                quitConfirmTitle: "Quit \(appName)?",
                quitConfirmMessage: isExternalHub
                    ? "The preview window will close while the external preview service keeps running."
                    : "Active background tasks and container session will stop.",
                quitConfirmAction: "Quit",
                cancel: "Cancel"
            )
        }
    }

    static func normalizeLocale(_ raw: String?) -> String {
        guard let raw else { return "en" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: "-")
        let lower = trimmed.lowercased()
        if lower.hasPrefix("zh") { return "zh-Hans" }
        return "en"
    }
}

private let hi0MarkSVG = #"""
<svg xmlns="http://www.w3.org/2000/svg" width="38" height="38" viewBox="132 132 760 760" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M 452.5 184.1 A 27.0 27.0 0 0 1 472.4 181.9 L 753.9 259.7 A 26.0 26.0 0 0 1 773.0 284.8 L 773.0 304.6 A 6.0 6.0 0 0 0 777.2 310.3 L 800.0 317.6 A 20.0 20.0 0 0 1 814.0 336.6 L 814.0 524.6 A 22.0 22.0 0 0 1 804.7 542.6 L 772.1 565.5 A 5.0 5.0 0 0 0 770.0 569.6 L 770.0 573.3 A 5.0 5.0 0 0 0 773.6 578.1 L 799.7 585.8 A 20.0 20.0 0 0 1 814.0 604.9 L 814.0 664.4 A 22.0 22.0 0 0 1 804.4 682.5 L 576.2 838.0 A 26.0 26.0 0 0 1 554.1 841.4 L 227.1 743.1 A 24.0 24.0 0 0 1 210.0 720.2 L 210.0 695.0 A 22.0 22.0 0 0 1 216.3 679.6 L 296.7 597.4 A 22.0 22.0 0 0 1 316.6 591.2 L 351.1 597.9 A 5.0 5.0 0 0 0 357.0 592.9 L 357.0 584.7 A 5.0 5.0 0 0 0 353.5 579.9 L 320.5 569.5 A 25.0 25.0 0 0 1 303.0 545.7 L 303.0 278.4 A 24.0 24.0 0 0 1 315.7 257.2 Z M 374.5 322.8 C 420.2 328.0 526.8 360.0 572.5 382.2 C 589.9 387.4 600.5 401.2 600.5 418.6 C 606.0 453.7 606.0 542.8 600.5 574.6 C 600.5 592.0 589.9 599.4 572.5 594.2 C 526.8 589.0 420.2 557.0 374.5 534.8 C 357.1 529.6 346.5 515.8 346.5 498.4 C 341.0 463.3 341.0 374.2 346.5 342.4 C 346.5 325.0 357.1 317.6 374.5 322.8 Z M 318.3 689.3 A 7.5 7.5 0 0 1 325.9 687.3 L 465.1 729.1 A 6.6 6.6 0 0 1 467.9 740.0 L 462.2 745.9 A 7.5 7.5 0 0 1 454.6 747.9 L 315.4 706.1 A 6.6 6.6 0 0 1 312.6 695.2 Z M 559.2 694.9 A 5.5 5.5 0 0 1 564.7 693.5 L 586.8 700.1 A 5.5 5.5 0 0 1 589.2 709.2 L 576.8 721.9 A 5.5 5.5 0 0 1 571.3 723.3 L 549.2 716.7 A 5.5 5.5 0 0 1 546.8 707.6 Z M 432.0 425.8 L 432.0 464.8 C 432.0 475.2 423.5 481.2 413.0 478.1 C 402.5 474.9 394.0 463.8 394.0 453.3 L 394.0 414.3 C 394.0 403.9 402.5 397.9 413.0 401.1 C 423.5 404.2 432.0 415.3 432.0 425.8 Z M 544.5 459.5 L 544.5 498.5 C 544.5 509.0 536.0 514.9 525.5 511.8 C 515.0 508.7 506.5 497.6 506.5 487.1 L 506.5 448.1 C 506.5 437.6 515.0 431.7 525.5 434.8 C 536.0 437.9 544.5 449.0 544.5 459.5 Z" /></svg>
"""#

private func resolveAppBundleId() -> String {
    let raw = (Bundle.main.bundleIdentifier ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return raw.isEmpty ? "app.hi0.space" : raw
}

private func resolveAppDisplayName() -> String {
    for key in ["CFBundleDisplayName", "CFBundleName"] {
        if let val = (Bundle.main.object(forInfoDictionaryKey: key) as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !val.isEmpty {
            return val
        }
    }
    return "Hi0 Computer"
}

private func isLSUIElementBundle() -> Bool {
    if let b = Bundle.main.object(forInfoDictionaryKey: "LSUIElement") as? Bool {
        return b
    }
    if let n = Bundle.main.object(forInfoDictionaryKey: "LSUIElement") as? NSNumber {
        return n.boolValue
    }
    if let s = (Bundle.main.object(forInfoDictionaryKey: "LSUIElement") as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased(),
       !s.isEmpty {
        return s != "false" && s != "0" && s != "no"
    }
    return true
}

private struct ResolvedHi0DataDir {
    let url: URL
    let isCustomOverride: Bool
}

private func resolveHi0DataDirInfo() -> ResolvedHi0DataDir {
    let defaultURL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/Hi0")
        .standardizedFileURL
    if let envDataDir = ProcessInfo.processInfo.environment["HI0_DATA_DIR"]?
        .trimmingCharacters(in: .whitespacesAndNewlines),
       !envDataDir.isEmpty {
        let expanded = (envDataDir as NSString).expandingTildeInPath
        let resolved = URL(fileURLWithPath: expanded).standardizedFileURL
        return ResolvedHi0DataDir(url: resolved, isCustomOverride: resolved.path != defaultURL.path)
    }
    if let plistDataDir = (Bundle.main.object(forInfoDictionaryKey: "HI0DataDir") as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
       !plistDataDir.isEmpty {
        let expanded = (plistDataDir as NSString).expandingTildeInPath
        let resolved = URL(fileURLWithPath: expanded).standardizedFileURL
        return ResolvedHi0DataDir(url: resolved, isCustomOverride: resolved.path != defaultURL.path)
    }
    return ResolvedHi0DataDir(url: defaultURL, isCustomOverride: false)
}

private func resolveHi0DataDir() -> URL {
    resolveHi0DataDirInfo().url
}

private func resolveHi0LogDir() -> URL {
    let info = resolveHi0DataDirInfo()
    if info.isCustomOverride {
        return info.url.appendingPathComponent("logs")
    }
    return FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Logs/Hi0")
}

private func formatPathForUserDisplay(_ url: URL) -> String {
    let homePath = FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path
    let targetPath = url.standardizedFileURL.path
    if targetPath.hasPrefix(homePath + "/") {
        return "~" + String(targetPath.dropFirst(homePath.count))
    }
    return targetPath
}

@_silgen_name("flock")
private func posixFlock(_ fd: Int32, _ operation: Int32) -> Int32

/// Exclusive `flock`-backed single-instance guard on `<HI0_DATA_DIR>/.hi0-shell.lock`.
/// Prevents a second launch from SIGTERM/SIGKILLing the first instance's Hub; instead notifies
/// and focuses the running instance and exits cleanly.
final class SingleInstanceLock {
    static var activateNotificationName: Notification.Name {
        Notification.Name("\(resolveAppBundleId()).activateInstance")
    }

    private var fd: Int32
    let lockPath: String

    private init(fd: Int32, lockPath: String) {
        self.fd = fd
        self.lockPath = lockPath
    }

    deinit {
        release()
    }

    func release() {
        if fd >= 0 {
            _ = posixFlock(fd, LOCK_UN)
            _ = Darwin.close(fd)
            fd = -1
        }
    }

    static func acquireOrFocusExisting() -> SingleInstanceLock? {
        let dataDir = resolveHi0DataDir()
        try? FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        let lockURL = dataDir.appendingPathComponent(".hi0-shell.lock")
        let lockPath = lockURL.path

        let fd = Darwin.open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        if fd < 0 {
            // Fail-open on unexpected filesystem error so the app can still start
            return SingleInstanceLock(fd: -1, lockPath: lockPath)
        }

        if posixFlock(fd, LOCK_EX | LOCK_NB) == 0 {
            let pidString = "\(ProcessInfo.processInfo.processIdentifier)\n"
            _ = Darwin.ftruncate(fd, 0)
            _ = Darwin.lseek(fd, 0, SEEK_SET)
            pidString.withCString { cstr in
                _ = Darwin.write(fd, cstr, strlen(cstr))
            }
            return SingleInstanceLock(fd: fd, lockPath: lockPath)
        }

        let lockErr = errno
        if lockErr == EWOULDBLOCK || lockErr == EAGAIN {
            let existingPid = readExistingPid(fd: fd)
            _ = Darwin.close(fd)
            notifyAndFocusExisting(lockPath: lockPath, existingPid: existingPid)
            return nil
        }

        _ = Darwin.close(fd)
        return SingleInstanceLock(fd: -1, lockPath: lockPath)
    }

    private static func readExistingPid(fd: Int32) -> pid_t? {
        _ = Darwin.lseek(fd, 0, SEEK_SET)
        var buffer = [CChar](repeating: 0, count: 64)
        let n = Darwin.read(fd, &buffer, buffer.count - 1)
        guard n > 0 else { return nil }
        let raw = String(cString: buffer).trimmingCharacters(in: .whitespacesAndNewlines)
        guard let pid = Int32(raw), pid > 1 else { return nil }
        return pid
    }

    private static func notifyAndFocusExisting(lockPath: String, existingPid: pid_t?) {
        // Wake an accessory/hidden primary instance so it switches to .regular and opens its window
        DistributedNotificationCenter.default().postNotificationName(
            activateNotificationName,
            object: lockPath,
            userInfo: nil,
            deliverImmediately: true
        )
        let selfPid = ProcessInfo.processInfo.processIdentifier
        if let pid = existingPid, pid != selfPid,
           let running = NSRunningApplication(processIdentifier: pid) {
            running.activate(options: [.activateAllWindows])
            return
        }
        let bundleId = resolveAppBundleId()
        for running in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
            where running.processIdentifier != selfPid {
            running.activate(options: [.activateAllWindows])
            break
        }
    }
}

/// Asynchronous size-rotating shell logger backed by a serial background queue and cached
/// ISO-8601 formatter (never blocks the AppKit main thread on disk I/O).
private final class RotatingFileLogger: @unchecked Sendable {
    private let queue: DispatchQueue
    private let formatter: ISO8601DateFormatter
    private let logDir: URL
    private let logFile: URL
    private let backupFile: URL
    private let maxBytes: UInt64
    private var fileHandle: FileHandle?
    private var currentSize: UInt64 = 0

    init(fileName: String = "hi0-shell.log", maxBytes: UInt64 = 5 * 1024 * 1024) {
        self.queue = DispatchQueue(label: "\(resolveAppBundleId()).shell.logger", qos: .utility)
        self.formatter = ISO8601DateFormatter()
        self.logDir = resolveHi0LogDir()
        self.logFile = logDir.appendingPathComponent(fileName)
        self.backupFile = logDir.appendingPathComponent("\(fileName).1")
        self.maxBytes = maxBytes
    }

    deinit {
        try? fileHandle?.close()
    }

    func log(_ message: String) {
        let timestamp = Date()
        queue.async { [self] in
            writeLine(message, timestamp: timestamp)
        }
    }

    func flush() {
        queue.sync { [self] in
            if let handle = fileHandle {
                try? handle.synchronize()
            }
        }
    }

    private func ensureOpenHandle() -> FileHandle? {
        let fm = FileManager.default
        if let handle = fileHandle, fm.fileExists(atPath: logFile.path) {
            return handle
        }
        closeHandle()
        try? fm.createDirectory(at: logDir, withIntermediateDirectories: true)
        if !fm.fileExists(atPath: logFile.path) {
            fm.createFile(atPath: logFile.path, contents: nil)
        }
        guard let handle = try? FileHandle(forWritingTo: logFile) else {
            return nil
        }
        if let endOffset = try? handle.seekToEnd() {
            currentSize = endOffset
        } else {
            currentSize = 0
        }
        fileHandle = handle
        return handle
    }

    private func closeHandle() {
        if let handle = fileHandle {
            try? handle.close()
            fileHandle = nil
        }
    }

    private func rotateIfNeeded(incomingBytes: UInt64) {
        guard currentSize + incomingBytes > maxBytes else { return }
        closeHandle()
        let fm = FileManager.default
        if fm.fileExists(atPath: backupFile.path) {
            try? fm.removeItem(at: backupFile)
        }
        if fm.fileExists(atPath: logFile.path) {
            try? fm.moveItem(at: logFile, to: backupFile)
        }
        fm.createFile(atPath: logFile.path, contents: nil)
        currentSize = 0
    }

    private func writeLine(_ message: String, timestamp: Date) {
        let line = "[\(formatter.string(from: timestamp))] \(message)\n"
        guard let data = line.data(using: .utf8) else { return }
        let incoming = UInt64(data.count)
        if fileHandle == nil {
            _ = ensureOpenHandle()
        }
        rotateIfNeeded(incomingBytes: incoming)
        guard let handle = ensureOpenHandle() else { return }
        do {
            try handle.write(contentsOf: data)
            currentSize += incoming
        } catch {
            closeHandle()
        }
    }
}

private let hi0ShellCommandPrefix = "__HI0_SHELL_CMD__ "
private let hi0HubListeningPrefix = "[hi0-hub] listening"

private struct ShellWakeCommand: Decodable {
    let action: String
    let focus: Bool?
    let force: Bool?
    let reason: String?
    let sessionKey: String?
}

private final class FullBleedWindow: NSWindow {
    var isTransitioningOrInFullScreen = false

    override var contentLayoutRect: NSRect {
        if isTransitioningOrInFullScreen || styleMask.contains(.fullScreen) {
            return NSRect(origin: .zero, size: frame.size)
        }
        return super.contentLayoutRect
    }

    override func contentRect(forFrameRect frameRect: NSRect) -> NSRect {
        if isTransitioningOrInFullScreen || styleMask.contains(.fullScreen) {
            return NSRect(origin: .zero, size: frameRect.size)
        }
        return super.contentRect(forFrameRect: frameRect)
    }
}

private final class FullBleedWebView: WKWebView {
    override var safeAreaInsets: NSEdgeInsets {
        NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0)
    }

    override var safeAreaRect: NSRect {
        bounds
    }
}

private final class FullBleedContainerView: NSView {
    weak var hostedWebView: WKWebView?
    var onEffectiveAppearanceChanged: (() -> Void)?

    override var safeAreaInsets: NSEdgeInsets {
        NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0)
    }

    override var safeAreaRect: NSRect {
        bounds
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        onEffectiveAppearanceChanged?()
    }

    override func layout() {
        super.layout()
        if let webView = hostedWebView, webView.frame != bounds {
            webView.frame = bounds
        }
    }

    override func resizeSubviews(withOldSize oldSize: NSSize) {
        super.resizeSubviews(withOldSize: oldSize)
        hostedWebView?.frame = bounds
    }
}

private struct ExternalHubConfig {
    let baseURL: URL
    let host: String
    let port: Int
    let inlineSessionToken: String?
    let inlineViewerToken: String?
}

private enum ExternalHubAuthKind {
    case noAuth
    case sessionToken(String)
    case inlineViewerToken(String)
    case mintedViewerToken(token: String, mcpSessionId: String?, bearerToken: String, userId: String)
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private static let cloudCanvasColor = NSColor(
        srgbRed: 249.0 / 255.0,
        green: 249.0 / 255.0,
        blue: 250.0 / 255.0,
        alpha: 1.0
    )
    private static let abyssCanvasColor = NSColor(
        srgbRed: 5.0 / 255.0,
        green: 7.0 / 255.0,
        blue: 10.0 / 255.0,
        alpha: 1.0
    )
    private static let dynamicShellBgColor = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? AppDelegate.abyssCanvasColor
            : AppDelegate.cloudCanvasColor
    }

    private let singleInstanceLock: SingleInstanceLock
    private let logger = RotatingFileLogger()
    private let appDisplayName: String = resolveAppDisplayName()
    private let isAccessoryUIElement: Bool = isLSUIElementBundle()
    private let dataDirInfo: ResolvedHi0DataDir = resolveHi0DataDirInfo()
    private var activateObserver: NSObjectProtocol?
    private var isShowingQuitAlert = false
    private var window: FullBleedWindow!
    private var containerView: FullBleedContainerView!
    private var unifiedToolbar: NSToolbar?
    private var webView: FullBleedWebView!
    private var hubProcess: Process?
    private var hubStdinPipe: Pipe?
    private var hubStdoutSource: DispatchSourceRead?
    private var hubStdoutCancelGroup: DispatchGroup?
    private var hubLogHandle: FileHandle?
    private let hubStdoutQueue = DispatchQueue(label: "com.hi0.hub-stdout")
    private let hubStdoutMaxLineBufferBytes = 64 * 1024
    private var hubStdoutLineBuffer = Data()
    private var hubStdoutDiscardingOversizedLine = false
    private var hubStdoutReachedEOF = false
    private var lastWakeSessionKey: String?
    private var dismissedWakeSessionKey: String?
    private var statusItem: NSStatusItem?
    private var statusToggleWindowItem: NSMenuItem?
    private var statusRuntimeItem: NSMenuItem?
    private var statusBrowserItem: NSMenuItem?
    private var statusLogsItem: NSMenuItem?
    private var statusReloadItem: NSMenuItem?
    private var statusQuitItem: NSMenuItem?
    private let externalHubConfig: ExternalHubConfig?
    private let invalidExternalHubReason: String?
    private let isExternalHubMode: Bool
    private var externalHubAuth: ExternalHubAuthKind?
    private var isResolvingExternalHubAuth = false
    private var hubHost: String
    private var hubPort: Int
    private var hubURL: URL { URL(string: "http://\(hubHost):\(hubPort)")! }
    private var hubAuthURL: URL {
        if isExternalHubMode {
            return buildExternalHubEntryURL(for: externalHubAuth ?? .noAuth)
        }
        var comps = URLComponents(url: hubURL, resolvingAgainstBaseURL: false)
        comps?.path = "/"
        comps?.queryItems = [URLQueryItem(name: "sessionToken", value: hubSessionToken)]
        return comps?.url ?? hubURL
    }
    private var hubBrowserAuthURL: URL {
        hubAuthURL
    }
    private let hubSessionToken: String
    private let hasExternalSessionToken: Bool
    private var shellOwnsHub = false
    private var hubReady = false
    private var webViewLoadedHub = false
    private var webViewLoadInFlight = false
    private var webViewLoadRetryAttempts = 0
    private var webViewRetryWorkItem: DispatchWorkItem?
    private var hubWaitWorkItem: DispatchWorkItem?
    private let maxWebViewLoadRetryAttempts = 3
    private var loadingStarted = false
    private var pendingStartupError: (title: String, detail: String)?
    private var pendingShowMainWindow = false
    private var readinessPollGeneration: UInt64 = 0
    private var hubRestartAttempts = 0
    private var webViewCrashTracker = WebViewCrashTracker()
    private var hubLivenessTimer: DispatchSourceTimer?
    private var hubLivenessTracker = HubLivenessTracker()
    private var hubLivenessProbeInFlight = false
    private var isTerminating = false
    private var userHidWindow = false
    private var hideUnloadWorkItem: DispatchWorkItem?
    private let hideUnloadGraceSeconds: TimeInterval = 60.0
    private var currentLocale: String = ShellStrings.normalizeLocale(Locale.preferredLanguages.first)

    private var shellStrings: ShellStrings {
        ShellStrings.forLocale(currentLocale, appName: appDisplayName, isExternalHub: isExternalHubMode)
    }

    private var isIsolatedPreviewInstance: Bool {
        dataDirInfo.isCustomOverride || resolveAppBundleId() != "app.hi0.space"
    }

    init(singleInstanceLock: SingleInstanceLock) {
        self.singleInstanceLock = singleInstanceLock
        let env = ProcessInfo.processInfo.environment
        if let envToken = env["HI0_HUB_SESSION_TOKEN"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !envToken.isEmpty {
            self.hubSessionToken = envToken
            self.hasExternalSessionToken = true
        } else {
            self.hubSessionToken = AppDelegate.generateHubSessionToken()
            self.hasExternalSessionToken = false
        }

        let resolvedExternal = AppDelegate.resolveExternalHubSetting(environment: env)
        self.externalHubConfig = resolvedExternal.config
        self.invalidExternalHubReason = resolvedExternal.invalidReason
        self.isExternalHubMode = resolvedExternal.config != nil || resolvedExternal.invalidReason != nil

        if let ext = resolvedExternal.config {
            self.hubHost = ext.host
            self.hubPort = ext.port
        } else {
            self.hubHost = "127.0.0.1"
            let dataInfo = resolveHi0DataDirInfo()
            let isolatedPreview = dataInfo.isCustomOverride || resolveAppBundleId() != "app.hi0.space"
            self.hubPort = AppDelegate.resolveStandaloneHubPort(
                environment: env,
                isolatedPreview: isolatedPreview
            )
        }
        super.init()
    }

    private static func resolveExternalHubSetting(
        environment: [String: String]
    ) -> (config: ExternalHubConfig?, invalidReason: String?) {
        let rawCandidate: String?
        if let envRaw = environment["HI0_EXTERNAL_HUB_URL"] {
            let trimmed = envRaw.trimmingCharacters(in: .whitespacesAndNewlines)
            let lower = trimmed.lowercased()
            if trimmed.isEmpty || lower == "0" || lower == "false" || lower == "none" {
                return (nil, nil)
            }
            rawCandidate = trimmed
        } else if let envPort = (environment["HI0_PORT"] ?? environment["HI0_HUB_PORT"])?
            .trimmingCharacters(in: .whitespacesAndNewlines),
                  !envPort.isEmpty {
            // Explicit HI0_PORT / HI0_HUB_PORT without HI0_EXTERNAL_HUB_URL forces standalone mode
            return (nil, nil)
        } else if let plistRaw = (Bundle.main.object(forInfoDictionaryKey: "HI0ExternalHubURL") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
                  !plistRaw.isEmpty {
            rawCandidate = plistRaw
        } else {
            rawCandidate = nil
        }

        guard let raw = rawCandidate else {
            return (nil, nil)
        }
        guard let comps = URLComponents(string: raw),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http",
              let rawHost = comps.host?.lowercased(),
              rawHost == "127.0.0.1" || rawHost == "localhost" else {
            return (
                nil,
                "External preview Hub URL must use http://127.0.0.1:<port> or http://localhost:<port>."
            )
        }
        let port = comps.port ?? 80
        guard (1...65535).contains(port), port != 17700 else {
            return (
                nil,
                "External preview Hub port must be a valid loopback port and must never use protected production port 17700."
            )
        }
        let inlineSession = comps.queryItems?
            .first(where: { $0.name == "sessionToken" })?
            .value?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let inlineViewer = (
            comps.queryItems?.first(where: { $0.name == "viewerToken" })?.value
            ?? comps.queryItems?.first(where: { $0.name == "token" })?.value
        )?.trimmingCharacters(in: .whitespacesAndNewlines)

        var baseComps = URLComponents()
        baseComps.scheme = "http"
        baseComps.host = rawHost
        baseComps.port = port
        guard let baseURL = baseComps.url else {
            return (nil, "Malformed external preview Hub URL.")
        }
        return (
            ExternalHubConfig(
                baseURL: baseURL,
                host: rawHost,
                port: port,
                inlineSessionToken: (inlineSession?.isEmpty == false) ? inlineSession : nil,
                inlineViewerToken: (inlineViewer?.isEmpty == false) ? inlineViewer : nil
            ),
            nil
        )
    }

    private static func resolveStandaloneHubPort(
        environment: [String: String],
        isolatedPreview: Bool
    ) -> Int {
        var requestedPort: Int?
        if let rawPort = environment["HI0_PORT"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawPort.isEmpty,
           let parsed = Int(rawPort) {
            requestedPort = parsed
        } else if let rawHubPort = environment["HI0_HUB_PORT"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawHubPort.isEmpty,
                  let parsed = Int(rawHubPort) {
            requestedPort = parsed
        } else if let plistNum = Bundle.main.object(forInfoDictionaryKey: "HI0Port") as? NSNumber {
            requestedPort = plistNum.intValue
        } else if let plistStr = (Bundle.main.object(forInfoDictionaryKey: "HI0Port") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
                  !plistStr.isEmpty,
                  let parsed = Int(plistStr) {
            requestedPort = parsed
        }

        if let port = requestedPort {
            if (1...65535).contains(port) && port != 17700 && (!isolatedPreview || port != 1108) {
                return port
            }
            return pickIsolatedFreeLocalPort() ?? 17789
        }
        if isolatedPreview {
            return pickIsolatedFreeLocalPort() ?? 17789
        }
        return 1108
    }

    private static func pickIsolatedFreeLocalPort() -> Int? {
        for _ in 0..<8 {
            let fd = socket(AF_INET, SOCK_STREAM, 0)
            guard fd >= 0 else { return nil }
            defer { close(fd) }
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = 0
            addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
            let bindRes = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
            guard bindRes == 0 else { continue }
            var boundAddr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let nameRes = withUnsafeMutablePointer(to: &boundAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    getsockname(fd, $0, &len)
                }
            }
            guard nameRes == 0 else { continue }
            let candidate = Int(UInt16(bigEndian: boundAddr.sin_port))
            if candidate > 0 && candidate != 17700 && candidate != 1108 {
                return candidate
            }
        }
        return nil
    }

    private func buildExternalHubEntryURL(for auth: ExternalHubAuthKind) -> URL {
        var comps = URLComponents(url: hubURL, resolvingAgainstBaseURL: false)
        comps?.path = "/"
        switch auth {
        case .noAuth:
            comps?.queryItems = nil
        case .sessionToken(let tok):
            comps?.queryItems = [URLQueryItem(name: "sessionToken", value: tok)]
        case .inlineViewerToken(let tok):
            comps?.queryItems = [
                URLQueryItem(name: "mcp", value: "1"),
                URLQueryItem(name: "token", value: tok)
            ]
        case .mintedViewerToken(let tok, _, _, _):
            comps?.queryItems = [
                URLQueryItem(name: "mcp", value: "1"),
                URLQueryItem(name: "token", value: tok)
            ]
        }
        return comps?.url ?? hubURL
    }

    static func generateHubSessionToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        arc4random_buf(&bytes, bytes.count)
        let hexChars: [Character] = Array("0123456789abcdef")
        var out = String()
        out.reserveCapacity(64)
        for byte in bytes {
            out.append(hexChars[Int(byte >> 4)])
            out.append(hexChars[Int(byte & 0x0f)])
        }
        return out
    }

    static func resolveShowWindowOnLaunch(
        arguments: [String] = CommandLine.arguments,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> Bool {
        if arguments.contains("--show-window") {
            return true
        }
        if arguments.contains("--background") || arguments.contains("--hidden") {
            return false
        }
        if let rawShow = environment["HI0_SHOW_WINDOW"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
           !rawShow.isEmpty {
            if rawShow == "0" || rawShow == "false" { return false }
            if rawShow == "1" || rawShow == "true" { return true }
        }
        if let rawHidden = environment["HI0_START_HIDDEN"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
           rawHidden == "1" || rawHidden == "true" {
            return false
        }
        return true
    }

    let showWindowOnLaunch: Bool = AppDelegate.resolveShowWindowOnLaunch()

    func applicationDidFinishLaunching(_ notification: Notification) {
        logShell("applicationDidFinishLaunching")
        activateObserver = DistributedNotificationCenter.default().addObserver(
            forName: SingleInstanceLock.activateNotificationName,
            object: singleInstanceLock.lockPath,
            queue: .main
        ) { [weak self] _ in
            guard let self, !self.isTerminating else { return }
            self.logShell("received activation request from secondary launch")
            self.showMainWindow()
        }
        setupMenu()
        setupStatusItem()
        // Overlap local Hub startup with WKWebView and window construction; any early error
        // or show request is deferred until window and webView finish initializing below.
        ensureHubAndLoad()

        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        #if DEBUG
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        #else
        config.preferences.setValue(false, forKey: "developerExtrasEnabled")
        #endif

        let bridgeScript = """
        (function() {
          if (window !== window.top) return;
          function send(kind, msg) {
            try {
              window.webkit.messageHandlers.hi0Log.postMessage(kind + ': ' + String(msg));
            } catch (_) {}
          }
          var origErr = console.error;
          console.error = function() {
            send('console.error', Array.prototype.slice.call(arguments).map(String).join(' '));
            return origErr.apply(console, arguments);
          };
          window.addEventListener('error', function(e) {
            send('window.error', (e && e.message) || e);
          });
          window.addEventListener('unhandledrejection', function(e) {
            send('unhandledrejection', (e && e.reason && (e.reason.stack || e.reason.message)) || e.reason);
          });
        })();
        """
        let nativeBridgeScript = """
        (function() {
          if (window !== window.top) return;
          var nextId = 1;
          var pending = Object.create(null);
          window.__hi0ResolvePickFolder = function(id, path) {
            var entry = pending[id];
            if (!entry) return;
            delete pending[id];
            entry.resolve(typeof path === 'string' ? path : null);
          };
          window.__hi0RejectPickFolder = function(id, reason) {
            var entry = pending[id];
            if (!entry) return;
            delete pending[id];
            entry.reject(new Error(reason || 'pickFolder failed'));
          };
          window.hi0Native = {
            isDesktopShell: true,
            platform: 'macos',
            secretStorageBackend: 'macos-keychain',
            startWindowDrag: function() {
              try { window.webkit.messageHandlers.hi0WindowDrag.postMessage('drag'); } catch (_) {}
            },
            toggleWindowZoom: function() {
              try { window.webkit.messageHandlers.hi0WindowDrag.postMessage('zoom'); } catch (_) {}
            },
            minimizeWindow: function() {
              try { window.webkit.messageHandlers.hi0WindowDrag.postMessage('minimize'); } catch (_) {}
            },
            closeWindow: function() {
              try { window.webkit.messageHandlers.hi0WindowDrag.postMessage('close'); } catch (_) {}
            },
            pickFolder: function() {
              return new Promise(function(resolve, reject) {
                var id = String(nextId++);
                pending[id] = { resolve: resolve, reject: reject };
                try {
                  window.webkit.messageHandlers.hi0PickFolder.postMessage({ id: id });
                } catch (err) {
                  delete pending[id];
                  reject(err);
                }
              });
            },
            setLocale: function(locale) {
              try {
                if (typeof locale === 'string' && locale) {
                  window.webkit.messageHandlers.hi0SetLocale.postMessage(locale);
                }
              } catch (_) {}
            },
            setTheme: function(theme) {
              try {
                if (typeof theme === 'string' && theme) {
                  window.webkit.messageHandlers.hi0SetTheme.postMessage(theme);
                }
              } catch (_) {}
            },
            quitForUpdate: function() {
              try { window.webkit.messageHandlers.hi0QuitForUpdate.postMessage('apply'); } catch (_) {}
            },
            requestAttention: function() {
              try { window.webkit.messageHandlers.hi0RequestAttention.postMessage('attention'); } catch (_) {}
            },
            openLogsFolder: function() {
              try { window.webkit.messageHandlers.hi0OpenLogsFolder.postMessage('open'); } catch (_) {}
            }
          };
          var markShell = function() {
            var root = document.documentElement;
            if (root) {
              root.dataset.hi0Shell = 'macos';
              if (!root.dataset.hi0Fullscreen) {
                root.dataset.hi0Fullscreen = 'false';
                root.style.setProperty('--hi0-macos-titlebar-inset', '28px');
              }
            }
          };
          markShell();
          document.addEventListener('DOMContentLoaded', markShell, { once: true });
        })();
        """
        let userContent = WKUserContentController()
        userContent.add(self, name: "hi0Log")
        userContent.add(self, name: "hi0PickFolder")
        userContent.add(self, name: "hi0WindowDrag")
        userContent.add(self, name: "hi0SetLocale")
        userContent.add(self, name: "hi0SetTheme")
        userContent.add(self, name: "hi0QuitForUpdate")
        userContent.add(self, name: "hi0Retry")
        userContent.add(self, name: "hi0RequestAttention")
        userContent.add(self, name: "hi0OpenLogsFolder")
        userContent.addUserScript(
            WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        userContent.addUserScript(
            WKUserScript(source: nativeBridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        config.userContentController = userContent

        let initialRect = NSRect(x: 0, y: 0, width: 1360, height: 880)
        webView = FullBleedWebView(frame: initialRect, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.autoresizingMask = [.width, .height]
        webView.wantsLayer = true
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = AppDelegate.dynamicShellBgColor

        containerView = FullBleedContainerView(frame: initialRect)
        containerView.wantsLayer = true
        containerView.autoresizingMask = [.width, .height]
        containerView.hostedWebView = webView
        containerView.onEffectiveAppearanceChanged = { [weak self] in
            self?.syncShellBackgroundLayers()
        }
        containerView.addSubview(webView)

        window = FullBleedWindow(
            contentRect: initialRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.collectionBehavior = [.managed, .fullScreenPrimary, .participatesInCycle]
        window.backgroundColor = AppDelegate.dynamicShellBgColor
        window.title = appDisplayName
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        let toolbar = NSToolbar(identifier: "Hi0UnifiedToolbar")
        unifiedToolbar = toolbar
        window.toolbar = toolbar
        window.toolbarStyle = .unified
        window.minSize = NSSize(width: 960, height: 640)
        window.center()
        window.contentView = containerView
        syncShellBackgroundLayers()

        if let pendingError = pendingStartupError {
            pendingStartupError = nil
            showStartupErrorPage(title: pendingError.title, detail: pendingError.detail)
        } else if showWindowOnLaunch || pendingShowMainWindow {
            pendingShowMainWindow = false
            showMainWindow()
        }
    }

    private func resolvedCanvasColor() -> NSColor {
        let appearance = window?.effectiveAppearance ?? NSApp.effectiveAppearance
        return appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? AppDelegate.abyssCanvasColor
            : AppDelegate.cloudCanvasColor
    }

    private func syncShellBackgroundLayers() {
        let solid = resolvedCanvasColor()
        window?.backgroundColor = AppDelegate.dynamicShellBgColor
        webView?.underPageBackgroundColor = solid
        var resolvedCG: CGColor = solid.cgColor
        let appearance = window?.effectiveAppearance ?? NSApp.effectiveAppearance
        appearance.performAsCurrentDrawingAppearance {
            resolvedCG = solid.cgColor
        }
        containerView?.layer?.backgroundColor = resolvedCG
        webView?.layer?.backgroundColor = resolvedCG
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hideMainWindow()
        return false
    }

    private func syncFullScreenStateToDOM(_ isFullScreen: Bool) {
        let fsLiteral = isFullScreen ? "true" : "false"
        let insetLiteral = isFullScreen ? "0px" : "28px"
        let js = """
        (function() {
          var r = document.documentElement;
          if (!r) return;
          r.dataset.hi0Fullscreen = '\(fsLiteral)';
          r.style.setProperty('--hi0-macos-titlebar-inset', '\(insetLiteral)');
        })();
        """
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func enforceFullBleedChrome(fullScreen: Bool) {
        window.isTransitioningOrInFullScreen = fullScreen
        if !window.styleMask.contains(.fullSizeContentView) {
            window.styleMask.insert(.fullSizeContentView)
        }
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        syncShellBackgroundLayers()
        if let container = containerView {
            let targetBounds = window.contentView?.superview?.bounds ?? NSRect(origin: .zero, size: window.frame.size)
            if fullScreen && container.frame != targetBounds {
                container.frame = targetBounds
            }
            webView.frame = container.bounds
            container.needsLayout = true
            webView.needsLayout = true
        }
        syncFullScreenStateToDOM(fullScreen)
    }

    func windowDidResize(_ notification: Notification) {
        guard let window, window.isTransitioningOrInFullScreen || window.styleMask.contains(.fullScreen) else {
            return
        }
        if let container = containerView {
            let targetBounds = window.contentView?.superview?.bounds ?? NSRect(origin: .zero, size: window.frame.size)
            if container.frame != targetBounds {
                container.frame = targetBounds
            }
            if webView.frame != container.bounds {
                webView.frame = container.bounds
            }
        }
    }

    func window(
        _ window: NSWindow,
        willUseFullScreenPresentationOptions proposedOptions: NSApplication.PresentationOptions
    ) -> NSApplication.PresentationOptions {
        // Detach the empty unified NSToolbar BEFORE AppKit constructs NSToolbarFullScreenWindow so
        // native macOS fullscreen never allocates a reserved 38–52pt white toolbar/titlebar strip.
        self.window.isTransitioningOrInFullScreen = true
        if self.window.toolbar != nil {
            self.window.toolbar?.isVisible = false
            self.window.toolbar = nil
        }
        enforceFullBleedChrome(fullScreen: true)
        return [.fullScreen, .autoHideMenuBar]
    }

    func windowWillEnterFullScreen(_ notification: Notification) {
        if window.toolbar != nil {
            window.toolbar?.isVisible = false
            window.toolbar = nil
        }
        enforceFullBleedChrome(fullScreen: true)
    }

    func windowDidEnterFullScreen(_ notification: Notification) {
        enforceFullBleedChrome(fullScreen: true)
    }

    func windowWillExitFullScreen(_ notification: Notification) {
        window.isTransitioningOrInFullScreen = false
        if !window.styleMask.contains(.fullSizeContentView) {
            window.styleMask.insert(.fullSizeContentView)
        }
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        syncShellBackgroundLayers()
        syncFullScreenStateToDOM(false)
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        window.isTransitioningOrInFullScreen = false
        if window.toolbar == nil, let toolbar = unifiedToolbar {
            window.toolbar = toolbar
            window.toolbarStyle = .unified
        }
        window.toolbar?.isVisible = true
        enforceFullBleedChrome(fullScreen: false)
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        self.window.isTransitioningOrInFullScreen = false
        if self.window.toolbar == nil, let toolbar = unifiedToolbar {
            self.window.toolbar = toolbar
            self.window.toolbarStyle = .unified
        }
        self.window.toolbar?.isVisible = true
        enforceFullBleedChrome(fullScreen: false)
    }

    func applicationWillTerminate(_ notification: Notification) {
        logShell("applicationWillTerminate")
        isTerminating = true
        stopHubLivenessMonitor()
        readinessPollGeneration &+= 1
        cancelPendingHideUnload()
        cancelPendingHubWait()
        cancelPendingWebViewRetry(resetAttempts: true)
        if let observer = activateObserver {
            DistributedNotificationCenter.default().removeObserver(observer)
            activateObserver = nil
        }
        revokeMintedExternalMcpSessionSync()
        stopManagedHubProcess(reason: "application terminating", synchronous: true)
        singleInstanceLock.release()
        logger.flush()
    }

    private func stopManagedHubProcess(
        reason: String,
        synchronous: Bool = false,
        gracefulTimeout: TimeInterval = 5.5,
        completion: (() -> Void)? = nil
    ) {
        guard !isExternalHubMode else {
            completion?()
            return
        }
        if let pipe = hubStdinPipe {
            try? pipe.fileHandleForWriting.close()
            hubStdinPipe = nil
        }

        let proc = hubProcess
        let owned = shellOwnsHub
        hubProcess = nil
        shellOwnsHub = false
        proc?.terminationHandler = nil

        guard owned, let proc, proc.isRunning else {
            cleanupHubStdoutBridge()
            completion?()
            return
        }

        let pid = proc.processIdentifier
        logShell("stopping managed hi0-hub pid=\(pid) (\(reason))")
        proc.terminate()

        if synchronous {
            let deadline = ProcessInfo.processInfo.systemUptime + gracefulTimeout
            while proc.isRunning && ProcessInfo.processInfo.systemUptime < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                logShell("force-killing hi0-hub pid=\(pid) (\(reason))")
                kill(pid, SIGKILL)
                let killDeadline = ProcessInfo.processInfo.systemUptime + 0.5
                while proc.isRunning && ProcessInfo.processInfo.systemUptime < killDeadline {
                    Thread.sleep(forTimeInterval: 0.02)
                }
            }
            cleanupHubStdoutBridge()
            completion?()
            return
        }

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let deadline = ProcessInfo.processInfo.systemUptime + gracefulTimeout
            while proc.isRunning && ProcessInfo.processInfo.systemUptime < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                self?.logShell("force-killing hi0-hub pid=\(pid) (\(reason))")
                kill(pid, SIGKILL)
                let killDeadline = ProcessInfo.processInfo.systemUptime + 0.5
                while proc.isRunning && ProcessInfo.processInfo.systemUptime < killDeadline {
                    Thread.sleep(forTimeInterval: 0.02)
                }
            }
            DispatchQueue.main.async {
                self?.cleanupHubStdoutBridge()
                completion?()
            }
        }
    }

    private func isLocalHubHost(_ host: String) -> Bool {
        host == "127.0.0.1" || host == "localhost" || host == "hi0.localhost"
    }

    private func percentDecodePath(_ raw: String) -> String? {
        let bytes = Array(raw.utf8)
        var out: [UInt8] = []
        out.reserveCapacity(bytes.count)
        var i = 0
        func hexVal(_ b: UInt8) -> UInt8? {
            switch b {
            case 48...57: return b - 48       // 0-9
            case 65...70: return b - 65 + 10  // A-F
            case 97...102: return b - 97 + 10 // a-f
            default: return nil
            }
        }
        while i < bytes.count {
            if bytes[i] == 37 { // '%'
                guard i + 2 < bytes.count,
                      let hi = hexVal(bytes[i + 1]),
                      let lo = hexVal(bytes[i + 2]) else {
                    return nil
                }
                let decoded = (hi << 4) | lo
                if decoded == 0 { return nil }
                out.append(decoded)
                i += 3
            } else {
                if bytes[i] == 0 { return nil }
                out.append(bytes[i])
                i += 1
            }
        }
        return String(bytes: out, encoding: .utf8)
    }

    /// Mirrors `win-shell`'s `is_untrusted_subframe_hub_path`: rejects `/api/*`, malformed/double
    /// percent-encoding, and `..` segments so API routes are excluded from trusted shell origins.
    private func isUntrustedHubApiPath(_ rawPath: String) -> Bool {
        guard let decodedOnce = percentDecodePath(rawPath) else {
            return true
        }
        if decodedOnce.contains("%") {
            return true
        }
        var segments: [String] = []
        for seg in decodedOnce.split(whereSeparator: { $0 == "/" || $0 == "\\" }) {
            let s = String(seg)
            if s.isEmpty || s == "." { continue }
            if s == ".." { return true }
            segments.append(s.lowercased())
        }
        return segments.first == "api"
    }

    private func rawPercentEncodedPath(for url: URL?) -> String {
        guard let url else { return "/" }
        if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
           !comps.percentEncodedPath.isEmpty {
            return comps.percentEncodedPath
        }
        return url.path.isEmpty ? "/" : url.path
    }

    private func isTrustedHubOrigin(_ origin: WKSecurityOrigin, url: URL?) -> Bool {
        let host = origin.host.lowercased()
        let proto = origin.protocol.lowercased()
        guard proto == "http" && isLocalHubHost(host) && origin.port == hubPort else {
            return false
        }
        if let url, isUntrustedHubApiPath(rawPercentEncodedPath(for: url)) {
            return false
        }
        return true
    }

    private func isTrustedHubURL(_ url: URL?) -> Bool {
        guard let url else { return false }
        let scheme = url.scheme?.lowercased() ?? ""
        let host = url.host?.lowercased() ?? ""
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        guard scheme == "http" && isLocalHubHost(host) && port == hubPort else {
            return false
        }
        return !isUntrustedHubApiPath(rawPercentEncodedPath(for: url))
    }

    private func isTrustedHubFrame(_ frameInfo: WKFrameInfo) -> Bool {
        guard frameInfo.isMainFrame else { return false }
        return isTrustedHubOrigin(frameInfo.securityOrigin, url: frameInfo.request.url)
    }

    private func isTrustedBootOrHubFrame(_ frameInfo: WKFrameInfo) -> Bool {
        guard frameInfo.isMainFrame else { return false }
        if isTrustedHubOrigin(frameInfo.securityOrigin, url: frameInfo.request.url) { return true }
        // Allow built-in boot/retry inline HTML loaded via loadHTMLString(baseURL: nil) before Hub loads
        if !webViewLoadedHub && frameInfo.securityOrigin.host.isEmpty {
            return true
        }
        return false
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "hi0Retry" {
            guard isTrustedBootOrHubFrame(message.frameInfo) else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.isTerminating else { return }
                self.readinessPollGeneration &+= 1
                self.cancelPendingHideUnload()
                self.cancelPendingWebViewRetry(resetAttempts: true)
                self.stopHubLivenessMonitor()
                self.webViewCrashTracker.reset()
                self.hubRestartAttempts = 0
                self.hubReady = false
                self.webViewLoadedHub = false
                self.webViewLoadInFlight = false
                self.loadingStarted = false
                self.showBootPage()
                if self.isExternalHubMode {
                    self.ensureHubAndLoad()
                    return
                }
                self.stopManagedHubProcess(reason: "user retry") { [weak self] in
                    guard let self, !self.isTerminating else { return }
                    if !self.isLocalPortAvailable(self.hubPort),
                       let freePort = self.pickNonReservedFreeLocalPort() {
                        self.logShell("port \(self.hubPort) occupied during retry; switching to \(freePort)")
                        self.hubPort = freePort
                    }
                    self.ensureHubAndLoad()
                }
            }
            return
        }
        if message.name == "hi0Log" {
            guard isTrustedBootOrHubFrame(message.frameInfo) else { return }
            let rawText = String(describing: message.body).prefix(1024)
            logShell("js \(rawText)")
            return
        }
        if message.name == "hi0QuitForUpdate" {
            guard isTrustedHubFrame(message.frameInfo) else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.logShell("quitForUpdate requested — terminating cleanly for atomic app swap")
                self.isTerminating = true
                self.readinessPollGeneration &+= 1
                NSApp.terminate(nil)
            }
            return
        }
        if message.name == "hi0SetLocale" {
            guard isTrustedHubFrame(message.frameInfo), let raw = message.body as? String else { return }
            let next = ShellStrings.normalizeLocale(raw)
            DispatchQueue.main.async { [weak self] in
                guard let self, self.currentLocale != next else { return }
                self.currentLocale = next
                self.setupMenu()
                self.refreshStatusMenuTitles()
            }
            return
        }
        if message.name == "hi0SetTheme" {
            guard isTrustedBootOrHubFrame(message.frameInfo), let raw = message.body as? String else { return }
            let mode = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch mode {
                case "dark":
                    self.window.appearance = NSAppearance(named: .darkAqua)
                case "light":
                    self.window.appearance = NSAppearance(named: .aqua)
                default:
                    self.window.appearance = nil
                }
                self.syncShellBackgroundLayers()
            }
            return
        }
        if message.name == "hi0RequestAttention" {
            guard isTrustedHubFrame(message.frameInfo) else { return }
            DispatchQueue.main.async {
                if !NSApp.isActive {
                    NSApp.requestUserAttention(.informationalRequest)
                }
            }
            return
        }
        if message.name == "hi0OpenLogsFolder" {
            guard isTrustedHubFrame(message.frameInfo) else { return }
            DispatchQueue.main.async { [weak self] in
                self?.openLogsFolder()
            }
            return
        }
        if message.name == "hi0WindowDrag" {
            guard isTrustedBootOrHubFrame(message.frameInfo) else { return }
            let action = message.body as? String ?? "drag"
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch action {
                case "zoom":
                    self.window.performZoom(nil)
                case "minimize":
                    self.window.miniaturize(nil)
                case "close":
                    self.hideMainWindow()
                default:
                    if let event = NSApp.currentEvent {
                        self.window.performDrag(with: event)
                    }
                }
            }
            return
        }
        if message.name == "hi0PickFolder" {
            guard isTrustedHubFrame(message.frameInfo) else { return }
            let requestId: String?
            if let dict = message.body as? [String: Any] {
                if let strId = dict["id"] as? String {
                    requestId = strId
                } else if let numId = dict["id"] as? NSNumber {
                    requestId = numId.stringValue
                } else {
                    requestId = nil
                }
            } else if let strId = message.body as? String {
                requestId = strId
            } else {
                requestId = nil
            }
            guard let requestId, !requestId.isEmpty else {
                logShell("hi0PickFolder missing request id")
                return
            }
            presentFolderPicker(requestId: requestId)
        }
    }

    private func presentFolderPicker(requestId: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.window.attachedSheet != nil {
                self.resolvePickFolder(requestId: requestId, path: nil)
                return
            }
            NSApp.activate()
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.canCreateDirectories = true
            panel.beginSheetModal(for: self.window) { [weak self] response in
                let selectedPath = (response == .OK) ? panel.url?.path : nil
                self?.resolvePickFolder(requestId: requestId, path: selectedPath)
            }
        }
    }

    private func resolvePickFolder(requestId: String, path: String?) {
        let idLiteral = jsonStringLiteral(requestId) ?? "\"\""
        let pathLiteral = path.flatMap { jsonStringLiteral($0) } ?? "null"
        let js = "window.__hi0ResolvePickFolder && window.__hi0ResolvePickFolder(\(idLiteral), \(pathLiteral));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func jsonStringLiteral(_ value: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let encoded = String(data: data, encoding: .utf8),
              encoded.count >= 2 else {
            return nil
        }
        return String(encoded.dropFirst().dropLast())
    }

    private func redactedURLForLog(_ url: URL?) -> String {
        guard let url else { return "nil" }
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return url.scheme ?? "unknown"
        }
        comps.query = nil
        comps.fragment = nil
        return comps.string ?? url.path
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // Allow subframes (e.g. sandboxed QuickLook HTML/PDF previews inside Space)
        if let targetFrame = navigationAction.targetFrame, !targetFrame.isMainFrame {
            let scheme = url.scheme?.lowercased() ?? ""
            if scheme == "http" || scheme == "https" {
                let host = url.host?.lowercased() ?? ""
                let isLocalHub = isLocalHubHost(host) || host.hasSuffix(".hi0.localhost")
                if navigationAction.navigationType == .linkActivated && !isLocalHub {
                    NSWorkspace.shared.open(url)
                    decisionHandler(.cancel)
                    return
                }
                decisionHandler(.allow)
            } else if scheme == "about" || scheme == "blob" {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
            return
        }
        // Main-frame navigation MUST remain strictly pinned to non-/api/* local Hi0 Hub origin or built-in about:blank boot page
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" {
            decisionHandler(.allow)
            return
        }
        let host = url.host?.lowercased() ?? ""
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        if scheme == "http" && isLocalHubHost(host) && port == hubPort {
            if !isUntrustedHubApiPath(rawPercentEncodedPath(for: url)) {
                decisionHandler(.allow)
                return
            }
            logShell("blocked untrusted Hub /api/* main-frame navigation: \(redactedURLForLog(url).prefix(160))")
            decisionHandler(.cancel)
            return
        }
        // User-clicked external links open in the system browser rather than inside the privileged WKWebView
        if navigationAction.navigationType == .linkActivated && (scheme == "https" || scheme == "http") {
            NSWorkspace.shared.open(url)
        } else {
            logShell("blocked untrusted main-frame navigation: \(redactedURLForLog(url).prefix(160))")
        }
        decisionHandler(.cancel)
    }

    private static func isBenignNavigationCancellation(_ error: Error) -> Bool {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return true
        }
        if (nsError.domain == WKErrorDomain || nsError.domain == "WebKitErrorDomain") && nsError.code == 102 {
            return true
        }
        return false
    }

    private func cancelPendingWebViewRetry(resetAttempts: Bool = false) {
        webViewRetryWorkItem?.cancel()
        webViewRetryWorkItem = nil
        if resetAttempts {
            webViewLoadRetryAttempts = 0
        }
    }

    private func handleWebViewNavigationFailure(stage: String, error: Error) {
        let nsError = error as NSError
        if AppDelegate.isBenignNavigationCancellation(error) {
            logShell("\(stage) ignored benign cancellation domain=\(nsError.domain) code=\(nsError.code)")
            return
        }

        logShell("\(stage) error=\(error.localizedDescription) domain=\(nsError.domain) code=\(nsError.code)")
        cancelPendingWebViewRetry(resetAttempts: false)
        webViewLoadInFlight = false
        webViewLoadedHub = false

        guard !isTerminating, window.isVisible, !window.isMiniaturized else {
            webViewLoadRetryAttempts = 0
            return
        }
        guard hubReady else {
            webViewLoadRetryAttempts = 0
            return
        }

        if webViewLoadRetryAttempts < maxWebViewLoadRetryAttempts {
            webViewLoadRetryAttempts += 1
            let attempt = webViewLoadRetryAttempts
            let delay = Double(attempt) * 0.6
            logShell("scheduling webView reload retry attempt=\(attempt)/\(maxWebViewLoadRetryAttempts) in \(delay)s")
            let work = DispatchWorkItem { [weak self] in
                guard let self,
                      !self.isTerminating,
                      self.window.isVisible,
                      !self.window.isMiniaturized,
                      self.hubReady,
                      !self.webViewLoadedHub,
                      !self.webViewLoadInFlight else {
                    return
                }
                self.webViewRetryWorkItem = nil
                self.reloadActiveHubEntry()
            }
            webViewRetryWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
            return
        }

        webViewLoadRetryAttempts = 0
        let title = currentLocale.hasPrefix("en")
            ? "Unable to Load \(appDisplayName)"
            : "无法加载 \(appDisplayName) 界面"
        let detail = currentLocale.hasPrefix("en")
            ? "The workspace view failed to load (\(error.localizedDescription)). Click Retry to reconnect."
            : "工作区界面加载失败（\(error.localizedDescription)）。请点击重试重新连接。"
        showStartupErrorPage(title: title, detail: detail)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        logShell("didFinish url=\(redactedURLForLog(webView.url))")
        if isTrustedHubURL(webView.url) {
            cancelPendingWebViewRetry(resetAttempts: true)
            webViewLoadInFlight = false
            webViewLoadedHub = true
        }
        syncFullScreenStateToDOM(window.isTransitioningOrInFullScreen || window.styleMask.contains(.fullScreen))
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleWebViewNavigationFailure(stage: "didFail", error: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleWebViewNavigationFailure(stage: "didFailProvisional", error: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        logShell("webContentProcessDidTerminate — evaluating crash budget")
        cancelPendingWebViewRetry(resetAttempts: true)
        webViewLoadInFlight = false
        webViewLoadedHub = false
        guard !isTerminating else { return }
        guard window.isVisible else {
            logShell("webContentProcessDidTerminate while hidden — deferring reload until window shown")
            return
        }
        guard webViewCrashTracker.recordAndShouldReload() else {
            logShell("webContentProcessDidTerminate exceeded crash budget (3 reloads in 30s); showing startup error page")
            let title = currentLocale.hasPrefix("en")
                ? "\(appDisplayName) Renderer Crashed"
                : "\(appDisplayName) 界面渲染异常"
            let detail = currentLocale.hasPrefix("en")
                ? "WebView content process exited repeatedly. Click Retry to reload the interface."
                : "界面渲染进程多次意外退出。请点击重试恢复界面。"
            showStartupErrorPage(title: title, detail: detail)
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
            guard let self, !self.isTerminating else { return }
            guard self.window.isVisible else {
                self.webViewLoadedHub = false
                self.webViewLoadInFlight = false
                return
            }
            if self.hubReady {
                self.reloadActiveHubEntry()
            } else {
                self.loadingStarted = false
                self.ensureHubAndLoad()
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard isTrustedHubFrame(navigationAction.sourceFrame) else {
            logShell("blocked popup from untrusted or subframe source")
            return nil
        }
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           scheme == "https" || scheme == "http" {
            let host = url.host?.lowercased() ?? ""
            let port = url.port ?? (scheme == "https" ? 443 : 80)
            if scheme == "http" && isLocalHubHost(host) && port == hubPort
                && isUntrustedHubApiPath(rawPercentEncodedPath(for: url)) {
                logShell("blocked popup targeting Hub /api/* path")
                return nil
            }
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        guard isTrustedHubFrame(frame), type == .microphone else {
            logShell("blocked media capture type=\(type.rawValue) for untrusted or non-microphone request")
            decisionHandler(.deny)
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            decisionHandler(.grant)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    self?.logShell("microphone TCC authorization granted=\(granted)")
                    decisionHandler(granted ? .grant : .deny)
                }
            }
        case .denied, .restricted:
            logShell("microphone TCC authorization denied or restricted")
            decisionHandler(.deny)
        @unknown default:
            decisionHandler(.prompt)
        }
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        guard isTrustedHubFrame(frame) else {
            logShell("blocked file open panel from untrusted or subframe source")
            completionHandler(nil)
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    private func logShell(_ message: String) {
        logger.log(message)
    }

    private func setupStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            button.image = makeHi0MenuBarImage()
            button.imagePosition = .imageOnly
            button.toolTip = appDisplayName == "Hi0 Computer" ? "Hi0" : appDisplayName
        }

        let menu = NSMenu()
        menu.delegate = self

        let s = shellStrings
        let toggleItem = NSMenuItem(title: s.openSpace, action: #selector(toggleMainWindow), keyEquivalent: "")
        toggleItem.target = self
        statusToggleWindowItem = toggleItem
        menu.addItem(toggleItem)

        let runtimeItem = NSMenuItem(title: s.runtimeRunning, action: nil, keyEquivalent: "")
        runtimeItem.isEnabled = false
        statusRuntimeItem = runtimeItem
        menu.addItem(runtimeItem)

        menu.addItem(.separator())

        let browserItem = NSMenuItem(title: s.openInBrowser, action: #selector(openInBrowser), keyEquivalent: "")
        browserItem.target = self
        statusBrowserItem = browserItem
        menu.addItem(browserItem)

        let logsItem = NSMenuItem(title: s.openLogsFolder, action: #selector(openLogsFolder), keyEquivalent: "")
        logsItem.target = self
        statusLogsItem = logsItem
        menu.addItem(logsItem)

        let reloadItem = NSMenuItem(title: s.reload, action: #selector(reloadPage), keyEquivalent: "")
        reloadItem.target = self
        statusReloadItem = reloadItem
        menu.addItem(reloadItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: s.quitHi0, action: #selector(quitApplication), keyEquivalent: "")
        quitItem.target = self
        statusQuitItem = quitItem
        menu.addItem(quitItem)

        item.menu = menu
        statusItem = item
    }

    private func makeHi0MenuBarImage() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: true) { rect in
            // Exact Hi0 Computer mark geometry from docs/design/brand/hi0-mark.svg (viewBox 132 132 760 760)
            let s = min(rect.width, rect.height) / 760.0
            let ox = (rect.width - 760.0 * s) * 0.5 - 132.0 * s
            let oy = (rect.height - 760.0 * s) * 0.5 - 132.0 * s
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            ctx.saveGState()
            ctx.translateBy(x: ox, y: oy)
            ctx.scaleBy(x: s, y: s)
            NSColor.black.setFill()

            let p = CGMutablePath()
            p.move(to: CGPoint(x: 452.5, y: 184.1))
            p.addCurve(to: CGPoint(x: 472.4, y: 181.9), control1: CGPoint(x: 458.6, y: 180.8), control2: CGPoint(x: 465.7, y: 180.1))
            p.addLine(to: CGPoint(x: 753.9, y: 259.7))
            p.addCurve(to: CGPoint(x: 773.0, y: 284.8), control1: CGPoint(x: 765.2, y: 262.8), control2: CGPoint(x: 773.0, y: 273.1))
            p.addLine(to: CGPoint(x: 773.0, y: 304.6))
            p.addCurve(to: CGPoint(x: 777.2, y: 310.3), control1: CGPoint(x: 773.0, y: 307.2), control2: CGPoint(x: 774.7, y: 309.5))
            p.addLine(to: CGPoint(x: 800.0, y: 317.6))
            p.addCurve(to: CGPoint(x: 814.0, y: 336.6), control1: CGPoint(x: 808.3, y: 320.2), control2: CGPoint(x: 814.0, y: 327.9))
            p.addLine(to: CGPoint(x: 814.0, y: 524.6))
            p.addCurve(to: CGPoint(x: 804.7, y: 542.6), control1: CGPoint(x: 814.0, y: 531.8), control2: CGPoint(x: 810.5, y: 538.5))
            p.addLine(to: CGPoint(x: 772.1, y: 565.5))
            p.addCurve(to: CGPoint(x: 770.0, y: 569.6), control1: CGPoint(x: 770.8, y: 566.4), control2: CGPoint(x: 770.0, y: 568.0))
            p.addLine(to: CGPoint(x: 770.0, y: 573.3))
            p.addCurve(to: CGPoint(x: 773.6, y: 578.1), control1: CGPoint(x: 770.0, y: 575.5), control2: CGPoint(x: 771.5, y: 577.5))
            p.addLine(to: CGPoint(x: 799.7, y: 585.8))
            p.addCurve(to: CGPoint(x: 814.0, y: 604.9), control1: CGPoint(x: 808.2, y: 588.3), control2: CGPoint(x: 814.0, y: 596.1))
            p.addLine(to: CGPoint(x: 814.0, y: 664.4))
            p.addCurve(to: CGPoint(x: 804.4, y: 682.5), control1: CGPoint(x: 814.0, y: 671.6), control2: CGPoint(x: 810.4, y: 678.4))
            p.addLine(to: CGPoint(x: 576.2, y: 838.0))
            p.addCurve(to: CGPoint(x: 554.1, y: 841.4), control1: CGPoint(x: 569.7, y: 842.4), control2: CGPoint(x: 561.6, y: 843.7))
            p.addLine(to: CGPoint(x: 227.1, y: 743.1))
            p.addCurve(to: CGPoint(x: 210.0, y: 720.2), control1: CGPoint(x: 217.0, y: 740.1), control2: CGPoint(x: 210.0, y: 730.8))
            p.addLine(to: CGPoint(x: 210.0, y: 695.0))
            p.addCurve(to: CGPoint(x: 216.3, y: 679.6), control1: CGPoint(x: 210.0, y: 689.2), control2: CGPoint(x: 212.3, y: 683.7))
            p.addLine(to: CGPoint(x: 296.7, y: 597.4))
            p.addCurve(to: CGPoint(x: 316.6, y: 591.2), control1: CGPoint(x: 301.9, y: 592.1), control2: CGPoint(x: 309.3, y: 589.8))
            p.addLine(to: CGPoint(x: 351.1, y: 597.9))
            p.addCurve(to: CGPoint(x: 355.2, y: 596.8), control1: CGPoint(x: 352.6, y: 598.2), control2: CGPoint(x: 354.1, y: 597.8))
            p.addCurve(to: CGPoint(x: 357.0, y: 592.9), control1: CGPoint(x: 356.4, y: 595.8), control2: CGPoint(x: 357.0, y: 594.4))
            p.addLine(to: CGPoint(x: 357.0, y: 584.7))
            p.addCurve(to: CGPoint(x: 353.5, y: 579.9), control1: CGPoint(x: 357.0, y: 582.5), control2: CGPoint(x: 355.6, y: 580.6))
            p.addLine(to: CGPoint(x: 320.5, y: 569.5))
            p.addCurve(to: CGPoint(x: 303.0, y: 545.7), control1: CGPoint(x: 310.1, y: 566.2), control2: CGPoint(x: 303.0, y: 556.6))
            p.addLine(to: CGPoint(x: 303.0, y: 278.4))
            p.addCurve(to: CGPoint(x: 315.7, y: 257.2), control1: CGPoint(x: 303.0, y: 269.5), control2: CGPoint(x: 307.9, y: 261.4))
            p.closeSubpath()

            // Barrel-curved CRT screen cutout
            p.move(to: CGPoint(x: 374.5, y: 322.8))
            p.addCurve(to: CGPoint(x: 572.5, y: 382.2), control1: CGPoint(x: 420.2, y: 328.0), control2: CGPoint(x: 526.8, y: 360.0))
            p.addCurve(to: CGPoint(x: 600.5, y: 418.6), control1: CGPoint(x: 589.9, y: 387.4), control2: CGPoint(x: 600.5, y: 401.2))
            p.addCurve(to: CGPoint(x: 600.5, y: 574.6), control1: CGPoint(x: 606.0, y: 453.7), control2: CGPoint(x: 606.0, y: 542.8))
            p.addCurve(to: CGPoint(x: 572.5, y: 594.2), control1: CGPoint(x: 600.5, y: 592.0), control2: CGPoint(x: 589.9, y: 599.4))
            p.addCurve(to: CGPoint(x: 374.5, y: 534.8), control1: CGPoint(x: 526.8, y: 589.0), control2: CGPoint(x: 420.2, y: 557.0))
            p.addCurve(to: CGPoint(x: 346.5, y: 498.4), control1: CGPoint(x: 357.1, y: 529.6), control2: CGPoint(x: 346.5, y: 515.8))
            p.addCurve(to: CGPoint(x: 346.5, y: 342.4), control1: CGPoint(x: 341.0, y: 463.3), control2: CGPoint(x: 341.0, y: 374.2))
            p.addCurve(to: CGPoint(x: 374.5, y: 322.8), control1: CGPoint(x: 346.5, y: 325.0), control2: CGPoint(x: 357.1, y: 317.6))
            p.closeSubpath()

            // Floppy slot cutout
            p.move(to: CGPoint(x: 318.3, y: 689.3))
            p.addCurve(to: CGPoint(x: 325.9, y: 687.3), control1: CGPoint(x: 320.3, y: 687.3), control2: CGPoint(x: 323.2, y: 686.5))
            p.addLine(to: CGPoint(x: 465.1, y: 729.1))
            p.addCurve(to: CGPoint(x: 469.6, y: 733.8), control1: CGPoint(x: 467.3, y: 729.8), control2: CGPoint(x: 469.0, y: 731.5))
            p.addCurve(to: CGPoint(x: 467.9, y: 740.0), control1: CGPoint(x: 470.1, y: 736.0), control2: CGPoint(x: 469.5, y: 738.4))
            p.addLine(to: CGPoint(x: 462.2, y: 745.9))
            p.addCurve(to: CGPoint(x: 454.6, y: 747.9), control1: CGPoint(x: 460.2, y: 747.9), control2: CGPoint(x: 457.3, y: 748.7))
            p.addLine(to: CGPoint(x: 315.4, y: 706.1))
            p.addCurve(to: CGPoint(x: 310.9, y: 701.4), control1: CGPoint(x: 313.2, y: 705.4), control2: CGPoint(x: 311.5, y: 703.7))
            p.addCurve(to: CGPoint(x: 312.6, y: 695.2), control1: CGPoint(x: 310.4, y: 699.2), control2: CGPoint(x: 311.0, y: 696.8))
            p.closeSubpath()

            // Power indicator cutout
            p.move(to: CGPoint(x: 559.2, y: 694.9))
            p.addCurve(to: CGPoint(x: 564.7, y: 693.5), control1: CGPoint(x: 560.6, y: 693.5), control2: CGPoint(x: 562.7, y: 692.9))
            p.addLine(to: CGPoint(x: 586.8, y: 700.1))
            p.addCurve(to: CGPoint(x: 590.6, y: 704.0), control1: CGPoint(x: 588.6, y: 700.6), control2: CGPoint(x: 590.1, y: 702.1))
            p.addCurve(to: CGPoint(x: 589.2, y: 709.2), control1: CGPoint(x: 591.1, y: 705.8), control2: CGPoint(x: 590.5, y: 707.8))
            p.addLine(to: CGPoint(x: 576.8, y: 721.9))
            p.addCurve(to: CGPoint(x: 571.3, y: 723.3), control1: CGPoint(x: 575.4, y: 723.3), control2: CGPoint(x: 573.3, y: 723.9))
            p.addLine(to: CGPoint(x: 549.2, y: 716.7))
            p.addCurve(to: CGPoint(x: 545.4, y: 712.8), control1: CGPoint(x: 547.4, y: 716.2), control2: CGPoint(x: 545.9, y: 714.7))
            p.addCurve(to: CGPoint(x: 546.8, y: 707.6), control1: CGPoint(x: 544.9, y: 711.0), control2: CGPoint(x: 545.5, y: 709.0))
            p.closeSubpath()

            // Two isometric pill eyes
            p.move(to: CGPoint(x: 432.0, y: 425.8))
            p.addLine(to: CGPoint(x: 432.0, y: 464.8))
            p.addCurve(to: CGPoint(x: 413.0, y: 478.1), control1: CGPoint(x: 432.0, y: 475.2), control2: CGPoint(x: 423.5, y: 481.2))
            p.addCurve(to: CGPoint(x: 394.0, y: 453.3), control1: CGPoint(x: 402.5, y: 474.9), control2: CGPoint(x: 394.0, y: 463.8))
            p.addLine(to: CGPoint(x: 394.0, y: 414.3))
            p.addCurve(to: CGPoint(x: 413.0, y: 401.1), control1: CGPoint(x: 394.0, y: 403.9), control2: CGPoint(x: 402.5, y: 397.9))
            p.addCurve(to: CGPoint(x: 432.0, y: 425.8), control1: CGPoint(x: 423.5, y: 404.2), control2: CGPoint(x: 432.0, y: 415.3))
            p.closeSubpath()

            p.move(to: CGPoint(x: 544.5, y: 459.5))
            p.addLine(to: CGPoint(x: 544.5, y: 498.5))
            p.addCurve(to: CGPoint(x: 525.5, y: 511.8), control1: CGPoint(x: 544.5, y: 509.0), control2: CGPoint(x: 536.0, y: 514.9))
            p.addCurve(to: CGPoint(x: 506.5, y: 487.1), control1: CGPoint(x: 515.0, y: 508.7), control2: CGPoint(x: 506.5, y: 497.6))
            p.addLine(to: CGPoint(x: 506.5, y: 448.1))
            p.addCurve(to: CGPoint(x: 525.5, y: 434.8), control1: CGPoint(x: 506.5, y: 437.6), control2: CGPoint(x: 515.0, y: 431.7))
            p.addCurve(to: CGPoint(x: 544.5, y: 459.5), control1: CGPoint(x: 536.0, y: 437.9), control2: CGPoint(x: 544.5, y: 449.0))
            p.closeSubpath()

            ctx.addPath(p)
            ctx.fillPath(using: .evenOdd)

            ctx.restoreGState()
            return true
        }
        image.isTemplate = true
        return image
    }

    private func refreshStatusMenuTitles() {
        let s = shellStrings
        let visible = window?.isVisible == true && window?.isMiniaturized == false
        statusToggleWindowItem?.title = visible ? s.hideWindow : s.openSpace
        statusRuntimeItem?.title = hubReady ? s.runtimeRunning : s.runtimeStarting
        statusBrowserItem?.title = s.openInBrowser
        statusLogsItem?.title = s.openLogsFolder
        statusReloadItem?.title = s.reload
        statusQuitItem?.title = s.quitHi0
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshStatusMenuTitles()
    }

    private func cancelPendingHideUnload() {
        hideUnloadWorkItem?.cancel()
        hideUnloadWorkItem = nil
    }

    private func cancelPendingHubWait() {
        hubWaitWorkItem?.cancel()
        hubWaitWorkItem = nil
    }

    private func loadHubIntoWindowIfNeeded() {
        guard webView != nil else { return }
        if hubReady {
            if !webViewLoadedHub && !webViewLoadInFlight {
                cancelPendingWebViewRetry(resetAttempts: false)
                webViewLoadInFlight = true
                logShell("loading hubURL=\(hubURL.absoluteString)")
                webView.load(URLRequest(url: hubAuthURL))
            }
        } else {
            showBootPage()
        }
    }

    private func showMainWindow() {
        guard window != nil, webView != nil else {
            pendingShowMainWindow = true
            return
        }
        pendingShowMainWindow = false
        cancelPendingHideUnload()
        userHidWindow = false
        dismissedWakeSessionKey = nil
        let wasAccessory = NSApp.activationPolicy() != .regular
        if wasAccessory {
            NSApp.setActivationPolicy(.regular)
        }
        loadHubIntoWindowIfNeeded()
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        if wasAccessory {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.window.isVisible else { return }
                self.window.makeKeyAndOrderFront(nil)
                NSApp.activate()
            }
        }
        refreshStatusMenuTitles()
    }

    private func handleShellWakeWindow(
        focus: Bool,
        force: Bool,
        sessionKey: String?,
        reason: String?
    ) {
        guard !isTerminating, window != nil, webView != nil else { return }
        if let key = sessionKey, !key.isEmpty {
            lastWakeSessionKey = key
        }
        if !force {
            if window.isVisible && !window.isMiniaturized {
                return
            }
            if userHidWindow,
               let key = sessionKey,
               !key.isEmpty,
               dismissedWakeSessionKey == key {
                return
            }
        }
        logShell("shell wake window focus=\(focus) force=\(force) reason=\(reason ?? "unknown")")
        if focus || force {
            dismissedWakeSessionKey = nil
            showMainWindow()
            if focus {
                NSApp.requestUserAttention(.informationalRequest)
            }
            return
        }
        // Passive wake for standalone-first clients: reveal Hi0 without stealing keyboard focus
        cancelPendingHideUnload()
        userHidWindow = false
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        loadHubIntoWindowIfNeeded()
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.orderFrontRegardless()
        refreshStatusMenuTitles()
    }

    private func cleanupHubStdoutBridge() {
        let sourceToCancel = hubStdoutSource
        let groupToWait = hubStdoutCancelGroup
        hubStdoutSource = nil
        hubStdoutCancelGroup = nil
        if let sourceToCancel {
            sourceToCancel.cancel()
        }
        if let groupToWait {
            _ = groupToWait.wait(timeout: .now() + 2.0)
        }
        hubStdoutQueue.sync {
            if !hubStdoutLineBuffer.isEmpty, let handle = hubLogHandle {
                try? handle.write(contentsOf: hubStdoutLineBuffer)
            }
            hubStdoutLineBuffer.removeAll(keepingCapacity: false)
            hubStdoutDiscardingOversizedLine = false
            hubStdoutReachedEOF = false
            if let handle = hubLogHandle {
                try? handle.close()
                hubLogHandle = nil
            }
        }
    }

    /// Scans only newly read bytes in a single O(N) forward pass (bytes already in
    /// `hubStdoutLineBuffer` are guaranteed newline-free) and flushes oversized lines
    /// directly to `hubLogHandle` so `hubStdoutLineBuffer` stays capped at `hubStdoutMaxLineBufferBytes`.
    private func ingestHubStdoutChunkOnQueue(_ chunk: Data) {
        var chunkStart = chunk.startIndex
        if hubStdoutDiscardingOversizedLine {
            if let nlIdx = chunk[chunkStart...].firstIndex(of: 0x0A) {
                if let handle = hubLogHandle {
                    try? handle.write(contentsOf: chunk[chunkStart...nlIdx])
                }
                hubStdoutDiscardingOversizedLine = false
                chunkStart = nlIdx + 1
            } else {
                if let handle = hubLogHandle {
                    try? handle.write(contentsOf: chunk[chunkStart...])
                }
                return
            }
        }

        while chunkStart < chunk.endIndex {
            if let nlIdx = chunk[chunkStart...].firstIndex(of: 0x0A) {
                let segmentLen = nlIdx - chunkStart
                if hubStdoutLineBuffer.count + segmentLen > hubStdoutMaxLineBufferBytes {
                    if !hubStdoutLineBuffer.isEmpty {
                        if let handle = hubLogHandle {
                            try? handle.write(contentsOf: hubStdoutLineBuffer)
                        }
                        hubStdoutLineBuffer.removeAll(keepingCapacity: true)
                    }
                    if let handle = hubLogHandle {
                        try? handle.write(contentsOf: chunk[chunkStart...nlIdx])
                    }
                } else if hubStdoutLineBuffer.isEmpty {
                    processHubStdoutLine(Data(chunk[chunkStart..<nlIdx]), logHandle: hubLogHandle)
                } else {
                    hubStdoutLineBuffer.append(chunk[chunkStart..<nlIdx])
                    let lineData = hubStdoutLineBuffer
                    hubStdoutLineBuffer.removeAll(keepingCapacity: true)
                    processHubStdoutLine(lineData, logHandle: hubLogHandle)
                }
                chunkStart = nlIdx + 1
            } else {
                let remainingCount = chunk.endIndex - chunkStart
                if hubStdoutLineBuffer.count + remainingCount > hubStdoutMaxLineBufferBytes {
                    if !hubStdoutLineBuffer.isEmpty {
                        if let handle = hubLogHandle {
                            try? handle.write(contentsOf: hubStdoutLineBuffer)
                        }
                        hubStdoutLineBuffer.removeAll(keepingCapacity: true)
                    }
                    if let handle = hubLogHandle {
                        try? handle.write(contentsOf: chunk[chunkStart...])
                    }
                    hubStdoutDiscardingOversizedLine = true
                } else {
                    hubStdoutLineBuffer.append(chunk[chunkStart...])
                }
                break
            }
        }
    }

    private func flushHubStdoutTailOnQueue() {
        if !hubStdoutLineBuffer.isEmpty {
            let tail = hubStdoutLineBuffer
            hubStdoutLineBuffer.removeAll(keepingCapacity: false)
            processHubStdoutLine(tail, logHandle: hubLogHandle)
        }
        hubStdoutDiscardingOversizedLine = false
    }

    private func drainHubStdoutFDOnQueue(_ readFD: Int32, maxBytes: Int = 1024 * 1024) {
        var buffer = [UInt8](repeating: 0, count: 8192)
        var totalRead = 0
        while totalRead < maxBytes {
            let bytesRead = Darwin.read(readFD, &buffer, buffer.count)
            if bytesRead > 0 {
                totalRead += bytesRead
                ingestHubStdoutChunkOnQueue(Data(bytes: buffer, count: bytesRead))
            } else if bytesRead == 0 {
                hubStdoutReachedEOF = true
                flushHubStdoutTailOnQueue()
                break
            } else {
                let err = errno
                if err == EINTR {
                    continue
                }
                if err == EAGAIN || err == EWOULDBLOCK {
                    break
                }
                hubStdoutReachedEOF = true
                flushHubStdoutTailOnQueue()
                break
            }
        }
    }

    private func processHubStdoutLine(_ lineData: Data, logHandle: FileHandle?) {
        if let line = String(data: lineData, encoding: .utf8) {
            let trimmed = line.hasSuffix("\r") ? String(line.dropLast()) : line
            if trimmed.hasPrefix(hi0ShellCommandPrefix) {
                let jsonText = String(trimmed.dropFirst(hi0ShellCommandPrefix.count))
                if let jsonData = jsonText.data(using: .utf8),
                   let cmd = try? JSONDecoder().decode(ShellWakeCommand.self, from: jsonData),
                   cmd.action == "show_window" {
                    DispatchQueue.main.async { [weak self] in
                        self?.handleShellWakeWindow(
                            focus: cmd.focus ?? false,
                            force: cmd.force ?? false,
                            sessionKey: cmd.sessionKey,
                            reason: cmd.reason
                        )
                    }
                    return
                }
            }
            if trimmed.hasPrefix(hi0HubListeningPrefix) {
                DispatchQueue.main.async { [weak self] in
                    self?.handleHubListeningSignal()
                }
            }
        }
        if let logHandle {
            var out = lineData
            out.append(0x0A)
            try? logHandle.write(contentsOf: out)
        }
    }

    @objc private func toggleMainWindow() {
        if window.isVisible && !window.isMiniaturized && NSApp.isActive {
            hideMainWindow()
        } else {
            showMainWindow()
        }
    }

    private func setupMenu() {
        let s = shellStrings
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()

        // D13: Do NOT hijack Cmd+W / Cmd+R / Cmd+O so in-app Browser tabs & native windows
        // receive standard shortcuts cleanly; bind shell window actions to modified chords.
        let browserItem = NSMenuItem(title: s.openInBrowser, action: #selector(openInBrowser), keyEquivalent: "o")
        browserItem.keyEquivalentModifierMask = [.command, .shift]
        browserItem.target = self
        appMenu.addItem(browserItem)

        let reloadItem = NSMenuItem(title: s.reload, action: #selector(reloadPage), keyEquivalent: "r")
        reloadItem.keyEquivalentModifierMask = [.command, .option]
        reloadItem.target = self
        appMenu.addItem(reloadItem)

        let hideItem = NSMenuItem(title: s.hideWindow, action: #selector(hideMainWindow), keyEquivalent: "w")
        hideItem.keyEquivalentModifierMask = [.command, .shift]
        hideItem.target = self
        appMenu.addItem(hideItem)

        appMenu.addItem(.separator())
        // Intercept Cmd+Q with a native bilingual confirmation dialog so users never accidentally
        // stop active background tasks and container sessions, while still allowing clean quit on confirm.
        let quitMenuItem = NSMenuItem(title: s.quitHi0, action: #selector(confirmQuitApplication), keyEquivalent: "q")
        quitMenuItem.target = self
        appMenu.addItem(quitMenuItem)
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: s.editMenu)
        editMenu.addItem(withTitle: s.undo, action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: s.redo, action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: s.cut, action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: s.copy, action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: s.paste, action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: s.selectAll, action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        let viewItem = NSMenuItem()
        mainMenu.addItem(viewItem)
        let viewMenu = NSMenu(title: s.viewMenu)
        let fullScreenItem = NSMenuItem(
            title: s.enterFullScreen,
            action: #selector(NSWindow.toggleFullScreen(_:)),
            keyEquivalent: "f"
        )
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        viewMenu.addItem(fullScreenItem)
        viewItem.submenu = viewMenu

        let windowItem = NSMenuItem()
        mainMenu.addItem(windowItem)
        let windowMenu = NSMenu(title: s.windowMenu)
        windowMenu.addItem(
            withTitle: s.minimize,
            action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m"
        )
        windowMenu.addItem(
            withTitle: s.zoom,
            action: #selector(NSWindow.performZoom(_:)),
            keyEquivalent: ""
        )
        windowItem.submenu = windowMenu

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    @objc private func hideMainWindow() {
        if window.styleMask.contains(.fullScreen) || window.isTransitioningOrInFullScreen {
            window.toggleFullScreen(nil)
            return
        }
        userHidWindow = true
        dismissedWakeSessionKey = lastWakeSessionKey
        cancelPendingHideUnload()
        cancelPendingWebViewRetry(resetAttempts: true)
        window.orderOut(nil)
        // D13: Keep hidden WebView warm for a 60s grace window so quick menu-bar toggles never flash
        // or drop UI state, then unload to about:blank to release idle RAM/GPU once hidden past 60s.
        if webViewLoadedHub {
            let work = DispatchWorkItem { [weak self] in
                guard let self,
                      !self.isTerminating,
                      self.userHidWindow,
                      !self.window.isVisible,
                      self.webViewLoadedHub else {
                    return
                }
                self.webViewLoadedHub = false
                self.webViewLoadInFlight = false
                self.hideUnloadWorkItem = nil
                self.webView.load(URLRequest(url: URL(string: "about:blank")!))
                self.logShell("unloaded hidden WebView after 60s grace window")
            }
            hideUnloadWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + hideUnloadGraceSeconds, execute: work)
        }
        if isAccessoryUIElement && NSApp.activationPolicy() != .accessory {
            NSApp.setActivationPolicy(.accessory)
        }
        refreshStatusMenuTitles()
    }

    @objc private func confirmQuitApplication() {
        guard !isTerminating, !isShowingQuitAlert else { return }
        isShowingQuitAlert = true
        defer { isShowingQuitAlert = false }

        let s = shellStrings
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = s.quitConfirmTitle
        alert.informativeText = s.quitConfirmMessage

        let quitBtn = alert.addButton(withTitle: s.quitConfirmAction)
        quitBtn.keyEquivalent = "\r"
        let cancelBtn = alert.addButton(withTitle: s.cancel)
        cancelBtn.keyEquivalent = "\u{1b}"

        NSApp.activate()
        if alert.runModal() == .alertFirstButtonReturn {
            quitApplication()
        }
    }

    @objc private func quitApplication() {
        isTerminating = true
        readinessPollGeneration &+= 1
        cancelPendingHideUnload()
        cancelPendingWebViewRetry(resetAttempts: true)
        NSApp.terminate(nil)
    }

    private func reloadActiveHubEntry() {
        cancelPendingWebViewRetry(resetAttempts: false)
        webViewLoadedHub = false
        webViewLoadInFlight = true
        if isExternalHubMode, case .mintedViewerToken = externalHubAuth {
            // Re-mint a fresh viewer token in case the prior 10-minute viewer grant expired
            resolveExternalHubAuthAsync { [weak self] resolved in
                guard let self, !self.isTerminating else { return }
                if let resolved {
                    self.externalHubAuth = resolved
                }
                guard self.window.isVisible, !self.window.isMiniaturized else {
                    self.webViewLoadInFlight = false
                    self.webViewLoadedHub = false
                    return
                }
                self.webViewLoadInFlight = true
                self.webView.load(URLRequest(url: self.hubAuthURL))
            }
            return
        }
        webView.load(URLRequest(url: hubAuthURL))
    }

    @objc private func openInBrowser() {
        if isExternalHubMode, case .mintedViewerToken = externalHubAuth {
            resolveExternalHubAuthAsync { [weak self] resolved in
                guard let self, !self.isTerminating else { return }
                if let resolved {
                    self.externalHubAuth = resolved
                }
                NSWorkspace.shared.open(self.hubBrowserAuthURL)
            }
            return
        }
        NSWorkspace.shared.open(hubBrowserAuthURL)
    }

    @objc private func openLogsFolder() {
        let logDir = resolveHi0LogDir()
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(logDir)
    }

    @objc private func reloadPage() {
        cancelPendingHideUnload()
        cancelPendingWebViewRetry(resetAttempts: true)
        webViewCrashTracker.reset()
        if hubReady {
            if !window.isVisible || window.isMiniaturized {
                webViewLoadedHub = false
                webViewLoadInFlight = false
                showMainWindow()
            } else {
                reloadActiveHubEntry()
            }
        } else {
            webViewLoadedHub = false
            webViewLoadInFlight = false
            loadingStarted = false
            ensureHubAndLoad()
        }
    }

    private func escapeHTML(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }

    private func showBootPage() {
        guard webView != nil else { return }
        webViewLoadInFlight = false
        webViewLoadedHub = false
        let s = shellStrings
        let starting = escapeHTML(s.bootStarting)
        let titleText = escapeHTML(appDisplayName)
        let html = """
        <!doctype html>
        <html lang="\(currentLocale)">
        <head>
        <meta charset="utf-8" />
        <style>
          *, *::before, *::after { box-sizing: border-box; }
          :root {
            color-scheme: light dark;
            --bg: #F9F9FA;
            --card: #FFFFFF;
            --ink-strong: #111318;
            --ink: #1C1F26;
            --sub: #525866;
            --border: rgba(17, 19, 24, 0.085);
            --rim: rgba(255, 255, 255, 0.92);
            --accent: #1868C4;
            --spinner-track: #D8D8DF;
          }
          @media (prefers-color-scheme: dark) {
            :root {
              --bg: #05070A;
              --card: #0B0E13;
              --ink-strong: #FFFFFF;
              --ink: #EAF0F7;
              --sub: #92A2B4;
              --border: rgba(196, 226, 248, 0.08);
              --rim: rgba(196, 226, 248, 0.14);
              --accent: #3888F0;
              --spinner-track: #222936;
            }
          }
          html, body {
            height: 100%; margin: 0; display: grid; place-items: center;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
            background: var(--bg); color: var(--ink);
            user-select: none; -webkit-user-select: none;
          }
          .drag-strip {
            position: fixed; top: 0; left: 0; right: 0; height: 38px;
          }
          .boot {
            display: flex; flex-direction: column; align-items: center; gap: 14px;
            text-align: center;
          }
          .mark {
            width: 60px; height: 60px; border-radius: 16px;
            background: var(--card); border: 1px solid var(--border);
            box-shadow: inset 0 1px 0 var(--rim), 0 1px 3px rgba(17, 19, 24, 0.04);
            display: flex; align-items: center; justify-content: center;
            color: var(--ink-strong);
          }
          .title {
            margin: 0; font-size: 18px; font-weight: 600;
            letter-spacing: -0.01em; color: var(--ink-strong);
          }
          .status {
            display: inline-flex; align-items: center; gap: 8px;
            font-size: 13px; color: var(--sub);
          }
          .spinner {
            width: 14px; height: 14px; border-radius: 9999px;
            border: 2px solid var(--spinner-track);
            border-top-color: var(--accent);
            animation: hi0Spin 0.85s linear infinite;
          }
          @keyframes hi0Spin { to { transform: rotate(360deg); } }
          @media (prefers-reduced-motion: reduce) {
            .spinner { animation: none; border-color: var(--accent); opacity: 0.65; }
          }
        </style>
        </head>
        <body>
          <div class="drag-strip" id="hi0-drag-strip"></div>
          <main class="boot" role="status" aria-live="polite">
            <div class="mark">\(hi0MarkSVG)</div>
            <h1 class="title">\(titleText)</h1>
            <div class="status">
              <span class="spinner" aria-hidden="true"></span>
              <span>\(starting)</span>
            </div>
          </main>
          <script>
            (function() {
              var strip = document.getElementById('hi0-drag-strip');
              if (!strip) return;
              strip.addEventListener('mousedown', function(e) {
                if (e.button === 0 && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0WindowDrag) {
                  window.webkit.messageHandlers.hi0WindowDrag.postMessage('drag');
                }
              });
              strip.addEventListener('dblclick', function() {
                if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0WindowDrag) {
                  window.webkit.messageHandlers.hi0WindowDrag.postMessage('zoom');
                }
              });
            })();
          </script>
        </body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private struct ResolvedRuntime {
        let root: String
        let cliPath: String
        let nodePath: String
        let staticDir: String?
        let mcpStdioPath: String?
    }

    private func showStartupErrorPage(title: String, detail: String) {
        cancelPendingHideUnload()
        cancelPendingHubWait()
        cancelPendingWebViewRetry(resetAttempts: true)
        webViewLoadInFlight = false
        webViewLoadedHub = false
        guard window != nil, webView != nil else {
            pendingStartupError = (title: title, detail: detail)
            return
        }
        pendingStartupError = nil
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        if !window.isVisible {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate()
        }
        let safeTitle = escapeHTML(title)
        let safeDetail = escapeHTML(detail)
        let retryLabel = currentLocale.hasPrefix("en") ? "Retry" : "重试启动"
        let html = """
        <!doctype html>
        <html lang="\(currentLocale)">
        <head>
        <meta charset="utf-8" />
        <style>
          :root { color-scheme: light dark; }
          html, body {
            height: 100%; margin: 0; display: grid; place-items: center;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
            background: #F9F9FA; color: #1C1F26;
          }
          .drag-strip {
            position: fixed; top: 0; left: 0; right: 0; height: 38px;
          }
          .card {
            max-width: 440px; padding: 24px 28px; border-radius: 16px;
            background: #FFFFFF; border: 1px solid rgba(17,19,24,0.085);
            text-align: center; box-shadow: inset 0 1px 0 rgba(255,255,255,0.92), 0 3px 8px rgba(17,19,24,0.04), 0 22px 56px rgba(17,19,24,0.068);
          }
          h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; color: #111318; }
          .detail { margin: 0 0 20px; font-size: 13px; line-height: 1.55; color: #525866; word-break: break-word; }
          button {
            appearance: none; border: 0; border-radius: 8px;
            background: #1868C4; color: #FFFFFF; font-size: 13px; font-weight: 560;
            height: 36px; padding: 0 20px; cursor: pointer;
          }
          button:hover { background: #1459AC; }
          button:focus-visible { outline: 2px solid #1868C4; outline-offset: 2px; }
          @media (prefers-color-scheme: dark) {
            html, body { background: #05070A; color: #EAF0F7; }
            .card { background: #0B0E13; border-color: rgba(196,226,248,0.08); box-shadow: inset 0 1px 0 rgba(196,226,248,0.14), 0 12px 34px rgba(0,0,0,0.84); }
            h1 { color: #FFFFFF; }
            .detail { color: #92A2B4; }
            button { background: #2474DB; }
            button:hover { background: #3888F0; }
            button:focus-visible { outline-color: #58A0F8; }
          }
        </style>
        </head>
        <body>
          <div class="drag-strip" id="hi0-drag-strip"></div>
          <div class="card">
            <h1>\(safeTitle)</h1>
            <p class="detail">\(safeDetail)</p>
            <button type="button" onclick="window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0Retry && window.webkit.messageHandlers.hi0Retry.postMessage('retry')">\(retryLabel)</button>
          </div>
          <script>
            (function() {
              var strip = document.getElementById('hi0-drag-strip');
              if (!strip) return;
              strip.addEventListener('mousedown', function(e) {
                if (e.button === 0 && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0WindowDrag) {
                  window.webkit.messageHandlers.hi0WindowDrag.postMessage('drag');
                }
              });
              strip.addEventListener('dblclick', function() {
                if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0WindowDrag) {
                  window.webkit.messageHandlers.hi0WindowDrag.postMessage('zoom');
                }
              });
            })();
          </script>
        </body>
        </html>
        """
        DispatchQueue.main.async { [weak self] in
            self?.webView.loadHTMLString(html, baseURL: nil)
        }
    }

    private func isLocalPortAvailable(_ port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(port).bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let res = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return res == 0
    }

    private func pickFreeLocalPort() -> Int? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindRes == 0 else { return nil }
        var boundAddr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameRes = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &len)
            }
        }
        guard nameRes == 0 else { return nil }
        return Int(UInt16(bigEndian: boundAddr.sin_port))
    }

    private func resolveNodeExecutable(bundledRuntimeDir: String?) -> String? {
        var candidates: [String] = []
        if let dir = bundledRuntimeDir {
            candidates.append(dir + "/node")
            candidates.append(dir + "/bin/node")
        }
        if let envNode = ProcessInfo.processInfo.environment["HI0_NODE_BIN"], !envNode.isEmpty {
            candidates.append(envNode)
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ])
        for candidate in candidates {
            if FileManager.default.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    private func resolveRuntimePaths() -> ResolvedRuntime? {
        let fm = FileManager.default

        // 1. Self-contained runtime inside Hi0.app/Contents/Resources/runtime
        if let resURL = Bundle.main.resourceURL {
            let bundledRoot = resURL.appendingPathComponent("runtime").path
            let bundledCli = bundledRoot + "/packages/wland-hub/dist/cli.js"
            if fm.fileExists(atPath: bundledCli) {
                guard let nodeBin = resolveNodeExecutable(bundledRuntimeDir: bundledRoot) else {
                    logShell("bundled runtime found but node binary missing")
                    return nil
                }
                let bundledStatic = bundledRoot + "/apps/space-console/dist"
                let bundledMcp = bundledRoot + "/packages/mcp-server/dist/stdio.js"
                return ResolvedRuntime(
                    root: bundledRoot,
                    cliPath: bundledCli,
                    nodePath: nodeBin,
                    staticDir: fm.fileExists(atPath: bundledStatic) ? bundledStatic : nil,
                    mcpStdioPath: fm.fileExists(atPath: bundledMcp) ? bundledMcp : nil
                )
            }
        }

        // 2. Explicit HI0_ROOT or workspace walk-up (local developer builds)
        var workspaceRoot: String?
        if let envRoot = ProcessInfo.processInfo.environment["HI0_ROOT"],
           fm.fileExists(atPath: envRoot + "/packages/wland-hub/dist/cli.js") {
            workspaceRoot = envRoot
        } else {
            var current = URL(fileURLWithPath: Bundle.main.bundlePath)
            for _ in 0..<6 {
                current.deleteLastPathComponent()
                let candidate = current.path
                if fm.fileExists(atPath: candidate + "/packages/wland-hub/dist/cli.js") {
                    workspaceRoot = candidate
                    break
                }
            }
        }

        guard let root = workspaceRoot,
              let nodeBin = resolveNodeExecutable(bundledRuntimeDir: nil) else {
            return nil
        }
        let devStatic = root + "/apps/space-console/dist"
        let devMcp = root + "/packages/mcp-server/dist/stdio.js"
        return ResolvedRuntime(
            root: root,
            cliPath: root + "/packages/wland-hub/dist/cli.js",
            nodePath: nodeBin,
            staticDir: fm.fileExists(atPath: devStatic) ? devStatic : nil,
            mcpStdioPath: fm.fileExists(atPath: devMcp) ? devMcp : nil
        )
    }

    private enum HubStatusProbeResult {
        case ready(needsOnboarding: Bool, authRequired: Bool)
        case staleVersion(foundVersion: String)
        case unavailable
    }

    private var expectedAppVersion: String? {
        guard let ver = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String else {
            return nil
        }
        let trimmed = ver.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func isFirstRunUninitialized() -> Bool {
        let spaceConfigURL = resolveHi0DataDir().appendingPathComponent("space.json")
        return !FileManager.default.fileExists(atPath: spaceConfigURL.path)
    }

    private func runQuickCommand(
        _ executablePath: String,
        arguments: [String],
        timeout: TimeInterval = 3.0
    ) -> String? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executablePath)
        proc.arguments = arguments
        let pipe = Pipe()
        let readHandle = pipe.fileHandleForReading
        let writeHandle = pipe.fileHandleForWriting
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice

        var writeClosed = false
        func closeWriteHandle() {
            guard !writeClosed else { return }
            writeClosed = true
            try? writeHandle.close()
        }
        var readClosed = false
        func closeReadHandle() {
            guard !readClosed else { return }
            readClosed = true
            try? readHandle.close()
        }
        defer {
            closeWriteHandle()
            closeReadHandle()
        }

        let exitSem = DispatchSemaphore(value: 0)
        proc.terminationHandler = { _ in
            exitSem.signal()
        }

        do {
            try proc.run()
        } catch {
            proc.terminationHandler = nil
            return nil
        }
        closeWriteHandle()

        let readGroup = DispatchGroup()
        let dataLock = NSLock()
        var outputData = Data()
        readGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            if let data = try? readHandle.readToEnd() {
                dataLock.lock()
                outputData = data
                dataLock.unlock()
            }
            readGroup.leave()
        }

        if exitSem.wait(timeout: .now() + timeout) == .timedOut {
            let pid = proc.processIdentifier
            logShell("quick command timed out after \(timeout)s: \(executablePath) pid=\(pid)")
            if proc.isRunning {
                proc.terminate()
                if exitSem.wait(timeout: .now() + 0.5) == .timedOut, proc.isRunning {
                    kill(pid, SIGKILL)
                    _ = exitSem.wait(timeout: .now() + 0.5)
                }
            }
            closeReadHandle()
            _ = readGroup.wait(timeout: .now() + 0.5)
            return nil
        }

        let readCompleted = readGroup.wait(timeout: .now() + 1.0) == .success
        guard readCompleted, proc.terminationStatus == 0 else { return nil }
        dataLock.lock()
        let finalData = outputData
        dataLock.unlock()
        return String(data: finalData, encoding: .utf8)
    }

    private func isHi0HubProcess(pid: pid_t) -> Bool {
        guard let cmdLine = runQuickCommand("/bin/ps", arguments: ["-p", String(pid), "-o", "command="]) else {
            return false
        }
        let lower = cmdLine.lowercased()
        return lower.contains("wland-hub") || lower.contains("hi0-hub") || lower.contains("hi0.app")
    }

    private func terminateStaleHubOnPort(_ port: Int) {
        let selfPid = ProcessInfo.processInfo.processIdentifier
        guard let lsofOut = runQuickCommand("/usr/sbin/lsof", arguments: ["-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-t"]) else {
            logShell("could not inspect stale Hi0 Hub PID on port \(port) via lsof")
            return
        }
        let pids = Set(
            lsofOut
                .split(whereSeparator: \.isNewline)
                .compactMap { Int32($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
                .filter { $0 > 1 && $0 != selfPid }
        )
        var signaledPids: [pid_t] = []
        for pid in pids {
            guard isHi0HubProcess(pid: pid) else {
                logShell("skipping non-Hi0 listener pid=\(pid) on port \(port)")
                continue
            }
            logShell("terminating stale Hi0 Hub pid=\(pid) on port \(port) with SIGTERM")
            kill(pid, SIGTERM)
            signaledPids.append(pid)
        }
        guard !signaledPids.isEmpty else { return }

        let gracefulDeadline = Date().addingTimeInterval(2.5)
        while Date() < gracefulDeadline {
            if isLocalPortAvailable(port) {
                logShell("stale Hi0 Hub released port \(port)")
                return
            }
            Thread.sleep(forTimeInterval: 0.05)
        }

        for pid in signaledPids where kill(pid, 0) == 0 {
            logShell("force-killing stale Hi0 Hub pid=\(pid) on port \(port) with SIGKILL")
            kill(pid, SIGKILL)
        }
        let forceDeadline = Date().addingTimeInterval(0.6)
        while Date() < forceDeadline {
            if isLocalPortAvailable(port) {
                logShell("stale Hi0 Hub forcefully released port \(port)")
                return
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    private func pickNonReservedFreeLocalPort() -> Int? {
        if isIsolatedPreviewInstance {
            return AppDelegate.pickIsolatedFreeLocalPort()
        }
        for _ in 0..<8 {
            if let port = pickFreeLocalPort(), port != 17700 {
                return port
            }
        }
        return nil
    }

    private func reclaimPortAndStartHub(reason: String, generation: UInt64) {
        guard !isExternalHubMode, !isTerminating, readinessPollGeneration == generation else { return }
        let targetPort = self.hubPort
        if isIsolatedPreviewInstance || targetPort == 17700 {
            if let freePort = pickNonReservedFreeLocalPort() {
                logShell("\(reason) on port \(targetPort); isolated preview switching to free port \(freePort)")
                self.hubPort = freePort
            }
            if !startHubProcess() {
                return
            }
            waitForHubAndLoad(attemptsRemaining: 80)
            return
        }
        logShell("\(reason) on port \(targetPort); reclaiming port to launch shell-owned Hub")
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            self.terminateStaleHubOnPort(targetPort)
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.isTerminating, self.readinessPollGeneration == generation else { return }
                if !self.isLocalPortAvailable(self.hubPort), let freePort = self.pickNonReservedFreeLocalPort() {
                    self.logShell("port \(self.hubPort) still occupied after Hub cleanup; switching to \(freePort)")
                    self.hubPort = freePort
                }
                if !self.startHubProcess() {
                    return
                }
                self.waitForHubAndLoad(attemptsRemaining: 80)
            }
        }
    }

    private func ensureHubAndLoad() {
        guard !isTerminating else { return }
        pendingStartupError = nil
        cancelPendingHubWait()
        if let invalidReason = invalidExternalHubReason {
            logShell("invalid external Hub configuration: \(invalidReason)")
            showStartupErrorPage(
                title: currentLocale.hasPrefix("en") ? "Invalid Preview Hub Configuration" : "外部预览服务配置无效",
                detail: invalidReason
            )
            return
        }
        if isExternalHubMode {
            waitForHubAndLoad(attemptsRemaining: 80)
            return
        }
        readinessPollGeneration &+= 1
        let generation = readinessPollGeneration
        if isLocalPortAvailable(hubPort) {
            if !startHubProcess() {
                return
            }
            waitForHubAndLoad(attemptsRemaining: 80)
            return
        }
        checkStatus { [weak self] probe in
            guard let self, !self.isTerminating, self.readinessPollGeneration == generation else { return }
            switch probe {
            case .ready(_, let authRequired):
                if authRequired && !self.hasExternalSessionToken && !self.shellOwnsHub {
                    self.reclaimPortAndStartHub(
                        reason: "pre-existing Hi0 Hub requires session auth not owned by this shell",
                        generation: generation
                    )
                    return
                }
                self.waitForHubAndLoad(attemptsRemaining: 80)
            case .staleVersion(let foundVersion):
                let expected = self.expectedAppVersion ?? "unknown"
                self.reclaimPortAndStartHub(
                    reason: "stale Hi0 Hub (version=\(foundVersion), expected=\(expected)) holds port",
                    generation: generation
                )
            case .unavailable:
                // If default port is occupied by an unrelated non-Hi0 process, pick a free port automatically
                if !self.isLocalPortAvailable(self.hubPort), let freePort = self.pickNonReservedFreeLocalPort() {
                    self.logShell("port \(self.hubPort) occupied by non-Hi0 service; switching to \(freePort)")
                    self.hubPort = freePort
                }
                if !self.startHubProcess() {
                    return
                }
                self.waitForHubAndLoad(attemptsRemaining: 80)
            }
        }
    }

    private func readTrimmedTokenFile(_ url: URL) -> String? {
        guard let raw = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        let firstLine = raw.split(whereSeparator: \.isNewline).first.map(String.init) ?? raw
        let trimmed = firstLine.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func sendSyncJSONPost(
        session: URLSession,
        url: URL,
        headers: [String: String],
        body: [String: Any]
    ) -> (statusCode: Int, responseHeaders: [AnyHashable: Any], data: Data)? {
        guard let payload = try? JSONSerialization.data(withJSONObject: body) else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 2.5
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(hubURL.absoluteString, forHTTPHeaderField: "Origin")
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }
        req.httpBody = payload

        let sem = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var captured: (statusCode: Int, responseHeaders: [AnyHashable: Any], data: Data)?
        let task = session.dataTask(with: req) { data, response, _ in
            if let http = response as? HTTPURLResponse {
                let result = (
                    statusCode: http.statusCode,
                    responseHeaders: http.allHeaderFields,
                    data: data ?? Data()
                )
                lock.lock()
                captured = result
                lock.unlock()
            }
            sem.signal()
        }
        task.resume()
        if sem.wait(timeout: .now() + 3.0) == .timedOut {
            task.cancel()
            return nil
        }
        lock.lock()
        let result = captured
        lock.unlock()
        return result
    }

    private func decodeJSONOrSSEObject(_ data: Data) -> [String: Any]? {
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return obj
        }
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        for line in text.split(whereSeparator: \.isNewline).reversed() {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("data:") {
                let slice = trimmed.dropFirst(5).trimmingCharacters(in: .whitespaces)
                if let lineData = slice.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] {
                    return obj
                }
            }
        }
        return nil
    }

    private func revokeMintedExternalMcpSessionSync() {
        guard case .mintedViewerToken(_, let sid?, let bearer, let userId) = externalHubAuth,
              !sid.isEmpty else {
            return
        }
        var comps = URLComponents(url: hubURL.appendingPathComponent("mcp"), resolvingAgainstBaseURL: false)
        comps?.queryItems = [URLQueryItem(name: "user", value: userId)]
        guard let mcpURL = comps?.url else { return }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 1.0
        cfg.timeoutIntervalForResource = 1.0
        let session = URLSession(configuration: cfg)
        defer { session.finishTasksAndInvalidate() }

        var req = URLRequest(url: mcpURL)
        req.httpMethod = "DELETE"
        req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        req.setValue(sid, forHTTPHeaderField: "Mcp-Session-Id")
        req.setValue(hubURL.absoluteString, forHTTPHeaderField: "Origin")
        let sem = DispatchSemaphore(value: 0)
        session.dataTask(with: req) { _, _, _ in sem.signal() }.resume()
        _ = sem.wait(timeout: .now() + 1.0)
    }

    private func resolveExternalHubAuthSynchronously() -> ExternalHubAuthKind? {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 2.5
        cfg.timeoutIntervalForResource = 3.0
        let session = URLSession(configuration: cfg)
        defer { session.finishTasksAndInvalidate() }

        let env = ProcessInfo.processInfo.environment
        let dataDir = dataDirInfo.url
        var candidateSessionTokens: [String] = []
        let rawSessionCandidates: [String?] = [
            env["HI0_HUB_SESSION_TOKEN"],
            env["HI0_SESSION_TOKEN"],
            env["HI0_PREVIEW_TOKEN"],
            externalHubConfig?.inlineSessionToken,
            Bundle.main.object(forInfoDictionaryKey: "HI0HubSessionToken") as? String,
            readTrimmedTokenFile(dataDir.appendingPathComponent(".hub-session-token")),
            readTrimmedTokenFile(dataDir.appendingPathComponent(".session-token")),
            readTrimmedTokenFile(dataDir.appendingPathComponent(".launcher-token"))
        ]
        for raw in rawSessionCandidates {
            if let tok = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
               !tok.isEmpty,
               !candidateSessionTokens.contains(tok) {
                candidateSessionTokens.append(tok)
            }
        }

        let authSessionURL = hubURL.appendingPathComponent("api/auth/session")
        for candidate in candidateSessionTokens {
            if let res = sendSyncJSONPost(
                session: session,
                url: authSessionURL,
                headers: [:],
                body: ["token": candidate]
            ), res.statusCode == 200 {
                logShell("attached to external Hub via verified session token")
                return .sessionToken(candidate)
            }
        }

        if let inlineViewer = externalHubConfig?.inlineViewerToken, !inlineViewer.isEmpty {
            logShell("attached to external Hub via inline viewer token")
            return .inlineViewerToken(inlineViewer)
        }

        let usersURL = dataDir.appendingPathComponent("users.json")
        if let usersData = try? Data(contentsOf: usersURL),
           let root = try? JSONSerialization.jsonObject(with: usersData) as? [String: Any],
           let rawUsers = root["users"] as? [[String: Any]] {
            struct CandidateMcpUser {
                let id: String
                let token: String
                let priority: Int
            }
            let preferredIds = ["fx-qa", "antigravity", "codex", "custom-agent", "admin"]
            var candidates: [CandidateMcpUser] = []
            for u in rawUsers {
                let enabled = (u["enabled"] as? Bool) ?? true
                let readonly = (u["readonly"] as? Bool) ?? false
                guard enabled && !readonly,
                      let id = (u["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !id.isEmpty,
                      let tok = (u["token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !tok.isEmpty else {
                    continue
                }
                let role = (u["role"] as? String)?.lowercased() ?? ""
                let rank: Int
                if role == "admin" {
                    rank = 0
                } else if let idx = preferredIds.firstIndex(of: id) {
                    rank = 1 + idx
                } else {
                    rank = 100
                }
                candidates.append(CandidateMcpUser(id: id, token: tok, priority: rank))
            }
            candidates.sort { $0.priority < $1.priority }

            for user in candidates.prefix(3) {
                var mcpComps = URLComponents(url: hubURL.appendingPathComponent("mcp"), resolvingAgainstBaseURL: false)
                mcpComps?.queryItems = [URLQueryItem(name: "user", value: user.id)]
                guard let mcpURL = mcpComps?.url else { continue }

                let initHeaders = [
                    "Authorization": "Bearer \(user.token)",
                    "Accept": "application/json, text/event-stream"
                ]
                let initBody: [String: Any] = [
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": [
                        "protocolVersion": "2025-03-26",
                        "clientInfo": ["name": "antigravity", "version": "0.4.0"],
                        "capabilities": [
                            "extensions": [
                                "io.modelcontextprotocol/ui": [
                                    "mimeTypes": ["text/html;profile=mcp-app"]
                                ]
                            ]
                        ]
                    ]
                ]
                guard let initRes = sendSyncJSONPost(
                    session: session,
                    url: mcpURL,
                    headers: initHeaders,
                    body: initBody
                ), initRes.statusCode == 200 else {
                    continue
                }

                var mcpSessionId: String?
                for (k, v) in initRes.responseHeaders where String(describing: k).lowercased() == "mcp-session-id" {
                    let s = String(describing: v).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !s.isEmpty {
                        mcpSessionId = s
                        break
                    }
                }
                guard let sid = mcpSessionId else { continue }

                var callHeaders = initHeaders
                callHeaders["Mcp-Session-Id"] = sid
                let callBody: [String: Any] = [
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": [
                        "name": "hi0_execute",
                        "arguments": [String: Any]()
                    ]
                ]
                guard let callRes = sendSyncJSONPost(
                    session: session,
                    url: mcpURL,
                    headers: callHeaders,
                    body: callBody
                ), callRes.statusCode == 200,
                      let rpcObj = decodeJSONOrSSEObject(callRes.data),
                      let resultObj = rpcObj["result"] as? [String: Any],
                      let metaObj = resultObj["_meta"] as? [String: Any],
                      let viewerObj = metaObj["hi0/viewer"] as? [String: Any],
                      let viewerToken = (viewerObj["token"] as? String)?
                        .trimmingCharacters(in: .whitespacesAndNewlines),
                      !viewerToken.isEmpty else {
                    continue
                }

                logShell("minted scoped viewer session for external Hub via MCP user=\(user.id)")
                return .mintedViewerToken(
                    token: viewerToken,
                    mcpSessionId: sid,
                    bearerToken: user.token,
                    userId: user.id
                )
            }
        }
        return nil
    }

    private func resolveExternalHubAuthAsync(_ completion: @escaping (ExternalHubAuthKind?) -> Void) {
        let priorAuth = externalHubAuth
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let next = self.resolveExternalHubAuthSynchronously()
            if next != nil,
               case .mintedViewerToken(_, let oldSid?, let oldBearer, let oldUser) = priorAuth,
               !oldSid.isEmpty {
                var comps = URLComponents(url: self.hubURL.appendingPathComponent("mcp"), resolvingAgainstBaseURL: false)
                comps?.queryItems = [URLQueryItem(name: "user", value: oldUser)]
                if let mcpURL = comps?.url {
                    var req = URLRequest(url: mcpURL)
                    req.httpMethod = "DELETE"
                    req.timeoutInterval = 1.5
                    req.setValue("Bearer \(oldBearer)", forHTTPHeaderField: "Authorization")
                    req.setValue(oldSid, forHTTPHeaderField: "Mcp-Session-Id")
                    req.setValue(self.hubURL.absoluteString, forHTTPHeaderField: "Origin")
                    URLSession.shared.dataTask(with: req).resume()
                }
            }
            DispatchQueue.main.async {
                completion(next)
            }
        }
    }

    @discardableResult
    private func startHubProcess() -> Bool {
        guard !isExternalHubMode else { return false }
        if let proc = hubProcess, proc.isRunning { return true }
        guard let runtime = resolveRuntimePaths() else {
            logShell("runtime or node executable missing")
            showStartupErrorPage(
                title: currentLocale.hasPrefix("en") ? "\(appDisplayName) Runtime Missing" : "未找到 \(appDisplayName) 运行组件",
                detail: currentLocale.hasPrefix("en")
                    ? "The bundled \(appDisplayName) runtime or Node.js (>=22.12) executable could not be found. Reinstall the app or install Node.js and retry."
                    : "未检测到内置运行组件或 Node.js（>=22.12）。请重新安装完整版应用，或安装 Node.js 后点击重试。"
            )
            return false
        }

        let proc = Process()
        proc.currentDirectoryURL = URL(fileURLWithPath: runtime.root)
        proc.executableURL = URL(fileURLWithPath: runtime.nodePath)
        proc.arguments = [runtime.cliPath]

        var env = ProcessInfo.processInfo.environment
        let basePath = env["PATH"] ?? "/usr/bin:/bin"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + basePath
        env["HI0_HUB_PORT"] = String(hubPort)
        env["HI0_HUB_PORT_STRICT"] = "1"
        env["HI0_HUB_SESSION_TOKEN"] = hubSessionToken
        env["HI0_PARENT_STDIN_WATCH"] = "1"
        env["HI0_APP_BUNDLE_PATH"] = Bundle.main.bundlePath
        env["HI0_SHELL_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        let vaultHelperPath = Bundle.main.executablePath ?? CommandLine.arguments.first ?? ""
        if !vaultHelperPath.isEmpty {
            env["HI0_SECRET_VAULT_HELPER"] = vaultHelperPath
            env["HI0_SECRET_VAULT_BACKEND"] = "macos-keychain"
        }
        if dataDirInfo.isCustomOverride {
            env["HI0_DATA_DIR"] = dataDirInfo.url.path
            env["HI0_DISABLE_MCP_AUTOSYNC"] = "1"
            if (env["HI0_VM_NAME"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                env["HI0_VM_NAME"] = "hi0-v04-preview"
            }
        }
        if let appVer = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
           !appVer.isEmpty {
            env["HI0_APP_VERSION"] = appVer
        }
        if let staticDir = runtime.staticDir {
            env["HI0_CONSOLE_DIST"] = staticDir
        }
        if let mcpStdio = runtime.mcpStdioPath {
            env["HI0_MCP_STDIO_PATH"] = mcpStdio
        }
        proc.environment = env

        let stdinPipe = Pipe()
        proc.standardInput = stdinPipe
        hubStdinPipe = stdinPipe

        cleanupHubStdoutBridge()
        let logDir = resolveHi0LogDir()
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        let logFile = logDir.appendingPathComponent("hi0-hub.log")
        FileManager.default.createFile(atPath: logFile.path, contents: nil)
        let logHandle = try? FileHandle(forWritingTo: logFile)
        hubStdoutQueue.sync {
            self.hubLogHandle = logHandle
            self.hubStdoutLineBuffer.removeAll(keepingCapacity: false)
            self.hubStdoutDiscardingOversizedLine = false
            self.hubStdoutReachedEOF = false
        }
        if let logHandle {
            proc.standardError = logHandle
        }
        let stdoutPipe = Pipe()
        proc.standardOutput = stdoutPipe

        let displayHubLogPath = formatPathForUserDisplay(logFile)
        proc.terminationHandler = { [weak self] terminated in
            DispatchQueue.main.async {
                guard let self, !self.isTerminating else { return }
                guard self.hubProcess === terminated else {
                    self.logShell("ignoring stale hi0-hub exit pid=\(terminated.processIdentifier) status=\(terminated.terminationStatus)")
                    return
                }
                self.logShell("hi0-hub exited unexpectedly status=\(terminated.terminationStatus)")
                self.stopHubLivenessMonitor()
                self.hubProcess = nil
                self.shellOwnsHub = false
                self.readinessPollGeneration &+= 1
                let restartGeneration = self.readinessPollGeneration
                if self.hubRestartAttempts < 3 {
                    self.hubRestartAttempts += 1
                    let delay = Double(self.hubRestartAttempts) * 0.8
                    self.logShell("restarting hi0-hub attempt=\(self.hubRestartAttempts) in \(delay)s")
                    self.cancelPendingWebViewRetry(resetAttempts: true)
                    self.hubReady = false
                    self.webViewLoadedHub = false
                    self.webViewLoadInFlight = false
                    self.loadingStarted = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                        guard let self, !self.isTerminating, self.readinessPollGeneration == restartGeneration else { return }
                        self.ensureHubAndLoad()
                    }
                } else {
                    self.cancelPendingWebViewRetry(resetAttempts: true)
                    self.hubReady = false
                    self.webViewLoadedHub = false
                    self.webViewLoadInFlight = false
                    self.loadingStarted = false
                    self.showStartupErrorPage(
                        title: self.currentLocale.hasPrefix("en") ? "\(self.appDisplayName) Service Stopped" : "\(self.appDisplayName) 本地服务意外停止",
                        detail: self.currentLocale.hasPrefix("en")
                            ? "Local runtime exited (code \(terminated.terminationStatus)). Check \(displayHubLogPath) and click Retry."
                            : "本地服务异常退出（退出码 \(terminated.terminationStatus)）。可查看 \(displayHubLogPath) 并点击重试。"
                    )
                }
            }
        }

        do {
            stopHubLivenessMonitor()
            try proc.run()
            let readHandle = stdoutPipe.fileHandleForReading
            let readFD = readHandle.fileDescriptor
            let currentFlags = Darwin.fcntl(readFD, F_GETFL)
            if currentFlags != -1 {
                _ = Darwin.fcntl(readFD, F_SETFL, currentFlags | O_NONBLOCK)
            }
            let source = DispatchSource.makeReadSource(fileDescriptor: readFD, queue: hubStdoutQueue)
            let cancelGroup = DispatchGroup()
            cancelGroup.enter()
            source.setEventHandler { [weak self] in
                guard let self else {
                    source.cancel()
                    return
                }
                var buffer = [UInt8](repeating: 0, count: 8192)
                while true {
                    let bytesRead = Darwin.read(readFD, &buffer, buffer.count)
                    if bytesRead > 0 {
                        self.ingestHubStdoutChunkOnQueue(Data(bytes: buffer, count: bytesRead))
                    } else if bytesRead == 0 {
                        self.hubStdoutReachedEOF = true
                        self.flushHubStdoutTailOnQueue()
                        source.cancel()
                        break
                    } else {
                        let err = errno
                        if err == EINTR {
                            continue
                        }
                        if err == EAGAIN || err == EWOULDBLOCK {
                            break
                        }
                        self.hubStdoutReachedEOF = true
                        self.flushHubStdoutTailOnQueue()
                        source.cancel()
                        break
                    }
                }
            }
            source.setCancelHandler { [weak self] in
                if let self, !self.hubStdoutReachedEOF {
                    self.drainHubStdoutFDOnQueue(readFD)
                }
                try? readHandle.close()
                cancelGroup.leave()
            }
            hubStdoutSource = source
            hubStdoutCancelGroup = cancelGroup
            source.resume()

            hubProcess = proc
            shellOwnsHub = true
            logShell("started hi0-hub pid=\(proc.processIdentifier) port=\(hubPort)")
            return true
        } catch {
            try? stdoutPipe.fileHandleForReading.close()
            cleanupHubStdoutBridge()
            logShell("failed to start hi0-hub: \(error.localizedDescription)")
            showStartupErrorPage(
                title: currentLocale.hasPrefix("en") ? "Failed to Launch \(appDisplayName)" : "无法启动 \(appDisplayName) 服务",
                detail: error.localizedDescription
            )
            return false
        }
    }

    private func stopHubLivenessMonitor() {
        hubLivenessTimer?.cancel()
        hubLivenessTimer = nil
        hubLivenessProbeInFlight = false
        hubLivenessTracker = HubLivenessTracker()
    }

    private func startHubLivenessMonitor(for process: Process) {
        guard !isExternalHubMode,
              !isTerminating,
              shellOwnsHub,
              let activeProcess = hubProcess,
              activeProcess === process,
              process.isRunning else {
            return
        }
        stopHubLivenessMonitor()
        hubLivenessTracker.markReady()

        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(
            deadline: .now() + HubLivenessTracker.probeIntervalSeconds,
            repeating: HubLivenessTracker.probeIntervalSeconds
        )
        timer.setEventHandler { [weak self, weak process] in
            guard let self, let process else { return }
            self.runHubLivenessProbe(for: process)
        }
        hubLivenessTimer = timer
        timer.resume()
    }

    private func runHubLivenessProbe(for process: Process) {
        guard !isExternalHubMode,
              !isTerminating,
              shellOwnsHub,
              hubReady,
              let activeProcess = hubProcess,
              activeProcess === process,
              process.isRunning else {
            stopHubLivenessMonitor()
            return
        }
        if hubLivenessProbeInFlight {
            return
        }
        hubLivenessProbeInFlight = true
        checkStatus(timeout: HubLivenessTracker.probeTimeoutSeconds) { [weak self, weak process] probe in
            guard let self else { return }
            self.hubLivenessProbeInFlight = false
            guard !self.isExternalHubMode,
                  !self.isTerminating,
                  self.shellOwnsHub,
                  self.hubReady,
                  let process,
                  let activeProcess = self.hubProcess,
                  activeProcess === process,
                  process.isRunning else {
                return
            }

            let healthy: Bool
            if case .ready = probe {
                healthy = true
            } else {
                healthy = false
            }

            switch self.hubLivenessTracker.recordProbe(healthy: healthy) {
            case .healthy(let shouldReset):
                if shouldReset && self.hubRestartAttempts > 0 {
                    self.hubRestartAttempts = 0
                    self.logShell("hi0-hub healthy for 60s; reset hubRestartAttempts to 0")
                }
            case .probeFailed(let consecutiveFailures):
                self.logShell("hi0-hub liveness probe failed (\(consecutiveFailures)/\(HubLivenessTracker.failureThreshold)) on port \(self.hubPort)")
            case .hung:
                self.logShell("hi0-hub unresponsive after \(HubLivenessTracker.failureThreshold) consecutive liveness probe failures; terminating hung process pid=\(process.processIdentifier)")
                self.stopHubLivenessMonitor()
                self.terminateHungHubProcess(process)
            }
        }
    }

    private func terminateHungHubProcess(_ process: Process) {
        guard !isExternalHubMode,
              !isTerminating,
              shellOwnsHub,
              let activeProcess = hubProcess,
              activeProcess === process,
              process.isRunning else {
            return
        }
        if let pipe = hubStdinPipe {
            try? pipe.fileHandleForWriting.close()
            hubStdinPipe = nil
        }
        let pid = process.processIdentifier
        process.terminate()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self, weak process] in
            guard let self,
                  !self.isTerminating,
                  let process,
                  self.hubProcess === process,
                  process.isRunning else {
                return
            }
            self.logShell("force-killing hung hi0-hub pid=\(pid)")
            kill(pid, SIGKILL)
        }
    }

    private func checkStatus(timeout: TimeInterval = 1.0, _ completion: @escaping (HubStatusProbeResult) -> Void) {
        let statusURL = hubURL.appendingPathComponent("api/status")
        let expectedVersion = isExternalHubMode ? nil : expectedAppVersion
        var req = URLRequest(url: statusURL)
        req.timeoutInterval = timeout
        req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        URLSession.shared.dataTask(with: req) { [weak self] data, response, _ in
            var result: HubStatusProbeResult = .unavailable
            if (response as? HTTPURLResponse)?.statusCode == 200,
               let data,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               (json["ok"] as? Bool) == true,
               json["control"] != nil {
                let foundVersion = (json["appVersion"] as? String)?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if let expectedVersion, foundVersion != expectedVersion {
                    result = .staleVersion(foundVersion: foundVersion.isEmpty ? "unknown" : foundVersion)
                } else {
                    let authRequired = (json["authRequired"] as? Bool) ?? false
                    var needsOnboarding = false
                    let spaceUninitialized: Bool
                    if let initialized = json["spaceInitialized"] as? Bool {
                        spaceUninitialized = !initialized
                    } else {
                        spaceUninitialized = self?.isFirstRunUninitialized() ?? false
                    }
                    let vmObj = json["vm"] as? [String: Any]
                    let vmWaylandReady = (vmObj?["waylandReady"] as? Bool) ?? false
                    if spaceUninitialized {
                        needsOnboarding = true
                    } else if !vmWaylandReady,
                              let bootstrap = json["bootstrap"] as? [String: Any],
                              let ready = bootstrap["ready"] as? Bool,
                              !ready {
                        let phase = (bootstrap["phase"] as? String ?? "").lowercased()
                        // Auto-open the standalone window for fresh-install idle (!ready) and real setup/error phases,
                        // never for normal returning-user transient boot phases (checking/starting_engine/starting_vm).
                        if phase == "idle" || phase == "need_container_cli" || phase == "downloading" || phase == "verifying" || phase == "importing" || phase == "error" {
                            needsOnboarding = true
                        }
                    }
                    result = .ready(needsOnboarding: needsOnboarding, authRequired: authRequired)
                }
            }
            DispatchQueue.main.async {
                completion(result)
            }
        }.resume()
    }

    private func handleHubListeningSignal() {
        guard !isTerminating, !hubReady, !loadingStarted, !isResolvingExternalHubAuth else { return }
        let generation = readinessPollGeneration
        checkStatus { [weak self] probe in
            guard let self, !self.isTerminating, self.readinessPollGeneration == generation else { return }
            if case .ready(let needsOnboarding, let authRequired) = probe {
                self.handleHubReadyProbe(
                    needsOnboarding: needsOnboarding,
                    authRequired: authRequired,
                    generation: generation
                )
            }
        }
    }

    private func handleHubReadyProbe(needsOnboarding: Bool, authRequired: Bool, generation: UInt64) {
        if isExternalHubMode {
            guard !hubReady && !loadingStarted && !isResolvingExternalHubAuth else { return }
            if !authRequired {
                cancelPendingHubWait()
                externalHubAuth = .noAuth
                loadingStarted = true
                hubReady = true
                logShell("external hub ready url=\(hubURL.absoluteString) authRequired=false")
                refreshStatusMenuTitles()
                if window?.isVisible == true || (!userHidWindow && (needsOnboarding || showWindowOnLaunch)) {
                    showMainWindow()
                }
                return
            }
            isResolvingExternalHubAuth = true
            resolveExternalHubAuthAsync { [weak self] resolvedAuth in
                guard let self else { return }
                self.isResolvingExternalHubAuth = false
                guard !self.isTerminating, self.readinessPollGeneration == generation else { return }
                guard let resolvedAuth else {
                    self.logShell("external hub auth resolution failed for \(self.hubURL.absoluteString)")
                    let dataPath = formatPathForUserDisplay(self.dataDirInfo.url)
                    self.showStartupErrorPage(
                        title: self.currentLocale.hasPrefix("en")
                            ? "Preview Hub Authentication Required"
                            : "外部预览服务需要身份认证",
                        detail: self.currentLocale.hasPrefix("en")
                            ? "Connected to \(self.hubURL.absoluteString), but no valid session or MCP token was found in \(dataPath). Pass HI0_HUB_SESSION_TOKEN or ensure \(dataPath)/users.json is initialized, then click Retry."
                            : "已检测到 \(self.hubURL.absoluteString)，但在 \(dataPath) 中未找到有效的会话令牌或 MCP 用户令牌。请传入 HI0_HUB_SESSION_TOKEN 或确认 \(dataPath)/users.json 已初始化后点击重试。"
                    )
                    return
                }
                self.cancelPendingHubWait()
                self.externalHubAuth = resolvedAuth
                self.loadingStarted = true
                self.hubReady = true
                self.logShell("external hub attached url=\(self.hubURL.absoluteString) needsOnboarding=\(needsOnboarding)")
                self.refreshStatusMenuTitles()
                if self.window?.isVisible == true || (!self.userHidWindow && (needsOnboarding || self.showWindowOnLaunch)) {
                    self.showMainWindow()
                }
            }
            return
        }
        if !hubReady && !loadingStarted {
            cancelPendingHubWait()
            loadingStarted = true
            hubReady = true
            logShell("hub ready port=\(hubPort) needsOnboarding=\(needsOnboarding)")
            if shellOwnsHub, !isExternalHubMode, let proc = hubProcess, proc.isRunning {
                startHubLivenessMonitor(for: proc)
            }
            refreshStatusMenuTitles()
            if window?.isVisible == true || (!userHidWindow && (needsOnboarding || showWindowOnLaunch)) {
                showMainWindow()
            }
        }
    }

    private func waitForHubAndLoad(attemptsRemaining: Int) {
        guard !isTerminating else { return }
        if hubReady || loadingStarted || isResolvingExternalHubAuth { return }
        cancelPendingHubWait()
        readinessPollGeneration &+= 1
        let generation = readinessPollGeneration
        pollHubReadiness(attemptsRemaining: attemptsRemaining, generation: generation)
    }

    private func pollHubReadiness(attemptsRemaining: Int, generation: UInt64) {
        guard !isTerminating, readinessPollGeneration == generation else { return }
        if hubReady || loadingStarted || isResolvingExternalHubAuth { return }
        checkStatus { [weak self] probe in
            guard let self, !self.isTerminating, self.readinessPollGeneration == generation else { return }
            if case .ready(let needsOnboarding, let authRequired) = probe {
                self.handleHubReadyProbe(
                    needsOnboarding: needsOnboarding,
                    authRequired: authRequired,
                    generation: generation
                )
                return
            }
            if self.hubReady || self.loadingStarted || self.isResolvingExternalHubAuth {
                return
            }
            if attemptsRemaining <= 0 {
                self.logShell("hub readiness timed out")
                if self.isExternalHubMode {
                    self.showStartupErrorPage(
                        title: self.currentLocale.hasPrefix("en")
                            ? "\(self.appDisplayName) Preview Service Offline"
                            : "\(self.appDisplayName) 外部预览服务未启动",
                        detail: self.currentLocale.hasPrefix("en")
                            ? "Could not connect to external preview Hub at \(self.hubURL.absoluteString). Start the isolated preview Hub first and click Retry."
                            : "无法连接到外部预览服务 \(self.hubURL.absoluteString)。请先启动隔离预览服务后点击重试。"
                    )
                } else {
                    self.stopManagedHubProcess(reason: "startup readiness timed out")
                    let displayHubLogPath = formatPathForUserDisplay(
                        resolveHi0LogDir().appendingPathComponent("hi0-hub.log")
                    )
                    self.showStartupErrorPage(
                        title: self.currentLocale.hasPrefix("en")
                            ? "\(self.appDisplayName) Startup Timed Out"
                            : "\(self.appDisplayName) 服务启动超时",
                        detail: self.currentLocale.hasPrefix("en")
                            ? "Could not connect to local service at \(self.hubHost):\(self.hubPort). Check \(displayHubLogPath) and click Retry."
                            : "无法连接到本地服务 \(self.hubHost):\(self.hubPort)。请检查 \(displayHubLogPath) 后点击重试。"
                    )
                }
                return
            }
            self.cancelPendingHubWait()
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.hubWaitWorkItem = nil
                guard !self.isTerminating, self.readinessPollGeneration == generation else { return }
                self.pollHubReadiness(attemptsRemaining: attemptsRemaining - 1, generation: generation)
            }
            self.hubWaitWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: work)
        }
    }
}

private enum MacKeychainVault {
    private static let service = "app.hi0.space.secrets"

    private static func isValidAccount(_ account: String) -> Bool {
        guard !account.isEmpty, account.count <= 128, !account.hasPrefix("."), !account.contains("..") else { return false }
        return account.unicodeScalars.allSatisfy { scalar in
            CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_" || scalar == "."
        }
    }

    static func get(account: String) -> String? {
        guard isValidAccount(account) else { return nil }
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecReturnData: kCFBooleanTrue as Any,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    static func set(account: String, secret: String) -> Bool {
        guard isValidAccount(account), let data = secret.data(using: .utf8) else { return false }
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        let attributes: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return true
        }
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData] = data
            addQuery[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            return SecItemAdd(addQuery as CFDictionary, nil) == errSecSuccess
        }
        return false
    }

    static func delete(account: String) -> Bool {
        guard isValidAccount(account) else { return false }
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }

    /// Handles `--hi0-vault get|set|delete <account>` invoked by the local wland-hub process.
    /// Secrets are read strictly from stdin for `set` so they never appear in argv or process lists.
    static func handleCliIfRequested(_ args: [String]) -> Int32? {
        guard args.count >= 4, args[1] == "--hi0-vault" else {
            return nil
        }
        let action = args[2]
        let account = args[3]
        switch action {
        case "get":
            guard let secret = get(account: account) else {
                return 2
            }
            if let out = secret.data(using: .utf8) {
                FileHandle.standardOutput.write(out)
            }
            return 0
        case "set":
            let stdinData = FileHandle.standardInput.readDataToEndOfFile()
            let secret = (String(data: stdinData, encoding: .utf8) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !secret.isEmpty else {
                return 1
            }
            return set(account: account, secret: secret) ? 0 : 1
        case "delete":
            return delete(account: account) ? 0 : 1
        default:
            return 1
        }
    }
}

if let vaultExitCode = MacKeychainVault.handleCliIfRequested(CommandLine.arguments) {
    exit(vaultExitCode)
}

guard let singleInstanceLock = SingleInstanceLock.acquireOrFocusExisting() else {
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate(singleInstanceLock: singleInstanceLock)
app.setActivationPolicy((!isLSUIElementBundle() || delegate.showWindowOnLaunch) ? .regular : .accessory)
app.delegate = delegate
app.run()
