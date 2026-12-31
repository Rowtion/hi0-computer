import Cocoa

/// Builds and presents the native macOS right-click context menu for the Layer-1 corner Spirit Orb.
/// Kept in its own cohesive extension file so `FusionOrbPanelController.swift` stays lean and readable.
extension FusionOrbPanelController {
    func presentContextMenu(
        voiceActive: Bool,
        liveViewportOpen: Bool,
        activeTaskCount: Int
    ) {
        let isZh = actions.currentLocale().lowercased().hasPrefix("zh")
        let menu = NSMenu(title: "Hi0")
        menu.autoenablesItems = false

        let voiceTitle = voiceActive
            ? (isZh ? "结束语音对话  ⌃⌥Space" : "Stop Voice  ⌃⌥Space")
            : (isZh ? "开始语音对话  ⌃⌥Space" : "Start Voice  ⌃⌥Space")
        let voiceItem = NSMenuItem(title: voiceTitle, action: #selector(handleMenuToggleVoice), keyEquivalent: "")
        voiceItem.target = self
        menu.addItem(voiceItem)

        let composerItem = NSMenuItem(
            title: isZh ? "打字下达指令..." : "Quick Text Command...",
            action: #selector(handleMenuQuickComposer),
            keyEquivalent: ""
        )
        composerItem.target = self
        menu.addItem(composerItem)

        let viewportTitle = liveViewportOpen
            ? (isZh ? "收起实时活跃窗" : "Collapse Live Viewport")
            : (isZh ? "展开实时活跃窗" : "Show Live Viewport")
        let viewportItem = NSMenuItem(title: viewportTitle, action: #selector(handleMenuToggleViewport), keyEquivalent: "")
        viewportItem.target = self
        menu.addItem(viewportItem)

        let panelTitle = activeTaskCount > 0
            ? (isZh ? "打开 Hi0 主窗口（\(activeTaskCount) 个进行中）  ⌃⌥K" : "Open Hi0 Home (\(activeTaskCount) running)  ⌃⌥K")
            : (isZh ? "打开 Hi0 主窗口  ⌃⌥K" : "Open Hi0 Home  ⌃⌥K")
        let panelItem = NSMenuItem(title: panelTitle, action: #selector(handleMenuOpenPanel), keyEquivalent: "")
        panelItem.target = self
        menu.addItem(panelItem)

        menu.addItem(.separator())

        let wakeWordItem = NSMenuItem(
            title: isZh ? "离线语音唤醒「Hi Zero」" : "Offline Wake Word \"Hi Zero\"",
            action: #selector(handleMenuToggleWakeWord),
            keyEquivalent: ""
        )
        wakeWordItem.target = self
        wakeWordItem.state = actions.isWakeWordEnabled() ? .on : .off
        menu.addItem(wakeWordItem)

        let cornerMenu = NSMenu(title: isZh ? "停靠角落" : "Dock Corner")
        let cornerOptions: [(FusionCorner, String)] = [
            (.bottomRight, isZh ? "右下角（推荐）" : "Bottom Right (Recommended)"),
            (.bottomLeft, isZh ? "左下角" : "Bottom Left"),
            (.topLeft, isZh ? "左上角" : "Top Left"),
            (.topRight, isZh ? "右上角" : "Top Right"),
        ]
        for (option, title) in cornerOptions {
            let item = NSMenuItem(title: title, action: #selector(handleMenuSelectCorner(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = option.rawValue
            item.state = (option == corner) ? .on : .off
            cornerMenu.addItem(item)
        }
        let cornerParent = NSMenuItem(title: isZh ? "停靠位置" : "Dock Corner", action: nil, keyEquivalent: "")
        cornerParent.submenu = cornerMenu
        menu.addItem(cornerParent)

        let standbyItem = NSMenuItem(
            title: isZh ? "待机隐藏灵球（按 ⌃⌥Space 随时唤醒）" : "Hide Orb to Standby (⌃⌥Space to Wake)",
            action: #selector(handleMenuHideToStandby),
            keyEquivalent: ""
        )
        standbyItem.target = self
        menu.addItem(standbyItem)

        menu.addItem(.separator())

        let browserItem = NSMenuItem(
            title: isZh ? "打开 ✦ Hi0 隔离浏览器" : "Open ✦ Hi0 Isolated Browser",
            action: #selector(handleMenuOpenBrowser),
            keyEquivalent: ""
        )
        browserItem.target = self
        menu.addItem(browserItem)

        let classicItem = NSMenuItem(
            title: isZh ? "打开经典桌面窗口" : "Open Classic Desktop Window",
            action: #selector(handleMenuOpenClassic),
            keyEquivalent: ""
        )
        classicItem.target = self
        menu.addItem(classicItem)

        let settingsItem = NSMenuItem(
            title: isZh ? "设置..." : "Settings...",
            action: #selector(handleMenuOpenSettings),
            keyEquivalent: ""
        )
        settingsItem.target = self
        menu.addItem(settingsItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: isZh ? "退出 Hi0 Computer" : "Quit Hi0 Computer",
            action: #selector(handleMenuQuit),
            keyEquivalent: ""
        )
        quitItem.target = self
        menu.addItem(quitItem)

        popUpContextMenu(menu)
    }

    @objc private func handleMenuToggleVoice() {
        dispatchCommand(["command": "toggle-voice"])
    }

    @objc private func handleMenuQuickComposer() {
        focusComposer()
        dispatchCommand(["command": "open-composer"])
    }

    @objc private func handleMenuToggleViewport() {
        dispatchCommand(["command": "toggle-viewport"])
    }

    @objc private func handleMenuOpenPanel() {
        actions.onOpenPanel("works")
    }

    @objc private func handleMenuToggleWakeWord() {
        actions.onToggleWakeWord()
    }

    @objc private func handleMenuSelectCorner(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String {
            setCorner(FusionCorner.parse(raw), notifyWeb: true)
        }
    }

    @objc private func handleMenuHideToStandby() {
        hideToStandby()
    }

    @objc private func handleMenuOpenBrowser() {
        actions.onOpenBrowserWindow()
    }

    @objc private func handleMenuOpenClassic() {
        actions.onOpenClassicDesktop()
    }

    @objc private func handleMenuOpenSettings() {
        actions.onOpenSettings()
    }

    @objc private func handleMenuQuit() {
        actions.onQuit()
    }
}
