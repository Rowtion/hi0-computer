import AVFoundation
import Darwin
import Foundation
import FusionCore
import Speech

enum WakeWordDetectorState: Equatable {
    case idle
    case requestingPermission
    case listening(WakeWordOption)
    case unavailable(String)

    var statusText: String {
        switch self {
        case .idle:
            return "未启用本地唤醒"
        case .requestingPermission:
            return "请求离线语音权限…"
        case let .listening(option):
            return "离线待命 · 说 \"\(option.phrase)\" 或 ⌃⌥Space"
        case let .unavailable(reason):
            return reason
        }
    }

    var isListening: Bool {
        if case .listening = self { return true }
        return false
    }
}

/// On-device wake-word listener backed by `AVAudioEngine` + `SFSpeechRecognizer`
/// with `requiresOnDeviceRecognition = true`. Strictly zero audio bytes are sent
/// to the cloud prior to a wake-word match; if mic/speech permissions or an
/// on-device model are unavailable, it degrades gracefully to `⌃⌥Space`.
@MainActor
final class WakeWordDetector: ObservableObject {
    @Published private(set) var detectorState: WakeWordDetectorState = .idle
    @Published private(set) var lastMatch: WakeWordMatch?

    var onWakeMatched: ((WakeWordMatch) -> Void)?

    private var matcher: WakeWordMatcher
    private var option: WakeWordOption
    private var isActive = false
    private var audioEngine: AVAudioEngine?
    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var restartWorkItem: DispatchWorkItem?
    private var sessionEpoch: UInt64 = 0

    init(option: WakeWordOption = .hiZero) {
        self.option = option
        self.matcher = WakeWordMatcher(option: option)
    }

    func setOption(_ newOption: WakeWordOption) {
        guard newOption != option else { return }
        let oldLocale = Self.preferredLocale(for: option)
        let newLocale = Self.preferredLocale(for: newOption)
        option = newOption
        matcher.option = newOption
        matcher.resetCooldown()
        if isActive {
            if oldLocale.identifier != newLocale.identifier {
                restartSession()
            } else {
                detectorState = .listening(newOption)
            }
        }
    }

    func start() {
        guard !isActive else { return }
        isActive = true
        matcher.resetCooldown()
        startWithAuthorizationCheck()
    }

    func stop() {
        isActive = false
        sessionEpoch &+= 1
        restartWorkItem?.cancel()
        restartWorkItem = nil
        teardownPipeline()
        if case .unavailable = detectorState {
            // Keep unavailable reason cleared to idle when explicitly stopped
            // so the next standby cycle can re-evaluate permissions if granted.
        }
        detectorState = .idle
    }

    private func startWithAuthorizationCheck() {
        guard isActive else { return }

        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        let speechStatus = SFSpeechRecognizer.authorizationStatus()

        if micStatus == .denied || micStatus == .restricted {
            fallbackUnavailable("麦克风权限未开启 · 仅使用 ⌃⌥Space 唤醒")
            return
        }
        if speechStatus == .denied || speechStatus == .restricted {
            fallbackUnavailable("离线语音识别未授权 · 仅使用 ⌃⌥Space 唤醒")
            return
        }

        let isNonLaunchServicesParent =
            Bundle.main.bundleIdentifier == nil
            || (Darwin.getppid() != 1
                && ProcessInfo.processInfo.environment["HI0_ALLOW_DIRECT_TCC_PROMPT"] != "1")

        if isNonLaunchServicesParent,
           micStatus == .notDetermined || speechStatus == .notDetermined
        {
            fallbackUnavailable("直接命令行启动不支持语音授权弹窗 · 已降级为 ⌃⌥Space 唤醒")
            return
        }

        if micStatus == .notDetermined {
            detectorState = .requestingPermission
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        guard let self, self.isActive else { return }
                        if granted {
                            self.startWithAuthorizationCheck()
                        } else {
                            self.fallbackUnavailable("麦克风权限被拒绝 · 已降级为 ⌃⌥Space 唤醒")
                        }
                    }
                }
            }
            return
        }

        if speechStatus == .notDetermined {
            detectorState = .requestingPermission
            SFSpeechRecognizer.requestAuthorization { [weak self] status in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        guard let self, self.isActive else { return }
                        if status == .authorized {
                            self.startWithAuthorizationCheck()
                        } else {
                            self.fallbackUnavailable("语音识别未授权 · 已降级为 ⌃⌥Space 唤醒")
                        }
                    }
                }
            }
            return
        }

        startOnDevicePipeline()
    }

    private func startOnDevicePipeline() {
        guard isActive else { return }
        teardownPipeline()

        guard let recognizer = resolveOnDeviceRecognizer(for: option) else {
            fallbackUnavailable("当前语言离线识别模型未就绪 · 请按 ⌃⌥Space 唤醒")
            return
        }

        // Strict offline boundary: refuse to proceed if on-device recognition is unsupported.
        guard recognizer.supportsOnDeviceRecognition else {
            fallbackUnavailable("系统不支持离线语音识别 · 请按 ⌃⌥Space 唤醒")
            return
        }

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            fallbackUnavailable("未检测到可用麦克风 · 请按 ⌃⌥Space 唤醒")
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        if #available(macOS 13.0, *) {
            request.addsPunctuation = false
        }
        request.taskHint = .confirmation

        sessionEpoch &+= 1
        let currentEpoch = sessionEpoch

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
            request?.append(buffer)
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            fallbackUnavailable("音频输入启动失败 · 请按 ⌃⌥Space 唤醒")
            return
        }

        let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let transcript = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let hasError = (error != nil)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, self.isActive, self.sessionEpoch == currentEpoch else { return }
                    if let transcript, !transcript.isEmpty {
                        self.handleTranscript(transcript, isFinal: isFinal)
                    }
                    if isFinal || hasError {
                        self.scheduleSessionRestart()
                    }
                }
            }
        }

        self.audioEngine = engine
        self.speechRecognizer = recognizer
        self.recognitionRequest = request
        self.recognitionTask = task
        self.detectorState = .listening(option)
        LabLog.record("wake_word_listening", ["option": option.rawValue, "locale": recognizer.locale.identifier, "onDevice": true])
    }

    private func handleTranscript(_ transcript: String, isFinal: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        guard let match = matcher.evaluate(transcript: transcript, isFinal: isFinal, at: now) else {
            return
        }
        lastMatch = match
        LabLog.record("wake_word_matched", ["option": match.option.rawValue, "isFinal": isFinal])
        onWakeMatched?(match)
    }

    private func scheduleSessionRestart() {
        guard isActive else { return }
        restartWorkItem?.cancel()
        teardownPipeline()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.isActive else { return }
                self.startOnDevicePipeline()
            }
        }
        restartWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: item)
    }

    private func restartSession() {
        guard isActive else { return }
        restartWorkItem?.cancel()
        restartWorkItem = nil
        startOnDevicePipeline()
    }

    private func teardownPipeline() {
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            if engine.isRunning {
                engine.stop()
            }
        }
        audioEngine = nil
        speechRecognizer = nil
    }

    private func fallbackUnavailable(_ message: String) {
        teardownPipeline()
        detectorState = .unavailable(message)
        LabLog.record("wake_word_fallback", ["reason": message])
    }

    private func resolveOnDeviceRecognizer(for option: WakeWordOption) -> SFSpeechRecognizer? {
        let preferred = Self.preferredLocale(for: option)
        if let rec = SFSpeechRecognizer(locale: preferred), rec.supportsOnDeviceRecognition {
            return rec
        }
        if let fallback = SFSpeechRecognizer(locale: Locale(identifier: "en-US")), fallback.supportsOnDeviceRecognition {
            return fallback
        }
        if let current = SFSpeechRecognizer(locale: Locale.current), current.supportsOnDeviceRecognition {
            return current
        }
        return nil
    }

    private static func preferredLocale(for option: WakeWordOption) -> Locale {
        switch option {
        case .lingHao:
            return Locale(identifier: "zh-CN")
        case .hiZero, .zero:
            return Locale(identifier: "en-US")
        }
    }
}
