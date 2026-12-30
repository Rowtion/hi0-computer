import Foundation

/// Self-contained HTML used by the mock agent. In the real product these
/// surfaces are the container's Chromium / foot / Wayland apps streamed via
/// wland + display-mux; the prototype stands them in with local WebViews so
/// the *window choreography* can be tested without the runtime.
enum DemoPages {
    static let baseCSS = """
    *{box-sizing:border-box} body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#1d2330;background:#f4f6f9}
    button{font:inherit;cursor:pointer}
    """

    // MARK: Flight search (isolated browser)

    static let flightSearch = """
    <!doctype html><html><head><meta charset="utf-8"><style>
    \(baseCSS)
    header{background:#0f2a4a;color:#fff;padding:14px 28px;display:flex;align-items:center;gap:12px}
    header b{font-size:18px;letter-spacing:.5px} header span{opacity:.6;font-size:12px}
    .url{margin-left:auto;background:rgba(255,255,255,.12);padding:4px 12px;border-radius:999px;font-size:12px;opacity:.85}
    .form{background:#fff;margin:20px 28px;padding:18px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,.06);display:grid;grid-template-columns:1fr 1fr;gap:12px}
    label{font-size:11px;color:#6b7385;display:block;margin-bottom:4px}
    input{width:100%;padding:10px 12px;border:1px solid #d6dbe4;border-radius:9px;font:inherit;outline:none}
    input:focus{border-color:#2f7cf6;box-shadow:0 0 0 3px rgba(47,124,246,.15)}
    .dates{grid-column:1/3;display:flex;gap:6px;flex-wrap:wrap}
    .date{padding:7px 11px;border:1px solid #d6dbe4;border-radius:8px;background:#fff;font-size:12.5px}
    .date.sel{background:#2f7cf6;color:#fff;border-color:#2f7cf6}
    #search{grid-column:1/3;padding:11px;border:0;border-radius:10px;background:#ff7a1a;color:#fff;font-weight:600;font-size:15px}
    .bar{margin:0 28px;display:flex;gap:8px;align-items:center}
    .bar button{border:1px solid #d6dbe4;background:#fff;border-radius:8px;padding:6px 12px;font-size:12.5px}
    .bar button.on{background:#0f2a4a;color:#fff;border-color:#0f2a4a}
    #results{margin:12px 28px 40px;display:grid;gap:10px}
    .flight{background:#fff;border-radius:12px;padding:14px 18px;display:grid;grid-template-columns:120px 1fr 110px;align-items:center;box-shadow:0 1px 4px rgba(0,0,0,.05);transition:transform .2s,box-shadow .2s}
    .flight:hover,.flight.hl{transform:translateY(-1px);box-shadow:0 4px 16px rgba(0,0,0,.10)}
    .air{font-weight:600} .air small{display:block;color:#7a8396;font-weight:400}
    .times{font-size:18px;font-weight:600} .times small{font-size:12px;color:#7a8396;font-weight:400;margin-left:8px}
    .price{text-align:right;font-size:20px;font-weight:700;color:#e2541b} .price small{display:block;font-size:11px;color:#7a8396;font-weight:400}
    .spin{margin:30px auto;width:28px;height:28px;border:3px solid #d6dbe4;border-top-color:#2f7cf6;border-radius:50%;animation:s 0.8s linear infinite}@keyframes s{to{transform:rotate(360deg)}}
    #cal{display:none;margin:12px 28px 40px;background:#fff;border-radius:12px;padding:16px;grid-template-columns:repeat(7,1fr);gap:6px}
    #cal div{padding:10px 0;text-align:center;border-radius:8px;background:#f4f6f9;font-size:12px}
    #cal div b{display:block;font-size:13px;color:#1d2330}
    #cal div.low{background:#e3f7ec} #cal div.low b{color:#178a4c}
    </style></head><body>
    <header><b>SkyFare</b><span>隔离浏览器 · 无本机 Cookie</span><div class="url">https://skyfare.example/search</div></header>
    <div class="form">
      <div><label>出发地</label><input id="from" placeholder="城市或机场"></div>
      <div><label>目的地</label><input id="to" placeholder="城市或机场"></div>
      <div class="dates">\((12 ... 23).map { "<button class=\"date\" data-d=\"\($0)\" onclick=\"this.classList.toggle('sel')\">1月\($0)日</button>" }.joined())</div>
      <button id="search" onclick="runSearch()">搜索航班</button>
    </div>
    <div class="bar" id="bar" style="display:none"><button id="sort-best" class="on">综合</button><button id="sort-price" onclick="sortPrice(this)">价格最低</button><button id="tab-cal" onclick="showCal(this)">价格日历</button></div>
    <div id="results"></div><div id="cal"></div>
    <script>
    const F=[["全日空 NH968","SHA→HND",'08:55','12:40',2460],["东方航空 MU537","SHA→HND",'10:20','14:05',1890],["春秋航空 9C8515","PVG→NRT",'06:35','10:15',1180],["日本航空 JL082","SHA→HND",'13:30','17:10',2680],["吉祥航空 HO1385","PVG→NRT",'15:50','19:40',1560],["国际航空 CA929","PVG→NRT",'18:05','21:55',1720]];
    function card(f){return `<div class="flight"><div class="air">${f[0].split(' ')[0]}<small>${f[0].split(' ')[1]} · ${f[1]}</small></div><div class="times">${f[2]} → ${f[3]}<small>直飞 · 3h45m</small></div><div class="price">¥${f[4]}<small>含税 · 经济舱</small></div></div>`}
    function runSearch(){document.getElementById('results').innerHTML='<div class="spin"></div>';setTimeout(()=>{document.getElementById('results').innerHTML=F.map(card).join('');document.getElementById('bar').style.display='flex'},900)}
    function sortPrice(b){document.querySelectorAll('.bar button').forEach(x=>x.classList.remove('on'));b.classList.add('on');document.getElementById('results').innerHTML=[...F].sort((a,b)=>a[4]-b[4]).map(card).join('')}
    function showCal(b){document.querySelectorAll('.bar button').forEach(x=>x.classList.remove('on'));b.classList.add('on');document.getElementById('results').style.display='none';const c=document.getElementById('cal');c.style.display='grid';const p=[1380,1260,1180,1420,1560,1890,2010,1340,1180,1210,1490,1650,1720,1990];c.innerHTML=p.map((v,i)=>`<div class="${v<1300?'low':''}">1/${12+i}<b>¥${v}</b></div>`).join('')}
    </script></body></html>
    """

    // MARK: Terminal (stand-in for the container's foot terminal)

    static let terminal = """
    <!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#0d1117;color:#c9d1d9;font:13px/1.55 "SF Mono",Menlo,monospace;padding:14px 16px}
    .p{color:#6be6e0}.e{color:#ff7b72}.ok{color:#7ee787}.dim{color:#6e7681}.w{color:#e3b341}
    #cur{display:inline-block;width:8px;height:15px;background:#6be6e0;vertical-align:-2px;animation:b 1s steps(1) infinite}@keyframes b{50%{opacity:0}}
    pre{margin:0;white-space:pre-wrap}
    </style></head><body><pre id="out"><span class="dim">hi0@workshop · 隔离车间 (debian trixie) · 你的本机文件不在这里</span>
    </pre><pre><span class="p">hi0@workshop</span>:<span class="w">~/repo</span>$ <span id="cmd"></span><span id="cur"></span></pre>
    <script>
    const out=document.getElementById('out'),cmd=document.getElementById('cmd');
    window.term={type(c){cmd.textContent+=c;scrollTo(0,1e9)},enter(){out.insertAdjacentHTML('beforeend','<span class="p">hi0@workshop</span>:<span class="w">~/repo</span>$ '+cmd.textContent.replace(/</g,'&lt;')+'\\n');cmd.textContent='';scrollTo(0,1e9)},print(t,c){out.insertAdjacentHTML('beforeend',(c?'<span class="'+c+'">':'')+t.replace(/</g,'&lt;')+(c?'</span>':'')+'\\n');scrollTo(0,1e9)}};
    </script></body></html>
    """

    // MARK: Generic isolated search page

    static func search(query: String) -> String {
        let q = query.replacingOccurrences(of: "<", with: "&lt;")
        let results = (1 ... 6).map { i in
            "<div class=\"r\"><a href=\"#\" onclick=\"return false\">\(q) — 来源 \(i)：深度分析与数据汇总</a><div class=\"u\">https://source\(i).example/\(i * 37)</div><p>关于「\(q)」的第 \(i) 条结果摘要。隔离浏览器中打开，不读取你本机浏览器的任何登录状态或历史记录。</p></div>"
        }.joined()
        return """
        <!doctype html><html><head><meta charset="utf-8"><style>
        \(baseCSS)
        body{background:#fff} .top{padding:18px 28px;border-bottom:1px solid #eceff3;display:flex;gap:14px;align-items:center}
        .logo{font-weight:800;font-size:20px;color:#0f2a4a} #q{flex:1;max-width:560px;padding:10px 16px;border:1px solid #d6dbe4;border-radius:999px;font:inherit}
        .list{padding:10px 28px;max-width:720px} .r{padding:12px 0} .r a{color:#1a4fd6;font-size:16px;text-decoration:none} .r a.v{color:#6a1fb5}
        .u{color:#178a4c;font-size:12px} .r p{margin:4px 0 0;color:#4a5263;font-size:13px}
        </style></head><body><div class="top"><div class="logo">Search</div><input id="q" value=""></div>
        <div class="list">\(results)</div></body></html>
        """
    }

    // MARK: Contrast backdrops (stand-ins for the user's own windows)

    static let backdropWhite = "<html><body style='margin:0;background:#fff;font:15px -apple-system;color:#222;padding:40px'><h1>纯白网页</h1><p>检查胶囊与活跃窗的物理描边在纯白背景上的边界感。</p></body></html>"
    static let backdropIDE = """
    <html><body style='margin:0;background:#1e1f22;color:#bcbec4;font:13px/1.6 Menlo,monospace;padding:24px'>\((1 ... 60).map { "<div><span style='color:#5f6370'>\(String(format: "%3d", $0))</span>  <span style='color:#cf8e6d'>const</span> value\($0) = <span style='color:#6aab73'>\"深色 IDE 背景\"</span>;</div>" }.joined())</body></html>
    """
    static let backdropSaturated = "<html><body style='margin:0;height:100vh;background:conic-gradient(from 30deg,#ff006e,#ffbe0b,#3a86ff,#8338ec,#06d6a0,#ff006e)'></body></html>"

    // MARK: Artifacts

    private static func artifactShell(title: String, body: String) -> String {
        """
        <!doctype html><html><head><meta charset="utf-8"><title>\(title)</title><style>
        \(baseCSS)
        body{background:#f7f8fa;padding:28px 34px} h1{font-size:22px;margin:0 0 4px} .sub{color:#6b7385;font-size:12.5px;margin-bottom:20px}
        .card{background:#fff;border-radius:14px;padding:18px 20px;box-shadow:0 1px 6px rgba(0,0,0,.06);margin-bottom:16px;animation:in .4s ease}
        @keyframes in{from{opacity:0;transform:translateY(6px)}}
        table{width:100%;border-collapse:collapse;font-size:13.5px} th{text-align:left;color:#6b7385;font-weight:500;font-size:12px;padding:6px 8px;border-bottom:1px solid #eceff3}
        td{padding:9px 8px;border-bottom:1px solid #f1f3f6} td.p{font-weight:700;color:#e2541b;text-align:right} th.p{text-align:right}
        .rec{border-left:4px solid #11a3a8} .rec b{color:#0b7d82} .tag{display:inline-block;background:#e6f7f7;color:#0b7d82;border-radius:6px;padding:1px 8px;font-size:12px;margin-right:6px}
        </style></head><body>\(body)</body></html>
        """
    }

    static func flightDashboard(version: Int) -> String {
        let rows = [("春秋航空 9C8515", "PVG→NRT", "06:35", 1180), ("吉祥航空 HO1385", "PVG→NRT", "15:50", 1560), ("国际航空 CA929", "PVG→NRT", "18:05", 1720), ("东方航空 MU537", "SHA→HND", "10:20", 1890), ("全日空 NH968", "SHA→HND", "08:55", 2460), ("日本航空 JL082", "SHA→HND", "13:30", 2680)]
        var body = "<h1>东京机票比价看板</h1><div class=\"sub\">上海 → 东京 · 1月16日–20日 · 由 Hi0 在隔离浏览器中整理 · v\(version)</div>"
        body += "<div class=\"card\"><table><tr><th>航班</th><th>航线</th><th>起飞</th><th class=\"p\">价格</th></tr>" + rows.map { "<tr><td>\($0.0)</td><td>\($0.1)</td><td>\($0.2)</td><td class=\"p\">¥\($0.3)</td></tr>" }.joined() + "</table></div>"
        if version >= 2 {
            let prices = [1380, 1260, 1180, 1420, 1560, 1890, 2010, 1340, 1180, 1210, 1490, 1650]
            let maxP = Double(prices.max()!)
            let bars = prices.enumerated().map { i, p in
                let h = Double(p) / maxP * 120
                return "<g><rect x=\"\(i * 46 + 10)\" y=\"\(140 - h)\" width=\"30\" height=\"\(h)\" rx=\"5\" fill=\"\(p < 1300 ? "#11a3a8" : "#c9d3e0")\"/><text x=\"\(i * 46 + 25)\" y=\"158\" font-size=\"10\" text-anchor=\"middle\" fill=\"#6b7385\">1/\(12 + i)</text></g>"
            }.joined()
            body += "<div class=\"card\"><b>未来两周最低价走势</b><svg viewBox=\"0 0 560 165\" width=\"100%\">\(bars)</svg></div>"
        }
        if version >= 3 {
            body += "<div class=\"card rec\"><b>推荐：</b>1月14日或1月20日出发的春秋航空 9C8515（¥1,180，浦东→成田早班）。若偏好羽田落地，东方航空 MU537（¥1,890）性价比最高。<div style=\"margin-top:8px\"><span class=\"tag\">直飞</span><span class=\"tag\">含税</span><span class=\"tag\">价格 2 分钟前核验</span></div></div>"
        }
        return artifactShell(title: "东京机票比价看板", body: body)
    }

    static func debugReport() -> String {
        artifactShell(title: "排错报告", body: """
        <h1>排错报告：wland-hub 测试间歇失败</h1><div class="sub">在隔离车间复现、定位并验证 · 本机零改动</div>
        <div class="card"><b>现象</b><p>`display-mux.test.ts` 在重连场景下约 1/5 概率失败，报 <code>ECONNRESET</code>。</p></div>
        <div class="card"><b>根因</b><p>上游 WebSocket 关闭时未清理挂起的 viewer ACK 定时器，重连后旧定时器向新连接写入。</p></div>
        <div class="card rec"><b>修复：</b>关闭时取消定时器并以连接 epoch 校验写入。连续 50 次运行全部通过。<div style="margin-top:8px"><span class="tag">1 文件 · +9 −2</span><span class="tag">已验证</span></div></div>
        """)
    }

    static func report(title: String, topic: String) -> String {
        artifactShell(title: title, body: """
        <h1>\(title)</h1><div class="sub">主题：\(topic.replacingOccurrences(of: "<", with: "&lt;")) · 由 Hi0 在隔离车间撰写</div>
        <div class="card"><b>要点</b><ul><li>汇总 6 个来源的关键信息并交叉核验。</li><li>按时间线整理进展与风险。</li><li>给出可执行的下一步建议。</li></ul></div>
        <div class="card rec"><b>结论：</b>这是原型中的模拟产出，用于测试「后台长任务完成 → 不惊扰交付」的节奏。</div>
        """)
    }

    static func handoffSummary(source: String, title: String, headings: [String], paragraphs: [String]) -> String {
        let esc: (String) -> String = { $0.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
        let h = headings.isEmpty ? "<p class=\"sub\">（未找到小标题）</p>" : "<ul>" + headings.prefix(8).map { "<li>\(esc($0))</li>" }.joined() + "</ul>"
        let p = paragraphs.prefix(4).map { "<p>\(esc(String($0.prefix(280))))</p>" }.joined()
        return artifactShell(title: "摘要：\(title)", body: """
        <h1>\(esc(title))</h1><div class="sub">来源：\(esc(source)) · 由你递交，Hi0 在隔离浏览器中读取</div>
        <div class="card"><b>结构</b>\(h)</div><div class="card"><b>开篇内容</b>\(p.isEmpty ? "<p class=\"sub\">（页面没有可提取的段落）</p>" : p)</div>
        """)
    }

    static func fileSummary(name: String, size: Int64, kind: String, preview: String?, imageFile: String?) -> String {
        let esc: (String) -> String = { $0.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
        var body = "<h1>\(esc(name))</h1><div class=\"sub\">由你递交 · 已复制进隔离车间（原文件未被修改） · \(ByteCountFormatter.string(fromByteCount: size, countStyle: .file)) · \(esc(kind))</div>"
        if let imageFile {
            body += "<div class=\"card\"><img src=\"\(esc(imageFile))\" style=\"max-width:100%;border-radius:8px\"></div>"
        }
        if let preview {
            body += "<div class=\"card\"><b>内容预览</b><pre style=\"white-space:pre-wrap;font:12px/1.5 Menlo,monospace\">\(esc(preview))</pre></div>"
        }
        return artifactShell(title: name, body: body)
    }
}
