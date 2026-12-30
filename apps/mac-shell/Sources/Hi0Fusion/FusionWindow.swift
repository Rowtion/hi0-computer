import AppKit
import FusionCore
import QuartzCore
import SwiftUI
import WebKit

// MARK: - Agent cursor overlay (native scale)

/// Draws the 盐湖指针 + element target highlight + edge-aware action pill
/// over a Hi0 window's web content (matching `AgentPointerOverlay.tsx`). Never takes hits.
@MainActor
final class AgentCursorOverlay: NSView {
    private let highlightLayer = CAShapeLayer()
    private let cursorLayer = CALayer()
    private let fillLayer = CAGradientLayer()
    private let shapeMask = CAShapeLayer()
    private let strokeLayer = CAShapeLayer()
    private let pillBg = CALayer()
    private let labelLayer = CATextLayer()
    private let trailLayer = CAShapeLayer()
    private var follower = CursorFollower(position: CGPointValue(x: 80, y: 80))
    private var trail: [CGPoint] = []
    private var displayLink: CADisplayLink?
    private var lastTimestamp: CFTimeInterval = 0
    private var arrivalWaiters: [CheckedContinuation<Void, Never>] = []
    private var actionSummary: String = ""

    var cursorSize: CGFloat = 20 {
        didSet { rebuildGlyph() }
    }

    var showTrail = true
    /// Called (throttled by the owner) whenever the cursor moves.
    var onMove: ((CGPoint) -> Void)?

    var position: CGPoint { CGPoint(x: follower.position.x, y: follower.position.y) }

    override var isFlipped: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = true

        // Element highlight box (hi0-action-highlight)
        highlightLayer.fillColor = Theme.saltLakeNS.withAlphaComponent(0.11).cgColor
        highlightLayer.strokeColor = Theme.saltLakeNS.withAlphaComponent(0.88).cgColor
        highlightLayer.lineWidth = 1.75
        highlightLayer.opacity = 0
        highlightLayer.shadowColor = Theme.saltLakeNS.cgColor
        highlightLayer.shadowOpacity = 0.35
        highlightLayer.shadowRadius = 8
        highlightLayer.shadowOffset = .zero
        layer?.addSublayer(highlightLayer)

        trailLayer.fillColor = nil
        trailLayer.strokeColor = Theme.saltLakeNS.withAlphaComponent(0.32).cgColor
        trailLayer.lineWidth = 2
        trailLayer.lineCap = .round
        trailLayer.lineJoin = .round
        layer?.addSublayer(trailLayer)

        fillLayer.colors = [Theme.saltLakeNS.cgColor, Theme.saltLakeDeepNS.cgColor]
        fillLayer.startPoint = CGPoint(x: 0, y: 0)
        fillLayer.endPoint = CGPoint(x: 1, y: 1)
        fillLayer.mask = shapeMask
        strokeLayer.fillColor = nil
        strokeLayer.strokeColor = NSColor.white.cgColor
        strokeLayer.lineJoin = .round
        cursorLayer.addSublayer(fillLayer)
        cursorLayer.addSublayer(strokeLayer)
        cursorLayer.shadowColor = NSColor.black.cgColor
        cursorLayer.shadowOpacity = 0.38
        cursorLayer.shadowRadius = 4
        cursorLayer.shadowOffset = CGSize(width: 0, height: -2)

        pillBg.backgroundColor = Theme.saltLakeDeepNS.cgColor
        pillBg.borderColor = NSColor.white.withAlphaComponent(0.28).cgColor
        pillBg.borderWidth = 0.75
        pillBg.cornerRadius = 9.5
        pillBg.shadowColor = NSColor.black.cgColor
        pillBg.shadowOpacity = 0.28
        pillBg.shadowRadius = 6
        pillBg.shadowOffset = CGSize(width: 0, height: -2)

        labelLayer.fontSize = 11
        labelLayer.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        labelLayer.foregroundColor = NSColor.white.cgColor
        labelLayer.alignmentMode = .center
        labelLayer.truncationMode = .end
        labelLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
        pillBg.addSublayer(labelLayer)
        cursorLayer.addSublayer(pillBg)

        layer?.addSublayer(cursorLayer)
        cursorLayer.opacity = 0
        rebuildGlyph()
        updatePillText()
        place()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil, displayLink == nil {
            let link = displayLink(target: self, selector: #selector(tick(_:)))
            link.add(to: .main, forMode: .common)
            displayLink = link
        } else if window == nil {
            displayLink?.invalidate()
            displayLink = nil
        }
    }

    private func rebuildGlyph() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let s = cursorSize
        let path = AgentCursorGeometry.cgPath(size: s, flipped: true)
        fillLayer.frame = CGRect(x: 0, y: 0, width: s, height: s)
        shapeMask.path = path
        strokeLayer.path = path
        strokeLayer.lineWidth = max(1.4, s / 11)
        layoutPill()
        CATransaction.commit()
    }

    func setActionSummary(_ summary: String) {
        let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed != actionSummary else { return }
        actionSummary = trimmed
        updatePillText()
    }

    func setTargetRect(_ rect: CGRect?) {
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.14)
        if let rect, rect.width > 1, rect.height > 1 {
            highlightLayer.path = CGPath(roundedRect: rect.insetBy(dx: -2, dy: -2), cornerWidth: 7, cornerHeight: 7, transform: nil)
            highlightLayer.opacity = 1
        } else {
            highlightLayer.opacity = 0
        }
        CATransaction.commit()
    }

    private func updatePillText() {
        let text = actionSummary.isEmpty ? "Zero" : "Zero · \(actionSummary)"
        let font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        let measured = (text as NSString).size(withAttributes: [.font: font]).width
        let pillW = min(210, max(44, ceil(measured) + 16))
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        labelLayer.string = text
        pillBg.bounds = CGRect(x: 0, y: 0, width: pillW, height: 19)
        labelLayer.frame = CGRect(x: 6, y: 1.5, width: pillW - 12, height: 15)
        layoutPill()
        CATransaction.commit()
    }

    private func layoutPill() {
        let s = cursorSize
        let pillW = pillBg.bounds.width
        let pillH = pillBg.bounds.height
        let flipLeft = bounds.width > 0 && (position.x + s * 0.7 + pillW + 12) > bounds.width
        let flipUp = bounds.height > 0 && (position.y + s * 0.75 + pillH + 12) > bounds.height
        let px = flipLeft ? (-pillW - 4) : (s * 0.68)
        let py = flipUp ? (-pillH - 4) : (s * 0.72)
        pillBg.frame = CGRect(x: px, y: py, width: pillW, height: pillH)
    }

    func setVisible(_ visible: Bool, animated: Bool = true) {
        CATransaction.begin()
        CATransaction.setAnimationDuration(animated ? 0.25 : 0)
        cursorLayer.opacity = visible ? 1 : 0
        trailLayer.opacity = visible ? 1 : 0
        if !visible { highlightLayer.opacity = 0 }
        CATransaction.commit()
    }

    func setYielded(_ yielded: Bool) {
        fillLayer.colors = yielded ? [Theme.amberNS.cgColor, Theme.amberNS.blended(withFraction: 0.4, of: .black)!.cgColor] : [Theme.saltLakeNS.cgColor, Theme.saltLakeDeepNS.cgColor]
        pillBg.backgroundColor = yielded ? Theme.amberNS.blended(withFraction: 0.35, of: .black)!.cgColor : Theme.saltLakeDeepNS.cgColor
        cursorLayer.opacity = yielded ? 0.35 : 1
        if yielded { highlightLayer.opacity = 0 }
    }

    /// Glides to `point` (view coordinates, top-left origin) and returns once settled.
    func move(to point: CGPoint, smoothTime: Double = 0.28) async {
        follower.smoothTime = smoothTime
        follower.target = CGPointValue(x: point.x, y: point.y)
        if follower.isSettled { return }
        await withCheckedContinuation { cont in arrivalWaiters.append(cont) }
    }

    func jump(to point: CGPoint) {
        follower = CursorFollower(position: CGPointValue(x: point.x, y: point.y), smoothTime: follower.smoothTime)
        trail.removeAll()
        place()
    }

    func ripple() {
        let ring = CAShapeLayer()
        let p = position
        ring.path = CGPath(ellipseIn: CGRect(x: -14, y: -14, width: 28, height: 28), transform: nil)
        ring.position = p
        ring.fillColor = Theme.saltLakeNS.withAlphaComponent(0.25).cgColor
        ring.strokeColor = Theme.saltLakeNS.cgColor
        ring.lineWidth = 1.5
        layer?.insertSublayer(ring, below: cursorLayer)
        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.3
        scale.toValue = 1.4
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1
        fade.toValue = 0
        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = 0.45
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)
        ring.opacity = 0
        ring.add(group, forKey: "ripple")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { ring.removeFromSuperlayer() }
    }

    @objc private func tick(_ link: CADisplayLink) {
        let now = link.timestamp
        let dt = lastTimestamp == 0 ? 1.0 / 60.0 : min(1.0 / 20.0, now - lastTimestamp)
        lastTimestamp = now
        guard !follower.isSettled else {
            if !trail.isEmpty {
                trail.removeFirst(min(2, trail.count))
                drawTrail()
            }
            resumeWaiters()
            return
        }
        follower.step(dt: dt)
        trail.append(position)
        if trail.count > 18 { trail.removeFirst(trail.count - 18) }
        place()
        drawTrail()
        onMove?(position)
        if follower.isSettled {
            follower.position = follower.target
            follower.velocity = .zero
            place()
            onMove?(position)
            resumeWaiters()
        }
    }

    private func resumeWaiters() {
        guard !arrivalWaiters.isEmpty else { return }
        let waiters = arrivalWaiters
        arrivalWaiters.removeAll()
        waiters.forEach { $0.resume() }
    }

    private func place() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursorLayer.frame = CGRect(x: position.x, y: position.y, width: cursorSize, height: cursorSize)
        layoutPill()
        CATransaction.commit()
    }

    private func drawTrail() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if showTrail, trail.count > 2 {
            let path = CGMutablePath()
            path.addLines(between: trail)
            trailLayer.path = path
        } else {
            trailLayer.path = nil
        }
        CATransaction.commit()
    }
}

// MARK: - AI activity glow edge

/// Very faint salt-lake flowing edge, shown only while the agent drives the window.
@MainActor
final class GlowBorderView: NSView {
    private let container = CALayer()
    private let rotating = CAGradientLayer()
    private let mask = CAShapeLayer()
    private let innerBand = CAShapeLayer()
    var cornerRadius: CGFloat = 11 {
        didSet { needsLayout = true }
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        rotating.type = .conic
        rotating.startPoint = CGPoint(x: 0.5, y: 0.5)
        rotating.endPoint = CGPoint(x: 0.5, y: 0)
        setTint(Theme.saltLakeNS)
        container.addSublayer(rotating)
        mask.fillColor = nil
        mask.strokeColor = NSColor.black.cgColor
        mask.lineWidth = 1.75
        container.mask = mask
        innerBand.fillColor = nil
        innerBand.lineWidth = 5
        layer?.addSublayer(innerBand)
        layer?.addSublayer(container)
        layer?.opacity = 0
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func setTint(_ color: NSColor) {
        let c = color.cgColor
        let faint = color.withAlphaComponent(0.12).cgColor
        rotating.colors = [c, faint, color.withAlphaComponent(0.62).cgColor, faint, c]
        innerBand.strokeColor = color.withAlphaComponent(0.08).cgColor
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        container.frame = bounds
        let diag = hypot(bounds.width, bounds.height)
        rotating.bounds = CGRect(x: 0, y: 0, width: diag, height: diag)
        rotating.position = CGPoint(x: bounds.midX, y: bounds.midY)
        let path = CGPath(roundedRect: bounds.insetBy(dx: 0.9, dy: 0.9), cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)
        mask.path = path
        innerBand.path = CGPath(roundedRect: bounds.insetBy(dx: 2.8, dy: 2.8), cornerWidth: max(0, cornerRadius - 2), cornerHeight: max(0, cornerRadius - 2), transform: nil)
        CATransaction.commit()
    }

    func setActive(_ active: Bool, tint: NSColor = Theme.saltLakeNS) {
        setTint(tint)
        if active, rotating.animation(forKey: "spin") == nil {
            let spin = CABasicAnimation(keyPath: "transform.rotation.z")
            spin.fromValue = 0
            spin.toValue = -2 * Double.pi
            spin.duration = 6
            spin.repeatCount = .infinity
            rotating.add(spin, forKey: "spin")
        }
        CATransaction.begin()
        CATransaction.setAnimationDuration(active ? 0.35 : 0.8)
        layer?.opacity = active ? 1 : 0
        CATransaction.commit()
        if !active {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [weak self] in
                guard let self, self.layer?.opacity == 0 else { return }
                self.rotating.removeAnimation(forKey: "spin")
            }
        }
    }
}

// MARK: - Title-bar identity badge

@MainActor
final class BadgeModel: ObservableObject {
    enum Activity: Equatable {
        case idle
        case agent
        case yielded
    }

    @Published var activity: Activity = .idle
    @Published var hotReloaded = 0
}

struct TitlebarBadge: View {
    @ObservedObject var model: BadgeModel
    @State private var pulse = false

    var body: some View {
        HStack(spacing: 6) {
            switch model.activity {
            case .agent:
                Circle().fill(Theme.saltLake).frame(width: 6, height: 6)
                    .opacity(pulse ? 1 : 0.35)
                Text("Hi0 操作中").font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
            case .yielded:
                Circle().fill(Theme.amber).frame(width: 6, height: 6)
                Text("你在操作").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.amber)
            case .idle:
                EmptyView()
            }
            HStack(spacing: 3.5) {
                Text("✦").font(.system(size: 9.5, weight: .bold))
                Text("Hi0").font(.system(size: 10.5, weight: .semibold))
            }
            .foregroundStyle(model.activity == .agent ? Color(hex: "#04262A") : Color.primary.opacity(0.85))
            .padding(.horizontal, 7.5)
            .padding(.vertical, 2.5)
            .background(Capsule().fill(model.activity == .agent ? Theme.saltLake : Theme.saltLake.opacity(0.20)))
            .overlay(Capsule().strokeBorder(Theme.saltLake.opacity(model.activity == .agent ? 0.55 : 0.45), lineWidth: 0.75))
            .help("Hi0 隔离窗口：内容运行在隔离车间中，与你的本机应用互不干扰")
        }
        .padding(.trailing, 10)
        .frame(height: 28)
        .onAppear {
            withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulse = true }
        }
    }
}

// MARK: - Yield banner (matches tokens.json dark.handoff)

struct YieldBanner: View {
    var onHandBack: () -> Void

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: "hand.raised.fill")
                .font(.system(size: 14))
                .foregroundStyle(Theme.amber)
            VStack(alignment: .leading, spacing: 1.5) {
                Text("你接管了这个窗口")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(Theme.amberInk)
                Text("Hi0 已自动礼让暂停，随时交还即可继续")
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.amberInk.opacity(0.72))
            }
            Spacer(minLength: 14)
            Button(action: onHandBack) {
                Label("交还给 Hi0", systemImage: "arrow.uturn.forward")
                    .font(.system(size: 11.5, weight: .semibold))
                    .padding(.horizontal, 11)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Theme.amber.opacity(0.22)))
                    .overlay(Capsule().strokeBorder(Theme.amber.opacity(0.55), lineWidth: 1))
                    .foregroundStyle(Theme.amberInk)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .fill(LinearGradient(colors: [Theme.handoffTop, Theme.handoffBottom], startPoint: .top, endPoint: .bottom))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .strokeBorder(Theme.amber.opacity(0.45), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.45), radius: 14, y: 6)
        .shadow(color: Theme.amber.opacity(0.14), radius: 16, y: 0)
        .frame(maxWidth: 460)
    }
}

struct HotReloadToast: View {
    var body: some View {
        Label("Hi0 已热更新", systemImage: "arrow.triangle.2.circlepath")
            .font(.system(size: 11.5, weight: .medium))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(.regularMaterial, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.saltLake.opacity(0.6), lineWidth: 0.75))
    }
}

// MARK: - The window

/// A Hi0 isolated window that lives as a real macOS window: draggable to
/// other displays/Spaces, tile-able, ⌘-Tab / Window-menu visible while
/// presented. While the agent works unseen it is *parked* (transparent,
/// click-through, out of window cycling) so it keeps rendering for the live
/// viewport without ever popping over the user's work.
@MainActor
final class FusionWindow: NSWindow {
    private static let bridgeHandlerNames = [
        "hi0WindowDrag",
        "hi0PickFolder",
        "hi0OpenOutput",
        "hi0SetLocale",
        "hi0SetTheme",
    ]

    let fusionId: String
    let role: FusionWindowRole
    let taskId: String
    let webView: WKWebView
    let cursor: AgentCursorOverlay
    private let glow = GlowBorderView()
    let badge = BadgeModel()
    private var yieldHost: NSHostingView<YieldBanner>?
    private var toastHost: NSHostingView<HotReloadToast>?
    private var loadWaiters: [CheckedContinuation<Void, Never>] = []
    private(set) var isLoaded = false
    private(set) var isPresented = false
    private(set) var currentURL: URL?
    private var trustedHubPort: Int?
    private var watcher: DispatchSourceFileSystemObject?
    private var watchedFile: URL?
    private var webDelegate: FusionWebDelegate?
    var onHandBack: (() -> Void)?
    var onCloseRequested: (() -> Void)?
    var onOpenOutput: ((String) -> Void)?
    var onSetLocale: ((String) -> Void)?
    var onSetTheme: ((String) -> Void)?

    init(id: String, title: String, role: FusionWindowRole, taskId: String, size: CGSize) {
        fusionId = id
        self.role = role
        self.taskId = taskId

        let config = WKWebViewConfiguration()
        // Isolation stand-in: no shared cookies or storage with anything else.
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
        config.userContentController = userContent

        webView = WKWebView(frame: .zero, configuration: config)
        cursor = AgentCursorOverlay(frame: .zero)

        super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        self.title = title
        isReleasedWhenClosed = false
        titlebarAppearsTransparent = true
        tabbingMode = .disallowed
        minSize = NSSize(width: 420, height: 300)
        setFrameAutosaveName("")

        let root = NSView()
        root.wantsLayer = true

        // Our own title-bar backdrop so the glow edge can run around the whole window.
        let titleBackdrop = NSVisualEffectView()
        titleBackdrop.material = .titlebar
        titleBackdrop.blendingMode = .withinWindow
        titleBackdrop.state = .followsWindowActiveState
        titleBackdrop.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(titleBackdrop)

        webView.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(webView)
        cursor.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(cursor)
        glow.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(glow)
        contentView = root

        let guide = contentLayoutGuide as? NSLayoutGuide
        let top = guide?.topAnchor ?? root.topAnchor
        NSLayoutConstraint.activate([
            titleBackdrop.topAnchor.constraint(equalTo: root.topAnchor),
            titleBackdrop.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            titleBackdrop.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            titleBackdrop.bottomAnchor.constraint(equalTo: top),
            webView.topAnchor.constraint(equalTo: top),
            webView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            cursor.topAnchor.constraint(equalTo: webView.topAnchor),
            cursor.leadingAnchor.constraint(equalTo: webView.leadingAnchor),
            cursor.trailingAnchor.constraint(equalTo: webView.trailingAnchor),
            cursor.bottomAnchor.constraint(equalTo: webView.bottomAnchor),
            glow.topAnchor.constraint(equalTo: root.topAnchor),
            glow.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            glow.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            glow.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])

        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .trailing
        let badgeHost = NSHostingView(rootView: TitlebarBadge(model: badge))
        badgeHost.frame = NSRect(x: 0, y: 0, width: 190, height: 28)
        accessory.view = badgeHost
        addTitlebarAccessoryViewController(accessory)

        let delegate = FusionWebDelegate(window: self)
        webDelegate = delegate
        webView.navigationDelegate = delegate
        webView.uiDelegate = delegate
        for name in Self.bridgeHandlerNames {
            userContent.add(delegate, name: name)
        }

        park()
    }

    // MARK: Content

    func load(html: String) {
        isLoaded = false
        currentURL = nil
        trustedHubPort = nil
        watcher?.cancel()
        watcher = nil
        watchedFile = nil
        webView.loadHTMLString(html, baseURL: URL(string: "https://isolated.hi0.local/"))
    }

    func load(url: URL) {
        isLoaded = false
        currentURL = url
        if url.isFileURL {
            trustedHubPort = nil
            webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
            watch(file: url)
        } else {
            watcher?.cancel()
            watcher = nil
            watchedFile = nil
            trustedHubPort = Self.trustedHubPort(for: url)
            webView.load(URLRequest(url: url))
        }
    }

    /// Reloads the window with an optional updated URL (e.g. from `deliverableUpdated` SSE),
    /// bypassing local cache so heavy interactive HTML previews refresh immediately.
    func reload(url: URL? = nil) {
        if let url {
            if url.isFileURL {
                load(url: url)
                return
            }
            isLoaded = false
            currentURL = url
            watcher?.cancel()
            watcher = nil
            watchedFile = nil
            trustedHubPort = Self.trustedHubPort(for: url)
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
            return
        }
        if let watchedFile {
            isLoaded = false
            webView.loadFileURL(watchedFile, allowingReadAccessTo: watchedFile.deletingLastPathComponent())
        } else if let currentURL, !currentURL.isFileURL {
            isLoaded = false
            webView.load(URLRequest(url: currentURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        } else {
            isLoaded = false
            webView.reload()
        }
    }

    func notifyHotReloaded() {
        badge.hotReloaded += 1
        showToast()
    }

    func waitLoaded() async {
        if isLoaded { return }
        await withCheckedContinuation { cont in loadWaiters.append(cont) }
    }

    fileprivate func markLoaded() {
        isLoaded = true
        let waiters = loadWaiters
        loadWaiters.removeAll()
        waiters.forEach { $0.resume() }
    }

    @discardableResult
    func js(_ script: String) async -> Any? {
        await withCheckedContinuation { cont in
            webView.evaluateJavaScript(script) { result, _ in cont.resume(returning: result) }
        }
    }

    /// Bounding rect (web content coordinates) of the first element matching `selector`.
    func rect(of selector: String, scrollIntoView: Bool = true) async -> CGRect? {
        let sel = selector.replacingOccurrences(of: "'", with: "\\'")
        let script = """
        (function(){const el=document.querySelector('\(sel)'); if(!el) return null;
        \(scrollIntoView ? "el.scrollIntoView({block:'nearest',inline:'nearest'});" : "")
        const r=el.getBoundingClientRect(); return [r.x,r.y,r.width,r.height];})()
        """
        guard let arr = await js(script) as? [Double], arr.count == 4 else { return nil }
        return CGRect(x: arr[0], y: arr[1], width: arr[2], height: arr[3])
    }

    // MARK: Native Bridge Trust & Handlers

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
        let rawPath = rawPercentEncodedPath(for: url)
        guard !isUntrustedHubBridgePath(rawPath) else { return nil }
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
                if let onCloseRequested {
                    onCloseRequested()
                } else {
                    performClose(nil)
                }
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
        webView.evaluateJavaScript(script, completionHandler: nil)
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

    // MARK: Hot reload of file-backed artifacts

    private func watch(file: URL) {
        watcher?.cancel()
        watchedFile = file
        let dir = file.deletingLastPathComponent()
        let fd = open(dir.path, O_EVTONLY)
        guard fd >= 0 else { return }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .rename, .extend], queue: .main)
        var pending = false
        source.setEventHandler { [weak self] in
            guard let self, !pending else { return }
            pending = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                pending = false
                self.hotReload()
            }
        }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
        watcher = source
    }

    private func hotReload() {
        guard watchedFile != nil else { return }
        reload(url: nil)
        notifyHotReloaded()
    }

    private func showToast() {
        toastHost?.removeFromSuperview()
        guard let root = contentView else { return }
        let host = NSHostingView(rootView: HotReloadToast())
        host.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(host, positioned: .below, relativeTo: glow)
        NSLayoutConstraint.activate([
            host.centerXAnchor.constraint(equalTo: webView.centerXAnchor),
            host.topAnchor.constraint(equalTo: webView.topAnchor, constant: 10),
        ])
        toastHost = host
        host.alphaValue = 0
        NSAnimationContext.runAnimationGroup { $0.duration = 0.2; host.animator().alphaValue = 1 }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { [weak host] in
            NSAnimationContext.runAnimationGroup({ $0.duration = 0.4; host?.animator().alphaValue = 0 }, completionHandler: { host?.removeFromSuperview() })
        }
    }

    // MARK: Agent activity

    func setAgentActive(_ active: Bool) {
        badge.activity = active ? .agent : (badge.activity == .yielded ? .yielded : .idle)
        glow.setActive(active)
        cursor.setYielded(false)
        cursor.setVisible(active)
    }

    func setYielded(_ yielded: Bool) {
        badge.activity = yielded ? .yielded : .agent
        glow.setActive(!yielded)
        cursor.setYielded(yielded)
        if yielded {
            showYieldBanner()
        } else {
            yieldHost?.removeFromSuperview()
            yieldHost = nil
        }
    }

    private func showYieldBanner() {
        guard yieldHost == nil, let root = contentView else { return }
        let host = NSHostingView(rootView: YieldBanner { [weak self] in self?.onHandBack?() })
        host.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(host, positioned: .below, relativeTo: glow)
        NSLayoutConstraint.activate([
            host.centerXAnchor.constraint(equalTo: webView.centerXAnchor),
            host.bottomAnchor.constraint(equalTo: webView.bottomAnchor, constant: -14),
            host.widthAnchor.constraint(lessThanOrEqualTo: webView.widthAnchor, constant: -28),
        ])
        yieldHost = host
    }

    // MARK: Parking / presenting

    /// Hidden but alive: transparent, click-through, not in ⌘-` / Mission
    /// Control / Window menu. WebKit keeps rendering at full rate (an
    /// ordered-out window would be throttled to ~1 Hz).
    func park() {
        isPresented = false
        ignoresMouseEvents = true
        alphaValue = 0
        collectionBehavior = [.transient, .ignoresCycle]
        isExcludedFromWindowsMenu = true
        orderBack(nil)
    }

    /// Bring onto the user's desktop as a normal, first-class window.
    /// - Parameter activate: steal focus (user-initiated) or not (delivery).
    func present(near anchor: NSRect?, activate: Bool) {
        let wasPresented = isPresented
        isPresented = true
        ignoresMouseEvents = false
        collectionBehavior = [.managed, .participatesInCycle, .fullScreenPrimary]
        isExcludedFromWindowsMenu = false
        if !wasPresented, let screen = NSScreen.screens.first(where: { anchor.map($0.frame.intersects) ?? false }) ?? NSScreen.main {
            let vf = screen.visibleFrame
            var f = frame
            f.origin.x = vf.midX - f.width / 2 + CGFloat.random(in: -40 ... 40)
            f.origin.y = vf.midY - f.height / 2 + CGFloat.random(in: -30 ... 30)
            setFrame(f, display: false)
        }
        if activate {
            NSApp.activate(ignoringOtherApps: true)
            makeKeyAndOrderFront(nil)
        } else {
            orderFrontRegardless()
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = wasPresented ? 0 : 0.22
            animator().alphaValue = 1
        }
    }

    override func close() {
        watcher?.cancel()
        watcher = nil
        let controller = webView.configuration.userContentController
        for name in Self.bridgeHandlerNames {
            controller.removeScriptMessageHandler(forName: name)
        }
        super.close()
    }
}

@MainActor
private final class FusionWebDelegate: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private weak var window: FusionWindow?

    init(window: FusionWindow) {
        self.window = window
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        window?.markLoaded()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        window?.markLoaded()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        window?.markLoaded()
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
        decisionHandler(isLoopback ? .grant : .deny)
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
        guard let window, window.isTrustedHubSurfaceFrame(frame) else {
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

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        window?.handleBridgeMessage(message)
    }
}
