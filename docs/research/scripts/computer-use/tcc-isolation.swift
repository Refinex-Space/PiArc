// Read-only permission checks in a fresh controller and its ordinary child.
// LaunchServices starts the previously approved, fixed-fixture host independently.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func grants() -> [String: Bool] {
    ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()]
}

func emit(_ object: Any, to url: URL) throws {
    try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
        .write(to: url, options: .withoutOverwriting)
}

let args = Array(CommandLine.arguments.dropFirst())
if args.count == 2 && args[0] == "--ordinary-child" {
    try emit(grants(), to: URL(fileURLWithPath: args[1]))
    exit(0)
}
guard args.count == 2 else { exit(2) }
let computerHost = URL(fileURLWithPath: args[0], isDirectory: true).resolvingSymlinksInPath()
let state = URL(fileURLWithPath: args[1], isDirectory: true)
guard let identity = Bundle(url: computerHost),
      identity.bundleIdentifier == "cn.piarc.spike.computer",
      identity.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String == "1.1.0",
      let ownExecutable = Bundle.main.executableURL else { exit(2) }

let before = grants()
let childOut = state.appendingPathComponent("ordinary-child.json")
let ordinary = Process()
ordinary.executableURL = ownExecutable
ordinary.arguments = ["--ordinary-child", childOut.path]
try ordinary.run()
ordinary.waitUntilExit()
guard ordinary.terminationStatus == 0 else { exit(3) }
let child = try JSONSerialization.jsonObject(with: Data(contentsOf: childOut))
let hostState = state.appendingPathComponent("computer", isDirectory: true)
try FileManager.default.createDirectory(at: hostState, withIntermediateDirectories: false,
                                        attributes: [.posixPermissions: 0o700])
let configuration = NSWorkspace.OpenConfiguration()
configuration.activates = false
configuration.addsToRecentItems = false
configuration.createsNewApplicationInstance = true
configuration.allowsRunningApplicationSubstitution = false
configuration.arguments = ["--user-data-dir=" + hostState.path]
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
var launched: NSRunningApplication?
var launchFailed = false
NSWorkspace.shared.openApplication(at: computerHost, configuration: configuration) { running, error in
    if error == nil && running?.bundleURL?.resolvingSymlinksInPath().path == computerHost.path {
        launched = running
    } else {
        launchFailed = true
    }
}
let deadline = Date().addingTimeInterval(50)
repeat {
    _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.04))
    if launchFailed { exit(4) }
    if launched?.isTerminated == true { break }
} while Date() < deadline
guard launched?.isTerminated == true else { exit(5) }
let hostReport = hostState.appendingPathComponent("spike-result.json")
guard let result = try JSONSerialization.jsonObject(with: Data(contentsOf: hostReport)) as? [String: Any] else {
    exit(6)
}
try emit(["controllerBefore": before, "ordinaryChild": child, "controllerAfter": grants(),
          "computerHost": result], to: state.appendingPathComponent("isolation.json"))
