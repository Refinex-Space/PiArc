// Sets the main display's mode on a CI runner (macOS runners start at 1024 × 768, smaller than
// the windows L4 opens): `xcrun swift scripts/ci/display-mode.swift 1920 1080`. CoreGraphics
// only, so CI installs nothing for it. Never run it on a workstation: it changes the display.
import CoreGraphics
import Foundation

let args = CommandLine.arguments
guard args.count == 3, let width = Int(args[1]), let height = Int(args[2]) else {
  FileHandle.standardError.write("usage: display-mode.swift <width> <height>\n".data(using: .utf8)!)
  exit(2)
}
let display = CGMainDisplayID()
let options = [kCGDisplayShowDuplicateLowResolutionModes: kCFBooleanTrue] as CFDictionary
let modes = (CGDisplayCopyAllDisplayModes(display, options) as? [CGDisplayMode]) ?? []
guard let mode = modes.first(where: { $0.width == width && $0.height == height }) else {
  let offered = modes.map { "\($0.width)x\($0.height)" }.joined(separator: " ")
  FileHandle.standardError.write("no \(width)x\(height) mode; offered: \(offered)\n".data(using: .utf8)!)
  exit(1)
}
var config: CGDisplayConfigRef?
CGBeginDisplayConfiguration(&config)
CGConfigureDisplayWithDisplayMode(config, display, mode, nil)
let result = CGCompleteDisplayConfiguration(config, .permanently)
print("main display: \(CGDisplayPixelsWide(display))x\(CGDisplayPixelsHigh(display)) (result \(result.rawValue))")
exit(result == .success ? 0 : 1)
