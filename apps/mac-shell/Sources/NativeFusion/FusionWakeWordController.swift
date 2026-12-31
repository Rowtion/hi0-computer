import AVFoundation
import Foundation
import Speech

/// Opt-in, default-OFF on-device offline wake-word listener using Apple `Speech` (`SFSpeechRecognizer`
/// with `requiresOnDeviceRecognition = true`) + `AVAudioEngine`. Zero cloud audio leak, zero unsolicited
/// permission prompts, and automatic mic release whenever Live Duplex Voice is active.
final class FusionWakeWordController: NSObject {
    static let enabledDefaultsKey = "hi0.nativeFusion.wakeWordEnabled"
    static let optionDefaultsKey = "hi0.nativeFusion.wakeWordOption"
    private static let sessionRotationSeconds: TimeInterval = 50.0
    private static let resumeAfterVoiceDelaySeconds: TimeInterval = 0.65
    private static let postTriggerFallbackResumeSeconds: TimeInterval = 4.0

    private let currentLocale: () -> String
    private let onWakeDetected: (String) -> Void
    private let onStateChanged: (Bool) -> Void
    private let onLog: (String) -> Void

    private var gate: FusionWakeWordGate
    private(set) var wakeWordOption: FusionWakeWordOption
    private var audioEngine: AVAudioEngine?
    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var rotationTimer: DispatchSourceTimer?
    private var resumeWorkItem: DispatchWorkItem?
    private var audioConfigObserver: NSObjectProtocol?
    private var generation: UInt64 = 0
    private var consecutiveErrors = 0
    private var isStopped = false

    private(set) var isEnabled: Bool
    private(set) var isVoiceActive = false
    private(set) var isListening = false

    init(
        currentLocale: @escaping () -> String,
        onWakeDetected: @escaping (String) -> Void,
        onStateChanged: @escaping (Bool) -> Void,
        onLog: @escaping (String) -> Void
    ) {
        self.currentLocale = currentLocale
        self.onWakeDetected = onWakeDetected
        self.onStateChanged = onStateChanged
        self.onLog = onLog
        let savedOption = UserDefaults.standard
            .string(forKey: Self.optionDefaultsKey)
            .flatMap(FusionWakeWordOption.init(rawValue:)) ?? .defaultOption
        self.wakeWordOption = savedOption
        self.gate = FusionWakeWordGate(
            cooldownSeconds: FusionWakeWordGate.defaultCooldownSeconds,
            option: savedOption
        )
        self.isEnabled = UserDefaults.standard.bool(forKey: Self.enabledDefaultsKey)
        super.init()
    }

    deinit { stop() }

    /// Resumes on-device wake-word listening on boot ONLY if previously opted in and
    /// both Speech Recognition and Microphone permissions are already granted (never nags).
    func startIfPreviouslyEnabled() {
        guard !isStopped, isEnabled, !isVoiceActive else { return }
        guard hasRequiredUsageDescriptions() else {
            onLog("wake-word skipped on startup: missing Info.plist usage descriptions")
            return
        }
        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
              AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            onLog("wake-word enabled in prefs but permissions not granted; awaiting explicit toggle")
            return
        }
        startListeningIfReady()
    }

    func setEnabled(_ enabled: Bool, userInitiated: Bool) {
        guard !isStopped else { return }
        guard enabled else {
            revertDisabledState(logMessage: "wake-word disabled")
            return
        }
        guard hasRequiredUsageDescriptions() else {
            revertDisabledState(logMessage: "wake-word unavailable: missing Info.plist usage descriptions")
            return
        }
        guard resolveOnDeviceRecognizer() != nil else {
            revertDisabledState(logMessage: "wake-word unavailable: on-device Apple Speech model unavailable")
            return
        }

        consecutiveErrors = 0
        isEnabled = true
        UserDefaults.standard.set(true, forKey: Self.enabledDefaultsKey)
        onStateChanged(true)

        ensurePermissions(promptIfNeeded: userInitiated) { [weak self] granted in
            guard let self, !self.isStopped, self.isEnabled else { return }
            guard granted else {
                self.revertDisabledState(logMessage: "wake-word disabled: speech or microphone permission denied")
                return
            }
            if !self.isVoiceActive { self.startListeningIfReady() }
        }
    }

    func toggle(userInitiated: Bool = true) {
        setEnabled(!isEnabled, userInitiated: userInitiated)
    }

    /// Pauses wake-word listening immediately while Live Duplex Voice runs (zero mic contention
    /// or echo loops) and resumes cleanly after voice stops when opted in.
    func setVoiceActive(_ active: Bool) {
        guard isVoiceActive != active else { return }
        isVoiceActive = active
        if active {
            cancelPendingResume()
            if isListening {
                stopAudioAndRecognition()
                onLog("wake-word paused while Live Duplex Voice is active")
            }
        } else if isEnabled && !isStopped {
            scheduleResume(after: Self.resumeAfterVoiceDelaySeconds)
        }
    }

    func stop() {
        isStopped = true
        generation &+= 1
        cancelPendingResume()
        stopAudioAndRecognition()
    }

    private func revertDisabledState(logMessage: String? = nil) {
        isEnabled = false
        UserDefaults.standard.set(false, forKey: Self.enabledDefaultsKey)
        cancelPendingResume()
        stopAudioAndRecognition()
        onStateChanged(false)
        if let logMessage { onLog(logMessage) }
    }

    private func hasRequiredUsageDescriptions() -> Bool {
        let info = Bundle.main.infoDictionary
        let speech = (info?["NSSpeechRecognitionUsageDescription"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let mic = (info?["NSMicrophoneUsageDescription"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (speech?.isEmpty == false) && (mic?.isEmpty == false)
    }

    private func ensurePermissions(promptIfNeeded: Bool, completion: @escaping (Bool) -> Void) {
        let speechStatus = SFSpeechRecognizer.authorizationStatus()
        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        if speechStatus == .authorized && micStatus == .authorized { completion(true); return }
        if speechStatus == .denied || speechStatus == .restricted
            || micStatus == .denied || micStatus == .restricted || !promptIfNeeded {
            completion(false)
            return
        }
        let checkMic = {
            switch AVCaptureDevice.authorizationStatus(for: .audio) {
            case .authorized: DispatchQueue.main.async { completion(true) }
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    DispatchQueue.main.async { completion(granted) }
                }
            default: DispatchQueue.main.async { completion(false) }
            }
        }
        if speechStatus == .notDetermined {
            SFSpeechRecognizer.requestAuthorization { status in
                DispatchQueue.main.async {
                    guard status == .authorized else { completion(false); return }
                    checkMic()
                }
            }
        } else {
            checkMic()
        }
    }

    private func resolveOnDeviceRecognizer() -> SFSpeechRecognizer? {
        let localePreferred = currentLocale().lowercased().hasPrefix("zh") ? "zh-CN" : "en-US"
        let candidates: [String] = wakeWordOption == .lingHao
            ? ["zh-CN", localePreferred, "en-US"]
            : [localePreferred, "en-US", "zh-CN"]
        for identifier in candidates {
            if let rec = SFSpeechRecognizer(locale: Locale(identifier: identifier)),
               rec.supportsOnDeviceRecognition {
                return rec
            }
        }
        if let fallback = SFSpeechRecognizer(), fallback.supportsOnDeviceRecognition { return fallback }
        return nil
    }

    private func startListeningIfReady() {
        guard !isStopped, isEnabled, !isVoiceActive else { return }
        stopAudioAndRecognition()

        guard let recognizer = resolveOnDeviceRecognizer(), recognizer.isAvailable else {
            onLog("wake-word recognizer currently unavailable on-device")
            return
        }

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            onLog("wake-word skipped: audio input format unavailable")
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.contextualStrings = wakeWordOption.contextualStrings

        generation &+= 1
        let activeGen = generation
        recognitionRequest = request

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
            request?.append(buffer)
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            recognitionRequest = nil
            onLog("wake-word AVAudioEngine start failed: \(error.localizedDescription)")
            return
        }

        audioConfigObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: .main
        ) { [weak self] _ in
            guard let self, !self.isStopped, self.isEnabled, !self.isVoiceActive else { return }
            self.onLog("wake-word audio route changed; restarting tap")
            self.stopAudioAndRecognition()
            self.scheduleResume(after: 0.4)
        }

        speechRecognizer = recognizer
        audioEngine = engine
        isListening = true
        scheduleRotationTimer(expectedGeneration: activeGen)

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self, self.generation == activeGen, !self.isStopped else { return }
                if let result {
                    self.consecutiveErrors = 0
                    let transcript = result.bestTranscription.formattedString
                    let now = ProcessInfo.processInfo.systemUptime
                    if let matched = self.gate.evaluate(transcript: transcript, now: now, isVoiceActive: self.isVoiceActive) {
                        self.onLog("wake-word matched on-device phrase=\"\(matched)\"")
                        self.stopAudioAndRecognition()
                        self.scheduleResume(after: Self.postTriggerFallbackResumeSeconds)
                        self.onWakeDetected(matched)
                        return
                    }
                    if result.isFinal && self.isEnabled && !self.isVoiceActive {
                        self.scheduleResume(after: 0.25)
                    }
                } else if error != nil, self.isEnabled && !self.isVoiceActive {
                    self.consecutiveErrors += 1
                    let delay = min(15.0, Double(1 << min(self.consecutiveErrors - 1, 4)))
                    self.stopAudioAndRecognition()
                    self.scheduleResume(after: delay)
                }
            }
        }
        onLog("wake-word listening on-device locale=\(recognizer.locale.identifier)")
    }

    private func scheduleRotationTimer(expectedGeneration: UInt64) {
        rotationTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + Self.sessionRotationSeconds)
        timer.setEventHandler { [weak self] in
            guard let self, self.generation == expectedGeneration, !self.isStopped, self.isEnabled, !self.isVoiceActive else { return }
            self.startListeningIfReady()
        }
        rotationTimer = timer
        timer.resume()
    }

    private func scheduleResume(after delay: TimeInterval) {
        cancelPendingResume()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.resumeWorkItem = nil
            guard !self.isStopped, self.isEnabled, !self.isVoiceActive else { return }
            self.startListeningIfReady()
        }
        resumeWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func cancelPendingResume() {
        resumeWorkItem?.cancel()
        resumeWorkItem = nil
    }

    private func stopAudioAndRecognition() {
        generation &+= 1
        rotationTimer?.cancel()
        rotationTimer = nil
        if let observer = audioConfigObserver {
            NotificationCenter.default.removeObserver(observer)
            audioConfigObserver = nil
        }
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            if engine.isRunning { engine.stop() }
            audioEngine = nil
        }
        speechRecognizer = nil
        isListening = false
    }
}
