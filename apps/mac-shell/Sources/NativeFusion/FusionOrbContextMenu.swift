import Cocoa

/// Builds and presents the native macOS right-click context menu for the Layer-1 corner Spirit Orb.
/// Kept in its own cohesive extension file so `FusionOrbPanelController.swift` stays lean and readable.
extension FusionOrbPanelController {
    func presentContextMenu(
        voiceActive: Bool,
        activeTaskCount: Int
    ) {
        let isZh = actions.currentLocale().lowercased().hasPrefix("zh")
        let menu = NSMenu(title: "Hi0")
        menu.autoenablesItems = false

        let voiceTitle = voiceActive
            ? (isZh ? "结束语音对话  ⌃⌥Space" : "End Voice  ⌃⌥Space")
            : (isZh ? "开始语音对话  ⌃⌥Space" : "Start Voice  ⌃⌥Space")
        let voiceItem = NSMenuItem(title: voiceTitle, action: #selector(handleMenuToggleVoice), keyEquivalent: "")
        voiceItem.target = self
        menu.addItem(voiceItem)

        let composerItem = NSMenuItem(
            title: isZh ? "写一句话…" : "Type a Message…",
            action: #selector(handleMenuQuickComposer),
            keyEquivalent: ""
        )
        composerItem.target = self
        menu.addItem(composerItem)

        let panelTitle = activeTaskCount > 0
            ? (isZh ? "打开 Hi0（\(activeTaskCount) 项进行中）  ⌃⌥K" : "Open Hi0 (\(activeTaskCount) running)  ⌃⌥K")
            : (isZh ? "打开 Hi0  ⌃⌥K" : "Open Hi0  ⌃⌥K")
        let panelItem = NSMenuItem(title: panelTitle, action: #selector(handleMenuOpenPanel), keyEquivalent: "")
        panelItem.target = self
        menu.addItem(panelItem)

        let computerItem = NSMenuItem(
            title: isZh ? "打开 Zero 的电脑" : "Open Zero's Computer",
            action: #selector(handleMenuOpenComputer),
            keyEquivalent: ""
        )
        computerItem.target = self
        menu.addItem(computerItem)

        menu.addItem(.separator())

        let cornerTitle = isZh ? "停靠角落" : "Move to Corner"
        let cornerMenu = NSMenu(title: cornerTitle)
        let cornerOptions: [(FusionCorner, String)] = [
            (.bottomRight, isZh ? "右下角" : "Bottom Right"),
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
        let cornerParent = NSMenuItem(title: cornerTitle, action: nil, keyEquivalent: "")
        cornerParent.submenu = cornerMenu
        menu.addItem(cornerParent)

        let hideOrbItem = NSMenuItem(
            title: isZh ? "隐藏悬浮球" : "Hide Orb",
            action: #selector(handleMenuHideToStandby),
            keyEquivalent: ""
        )
        hideOrbItem.target = self
        menu.addItem(hideOrbItem)

        menu.addItem(.separator())

        let settingsItem = NSMenuItem(
            title: isZh ? "设置…  ⌘," : "Settings…  ⌘,",
            action: #selector(handleMenuOpenSettings),
            keyEquivalent: ""
        )
        settingsItem.target = self
        menu.addItem(settingsItem)

        let quitItem = NSMenuItem(
            title: isZh ? "退出 Hi0" : "Quit Hi0",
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

    @objc private func handleMenuOpenPanel() {
        actions.onOpenPanel("works")
    }

    @objc private func handleMenuOpenComputer() {
        actions.onOpenComputer()
    }

    @objc private func handleMenuSelectCorner(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String {
            setCorner(FusionCorner.parse(raw), notifyWeb: true)
        }
    }

    @objc private func handleMenuHideToStandby() {
        hideToStandby()
    }

    @objc private func handleMenuOpenSettings() {
        actions.onOpenSettings()
    }

    @objc private func handleMenuQuit() {
        actions.onQuit()
    }
}
