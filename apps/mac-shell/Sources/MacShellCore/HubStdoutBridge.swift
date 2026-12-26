import Darwin
import Dispatch
import Foundation

public let hi0HubListeningPrefix = "[hi0-hub] listening"

/// Owns the per-process stdout `DispatchSourceRead`, line framing buffer, and log `FileHandle`
/// for a managed `hi0-hub` process so teardown can detach immediately on the main thread and
/// run draining, tail flushing, and handle closing asynchronously on a serial queue.
public final class HubStdoutBridge {
    private enum LifecycleState {
        case idle
        case running
        case cancelling
        case finished
    }

    private let readHandle: FileHandle
    private var logHandle: FileHandle?
    private let queue: DispatchQueue
    private let maxLineBufferBytes: Int
    private let maxDrainBytes: Int
    private let onWakeCommand: ((ShellWakeCommand) -> Void)?
    private let onListeningSignal: (() -> Void)?

    private let stateLock = NSLock()
    private var lifecycleState: LifecycleState = .idle
    private var source: DispatchSourceRead?
    private var cancelGroup: DispatchGroup?

    // Queue-confined mutable state (accessed exclusively on `queue`).
    private var lineBuffer = Data()
    private var discardingOversizedLine = false
    private var reachedEOF = false
    private var handlesClosed = false

    public init(
        readHandle: FileHandle,
        logHandle: FileHandle?,
        queue: DispatchQueue,
        maxLineBufferBytes: Int = 64 * 1024,
        maxDrainBytes: Int = 1024 * 1024,
        onWakeCommand: ((ShellWakeCommand) -> Void)? = nil,
        onListeningSignal: (() -> Void)? = nil
    ) {
        self.readHandle = readHandle
        self.logHandle = logHandle
        self.queue = queue
        self.maxLineBufferBytes = maxLineBufferBytes
        self.maxDrainBytes = maxDrainBytes
        self.onWakeCommand = onWakeCommand
        self.onListeningSignal = onListeningSignal
    }

    /// Starts non-blocking reading from `readHandle` on `queue`.
    public func start() {
        stateLock.lock()
        guard lifecycleState == .idle else {
            stateLock.unlock()
            return
        }
        lifecycleState = .running

        let readFD = readHandle.fileDescriptor
        let currentFlags = Darwin.fcntl(readFD, F_GETFL)
        if currentFlags != -1 {
            _ = Darwin.fcntl(readFD, F_SETFL, currentFlags | O_NONBLOCK)
        }

        let source = DispatchSource.makeReadSource(fileDescriptor: readFD, queue: queue)
        let group = DispatchGroup()
        group.enter()

        source.setEventHandler { [weak self] in
            guard let self else {
                source.cancel()
                return
            }
            self.handleReadEventOnQueue(readFD: readFD, source: source)
        }
        source.setCancelHandler {
            self.finishOnQueue(readFD: readFD, shouldDrain: true)
            self.stateLock.lock()
            self.source = nil
            self.lifecycleState = .finished
            self.stateLock.unlock()
            group.leave()
        }

        self.source = source
        self.cancelGroup = group
        source.resume()
        stateLock.unlock()
    }

    /// Initiates teardown of this bridge.
    ///
    /// When `synchronous` is `false` (default), returns immediately without blocking the caller;
    /// draining, buffer flushing, and handle closing run asynchronously on `queue`.
    /// When `synchronous` is `true`, waits up to `timeout` seconds for teardown on `queue` to finish.
    public func teardown(synchronous: Bool = false, timeout: TimeInterval = 2.0) {
        stateLock.lock()
        let sourceToCancel: DispatchSourceRead?
        let groupToWait: DispatchGroup?
        var needsAsyncCloseWithoutSource = false

        switch lifecycleState {
        case .idle:
            lifecycleState = .cancelling
            let group = DispatchGroup()
            group.enter()
            self.cancelGroup = group
            sourceToCancel = nil
            groupToWait = group
            needsAsyncCloseWithoutSource = true
        case .running:
            lifecycleState = .cancelling
            sourceToCancel = self.source
            groupToWait = self.cancelGroup
        case .cancelling, .finished:
            sourceToCancel = nil
            groupToWait = self.cancelGroup
        }
        stateLock.unlock()

        if let sourceToCancel {
            sourceToCancel.cancel()
        } else if needsAsyncCloseWithoutSource, let group = groupToWait {
            queue.async {
                self.finishOnQueue(readFD: nil, shouldDrain: false)
                self.stateLock.lock()
                self.lifecycleState = .finished
                self.stateLock.unlock()
                group.leave()
            }
        }

        if synchronous, let groupToWait {
            _ = groupToWait.wait(timeout: .now() + timeout)
        }
    }

    /// Waits up to `timeout` seconds for teardown/EOF cleanup on `queue` to complete.
    @discardableResult
    public func waitForCompletion(timeout: TimeInterval = 2.0) -> Bool {
        stateLock.lock()
        let group = self.cancelGroup
        let state = self.lifecycleState
        stateLock.unlock()

        if state == .finished {
            return true
        }
        guard let group else {
            return false
        }
        return group.wait(timeout: .now() + timeout) == .success
    }

    private func handleReadEventOnQueue(readFD: Int32, source: DispatchSourceRead) {
        guard !reachedEOF else {
            source.cancel()
            return
        }
        var buffer = [UInt8](repeating: 0, count: 8192)
        while true {
            let bytesRead = Darwin.read(readFD, &buffer, buffer.count)
            if bytesRead > 0 {
                ingestChunkOnQueue(Data(bytes: buffer, count: bytesRead))
            } else if bytesRead == 0 {
                reachedEOF = true
                flushTailOnQueue()
                source.cancel()
                break
            } else {
                let err = errno
                if err == EINTR {
                    continue
                }
                if err == EAGAIN || err == EWOULDBLOCK {
                    break
                }
                reachedEOF = true
                flushTailOnQueue()
                source.cancel()
                break
            }
        }
    }

    /// Scans only newly read bytes in a single O(N) forward pass (bytes already in
    /// `lineBuffer` are guaranteed newline-free) and flushes oversized lines
    /// directly to `logHandle` so `lineBuffer` stays capped at `maxLineBufferBytes`.
    private func ingestChunkOnQueue(_ chunk: Data) {
        var chunkStart = chunk.startIndex
        if discardingOversizedLine {
            if let nlIdx = chunk[chunkStart...].firstIndex(of: 0x0A) {
                if let handle = logHandle {
                    try? handle.write(contentsOf: chunk[chunkStart...nlIdx])
                }
                discardingOversizedLine = false
                chunkStart = nlIdx + 1
            } else {
                if let handle = logHandle {
                    try? handle.write(contentsOf: chunk[chunkStart...])
                }
                return
            }
        }

        while chunkStart < chunk.endIndex {
            if let nlIdx = chunk[chunkStart...].firstIndex(of: 0x0A) {
                let segmentLen = nlIdx - chunkStart
                if lineBuffer.count + segmentLen > maxLineBufferBytes {
                    if !lineBuffer.isEmpty {
                        if let handle = logHandle {
                            try? handle.write(contentsOf: lineBuffer)
                        }
                        lineBuffer.removeAll(keepingCapacity: true)
                    }
                    if let handle = logHandle {
                        try? handle.write(contentsOf: chunk[chunkStart...nlIdx])
                    }
                } else if lineBuffer.isEmpty {
                    processLineOnQueue(Data(chunk[chunkStart..<nlIdx]))
                } else {
                    lineBuffer.append(chunk[chunkStart..<nlIdx])
                    let lineData = lineBuffer
                    lineBuffer.removeAll(keepingCapacity: true)
                    processLineOnQueue(lineData)
                }
                chunkStart = nlIdx + 1
            } else {
                let remainingCount = chunk.endIndex - chunkStart
                if lineBuffer.count + remainingCount > maxLineBufferBytes {
                    if !lineBuffer.isEmpty {
                        if let handle = logHandle {
                            try? handle.write(contentsOf: lineBuffer)
                        }
                        lineBuffer.removeAll(keepingCapacity: true)
                    }
                    if let handle = logHandle {
                        try? handle.write(contentsOf: chunk[chunkStart...])
                    }
                    discardingOversizedLine = true
                } else {
                    lineBuffer.append(chunk[chunkStart...])
                }
                break
            }
        }
    }

    private func flushTailOnQueue() {
        if !lineBuffer.isEmpty {
            let tail = lineBuffer
            lineBuffer.removeAll(keepingCapacity: false)
            processLineOnQueue(tail)
        }
        discardingOversizedLine = false
    }

    private func drainFDOnQueue(_ readFD: Int32) {
        var buffer = [UInt8](repeating: 0, count: 8192)
        var totalRead = 0
        while totalRead < maxDrainBytes {
            let bytesRead = Darwin.read(readFD, &buffer, buffer.count)
            if bytesRead > 0 {
                totalRead += bytesRead
                ingestChunkOnQueue(Data(bytes: buffer, count: bytesRead))
            } else if bytesRead == 0 {
                reachedEOF = true
                flushTailOnQueue()
                break
            } else {
                let err = errno
                if err == EINTR {
                    continue
                }
                if err == EAGAIN || err == EWOULDBLOCK {
                    break
                }
                reachedEOF = true
                flushTailOnQueue()
                break
            }
        }
    }

    private func processLineOnQueue(_ lineData: Data) {
        if let line = String(data: lineData, encoding: .utf8) {
            let trimmed = line.hasSuffix("\r") ? String(line.dropLast()) : line
            if trimmed.hasPrefix(hi0ShellCommandPrefix) {
                let jsonText = String(trimmed.dropFirst(hi0ShellCommandPrefix.count))
                if let jsonData = jsonText.data(using: .utf8),
                   let cmd = try? JSONDecoder().decode(ShellWakeCommand.self, from: jsonData),
                   cmd.action == "show_window" {
                    onWakeCommand?(cmd)
                    return
                }
            }
            if trimmed.hasPrefix(hi0HubListeningPrefix) {
                onListeningSignal?()
            }
        }
        if let logHandle {
            var out = lineData
            out.append(0x0A)
            try? logHandle.write(contentsOf: out)
        }
    }

    private func finishOnQueue(readFD: Int32?, shouldDrain: Bool) {
        if shouldDrain, let readFD, !reachedEOF {
            drainFDOnQueue(readFD)
        }
        if !lineBuffer.isEmpty, let handle = logHandle {
            try? handle.write(contentsOf: lineBuffer)
        }
        lineBuffer.removeAll(keepingCapacity: false)
        discardingOversizedLine = false
        reachedEOF = true
        if !handlesClosed {
            handlesClosed = true
            try? readHandle.close()
            if let handle = logHandle {
                try? handle.close()
                logHandle = nil
            }
        }
    }
}
