// Passive scene measurements and application-owned postconditions for the native spike.
import AppKit

func emit(_ event: [String: Any]) {
    do {
        var line = try JSONSerialization.data(withJSONObject: event)
        line.append(10)
        try FileHandle.standardOutput.write(contentsOf: line)
    } catch { exit(1) }
}

final class Pad: NSView {
    private var offset: CGFloat = 0
    private var handleX: CGFloat = 20
    override func draw(_ rect: NSRect) {
        NSColor(srgbRed: 0, green: 0.6, blue: 0.3, alpha: 1).setFill()
        bounds.fill()
        NSColor.white.setFill()
        NSRect(x: handleX, y: 5 + offset, width: 12, height: 12).fill()
    }
    override func scrollWheel(with event: NSEvent) {
        if event.scrollingDeltaY != 0 {
            offset = offset == 0 ? 8 : 0
            needsDisplay = true
            emit(["scrollChanged": true])
        }
    }
    override func mouseDown(with event: NSEvent) {}
    override func mouseDragged(with event: NSEvent) {
        let x = convert(event.locationInWindow, from: nil).x
        if bounds.contains(NSPoint(x: x, y: 5)), abs(x - handleX) > 4 {
            handleX = x
            needsDisplay = true
            emit(["dragChanged": true])
        }
    }
}

final class Fixture: NSObject {
    var clicks = 0
    let field = NSTextField(frame: NSRect(x: 16, y: 99, width: 268, height: 27))
    var textMatched = false
    @objc func increment() {
        clicks += 1
        emit(["clicks": clicks])
    }
    @objc func wrongWindow() { emit(["decoyChanged": true]) }
    func sampleText() {
        if !textMatched && field.stringValue == "原生窗口" {
            textMatched = true
            emit(["textMatched": true])
        }
    }
}

let label = CommandLine.arguments[1]
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
let window = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 320, height: 195),
                      styleMask: [.titled], backing: .buffered, defer: false)
window.title = label
let button = NSButton(title: label, target: fixture, action: #selector(Fixture.increment))
button.frame = NSRect(x: 16, y: 145, width: 285, height: 30)
window.contentView?.addSubview(button)
fixture.field.setAccessibilityLabel(label + "-field")
window.contentView?.addSubview(fixture.field)
window.contentView?.addSubview(Pad(frame: NSRect(x: 16, y: 15, width: 280, height: 66)))

let decoy = NSWindow(contentRect: NSRect(x: 390, y: 40, width: 320, height: 195),
                     styleMask: [.titled], backing: .buffered, defer: false)
decoy.title = "Fixture control window"
let decoyButton = NSButton(title: label + "-decoy", target: fixture, action: #selector(Fixture.wrongWindow))
decoyButton.frame = button.frame
decoy.contentView?.addSubview(decoyButton)
app.finishLaunching()
decoy.orderBack(nil)
window.orderBack(nil)
let originPointer = NSEvent.mouseLocation
let originFront = NSWorkspace.shared.frontmostApplication?.processIdentifier
var cursorMoved = false
var frontChanged = false
var fixtureActivated = false
let observer = NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { note in
    if let activated = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
       activated.processIdentifier == ProcessInfo.processInfo.processIdentifier {
        fixtureActivated = true
        emit(["fixtureActivated": true])
    }
}
Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in
    fixture.sampleText()
    if !cursorMoved && NSEvent.mouseLocation != originPointer {
        cursorMoved = true
        emit(["pointerChanged": true])
    }
    if !frontChanged && NSWorkspace.shared.frontmostApplication?.processIdentifier != originFront {
        frontChanged = true
        emit(["frontChanged": true])
    }
}
let display = window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
emit(["windowId": window.windowNumber, "decoyId": decoy.windowNumber,
      "pointWidth": window.frame.width, "pointHeight": window.frame.height,
      "backingScale": window.backingScaleFactor, "displayId": display?.uint32Value ?? 0,
      "probeStartedInBackground": originFront != ProcessInfo.processInfo.processIdentifier])
DispatchQueue.main.asyncAfter(deadline: .now() + 45) { app.terminate(nil) }
app.run()
