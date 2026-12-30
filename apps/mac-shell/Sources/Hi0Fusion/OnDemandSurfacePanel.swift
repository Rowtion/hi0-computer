import AppKit
import AVFoundation
import WebKit

/// Lightweight on-demand `NSPanel` for frameless `space-console` sub-routes
/// (`/?surface=settings`, `/?surface=outputs`). Disposes its `WKWebView` after a
/// 30-second grace period once hidden or closed so idle memory/GPU stay near zero.
@MainActor
final class OnDemandSurfacePanel: NSPanel, NSWindowDelegate {
    nonisolated static let defaultGracePeriodSeconds: TimeInterval = 30.0

    private static let bridgeHandlerNames = [
        "hi0WindowDrag",
        "hi0PickFolder",
        "hi0OpenOutput",
        "hi0SetLocale",
        "hi0SetTheme",
    ]

    let surfaceName: String
    private let gracePeriodSeconds: TimeInterval
    private var webView: WKWebView?
    private var webDelegate: SurfacePanelWebDelegate?
    private var trustedHubPort: Int?
    private var loadedSurfaceKey: String?
    private var graceTimer: Timer?

    var onOpenOutput: ((String) -> Void)?
    var onSetLocale: ((String) -> Void)?
    var onSetTheme: ((String) -> Void)?
    var onDidDisposeWebView: (() -> Void)?
    var onVisibilityChanged: ((Bool) -> Void)?

    var hasActiveWebView: Bool { webView != nil }

    init(
        surfaceName: String,
        title: String,
        size: NSSize,
        gracePeriodSeconds: TimeInterval = OnDemandSurfacePanel.defaultGracePeriodSeconds
    ) {
        self.surfaceName = surfaceName
        self.gracePeriodSeconds = gracePeriodSeconds
        super.init(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        self.title = title
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        collectionBehavior = [.managed, .participatesInCycle]
        minSize = NSSize(width: 560, height: 420)
        delegate = self

        let root = NSView(frame: NSRect(origin: .zero, size: size))
        root.autoresizingMask = [.width, .height]
        contentView = root
    }

    deinit {
        graceTimer?.invalidate()
    }

    func present(url: URL, near anchor: NSRect? = nil) {
        cancelGraceTimer()
        let wasVisible = isVisible
        let needsCreate = (webView == nil)
        let wv = ensureWebView()
        let nextKey = "\(url.host ?? ""):\(url.port ?? 80)\(url.path)?\(url.query ?? "")"

        if needsCreate || loadedSurfaceKey != nextKey {
            loadedSurfaceKey = nextKey
            trustedHubPort = Self.trustedHubPort(for: url)
            wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        }

        if !wasVisible {
            let screen = NSScreen.screens.first(where: { anchor.map($0.frame.intersects) ?? false }) ?? NSScreen.main
            if let screen {
                let vf = screen.visibleFrame
                var f = frame
                f.origin.x = vf.midX - f.width / 2
                f.origin.y = vf.midY - f.height / 2
                setFrame(f, display: false)
            }
        }

        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        makeKeyAndOrderFront(nil)
        onVisibilityChanged?(true)
    }

    func hideAndScheduleDisposal() {
        orderOut(nil)
        onVisibilityChanged?(false)
        scheduleGraceDisposal()
    }

    func disposeImmediately() {
        cancelGraceTimer()
        disposeWebView()
    }

    // MARK: - NSWindowDelegate

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hideAndScheduleDisposal()
        return false
    }

    // MARK: - 30s Grace Timer & WebView Lifecycle

    private func scheduleGraceDisposal() {
        cancelGraceTimer()
        guard webView != nil else { return }
        let timer = Timer.scheduledTimer(withTimeInterval: gracePeriodSeconds, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, !self.isVisible else { return }
                self.disposeWebView()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        graceTimer = timer
    }

    private func cancelGraceTimer() {
        graceTimer?.invalidate()
        graceTimer = nil
    }

    private func ensureWebView() -> WKWebView {
        if let existing = webView {
            return existing
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.isElementFullscreenEnabled = true

        let nativeBridgeScript = """
        (function() {
          if (window !== window.top) return;
          var proto = (window.location && window.location.protocol) || '';
          var host = (window.location && window.location.hostname) || '';
          var path = (window.location && window.location.pathname) || '';
          if (proto !== 'http:') return;
          if (host !== '127.0.0.1' && host !== 'localhost' && host !== 'hi0.localhost') return;
          if (path.indexOf('/preview/') === 0 || path === '/new-tab' || path.indexOf('/api/') === 0) return;

          var nextId = 1;
          var pending = Object.create(null);
          window.__hi0ResolvePickFolder = function(id, selectedPath) {
            var entry = pending[id];
            if (!entry) return;
            delete pending[id];
            entry.resolve(typeof selectedPath === 'string' ? selectedPath : null);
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
            openOutput: function(targetPath) {
              try {
                if (typeof targetPath === 'string' && targetPath) {
                  window.webkit.messageHandlers.hi0OpenOutput.postMessage(targetPath);
                }
              } catch (_) {}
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
            }
          };
          var markShell = function() {
            var root = document.documentElement;
            if (root) {
              root.dataset.hi0Shell = 'macos';
            }
          };
          markShell();
          document.addEventListener('DOMContentLoaded', markShell, { once: true });
        })();
        """

        let userContent = WKUserContentController()
        userContent.addUserScript(
            WKUserScript(source: nativeBridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )

        let wv = WKWebView(frame: contentView?.bounds ?? .zero, configuration: config)
        wv.autoresizingMask = [.width, .height]
        let delegate = SurfacePanelWebDelegate(panel: self)
        wv.navigationDelegate = delegate
        wv.uiDelegate = delegate
        for name in Self.bridgeHandlerNames {
            userContent.add(delegate, name: name)
        }

        contentView?.addSubview(wv)
        self.webView = wv
        self.webDelegate = delegate
        return wv
    }

    private func disposeWebView() {
        guard let wv = webView else { return }
        let controller = wv.configuration.userContentController
        for name in Self.bridgeHandlerNames {
            controller.removeScriptMessageHandler(forName: name)
        }
        wv.navigationDelegate = nil
        wv.uiDelegate = nil
        wv.loadHTMLString("", baseURL: nil)
        wv.removeFromSuperview()
        webView = nil
        webDelegate = nil
        loadedSurfaceKey = nil
        trustedHubPort = nil
        onDidDisposeWebView?()
    }

    // MARK: - Trust Validation & Bridge Handlers

    private static func isLoopbackHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        return lower == "127.0.0.1" || lower == "localhost" || lower == "hi0.localhost"
    }

    private static func isUntrustedHubBridgePath(_ rawPath: String) -> Bool {
        guard let decoded = rawPath.removingPercentEncoding else { return true }
        if decoded.contains("%") { return true }
        let segments = decoded.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map { String($0).lowercased() }
        if segments.contains("..") { return true }
        guard let first = segments.first else { return false }
        return first == "api" || first == "preview" || first == "new-tab"
    }

    private static func rawPercentEncodedPath(for url: URL) -> String {
        if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
           !comps.percentEncodedPath.isEmpty
        {
            return comps.percentEncodedPath
        }
        return url.path.isEmpty ? "/" : url.path
    }

    private static func trustedHubPort(for url: URL) -> Int? {
        let scheme = url.scheme?.lowercased() ?? ""
        let host = url.host?.lowercased() ?? ""
        guard scheme == "http", isLoopbackHost(host) else { return nil }
        guard !isUntrustedHubBridgePath(rawPercentEncodedPath(for: url)) else { return nil }
        return url.port ?? 80
    }

    fileprivate func isTrustedHubSurfaceFrame(_ frameInfo: WKFrameInfo) -> Bool {
        guard frameInfo.isMainFrame, let expectedPort = trustedHubPort else { return false }
        let origin = frameInfo.securityOrigin
        guard origin.protocol.lowercased() == "http",
              Self.isLoopbackHost(origin.host),
              origin.port == expectedPort
        else {
            return false
        }
        if let url = frameInfo.request.url {
            return !Self.isUntrustedHubBridgePath(Self.rawPercentEncodedPath(for: url))
        }
        return true
    }

    fileprivate func handleBridgeMessage(_ message: WKScriptMessage) {
        guard isTrustedHubSurfaceFrame(message.frameInfo) else { return }
        switch message.name {
        case "hi0WindowDrag":
            let action = message.body as? String ?? "drag"
            switch action {
            case "zoom":
                performZoom(nil)
            case "minimize":
                miniaturize(nil)
            case "close":
                hideAndScheduleDisposal()
            default:
                if let event = NSApp.currentEvent {
                    performDrag(with: event)
                }
            }
        case "hi0PickFolder":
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
            guard let requestId, !requestId.isEmpty else { return }
            presentFolderPicker(requestId: requestId)
        case "hi0OpenOutput":
            if let raw = message.body as? String {
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    onOpenOutput?(trimmed)
                }
            }
        case "hi0SetLocale":
            if let raw = message.body as? String {
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    onSetLocale?(trimmed)
                }
            }
        case "hi0SetTheme":
            if let raw = message.body as? String {
                let mode = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                switch mode {
                case "dark":
                    appearance = NSAppearance(named: .darkAqua)
                case "light":
                    appearance = NSAppearance(named: .aqua)
                default:
                    appearance = nil
                }
                onSetTheme?(mode)
            }
        default:
            break
        }
    }

    private func presentFolderPicker(requestId: String) {
        if attachedSheet != nil {
            resolvePickFolder(requestId: requestId, path: nil)
            return
        }
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: self) { [weak self] response in
            let selectedPath = (response == .OK) ? panel.url?.path : nil
            self?.resolvePickFolder(requestId: requestId, path: selectedPath)
        }
    }

    private func resolvePickFolder(requestId: String, path: String?) {
        let idLiteral = Self.jsonStringLiteral(requestId) ?? "\"\""
        let pathLiteral = path.flatMap { Self.jsonStringLiteral($0) } ?? "null"
        let script = "window.__hi0ResolvePickFolder && window.__hi0ResolvePickFolder(\(idLiteral), \(pathLiteral));"
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    private static func jsonStringLiteral(_ value: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let encoded = String(data: data, encoding: .utf8),
              encoded.count >= 2
        else {
            return nil
        }
        return String(encoded.dropFirst().dropLast())
    }
}

@MainActor
private final class SurfacePanelWebDelegate: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private weak var panel: OnDemandSurfacePanel?

    init(panel: OnDemandSurfacePanel) {
        self.panel = panel
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        let proto = origin.protocol.lowercased()
        let host = origin.host.lowercased()
        let isLoopback = (proto == "http" || proto == "https") &&
            (host == "127.0.0.1" || host == "localhost" || host == "hi0.localhost" || host.hasSuffix(".hi0.localhost"))
        guard isLoopback else {
            decisionHandler(.deny)
            return
        }
        guard type == .microphone else {
            decisionHandler(.grant)
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            decisionHandler(.grant)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                DispatchQueue.main.async {
                    decisionHandler(granted ? .grant : .deny)
                }
            }
        case .denied, .restricted:
            decisionHandler(.deny)
        @unknown default:
            decisionHandler(.prompt)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.navigationType == .linkActivated,
           let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https"
        {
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
        guard let panel, panel.isTrustedHubSurfaceFrame(frame) else {
            completionHandler(nil)
            return
        }
        let openPanel = NSOpenPanel()
        openPanel.canChooseFiles = true
        openPanel.canChooseDirectories = parameters.allowsDirectories
        openPanel.allowsMultipleSelection = parameters.allowsMultipleSelection
        openPanel.beginSheetModal(for: panel) { response in
            completionHandler(response == .OK ? openPanel.urls : nil)
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        panel?.handleBridgeMessage(message)
    }
}
