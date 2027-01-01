import AppKit
import AquamanKit

let app = NSApplication.shared
// One icon per person: a second start brings the first one forward.
if let id = Bundle.main.bundleIdentifier,
  let other = NSRunningApplication.runningApplications(withBundleIdentifier: id).first(where: {
    $0 != .current
  })
{
  if let url = other.bundleURL {
    NSWorkspace.shared.openApplication(at: url, configuration: .init()) { _, _ in exit(0) }
    RunLoop.main.run(until: Date() + 3)
  }
  exit(0)
}
app.setActivationPolicy(.accessory)
let delegate = MainActor.assumeIsolated {
  MenuBarApp(
    store: Store(
      // A build from the repository names its own command; a released one finds the installed one.
      tool: CommandLineTool(
        path: Bundle.main.object(forInfoDictionaryKey: "AquamanCommand") as? String,
        bundled: Bundle.main.resourceURL?.appendingPathComponent("engine/bin/aquaman").path),
      appVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
  )
}
app.delegate = delegate
app.run()
