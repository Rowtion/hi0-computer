import AppKit
import Combine
import FusionCore
import IOKit

enum ViewportSize: String, CaseIterable, Codable {
    case small
    case medium
    case large

    var size: CGSize {
        switch self {
        case .small: return CGSize(width: 280, height: 175)
        case .medium: return CGSize(width: 340, height: 212)
        case .large: return CGSize(width: 420, height: 262)
        }
    }

    var displayName: String {
        switch self {
        case .small: return "小 280×175"
        case .medium: return "中 340×212"
        case .large: return "大 420×262"
        }
    }
}

enum ViewportFraming: String, CaseIterable, Codable {
    /// Whole window, letterboxed.
    case fit
    /// Fill the viewport, pan to keep the agent cursor in frame.
    case fillFollow
    /// 1.8× close-up that tracks the agent cursor (legible text at mini scale).
    case zoomFollow

    var displayName: String {
        switch self {
        case .fit: return "完整窗口（留黑边）"
        case .fillFollow: return "铺满 · 跟随指针"
        case .zoomFollow: return "放大 · 跟随指针"
        }
    }

    var zoom: CGFloat {
        switch self {
        case .fit, .fillFollow: return 1
        case .zoomFollow: return 1.8
        }
    }
}

/// User-tunable knobs for the field test. Everything persists so a tester can
/// live with a configuration for a day.
@MainActor
final class AppSettings: ObservableObject {
    private let defaults = UserDefaults.standard
    private var bag: Set<AnyCancellable> = []

    @Published var corner: Corner
    @Published var topRightAvoidance: TopRightAvoidance
    @Published var deliveryPolicy: DeliveryPolicy
    @Published var viewportSize: ViewportSize
    @Published var viewportFraming: ViewportFraming
    @Published var borderStyle: BorderStyle
    @Published var orbPreset: OrbPreset
    @Published var capsuleSurface: CapsuleSurface
    @Published var miniCursorSize: Double
    @Published var nativeCursorSize: Double
    @Published var showCursorTrail: Bool
    @Published var showHotZones: Bool
    @Published var autoCollapseViewportWhenPresented: Bool
    @Published var wakeWord: WakeWordOption
    @Published var autoHideAfterIdleEnabled: Bool
    @Published var autoHideAfterIdleMinutes: Int

    init() {
        let defaults = UserDefaults.standard
        func load<T: RawRepresentable>(_ key: String, _ fallback: T) -> T where T.RawValue == String {
            defaults.string(forKey: key).flatMap(T.init(rawValue:)) ?? fallback
        }
        corner = load("fusion.corner", Corner.bottomRight)
        topRightAvoidance = load("fusion.topRightAvoidance", TopRightAvoidance.dropBelowBanners)
        deliveryPolicy = load("fusion.deliveryPolicy", DeliveryPolicy.smart)
        viewportSize = load("fusion.viewportSize", ViewportSize.medium)
        viewportFraming = load("fusion.viewportFraming", ViewportFraming.fillFollow)
        borderStyle = load("fusion.borderStyle", BorderStyle.physical)
        orbPreset = load("fusion.orbPreset", OrbPreset.ink)
        capsuleSurface = load("fusion.capsuleSurface", CapsuleSurface.obsidian)
        miniCursorSize = defaults.object(forKey: "fusion.miniCursorSize") as? Double ?? 13
        nativeCursorSize = defaults.object(forKey: "fusion.nativeCursorSize") as? Double ?? 20
        showCursorTrail = defaults.object(forKey: "fusion.showCursorTrail") as? Bool ?? true
        showHotZones = false
        autoCollapseViewportWhenPresented = defaults.object(forKey: "fusion.autoCollapseViewport") as? Bool ?? true
        wakeWord = load("fusion.wakeWord", WakeWordOption.hiZero)
        autoHideAfterIdleEnabled = defaults.object(forKey: "fusion.autoHideAfterIdleEnabled") as? Bool ?? false
        let storedMinutes = defaults.object(forKey: "fusion.autoHideAfterIdleMinutes") as? Int ?? 15
        autoHideAfterIdleMinutes = max(1, storedMinutes)

        $corner.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.corner") }.store(in: &bag)
        $topRightAvoidance.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.topRightAvoidance") }.store(in: &bag)
        $deliveryPolicy.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.deliveryPolicy") }.store(in: &bag)
        $viewportSize.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.viewportSize") }.store(in: &bag)
        $viewportFraming.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.viewportFraming") }.store(in: &bag)
        $borderStyle.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.borderStyle") }.store(in: &bag)
        $orbPreset.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.orbPreset") }.store(in: &bag)
        $capsuleSurface.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.capsuleSurface") }.store(in: &bag)
        $miniCursorSize.dropFirst().sink { [defaults] in defaults.set($0, forKey: "fusion.miniCursorSize") }.store(in: &bag)
        $nativeCursorSize.dropFirst().sink { [defaults] in defaults.set($0, forKey: "fusion.nativeCursorSize") }.store(in: &bag)
        $showCursorTrail.dropFirst().sink { [defaults] in defaults.set($0, forKey: "fusion.showCursorTrail") }.store(in: &bag)
        $autoCollapseViewportWhenPresented.dropFirst().sink { [defaults] in defaults.set($0, forKey: "fusion.autoCollapseViewport") }.store(in: &bag)
        $wakeWord.dropFirst().sink { [defaults] in defaults.set($0.rawValue, forKey: "fusion.wakeWord") }.store(in: &bag)
        $autoHideAfterIdleEnabled.dropFirst().sink { [defaults] in defaults.set($0, forKey: "fusion.autoHideAfterIdleEnabled") }.store(in: &bag)
        $autoHideAfterIdleMinutes.dropFirst().sink { [defaults] in defaults.set(max(1, $0), forKey: "fusion.autoHideAfterIdleMinutes") }.store(in: &bag)
    }
}

/// Where the prototype keeps artifacts and the field-test log.
enum FusionPaths {
    static let root: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("Hi0Fusion", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    static let artifacts: URL = {
        let dir = root.appendingPathComponent("artifacts", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    static let labLog = root.appendingPathComponent("lab-log.jsonl")
}

/// Append-only JSONL log of field-test events (corner changes, yields,
/// deliveries) so hand-feel sessions can be compared afterwards.
enum LabLog {
    private static let queue = DispatchQueue(label: "app.hi0.fusion.lablog")

    static func record(_ event: String, _ fields: [String: Any] = [:]) {
        var payload = fields
        payload["event"] = event
        payload["ts"] = ISO8601DateFormatter().string(from: Date())
        guard JSONSerialization.isValidJSONObject(payload),
              var data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
        else { return }
        data.append(0x0A)
        queue.async {
            let url = FusionPaths.labLog
            if !FileManager.default.fileExists(atPath: url.path) {
                FileManager.default.createFile(atPath: url.path, contents: nil)
            }
            guard let handle = try? FileHandle(forWritingTo: url) else { return }
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
        }
    }
}

/// Facts about the host read through public, permission-free channels only.
/// (No screen recording, no accessibility, no input monitoring.)
enum HostSignals {
    /// Seconds since the last HID input on the host, from the IOHIDSystem
    /// registry property. Requires no TCC permission.
    static func secondsSinceLastInput() -> TimeInterval {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
        guard service != 0 else { return .infinity }
        defer { IOObjectRelease(service) }
        guard let prop = IORegistryEntryCreateCFProperty(service, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() else {
            return .infinity
        }
        if let n = prop as? NSNumber {
            return n.doubleValue / 1_000_000_000
        }
        return .infinity
    }

    /// Mission Control hot corners configured in the Dock preferences.
    static func configuredHotCorners() -> Set<Corner> {
        let keys: [(String, Corner)] = [
            ("wvous-tl-corner", .topLeft),
            ("wvous-tr-corner", .topRight),
            ("wvous-bl-corner", .bottomLeft),
            ("wvous-br-corner", .bottomRight),
        ]
        var result: Set<Corner> = []
        for (key, corner) in keys {
            if let value = CFPreferencesCopyAppValue(key as CFString, "com.apple.dock" as CFString) as? Int, value > 1 {
                result.insert(corner)
            }
        }
        return result
    }

    static func stageManagerEnabled() -> Bool {
        (CFPreferencesCopyAppValue("GloballyEnabled" as CFString, "com.apple.WindowManager" as CFString) as? Bool) ?? false
    }

    static func hotZoneEnvironment() -> HotZoneEnvironment {
        HotZoneEnvironment(hotCorners: configuredHotCorners(), stageManagerEnabled: stageManagerEnabled())
    }
}
