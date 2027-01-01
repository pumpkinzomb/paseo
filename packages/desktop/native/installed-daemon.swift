import AppKit

// A detached subprocess still inherits the updater's macOS responsibility.
// Launch the installed app via Launch Services, with no candidate paths
// or maintenance grants in argv. The caller verifies the signed bundle first.
let home = FileManager.default.homeDirectoryForCurrentUser
let installed = home.appendingPathComponent("Documents/Paseo/Neko Agent.app")
let env = ProcessInfo.processInfo.environment
guard CommandLine.arguments.count == 1,
      installed.resolvingSymlinksInPath().path == installed.path,
      let grant = env["PASEO_INSTALLED_MAINTENANCE_GRANT"], !grant.isEmpty,
      let daemonHome = env["PASEO_HOME"], !daemonHome.isEmpty else { exit(2) }

let config = NSWorkspace.OpenConfiguration()
config.activates = false
config.createsNewApplicationInstance = true
config.addsToRecentItems = false
config.promptsUserIfNeeded = false
config.environment = ["PASEO_INSTALLED_MAINTENANCE_GRANT": grant, "PASEO_HOME": daemonHome]
config.arguments = ["--paseo-start-installed-daemon"]
NSWorkspace.shared.openApplication(at: installed, configuration: config) { app, error in
    guard error == nil, let app = app, app.processIdentifier > 1,
          app.bundleURL?.path == installed.path else { exit(3) }
    print(app.processIdentifier)
    exit(0)
}
dispatchMain()
