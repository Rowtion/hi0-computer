import Cocoa
import Darwin
import UniformTypeIdentifiers

/// Snapshot of pasteboard data captured synchronously inside `performDragOperation`
/// before AppKit tears down the drag session, then processed asynchronously off the main thread.
struct FusionRawDropSnapshot: Sendable {
    let fileURLs: [URL]
    let webURLs: [String]
    let plainText: String?

    var isEmpty: Bool {
        fileURLs.isEmpty && webURLs.isEmpty && (plainText?.isEmpty ?? true)
    }
}

/// Secure, non-blocking native drag-and-drop payload builder for the Layer-1 corner Spirit Orb.
/// Skips symlinks and directories (`lstat` + `O_NOFOLLOW` + `fstat`), caps at 5 files, bounds
/// inline base64 reads to 8 MiB/file (16 MiB batch), and performs all file I/O on a utility queue.
enum FusionOrbDropHandler {
    static let supportedPasteboardTypes: [NSPasteboard.PasteboardType] = [
        .fileURL,
        .URL,
        .string,
    ]

    static func canAccept(pasteboard: NSPasteboard) -> Bool {
        return pasteboard.canReadObject(forClasses: [NSURL.self, NSString.self], options: nil)
            || pasteboard.availableType(from: supportedPasteboardTypes) != nil
    }

    static func extractSnapshot(from pasteboard: NSPasteboard) -> FusionRawDropSnapshot {
        var fileURLs: [URL] = []
        var seenFilePaths = Set<String>()
        var webURLs: [String] = []
        var seenWebURLs = Set<String>()

        if let rawFiles = pasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] {
            for url in rawFiles where url.isFileURL {
                let path = url.standardizedFileURL.path
                if !path.isEmpty && seenFilePaths.insert(path).inserted {
                    fileURLs.append(url)
                }
            }
        }

        if let rawURLs = pasteboard.readObjects(forClasses: [NSURL.self], options: nil) as? [URL] {
            for url in rawURLs where !url.isFileURL {
                let scheme = url.scheme?.lowercased() ?? ""
                if (scheme == "http" || scheme == "https"),
                   let host = url.host,
                   !host.isEmpty {
                    let abs = url.absoluteString
                    if seenWebURLs.insert(abs).inserted {
                        webURLs.append(abs)
                    }
                }
            }
        }

        let rawString = pasteboard.string(forType: .string)
        let classified = FusionDropFilePolicy.classifyDroppedText(rawString)
        if let textURL = classified.url, seenWebURLs.insert(textURL).inserted {
            webURLs.append(textURL)
        }

        var plainText = classified.text
        if let candidate = plainText,
           !fileURLs.isEmpty,
           fileURLs.count == 1,
           (candidate == fileURLs[0].path || candidate == fileURLs[0].lastPathComponent) {
            plainText = nil
        }

        return FusionRawDropSnapshot(
            fileURLs: fileURLs,
            webURLs: webURLs,
            plainText: plainText
        )
    }

    static func buildPayloadAsync(
        snapshot: FusionRawDropSnapshot,
        onLog: @escaping (String) -> Void,
        completion: @escaping ([String: Any]?) -> Void
    ) {
        guard !snapshot.isEmpty else {
            DispatchQueue.main.async { completion(nil) }
            return
        }

        DispatchQueue.global(qos: .utility).async {
            var fileEntries: [[String: Any]] = []
            var remainingInlineBudget = FusionDropFilePolicy.maxTotalInlineBase64Bytes

            for url in snapshot.fileURLs.prefix(FusionDropFilePolicy.maxFiles) {
                if let entry = readSafeRegularFileEntry(
                    url: url,
                    remainingInlineBudget: &remainingInlineBudget,
                    onLog: onLog
                ) {
                    fileEntries.append(entry)
                }
            }

            let text = snapshot.plainText?.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalizedText = (text?.isEmpty == false) ? text : nil

            if fileEntries.isEmpty && snapshot.webURLs.isEmpty && normalizedText == nil {
                DispatchQueue.main.async { completion(nil) }
                return
            }

            var payload: [String: Any] = [
                "files": fileEntries,
                "urls": snapshot.webURLs,
            ]
            if let normalizedText {
                payload["text"] = normalizedText
            }
            DispatchQueue.main.async {
                completion(payload)
            }
        }
    }

    static func encodeJSONForJS(_ object: Any) -> String? {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object),
              var json = String(data: data, encoding: .utf8) else {
            return nil
        }
        json = json.replacingOccurrences(of: "\u{2028}", with: "\\u2028")
        json = json.replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return json
    }

    private static func readSafeRegularFileEntry(
        url: URL,
        remainingInlineBudget: inout Int,
        onLog: (String) -> Void
    ) -> [String: Any]? {
        let path = url.path
        var lst = stat()
        guard Darwin.lstat(path, &lst) == 0 else {
            onLog("fusion drop skipped unreadable path=\(url.lastPathComponent)")
            return nil
        }
        let fileType = lst.st_mode & S_IFMT
        // Strictly reject symlinks, directories, sockets, FIFOs, and device nodes
        guard fileType == S_IFREG else {
            onLog("fusion drop skipped non-regular file=\(url.lastPathComponent)")
            return nil
        }

        let fileSize = max(0, Int64(lst.st_size))
        let mimeType = resolveMimeType(for: url)
        var entry: [String: Any] = [
            "name": url.lastPathComponent,
            "path": path,
            "size": fileSize,
            "mimeType": mimeType,
        ]

        let maxFileBytes = Int64(FusionDropFilePolicy.maxInlineBase64Bytes)
        if fileSize <= maxFileBytes && fileSize <= Int64(remainingInlineBudget) {
            if let data = readBoundedNoFollow(path: path, maxBytes: Int(min(fileSize, maxFileBytes))) {
                remainingInlineBudget = max(0, remainingInlineBudget - data.count)
                entry["base64"] = data.base64EncodedString()
            }
        }
        return entry
    }

    private static func readBoundedNoFollow(path: String, maxBytes: Int) -> Data? {
        let fd = Darwin.open(path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }

        var fst = stat()
        guard Darwin.fstat(fd, &fst) == 0,
              (fst.st_mode & S_IFMT) == S_IFREG else {
            return nil
        }
        let actualSize = Int64(fst.st_size)
        guard actualSize >= 0, actualSize <= Int64(FusionDropFilePolicy.maxInlineBase64Bytes) else {
            return nil
        }
        let targetLimit = min(Int(actualSize), maxBytes)
        if targetLimit == 0 {
            return Data()
        }

        var result = Data()
        result.reserveCapacity(targetLimit)
        var buffer = [UInt8](repeating: 0, count: 65_536)
        while result.count < targetLimit {
            let toRead = min(buffer.count, targetLimit - result.count)
            let n = Darwin.read(fd, &buffer, toRead)
            if n > 0 {
                result.append(buffer, count: n)
            } else if n == 0 {
                break
            } else if errno == EINTR {
                continue
            } else {
                return nil
            }
        }
        return result
    }

    private static func resolveMimeType(for url: URL) -> String {
        let ext = url.pathExtension
        if !ext.isEmpty,
           let utType = UTType(filenameExtension: ext),
           let mime = utType.preferredMIMEType,
           !mime.isEmpty {
            return mime
        }
        return "application/octet-stream"
    }
}
