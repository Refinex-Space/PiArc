import AppKit
import Foundation
// Observe activation and aggregate pointer-event counts. No key content, coordinates or unrelated app names.
let args = Array(CommandLine.arguments.dropFirst())
guard args.count == 6 else {exit(2)}
let child = Process()
child.executableURL = URL(fileURLWithPath: args[0])
child.arguments = Array(args[1...3])
let out = URL(fileURLWithPath: args[4])
guard FileManager.default.createFile(atPath: out.path, contents: nil) else {exit(3)}
let output = try FileHandle(forWritingTo: out)
child.standardOutput = output
let initial = NSWorkspace.shared.frontmostApplication?.processIdentifier
let started = ProcessInfo.processInfo.systemUptime
var events: [[String: Any]] = []
var last: pid_t? = -1
func sample(_ running: NSRunningApplication?, _ from: String) {
    let pid = running?.processIdentifier
    guard pid != last else {return}
    last = pid
    let role: String
    switch running?.bundleIdentifier {
    case "cn.piarc.spike.fixture": role = "fixture"
    case "cn.piarc.spike.paired-computer", "cn.piarc.spike.selfbuilt-computer": role = "broker"
    case "cn.piarc.spike.paired-controller", "cn.piarc.spike.selfbuilt-controller": role = "controller"
    default:
        if pid == nil {role = "none"}
        else if running?.executableURL?.lastPathComponent == "cua-driver" {role = "driver"}
        else if pid == initial {role = "initial"}
        else {role = "other"}
    }
    events.append(["ms": Int((ProcessInfo.processInfo.systemUptime-started)*1000), "role": role, "source": from])
}
sample(NSWorkspace.shared.frontmostApplication, "poll")
let token = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { n in
    sample(n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication, "notification")
}
let mouseTypes: [CGEventType] = [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]
func pointerCounts() -> [UInt32] {
    mouseTypes.map { CGEventSource.counterForEventType(.hidSystemState, eventType: $0) }
}
let counters = pointerCounts()
try child.run()
while child.isRunning {
    _ = RunLoop.current.run(mode:.default,before:Date().addingTimeInterval(0.008))
    sample(NSWorkspace.shared.frontmostApplication,"poll")
}
child.waitUntilExit()
try output.close()
let deltas = zip(pointerCounts(), counters).map { UInt64($0 &- $1) }
let witness: [String: Any] = ["frontmost": events, "hidPointerEventCount": deltas.reduce(0, +)]
try JSONSerialization.data(withJSONObject: witness).write(to: URL(fileURLWithPath: args[5]))
exit(child.terminationStatus)
