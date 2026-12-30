import Foundation
import FusionCore

// MARK: - Hub Data Models

struct HubLiveTask: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let slot: OrbTaskSlot
    let colorHex: String
    let status: OrbTaskLifecycleStatus
    let progress: Double
    let caption: String
    let activeWindowId: String?
    let deliverableUrl: String?
    let updatedAt: Double
}

struct HubAttentionPendingItem: Equatable, Sendable {
    let kind: OrbAttentionKind
    let taskId: String
    let windowId: String?
    let reason: String
    let createdAt: Double
}

struct HubAttentionSnapshot: Equatable, Sendable {
    let kind: OrbAttentionKind
    let taskId: String
    let windowId: String?
    let reason: String
    let pendingItems: [HubAttentionPendingItem]
}

struct HubVoiceSnapshot: Equatable, Sendable {
    let mode: OrbVoiceListeningMode
    let phase: OrbL2State
    let caption: String?
}

struct HubDeliverableUpdate: Equatable, Sendable {
    let path: String
    let relPath: String
    let previewUrl: String?
    let title: String
    let updatedAt: Double
}

struct HubDesktopUpdate: Equatable, Sendable {
    let tasks: [HubLiveTask]
    let attention: HubAttentionSnapshot?
    let voice: HubVoiceSnapshot
    let deliverableUpdated: HubDeliverableUpdate?
}

struct HubUploadResult: Equatable, Sendable {
    let name: String
    let relPath: String
    let path: String
    let size: Int
}

struct HubWindowInfo: Equatable, Sendable {
    let key: String
    let appId: String
    let title: String
    let focused: Bool
    let minimized: Bool
}

struct HubStatusInfo: Equatable, Sendable {
    let waylandReady: Bool
    let vmRunning: Bool
    let hostBrowserAvailable: Bool
    let hostBrowserRunning: Bool
    let controlState: String?
    let controlWindowId: String?
}

enum HubClientError: LocalizedError {
    case invalidURL
    case maxConcurrentTasksReached(String)
    case httpError(statusCode: Int, message: String)
    case unreadableFile(URL)
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "Invalid Hub URL"
        case let .maxConcurrentTasksReached(msg):
            return msg
        case let .httpError(code, msg):
            return "Hub HTTP \(code): \(msg)"
        case let .unreadableFile(url):
            return "Cannot read file \(url.lastPathComponent)"
        case .invalidResponse:
            return "Invalid response from Hub"
        }
    }
}

// MARK: - HubFusionClient

/// Authenticated client for `wland-hub` desktop SSE events (`/api/managed/desktop/events`),
/// managed session prompts/answers/cancels, copy-only `/api/space/upload`, and human takeover/handback.
@MainActor
final class HubFusionClient {
    private(set) var baseURL: URL
    private(set) var sessionToken: String?
    private(set) var viewerToken: String?

    var onDesktopUpdate: ((HubDesktopUpdate) -> Void)?
    var onConnectionStateChanged: ((Bool) -> Void)?
    var onLog: ((String) -> Void)?

    private let httpSession: URLSession
    private var sseSession: URLSession?
    private var sseDelegate: SSEStreamDelegate?
    private var sseTask: URLSessionDataTask?
    private var reconnectWorkItem: DispatchWorkItem?
    private var reconnectAttempt = 0
    private var isRunning = false
    private(set) var isConnected = false

    init(baseURL: URL, sessionToken: String?, viewerToken: String? = nil) {
        self.baseURL = baseURL
        self.sessionToken = sessionToken
        self.viewerToken = viewerToken

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 120
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.httpSession = URLSession(configuration: cfg)
    }

    deinit {
        sseTask?.cancel()
        sseSession?.invalidateAndCancel()
        httpSession.invalidateAndCancel()
    }

    func updateConnection(baseURL: URL, sessionToken: String?, viewerToken: String? = nil) {
        let changed = self.baseURL != baseURL || self.sessionToken != sessionToken || self.viewerToken != viewerToken
        self.baseURL = baseURL
        self.sessionToken = sessionToken
        self.viewerToken = viewerToken
        if changed, isRunning {
            stopEventStream()
            startEventStream()
        }
    }

    func startEventStream() {
        isRunning = true
        reconnectAttempt = 0
        openSSEConnection()
    }

    func stopEventStream() {
        isRunning = false
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        sseTask?.cancel()
        sseTask = nil
        sseSession?.invalidateAndCancel()
        sseSession = nil
        sseDelegate = nil
        setConnected(false)
    }

    // MARK: - Surface URLs

    func authenticatedSurfaceURL(surface: String, extraQueryItems: [URLQueryItem] = []) -> URL? {
        guard var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            return nil
        }
        comps.path = "/"
        var items: [URLQueryItem] = [URLQueryItem(name: "surface", value: surface)]
        items.append(contentsOf: extraQueryItems)
        if let token = sessionToken, !token.isEmpty {
            items.append(URLQueryItem(name: "sessionToken", value: token))
        } else if let viewer = viewerToken, !viewer.isEmpty {
            items.append(URLQueryItem(name: "mcp", value: "1"))
            items.append(URLQueryItem(name: "token", value: viewer))
        }
        comps.queryItems = items
        return comps.url
    }

    // MARK: - SSE Event Stream

    private func openSSEConnection() {
        guard isRunning else { return }
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil

        sseTask?.cancel()
        sseTask = nil
        sseSession?.invalidateAndCancel()

        guard let sseURL = endpointURL(path: "/api/managed/desktop/events") else {
            return
        }

        var req = makeRequest(url: sseURL, method: "GET")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        req.timeoutInterval = 45

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 45
        cfg.timeoutIntervalForResource = 86_400 * 30
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData

        let delegate = SSEStreamDelegate(
            onOpen: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.isRunning else { return }
                    self.reconnectAttempt = 0
                    self.setConnected(true)
                }
            },
            onEventData: { [weak self] data in
                Task { @MainActor [weak self] in
                    guard let self, self.isRunning else { return }
                    self.handleSSEEventData(data)
                }
            },
            onCompleted: { [weak self] errorMessage in
                Task { @MainActor [weak self] in
                    guard let self, self.isRunning else { return }
                    self.setConnected(false)
                    if let errorMessage {
                        self.onLog?("desktop SSE disconnected: \(errorMessage)")
                    }
                    self.scheduleSSEReconnect()
                }
            }
        )

        let session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        let task = session.dataTask(with: req)
        self.sseDelegate = delegate
        self.sseSession = session
        self.sseTask = task
        task.resume()
    }

    private func scheduleSSEReconnect() {
        guard isRunning else { return }
        reconnectWorkItem?.cancel()
        reconnectAttempt += 1
        let delay = min(8.0, 0.5 * pow(2.0, Double(min(reconnectAttempt - 1, 4))))
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.isRunning else { return }
                self.openSSEConnection()
            }
        }
        reconnectWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func setConnected(_ connected: Bool) {
        guard isConnected != connected else { return }
        isConnected = connected
        onConnectionStateChanged?(connected)
    }

    private func handleSSEEventData(_ data: Data) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (obj["type"] as? String) == "desktop.updated"
        else {
            return
        }
        guard let parsed = Self.decodeDesktopUpdate(obj) else { return }
        onDesktopUpdate?(parsed)
    }

    // MARK: - Managed Sessions API

    @discardableResult
    func submitPrompt(text: String, sessionId: String? = nil, mode: String = "auto") async throws -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let path: String
        let body: [String: Any]
        if let sessionId, !sessionId.isEmpty {
            let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
            if mode == "ask" {
                path = "/api/managed/sessions/\(encoded)/ask"
                body = ["question": trimmed]
            } else {
                path = "/api/managed/sessions/\(encoded)/prompt"
                body = ["text": trimmed, "mode": mode]
            }
        } else {
            path = "/api/managed/sessions"
            if mode == "ask" {
                body = ["ask": ["question": trimmed]]
            } else {
                body = ["prompt": ["text": trimmed, "mode": mode]]
            }
        }

        let json = try await postJSON(path: path, body: body)
        if let session = json["session"] as? [String: Any],
           let id = session["id"] as? String {
            return id
        }
        if let id = json["sessionId"] as? String {
            return id
        }
        return sessionId
    }

    @discardableResult
    func askSession(sessionId: String, question: String) async throws -> String? {
        let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        let json = try await postJSON(
            path: "/api/managed/sessions/\(encoded)/ask",
            body: ["question": question]
        )
        return json["answer"] as? String
    }

    func sendInput(sessionId: String, text: String, mode: String = "auto") async throws {
        _ = try await submitPrompt(text: text, sessionId: sessionId, mode: mode)
    }

    func answerSessionQuestion(
        sessionId: String,
        requestId: String,
        action: String = "answered",
        answers: [String: Any] = [:]
    ) async throws {
        let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        _ = try await postJSON(
            path: "/api/managed/sessions/\(encoded)/answer",
            body: [
                "requestId": requestId,
                "action": action,
                "answers": answers,
            ]
        )
    }

    func fetchPendingQuestionId(sessionId: String) async throws -> String? {
        let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        guard let json = try await getJSON(path: "/api/managed/sessions/\(encoded)") else { return nil }
        guard let session = json["session"] as? [String: Any],
              let pending = session["pendingQuestion"] as? [String: Any],
              let id = pending["id"] as? String,
              !id.isEmpty
        else {
            return nil
        }
        return id
    }

    func cancelSession(sessionId: String) async throws {
        let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        _ = try await postJSON(path: "/api/managed/sessions/\(encoded)/cancel", body: [:])
    }

    // MARK: - Copy-Only Workspace Input Upload

    @discardableResult
    func uploadToWorkspaceInput(fileURLs: [URL]) async throws -> [HubUploadResult] {
        var results: [HubUploadResult] = []
        for url in fileURLs {
            let scoped = url.startAccessingSecurityScopedResource()
            defer {
                if scoped { url.stopAccessingSecurityScopedResource() }
            }
            guard let data = try? Data(contentsOf: url) else {
                throw HubClientError.unreadableFile(url)
            }
            let uploaded = try await uploadDataToWorkspaceInput(
                filename: url.lastPathComponent,
                data: data
            )
            results.append(uploaded)
        }
        return results
    }

    @discardableResult
    func uploadDataToWorkspaceInput(filename: String, data: Data) async throws -> HubUploadResult {
        guard let url = endpointURL(path: "/api/space/upload") else {
            throw HubClientError.invalidURL
        }
        var req = makeRequest(url: url, method: "POST")
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let encodedName = filename.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? filename
        req.setValue(encodedName, forHTTPHeaderField: "X-Hi0-Filename")
        req.httpBody = data

        let (respData, response) = try await httpSession.data(for: req)
        let json = try validateHTTPJSON(data: respData, response: response)
        return HubUploadResult(
            name: (json["name"] as? String) ?? filename,
            relPath: (json["relPath"] as? String) ?? filename,
            path: (json["path"] as? String) ?? "",
            size: (json["size"] as? Int) ?? data.count
        )
    }

    // MARK: - Control Arbitration (Takeover / Handback)

    func sendHumanTakeover(clientId: String = "hi0-fusion-shell", locked: Bool = true) async throws {
        _ = try await postJSON(
            path: "/api/control/takeover",
            body: [
                "clientId": clientId,
                "locked": locked,
            ]
        )
    }

    func sendHumanHandback() async throws {
        _ = try await postJSON(path: "/api/control/handback", body: [:])
    }

    // MARK: - Status, Windows & Preview URLs

    func fetchStatus() async throws -> HubStatusInfo? {
        guard let json = try await getJSON(path: "/api/status") else { return nil }
        let vm = json["vm"] as? [String: Any]
        let hb = json["hostBrowser"] as? [String: Any]
        let ctrl = json["control"] as? [String: Any]
        let takeover = ctrl?["takeover"] as? [String: Any]
        return HubStatusInfo(
            waylandReady: (vm?["waylandReady"] as? Bool) ?? false,
            vmRunning: (vm?["vmRunning"] as? Bool) ?? false,
            hostBrowserAvailable: (hb?["available"] as? Bool) ?? false,
            hostBrowserRunning: (hb?["running"] as? Bool) ?? false,
            controlState: ctrl?["state"] as? String,
            controlWindowId: takeover?["windowId"] as? String
        )
    }

    func fetchActiveWindows() async throws -> [HubWindowInfo] {
        guard let json = try await getJSON(path: "/api/windows/state"),
              let list = json["windows"] as? [[String: Any]]
        else {
            return []
        }
        return list.compactMap { item in
            guard let key = item["key"] as? String, !key.isEmpty else { return nil }
            return HubWindowInfo(
                key: key,
                appId: (item["appId"] as? String) ?? "",
                title: (item["title"] as? String) ?? key,
                focused: (item["focused"] as? Bool) ?? false,
                minimized: (item["minimized"] as? Bool) ?? false
            )
        }
    }

    func resolvePreviewURL(relPath: String) async throws -> URL? {
        let json = try await postJSON(path: "/api/space/preview-url", body: ["path": relPath])
        guard let raw = json["url"] as? String, let url = URL(string: raw) else {
            return nil
        }
        return url
    }

    // MARK: - HTTP Helpers

    private func endpointURL(path: String, queryItems: [URLQueryItem]? = nil) -> URL? {
        guard var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            return nil
        }
        comps.path = path
        if let queryItems, !queryItems.isEmpty {
            comps.queryItems = queryItems
        }
        return comps.url
    }

    private func makeRequest(url: URL, method: String) -> URLRequest {
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        if let origin = Self.originString(for: baseURL) {
            req.setValue(origin, forHTTPHeaderField: "Origin")
        }
        if let token = sessionToken, !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "X-Hi0-Session-Token")
        } else if let viewer = viewerToken, !viewer.isEmpty {
            req.setValue(viewer, forHTTPHeaderField: "X-Hi0-Viewer-Token")
        }
        return req
    }

    private static func originString(for url: URL) -> String? {
        guard let scheme = url.scheme, let host = url.host else { return nil }
        if let port = url.port {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    private func getJSON(path: String) async throws -> [String: Any]? {
        guard let url = endpointURL(path: path) else { throw HubClientError.invalidURL }
        let req = makeRequest(url: url, method: "GET")
        let (data, response) = try await httpSession.data(for: req)
        return try validateHTTPJSON(data: data, response: response)
    }

    private func postJSON(path: String, body: [String: Any]) async throws -> [String: Any] {
        guard let url = endpointURL(path: path) else { throw HubClientError.invalidURL }
        var req = makeRequest(url: url, method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await httpSession.data(for: req)
        return try validateHTTPJSON(data: data, response: response)
    }

    private func validateHTTPJSON(data: Data, response: URLResponse) throws -> [String: Any] {
        guard let http = response as? HTTPURLResponse else {
            throw HubClientError.invalidResponse
        }
        let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        if http.statusCode == 429 || (json["code"] as? String) == "MAX_CONCURRENT_TASKS_REACHED" {
            let msg = (json["error"] as? String) ?? "最多同时运行 3 个后台任务"
            throw HubClientError.maxConcurrentTasksReached(msg)
        }
        guard (200...299).contains(http.statusCode) else {
            let msg = (json["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw HubClientError.httpError(statusCode: http.statusCode, message: msg)
        }
        return json
    }

    // MARK: - Payload Decoding

    static func decodeDesktopUpdate(_ obj: [String: Any]) -> HubDesktopUpdate? {
        let rawTasks = obj["tasks"] as? [[String: Any]] ?? []
        let tasks: [HubLiveTask] = rawTasks.compactMap { item in
            guard let id = item["id"] as? String, !id.isEmpty else { return nil }
            let slotRaw = (item["slot"] as? Int) ?? 0
            let slot = OrbTaskSlot(rawValue: max(0, min(2, slotRaw))) ?? .cyan
            let statusRaw = (item["status"] as? String) ?? "running"
            let status = OrbTaskLifecycleStatus(rawValue: statusRaw) ?? .running
            let progress = max(0, min(1, (item["progress"] as? Double) ?? 0))
            return HubLiveTask(
                id: id,
                title: (item["title"] as? String) ?? "任务",
                slot: slot,
                colorHex: (item["colorHex"] as? String) ?? slot.colorHex,
                status: status,
                progress: progress,
                caption: (item["caption"] as? String) ?? "",
                activeWindowId: item["activeWindowId"] as? String,
                deliverableUrl: item["deliverableUrl"] as? String,
                updatedAt: (item["updatedAt"] as? Double) ?? 0
            )
        }

        let attention: HubAttentionSnapshot?
        if let attObj = obj["attention"] as? [String: Any],
           let kindRaw = attObj["kind"] as? String,
           let kind = OrbAttentionKind(rawValue: kindRaw),
           let taskId = attObj["taskId"] as? String {
            let rawPending = attObj["pendingItems"] as? [[String: Any]] ?? []
            let pendingItems: [HubAttentionPendingItem] = rawPending.compactMap { p in
                guard let pKindRaw = p["kind"] as? String,
                      let pKind = OrbAttentionKind(rawValue: pKindRaw),
                      let pTaskId = p["taskId"] as? String
                else {
                    return nil
                }
                return HubAttentionPendingItem(
                    kind: pKind,
                    taskId: pTaskId,
                    windowId: p["windowId"] as? String,
                    reason: (p["reason"] as? String) ?? "",
                    createdAt: (p["createdAt"] as? Double) ?? 0
                )
            }
            attention = HubAttentionSnapshot(
                kind: kind,
                taskId: taskId,
                windowId: attObj["windowId"] as? String,
                reason: (attObj["reason"] as? String) ?? "",
                pendingItems: pendingItems
            )
        } else {
            attention = nil
        }

        let voiceObj = obj["voice"] as? [String: Any]
        let voiceModeRaw = (voiceObj?["mode"] as? String) ?? "normal"
        let voicePhaseRaw = (voiceObj?["phase"] as? String) ?? "idle"
        let voice = HubVoiceSnapshot(
            mode: OrbVoiceListeningMode(rawValue: voiceModeRaw) ?? .normal,
            phase: OrbL2State(rawValue: voicePhaseRaw) ?? .idle,
            caption: voiceObj?["caption"] as? String
        )

        let deliverable: HubDeliverableUpdate?
        if let delObj = obj["deliverableUpdated"] as? [String: Any],
           let path = delObj["path"] as? String {
            deliverable = HubDeliverableUpdate(
                path: path,
                relPath: (delObj["relPath"] as? String) ?? path,
                previewUrl: delObj["previewUrl"] as? String,
                title: (delObj["title"] as? String) ?? URL(fileURLWithPath: path).lastPathComponent,
                updatedAt: (delObj["updatedAt"] as? Double) ?? 0
            )
        } else {
            deliverable = nil
        }

        return HubDesktopUpdate(
            tasks: tasks,
            attention: attention,
            voice: voice,
            deliverableUpdated: deliverable
        )
    }
}

// MARK: - URLSessionDataDelegate for SSE

private final class SSEStreamDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let onOpen: () -> Void
    private let onEventData: (Data) -> Void
    private let onCompleted: (String?) -> Void
    private let lock = NSLock()
    private var lineBuffer = Data()
    private var eventDataLines: [String] = []
    private var didFailOrFinish = false

    init(
        onOpen: @escaping () -> Void,
        onEventData: @escaping (Data) -> Void,
        onCompleted: @escaping (String?) -> Void
    ) {
        self.onOpen = onOpen
        self.onEventData = onEventData
        self.onCompleted = onCompleted
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            completionHandler(.cancel)
            notifyCompleted("HTTP \(http.statusCode)")
            return
        }
        onOpen()
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        lineBuffer.append(data)
        var pendingEvents: [Data] = []

        while let nlIndex = lineBuffer.firstIndex(of: 0x0A) {
            var lineBytes = lineBuffer[..<nlIndex]
            if lineBytes.last == 0x0D {
                lineBytes = lineBytes.dropLast()
            }
            let line = String(data: Data(lineBytes), encoding: .utf8) ?? ""
            lineBuffer.removeSubrange(...nlIndex)

            if line.isEmpty {
                if !eventDataLines.isEmpty {
                    let joined = eventDataLines.joined(separator: "\n")
                    eventDataLines.removeAll(keepingCapacity: true)
                    if let payload = joined.data(using: .utf8) {
                        pendingEvents.append(payload)
                    }
                }
            } else if line.hasPrefix(":") {
                // SSE heartbeat/comment line
            } else if line.hasPrefix("data:") {
                let slice = line.dropFirst(5)
                let trimmed = slice.first == " " ? String(slice.dropFirst()) : String(slice)
                eventDataLines.append(trimmed)
            }
        }
        lock.unlock()

        for payload in pendingEvents {
            onEventData(payload)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error = error as NSError?, error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled {
            return
        }
        notifyCompleted(error?.localizedDescription)
    }

    private func notifyCompleted(_ message: String?) {
        lock.lock()
        let shouldFire = !didFailOrFinish
        didFailOrFinish = true
        lock.unlock()
        if shouldFire {
            onCompleted(message)
        }
    }
}
