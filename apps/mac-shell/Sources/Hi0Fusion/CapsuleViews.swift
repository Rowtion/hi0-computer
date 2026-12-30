import FusionCore
import SwiftUI
import UniformTypeIdentifiers

/// Callbacks from the capsule UI into the controller.
@MainActor
struct CapsuleActions {
    var tapCapsule: () -> Void
    var tapOrb: () -> Void
    var toggleVoice: () -> Void
    var stopVoice: () -> Void
    var dismissVoiceError: () -> Void
    var submit: (String) -> Void
    var cancelInput: () -> Void
    var beginInput: () -> Void
    var dragChanged: () -> Void
    var dragEnded: () -> Void
    var drop: ([NSItemProvider]) -> Bool
    var expandViewport: () -> Void
    var toggleViewport: () -> Void
    var cycleFraming: () -> Void
    var openChip: (DeliveryChip) -> Void
    var dismissChip: (DeliveryChip) -> Void
    var handBack: () -> Void
    var toggleAttentionExpanded: () -> Void
    var inspectAttentionItem: (OrbAttentionItem) -> Void
    var resolveAttentionItem: (OrbAttentionItem) -> Void
    var enterStandby: () -> Void
    var wakeFromStandby: () -> Void
    var setVoiceListeningMode: (OrbVoiceListeningMode) -> Void
    var setWakeWord: (WakeWordOption) -> Void
    var toggleAutoHideAfterIdle: () -> Void
    var setCorner: (Corner) -> Void
    var setTopRightAvoidance: (TopRightAvoidance) -> Void
    var setOrbPreset: (OrbPreset) -> Void
    var setCapsuleSurface: (CapsuleSurface) -> Void
    var setViewportSize: (ViewportSize) -> Void
    var setViewportFraming: (ViewportFraming) -> Void
    var setBorderStyle: (BorderStyle) -> Void
    var setDeliveryPolicy: (DeliveryPolicy) -> Void
    var toggleAutoCollapseViewport: () -> Void
    var toggleHotZones: () -> Void
    var openContrastBackdrops: () -> Void
    var openWorkshopTerminal: () -> Void
    var runDemo: (String) -> Void
    var quit: () -> Void
    var hitRectsChanged: ([CGRect]) -> Void
}

struct HitRectsKey: PreferenceKey {
    static let defaultValue: [CGRect] = []
    static func reduce(value: inout [CGRect], nextValue: () -> [CGRect]) {
        value.append(contentsOf: nextValue())
    }
}

extension View {
    /// Registers this view's frame as mouse-interactive; everything else in
    /// the capsule canvas is click-through.
    func reportsHitRect() -> some View {
        background(GeometryReader { proxy in
            Color.clear.preference(key: HitRectsKey.self, value: [proxy.frame(in: .named("canvas"))])
        })
    }
}

struct CapsuleCanvas: View {
    @ObservedObject var state: AppState
    @ObservedObject var settings: AppSettings
    @ObservedObject var feed: ViewportFeed
    @ObservedObject var orbBridge: ZeroOrbBridge
    let actions: CapsuleActions
    @Environment(\.colorScheme) private var systemScheme

    private var isDarkSurface: Bool {
        settings.capsuleSurface.resolvedDark(systemIsDark: systemScheme == .dark)
    }

    private var showViewport: Bool {
        guard state.focusedTask != nil, !state.viewportCollapsed, !state.isInputActive else { return false }
        if settings.autoCollapseViewportWhenPresented, state.focusedWindowPresented { return false }
        return feed.windowId != nil
    }

    private var showAttentionList: Bool {
        state.isAttentionExpanded && !state.attentionPendingItems.isEmpty
    }

    private var emergenceAnchor: UnitPoint {
        let corner = settings.corner
        if state.visibilityMode == .centered { return .center }
        switch (corner.isTop, corner.isLeft) {
        case (true, true): return .topLeading
        case (true, false): return .topTrailing
        case (false, true): return .bottomLeading
        case (false, false): return .bottomTrailing
        }
    }

    private var showVoiceWhisper: Bool {
        guard state.mode == .idle, state.attentionPendingItems.isEmpty else { return false }
        return state.voiceErrorMessage != nil
            || state.isVoiceConnecting
            || state.voiceListeningMode == .narrationGuard
            || ((state.isVoiceSessionActive || state.l2State == .speaking) && !state.voiceCaption.isEmpty)
    }

    var body: some View {
        let corner = settings.corner
        let hAlign: HorizontalAlignment = state.visibilityMode == .centered ? .center : (corner.isLeft ? .leading : .trailing)
        let frameAlign: Alignment = state.visibilityMode == .centered
            ? .center
            : (corner.isTop ? (corner.isLeft ? .topLeading : .topTrailing) : (corner.isLeft ? .bottomLeading : .bottomTrailing))
        let chips = Array(state.chips.suffix(2))
        let isStandby = state.visibilityMode == .standby

        VStack(alignment: hAlign, spacing: 10) {
            if corner.isTop {
                bar
                if showVoiceWhisper { voiceWhisper.transition(.opacity.combined(with: .move(edge: .top))) }
                if showAttentionList { attentionList.transition(.opacity.combined(with: .move(edge: .top))) }
                ForEach(chips) { chip in chipView(chip) }
                if showViewport { viewport.transition(.opacity.combined(with: .scale(scale: 0.96, anchor: corner.isLeft ? .topLeading : .topTrailing))) }
            } else {
                if showViewport { viewport.transition(.opacity.combined(with: .scale(scale: 0.96, anchor: corner.isLeft ? .bottomLeading : .bottomTrailing))) }
                ForEach(chips.reversed()) { chip in chipView(chip) }
                if showAttentionList { attentionList.transition(.opacity.combined(with: .move(edge: .bottom))) }
                if showVoiceWhisper { voiceWhisper.transition(.opacity.combined(with: .move(edge: .bottom))) }
                bar
            }
        }
        .scaleEffect(isStandby ? 0.74 : 1.0, anchor: emergenceAnchor)
        .opacity(isStandby ? 0 : 1)
        .animation(.spring(response: 0.42, dampingFraction: 0.76), value: isStandby)
        .animation(.spring(response: 0.32, dampingFraction: 0.86), value: showVoiceWhisper)
        .animation(.spring(response: 0.40, dampingFraction: 0.84), value: showViewport)
        .animation(.spring(response: 0.34, dampingFraction: 0.84), value: showAttentionList)
        .animation(.spring(response: 0.40, dampingFraction: 0.84), value: state.chips)
        .padding(Theme.canvasPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: frameAlign)
        .coordinateSpace(name: "canvas")
        .onPreferenceChange(HitRectsKey.self) { rects in
            MainActor.assumeIsolated { actions.hitRectsChanged(rects) }
        }
    }

    private var voiceWhisper: some View {
        VoiceWhisperPill(state: state, settings: settings, isDark: isDarkSurface, actions: actions)
            .reportsHitRect()
    }

    private var bar: some View {
        CapsuleBar(state: state, settings: settings, orbBridge: orbBridge, isDark: isDarkSurface, actions: actions)
            .reportsHitRect()
    }

    private var viewport: some View {
        LiveViewport(feed: feed, settings: settings, isDark: isDarkSurface, actions: actions)
            .reportsHitRect()
    }

    private var attentionList: some View {
        AttentionPendingListView(
            items: state.attentionPendingItems,
            style: settings.borderStyle,
            isDark: isDarkSurface,
            actions: actions
        )
        .reportsHitRect()
    }

    private func chipView(_ chip: DeliveryChip) -> some View {
        DeliveryChipView(chip: chip, style: settings.borderStyle, isDark: isDarkSurface, actions: actions)
            .reportsHitRect()
            .transition(.opacity.combined(with: .move(edge: settings.corner.isTop ? .top : .bottom)))
    }
}

// MARK: - Capsule bar (3-Layer ZeroSpiritOrb + Hi0 Dynamic Island)

struct CapsuleBar: View {
    @ObservedObject var state: AppState
    @ObservedObject var settings: AppSettings
    @ObservedObject var orbBridge: ZeroOrbBridge
    var isDark: Bool
    let actions: CapsuleActions
    @FocusState private var inputFocused: Bool

    private var isYielded: Bool {
        state.l3Override == .needsYou || (state.mode == .working && state.focusedTask?.status == .yielded)
    }

    private var isErrorOverride: Bool {
        state.l3Override == .error
    }

    private var effectiveL2State: OrbL2State {
        if state.l2State == .narrationGuard {
            return .narrationGuard
        }
        switch state.mode {
        case .input, .dropTarget:
            return .listening
        case .idle, .working:
            return state.l2State
        }
    }

    private var primaryInk: Color {
        if isYielded { return Theme.amberInk }
        if isErrorOverride { return Theme.errorRedInk }
        return isDark ? Theme.obsidianInk : Theme.cloudInk
    }

    private var secondaryInk: Color {
        if isYielded { return Theme.amber.opacity(0.84) }
        if isErrorOverride { return Theme.errorRed.opacity(0.88) }
        return isDark ? Theme.obsidianSecondary : Theme.cloudSecondary
    }

    private var shellGradient: LinearGradient {
        if isYielded {
            return LinearGradient(colors: [Theme.handoffTop, Theme.handoffBottom], startPoint: .top, endPoint: .bottom)
        }
        if isErrorOverride {
            return LinearGradient(colors: [Color(hex: "#1C1012"), Color(hex: "#0D090A")], startPoint: .top, endPoint: .bottom)
        }
        return isDark
            ? LinearGradient(colors: [Theme.obsidianTop, Theme.obsidianBottom], startPoint: .top, endPoint: .bottom)
            : LinearGradient(colors: [Theme.cloudTop, Theme.cloudBottom], startPoint: .top, endPoint: .bottom)
    }

    private var accentRim: Color? {
        if isYielded { return Theme.amber.opacity(0.48) }
        if isErrorOverride { return Theme.errorRed.opacity(0.55) }
        if state.mode == .dropTarget { return Theme.saltLake.opacity(0.75) }
        if state.mode == .input { return Theme.accentBright.opacity(0.48) }
        if effectiveL2State == .narrationGuard { return Theme.saltLake.opacity(0.32) }
        return nil
    }

    /// Pure floating ZeroSpiritOrb mode: NO tray, NO hover pop-open banner!
    /// Only expands into an inline pill when actively typing, dropping files,
    /// running background tasks, or displaying L3 attention alerts.
    private var isPureFloatingOrb: Bool {
        state.mode == .idle && state.attentionPendingItems.isEmpty
    }

    private var orbView: some View {
        ZStack {
            ZeroSpiritOrbView(
                l1Tasks: state.l1Tasks,
                l2State: effectiveL2State,
                l3Override: state.l3Override,
                preset: settings.orbPreset,
                isDark: isDark,
                hovered: state.isHovering,
                voiceLevel: state.voiceLevel,
                size: isPureFloatingOrb ? Theme.orbSize : 42,
                bridge: orbBridge
            )
            if state.mode == .idle, !state.chips.isEmpty, state.l3Override == .none {
                Circle()
                    .fill(Theme.doneGreen)
                    .frame(width: 10, height: 10)
                    .overlay(Circle().stroke(isDark ? Theme.obsidianBottom : Theme.cloudTop, lineWidth: 1.5))
                    .offset(x: 20, y: -20)
            }
        }
        .frame(width: isPureFloatingOrb ? Theme.orbSize : 42, height: isPureFloatingOrb ? Theme.orbSize : 42)
        .scaleEffect(isPureFloatingOrb && state.isHovering ? 1.06 : 1.0)
        .shadow(
            color: isPureFloatingOrb ? Color.black.opacity(isDark ? 0.34 : 0.22) : .clear,
            radius: isPureFloatingOrb ? 11 : 0,
            x: 0,
            y: isPureFloatingOrb ? 4 : 0
        )
        .contentShape(Circle())
        .onTapGesture { actions.tapOrb() }
        .animation(.spring(response: 0.28, dampingFraction: 0.72), value: state.isHovering)
    }

    var body: some View {
        Group {
            if isPureFloatingOrb {
                orbView
                    .gesture(DragGesture(minimumDistance: 4, coordinateSpace: .global)
                        .onChanged { _ in actions.dragChanged() }
                        .onEnded { _ in actions.dragEnded() })
                    .onDrop(of: [.fileURL, .url, .plainText], isTargeted: $state.isDropHovering) { providers in
                        actions.drop(providers)
                    }
            } else {
                HStack(spacing: 10) {
                    orbView
                    content
                }
                .padding(.leading, 4)
                .padding(.trailing, 14)
                .frame(height: 50)
                .background(
                    ZStack {
                        shellGradient
                        if isDark, !isYielded, !isErrorOverride {
                            RadialGradient(
                                colors: [Theme.obsidianRim.opacity(0.08), .clear],
                                center: UnitPoint(x: 0.5, y: -0.2),
                                startRadius: 2,
                                endRadius: 90
                            )
                        }
                        if isYielded {
                            RadialGradient(
                                colors: [Theme.amber.opacity(0.16), .clear],
                                center: UnitPoint(x: 0.5, y: -0.2),
                                startRadius: 2,
                                endRadius: 110
                            )
                        }
                        if isErrorOverride {
                            RadialGradient(
                                colors: [Theme.errorRed.opacity(0.16), .clear],
                                center: UnitPoint(x: 0.5, y: -0.2),
                                startRadius: 2,
                                endRadius: 110
                            )
                        }
                    }
                )
                .overlay {
                    if state.mode == .dropTarget {
                        RoundedRectangle(cornerRadius: 25, style: .continuous)
                            .strokeBorder(Theme.saltLake.opacity(state.isDropHovering ? 1 : 0.65), style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                            .padding(2)
                    }
                }
                .physicalBorder(cornerRadius: 25, style: settings.borderStyle, isDark: isDark || isYielded || isErrorOverride, accentRim: accentRim)
                .foregroundStyle(primaryInk)
                .environment(\.colorScheme, (isDark || isYielded || isErrorOverride) ? .dark : .light)
                .contentShape(Rectangle())
                .onTapGesture { actions.tapCapsule() }
                .gesture(DragGesture(minimumDistance: 4, coordinateSpace: .global)
                    .onChanged { _ in actions.dragChanged() }
                    .onEnded { _ in actions.dragEnded() })
                .onDrop(of: [.fileURL, .url, .plainText], isTargeted: $state.isDropHovering) { providers in
                    actions.drop(providers)
                }
            }
        }
        .animation(.spring(response: 0.34, dampingFraction: 0.84), value: isPureFloatingOrb)
        .animation(.spring(response: 0.34, dampingFraction: 0.84), value: state.mode)
        .animation(.easeOut(duration: 0.2), value: isYielded)
        .animation(.easeOut(duration: 0.2), value: isErrorOverride)
    }

    @ViewBuilder
    private var content: some View {
        switch state.mode {
        case .idle:
            if !state.attentionPendingItems.isEmpty {
                attentionPill(primary: state.orbSnapshot.primaryAttentionItem ?? state.attentionPendingItems[0])
            }
        case .input:
            HStack(spacing: 8) {
                TextField("", text: $state.inputText, prompt: Text("让 Hi0 去做…（↩︎ 发送，esc 取消）").foregroundStyle(secondaryInk.opacity(0.8)))
                    .textFieldStyle(.plain)
                    .font(.system(size: 13.5))
                    .frame(width: 260)
                    .focused($inputFocused)
                    .onSubmit { actions.submit(state.inputText) }
                    .onExitCommand { actions.cancelInput() }
                    .onAppear { DispatchQueue.main.async { inputFocused = true } }
                Button {
                    actions.cancelInput()
                    actions.toggleVoice()
                } label: {
                    Image(systemName: state.isVoiceSessionActive ? "mic.fill" : "mic")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(state.isVoiceSessionActive ? Theme.saltLake : secondaryInk)
                        .padding(5)
                        .background(Circle().fill(state.isVoiceSessionActive ? Theme.saltLake.opacity(0.18) : Color.clear))
                }
                .buttonStyle(.plain)
                .help(state.isVoiceSessionActive ? "结束语音对话" : "切换为语音对话 (⌃⌥Space)")
            }
        case .dropTarget:
            VStack(alignment: .leading, spacing: 1) {
                Text(state.isDropHovering ? "松手，交给 Hi0" : "拖到这里交给 Hi0").font(.system(size: 13, weight: .semibold))
                Text("网址 / 文件 → 隔离车间接手处理").font(.system(size: 11)).foregroundStyle(secondaryInk)
            }
            .frame(width: 224, alignment: .leading)
        case .working:
            if let task = state.focusedTask {
                WorkingIsland(
                    task: task,
                    l1Tasks: state.l1Tasks,
                    attentionCount: state.attentionPendingItems.count,
                    primaryAttention: state.orbSnapshot.primaryAttentionItem,
                    l3Override: state.l3Override,
                    extraCount: max(0, state.activeTasks.count - 1),
                    hovering: state.isHovering,
                    isDark: isDark || isYielded || isErrorOverride,
                    secondaryInk: secondaryInk,
                    actions: actions
                )
            }
        }
    }

    private var l1SlotDots: some View {
        HStack(spacing: 3) {
            ForEach(state.l1Tasks) { entry in
                Circle()
                    .fill(Theme.slotColor(entry.slot))
                    .frame(width: 6, height: 6)
            }
        }
    }

    @ViewBuilder
    private func attentionPill(primary: OrbAttentionItem) -> some View {
        let isNeeds = primary.kind == .needsYou
        let tint = isNeeds ? Theme.amber : Theme.errorRed
        let ink = isNeeds ? Theme.amberInk : Theme.errorRedInk
        let count = state.attentionPendingItems.count

        HStack(spacing: 8) {
            Button(action: actions.toggleAttentionExpanded) {
                HStack(spacing: 6) {
                    Circle().fill(tint).frame(width: 6, height: 6)
                    Text(isNeeds ? "需要你" : "异常")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(tint)
                    Text(primary.reason)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(ink)
                        .lineLimit(1)
                        .frame(maxWidth: 190, alignment: .leading)
                    if count > 1 {
                        Text("\(count)")
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tint.opacity(0.22)))
                            .foregroundStyle(ink)
                    }
                    Image(systemName: state.isAttentionExpanded ? "chevron.down" : "chevron.up")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(tint.opacity(0.9))
                }
            }
            .buttonStyle(.plain)

            Button {
                actions.resolveAttentionItem(primary)
            } label: {
                Text(isNeeds ? "交还" : "知晓")
                    .font(.system(size: 11, weight: .semibold))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3.5)
                    .background(Capsule().fill(tint.opacity(0.22)))
                    .overlay(Capsule().strokeBorder(tint.opacity(0.55), lineWidth: 1))
                    .foregroundStyle(ink)
            }
            .buttonStyle(.plain)
        }
        .fixedSize()
    }
}

/// Detached whisper subtitle / voice-status pill floating gently next to the pure orb
/// ONLY when Zero is connecting, speaking subtitles, in narration_guard, or reporting an error.
private struct VoiceWhisperPill: View {
    @ObservedObject var state: AppState
    @ObservedObject var settings: AppSettings
    var isDark: Bool
    let actions: CapsuleActions

    private var primaryInk: Color { isDark ? Theme.obsidianInk : Theme.cloudInk }
    private var secondaryInk: Color { isDark ? Theme.obsidianSecondary : Theme.cloudSecondary }

    var body: some View {
        HStack(spacing: 8) {
            if let err = state.voiceErrorMessage {
                Circle().fill(Theme.errorRed).frame(width: 6, height: 6)
                Text(err)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(2)
                    .frame(maxWidth: 240, alignment: .leading)
                Button { actions.toggleVoice() } label: {
                    Text("重试")
                        .font(.system(size: 11, weight: .semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Theme.saltLake.opacity(0.2)))
                }
                .buttonStyle(.plain)
                Button { actions.dismissVoiceError() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(secondaryInk)
                }
                .buttonStyle(.plain)
            } else if state.voiceListeningMode == .narrationGuard {
                Circle().fill(Theme.saltLake).frame(width: 6, height: 6)
                Text(state.voiceCaption.isEmpty ? "旁白免打扰" : state.voiceCaption)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(2)
                    .frame(maxWidth: 240, alignment: .leading)
                Button { actions.setVoiceListeningMode(.normal) } label: {
                    Text("恢复")
                        .font(.system(size: 11, weight: .semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Theme.saltLake.opacity(0.2)))
                }
                .buttonStyle(.plain)
            } else if state.isVoiceConnecting {
                Circle().fill(Theme.saltLake).frame(width: 6, height: 6)
                Text("连接语音中…")
                    .font(.system(size: 12, weight: .medium))
                Button { actions.stopVoice() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(secondaryInk)
                }
                .buttonStyle(.plain)
            } else if !state.voiceCaption.isEmpty {
                Circle()
                    .fill(state.l2State == .speaking ? Theme.accentBright : Theme.saltLake)
                    .frame(width: 6, height: 6)
                Text(state.voiceCaption)
                    .font(.system(size: 12.5, weight: .medium))
                    .lineLimit(2)
                    .frame(maxWidth: 280, alignment: .leading)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: isDark ? [Theme.obsidianTop.opacity(0.94), Theme.obsidianBottom.opacity(0.96)] : [Theme.cloudTop.opacity(0.96), Theme.cloudBottom.opacity(0.96)],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
        )
        .physicalBorder(cornerRadius: 14, style: settings.borderStyle, isDark: isDark)
        .foregroundStyle(primaryInk)
        .environment(\.colorScheme, isDark ? .dark : .light)
        .fixedSize()
    }
}

struct WorkingIsland: View {
    let task: TaskItem
    let l1Tasks: [OrbL1Task]
    let attentionCount: Int
    let primaryAttention: OrbAttentionItem?
    let l3Override: OrbL3Override
    let extraCount: Int
    let hovering: Bool
    let isDark: Bool
    let secondaryInk: Color
    let actions: CapsuleActions

    private var captionText: String {
        switch l3Override {
        case .needsYou:
            if task.status == .yielded {
                return "你在操作 · 交还后继续"
            }
            if let reason = primaryAttention?.reason, !reason.isEmpty {
                return reason
            }
            return "需要你的确认或接管"
        case .error:
            if let reason = primaryAttention?.reason, !reason.isEmpty {
                return reason
            }
            return "任务执行异常，请查看提醒"
        case .none:
            return task.status == .yielded ? "你在操作 · 交还后继续" : task.caption
        }
    }

    private var statusBadgeText: String {
        switch l3Override {
        case .needsYou:
            return task.status == .yielded ? "已礼让" : "需接管"
        case .error:
            return "异常"
        case .none:
            return task.status == .yielded ? "已礼让" : "\(Int(task.progress * 100))%"
        }
    }

    private var statusBadgeColor: Color {
        switch l3Override {
        case .needsYou: return Theme.amber
        case .error: return Theme.errorRed
        case .none: return task.status == .yielded ? Theme.amber : secondaryInk
        }
    }

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    if let matchedSlot = l1Tasks.first(where: { $0.id == task.id })?.slot {
                        Circle()
                            .fill(Theme.slotColor(matchedSlot))
                            .frame(width: 6, height: 6)
                    }
                    Text(task.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .tracking(-0.1)
                        .lineLimit(1)
                    if extraCount > 0 {
                        Text("+\(extraCount)")
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .padding(.horizontal, 5).padding(.vertical, 1)
                            .background(Capsule().fill(isDark ? Color.white.opacity(0.12) : Color.black.opacity(0.08)))
                    }
                    Spacer(minLength: 4)
                    Text(statusBadgeText)
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(statusBadgeColor)
                }

                // Single-line masked subtitle (clean crossfade, zero overlapping text)
                Text(captionText)
                    .font(.system(size: 11.5))
                    .foregroundStyle(secondaryInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, minHeight: 15, maxHeight: 15, alignment: .leading)
                    .id(captionText)
                    .transition(.opacity)
                    .animation(.easeOut(duration: 0.16), value: captionText)

                PulseBar(progress: task.progress, paused: task.status == .yielded, isDark: isDark)
                    .frame(height: 2.5)
            }
            .frame(width: task.status == .yielded ? 186 : 236)

            if attentionCount > 0 {
                let badgeColor = l3Override == .error ? Theme.errorRed : Theme.amber
                Button(action: actions.toggleAttentionExpanded) {
                    Text("\(attentionCount)")
                        .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                        .frame(width: 22, height: 22)
                        .background(Circle().fill(badgeColor.opacity(0.22)))
                        .overlay(Circle().strokeBorder(badgeColor.opacity(0.65), lineWidth: 1))
                        .foregroundStyle(badgeColor)
                }
                .buttonStyle(.plain)
                .help("展开待处理提醒列表")
            }

            if task.status == .yielded {
                Button(action: actions.handBack) {
                    Text("交还")
                        .font(.system(size: 11.5, weight: .semibold))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Theme.amber.opacity(0.20)))
                        .overlay(Capsule().strokeBorder(Theme.amber.opacity(0.55), lineWidth: 1))
                        .foregroundStyle(Theme.amberInk)
                }
                .buttonStyle(.plain)
                .help("交还控制权给 Hi0")
            } else if hovering {
                HStack(spacing: 4) {
                    IslandButton(symbol: "rectangle.inset.bottomright.filled", help: "展开 / 收起实时活跃窗", isDark: isDark, action: actions.toggleViewport)
                    IslandButton(symbol: "plus", help: "下达新任务", isDark: isDark, action: actions.beginInput)
                }
                .transition(.opacity)
            }
        }
    }
}

// MARK: - Expanded L3 Attention Pending Items List

struct AttentionPendingListView: View {
    let items: [OrbAttentionItem]
    let style: BorderStyle
    var isDark: Bool
    let actions: CapsuleActions

    private var orderedItems: [OrbAttentionItem] {
        // Strictly sort needs_you (#FBBF24) above error (#F06A6A).
        items.sorted { lhs, rhs in
            if lhs.kind != rhs.kind {
                return lhs.kind == .needsYou
            }
            return lhs.createdAt < rhs.createdAt
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text("待处理提醒")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isDark ? Theme.obsidianSecondary : Theme.cloudSecondary)
                Spacer()
                Text("\(items.count) 项")
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(isDark ? Theme.obsidianSecondary : Theme.cloudSecondary)
            }
            .padding(.horizontal, 2)

            ForEach(orderedItems) { item in
                let isNeeds = item.kind == .needsYou
                let tint = isNeeds ? Theme.amber : Theme.errorRed
                let ink = isNeeds ? Theme.amberInk : Theme.errorRedInk

                HStack(spacing: 8) {
                    Image(systemName: isNeeds ? "hand.raised.fill" : "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(tint)

                    VStack(alignment: .leading, spacing: 1) {
                        Text(isNeeds ? "需要你的操作" : "任务异常")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(tint)
                        Text(item.reason)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(isDark ? Theme.obsidianInk : Theme.cloudInk)
                            .lineLimit(2)
                    }

                    Spacer(minLength: 6)

                    if item.windowId != nil {
                        Button("查看") { actions.inspectAttentionItem(item) }
                            .buttonStyle(.plain)
                            .font(.system(size: 11, weight: .semibold))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3.5)
                            .background(Capsule().fill(isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.08)))
                    }

                    Button(isNeeds ? "交还" : "清除") { actions.resolveAttentionItem(item) }
                        .buttonStyle(.plain)
                        .font(.system(size: 11, weight: .semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 3.5)
                        .background(Capsule().fill(tint.opacity(0.22)))
                        .overlay(Capsule().strokeBorder(tint.opacity(0.55), lineWidth: 1))
                        .foregroundStyle(isDark ? ink : tint)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(tint.opacity(isDark ? 0.10 : 0.08))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(tint.opacity(0.32), lineWidth: 0.75)
                )
            }
        }
        .padding(10)
        .frame(width: 340)
        .background(
            isDark
                ? LinearGradient(colors: [Theme.obsidianTop, Theme.obsidianBottom], startPoint: .top, endPoint: .bottom)
                : LinearGradient(colors: [Theme.cloudTop, Theme.cloudBottom], startPoint: .top, endPoint: .bottom)
        )
        .physicalBorder(cornerRadius: 14, style: style, isDark: isDark)
        .environment(\.colorScheme, isDark ? .dark : .light)
    }
}

struct IslandButton: View {
    let symbol: String
    let help: String
    var isDark: Bool = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 10.5, weight: .semibold))
                .frame(width: 22, height: 22)
                .background(Circle().fill(isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.07)))
        }
        .buttonStyle(.plain)
        .help(help)
    }
}

/// Progress pulse using Hi0's Switch-2 iridescent accent (`tokens.json`) while active.
struct PulseBar: View {
    var progress: Double
    var paused: Bool
    var isDark: Bool = true
    @State private var phase: CGFloat = -0.35

    var body: some View {
        GeometryReader { geo in
            let filledWidth = max(6, geo.size.width * progress)
            ZStack(alignment: .leading) {
                Capsule().fill(isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.08))
                Capsule()
                    .fill(
                        paused
                            ? LinearGradient(colors: [Theme.amber, Theme.amber], startPoint: .leading, endPoint: .trailing)
                            : LinearGradient(colors: [Theme.accentBright, Theme.saltLake, Theme.saltLakeBright], startPoint: .leading, endPoint: .trailing)
                    )
                    .frame(width: filledWidth)
                    .animation(.easeOut(duration: 0.45), value: progress)
                if !paused {
                    Capsule()
                        .fill(LinearGradient(colors: [.clear, .white.opacity(0.82), .clear], startPoint: .leading, endPoint: .trailing))
                        .frame(width: geo.size.width * 0.24)
                        .offset(x: geo.size.width * phase)
                        .mask(Capsule().frame(width: filledWidth).frame(maxWidth: .infinity, alignment: .leading))
                }
            }
        }
        .onAppear {
            withAnimation(.linear(duration: 1.7).repeatForever(autoreverses: false)) { phase = 1.05 }
        }
    }
}

// MARK: - Delivery chip

struct DeliveryChipView: View {
    let chip: DeliveryChip
    let style: BorderStyle
    var isDark: Bool = true
    let actions: CapsuleActions

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(Theme.doneGreen)
                .frame(width: 7, height: 7)
                .shadow(color: Theme.doneGreen.opacity(0.55), radius: 4)
            Text(chip.title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(isDark ? Theme.obsidianInk : Theme.cloudInk)
                .lineLimit(1)
            Text("已就绪")
                .font(.system(size: 11))
                .foregroundStyle(isDark ? Theme.obsidianSecondary : Theme.cloudSecondary)
            Button("打开") { actions.openChip(chip) }
                .buttonStyle(.plain)
                .font(.system(size: 11.5, weight: .semibold))
                .padding(.horizontal, 10).padding(.vertical, 3.5)
                .background(Capsule().fill(Theme.accent))
                .foregroundStyle(.white)
            Button { actions.dismissChip(chip) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(isDark ? Theme.obsidianSecondary : Theme.cloudSecondary)
                    .frame(width: 18, height: 18)
            }
            .buttonStyle(.plain)
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .frame(height: 34)
        .background(
            isDark
                ? LinearGradient(colors: [Theme.obsidianTop, Theme.obsidianBottom], startPoint: .top, endPoint: .bottom)
                : LinearGradient(colors: [Theme.cloudTop, Theme.cloudBottom], startPoint: .top, endPoint: .bottom)
        )
        .physicalBorder(cornerRadius: 17, style: style, isDark: isDark)
        .environment(\.colorScheme, isDark ? .dark : .light)
    }
}

// MARK: - Live viewport (实时活跃窗 — clean non-overlapping header + target highlight + Hi0 cursor)

struct LiveViewport: View {
    @ObservedObject var feed: ViewportFeed
    @ObservedObject var settings: AppSettings
    var isDark: Bool = true
    let actions: CapsuleActions
    @State private var hovering = false
    @State private var rippleAt: CGPoint?
    @State private var rippleOn = false
    @State private var liveBlink = false

    private let headerHeight: CGFloat = 26

    var body: some View {
        let size = settings.viewportSize.size
        let contentHeight = max(100, size.height - headerHeight)

        VStack(spacing: 0) {
            // Dedicated matte header strip — never covers webpage headings
            HStack(spacing: 6) {
                Circle()
                    .fill(feed.yielded ? Theme.amber : Theme.saltLake)
                    .frame(width: 6, height: 6)
                    .opacity(feed.yielded ? 1 : (liveBlink ? 1 : 0.45))
                Text(feed.yielded ? "你在操作" : "实况")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(feed.yielded ? Theme.amber : Theme.saltLake)
                Text(feed.windowTitle)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(isDark ? Theme.obsidianInk.opacity(0.9) : Theme.cloudInk.opacity(0.9))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if hovering {
                    HStack(spacing: 3) {
                        IslandButton(symbol: framingIcon, help: "切换取景：\(settings.viewportFraming.displayName)", isDark: isDark, action: actions.cycleFraming)
                        IslandButton(symbol: "arrow.up.left.and.arrow.down.right", help: "展开为原生窗", isDark: isDark, action: actions.expandViewport)
                        IslandButton(symbol: "chevron.compact.down", help: "收起到胶囊", isDark: isDark, action: actions.toggleViewport)
                    }
                    .transition(.opacity)
                }
            }
            .padding(.horizontal, 9)
            .frame(height: headerHeight)
            .background(isDark ? Theme.obsidianTop : Theme.cloudTop)
            .overlay(alignment: .bottom) {
                Rectangle().fill(isDark ? Color.white.opacity(0.08) : Color.black.opacity(0.08)).frame(height: 0.5)
            }

            // Live frame + element target box + agent cursor
            ZStack {
                Color(hex: "#080B10")
                GeometryReader { geo in
                    let framing = settings.viewportFraming
                    let fit = FramingMath.imageRect(imageSize: feed.image?.size ?? geo.size, box: geo.size, fill: framing != .fit, zoom: framing.zoom, focus: feed.cursor)
                    ZStack(alignment: .topLeading) {
                        if let img = feed.image {
                            Image(nsImage: img)
                                .resizable()
                                .interpolation(.high)
                                .frame(width: fit.width, height: fit.height)
                                .offset(x: fit.minX, y: fit.minY)
                        } else {
                            VStack(spacing: 6) {
                                ProgressView().controlSize(.small)
                                Text("连接隔离车间…").font(.system(size: 11)).foregroundStyle(Theme.obsidianSecondary)
                            }
                            .frame(width: geo.size.width, height: geo.size.height)
                        }

                        // Target element highlight (matches AgentPointerOverlay's hi0-action-highlight)
                        if let tr = feed.targetRect, !feed.yielded {
                            let box = CGRect(
                                x: fit.minX + tr.minX * fit.width,
                                y: fit.minY + tr.minY * fit.height,
                                width: max(8, tr.width * fit.width),
                                height: max(8, tr.height * fit.height)
                            )
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(Theme.saltLake.opacity(0.14))
                                .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(Theme.saltLake.opacity(0.9), lineWidth: 1.25))
                                .frame(width: box.width, height: box.height)
                                .offset(x: box.minX, y: box.minY)
                                .animation(.easeOut(duration: 0.14), value: tr)
                        }

                        if settings.showCursorTrail, feed.trail.count > 2 {
                            Path { p in
                                p.addLines(feed.trail.map { map($0, fit) })
                            }
                            .stroke(Theme.saltLake.opacity(0.45), style: StrokeStyle(lineWidth: 1.4, lineCap: .round, lineJoin: .round))
                        }

                        if let c = feed.cursor {
                            let pt = map(c, fit)
                            if let r = rippleAt {
                                Circle()
                                    .stroke(Theme.saltLake, lineWidth: 1.3)
                                    .background(Circle().fill(Theme.saltLake.opacity(0.22)))
                                    .frame(width: 20, height: 20)
                                    .scaleEffect(rippleOn ? 1.6 : 0.3)
                                    .opacity(rippleOn ? 0 : 1)
                                    .position(map(r, fit))
                            }
                            AgentCursorGlyph(size: CGFloat(settings.miniCursorSize), tint: feed.yielded ? Theme.amber : Theme.saltLake)
                                .offset(x: pt.x, y: pt.y)
                                .opacity(feed.yielded ? 0.38 : 1)
                        }
                    }
                    .animation(.easeOut(duration: 0.32), value: fit)
                }
                .clipped()

                // Subtle expand hint on hover
                if hovering {
                    VStack {
                        Spacer()
                        HStack {
                            Spacer()
                            Label("点按展开原生窗", systemImage: "arrow.up.left.and.arrow.down.right")
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(Color.black.opacity(0.72)))
                                .overlay(Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 0.5))
                                .padding(8)
                        }
                    }
                    .transition(.opacity)
                }
            }
            .frame(width: size.width, height: contentHeight)
        }
        .frame(width: size.width, height: size.height)
        .physicalBorder(cornerRadius: 14, style: settings.borderStyle, isDark: isDark, accentRim: feed.yielded ? Theme.amber.opacity(0.45) : nil)
        .environment(\.colorScheme, isDark ? .dark : .light)
        .contentShape(Rectangle())
        .onTapGesture { actions.expandViewport() }
        .onHover { inside in withAnimation(.easeOut(duration: 0.14)) { hovering = inside } }
        .onAppear {
            withAnimation(.easeInOut(duration: 1.0).repeatForever(autoreverses: true)) { liveBlink = true }
        }
        .onChange(of: feed.clickPulse) { _, _ in
            rippleAt = feed.cursor
            rippleOn = false
            withAnimation(.easeOut(duration: 0.48)) { rippleOn = true }
        }
    }

    private var framingIcon: String {
        switch settings.viewportFraming {
        case .fit: return "rectangle.arrowtriangle.2.inward"
        case .fillFollow: return "viewfinder"
        case .zoomFollow: return "plus.magnifyingglass"
        }
    }

    private func map(_ p: CGPoint, _ fit: CGRect) -> CGPoint {
        CGPoint(x: fit.minX + p.x * fit.width, y: fit.minY + p.y * fit.height)
    }
}
