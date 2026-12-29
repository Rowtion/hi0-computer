import CryptoKit
import Darwin
import Foundation

public struct ShellStrings: Equatable, Sendable {
    public let openSpace: String
    public let hideWindow: String
    public let runtimeRunning: String
    public let runtimeStarting: String
    public let bootStarting: String
    public let openInBrowser: String
    public let openLogsFolder: String
    public let reload: String
    public let retry: String
    public let quitHi0: String
    public let editMenu: String
    public let undo: String
    public let redo: String
    public let cut: String
    public let copy: String
    public let paste: String
    public let selectAll: String
    public let viewMenu: String
    public let enterFullScreen: String
    public let windowMenu: String
    public let minimize: String
    public let zoom: String
    public let quitConfirmTitle: String
    public let quitConfirmMessage: String
    public let quitConfirmAction: String
    public let cancel: String

    public static func forLocale(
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
                retry: "重试启动",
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
                retry: "Retry",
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

    public static func normalizeLocale(_ raw: String?) -> String {
        guard let raw else { return "en" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: "-")
        let lower = trimmed.lowercased()
        if lower.hasPrefix("zh") { return "zh-Hans" }
        return "en"
    }
}

public func resolveAppBundleId(bundle: Bundle = .main) -> String {
    let raw = (bundle.bundleIdentifier ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return raw.isEmpty ? "app.hi0.space" : raw
}

public func resolveAppDisplayName(bundle: Bundle = .main) -> String {
    for key in ["CFBundleDisplayName", "CFBundleName"] {
        if let val = (bundle.object(forInfoDictionaryKey: key) as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !val.isEmpty {
            return val
        }
    }
    return "Hi0 Computer"
}

public func isLSUIElementBundle(infoValue: Any?) -> Bool {
    if let b = infoValue as? Bool {
        return b
    }
    if let n = infoValue as? NSNumber {
        return n.boolValue
    }
    if let s = (infoValue as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased(),
       !s.isEmpty {
        return s != "false" && s != "0" && s != "no"
    }
    return true
}

public func isLSUIElementBundle(bundle: Bundle = .main) -> Bool {
    isLSUIElementBundle(infoValue: bundle.object(forInfoDictionaryKey: "LSUIElement"))
}

public struct ResolvedHi0DataDir: Equatable, Sendable {
    public let url: URL
    public let isCustomOverride: Bool

    public init(url: URL, isCustomOverride: Bool) {
        self.url = url
        self.isCustomOverride = isCustomOverride
    }
}

public func resolveHi0DataDirInfo(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    plistDataDir: String? = Bundle.main.object(forInfoDictionaryKey: "HI0DataDir") as? String,
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
) -> ResolvedHi0DataDir {
    let defaultURL = homeDirectory
        .appendingPathComponent("Library/Application Support/Hi0")
        .standardizedFileURL
    if let envDataDir = environment["HI0_DATA_DIR"]?
        .trimmingCharacters(in: .whitespacesAndNewlines),
       !envDataDir.isEmpty {
        let expanded = (envDataDir as NSString).expandingTildeInPath
        let resolved = URL(fileURLWithPath: expanded).standardizedFileURL
        return ResolvedHi0DataDir(url: resolved, isCustomOverride: resolved.path != defaultURL.path)
    }
    if let plistVal = plistDataDir?
        .trimmingCharacters(in: .whitespacesAndNewlines),
       !plistVal.isEmpty {
        let expanded = (plistVal as NSString).expandingTildeInPath
        let resolved = URL(fileURLWithPath: expanded).standardizedFileURL
        return ResolvedHi0DataDir(url: resolved, isCustomOverride: resolved.path != defaultURL.path)
    }
    return ResolvedHi0DataDir(url: defaultURL, isCustomOverride: false)
}

public func resolveHi0DataDir(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    plistDataDir: String? = Bundle.main.object(forInfoDictionaryKey: "HI0DataDir") as? String,
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
) -> URL {
    resolveHi0DataDirInfo(
        environment: environment,
        plistDataDir: plistDataDir,
        homeDirectory: homeDirectory
    ).url
}

public func resolveHi0LogDir(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    plistDataDir: String? = Bundle.main.object(forInfoDictionaryKey: "HI0DataDir") as? String,
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
) -> URL {
    let info = resolveHi0DataDirInfo(
        environment: environment,
        plistDataDir: plistDataDir,
        homeDirectory: homeDirectory
    )
    if info.isCustomOverride {
        return info.url.appendingPathComponent("logs")
    }
    return homeDirectory
        .appendingPathComponent("Library/Logs/Hi0")
}

public func formatPathForUserDisplay(
    _ url: URL,
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
) -> String {
    let homePath = homeDirectory.standardizedFileURL.path
    let targetPath = url.standardizedFileURL.path
    if targetPath.hasPrefix(homePath + "/") {
        return "~" + String(targetPath.dropFirst(homePath.count))
    }
    return targetPath
}

public let defaultHi0KeychainService = "app.hi0.space.secrets"

public struct Hi0VaultCliRequest: Equatable, Sendable {
    public let action: String
    public let account: String
    public let dataDirOverride: String?

    public init(action: String, account: String, dataDirOverride: String? = nil) {
        self.action = action
        self.account = account
        self.dataDirOverride = dataDirOverride
    }
}

public enum Hi0VaultCliParseResult: Equatable, Sendable {
    case notRequested
    case valid(Hi0VaultCliRequest)
    case invalid
}

/// Parses `--hi0-vault <action> <account> [--data-dir <dir>]` CLI arguments.
/// Fails closed (`.invalid`) on missing required arguments, unknown flags,
/// or a dangling/blank `--data-dir` value so malformed invocations never fall
/// back to the production Keychain service.
public func parseHi0VaultCliArgs(_ args: [String]) -> Hi0VaultCliParseResult {
    guard args.count >= 2, args[1] == "--hi0-vault" else {
        return .notRequested
    }
    guard args.count >= 4 else {
        return .invalid
    }
    let action = args[2].trimmingCharacters(in: .whitespacesAndNewlines)
    let account = args[3].trimmingCharacters(in: .whitespacesAndNewlines)
    guard !action.isEmpty, !account.isEmpty else {
        return .invalid
    }

    var dataDirOverride: String? = nil
    var idx = 4
    while idx < args.count {
        let flag = args[idx]
        if flag == "--data-dir" {
            guard idx + 1 < args.count else {
                return .invalid
            }
            let value = args[idx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else {
                return .invalid
            }
            dataDirOverride = value
            idx += 2
        } else {
            return .invalid
        }
    }

    return .valid(
        Hi0VaultCliRequest(
            action: action,
            account: account,
            dataDirOverride: dataDirOverride
        )
    )
}

private func expandTildePath(_ rawPath: String, homeDirectory: URL) -> String {
    if rawPath == "~" {
        return homeDirectory.path
    }
    if rawPath.hasPrefix("~/") {
        return homeDirectory.path + String(rawPath.dropFirst())
    }
    return (rawPath as NSString).expandingTildeInPath
}

/// Canonicalizes a Hi0 data directory path by expanding `~`, standardizing `.` / `..` / trailing
/// slashes, and resolving symlinked ancestors (such as `/tmp` -> `/private/tmp`) even before the
/// target directory exists on disk.
public func canonicalizeHi0DataDirPath(
    _ rawPath: String,
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
) -> String {
    let expanded = expandTildePath(rawPath, homeDirectory: homeDirectory)
    let standardized = URL(fileURLWithPath: expanded).standardizedFileURL
    let fileManager = FileManager.default

    var existing = standardized
    var missingComponents: [String] = []
    while !fileManager.fileExists(atPath: existing.path) {
        let parent = existing.deletingLastPathComponent().standardizedFileURL
        if parent.path == existing.path {
            break
        }
        missingComponents.append(existing.lastPathComponent)
        existing = parent
    }

    var resolved = existing.resolvingSymlinksInPath().standardizedFileURL
    for component in missingComponents.reversed() {
        resolved.appendPathComponent(component)
    }
    return resolved.standardizedFileURL.path
}

/// Resolves the macOS Keychain `kSecAttrService` name for a Hi0 data directory.
/// Preserves `"app.hi0.space.secrets"` for the default data directory so existing
/// production Keychain items remain intact without migration, and scopes custom
/// data directories to `"app.hi0.space.secrets.<16-char-sha256-prefix>"`.
public func resolveHi0KeychainService(
    dataDirOverride: String? = nil,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    plistDataDir: String? = Bundle.main.object(forInfoDictionaryKey: "HI0DataDir") as? String,
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
) -> String {
    let defaultPath = canonicalizeHi0DataDirPath(
        homeDirectory
            .appendingPathComponent("Library/Application Support/Hi0")
            .path,
        homeDirectory: homeDirectory
    )

    let candidateRawPath: String
    if let override = dataDirOverride?
        .trimmingCharacters(in: .whitespacesAndNewlines),
       !override.isEmpty {
        candidateRawPath = override
    } else {
        let info = resolveHi0DataDirInfo(
            environment: environment,
            plistDataDir: plistDataDir,
            homeDirectory: homeDirectory
        )
        candidateRawPath = info.url.path
    }

    let canonicalCandidate = canonicalizeHi0DataDirPath(
        candidateRawPath,
        homeDirectory: homeDirectory
    )
    if canonicalCandidate == defaultPath {
        return defaultHi0KeychainService
    }

    let digest = SHA256.hash(data: Data(canonicalCandidate.utf8))
    let hexPrefix = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    return "\(defaultHi0KeychainService).\(hexPrefix)"
}

@_silgen_name("flock")
private func posixFlock(_ fd: Int32, _ operation: Int32) -> Int32

/// Exclusive `flock`-backed single-instance guard on `<HI0_DATA_DIR>/.hi0-shell.lock`.
/// Prevents a second launch from SIGTERM/SIGKILLing the first instance's Hub; instead notifies
/// and focuses the running instance and exits cleanly.
public final class SingleInstanceLock {
    public static var activateNotificationName: Notification.Name {
        Notification.Name("\(resolveAppBundleId()).activateInstance")
    }

    private var fd: Int32
    public let lockPath: String

    public var isLocked: Bool {
        fd >= 0
    }

    private init(fd: Int32, lockPath: String) {
        self.fd = fd
        self.lockPath = lockPath
    }

    deinit {
        release()
    }

    public func release() {
        if fd >= 0 {
            _ = posixFlock(fd, LOCK_UN)
            _ = Darwin.close(fd)
            fd = -1
        }
    }

    public static func acquire(
        in dataDir: URL,
        onContention: ((_ lockPath: String, _ existingPid: pid_t?) -> Void)? = nil
    ) -> SingleInstanceLock? {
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
            onContention?(lockPath, existingPid)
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
}

public let hi0ShellCommandPrefix = "__HI0_SHELL_CMD__ "

public struct ShellWakeCommand: Decodable, Equatable, Sendable {
    public let action: String
    public let focus: Bool?
    public let force: Bool?
    public let active: Bool?
    public let reason: String?
    public let sessionKey: String?

    public init(
        action: String,
        focus: Bool? = nil,
        force: Bool? = nil,
        active: Bool? = nil,
        reason: String? = nil,
        sessionKey: String? = nil
    ) {
        self.action = action
        self.focus = focus
        self.force = force
        self.active = active
        self.reason = reason
        self.sessionKey = sessionKey
    }

    public static func decode(fromLine line: String) -> ShellWakeCommand? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix(hi0ShellCommandPrefix) else { return nil }
        let jsonText = String(trimmed.dropFirst(hi0ShellCommandPrefix.count))
        guard let data = jsonText.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(ShellWakeCommand.self, from: data)
    }
}

public struct ExternalHubConfig: Equatable, Sendable {
    public let baseURL: URL
    public let host: String
    public let port: Int
    public let inlineSessionToken: String?
    public let inlineViewerToken: String?

    public init(
        baseURL: URL,
        host: String,
        port: Int,
        inlineSessionToken: String?,
        inlineViewerToken: String?
    ) {
        self.baseURL = baseURL
        self.host = host
        self.port = port
        self.inlineSessionToken = inlineSessionToken
        self.inlineViewerToken = inlineViewerToken
    }
}

public func resolveExternalHubSetting(
    environment: [String: String],
    plistExternalHubURL: String? = Bundle.main.object(forInfoDictionaryKey: "HI0ExternalHubURL") as? String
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
    } else if let plistRaw = plistExternalHubURL?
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
