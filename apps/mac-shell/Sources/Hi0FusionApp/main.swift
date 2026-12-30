import Hi0Fusion

@MainActor
private func runApp() {
    Hi0FusionMain.run()
}

MainActor.assumeIsolated {
    runApp()
}
