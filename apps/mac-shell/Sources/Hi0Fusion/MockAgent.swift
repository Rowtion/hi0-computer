import AppKit
import FusionCore
import UniformTypeIdentifiers

/// Scripted stand-in for the real agent. It drives Hi0 windows the same way
/// the runtime would (cursor glide → click / type), honours the arbiter
/// (human input = instant yield) and finishes with an artifact delivery.
@MainActor
final class MockAgent {
    unowned let app: AppController

    init(app: AppController) {
        self.app = app
    }

    // MARK: Primitives

    private func pause(_ seconds: Double) async throws {
        try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        try Task.checkCancellation()
    }

    private func step(_ taskId: String, _ caption: String, _ progress: Double, mood: ZeroOrbMood = .acting) {
        app.state.update(taskId) {
            $0.caption = caption
            $0.progress = progress
            $0.orbMood = mood
        }
        if let wid = app.state.task(taskId)?.activeWindowId, let w = app.windowManager.window(wid) {
            let short = caption.count > 16 ? String(caption.prefix(15)) + "…" : caption
            w.cursor.setActionSummary(short)
        }
    }

    private func moveTo(_ w: FusionWindow, _ selector: String, jitter: CGFloat = 6) async throws {
        try await app.gate(w)
        guard let r = await w.rect(of: selector) else { return }
        w.cursor.setTargetRect(r)
        app.publishTargetRect(w, r)
        let target = CGPoint(x: r.midX + CGFloat.random(in: -jitter ... jitter), y: r.midY + CGFloat.random(in: -min(jitter, r.height / 3) ... min(jitter, r.height / 3)))
        await w.cursor.move(to: target)
        try Task.checkCancellation()
    }

    private func click(_ w: FusionWindow, _ selector: String) async throws {
        try await moveTo(w, selector, jitter: 4)
        try await app.gate(w)
        w.cursor.ripple()
        app.feedClickPulse(w)
        let sel = selector.replacingOccurrences(of: "'", with: "\\'")
        await w.js("(function(){const el=document.querySelector('\(sel)'); if(el){el.focus&&el.focus(); el.click();}})()")
        try await pause(0.25)
    }

    private func type(_ w: FusionWindow, into selector: String, _ text: String) async throws {
        try await click(w, selector)
        let sel = selector.replacingOccurrences(of: "'", with: "\\'")
        for ch in text {
            try await app.gate(w)
            let c = String(ch).replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
            await w.js("(function(){const el=document.querySelector('\(sel)'); el.value+='\(c)'; el.dispatchEvent(new Event('input',{bubbles:true}));})()")
            try await pause(Double.random(in: 0.05 ... 0.12))
        }
    }

    private func termType(_ w: FusionWindow, _ command: String) async throws {
        for ch in command {
            try await app.gate(w)
            let c = String(ch).replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
            await w.js("term.type('\(c)')")
            try await pause(Double.random(in: 0.03 ... 0.08))
        }
        try await pause(0.2)
        await w.js("term.enter()")
    }

    private func termPrint(_ w: FusionWindow, _ lines: [(String, String)], delay: Double = 0.12) async throws {
        for (text, cls) in lines {
            try await app.gate(w)
            let t = text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
            await w.js("term.print('\(t)','\(cls)')")
            try await pause(delay)
        }
    }

    private func scroll(_ w: FusionWindow, by dy: Int) async throws {
        try await app.gate(w)
        await w.js("window.scrollBy({top:\(dy),behavior:'smooth'})")
        let b = w.webView.bounds
        await w.cursor.move(to: CGPoint(x: b.width * CGFloat.random(in: 0.35 ... 0.65), y: b.height * CGFloat.random(in: 0.4 ... 0.7)))
        try await pause(0.5)
    }

    private func writeArtifact(_ id: String, _ html: String) -> URL {
        let dir = FusionPaths.artifacts.appendingPathComponent(id, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("index.html")
        try? html.data(using: .utf8)?.write(to: file, options: .atomic)
        return file
    }

    /// Opens an artifact window parked, lets the agent "build" it with hot
    /// edits visible in the live viewport, then hands it to delivery.
    private func buildArtifact(_ taskId: String, title: String, versions: [(String, String)], progressFrom: Double) async throws -> FusionWindow {
        let artifactId = "\(Int(Date().timeIntervalSince1970))-\(taskId.prefix(6))"
        var file = writeArtifact(artifactId, versions[0].1)
        let w = app.openWindow(taskId: taskId, role: .artifact, size: CGSize(width: 860, height: 640))
        w.load(url: file)
        await w.waitLoaded()
        try await app.drive(w) {
            let b = w.webView.bounds
            w.cursor.jump(to: CGPoint(x: b.width * 0.5, y: b.height * 0.3))
            for (i, version) in versions.enumerated() {
                let p = progressFrom + (0.98 - progressFrom) * Double(i + 1) / Double(versions.count)
                step(taskId, version.0, p, mood: .thinking)
                if i > 0 {
                    file = writeArtifact(artifactId, version.1)
                }
                try await pause(0.6)
                try await moveTo(w, "h1")
                try await pause(0.4)
                try await moveTo(w, ".card:last-of-type")
                try await pause(0.9)
            }
        }
        app.state.update(taskId) {
            $0.artifactWindowId = w.fusionId
            $0.artifactTitle = title
        }
        _ = file
        return w
    }

    // MARK: Scenarios

    func runFlight(taskId: String) async throws {
        step(taskId, "打开隔离浏览器 · skyfare.example", 0.04)
        let w = app.openWindow(taskId: taskId, role: .browser)
        w.load(html: DemoPages.flightSearch)
        await w.waitLoaded()
        try await app.drive(w) {
            w.cursor.jump(to: CGPoint(x: 140, y: 40))
            try await pause(0.6)
            step(taskId, "填写出发地：上海", 0.1)
            try await type(w, into: "#from", "上海虹桥 SHA")
            step(taskId, "填写目的地：东京", 0.18)
            try await type(w, into: "#to", "东京羽田 HND")
            step(taskId, "选择日期 1/16 – 1/20", 0.25)
            try await click(w, ".date[data-d='16']")
            try await click(w, ".date[data-d='20']")
            step(taskId, "搜索航班…", 0.32)
            try await click(w, "#search")
            try await pause(1.3)
            step(taskId, "逐个对比 6 个直飞航班", 0.42, mood: .scanning)
            for i in 1 ... 4 {
                try await moveTo(w, ".flight:nth-child(\(i)) .price")
                await w.js("document.querySelectorAll('.flight').forEach((e,j)=>e.classList.toggle('hl',j==\(i - 1)))")
                try await pause(0.55)
            }
            step(taskId, "按价格排序", 0.5, mood: .acting)
            try await click(w, "#sort-price")
            try await pause(0.8)
            step(taskId, "查看价格日历，寻找低价日", 0.58, mood: .scanning)
            try await click(w, "#tab-cal")
            for sel in ["#cal div:nth-child(3)", "#cal div:nth-child(9)", "#cal div:nth-child(13)"] {
                try await moveTo(w, sel)
                try await pause(0.5)
            }
        }
        let artifact = try await buildArtifact(taskId, title: "东京机票比价看板", versions: [
            ("整理比价看板：航班对比表", DemoPages.flightDashboard(version: 1)),
            ("热改看板：加入价格走势图", DemoPages.flightDashboard(version: 2)),
            ("热改看板：写入推荐结论", DemoPages.flightDashboard(version: 3)),
        ], progressFrom: 0.66)
        app.deliver(taskId: taskId, window: artifact, title: "东京机票比价看板")
    }

    func runDebug(taskId: String) async throws {
        step(taskId, "启动隔离终端", 0.04)
        let t1 = app.openWindow(taskId: taskId, role: .terminal, size: CGSize(width: 820, height: 520))
        t1.load(html: DemoPages.terminal)
        await t1.waitLoaded()
        try await app.drive(t1) {
            let b = t1.webView.bounds
            t1.cursor.jump(to: CGPoint(x: b.width * 0.3, y: b.height * 0.5))
            step(taskId, "复现：运行 wland-hub 测试", 0.12)
            try await termType(t1, "pnpm --filter @hi0/wland-hub test display-mux")
            try await termPrint(t1, [
                (" RUN  v3.2.4 packages/wland-hub", "dim"),
                (" ✓ display-mux > splits stream v2 frames (3 ms)", "ok"),
                (" ✓ display-mux > forwards commits to viewers (5 ms)", "ok"),
                (" × display-mux > reconnect keeps viewer acks ordered", "e"),
                ("   Error: write ECONNRESET", "e"),
                ("    at DisplayMux.flushViewerAcks (src/display-mux.ts:571:18)", "dim"),
                (" Tests  1 failed | 2 passed (3)", "w"),
            ])
            step(taskId, "定位：搜索 ECONNRESET 相关代码", 0.3, mood: .scanning)
            try await termType(t1, "rg -n \"stillAlive|ackTimer\" packages/wland-hub/src/display-mux.ts")
            try await termPrint(t1, [
                ("566:      const timer = setTimeout(() => {", ""),
                ("571:        if (!stillAlive || stillAlive.ws.readyState !== WebSocket.OPEN) {", ""),
                ("604:    this.upstream?.close();", ""),
            ])
        }
        step(taskId, "开第二个终端跟踪运行日志", 0.42)
        let t2 = app.openWindow(taskId: taskId, role: .terminal, size: CGSize(width: 760, height: 460))
        t2.load(html: DemoPages.terminal)
        await t2.waitLoaded()
        try await app.drive(t2) {
            t2.cursor.jump(to: CGPoint(x: 200, y: 120))
            try await termType(t2, "tail -f ~/.hi0/logs/hub.log | rg display-mux")
            try await termPrint(t2, [
                ("[18:02:11] display-mux upstream closed (code 1006)", "w"),
                ("[18:02:11] display-mux reconnect epoch=7", "dim"),
                ("[18:02:11] display-mux ack timer fired for epoch=6 → stale viewer", "e"),
            ], delay: 0.4)
        }
        try await app.drive(t1) {
            step(taskId, "修复：关闭时清理 ACK 定时器并校验 epoch", 0.6)
            try await termType(t1, "git apply /tmp/hi0-fix-ack-epoch.patch && git diff --stat")
            try await termPrint(t1, [(" packages/wland-hub/src/display-mux.ts | 11 ++++++++---", ""), (" 1 file changed, 9 insertions(+), 2 deletions(-)", "dim")])
            step(taskId, "验证：连续运行 50 次", 0.72)
            try await termType(t1, "for i in $(seq 50); do pnpm --filter @hi0/wland-hub test display-mux -s || break; done")
            try await termPrint(t1, [(" ✓ 50/50 runs passed", "ok")], delay: 0.8)
        }
        let artifact = try await buildArtifact(taskId, title: "排错报告", versions: [("撰写排错报告", DemoPages.debugReport())], progressFrom: 0.8)
        app.deliver(taskId: taskId, window: artifact, title: "排错报告")
    }

    func runResearch(taskId: String, topic: String, artifactTitle: String) async throws {
        step(taskId, "在隔离浏览器中检索", 0.06)
        let w = app.openWindow(taskId: taskId, role: .browser)
        w.load(html: DemoPages.search(query: topic))
        await w.waitLoaded()
        try await app.drive(w) {
            w.cursor.jump(to: CGPoint(x: 300, y: 30))
            try await type(w, into: "#q", topic)
            step(taskId, "浏览检索结果", 0.3)
            for i in 1 ... 4 {
                try await click(w, ".r:nth-child(\(i)) a")
                await w.js("document.querySelectorAll('.r a')[\(i - 1)].classList.add('v')")
            step(taskId, "阅读来源 \(i)/4", 0.3 + Double(i) * 0.08, mood: .scanning)
                try await pause(0.7)
            }
        }
        let artifact = try await buildArtifact(taskId, title: artifactTitle, versions: [("撰写：\(artifactTitle)", DemoPages.report(title: artifactTitle, topic: topic))], progressFrom: 0.7)
        app.deliver(taskId: taskId, window: artifact, title: artifactTitle)
    }

    /// Human handed a URL to the capsule: read it in the isolated browser.
    func runURLHandoff(taskId: String, url: URL) async throws {
        step(taskId, "在隔离浏览器中打开你递交的网址", 0.08)
        let w = app.openWindow(taskId: taskId, role: .browser)
        w.load(url: url)
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await w.waitLoaded() }
            group.addTask { try? await Task.sleep(nanoseconds: 10_000_000_000) }
            await group.next()
            group.cancelAll()
        }
        var title = url.host ?? url.absoluteString
        var headings: [String] = []
        var paragraphs: [String] = []
        try await app.drive(w) {
            w.cursor.jump(to: CGPoint(x: 240, y: 80))
            step(taskId, "通读页面", 0.3)
            for i in 0 ..< 4 {
                try await scroll(w, by: 420)
            step(taskId, "通读页面 \(i + 1)/4", 0.3 + Double(i) * 0.1, mood: .scanning)
            }
            if let t = await w.js("document.title") as? String, !t.isEmpty { title = t }
            headings = await w.js("[...document.querySelectorAll('h1,h2,h3')].map(e=>e.innerText.trim()).filter(Boolean).slice(0,12)") as? [String] ?? []
            paragraphs = await w.js("[...document.querySelectorAll('p')].map(e=>e.innerText.trim()).filter(t=>t.length>40).slice(0,6)") as? [String] ?? []
        }
        let artifact = try await buildArtifact(taskId, title: "摘要：\(title)", versions: [("整理摘要", DemoPages.handoffSummary(source: url.absoluteString, title: title, headings: headings, paragraphs: paragraphs))], progressFrom: 0.75)
        app.deliver(taskId: taskId, window: artifact, title: "摘要：\(title)")
    }

    /// Human handed a file: copy it into the workshop (never touch the original).
    func runFileHandoff(taskId: String, file: URL) async throws {
        step(taskId, "把文件复制进隔离车间", 0.1)
        let artifactId = "\(Int(Date().timeIntervalSince1970))-\(taskId.prefix(6))"
        let dir = FusionPaths.artifacts.appendingPathComponent(artifactId, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let copy = dir.appendingPathComponent(file.lastPathComponent)
        try? FileManager.default.copyItem(at: file, to: copy)
        try await pause(0.8)
        let values = try? copy.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
        let type = values?.contentType
        let size = Int64(values?.fileSize ?? 0)
        var preview: String?
        if type?.conforms(to: .text) == true || type?.conforms(to: .sourceCode) == true, let h = try? FileHandle(forReadingFrom: copy) {
            preview = String(decoding: h.readData(ofLength: 4096), as: UTF8.self)
            try? h.close()
        }
        let isImage = type?.conforms(to: .image) == true
        step(taskId, "分析文件内容", 0.5)
        try await pause(1.0)
        let html = DemoPages.fileSummary(name: file.lastPathComponent, size: size, kind: type?.localizedDescription ?? "文件", preview: preview, imageFile: isImage ? copy.lastPathComponent : nil)
        let index = dir.appendingPathComponent("index.html")
        try? html.data(using: .utf8)?.write(to: index, options: .atomic)
        let w = app.openWindow(taskId: taskId, role: .artifact, size: CGSize(width: 820, height: 600))
        w.load(url: index)
        await w.waitLoaded()
        try await app.drive(w) {
            let b = w.webView.bounds
            w.cursor.jump(to: CGPoint(x: b.width * 0.5, y: b.height * 0.3))
            step(taskId, "整理结论", 0.85)
            try await moveTo(w, "h1")
            try await pause(0.8)
        }
        app.state.update(taskId) {
            $0.artifactWindowId = w.fusionId
            $0.artifactTitle = file.lastPathComponent
        }
        app.deliver(taskId: taskId, window: w, title: file.lastPathComponent)
    }
}
