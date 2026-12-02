// A paired, fixture-only spike. Both peers bind code identity before exchanging application data.
import AppKit
import Darwin
import Foundation

enum ProbeFailure: Error { case invalidInput, unavailable, peerDenied, invalidEvidence }
typealias Object = [String: Any]
let fm = FileManager.default
let bundle = Bundle.main
let argv = Array(CommandLine.arguments.dropFirst())

func readLine(_ handle: FileHandle, maximum: Int) throws -> Data {
    var data = Data()
    while data.count < maximum {
        guard let next = try handle.read(upToCount: 1), !next.isEmpty else { throw ProbeFailure.invalidEvidence }
        if next.first == 10 { return data }
        data.append(next)
    }
    throw ProbeFailure.invalidEvidence
}

func decode(_ data: Data) throws -> Object {
    guard let obj = try JSONSerialization.jsonObject(with: data) as? Object else { throw ProbeFailure.invalidEvidence }
    return obj
}

func fixtureReport() throws -> Object {
    guard let resources = bundle.resourceURL else { throw ProbeFailure.invalidInput }
    let marker = "PiArcFixture-" + UUID().uuidString
    let state = fm.temporaryDirectory.appendingPathComponent("piarc-fixture-" + UUID().uuidString)
    try fm.createDirectory(at: state, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? fm.removeItem(at: state) }
    let environment = ["HOME": state.path, "TMPDIR": state.path, "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"]
    let fixture = Process(), lines = Pipe()
    fixture.executableURL = resources.appendingPathComponent("Fixture.app/Contents/MacOS/Fixture")
    fixture.environment = environment
    fixture.arguments = [marker]
    fixture.standardOutput = lines
    fixture.standardInput = FileHandle.nullDevice
    fixture.standardError = FileHandle.nullDevice
    try fixture.run()
    defer {
        if fixture.isRunning { fixture.terminate() }
        fixture.waitUntilExit()
    }
    let ready = try readLine(lines.fileHandleForReading, maximum: 2048)
    let scene = try decode(ready)
    guard let window = scene["windowId"] as? Int, window > 0,
          let sceneString = String(data: ready, encoding: .utf8) else { throw ProbeFailure.invalidEvidence }
    let client = Process(), output = Pipe()
    client.executableURL = resources.appendingPathComponent("piarc_probe")
    client.arguments = [resources.appendingPathComponent("cua-driver").path, state.path,
                        String(fixture.processIdentifier), String(window), marker, sceneString]
    client.environment = environment
    client.standardInput = FileHandle.nullDevice
    client.standardOutput = output
    client.standardError = FileHandle.nullDevice
    try client.run()
    defer {
        if client.isRunning { client.terminate() }
        client.waitUntilExit()
    }
    var data = Data()
    while let part = try output.fileHandleForReading.read(upToCount: 65536), !part.isEmpty {
        guard data.count + part.count <= 1024 * 1024 else { throw ProbeFailure.invalidEvidence }
        data.append(part)
    }
    client.waitUntilExit()
    guard client.terminationStatus == 0 else { throw ProbeFailure.invalidEvidence }
    var result = try decode(data)
    result.removeValue(forKey: "privateWorkerPid")
    if let encoded = result.removeValue(forKey: "fixturePng") as? String,
       let png = Data(base64Encoded: encoded), let bitmap = NSBitmapImageRep(data: png),
       let frame = result["frame"] as? Object, let scale = frame["fixtureScale"] as? Double,
       bitmap.pixelsWide == frame["width"] as? Int, bitmap.pixelsHigh == frame["height"] as? Int {
        // Sample the known green pad at the same PNG row and column as the Electron witness.
        let color = bitmap.colorAt(x: Int(80 * scale), y: bitmap.pixelsHigh - Int(45 * scale))?.usingColorSpace(.sRGB)
        result["pixelMatches"] = color.map { $0.greenComponent > 0.37 && $0.greenComponent > 1.4 * $0.blueComponent
            && $0.greenComponent > 2 * $0.redComponent } ?? false
    }
    Thread.sleep(forTimeInterval: 0.25)
    fixture.terminate()
    fixture.waitUntilExit()
    let rest = try lines.fileHandleForReading.readToEnd() ?? Data()
    var witness: Object = ["clicks": 0, "textMatched": false, "dragChanged": false, "scrollChanged": false,
                           "decoyChanged": false, "frontChanged": false, "pointerChanged": false, "fixtureActivated": false]
    for line in rest.split(separator: 10) {
        let event = try decode(Data(line))
        for (key, value) in event where witness[key] != nil { witness[key] = value }
    }
    result["fixture"] = witness
    result["initiallyBackground"] = scene["probeStartedInBackground"]
    result["hostAX"] = AXIsProcessTrusted()
    result["hostScreen"] = CGPreflightScreenCaptureAccess()
    return result
}

func broker() throws {
    guard argv.count == 1, let expected = bundle.object(forInfoDictionaryKey: "PiArcFixtureControllerCDHash") as? String
    else { throw ProbeFailure.invalidInput }
    let fd = piarc_peer_connect(argv[0])
    guard fd >= 0 else { throw ProbeFailure.unavailable }
    let peer = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    guard piarc_peer_authorized(fd, expected) else { throw ProbeFailure.peerDenied }
    guard try readLine(peer, maximum: 32) == Data("run-owned-fixture".utf8) else { throw ProbeFailure.invalidInput }
    var response = try JSONSerialization.data(withJSONObject: fixtureReport())
    guard response.count < 16384 else { throw ProbeFailure.invalidEvidence }
    response.append(10)
    try peer.write(contentsOf: response)
}

func controller() throws {
    // This controller can only run a built-in fixture, and has no action forwarding API.
    guard argv.count == 3 else { throw ProbeFailure.invalidInput }
    let computer = URL(fileURLWithPath: argv[0], isDirectory: true)
    let expected = argv[1], state = URL(fileURLWithPath: argv[2], isDirectory: true)
    guard let expectedID = bundle.object(forInfoDictionaryKey: "PiArcFixtureBrokerID") as? String,
          Bundle(url: computer)?.bundleIdentifier == expectedID else {
        throw ProbeFailure.invalidInput
    }
    let address = state.appendingPathComponent("control.sock")
    let listener = piarc_peer_listen(address.path)
    guard listener >= 0 else { throw ProbeFailure.unavailable }
    defer { close(listener) }
    let opener = Process()
    opener.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    opener.arguments = ["-n", "-g", computer.path, "--args", address.path]
    try opener.run()
    opener.waitUntilExit()
    guard opener.terminationStatus == 0 else { throw ProbeFailure.unavailable }
    let fd = accept(listener, nil, nil)
    guard fd >= 0 else { throw ProbeFailure.unavailable }
    let peer = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    guard piarc_peer_authorized(fd, expected) else { throw ProbeFailure.peerDenied }
    try peer.write(contentsOf: Data("run-owned-fixture\n".utf8))
    let result = try decode(readLine(peer, maximum: 16384))
    let envelope: Object = ["controllerAX": AXIsProcessTrusted(), "controllerScreen": CGPreflightScreenCaptureAccess(),
                            "peerAuthenticated": true, "result": result]
    try JSONSerialization.data(withJSONObject: envelope, options: [.sortedKeys, .prettyPrinted])
        .write(to: state.appendingPathComponent("paired.json"), options: .withoutOverwriting)
}

signal(SIGPIPE, SIG_IGN)
alarm(45)
do {
    switch bundle.bundleIdentifier {
    case "cn.piarc.spike.paired-controller", "cn.piarc.spike.selfbuilt-controller": try controller()
    case "cn.piarc.spike.paired-computer", "cn.piarc.spike.selfbuilt-computer": try broker()
    default: throw ProbeFailure.invalidInput
    }
} catch {
    // Only fixed error classes leave a failed run.
    exit(error is ProbeFailure ? 2 : 3)
}
