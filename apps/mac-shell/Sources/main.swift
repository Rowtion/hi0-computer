import Cocoa
import Darwin
import WebKit

private struct ShellStrings {
    let openSpace: String
    let hideWindow: String
    let runtimeRunning: String
    let runtimeStarting: String
    let openInBrowser: String
    let reload: String
    let quitHi0: String
    let editMenu: String
    let undo: String
    let redo: String
    let cut: String
    let copy: String
    let paste: String
    let selectAll: String

    static func forLocale(_ locale: String) -> ShellStrings {
        switch locale {
        case "zh-Hans":
            return ShellStrings(
                openSpace: "打开 Hi0 窗口",
                hideWindow: "隐藏 Hi0 窗口",
                runtimeRunning: "后台运行中",
                runtimeStarting: "正在启动后台服务…",
                openInBrowser: "在浏览器中打开",
                reload: "重新加载",
                quitHi0: "退出 Hi0 Computer",
                editMenu: "编辑",
                undo: "撤销",
                redo: "重做",
                cut: "剪切",
                copy: "拷贝",
                paste: "粘贴",
                selectAll: "全选"
            )
        default:
            return ShellStrings(
                openSpace: "Open Hi0 Window",
                hideWindow: "Hide Hi0 Window",
                runtimeRunning: "Running in Background",
                runtimeStarting: "Starting Background Service…",
                openInBrowser: "Open in Browser",
                reload: "Reload",
                quitHi0: "Quit Hi0 Computer",
                editMenu: "Edit",
                undo: "Undo",
                redo: "Redo",
                cut: "Cut",
                copy: "Copy",
                paste: "Paste",
                selectAll: "Select All"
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

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var hubProcess: Process?
    private var hubStdinPipe: Pipe?
    private var statusItem: NSStatusItem?
    private var statusToggleWindowItem: NSMenuItem?
    private var statusRuntimeItem: NSMenuItem?
    private var statusBrowserItem: NSMenuItem?
    private var statusReloadItem: NSMenuItem?
    private var statusQuitItem: NSMenuItem?
    private var hubPort: Int = Int(ProcessInfo.processInfo.environment["HI0_HUB_PORT"] ?? "") ?? 17700
    private var hubURL: URL { URL(string: "http://127.0.0.1:\(hubPort)")! }
    private var hubBrowserURL: URL { URL(string: "http://hi0.localhost:\(hubPort)")! }
    private var hubReady = false
    private var webViewLoadedHub = false
    private var loadingStarted = false
    private var hubRestartAttempts = 0
    private var isTerminating = false
    private var userHidWindow = false
    private var currentLocale: String = ShellStrings.normalizeLocale(Locale.preferredLanguages.first)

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
        setupMenu()
        setupStatusItem()

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let bridgeScript = """
        (function() {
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
            startWindowDrag: function() {
              try { window.webkit.messageHandlers.hi0WindowDrag.postMessage('drag'); } catch (_) {}
            },
            toggleWindowZoom: function() {
              try { window.webkit.messageHandlers.hi0WindowDrag.postMessage('zoom'); } catch (_) {}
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
            }
          };
          var markShell = function() {
            if (document.documentElement) {
              document.documentElement.dataset.hi0Shell = 'macos';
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
        userContent.addUserScript(
            WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        userContent.addUserScript(
            WKUserScript(source: nativeBridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        config.userContentController = userContent

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.setValue(false, forKey: "drawsBackground")

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1360, height: 880),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.backgroundColor = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor(srgbRed: 5.0 / 255.0, green: 7.0 / 255.0, blue: 10.0 / 255.0, alpha: 1.0)
                : NSColor(srgbRed: 249.0 / 255.0, green: 249.0 / 255.0, blue: 250.0 / 255.0, alpha: 1.0)
        }
        window.title = "Hi0 Computer"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        let toolbar = NSToolbar(identifier: "Hi0UnifiedToolbar")
        window.toolbar = toolbar
        window.toolbarStyle = .unified
        window.minSize = NSSize(width: 960, height: 640)
        window.center()
        window.contentView = webView

        if showWindowOnLaunch {
            showMainWindow()
        }
        ensureHubAndLoad()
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

    func applicationWillTerminate(_ notification: Notification) {
        logShell("applicationWillTerminate")
        isTerminating = true
        if let pipe = hubStdinPipe {
            try? pipe.fileHandleForWriting.close()
            hubStdinPipe = nil
        }
        if let proc = hubProcess, proc.isRunning {
            let pid = proc.processIdentifier
            proc.terminate()
            let deadline = Date().addingTimeInterval(2.5)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                logShell("force-killing hi0-hub pid=\(pid)")
                kill(pid, SIGKILL)
            }
        }
    }

    private func isLocalHubHost(_ host: String) -> Bool {
        host == "127.0.0.1" || host == "localhost" || host == "hi0.localhost"
    }

    private func isTrustedHubOrigin(_ origin: WKSecurityOrigin) -> Bool {
        let host = origin.host.lowercased()
        let proto = origin.protocol.lowercased()
        if proto == "http" && isLocalHubHost(host) && origin.port == hubPort {
            return true
        }
        return false
    }

    private func isTrustedBootOrHubFrame(_ frameInfo: WKFrameInfo) -> Bool {
        guard frameInfo.isMainFrame else { return false }
        if isTrustedHubOrigin(frameInfo.securityOrigin) { return true }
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
                guard let self else { return }
                self.hubRestartAttempts = 0
                self.hubReady = false
                self.webViewLoadedHub = false
                self.loadingStarted = false
                self.showBootPage()
                self.ensureHubAndLoad()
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
            guard message.frameInfo.isMainFrame, isTrustedHubOrigin(message.frameInfo.securityOrigin) else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.logShell("quitForUpdate requested — terminating cleanly for atomic app swap")
                self.isTerminating = true
                NSApp.terminate(nil)
            }
            return
        }
        if message.name == "hi0SetLocale" {
            guard message.frameInfo.isMainFrame, isTrustedHubOrigin(message.frameInfo.securityOrigin), let raw = message.body as? String else { return }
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
            }
            return
        }
        if message.name == "hi0RequestAttention" {
            guard message.frameInfo.isMainFrame, isTrustedHubOrigin(message.frameInfo.securityOrigin) else { return }
            DispatchQueue.main.async {
                if !NSApp.isActive {
                    NSApp.requestUserAttention(.informationalRequest)
                }
            }
            return
        }
        if message.name == "hi0WindowDrag" {
            guard isTrustedBootOrHubFrame(message.frameInfo) else { return }
            let action = message.body as? String ?? "drag"
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if action == "zoom" {
                    self.window.performZoom(nil)
                } else if let event = NSApp.currentEvent {
                    self.window.performDrag(with: event)
                }
            }
            return
        }
        if message.name == "hi0PickFolder" {
            guard message.frameInfo.isMainFrame, isTrustedHubOrigin(message.frameInfo.securityOrigin) else { return }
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
            NSApp.activate(ignoringOtherApps: true)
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
        // Main-frame navigation MUST remain strictly pinned to local Hi0 Hub origin or built-in about:blank boot page
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" {
            decisionHandler(.allow)
            return
        }
        let host = url.host?.lowercased() ?? ""
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        if scheme == "http" && isLocalHubHost(host) && port == hubPort {
            decisionHandler(.allow)
            return
        }
        // User-clicked external links open in the system browser rather than inside the privileged WKWebView
        if navigationAction.navigationType == .linkActivated && (scheme == "https" || scheme == "http") {
            NSWorkspace.shared.open(url)
        } else {
            logShell("blocked untrusted main-frame navigation: \(url.absoluteString.prefix(160))")
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        logShell("didFinish url=\(webView.url?.absoluteString ?? "nil")")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        logShell("didFail error=\(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        logShell("didFailProvisional error=\(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        logShell("webContentProcessDidTerminate — reloading if visible")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
            guard let self, !self.isTerminating else { return }
            guard self.window.isVisible else {
                self.webViewLoadedHub = false
                return
            }
            if self.hubReady {
                self.webViewLoadedHub = true
                self.webView.load(URLRequest(url: self.hubURL))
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
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           scheme == "https" || scheme == "http" {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    private func logShell(_ message: String) {
        let logDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Hi0")
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        let logFile = logDir.appendingPathComponent("hi0-shell.log")
        let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
        if !FileManager.default.fileExists(atPath: logFile.path) {
            FileManager.default.createFile(atPath: logFile.path, contents: nil)
        }
        if let handle = try? FileHandle(forWritingTo: logFile), let data = line.data(using: .utf8) {
            handle.seekToEndOfFile()
            handle.write(data)
            try? handle.close()
        }
    }

    private func setupStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            button.image = makeHi0MenuBarImage()
            button.imagePosition = .imageOnly
            button.toolTip = "Hi0"
        }

        let menu = NSMenu()
        menu.delegate = self

        let s = ShellStrings.forLocale(currentLocale)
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
        let s = ShellStrings.forLocale(currentLocale)
        let visible = window?.isVisible == true && window?.isMiniaturized == false
        statusToggleWindowItem?.title = visible ? s.hideWindow : s.openSpace
        statusRuntimeItem?.title = hubReady ? s.runtimeRunning : s.runtimeStarting
        statusBrowserItem?.title = s.openInBrowser
        statusReloadItem?.title = s.reload
        statusQuitItem?.title = s.quitHi0
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshStatusMenuTitles()
    }

    private func loadHubIntoWindowIfNeeded() {
        if hubReady {
            if !webViewLoadedHub {
                webViewLoadedHub = true
                logShell("loading hubURL=\(hubURL.absoluteString)")
                webView.load(URLRequest(url: hubURL))
            }
        } else {
            showBootPage()
        }
    }

    private func showMainWindow() {
        userHidWindow = false
        let wasAccessory = NSApp.activationPolicy() != .regular
        if wasAccessory {
            NSApp.setActivationPolicy(.regular)
        }
        loadHubIntoWindowIfNeeded()
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if wasAccessory {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.window.isVisible else { return }
                self.window.makeKeyAndOrderFront(nil)
                NSApp.activate(ignoringOtherApps: true)
            }
        }
        refreshStatusMenuTitles()
    }

    @objc private func toggleMainWindow() {
        if window.isVisible && !window.isMiniaturized && NSApp.isActive {
            hideMainWindow()
        } else {
            showMainWindow()
        }
    }

    private func setupMenu() {
        let s = ShellStrings.forLocale(currentLocale)
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: s.openInBrowser, action: #selector(openInBrowser), keyEquivalent: "o")
        appMenu.addItem(withTitle: s.reload, action: #selector(reloadPage), keyEquivalent: "r")
        appMenu.addItem(withTitle: s.hideWindow, action: #selector(hideMainWindow), keyEquivalent: "w")
        appMenu.addItem(.separator())
        // Intentionally no Cmd+Q shortcut on the standalone window so dismissing the window never
        // accidentally kills the background Hub / MCP runtime; use explicit Quit menu item instead.
        let quitMenuItem = NSMenuItem(title: s.quitHi0, action: #selector(quitApplication), keyEquivalent: "")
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

        NSApp.mainMenu = mainMenu
    }

    @objc private func hideMainWindow() {
        userHidWindow = true
        window.orderOut(nil)
        // Release hidden WebContent & local-console /ws/display viewer when tucked back into menu bar
        if webViewLoadedHub {
            webViewLoadedHub = false
            webView.load(URLRequest(url: URL(string: "about:blank")!))
        }
        if NSApp.activationPolicy() != .accessory {
            NSApp.setActivationPolicy(.accessory)
        }
        refreshStatusMenuTitles()
    }

    @objc private func quitApplication() {
        isTerminating = true
        NSApp.terminate(nil)
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(hubBrowserURL)
    }

    @objc private func reloadPage() {
        if hubReady {
            if !window.isVisible {
                showMainWindow()
            } else if webViewLoadedHub {
                webView.reloadFromOrigin()
            } else {
                loadHubIntoWindowIfNeeded()
            }
        } else {
            loadingStarted = false
            ensureHubAndLoad()
        }
    }

    private func showBootPage() {
        let html = """
        <!doctype html>
        <html lang="\(currentLocale)">
        <head>
        <meta charset="utf-8" />
        <style>
          html, body { height: 100%; margin: 0; background: #F9F9FA; }
          @media (prefers-color-scheme: dark) {
            html, body { background: #05070A; }
          }
        </style>
        </head>
        <body></body>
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
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        if !window.isVisible {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        let safeTitle = title
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let safeDetail = detail
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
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
            font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
            background: #F9F9FA; color: #1C1F26;
          }
          .card {
            max-width: 440px; padding: 24px 28px; border-radius: 16px;
            background: #FFFFFF; border: 1px solid rgba(17,19,24,0.085);
            text-align: center; box-shadow: 0 3px 8px rgba(17,19,24,0.04), 0 22px 56px rgba(17,19,24,0.068);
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
          }
        </style>
        </head>
        <body>
          <div class="card">
            <h1>\(safeTitle)</h1>
            <p class="detail">\(safeDetail)</p>
            <button type="button" onclick="window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0Retry && window.webkit.messageHandlers.hi0Retry.postMessage('retry')">\(retryLabel)</button>
          </div>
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
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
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
        case ready(needsOnboarding: Bool)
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
        let fm = FileManager.default
        let spaceConfigURL: URL
        if let envDataDir = ProcessInfo.processInfo.environment["HI0_DATA_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envDataDir.isEmpty {
            spaceConfigURL = URL(fileURLWithPath: envDataDir).appendingPathComponent("space.json")
        } else {
            spaceConfigURL = fm.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Application Support/Hi0/space.json")
        }
        return !fm.fileExists(atPath: spaceConfigURL.path)
    }

    private func runQuickCommand(_ executablePath: String, arguments: [String]) -> String? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executablePath)
        proc.arguments = arguments
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            proc.waitUntilExit()
            guard proc.terminationStatus == 0 else { return nil }
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            return String(data: data, encoding: .utf8)
        } catch {
            return nil
        }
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

    private func ensureHubAndLoad() {
        checkStatus { [weak self] probe in
            guard let self else { return }
            switch probe {
            case .ready:
                self.waitForHubAndLoad(attemptsRemaining: 80)
            case .staleVersion(let foundVersion):
                let expected = self.expectedAppVersion ?? "unknown"
                let targetPort = self.hubPort
                self.logShell("stale Hi0 Hub (version=\(foundVersion), expected=\(expected)) holds port \(targetPort); terminating stale Hub to reclaim port")
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    guard let self else { return }
                    self.terminateStaleHubOnPort(targetPort)
                    DispatchQueue.main.async { [weak self] in
                        guard let self, !self.isTerminating else { return }
                        if !self.isLocalPortAvailable(self.hubPort), let freePort = self.pickFreeLocalPort() {
                            self.logShell("port \(self.hubPort) still occupied after stale Hub cleanup; switching to \(freePort)")
                            self.hubPort = freePort
                        }
                        if !self.startHubProcess() {
                            return
                        }
                        self.waitForHubAndLoad(attemptsRemaining: 80)
                    }
                }
            case .unavailable:
                // If default port is occupied by an unrelated non-Hi0 process, pick a free port automatically
                if !self.isLocalPortAvailable(self.hubPort), let freePort = self.pickFreeLocalPort() {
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

    @discardableResult
    private func startHubProcess() -> Bool {
        if let proc = hubProcess, proc.isRunning { return true }
        guard let runtime = resolveRuntimePaths() else {
            logShell("runtime or node executable missing")
            showStartupErrorPage(
                title: currentLocale.hasPrefix("en") ? "Hi0 Computer Runtime Missing" : "未找到 Hi0 Computer 运行组件",
                detail: currentLocale.hasPrefix("en")
                    ? "The bundled Hi0 Computer runtime or Node.js (>=22.12) executable could not be found. Reinstall Hi0.app or install Node.js and retry."
                    : "未检测到内置运行组件或 Node.js（>=22.12）。请重新安装完整版 Hi0.app，或安装 Node.js 后点击重试。"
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
        env["HI0_PARENT_STDIN_WATCH"] = "1"
        env["HI0_APP_BUNDLE_PATH"] = Bundle.main.bundlePath
        env["HI0_SHELL_PID"] = String(ProcessInfo.processInfo.processIdentifier)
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

        let logDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Hi0")
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        let logFile = logDir.appendingPathComponent("hi0-hub.log")
        FileManager.default.createFile(atPath: logFile.path, contents: nil)
        if let handle = try? FileHandle(forWritingTo: logFile) {
            proc.standardOutput = handle
            proc.standardError = handle
        }

        proc.terminationHandler = { [weak self] terminated in
            DispatchQueue.main.async {
                guard let self, !self.isTerminating else { return }
                self.logShell("hi0-hub exited unexpectedly status=\(terminated.terminationStatus)")
                if self.hubProcess === terminated {
                    self.hubProcess = nil
                }
                if self.hubRestartAttempts < 3 {
                    self.hubRestartAttempts += 1
                    let delay = Double(self.hubRestartAttempts) * 0.8
                    self.logShell("restarting hi0-hub attempt=\(self.hubRestartAttempts) in \(delay)s")
                    self.hubReady = false
                    self.webViewLoadedHub = false
                    self.loadingStarted = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                        self?.ensureHubAndLoad()
                    }
                } else {
                    self.hubReady = false
                    self.webViewLoadedHub = false
                    self.loadingStarted = false
                    self.showStartupErrorPage(
                        title: self.currentLocale.hasPrefix("en") ? "Hi0 Computer Service Stopped" : "Hi0 Computer 本地服务意外停止",
                        detail: self.currentLocale.hasPrefix("en")
                            ? "Local runtime exited (code \(terminated.terminationStatus)). Check ~/Library/Logs/Hi0/hi0-hub.log and click Retry."
                            : "本地服务异常退出（退出码 \(terminated.terminationStatus)）。可查看 ~/Library/Logs/Hi0/hi0-hub.log 并点击重试。"
                    )
                }
            }
        }

        do {
            try proc.run()
            hubProcess = proc
            logShell("started hi0-hub pid=\(proc.processIdentifier) port=\(hubPort)")
            return true
        } catch {
            logShell("failed to start hi0-hub: \(error.localizedDescription)")
            showStartupErrorPage(
                title: currentLocale.hasPrefix("en") ? "Failed to Launch Hi0 Computer" : "无法启动 Hi0 Computer 服务",
                detail: error.localizedDescription
            )
            return false
        }
    }

    private func checkStatus(_ completion: @escaping (HubStatusProbeResult) -> Void) {
        let statusURL = hubURL.appendingPathComponent("api/status")
        let expectedVersion = expectedAppVersion
        var req = URLRequest(url: statusURL)
        req.timeoutInterval = 1.0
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
                    var needsOnboarding = false
                    let spaceUninitialized: Bool
                    if let initialized = json["spaceInitialized"] as? Bool {
                        spaceUninitialized = !initialized
                    } else {
                        spaceUninitialized = self?.isFirstRunUninitialized() ?? false
                    }
                    if spaceUninitialized {
                        needsOnboarding = true
                    } else if let bootstrap = json["bootstrap"] as? [String: Any],
                              let ready = bootstrap["ready"] as? Bool,
                              !ready {
                        let phase = (bootstrap["phase"] as? String ?? "").lowercased()
                        // Auto-open the standalone window for fresh-install idle (!ready) and real setup/error phases,
                        // never for normal returning-user transient boot phases (checking/starting_engine/starting_vm).
                        if phase == "idle" || phase == "need_container_cli" || phase == "downloading" || phase == "verifying" || phase == "importing" || phase == "error" {
                            needsOnboarding = true
                        }
                    }
                    result = .ready(needsOnboarding: needsOnboarding)
                }
            }
            DispatchQueue.main.async {
                completion(result)
            }
        }.resume()
    }

    private func waitForHubAndLoad(attemptsRemaining: Int) {
        if hubReady || loadingStarted { return }
        checkStatus { [weak self] probe in
            guard let self else { return }
            if case .ready(let needsOnboarding) = probe {
                if !self.hubReady && !self.loadingStarted {
                    self.loadingStarted = true
                    self.hubReady = true
                    self.hubRestartAttempts = 0
                    self.logShell("hub ready port=\(self.hubPort) needsOnboarding=\(needsOnboarding)")
                    self.refreshStatusMenuTitles()
                    if self.window.isVisible || (!self.userHidWindow && (needsOnboarding || self.showWindowOnLaunch)) {
                        self.showMainWindow()
                    }
                }
                return
            }
            if attemptsRemaining <= 0 {
                self.logShell("hub readiness timed out")
                self.showStartupErrorPage(
                    title: self.currentLocale.hasPrefix("en") ? "Hi0 Computer Startup Timed Out" : "Hi0 Computer 服务启动超时",
                    detail: self.currentLocale.hasPrefix("en")
                        ? "Could not connect to local service at 127.0.0.1:\(self.hubPort). Check ~/Library/Logs/Hi0/hi0-hub.log and click Retry."
                        : "无法连接到本地服务 127.0.0.1:\(self.hubPort)。请检查 ~/Library/Logs/Hi0/hi0-hub.log 后点击重试。"
                )
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                self.waitForHubAndLoad(attemptsRemaining: attemptsRemaining - 1)
            }
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.setActivationPolicy(delegate.showWindowOnLaunch ? .regular : .accessory)
app.delegate = delegate
app.run()
