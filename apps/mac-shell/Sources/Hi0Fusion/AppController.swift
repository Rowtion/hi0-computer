import AppKit
import AVFoundation
import Combine
import Darwin
import FusionCore
import SwiftUI
import UniformTypeIdentifiers
import WebKit

@MainActor
public final class Hi0FusionRuntimeBridge {
    private weak var controller: AppController?

    fileprivate init(controller: AppController) {
        self.controller = controller
    }

    public func attachHub(
        baseURL: URL,
        sessionToken: String?,
        viewerToken: String? = nil,
        externalHubMode: Bool = false
    ) {
        controller?.attachHub(
            baseURL: baseURL,
            sessionToken: sessionToken,
            viewerToken: viewerToken,
            externalHubMode: externalHubMode
        )
    }

    public func reportHubStartupError(title: String, detail: String) {
        controller?.reportHubStartupError(title: title, detail: detail)
    }

    public func handleSecondaryLaunchActivation() {
        controller?.handleSecondaryLaunchActivation()
    }

    public func handleHubWakeCommand(
        focus: Bool,
        force: Bool,
        sessionKey: String?,
        reason: String?
    ) {
        controller?.handleHubWakeCommand(
            focus: focus,
            force: force,
            sessionKey: sessionKey,
            reason: reason
        )
    }

    public func openSurface(_ surface: String) {
        controller?.openSurface(surface)
    }
}

public enum Hi0FusionMain {
    @MainActor
    public static func run(
        hubBaseURL: URL? = nil,
        sessionToken: String? = nil,
        viewerToken: String? = nil,
        demoMode: Bool = false,
        externalHubMode: Bool = false,
        logger: ((String) -> Void)? = nil,
        onDidFinishLaunching: ((Hi0FusionRuntimeBridge) -> Void)? = nil,
        onWillTerminate: (() -> Void)? = nil
    ) {
        let app = NSApplication.shared
        let controller = AppController(
            initialHubBaseURL: hubBaseURL,
            initialSessionToken: sessionToken,
            initialViewerToken: viewerToken,
            demoMode: demoMode || ProcessInfo.processInfo.arguments.contains("--demo"),
            externalHubMode: externalHubMode,
            logger: logger,
            onDidFinishLaunching: onDidFinishLaunching,
            onWillTerminate: onWillTerminate
        )
        app.delegate = controller
        withExtendedLifetime(controller) {
            app.run()
        }
    }
}

enum WKSnapshotConfigurationFactory {
    @MainActor
    static func make(width: CGFloat) -> WKSnapshotConfiguration {
        let config = WKSnapshotConfiguration()
        config.snapshotWidth = NSNumber(value: Double(width))
        config.afterScreenUpdates = false
        return config
    }
}

enum WKWebViewFactory {
    @MainActor
    static func make() -> WKWebView {
        WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    }
}

// MARK: - Headless /?surface=voice Audio Bridge

private struct VoiceBridgeStateUpdate {
    let status: String?
    let active: Bool?
    let phase: OrbL2State?
    let mode: OrbVoiceListeningMode?
    let voiceLevel: Double?
    let caption: String?
    let error: String?
}

@MainActor
private final class HeadlessVoiceBridge: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private let panel: NSPanel
    private var webView: WKWebView?
    private var trustedPort: Int?
    private var isPageLoaded = false
    private var isBridgeReady = false
    private var pendingStart = false
    private var pendingListeningMode: OrbVoiceListeningMode?

    var onVoiceState: ((VoiceBridgeStateUpdate) -> Void)?
    var onLog: ((String) -> Void)?

    override init() {
        panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 2, height: 2),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        super.init()
        panel.isOpaque = false
        panel.backgroundColor = .clear
        // Keep a 2x2 non-interactive surface ordered front with minimal non-zero alpha so
        // macOS WebKit never throttles AudioContext / AudioWorklet / getUserMedia as occluded.
        panel.alphaValue = 0.01
        panel.ignoresMouseEvents = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .transient, .ignoresCycle, .stationary]
        panel.isExcludedFromWindowsMenu = true
        panel.orderFront(nil)
    }

    func load(url: URL) {
        teardownWebViewOnly()
        trustedPort = url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)
        isPageLoaded = false
        isBridgeReady = false

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = []
        let ucc = WKUserContentController()
        ucc.add(self, name: "hi0VoiceEvent")
        config.userContentController = ucc

        let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 2, height: 2), configuration: config)
        wv.navigationDelegate = self
        wv.uiDelegate = self
        panel.contentView = wv
        panel.orderFront(nil)
        webView = wv
        onLog?("voice bridge loading \(url.host ?? "127.0.0.1"):\(trustedPort ?? 0)")
        wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
    }

    func start() {
        guard isBridgeReady, let webView else {
            pendingStart = true
            onLog?("voice bridge start queued (pageLoaded=\(isPageLoaded) bridgeReady=\(isBridgeReady))")
            return
        }
        pendingStart = false
        onLog?("voice bridge start() invoked")
        webView.evaluateJavaScript(
            "void (window.__hi0VoiceBridge && window.__hi0VoiceBridge.start && window.__hi0VoiceBridge.start());",
            completionHandler: { [weak self] _, err in
                if let err {
                    self?.onLog?("voice bridge start() js error: \(err.localizedDescription)")
                }
            }
        )
    }

    func stop() {
        pendingStart = false
        guard isBridgeReady, let webView else { return }
        onLog?("voice bridge stop() invoked")
        webView.evaluateJavaScript(
            "void (window.__hi0VoiceBridge && window.__hi0VoiceBridge.stop && window.__hi0VoiceBridge.stop());",
            completionHandler: nil
        )
    }

    func setListeningMode(_ mode: OrbVoiceListeningMode) {
        guard isBridgeReady, let webView else {
            pendingListeningMode = mode
            return
        }
        pendingListeningMode = nil
        let raw = mode.rawValue
        webView.evaluateJavaScript(
            "void (window.__hi0VoiceBridge && window.__hi0VoiceBridge.setListeningMode && window.__hi0VoiceBridge.setListeningMode('\(raw)'));",
            completionHandler: nil
        )
    }

    func sendText(_ text: String) {
        guard isBridgeReady, let webView,
              let data = try? JSONSerialization.data(withJSONObject: [text]),
              let encoded = String(data: data, encoding: .utf8),
              encoded.count >= 2
        else { return }
        let literal = String(encoded.dropFirst().dropLast())
        webView.evaluateJavaScript(
            "void (window.__hi0VoiceBridge && window.__hi0VoiceBridge.sendText && window.__hi0VoiceBridge.sendText(\(literal)));",
            completionHandler: nil
        )
    }

    func teardown() {
        teardownWebViewOnly()
        panel.close()
    }

    private func teardownWebViewOnly() {
        pendingStart = false
        pendingListeningMode = nil
        isPageLoaded = false
        isBridgeReady = false
        if let wv = webView {
            wv.configuration.userContentController.removeScriptMessageHandler(forName: "hi0VoiceEvent")
            wv.navigationDelegate = nil
            wv.uiDelegate = nil
            wv.loadHTMLString("", baseURL: nil)
        }
        panel.contentView = nil
        webView = nil
    }

    private func markBridgeReadyIfNeeded() {
        guard !isBridgeReady else { return }
        isBridgeReady = true
        onLog?("voice bridge ready (pendingStart=\(pendingStart))")
        if let mode = pendingListeningMode {
            setListeningMode(mode)
        }
        if pendingStart {
            start()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isPageLoaded = true
        // React mounts asynchronously after HTML shell loads; probe once in case ready event preceded handler.
        webView.evaluateJavaScript("Boolean(window.__hi0VoiceBridge && window.__hi0VoiceBridge.start)") { [weak self] val, _ in
            if let ready = val as? Bool, ready {
                DispatchQueue.main.async {
                    self?.markBridgeReadyIfNeeded()
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        onLog?("voice bridge navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        onLog?("voice bridge provisional navigation failed: \(error.localizedDescription)")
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
            let isNonLaunchServicesParent =
                Bundle.main.bundleIdentifier == nil
                || (Darwin.getppid() != 1
                    && ProcessInfo.processInfo.environment["HI0_ALLOW_DIRECT_TCC_PROMPT"] != "1")
            if isNonLaunchServicesParent {
                onLog?("voice bridge microphone permission skipped under direct non-LaunchServices launch")
                decisionHandler(.deny)
                return
            }
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    self?.onLog?("voice bridge microphone permission granted=\(granted)")
                    decisionHandler(granted ? .grant : .deny)
                }
            }
        case .denied, .restricted:
            decisionHandler(.deny)
        @unknown default:
            decisionHandler(.prompt)
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "hi0VoiceEvent", message.frameInfo.isMainFrame else { return }
        let origin = message.frameInfo.securityOrigin
        let host = origin.host.lowercased()
        guard origin.protocol.lowercased() == "http",
              (host == "127.0.0.1" || host == "localhost" || host == "hi0.localhost"),
              origin.port == (trustedPort ?? origin.port)
        else { return }

        guard let dict = message.body as? [String: Any] else { return }
        let msgType = dict["type"] as? String
        if msgType == "ready" {
            markBridgeReadyIfNeeded()
            return
        }
        let statusRaw = dict["status"] as? String
        let activeFlag = dict["active"] as? Bool
        let phaseRaw = (dict["phase"] as? String) ?? (dict["l2"] as? String) ?? statusRaw
        let modeRaw = (dict["listeningMode"] as? String) ?? (dict["mode"] as? String)
        let level = dict["voiceLevel"] as? Double ?? dict["level"] as? Double
        func extractCaptionText(_ raw: Any?) -> String? {
            if let str = raw as? String {
                let clean = str.trimmingCharacters(in: .whitespacesAndNewlines)
                return clean.isEmpty ? nil : clean
            }
            if let obj = raw as? [String: Any], let str = obj["text"] as? String {
                let clean = str.trimmingCharacters(in: .whitespacesAndNewlines)
                return clean.isEmpty ? nil : clean
            }
            return nil
        }
        let assistantCaption = extractCaptionText(dict["assistantCaptionText"]) ?? extractCaptionText(dict["assistantCaption"])
        let userCaption = extractCaptionText(dict["userCaptionText"]) ?? extractCaptionText(dict["userCaption"])
        let fallbackCaption = extractCaptionText(dict["captionText"]) ?? extractCaptionText(dict["caption"])
        let caption: String? = {
            if statusRaw == "speaking", let a = assistantCaption { return a }
            if let f = fallbackCaption { return f }
            if let a = assistantCaption { return a }
            if let u = userCaption { return u }
            return nil
        }()
        let errorMsg = (dict["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let phase: OrbL2State? = {
            guard let raw = phaseRaw else { return nil }
            switch raw {
            case "connecting", "listening": return .listening
            case "speaking": return .speaking
            case "idle", "error": return .idle
            case "narration_guard": return .narrationGuard
            case "sleep": return .sleep
            default: return OrbL2State(rawValue: raw)
            }
        }()
        let mode = modeRaw.flatMap(OrbVoiceListeningMode.init(rawValue:))
        if let err = errorMsg, !err.isEmpty {
            onLog?("voice bridge error status=\(statusRaw ?? "unknown") err=\(err)")
        }
        onVoiceState?(VoiceBridgeStateUpdate(
            status: statusRaw,
            active: activeFlag,
            phase: phase,
            mode: mode,
            voiceLevel: level,
            caption: caption,
            error: (errorMsg?.isEmpty == false) ? errorMsg : nil
        ))
    }
}

// MARK: - Passive /?surface=browser&interactive=0 Viewport Snapshot Host

@MainActor
private final class PassiveBrowserFeedHost {
    private let panel: NSPanel
    private(set) var webView: WKWebView?
    private var loadedKey: String?

    init() {
        panel = NSPanel(
            contentRect: NSRect(x: -5000, y: -5000, width: 980, height: 612),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.alphaValue = 0
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.transient, .ignoresCycle]
        panel.isExcludedFromWindowsMenu = true
        panel.orderBack(nil)
    }

    func ensureLoaded(url: URL) {
        let key = url.absoluteString
        if webView == nil {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.mediaTypesRequiringUserActionForPlayback = []
            let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 980, height: 612), configuration: config)
            panel.contentView = wv
            webView = wv
        }
        if loadedKey != key {
            loadedKey = key
            panel.orderBack(nil)
            webView?.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        }
    }

    func teardown() {
        webView?.loadHTMLString("", baseURL: nil)
        panel.contentView = nil
        webView = nil
        loadedKey = nil
        panel.close()
    }
}

@MainActor
final class AppController: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let state = AppState()
    let settings = AppSettings()
    let feed = ViewportFeed()
    let wakeWordDetector = WakeWordDetector()
    private(set) var windowManager: WindowManager!
    private(set) var capsule: CapsuleController?
    private var orbOverlay: OrbOverlayController?
    private let hotZones = HotZoneOverlay()
    private lazy var agent = MockAgent(app: self)
    private var statusItem: NSStatusItem?
    private var runners: [String: Task<Void, Never>] = [:]
    private var yieldWaiters: [String: [CheckedContinuation<Void, Never>]] = [:]
    private var snapshotTimer: Timer?
    private var windowPollTimer: Timer?
    private var snapshotInFlight = false
    private var lastCursorPublish: CFTimeInterval = 0
    private var backdrops: [NSWindow] = []
    private var bag: Set<AnyCancellable> = []

    // MARK: - Real Hub & Surface Runtime State (M3-C)

    private let initialHubBaseURL: URL?
    private let initialSessionToken: String?
    private let initialViewerToken: String?
    private let demoMode: Bool
    private var externalHubMode: Bool
    private let externalLogger: ((String) -> Void)?
    private let onDidFinishLaunchingCallback: ((Hi0FusionRuntimeBridge) -> Void)?
    private let onWillTerminateCallback: (() -> Void)?

    private var hubClient: HubFusionClient?
    private var voiceBridge: HeadlessVoiceBridge?
    private var passiveBrowserFeed: PassiveBrowserFeedHost?
    private var settingsPanel: OnDemandSurfacePanel?
    private var outputsPanel: OnDemandSurfacePanel?
    private var hubBrowserWindowId: String?
    private var hubWaylandWindowIdsByKey: [String: String] = [:]
    private var hubDeliverableWindowIdsByPath: [String: String] = [:]
    private var hubTasksById: [String: HubLiveTask] = [:]
    private var hubLocalTaskIds: Set<String> = []
    private var hubSyncedAttentionIds: Set<String> = []
    private var lastDeliverableStamp: String?
    private var lastHubVoiceSnapshot: HubVoiceSnapshot?
    private var lastVoiceBridgeMode: OrbVoiceListeningMode?
    private var lastVoiceStartRequestedAt: TimeInterval = 0
    private var hubWindowPollInFlight = false
    private var runtimeBridge: Hi0FusionRuntimeBridge?

    // MARK: - Hub & Surface Integration Hooks (M3-C)

    var onRequestOpenSurface: ((String) -> Void)?
    var onVoiceWakeRequested: ((OrbWakeTrigger) -> Void)?
    var onVoiceListeningModeChanged: ((OrbVoiceListeningMode) -> Void)?
    var onHumanYieldToHub: ((String) -> Void)?
    var onHandBackToHub: ((String) -> Void)?
    var onSubmitToHub: ((String) -> Bool)?
    var onHandoffToHub: ((URL) -> Bool)?

    init(
        initialHubBaseURL: URL? = nil,
        initialSessionToken: String? = nil,
        initialViewerToken: String? = nil,
        demoMode: Bool = false,
        externalHubMode: Bool = false,
        logger: ((String) -> Void)? = nil,
        onDidFinishLaunching: ((Hi0FusionRuntimeBridge) -> Void)? = nil,
        onWillTerminate: (() -> Void)? = nil
    ) {
        self.initialHubBaseURL = initialHubBaseURL
        self.initialSessionToken = initialSessionToken
        self.initialViewerToken = initialViewerToken
        self.demoMode = demoMode
        self.externalHubMode = externalHubMode
        self.externalLogger = logger
        self.onDidFinishLaunchingCallback = onDidFinishLaunching
        self.onWillTerminateCallback = onWillTerminate
        super.init()
    }

    // MARK: Launch

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupMainMenu()
        windowManager = WindowManager(settings: settings)
        windowManager.onHumanYield = { [weak self] w in self?.handleHumanYield(w) }
        windowManager.onPresentationChanged = { [weak self] in self?.refreshPresentation() }

        state.syncAutoHideSettings(
            enabled: settings.autoHideAfterIdleEnabled,
            minutes: settings.autoHideAfterIdleMinutes
        )
        wakeWordDetector.setOption(settings.wakeWord)
        wakeWordDetector.onWakeMatched = { [weak self] _ in
            self?.wakeFromStandby(trigger: .wakeWord)
        }

        if demoMode {
            capsule = CapsuleController(state: state, settings: settings, feed: feed) { [unowned self] cap in
                CapsuleActions(
                    tapCapsule: { [unowned self] in self.tapCapsule() },
                    tapOrb: { [unowned self] in self.tapOrb() },
                    toggleVoice: { [unowned self] in self.toggleVoice() },
                    stopVoice: { [unowned self] in self.stopVoice() },
                    dismissVoiceError: { [unowned self] in self.state.voiceErrorMessage = nil },
                    submit: { [unowned self] text in
                        cap.endInput()
                        self.startTask(instruction: text)
                    },
                    cancelInput: { cap.endInput() },
                    beginInput: { cap.beginInput() },
                    dragChanged: { cap.dragChanged() },
                    dragEnded: { cap.dragEnded() },
                    drop: { [unowned self] providers in self.handleDrop(providers) },
                    expandViewport: { [unowned self] in self.expandViewport() },
                    toggleViewport: { [unowned self] in self.toggleViewport() },
                    cycleFraming: { [unowned self] in self.cycleViewportFraming() },
                    openChip: { [unowned self] chip in self.openChip(chip) },
                    dismissChip: { [unowned self] chip in self.state.chips.removeAll { $0.id == chip.id } },
                    handBack: { [unowned self] in
                        if let id = self.state.focusedTask?.id {
                            self.handBack(task: id)
                        } else if let ny = self.state.attentionPendingItems.first(where: { $0.kind == .needsYou }) {
                            self.resolveAttentionItem(ny)
                        }
                    },
                    toggleAttentionExpanded: { [unowned self] in
                        self.state.isAttentionExpanded.toggle()
                    },
                    inspectAttentionItem: { [unowned self] item in
                        self.inspectAttentionItem(item)
                    },
                    resolveAttentionItem: { [unowned self] item in
                        self.resolveAttentionItem(item)
                    },
                    enterStandby: { [unowned self] in self.enterStandby() },
                    wakeFromStandby: { [unowned self] in self.wakeFromStandby(trigger: .menuBar) },
                    setVoiceListeningMode: { [unowned self] mode in self.setVoiceListeningMode(mode) },
                    setWakeWord: { [unowned self] word in self.settings.wakeWord = word },
                    toggleAutoHideAfterIdle: { [unowned self] in
                        self.settings.autoHideAfterIdleEnabled.toggle()
                    },
                    setCorner: { [unowned self] c in self.settings.corner = c },
                    setTopRightAvoidance: { [unowned self] a in self.settings.topRightAvoidance = a },
                    setOrbPreset: { [unowned self] p in self.settings.orbPreset = p },
                    setCapsuleSurface: { [unowned self] s in self.settings.capsuleSurface = s },
                    setViewportSize: { [unowned self] sz in self.settings.viewportSize = sz },
                    setViewportFraming: { [unowned self] fr in self.settings.viewportFraming = fr },
                    setBorderStyle: { [unowned self] bs in self.settings.borderStyle = bs },
                    setDeliveryPolicy: { [unowned self] dp in self.settings.deliveryPolicy = dp },
                    toggleAutoCollapseViewport: { [unowned self] in
                        self.settings.autoCollapseViewportWhenPresented.toggle()
                        self.refreshPresentation()
                    },
                    toggleHotZones: { [unowned self] in self.setHotZoneOverlay(!self.hotZones.isVisible) },
                    openContrastBackdrops: { [unowned self] in self.openContrastBackdrops() },
                    openWorkshopTerminal: { [unowned self] in self.openWorkshopTerminal() },
                    runDemo: { [unowned self] name in self.runDemo(name) },
                    quit: { NSApp.terminate(nil) },
                    hitRectsChanged: { _ in }
                )
            }
            capsule?.contextMenuProvider = { [weak self] in
                let menu = NSMenu()
                self?.populatePrimaryMenu(menu)
                return menu
            }
        } else {
            let overlay = OrbOverlayController()
            overlay.onLog = { [weak self] msg in
                self?.externalLogger?(msg)
            }
            overlay.contextMenuProvider = { [weak self] in
                let menu = NSMenu()
                self?.populatePrimaryMenu(menu)
                return menu
            }
            overlay.onOpenSurface = { [weak self] surface, route in
                self?.openSurface(surface, route: route)
            }
            overlay.onVoiceActiveChanged = { [weak self] active in
                guard let self else { return }
                self.state.isVoiceSessionActive = active
                if !active {
                    self.state.isVoiceConnecting = false
                }
            }
            overlay.onDropURLs = { [weak self] urls in
                guard let self else { return }
                for url in urls {
                    _ = self.onHandoffToHub?(url)
                }
            }
            overlay.onOpenExternalURL = { [weak self] url in
                guard let self else { return }
                _ = self.onHandoffToHub?(url)
            }
            orbOverlay = overlay
        }

        setupStatusItem()
        HotKeyCenter.shared.register(id: HotKeyIDs.panel, keyCode: 49 /* space */, modifiers: HotKeyIDs.ctrlOpt) { [weak self] in
            self?.toggleStandbyOrWakeViaHotkey()
        }
        HotKeyCenter.shared.register(id: HotKeyIDs.command, keyCode: 45 /* N */, modifiers: HotKeyIDs.ctrlOpt) { [weak self] in
            self?.beginCapsuleInput()
        }
        HotKeyCenter.shared.register(id: HotKeyIDs.viewport, keyCode: 9 /* V */, modifiers: HotKeyIDs.ctrlOpt) { [weak self] in
            self?.toggleViewport()
        }

        snapshotTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 8.0, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.captureViewportFrame() }
        }

        bindReactiveState()

        LabLog.record("launch", [
            "corner": settings.corner.rawValue,
            "delivery": settings.deliveryPolicy.rawValue,
            "demoMode": demoMode,
        ])
        DebugHooks.install(self)

        let bridge = Hi0FusionRuntimeBridge(controller: self)
        self.runtimeBridge = bridge
        onDidFinishLaunchingCallback?(bridge)

        if !demoMode, let baseURL = initialHubBaseURL {
            attachHub(
                baseURL: baseURL,
                sessionToken: initialSessionToken,
                viewerToken: initialViewerToken,
                externalHubMode: externalHubMode
            )
        } else if demoMode {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.runDemo("flight") }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        snapshotTimer?.invalidate()
        snapshotTimer = nil
        windowPollTimer?.invalidate()
        windowPollTimer = nil
        hubClient?.stopEventStream()
        orbOverlay?.teardown()
        voiceBridge?.teardown()
        passiveBrowserFeed?.teardown()
        settingsPanel?.disposeImmediately()
        outputsPanel?.disposeImmediately()
        wakeWordDetector.stop()
        onWillTerminateCallback?()
    }

    private func bindReactiveState() {
        state.$tasks.sink { [weak self] tasks in
            guard let self else { return }
            let count = max(tasks.filter { $0.status.isActive }.count, self.state.l1Tasks.count)
            self.windowManager?.setDockBadge(runningTasks: count)
        }.store(in: &bag)

        state.$orbSnapshot
            .receive(on: RunLoop.main)
            .sink { [weak self] snapshot in
                guard let self else { return }
                self.windowManager?.setDockBadge(runningTasks: max(self.state.activeTasks.count, snapshot.l1Tasks.count))
                self.updateStatusItemPresentation(snapshot)
                if snapshot.visibilityMode == .standby {
                    self.wakeWordDetector.start()
                } else {
                    self.wakeWordDetector.stop()
                }
            }
            .store(in: &bag)

        wakeWordDetector.$detectorState
            .receive(on: RunLoop.main)
            .sink { [weak self] detState in
                self?.state.wakeWordStatus = detState.statusText
            }
            .store(in: &bag)

        settings.$wakeWord
            .dropFirst()
            .sink { [weak self] word in
                self?.wakeWordDetector.setOption(word)
            }
            .store(in: &bag)

        settings.$corner
            .dropFirst()
            .sink { [weak self] corner in
                self?.orbOverlay?.setAnchor(corner)
            }
            .store(in: &bag)

        Publishers.CombineLatest(settings.$autoHideAfterIdleEnabled, settings.$autoHideAfterIdleMinutes)
            .dropFirst()
            .sink { [weak self] enabled, minutes in
                self?.state.syncAutoHideSettings(enabled: enabled, minutes: minutes)
            }
            .store(in: &bag)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// Clicking the Dock icon: wake from standby if hidden, or bring capsule input forward if no windows exist.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if state.visibilityMode == .standby {
            wakeFromStandby(trigger: .menuBar)
            return true
        }
        if !windowManager.allWindows.contains(where: \.isPresented) {
            beginCapsuleInput()
        }
        return true
    }

    private var currentOrbScreenRect: CGRect? {
        orbOverlay?.primaryOrbScreenRect ?? capsule?.capsuleScreenRect
    }

    // MARK: Standby, Wake & Voice Mode

    func startVoice() {
        if state.visibilityMode == .standby {
            state.wake(trigger: .hotkey)
            orbOverlay?.setVisible(true)
        }
        state.recordOrbInteraction()
        state.voiceErrorMessage = nil
        state.voiceCaption = ""
        if state.voiceListeningMode == .standby {
            state.setVoiceListeningMode(.normal)
        }
        if let orbOverlay {
            state.isVoiceSessionActive = true
            orbOverlay.startVoice()
            LabLog.record("voice_start", ["mode": state.voiceListeningMode.rawValue])
            return
        }
        if voiceBridge == nil && hubClient != nil {
            setupHubVoiceBridge()
        }
        guard voiceBridge != nil else {
            state.voiceErrorMessage = "语音服务尚未连接"
            return
        }
        state.isVoiceConnecting = true
        state.isVoiceSessionActive = true
        lastVoiceStartRequestedAt = AppState.now()
        if state.voiceListeningMode != .narrationGuard {
            state.setL2State(.listening)
        }
        voiceBridge?.start()
        LabLog.record("voice_start", ["mode": state.voiceListeningMode.rawValue])
    }

    func stopVoice() {
        state.isVoiceConnecting = false
        state.isVoiceSessionActive = false
        state.voiceCaption = ""
        state.voiceLevel = 0
        if state.voiceListeningMode != .narrationGuard {
            state.setL2State(.idle)
        }
        if let orbOverlay {
            orbOverlay.stopVoice()
        } else {
            voiceBridge?.stop()
        }
        LabLog.record("voice_stop", [:])
    }

    func toggleVoice() {
        if let orbOverlay {
            if state.visibilityMode == .standby {
                wakeFromStandby(trigger: .hotkey)
                return
            }
            orbOverlay.toggleVoice()
            return
        }
        if state.isVoiceSessionActive || state.isVoiceConnecting {
            stopVoice()
        } else {
            startVoice()
        }
    }

    func enterStandby() {
        orbOverlay?.stopVoice()
        orbOverlay?.setVisible(false)
        voiceBridge?.stop()
        state.enterStandby()
        onVoiceListeningModeChanged?(.standby)
        LabLog.record("enter_standby", ["wakeWord": settings.wakeWord.rawValue])
    }

    func wakeFromStandby(trigger: OrbWakeTrigger) {
        state.wake(trigger: trigger)
        orbOverlay?.setVisible(true)
        onVoiceListeningModeChanged?(.normal)
        startVoice()
        onVoiceWakeRequested?(trigger)
        LabLog.record("wake_from_standby", ["trigger": trigger.rawValue])
    }

    func setVoiceListeningMode(_ mode: OrbVoiceListeningMode) {
        state.setVoiceListeningMode(mode)
        orbOverlay?.setListeningMode(mode)
        onVoiceListeningModeChanged?(mode)
        if mode == .narrationGuard, !state.isVoiceSessionActive, !state.isVoiceConnecting {
            if orbOverlay != nil || voiceBridge != nil {
                startVoice()
            }
        }
        LabLog.record("voice_listening_mode", ["mode": mode.rawValue])
    }

    private func toggleStandbyOrWakeViaHotkey() {
        if state.visibilityMode == .standby {
            wakeFromStandby(trigger: .hotkey)
            return
        }
        if state.isInputActive {
            capsule?.endInput()
        }
        toggleVoice()
    }

    // MARK: Menus

    private func setupMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 Hi0 Fusion", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "下达新任务…", action: #selector(beginInputAction), keyEquivalent: "n").target = self
        appMenu.addItem(withTitle: "唤醒 / 待机", action: #selector(toggleStandbyAction), keyEquivalent: "").target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Hi0 窗口", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出 Hi0 Fusion", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "关闭（退回后台保活）", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.mainMenu = main
        NSApp.windowsMenu = windowMenu
    }

    private func setupStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = Hi0BrandMark.menuBarImage(standbyDot: state.orbSnapshot.showsMenuBarStandbyDot)
        item.button?.toolTip = "Hi0 Fusion"
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        statusItem = item
    }

    private func updateStatusItemPresentation(_ snapshot: OrbStateSnapshot) {
        statusItem?.button?.image = Hi0BrandMark.menuBarImage(standbyDot: snapshot.showsMenuBarStandbyDot)
        if snapshot.visibilityMode == .standby {
            statusItem?.button?.toolTip = "Hi0 Fusion · 待机中（说 \"\(settings.wakeWord.phrase)\" 或按 ⌃⌥Space 唤醒）"
        } else {
            statusItem?.button?.toolTip = "Hi0 Fusion"
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        populatePrimaryMenu(menu)
    }

    private func populatePrimaryMenu(_ menu: NSMenu) {
        menu.removeAllItems()
        func add(_ title: String, _ action: Selector, key: String = "", rep: Any? = nil, on: Bool = false) {
            let it = NSMenuItem(title: title, action: action, keyEquivalent: key)
            it.target = self
            it.representedObject = rep
            it.state = on ? .on : .off
            menu.addItem(it)
        }

        add(
            state.isVoiceSessionActive || state.isVoiceConnecting ? "结束语音对话  ⌃⌥Space" : "开始语音对话  ⌃⌥Space",
            #selector(toggleVoiceAction)
        )
        add("打字下达任务…  ⌃⌥N", #selector(beginInputAction))
        add(
            "旁白免打扰",
            #selector(toggleNarrationGuardAction),
            on: state.voiceListeningMode == .narrationGuard
        )
        if state.visibilityMode == .standby {
            add("唤醒 Zero", #selector(wakeFromStandbyAction))
        } else {
            add("进入待机隐身（离线唤醒）", #selector(enterStandbyAction))
        }

        if hubClient != nil || onRequestOpenSurface != nil {
            menu.addItem(.separator())
            if hubClient != nil {
                add("打开浏览器", #selector(openHubBrowserAction))
            }
            add("作品集", #selector(openOutputsSurfaceAction))
            add("设置…", #selector(openSettingsSurfaceAction), key: ",")
        }

        if !state.attentionPendingItems.isEmpty {
            menu.addItem(.separator())
            let attMenu = NSMenu()
            for item in state.attentionPendingItems {
                let prefix = item.kind == .needsYou ? "⚠︎ 需要你：" : "✕ 异常："
                let entry = NSMenuItem(title: "\(prefix)\(item.reason)", action: #selector(resolveAttentionAction(_:)), keyEquivalent: "")
                entry.target = self
                entry.representedObject = item.id
                attMenu.addItem(entry)
            }
            let attItem = NSMenuItem(title: "待处理提醒（\(state.attentionPendingItems.count)）", action: nil, keyEquivalent: "")
            attItem.submenu = attMenu
            menu.addItem(attItem)
        }

        if !windowManager.allWindows.isEmpty {
            let winMenu = NSMenu()
            for w in windowManager.allWindows {
                let it = NSMenuItem(title: w.title, action: #selector(presentWindowAction(_:)), keyEquivalent: "")
                it.target = self
                it.representedObject = w.fusionId
                it.state = w.isPresented ? .on : .off
                winMenu.addItem(it)
            }
            let winRoot = NSMenuItem(title: "已打开窗口（\(windowManager.allWindows.count)）", action: nil, keyEquivalent: "")
            winRoot.submenu = winMenu
            menu.addItem(winRoot)
        }

        menu.addItem(.separator())

        let prefsMenu = NSMenu()
        for c in Corner.allCases {
            let it = NSMenuItem(title: "停靠：\(c.displayName)", action: #selector(setCornerAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = c.rawValue
            it.state = settings.corner == c ? .on : .off
            prefsMenu.addItem(it)
        }
        prefsMenu.addItem(.separator())
        for option in WakeWordOption.allCases {
            let it = NSMenuItem(title: "唤醒词：\(option.displayName)", action: #selector(setWakeWordAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = option.rawValue
            it.state = settings.wakeWord == option ? .on : .off
            prefsMenu.addItem(it)
        }
        prefsMenu.addItem(.separator())
        let autoHideItem = NSMenuItem(
            title: "闲置 \(settings.autoHideAfterIdleMinutes) 分钟自动待机",
            action: #selector(toggleAutoHideAction),
            keyEquivalent: ""
        )
        autoHideItem.target = self
        autoHideItem.state = settings.autoHideAfterIdleEnabled ? .on : .off
        prefsMenu.addItem(autoHideItem)

        let prefsRoot = NSMenuItem(title: "停靠与唤醒", action: nil, keyEquivalent: "")
        prefsRoot.submenu = prefsMenu
        menu.addItem(prefsRoot)

        if demoMode {
            menu.addItem(.separator())
            let demo = NSMenu()
            for (title, key) in [("东京机票调研", "flight"), ("排错 · 终端", "debug"), ("撰写周报（交付测试）", "report")] {
                let it = NSMenuItem(title: title, action: #selector(runDemoAction(_:)), keyEquivalent: "")
                it.target = self
                it.representedObject = key
                demo.addItem(it)
            }
            let demoItem = NSMenuItem(title: "演示场景", action: nil, keyEquivalent: "")
            demoItem.submenu = demo
            menu.addItem(demoItem)
        }

        menu.addItem(.separator())
        add("退出 Hi0", #selector(quitAction), key: "q")
    }

    @objc private func toggleNarrationGuardAction() {
        if state.voiceListeningMode == .narrationGuard {
            setVoiceListeningMode(.normal)
        } else {
            setVoiceListeningMode(.narrationGuard)
        }
    }

    @objc private func wakeFromStandbyAction() { wakeFromStandby(trigger: .menuBar) }
    @objc private func enterStandbyAction() { enterStandby() }
    @objc private func toggleStandbyAction() { toggleStandbyOrWakeViaHotkey() }
    @objc private func toggleVoiceAction() { toggleVoice() }
    @objc private func beginInputAction() { beginCapsuleInput() }
    func beginCapsuleInput() {
        if let orbOverlay {
            orbOverlay.openInput()
        } else {
            capsule?.beginInput()
        }
    }
    @objc private func openOutputsSurfaceAction() {
        if let onRequestOpenSurface {
            onRequestOpenSurface("outputs")
        } else {
            openSurface("outputs")
        }
    }
    @objc private func openSettingsSurfaceAction() {
        if let onRequestOpenSurface {
            onRequestOpenSurface("settings")
        } else {
            openSurface("settings")
        }
    }
    @objc private func openHubBrowserAction() {
        openHubBrowserWindow(activate: true)
    }
    @objc private func setVoiceModeAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let mode = OrbVoiceListeningMode(rawValue: raw) {
            setVoiceListeningMode(mode)
        }
    }
    @objc private func setWakeWordAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let w = WakeWordOption(rawValue: raw) {
            settings.wakeWord = w
        }
    }
    @objc private func toggleAutoHideAction() { settings.autoHideAfterIdleEnabled.toggle() }
    @objc private func resolveAttentionAction(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String,
           let item = state.attentionPendingItems.first(where: { $0.id == id })
        {
            resolveAttentionItem(item)
        }
    }
    @objc private func presentWindowAction(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String { presentWindow(id) }
    }
    @objc private func openSpaceOutputAction(_ sender: NSMenuItem) {
        if let path = sender.representedObject as? String { openSpaceOutput(URL(fileURLWithPath: path)) }
    }
    @objc private func runDemoAction(_ sender: NSMenuItem) { runDemo(sender.representedObject as? String ?? "flight") }
    @objc private func setCornerAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let c = Corner(rawValue: raw) { settings.corner = c }
    }
    @objc private func setAvoidanceAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let a = TopRightAvoidance(rawValue: raw) { settings.topRightAvoidance = a }
    }
    @objc private func setDeliveryAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let p = DeliveryPolicy(rawValue: raw) { settings.deliveryPolicy = p }
    }
    @objc private func setOrbPresetAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let p = OrbPreset(rawValue: raw) { settings.orbPreset = p }
    }
    @objc private func setCapsuleSurfaceAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let s = CapsuleSurface(rawValue: raw) { settings.capsuleSurface = s }
    }
    @objc private func setBorderStyleAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let b = BorderStyle(rawValue: raw) { settings.borderStyle = b }
    }
    @objc private func setViewportSizeAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let sz = ViewportSize(rawValue: raw) { settings.viewportSize = sz }
    }
    @objc private func setViewportFramingAction(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let fr = ViewportFraming(rawValue: raw) { settings.viewportFraming = fr }
    }
    @objc private func toggleAutoCollapseAction() {
        settings.autoCollapseViewportWhenPresented.toggle()
        refreshPresentation()
    }
    @objc private func openTerminalAction() { openWorkshopTerminal() }
    @objc private func toggleHotZonesAction() { setHotZoneOverlay(!hotZones.isVisible) }
    @objc private func contrastAction() { openContrastBackdrops() }
    @objc private func revealArtifactsAction() { NSWorkspace.shared.activateFileViewerSelecting([FusionPaths.artifacts]) }
    @objc private func revealLabLogAction() { NSWorkspace.shared.activateFileViewerSelecting([FusionPaths.labLog]) }
    @objc private func quitAction() { NSApp.terminate(nil) }

    // MARK: Capsule interactions & Attention resolution

    private func tapOrb() {
        state.recordOrbInteraction()
        if !state.attentionPendingItems.isEmpty, state.mode == .idle {
            state.isAttentionExpanded.toggle()
            return
        }
        if state.mode == .idle, let chip = state.chips.last, !state.isVoiceSessionActive, !state.isVoiceConnecting {
            openChip(chip)
            return
        }
        if state.mode == .input {
            capsule?.endInput()
        }
        toggleVoice()
    }

    private func tapCapsule() {
        state.recordOrbInteraction()
        if !state.attentionPendingItems.isEmpty, state.mode == .idle {
            state.isAttentionExpanded.toggle()
            return
        }
        switch state.mode {
        case .idle:
            if let chip = state.chips.last, !state.isVoiceSessionActive, !state.isVoiceConnecting {
                openChip(chip)
            } else {
                toggleVoice()
            }
        case .working:
            toggleViewport()
        case .input, .dropTarget:
            break
        }
    }

    func inspectAttentionItem(_ item: OrbAttentionItem) {
        if let wid = item.windowId, windowManager.window(wid) != nil {
            presentWindow(wid)
            return
        }
        if let hubKey = item.windowId, let wid = hubWaylandWindowIdsByKey[hubKey] {
            presentWindow(wid)
            return
        }
        if hubClient != nil {
            openHubBrowserWindow(activate: true)
        }
    }

    func resolveAttentionItem(_ item: OrbAttentionItem) {
        switch item.kind {
        case .needsYou:
            if state.task(item.taskId) != nil,
               let task = state.task(item.taskId),
               task.windowIds.contains(where: { windowManager.arbiter.isYielded(windowId: $0) })
            {
                handBack(task: item.taskId)
                return
            }
            if let hubClient {
                if hubTasksById[item.taskId]?.status == .waitingQuestion {
                    inspectAttentionItem(item)
                    return
                }
                for w in windowManager.allWindows where windowManager.arbiter.isYielded(windowId: w.fusionId) {
                    windowManager.arbiter.handBack(windowId: w.fusionId)
                    w.setYielded(false)
                }
                feed.yielded = false
                Task {
                    try? await hubClient.sendHumanHandback()
                }
                onHandBackToHub?(item.taskId)
                state.resolveAttention(id: item.id)
                return
            }
            if state.task(item.taskId) != nil {
                handBack(task: item.taskId)
            } else {
                onHandBackToHub?(item.taskId)
                state.resolveAttention(id: item.id)
            }
        case .error:
            state.resolveAttention(id: item.id)
        }
    }

    private func toggleViewport() {
        if state.focusedWindowPresented, settings.autoCollapseViewportWhenPresented, let id = feed.windowId {
            // Viewport is hidden because its window is on screen: send the window back instead.
            windowManager.park(id)
            state.viewportCollapsed = false
            return
        }
        state.viewportCollapsed.toggle()
        LabLog.record("viewport_toggle", ["collapsed": state.viewportCollapsed])
    }

    private func expandViewport() {
        guard let id = feed.windowId else { return }
        LabLog.record("viewport_expand", ["window": feed.windowTitle])
        presentWindow(id)
    }

    private func cycleViewportFraming() {
        let all = ViewportFraming.allCases
        if let idx = all.firstIndex(of: settings.viewportFraming) {
            settings.viewportFraming = all[(idx + 1) % all.count]
        }
    }

    private func openChip(_ chip: DeliveryChip) {
        state.chips.removeAll { $0.id == chip.id }
        if let id = chip.windowId { presentWindow(id) }
        LabLog.record("delivery_open", ["title": chip.title])
    }

    // MARK: Windows (Orb Spatial Anchor Rule)

    var allWindows: [FusionWindow] { windowManager.allWindows }

    func windows(for task: TaskItem) -> [FusionWindow] {
        windowManager.allWindows.filter { $0.taskId == task.id }
    }

    func presentWindow(_ id: String) {
        windowManager.present(id, near: currentOrbScreenRect, activate: true)
        state.handleWindowOpened()
        refreshPresentation()
        if let w = windowManager.window(id) {
            capsule?.glance(toward: w.frame, duration: 0.9)
        }
    }

    func applyCursorSettings() {
        windowManager.applyCursorSettings()
    }

    func openWindow(taskId: String, role: FusionWindowRole, size: CGSize = CGSize(width: 980, height: 660), titleOverride: String? = nil) -> FusionWindow {
        guard let task = state.task(taskId) else { fatalError("unknown task") }
        let w = windowManager.create(task: task, role: role, size: size, titleOverride: titleOverride)
        configureWindowBridgeCallbacks(w, taskId: taskId)
        state.update(taskId) {
            $0.windowIds.append(w.fusionId)
            $0.activeWindowId = w.fusionId
        }
        if state.focusedTask?.id == taskId || state.focusedTaskId == nil {
            focusViewport(on: w)
        }
        return w
    }

    private func configureWindowBridgeCallbacks(_ w: FusionWindow, taskId: String) {
        w.onHandBack = { [weak self] in self?.handBack(task: taskId) }
        w.onOpenOutput = { [weak self] target in
            self?.openHubOutput(pathOrUrl: target)
        }
        w.onSetTheme = { [weak self] mode in
            self?.applyAppTheme(mode)
        }
        w.cursor.onMove = { [weak self, weak w] p in
            guard let self, let w else { return }
            self.publishCursor(w, p)
        }
    }

    private func focusViewport(on w: FusionWindow) {
        feed.windowId = w.fusionId
        feed.windowTitle = w.title
        feed.image = nil
        feed.trail = []
        feed.cursor = nil
        feed.targetRect = nil
        feed.yielded = windowManager.arbiter.isYielded(windowId: w.fusionId)
        refreshPresentation()
    }

    func focus(task id: String) {
        state.focusedTaskId = id
        state.viewportCollapsed = false
        if let wid = state.task(id)?.activeWindowId, let w = windowManager.window(wid) {
            focusViewport(on: w)
        }
    }

    private func isAnySurfacePanelVisible() -> Bool {
        (settingsPanel?.isVisible == true) || (outputsPanel?.isVisible == true)
    }

    private func refreshPresentation() {
        if let w = windowManager.window(feed.windowId) {
            state.focusedWindowPresented = w.isPresented && w.occlusionState.contains(.visible) && !w.isMiniaturized
        } else {
            state.focusedWindowPresented = false
        }
        if !windowManager.allWindows.contains(where: \.isPresented) {
            state.handleAllWindowsClosed()
            if isAnySurfacePanelVisible(), NSApp.activationPolicy() != .regular {
                NSApp.setActivationPolicy(.regular)
            }
        }
    }

    // MARK: Live viewport feed

    private func captureViewportFrame() {
        guard !snapshotInFlight,
              let fid = feed.windowId,
              let w = windowManager.window(fid),
              !state.viewportCollapsed,
              !state.focusedWindowPresented
        else { return }

        // When wland-hub is connected and the focused viewport is the Host Browser,
        // snapshot the passive `/?surface=browser&interactive=0` feed so the
        // mini-viewport never triggers Host GPU Browser resize.
        let snapshotSource: WKWebView
        if hubClient != nil, fid == hubBrowserWindowId, let feedWV = passiveBrowserFeed?.webView {
            snapshotSource = feedWV
        } else {
            snapshotSource = w.webView
        }

        snapshotInFlight = true
        let w0 = max(snapshotSource.bounds.width, 320)
        let config = WKSnapshotConfigurationFactory.make(width: max(160, min(w0, settings.viewportSize.size.width * settings.viewportFraming.zoom * 1.6)))
        snapshotSource.takeSnapshot(with: config) { [weak self] image, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.snapshotInFlight = false
                if let image, self.feed.windowId == fid { self.feed.image = image }
            }
        }
    }

    private func publishCursor(_ w: FusionWindow, _ p: CGPoint) {
        guard feed.windowId == w.fusionId else { return }
        let now = CACurrentMediaTime()
        guard now - lastCursorPublish > 1.0 / 30.0 else { return }
        lastCursorPublish = now
        let b = w.webView.bounds
        guard b.width > 0, b.height > 0 else { return }
        let n = CGPoint(x: p.x / b.width, y: p.y / b.height)
        feed.cursor = n
        var trail = feed.trail
        trail.append(n)
        if trail.count > 10 { trail.removeFirst(trail.count - 10) }
        feed.trail = trail
    }

    func publishTargetRect(_ w: FusionWindow, _ rect: CGRect?) {
        guard feed.windowId == w.fusionId else { return }
        guard let rect else {
            feed.targetRect = nil
            return
        }
        let b = w.webView.bounds
        guard b.width > 0, b.height > 0 else { return }
        feed.targetRect = CGRect(
            x: rect.minX / b.width,
            y: rect.minY / b.height,
            width: rect.width / b.width,
            height: rect.height / b.height
        )
    }

    func feedClickPulse(_ w: FusionWindow) {
        if feed.windowId == w.fusionId { feed.clickPulse += 1 }
    }

    // MARK: Arbitration

    /// Runs `body` with the agent driving `w` (glow + cursor on).
    func drive(_ w: FusionWindow, _ body: () async throws -> Void) async throws {
        state.update(w.taskId) { $0.activeWindowId = w.fusionId }
        if state.focusedTask?.id == w.taskId { focusViewport(on: w) }
        windowManager.arbiter.agentBegin(windowId: w.fusionId)
        w.setAgentActive(true)
        defer {
            windowManager.arbiter.agentEnd(windowId: w.fusionId)
            w.cursor.setTargetRect(nil)
            if feed.windowId == w.fusionId { feed.targetRect = nil }
            if !windowManager.arbiter.isYielded(windowId: w.fusionId) { w.setAgentActive(false) }
            feed.trail = []
        }
        try await body()
    }

    /// Suspends while the human holds `w`.
    func gate(_ w: FusionWindow) async throws {
        while windowManager.arbiter.isYielded(windowId: w.fusionId) {
            await withCheckedContinuation { cont in yieldWaiters[w.fusionId, default: []].append(cont) }
            try Task.checkCancellation()
        }
        try Task.checkCancellation()
    }

    private func handleHumanYield(_ w: FusionWindow) {
        w.setYielded(true)
        state.update(w.taskId) { $0.status = .yielded }
        if feed.windowId == w.fusionId { feed.yielded = true }
        onHumanYieldToHub?(w.fusionId)
    }

    func handBack(task id: String) {
        guard let task = state.task(id) else { return }
        for wid in task.windowIds where windowManager.arbiter.isYielded(windowId: wid) {
            windowManager.arbiter.handBack(windowId: wid)
            windowManager.window(wid)?.setYielded(false)
            yieldWaiters.removeValue(forKey: wid)?.forEach { $0.resume() }
            LabLog.record("hand_back", ["task": task.title])
        }
        state.update(id) { $0.status = .running }
        feed.yielded = false
        onHandBackToHub?(id)
    }

    // MARK: Tasks

    @discardableResult
    private func createTask(title: String, instruction: String) -> String {
        let id = UUID().uuidString
        state.tasks.append(TaskItem(id: id, title: title, instruction: instruction))
        state.focusedTaskId = id
        state.viewportCollapsed = false
        LabLog.record("task_start", ["title": title])
        return id
    }

    private func launch(_ id: String, _ body: @escaping (MockAgent) async throws -> Void) {
        let agent = agent
        runners[id] = Task { [weak self] in
            do {
                try await body(agent)
            } catch is CancellationError {
                self?.state.update(id) { $0.status = .cancelled }
            } catch {
                self?.state.update(id) { $0.status = .failed(error.localizedDescription) }
            }
            self?.runners.removeValue(forKey: id)
        }
    }

    func runDemo(_ name: String) {
        if state.visibilityMode == .standby {
            wakeFromStandby(trigger: .menuBar)
        }
        switch name {
        case "debug":
            let id = createTask(title: "排错", instruction: "排查 wland-hub 测试间歇失败")
            launch(id) { try await $0.runDebug(taskId: id) }
        case "report":
            let id = createTask(title: "本周周报", instruction: "整理本周进展写成周报")
            launch(id) { try await $0.runResearch(taskId: id, topic: "Hi0 本周进展", artifactTitle: "本周周报") }
        default:
            let id = createTask(title: "东京机票调研", instruction: "调研 1 月中旬上海飞东京的机票")
            launch(id) { try await $0.runFlight(taskId: id) }
        }
    }

    func startTask(instruction: String) {
        let text = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if state.visibilityMode == .standby {
            wakeFromStandby(trigger: .explicitVoiceCommand)
        }
        if onSubmitToHub?(text) == true {
            return
        }
        if let url = URL(string: text), let scheme = url.scheme, ["http", "https"].contains(scheme) {
            handOff(url: url)
            return
        }
        let lower = text.lowercased()
        let title = FusionNaming.taskName(fromInstruction: text)
        let id = createTask(title: title, instruction: text)
        if ["机票", "航班", "flight"].contains(where: lower.contains) {
            launch(id) { try await $0.runFlight(taskId: id) }
        } else if ["排错", "报错", "bug", "终端", "test", "失败"].contains(where: lower.contains) {
            launch(id) { try await $0.runDebug(taskId: id) }
        } else {
            launch(id) { try await $0.runResearch(taskId: id, topic: text, artifactTitle: "\(title) · 调研报告") }
        }
    }

    func cancel(task id: String) {
        runners[id]?.cancel()
        if let hubClient, hubTasksById[id] != nil {
            Task {
                try? await hubClient.cancelSession(sessionId: id)
            }
        }
        if let task = state.task(id) {
            for wid in task.windowIds {
                if windowManager.arbiter.isYielded(windowId: wid) { windowManager.arbiter.handBack(windowId: wid) }
                yieldWaiters.removeValue(forKey: wid)?.forEach { $0.resume() }
                if wid != task.artifactWindowId { windowManager.destroy(wid) }
            }
        }
        state.update(id) { $0.status = .cancelled }
        if feed.windowId.map({ windowManager.window($0) == nil }) ?? false {
            feed.windowId = nil
            feed.image = nil
        }
        LabLog.record("task_cancel", ["task": state.task(id)?.title ?? id])
    }

    // MARK: Human hand-off (drag & drop onto the capsule)

    private func handleDrop(_ providers: [NSItemProvider]) -> Bool {
        state.isSystemDragActive = false
        guard !providers.isEmpty else { return false }

        let fileProviders = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
        if !fileProviders.isEmpty {
            if hubClient != nil {
                uploadDroppedFileProvidersToHub(fileProviders)
                return true
            }
            if let first = fileProviders.first {
                _ = first.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    DispatchQueue.main.async { MainActor.assumeIsolated { self.handOff(file: url) } }
                }
                return true
            }
        }

        guard let provider = providers.first else { return false }
        if provider.canLoadObject(ofClass: URL.self) {
            _ = provider.loadObject(ofClass: URL.self) { url, _ in
                guard let url else { return }
                DispatchQueue.main.async { MainActor.assumeIsolated { self.handOff(url: url) } }
            }
            return true
        }
        if provider.canLoadObject(ofClass: String.self) {
            _ = provider.loadObject(ofClass: String.self) { text, _ in
                guard let text else { return }
                DispatchQueue.main.async { MainActor.assumeIsolated { self.startTask(instruction: text) } }
            }
            return true
        }
        return false
    }

    private func uploadDroppedFileProvidersToHub(_ providers: [NSItemProvider]) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            var urls: [URL] = []
            for provider in providers {
                if let url = await Self.loadURL(from: provider) {
                    urls.append(url)
                }
            }
            guard !urls.isEmpty else { return }
            await self.uploadFilesToHub(urls)
        }
    }

    private nonisolated static func loadURL(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { cont in
            _ = provider.loadObject(ofClass: URL.self) { url, _ in
                cont.resume(returning: url)
            }
        }
    }

    private func handOff(url: URL) {
        if url.isFileURL {
            handOff(file: url)
            return
        }
        if onHandoffToHub?(url) == true { return }
        let id = createTask(title: "阅读 \(url.host ?? "网页")", instruction: url.absoluteString)
        LabLog.record("handoff", ["kind": "url"])
        launch(id) { try await $0.runURLHandoff(taskId: id, url: url) }
    }

    private func handOff(file: URL) {
        if onHandoffToHub?(file) == true { return }
        let id = createTask(title: "处理 \(file.lastPathComponent)", instruction: file.path)
        LabLog.record("handoff", ["kind": "file"])
        launch(id) { try await $0.runFileHandoff(taskId: id, file: file) }
    }

    // MARK: Delivery (不惊扰)

    func deliver(taskId: String, window: FusionWindow, title: String, deferredSoFar: TimeInterval = 0) {
        if deferredSoFar == 0 {
            state.update(taskId) {
                $0.status = .done
                $0.progress = 1
                $0.caption = "已完成"
            }
            if feed.windowId.flatMap({ windowManager.window($0)?.taskId }) == taskId {
                feed.windowId = nil
                feed.image = nil
                // Move the viewport to another running task, if any.
                if let next = state.activeTasks.last, let wid = next.activeWindowId, let w = windowManager.window(wid) {
                    state.focusedTaskId = next.id
                    focusViewport(on: w)
                }
            }
        }
        let idle = HostSignals.secondsSinceLastInput()
        let action = DeliveryDecider.decide(policy: settings.deliveryPolicy, secondsSinceLastHostInput: idle, deferredSoFar: deferredSoFar)
        switch action {
        case .showChip:
            state.chips.append(DeliveryChip(taskId: taskId, title: title, windowId: window.fusionId))
            LabLog.record("delivery", ["mode": "chip", "policy": settings.deliveryPolicy.rawValue, "deferred": deferredSoFar])
        case .presentWindow:
            windowManager.present(window.fusionId, near: currentOrbScreenRect, activate: false)
            state.handleWindowOpened()
            refreshPresentation()
            capsule?.glance(toward: window.frame, duration: 0.9)
            LabLog.record("delivery", ["mode": "pop", "policy": settings.deliveryPolicy.rawValue])
        case let .deferFor(seconds):
            LabLog.record("delivery_deferred", ["seconds": seconds, "idle": idle])
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
                self?.deliver(taskId: taskId, window: window, title: title, deferredSoFar: deferredSoFar + seconds)
            }
        }
    }

    // MARK: Lab helpers

    func setHotZoneOverlay(_ visible: Bool) {
        settings.showHotZones = visible
        if visible {
            hotZones.show(capsuleSize: CGSize(width: 340, height: Theme.capsuleHeight), settings: settings)
        } else {
            hotZones.hide()
        }
    }

    /// Lists recent previewable files from the user's real `~/.hi0/space`
    /// directory (if present) so real Hi0 outputs can be opened as fused native windows.
    func realSpaceOutputs() -> [URL] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let candidates = [
            home.appendingPathComponent(".hi0/space/out", isDirectory: true),
            home.appendingPathComponent(".hi0/space", isDirectory: true),
        ]
        let exts: Set<String> = ["html", "htm", "svg", "png", "jpg", "jpeg", "webp", "pdf"]
        var found: [(URL, Date)] = []
        var seen: Set<String> = []
        for dir in candidates {
            guard let items = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey], options: [.skipsHiddenFiles]) else { continue }
            for url in items {
                guard seen.insert(url.path).inserted else { continue }
                let vals = try? url.resourceValues(forKeys: [.isRegularFileKey, .contentModificationDateKey])
                guard vals?.isRegularFile == true, exts.contains(url.pathExtension.lowercased()) else { continue }
                found.append((url, vals?.contentModificationDate ?? .distantPast))
            }
        }
        return found.sorted { $0.1 > $1.1 }.prefix(6).map(\.0)
    }

    func openSpaceOutput(_ file: URL) {
        let id = createTask(title: file.deletingPathExtension().lastPathComponent, instruction: file.path)
        let w = openWindow(taskId: id, role: .artifact, size: CGSize(width: 920, height: 660))
        w.load(url: file)
        state.update(id) {
            $0.status = .done
            $0.progress = 1
            $0.caption = "真实 Space 作品"
            $0.artifactWindowId = w.fusionId
            $0.artifactTitle = file.lastPathComponent
        }
        presentWindow(w.fusionId)
    }

    func openWorkshopTerminal() {
        let id = createTask(title: "车间", instruction: "打开隔离终端")
        let w = openWindow(taskId: id, role: .terminal, size: CGSize(width: 780, height: 480))
        w.load(html: DemoPages.terminal)
        state.update(id) {
            $0.status = .done
            $0.caption = "车间终端"
        }
        presentWindow(w.fusionId)
    }

    /// Plain (non-Hi0) windows imitating the user's own apps, to judge capsule contrast.
    func openContrastBackdrops() {
        backdrops.forEach { $0.close() }
        backdrops.removeAll()
        guard let screen = (orbOverlay?.screen ?? capsule?.screen ?? NSScreen.main)?.visibleFrame else { return }
        let pages = [("纯白网页", DemoPages.backdropWhite), ("深色 IDE", DemoPages.backdropIDE), ("高饱和图片", DemoPages.backdropSaturated)]
        let w = screen.width / 3
        for (i, (title, html)) in pages.enumerated() {
            let win = NSWindow(contentRect: NSRect(x: screen.minX + CGFloat(i) * w, y: screen.minY, width: w, height: screen.height), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
            win.title = "对比背景 · \(title)"
            win.isReleasedWhenClosed = false
            let wv = WKWebViewFactory.make()
            wv.loadHTMLString(html, baseURL: nil)
            win.contentView = wv
            win.orderFrontRegardless()
            backdrops.append(win)
        }
        NSApp.setActivationPolicy(.regular)
    }

    // MARK: - Real Hub Integration (M3-C)

    func attachHub(
        baseURL: URL,
        sessionToken: String?,
        viewerToken: String? = nil,
        externalHubMode: Bool = false
    ) {
        self.externalHubMode = externalHubMode
        externalLogger?("attaching HubFusionClient to \(baseURL.absoluteString)")
        LabLog.record("hub_attach", ["url": baseURL.absoluteString, "external": externalHubMode])

        // Clear any prior startup error badge once Hub connects.
        state.resolveAttention(id: "error:hub-startup")

        if let existing = hubClient {
            existing.updateConnection(baseURL: baseURL, sessionToken: sessionToken, viewerToken: viewerToken)
        } else {
            let client = HubFusionClient(baseURL: baseURL, sessionToken: sessionToken, viewerToken: viewerToken)
            client.onLog = { [weak self] msg in
                self?.externalLogger?(msg)
            }
            client.onDesktopUpdate = { [weak self] update in
                self?.applyHubDesktopUpdate(update)
            }
            client.onConnectionStateChanged = { [weak self] connected in
                self?.externalLogger?("hub SSE connected=\(connected)")
            }
            hubClient = client
            client.startEventStream()
        }

        wireHubHooks()
        if let orbOverlay {
            let anchor: String
            switch settings.corner {
            case .topLeft: anchor = "top-left"
            case .topRight: anchor = "top-right"
            case .bottomLeft: anchor = "bottom-left"
            case .bottomRight: anchor = "bottom-right"
            }
            if let url = hubClient?.authenticatedSurfaceURL(
                surface: "orb",
                extraQueryItems: [URLQueryItem(name: "anchor", value: anchor)]
            ) {
                orbOverlay.load(url: url)
            }
        } else {
            setupHubVoiceBridge()
        }
        setupHubWindowPoller()
        ensureHubLiveBrowserFeedLoaded()
    }

    private func wireHubHooks() {
        onRequestOpenSurface = { [weak self] surface in
            self?.openSurface(surface)
        }

        onVoiceWakeRequested = { _ in }

        onVoiceListeningModeChanged = { [weak self] mode in
            self?.voiceBridge?.setListeningMode(mode)
        }

        onHumanYieldToHub = { [weak self] _ in
            guard let client = self?.hubClient else { return }
            Task {
                try? await client.sendHumanTakeover(clientId: "hi0-fusion-shell", locked: true)
            }
        }

        onHandBackToHub = { [weak self] _ in
            guard let client = self?.hubClient else { return }
            Task {
                try? await client.sendHumanHandback()
            }
        }

        onSubmitToHub = { [weak self] text in
            guard let self, let client = self.hubClient else { return false }
            let targetSessionId = self.activeHubSessionIdForPrompt()
            Task { @MainActor [weak self] in
                guard let self else { return }
                do {
                    let sid = try await client.submitPrompt(text: text, sessionId: targetSessionId, mode: "auto")
                    self.state.resolveAttention(id: "error:max-concurrent-tasks")
                    self.state.resolveAttention(id: "error:hub-submit")
                    if let sid, !sid.isEmpty {
                        self.state.focusedTaskId = sid
                    }
                    LabLog.record("hub_prompt_submitted", ["sessionId": sid ?? "new"])
                } catch let HubClientError.maxConcurrentTasksReached(msg) {
                    self.state.upsertAttention(OrbAttentionItem(
                        id: "error:max-concurrent-tasks",
                        kind: .error,
                        taskId: "hub-pool",
                        windowId: nil,
                        reason: msg,
                        createdAt: AppState.now()
                    ))
                } catch {
                    self.externalLogger?("hub submitPrompt failed: \(error.localizedDescription)")
                    self.state.upsertAttention(OrbAttentionItem(
                        id: "error:hub-submit",
                        kind: .error,
                        taskId: "hub-submit",
                        windowId: nil,
                        reason: "任务提交失败：\(error.localizedDescription)",
                        createdAt: AppState.now()
                    ))
                }
            }
            return true
        }

        onHandoffToHub = { [weak self] url in
            guard let self, let client = self.hubClient else { return false }
            if url.isFileURL {
                Task { @MainActor [weak self] in
                    await self?.uploadFilesToHub([url])
                }
                return true
            }
            Task { @MainActor [weak self] in
                do {
                    _ = try await client.submitPrompt(
                        text: "请打开并处理这个网页：\(url.absoluteString)",
                        sessionId: self?.activeHubSessionIdForPrompt(),
                        mode: "auto"
                    )
                } catch {
                    self?.externalLogger?("hub URL handoff failed: \(error.localizedDescription)")
                }
            }
            return true
        }
    }

    private func activeHubSessionIdForPrompt() -> String? {
        if let focused = state.focusedTaskId,
           let hubTask = hubTasksById[focused],
           hubTask.status.isActive
        {
            return focused
        }
        return nil
    }

    private func setupHubVoiceBridge() {
        guard let url = hubClient?.authenticatedSurfaceURL(surface: "voice") else { return }
        if voiceBridge == nil {
            let bridge = HeadlessVoiceBridge()
            bridge.onLog = { [weak self] msg in
                self?.externalLogger?(msg)
            }
            bridge.onVoiceState = { [weak self] update in
                guard let self else { return }
                if let level = update.voiceLevel {
                    self.state.voiceLevel = max(0, min(1, level))
                }
                if let status = update.status {
                    switch status {
                    case "connecting":
                        self.state.isVoiceConnecting = true
                        self.state.isVoiceSessionActive = true
                        self.state.voiceErrorMessage = nil
                    case "listening", "speaking":
                        self.state.isVoiceConnecting = false
                        self.state.isVoiceSessionActive = true
                        self.state.voiceErrorMessage = nil
                    case "error":
                        self.state.isVoiceConnecting = false
                        self.state.isVoiceSessionActive = false
                        self.state.voiceErrorMessage = update.error ?? "语音连接失败"
                    case "idle":
                        let withinStartGrace =
                            self.state.isVoiceConnecting
                            && (AppState.now() - self.lastVoiceStartRequestedAt) < 1.5
                        if !withinStartGrace {
                            self.state.isVoiceConnecting = false
                            self.state.isVoiceSessionActive = update.active ?? false
                            if self.state.isVoiceSessionActive == false {
                                self.state.voiceCaption = ""
                            }
                        }
                    default:
                        if let active = update.active {
                            self.state.isVoiceSessionActive = active
                            if !active { self.state.isVoiceConnecting = false }
                        }
                    }
                } else if let active = update.active {
                    self.state.isVoiceSessionActive = active
                    if !active { self.state.isVoiceConnecting = false }
                }
                if let caption = update.caption {
                    self.state.voiceCaption = caption
                }
                let prevBridgeMode = self.lastVoiceBridgeMode
                if let mode = update.mode {
                    self.lastVoiceBridgeMode = mode
                }
                if let mode = update.mode, mode != self.state.voiceListeningMode {
                    let isInitialOrUnchangedNormalWhileStandby =
                        self.state.visibilityMode == .standby
                        && mode == .normal
                        && (prevBridgeMode == nil || prevBridgeMode == .normal)
                    let isInitialNormalWhileGuarded =
                        self.state.voiceListeningMode == .narrationGuard
                        && mode == .normal
                        && prevBridgeMode == nil
                    if !isInitialOrUnchangedNormalWhileStandby && !isInitialNormalWhileGuarded {
                        self.state.setVoiceListeningMode(mode)
                    }
                }
                if let phase = update.phase {
                    if self.state.visibilityMode == .standby {
                        return
                    }
                    let effectiveMode = self.state.voiceListeningMode
                    if effectiveMode == .narrationGuard {
                        if self.state.l2State != .narrationGuard {
                            self.state.setL2State(.narrationGuard)
                        }
                    } else if phase != self.state.l2State {
                        self.state.setL2State(phase)
                    }
                }
            }
            voiceBridge = bridge
        }
        lastVoiceBridgeMode = nil
        voiceBridge?.load(url: url)
    }

    private func setupHubWindowPoller() {
        windowPollTimer?.invalidate()
        let timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.pollHubActiveWindowsIfNeeded()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        windowPollTimer = timer
    }

    private func ensureHubLiveBrowserFeedLoaded() {
        guard let feedURL = hubClient?.authenticatedSurfaceURL(
            surface: "browser",
            extraQueryItems: [URLQueryItem(name: "interactive", value: "0")]
        ) else { return }
        if passiveBrowserFeed == nil {
            passiveBrowserFeed = PassiveBrowserFeedHost()
        }
        passiveBrowserFeed?.ensureLoaded(url: feedURL)
    }

    private func uploadFilesToHub(_ urls: [URL]) async {
        guard let client = hubClient else { return }
        do {
            let uploaded = try await client.uploadToWorkspaceInput(fileURLs: urls)
            state.resolveAttention(id: "error:hub-upload")
            guard !uploaded.isEmpty else { return }
            let paths = uploaded.map(\.relPath).joined(separator: "、")
            LabLog.record("hub_space_upload", ["count": uploaded.count, "paths": paths])
            _ = try await client.submitPrompt(
                text: "我已将文件复制到 Space：\(paths)，请查看并处理。",
                sessionId: activeHubSessionIdForPrompt(),
                mode: "auto"
            )
        } catch {
            externalLogger?("hub upload failed: \(error.localizedDescription)")
            state.upsertAttention(OrbAttentionItem(
                id: "error:hub-upload",
                kind: .error,
                taskId: "hub-upload",
                windowId: nil,
                reason: "文件放入 Space 失败：\(error.localizedDescription)",
                createdAt: AppState.now()
            ))
        }
    }

    private func applyHubDesktopUpdate(_ update: HubDesktopUpdate) {
        hubTasksById = Dictionary(uniqueKeysWithValues: update.tasks.map { ($0.id, $0) })

        let existingLocalById = Dictionary(uniqueKeysWithValues: state.tasks.map { ($0.id, $0) })
        var syncedHubIds = Set<String>()
        var nextTasks: [TaskItem] = state.tasks.filter { !hubLocalTaskIds.contains($0.id) }

        for hubTask in update.tasks {
            syncedHubIds.insert(hubTask.id)
            hubLocalTaskIds.insert(hubTask.id)

            var item = existingLocalById[hubTask.id] ?? TaskItem(
                id: hubTask.id,
                title: hubTask.title,
                instruction: hubTask.caption
            )
            item.title = hubTask.title
            item.progress = hubTask.progress
            item.caption = hubTask.caption.isEmpty ? hubTask.title : hubTask.caption
            switch hubTask.status {
            case .running:
                item.status = .running
            case .waitingHuman, .waitingQuestion:
                item.status = .yielded
            case .done:
                item.status = .done
            case .error:
                item.status = .failed(hubTask.caption.isEmpty ? "任务异常" : hubTask.caption)
            case .cancelled:
                item.status = .cancelled
            }
            if let activeKey = hubTask.activeWindowId, !activeKey.isEmpty {
                if activeKey.contains(":") {
                    let w = ensureHubWaylandWindow(surfaceKey: activeKey, title: hubTask.title, taskId: hubTask.id)
                    if !item.windowIds.contains(w.fusionId) { item.windowIds.append(w.fusionId) }
                    item.activeWindowId = w.fusionId
                }
            } else if hubTask.status.isActive, item.activeWindowId == nil {
                let w = ensureHubBrowserWindow(taskId: hubTask.id)
                if !item.windowIds.contains(w.fusionId) { item.windowIds.append(w.fusionId) }
                item.activeWindowId = w.fusionId
            }
            nextTasks.append(item)
        }

        // Remove settled Hub tasks no longer emitted by Hub.
        hubLocalTaskIds.formIntersection(syncedHubIds)
        state.tasks = nextTasks

        // Ensure focus & live viewport follow the newest active Hub task.
        if let activeHub = update.tasks.first(where: { $0.status.isActive }) {
            if state.focusedTaskId == nil || !(hubTasksById[state.focusedTaskId ?? ""]?.status.isActive ?? false) {
                state.focusedTaskId = activeHub.id
            }
            if let focusedTask = state.task(state.focusedTaskId ?? activeHub.id),
               let wid = focusedTask.activeWindowId,
               let w = windowManager.window(wid),
               feed.windowId != wid
            {
                focusViewport(on: w)
            }
            ensureHubLiveBrowserFeedLoaded()
        } else if let currentFeedId = feed.windowId,
                  let w = windowManager.window(currentFeedId),
                  hubLocalTaskIds.contains(w.taskId) || w.fusionId == hubBrowserWindowId
        {
            feed.windowId = nil
            feed.image = nil
            feed.trail = []
            feed.cursor = nil
            feed.targetRect = nil
        }

        // Authoritative L1 slot sync from Hub SSE.
        let l1Inputs: [(id: String, status: OrbTaskLifecycleStatus, preferredSlot: OrbTaskSlot?)] = update.tasks.map {
            (id: $0.id, status: $0.status, preferredSlot: $0.slot)
        }
        state.syncL1Tasks(l1Inputs)

        // Authoritative L3 attention sync (`needs_you` > `error` + `pendingItems`) from Hub SSE,
        // preserving local transient client-side attention items until dismissed or resolved.
        let preservedLocalItems = state.attentionPendingItems.filter { !hubSyncedAttentionIds.contains($0.id) }
        var nextHubAttentionIds = Set<String>()
        var mergedAttentionItems: [OrbAttentionItem] = []
        if let att = update.attention {
            for item in att.pendingItems {
                let mappedWindowId: String? = item.windowId.flatMap { key in
                    hubWaylandWindowIdsByKey[key] ?? (windowManager.window(key) != nil ? key : hubBrowserWindowId)
                } ?? hubBrowserWindowId
                let hubId = "hub:\(item.kind.rawValue):\(item.taskId):\(item.windowId ?? "")"
                nextHubAttentionIds.insert(hubId)
                mergedAttentionItems.append(OrbAttentionItem(
                    id: hubId,
                    kind: item.kind,
                    taskId: item.taskId,
                    windowId: mappedWindowId,
                    reason: item.reason,
                    createdAt: item.createdAt
                ))
            }
        }
        hubSyncedAttentionIds = nextHubAttentionIds
        mergedAttentionItems.append(contentsOf: preservedLocalItems)
        state.replaceAttention(with: mergedAttentionItems)

        // Authoritative L2 voice state sync when Hub changes it.
        if update.voice != lastHubVoiceSnapshot {
            let prevHubVoice = lastHubVoiceSnapshot
            lastHubVoiceSnapshot = update.voice
            if update.voice.mode != state.voiceListeningMode {
                let isInitialOrUnchangedNormalWhileStandby =
                    state.visibilityMode == .standby
                    && update.voice.mode == .normal
                    && (prevHubVoice == nil || prevHubVoice?.mode == .normal)
                let isInitialNormalWhileGuarded =
                    state.voiceListeningMode == .narrationGuard
                    && update.voice.mode == .normal
                    && prevHubVoice == nil
                if !isInitialOrUnchangedNormalWhileStandby && !isInitialNormalWhileGuarded {
                    state.setVoiceListeningMode(update.voice.mode)
                }
            } else if state.visibilityMode != .standby,
                      state.voiceListeningMode != .narrationGuard,
                      update.voice.phase != state.l2State
            {
                state.setL2State(update.voice.phase)
            }
        }

        syncHubArbiterWithRunningTasks(update)

        if let del = update.deliverableUpdated {
            handleHubDeliverableUpdated(del)
        }
    }

    private func syncHubArbiterWithRunningTasks(_ update: HubDesktopUpdate) {
        let hasRunning = update.tasks.contains { $0.status == .running }
        let needsYouItems = update.attention?.pendingItems.filter { $0.kind == .needsYou } ?? []
        let hasNeedsYouAttention = (update.attention?.kind == .needsYou) || !needsYouItems.isEmpty
        let hasWaitingHumanTask = update.tasks.contains { $0.status == .waitingHuman }
        let hasOnlyQuestionWait = !hasWaitingHumanTask
            && update.tasks.contains(where: { $0.status == .waitingQuestion })
            && needsYouItems.allSatisfy { item in
                update.tasks.first(where: { $0.id == item.taskId })?.status == .waitingQuestion
            }
        let isGlobalHumanTakeover = hasWaitingHumanTask || (hasNeedsYouAttention && !hasOnlyQuestionWait)
        let targetedWindowKeys = Set(needsYouItems.compactMap(\.windowId).filter { !$0.isEmpty })

        var activeHubWindowIds: Set<String> = []
        if let bid = hubBrowserWindowId { activeHubWindowIds.insert(bid) }
        for wid in hubWaylandWindowIdsByKey.values { activeHubWindowIds.insert(wid) }

        let surfaceKeyByWindowId = Dictionary(
            uniqueKeysWithValues: hubWaylandWindowIdsByKey.map { ($1, $0) }
        )

        for wid in activeHubWindowIds {
            guard let w = windowManager.window(wid) else { continue }
            let surfaceKey = surfaceKeyByWindowId[wid]
            let targetsThisWindow = targetedWindowKeys.isEmpty
                || targetedWindowKeys.contains(wid)
                || (surfaceKey.map { targetedWindowKeys.contains($0) } ?? false)
                || targetedWindowKeys.contains("hi0-fusion-shell")
                || (wid == hubBrowserWindowId && targetedWindowKeys.allSatisfy { !$0.contains(":") })
            let windowIsYielded = isGlobalHumanTakeover && targetsThisWindow

            if windowIsYielded {
                if !windowManager.arbiter.isYielded(windowId: wid) {
                    windowManager.arbiter.agentBegin(windowId: wid)
                    _ = windowManager.arbiter.humanInput(windowId: wid)
                }
                w.setYielded(true)
                if state.task(w.taskId)?.status == .running {
                    state.update(w.taskId) { $0.status = .yielded }
                }
            } else if hasRunning {
                if windowManager.arbiter.isYielded(windowId: wid) {
                    windowManager.arbiter.handBack(windowId: wid)
                    w.setYielded(false)
                }
                windowManager.arbiter.agentBegin(windowId: wid)
                w.setAgentActive(true)
            } else {
                if windowManager.arbiter.isYielded(windowId: wid) {
                    windowManager.arbiter.handBack(windowId: wid)
                    w.setYielded(false)
                }
                windowManager.arbiter.agentEnd(windowId: wid)
                w.setAgentActive(false)
            }
        }
        if let fid = feed.windowId, activeHubWindowIds.contains(fid) {
            feed.yielded = windowManager.arbiter.isYielded(windowId: fid)
        }
    }

    private func handleHubDeliverableUpdated(_ del: HubDeliverableUpdate) {
        let stamp = "\(del.path)|\(del.relPath)|\(Int(del.updatedAt))"
        guard stamp != lastDeliverableStamp else { return }
        lastDeliverableStamp = stamp

        Task { @MainActor [weak self] in
            guard let self else { return }
            var resolvedURL: URL? = del.previewUrl.flatMap(URL.init(string:))
            if resolvedURL == nil, let client = self.hubClient {
                resolvedURL = try? await client.resolvePreviewURL(relPath: del.relPath)
            }
            guard let targetURL = resolvedURL else { return }

            let key = del.relPath.isEmpty ? del.path : del.relPath
            if let existingId = self.hubDeliverableWindowIdsByPath[key],
               let existingWin = self.windowManager.window(existingId)
            {
                existingWin.reload(url: targetURL)
                existingWin.notifyHotReloaded()
                return
            }

            let matchedTaskId = self.hubTasksById.values
                .sorted { $0.updatedAt > $1.updatedAt }
                .first?
                .id ?? "hub-deliverable-\(UUID().uuidString)"

            if self.state.task(matchedTaskId) == nil {
                var t = TaskItem(id: matchedTaskId, title: del.title, instruction: del.relPath)
                t.status = .done
                t.progress = 1
                self.hubLocalTaskIds.insert(matchedTaskId)
                self.state.tasks.append(t)
            }

            let win = self.openWindow(
                taskId: matchedTaskId,
                role: .artifact,
                size: CGSize(width: 1024, height: 700),
                titleOverride: del.title
            )
            self.hubDeliverableWindowIdsByPath[key] = win.fusionId
            // Heavy interactive HTML artifacts load directly as top-level previewUrl (zero iframe!).
            win.load(url: targetURL)
            self.deliver(taskId: matchedTaskId, window: win, title: del.title)
        }
    }

    @discardableResult
    private func ensureHubBrowserWindow(taskId: String = "hub-browser") -> FusionWindow {
        if let bid = hubBrowserWindowId, let existing = windowManager.window(bid) {
            return existing
        }
        if state.task(taskId) == nil {
            let t = TaskItem(id: taskId, title: "隔离浏览器", instruction: "Host Browser")
            hubLocalTaskIds.insert(taskId)
            state.tasks.append(t)
        }
        let w = windowManager.create(
            task: state.task(taskId)!,
            role: .browser,
            size: CGSize(width: 1060, height: 720)
        )
        configureWindowBridgeCallbacks(w, taskId: taskId)
        hubBrowserWindowId = w.fusionId
        if let url = hubClient?.authenticatedSurfaceURL(surface: "browser") {
            w.load(url: url)
        }
        return w
    }

    func openHubBrowserWindow(activate: Bool = true) {
        guard hubClient != nil else { return }
        let w = ensureHubBrowserWindow()
        if activate {
            presentWindow(w.fusionId)
        } else {
            windowManager.present(w.fusionId, near: currentOrbScreenRect, activate: false)
            state.handleWindowOpened()
            refreshPresentation()
            capsule?.glance(toward: w.frame, duration: 0.9)
        }
    }

    @discardableResult
    private func ensureHubWaylandWindow(surfaceKey: String, title: String, taskId: String) -> FusionWindow {
        if let wid = hubWaylandWindowIdsByKey[surfaceKey], let existing = windowManager.window(wid) {
            return existing
        }
        if state.task(taskId) == nil {
            let t = TaskItem(id: taskId, title: title, instruction: surfaceKey)
            hubLocalTaskIds.insert(taskId)
            state.tasks.append(t)
        }
        let w = windowManager.create(
            task: state.task(taskId)!,
            role: .app(title),
            size: CGSize(width: 980, height: 680)
        )
        configureWindowBridgeCallbacks(w, taskId: taskId)
        hubWaylandWindowIdsByKey[surfaceKey] = w.fusionId
        if let url = hubClient?.authenticatedSurfaceURL(
            surface: "wayland",
            extraQueryItems: [URLQueryItem(name: "surfaceKey", value: surfaceKey)]
        ) {
            w.load(url: url)
        }
        return w
    }

    private func pollHubActiveWindowsIfNeeded() {
        guard let client = hubClient, !hubWindowPollInFlight else { return }
        let hasActiveTasks = hubTasksById.values.contains { $0.status.isActive }
        guard hasActiveTasks || !hubWaylandWindowIdsByKey.isEmpty else { return }
        hubWindowPollInFlight = true
        Task { @MainActor [weak self] in
            defer { self?.hubWindowPollInFlight = false }
            guard let self else { return }
            guard let windows = try? await client.fetchActiveWindows() else { return }
            for hw in windows {
                let taskId = self.hubTasksById.values.first(where: { $0.status.isActive })?.id ?? "hub-wayland"
                _ = self.ensureHubWaylandWindow(surfaceKey: hw.key, title: hw.title, taskId: taskId)
            }
        }
    }

    func openSurface(_ surface: String, route: String? = nil) {
        guard let client = hubClient else { return }
        switch surface {
        case "settings":
            let extra = route.map { [URLQueryItem(name: "route", value: $0)] } ?? []
            guard let url = client.authenticatedSurfaceURL(surface: "settings", extraQueryItems: extra) else { return }
            if settingsPanel == nil {
                let panel = OnDemandSurfacePanel(
                    surfaceName: "settings",
                    title: "Hi0 设置",
                    size: NSSize(width: 880, height: 660)
                )
                panel.onOpenOutput = { [weak self] path in self?.openHubOutput(pathOrUrl: path) }
                panel.onSetTheme = { [weak self] mode in self?.applyAppTheme(mode) }
                panel.onVisibilityChanged = { [weak self] _ in self?.refreshSurfacePanelActivationPolicy() }
                settingsPanel = panel
            }
            settingsPanel?.present(url: url, near: currentOrbScreenRect)
        case "outputs":
            guard let url = client.authenticatedSurfaceURL(surface: "outputs") else { return }
            if outputsPanel == nil {
                let panel = OnDemandSurfacePanel(
                    surfaceName: "outputs",
                    title: "Hi0 作品集",
                    size: NSSize(width: 980, height: 680)
                )
                panel.onOpenOutput = { [weak self] path in self?.openHubOutput(pathOrUrl: path) }
                panel.onSetTheme = { [weak self] mode in self?.applyAppTheme(mode) }
                panel.onVisibilityChanged = { [weak self] _ in self?.refreshSurfacePanelActivationPolicy() }
                outputsPanel = panel
            }
            outputsPanel?.present(url: url, near: currentOrbScreenRect)
        case "browser":
            openHubBrowserWindow(activate: true)
        default:
            break
        }
    }

    private func refreshSurfacePanelActivationPolicy() {
        let anyWindow = windowManager.allWindows.contains(where: \.isPresented)
        let anyPanel = isAnySurfacePanelVisible()
        let desired: NSApplication.ActivationPolicy = (anyWindow || anyPanel) ? .regular : .accessory
        if NSApp.activationPolicy() != desired {
            NSApp.setActivationPolicy(desired)
        }
    }

    private func applyAppTheme(_ mode: String) {
        switch mode {
        case "dark":
            NSApp.appearance = NSAppearance(named: .darkAqua)
        case "light":
            NSApp.appearance = NSAppearance(named: .aqua)
        default:
            NSApp.appearance = nil
        }
    }

    func openHubOutput(pathOrUrl: String) {
        let trimmed = pathOrUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            let taskId = createLocalArtifactTask(title: url.lastPathComponent.isEmpty ? "作品预览" : url.lastPathComponent, instruction: trimmed)
            let w = openWindow(taskId: taskId, role: .artifact, size: CGSize(width: 1024, height: 700))
            w.load(url: url)
            presentWindow(w.fusionId)
            return
        }
        if FileManager.default.fileExists(atPath: trimmed) {
            openSpaceOutput(URL(fileURLWithPath: trimmed))
            return
        }
        guard let client = hubClient else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            guard let previewURL = try? await client.resolvePreviewURL(relPath: trimmed) else { return }
            let title = URL(fileURLWithPath: trimmed).lastPathComponent
            let taskId = self.createLocalArtifactTask(title: title, instruction: trimmed)
            let w = self.openWindow(taskId: taskId, role: .artifact, size: CGSize(width: 1024, height: 700))
            self.hubDeliverableWindowIdsByPath[trimmed] = w.fusionId
            w.load(url: previewURL)
            self.presentWindow(w.fusionId)
        }
    }

    private func createLocalArtifactTask(title: String, instruction: String) -> String {
        let id = "artifact-\(UUID().uuidString)"
        var t = TaskItem(id: id, title: title, instruction: instruction)
        t.status = .done
        t.progress = 1
        hubLocalTaskIds.insert(id)
        state.tasks.append(t)
        return id
    }

    func reportHubStartupError(title: String, detail: String) {
        externalLogger?("hub startup error: \(title) — \(detail)")
        if state.visibilityMode == .standby {
            state.wake(trigger: .menuBar)
        }
        state.upsertAttention(OrbAttentionItem(
            id: "error:hub-startup",
            kind: .error,
            taskId: "hub-startup",
            windowId: nil,
            reason: "\(title)：\(detail)",
            createdAt: AppState.now()
        ))
        state.isAttentionExpanded = true
    }

    func handleSecondaryLaunchActivation() {
        if state.visibilityMode == .standby {
            wakeFromStandby(trigger: .menuBar)
            return
        }
        if let active = windowManager.allWindows.first(where: \.isPresented) {
            NSApp.activate(ignoringOtherApps: true)
            active.makeKeyAndOrderFront(nil)
            return
        }
        beginCapsuleInput()
    }

    func handleHubWakeCommand(focus: Bool, force: Bool, sessionKey: String?, reason: String?) {
        LabLog.record("hub_wake_cmd", ["focus": focus, "force": force, "reason": reason ?? ""])
        if state.visibilityMode == .standby {
            wakeFromStandby(trigger: .explicitVoiceCommand)
        }
        if focus || force {
            if let bid = hubBrowserWindowId, windowManager.window(bid) != nil {
                presentWindow(bid)
            } else if hubClient != nil {
                openHubBrowserWindow(activate: focus)
            } else {
                beginCapsuleInput()
            }
        }
    }
}
