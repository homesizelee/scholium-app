import Cocoa
import WebKit
import Darwin

// MARK: - Lightweight Embedded Loopback HTTP Server (Fixed Origin for IndexedDB Persistence)
final class EmbeddedStaticServer {
    let webRoot: URL
    private(set) var port: UInt16 = 18940
    private var listenFD: Int32 = -1
    private var running = false
    private let queue = DispatchQueue(label: "scholium.http.server", attributes: .concurrent)

    init(webRoot: URL) {
        self.webRoot = webRoot
    }

    func start() -> Bool {
        // Prefer fixed port 18940 so WKWebView origin & IndexedDB persist across launches
        for candidate: UInt16 in [18940, 18941, 18942, 0] {
            if bindAndListen(on: candidate) {
                running = true
                acceptLoop()
                return true
            }
        }
        return false
    }

    func stop() {
        running = false
        if listenFD >= 0 {
            close(listenFD)
            listenFD = -1
        }
    }

    private func bindAndListen(on requestedPort: UInt16) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        if fd < 0 { return false }

        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = requestedPort.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if bindRes != 0 {
            close(fd)
            return false
        }

        if listen(fd, 64) != 0 {
            close(fd)
            return false
        }

        var boundAddr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameRes = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &len)
            }
        }
        if nameRes == 0 {
            self.port = UInt16(bigEndian: boundAddr.sin_port)
        } else {
            self.port = requestedPort
        }
        self.listenFD = fd
        return true
    }

    private func acceptLoop() {
        queue.async { [weak self] in
            guard let self = self else { return }
            while self.running && self.listenFD >= 0 {
                var clientAddr = sockaddr_in()
                var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        accept(self.listenFD, $0, &clientLen)
                    }
                }
                if clientFD < 0 {
                    if !self.running { break }
                    continue
                }
                self.queue.async {
                    self.handleClient(fd: clientFD)
                }
            }
        }
    }

    private func handleClient(fd: Int32) {
        defer { close(fd) }
        var buffer = [UInt8](repeating: 0, count: 16384)
        let bytesRead = read(fd, &buffer, buffer.count)
        guard bytesRead > 0 else { return }

        guard let requestStr = String(bytes: buffer[0..<bytesRead], encoding: .utf8),
              let firstLine = requestStr.split(separator: "\r\n", maxSplits: 1).first else {
            return
        }

        let parts = firstLine.split(separator: " ")
        guard parts.count >= 2 else { return }
        let method = String(parts[0])
        let rawTarget = String(parts[1])

        if method == "OPTIONS" {
            sendResponse(fd: fd, status: "204 No Content", contentType: "text/plain", body: Data())
            return
        }

        let pathOnly = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? "/"
        let decodedPath = pathOnly.removingPercentEncoding ?? pathOnly
        var relative = decodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if relative.isEmpty { relative = "index.html" }

        // Prevent path traversal
        let resolved = webRoot.appendingPathComponent(relative).standardizedFileURL
        guard resolved.path.hasPrefix(webRoot.standardizedFileURL.path) else {
            sendResponse(fd: fd, status: "403 Forbidden", contentType: "text/plain", body: Data("Forbidden".utf8))
            return
        }

        var finalURL = resolved
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDir), isDir.boolValue {
            finalURL = resolved.appendingPathComponent("index.html")
        }

        guard let data = try? Data(contentsOf: finalURL) else {
            sendResponse(fd: fd, status: "404 Not Found", contentType: "text/plain", body: Data("Not Found".utf8))
            return
        }

        let mime = mimeType(for: finalURL.pathExtension.lowercased())
        sendResponse(fd: fd, status: "200 OK", contentType: mime, body: method == "HEAD" ? Data() : data)
    }

    private func mimeType(for ext: String) -> String {
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "ico": return "image/x-icon"
        case "webmanifest": return "application/manifest+json; charset=utf-8"
        default: return "application/octet-stream"
        }
    }

    private func sendResponse(fd: Int32, status: String, contentType: String, body: Data) {
        let header = """
        HTTP/1.1 \(status)\r
        Content-Type: \(contentType)\r
        Content-Length: \(body.count)\r
        Cache-Control: no-store, no-cache, must-revalidate\r
        Access-Control-Allow-Origin: *\r
        Connection: close\r
        \r\n
        """
        var responseData = Data(header.utf8)
        responseData.append(body)
        responseData.withUnsafeBytes { ptr in
            guard let base = ptr.baseAddress else { return }
            var totalSent = 0
            while totalSent < responseData.count {
                let sent = write(fd, base.advanced(by: totalSent), responseData.count - totalSent)
                if sent <= 0 { break }
                totalSent += sent
            }
        }
    }
}

// MARK: - Native macOS App Delegate
final class ScholiumAppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var server: EmbeddedStaticServer!

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()

        let webRoot: URL
        if let resURL = Bundle.main.resourceURL?.appendingPathComponent("web"),
           FileManager.default.fileExists(atPath: resURL.appendingPathComponent("index.html").path) {
            webRoot = resURL
        } else {
            // Fallback for direct CLI execution during development
            webRoot = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        }

        server = EmbeddedStaticServer(webRoot: webRoot)
        guard server.start() else {
            let alert = NSAlert()
            alert.messageText = "SCHOLIUM ローカルサーバー起動エラー"
            alert.informativeText = "ローカルポートの確保に失敗しました。"
            alert.runModal()
            NSApp.terminate(nil)
            return
        }

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        config.websiteDataStore = .default()

        let frame = NSRect(x: 0, y: 0, width: 1320, height: 860)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "SCHOLIUM — Deutsch · 한국어 Academic Reading Studio"
        window.minSize = NSSize(width: 780, height: 560)
        window.center()
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(red: 0.08, green: 0.082, blue: 0.09, alpha: 1.0)
        window.titlebarAppearsTransparent = false

        webView = WKWebView(frame: window.contentView!.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.uiDelegate = self
        webView.navigationDelegate = self
        window.contentView?.addSubview(webView)

        if let url = URL(string: "http://127.0.0.1:\(server.port)/index.html") {
            let req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            webView.load(req)
        }

        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        server?.stop()
    }

    // Open external DOI / journal links in default browser
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url,
           let host = url.host,
           host != "127.0.0.1" && host != "localhost" && (url.scheme == "http" || url.scheme == "https") {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    // Native macOS Finder open panel for PDF upload & JSON backup import
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    // Native alert & confirm dialogs
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "SCHOLIUM"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "SCHOLIUM"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "キャンセル")
        alert.beginSheetModal(for: window) { resp in completionHandler(resp == .alertFirstButtonReturn) }
    }

    @objc private func reloadPage() {
        webView?.reload()
    }

    @objc private func triggerSync() {
        webView?.evaluateJavaScript("window.scholiumTriggerSync && window.scholiumTriggerSync()", completionHandler: nil)
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App Menu
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "SCHOLIUM を再読み込み", action: #selector(reloadPage), keyEquivalent: "r")
        appMenu.addItem(withTitle: "今すぐクラウド同期", action: #selector(triggerSync), keyEquivalent: "s")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "SCHOLIUM を終了", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        // Edit Menu (enables Cmd+C, Cmd+V, Cmd+X, Cmd+A inside inputs & PDF paste)
        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "編集")
        editMenu.addItem(withTitle: "取り消す", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "やり直す", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "カット", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "コピー", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "ペースト", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "すべてを選択", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = ScholiumAppDelegate()
app.delegate = delegate
app.run()
