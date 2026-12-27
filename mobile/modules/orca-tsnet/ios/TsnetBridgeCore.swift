import Darwin
import Foundation
import TailscaleKit

private struct TsnetLogSink: LogSink {
  let fd: Int32
  var logFileHandle: Int32? { fd }
  func log(_ message: String) {}
}

private func makeNSError(_ message: String, code: Int = 1) -> NSError {
  NSError(domain: "OrcaTsnet", code: code, userInfo: [NSLocalizedDescriptionKey: message])
}

private func setNoSigPipe(_ fd: Int32) {
  var one: Int32 = 1
  _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
}

private func setTcpNoDelay(_ fd: Int32) {
  var one: Int32 = 1
  _ = setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
}

// Owns both fds once a pair is formed: closeBoth() is the only function that closes them.
private final class BridgeCloser {
  private let lock = NSLock()
  private var closed = false
  private let fdA: Int32
  private let fdB: Int32
  private let onClose: () -> Void

  init(fdA: Int32, fdB: Int32, onClose: @escaping () -> Void) {
    self.fdA = fdA
    self.fdB = fdB
    self.onClose = onClose
  }

  func closeBoth() {
    lock.lock()
    if closed {
      lock.unlock()
      return
    }
    closed = true
    lock.unlock()
    _ = Darwin.close(fdA)
    _ = Darwin.close(fdB)
    onClose()
  }
}

private func startPipeBridge(fdA: Int32, fdB: Int32, closer: BridgeCloser) {
  let bufferSize = 32 * 1024
  for (src, dst) in [(fdA, fdB), (fdB, fdA)] {
    DispatchQueue.global(qos: .userInitiated).async {
      let buf = UnsafeMutableRawPointer.allocate(byteCount: bufferSize, alignment: 1)
      defer { buf.deallocate() }
      while true {
        let n = Darwin.read(src, buf, bufferSize)
        if n <= 0 {
          break
        }
        var written = 0
        var failed = false
        while written < n {
          let w = Darwin.write(dst, buf.advanced(by: written), n - written)
          if w <= 0 {
            failed = true
            break
          }
          written += w
        }
        if failed {
          break
        }
      }
      closer.closeBoth()
    }
  }
}

private final class LoopbackForwarder {
  let key: String
  let targetHost: String
  let targetPort: Int
  let localPort: Int
  private let listenFd: Int32
  private let lock = NSLock()
  private var closed = false
  private var pendingClientFds: Set<Int32> = []
  private var bridges: [UUID: BridgeCloser] = [:]
  private let core: TsnetBridgeCore

  init?(key: String, host: String, port: Int, core: TsnetBridgeCore) {
    self.key = key
    self.targetHost = host
    self.targetPort = port
    self.core = core

    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    setNoSigPipe(fd)
    var one: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

    let bound = withUnsafePointer(to: &addr) { p in
      p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bound == 0, Darwin.listen(fd, 32) == 0 else {
      _ = Darwin.close(fd)
      return nil
    }

    var out = sockaddr_in()
    var outLen = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &out) { p in
      p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        getsockname(fd, sa, &outLen)
      }
    }
    self.listenFd = fd
    self.localPort = Int(UInt16(bigEndian: out.sin_port))

    DispatchQueue(label: "orca.tsnet.accept.\(key)", qos: .userInitiated).async { [weak self] in
      self?.acceptLoop()
    }
  }

  private func isClosed() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return closed
  }

  private func trackPending(_ fd: Int32) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if closed { return false }
    pendingClientFds.insert(fd)
    return true
  }

  private func closePending(_ fd: Int32) {
    lock.lock()
    let present = pendingClientFds.remove(fd) != nil
    lock.unlock()
    if present {
      _ = Darwin.close(fd)
    }
  }

  private func acceptLoop() {
    while !isClosed() {
      let clientFd = Darwin.accept(listenFd, nil, nil)
      if clientFd < 0 {
        if isClosed() { break }
        usleep(50_000)
        continue
      }
      setNoSigPipe(clientFd)
      setTcpNoDelay(clientFd)
      if !trackPending(clientFd) {
        _ = Darwin.close(clientFd)
        continue
      }
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        self?.serve(clientFd: clientFd)
      }
    }
  }

  private func serve(clientFd: Int32) {
    var waitedMs = 0
    while !core.isBackendRunning() && waitedMs < 4000 {
      if isClosed() {
        closePending(clientFd)
        return
      }
      usleep(100_000)
      waitedMs += 100
    }
    guard core.isBackendRunning(), !isClosed() else {
      closePending(clientFd)
      return
    }

    guard core.acquireDialSlot() else {
      closePending(clientFd)
      return
    }
    defer { core.releaseDialSlot() }

    var connFd: Int32 = 0
    let target = "\(targetHost):\(targetPort)"
    let res = target.withCString { addrPtr in
      "tcp".withCString { protoPtr in
        tailscale_dial(core.currentHandle(), protoPtr, addrPtr, &connFd)
      }
    }

    guard res == 0, connFd > 0 else {
      if res != 0 {
        var buf = [CChar](repeating: 0, count: 512)
        let h = core.currentHandle()
        let msg: String = buf.withUnsafeMutableBufferPointer { bp in
          guard h != 0, tailscale_errmsg(h, bp.baseAddress, bp.count) == 0 else {
            return "dial failed (code \(res))"
          }
          return String(cString: bp.baseAddress!)
        }
        core.noteDialError("\(target): \(msg)")
      }
      closePending(clientFd)
      return
    }

    setNoSigPipe(connFd)
    setTcpNoDelay(connFd)

    let bridgeId = UUID()
    lock.lock()
    pendingClientFds.remove(clientFd)
    if closed {
      lock.unlock()
      _ = Darwin.close(connFd)
      _ = Darwin.close(clientFd)
      return
    }
    let closer = BridgeCloser(fdA: clientFd, fdB: connFd) { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.bridges.removeValue(forKey: bridgeId)
      self.lock.unlock()
    }
    bridges[bridgeId] = closer
    lock.unlock()

    startPipeBridge(fdA: clientFd, fdB: connFd, closer: closer)
  }

  func close() {
    lock.lock()
    if closed {
      lock.unlock()
      return
    }
    closed = true
    let pending = Array(pendingClientFds)
    pendingClientFds.removeAll()
    let activeBridges = Array(bridges.values)
    bridges.removeAll()
    lock.unlock()

    _ = Darwin.close(listenFd)
    for fd in pending {
      _ = Darwin.close(fd)
    }
    for bridge in activeBridges {
      bridge.closeBoth()
    }
  }
}

final class TsnetBridgeCore {
  static let shared = TsnetBridgeCore()

  var onStatusChange: (([String: Any]) -> Void)?

  private let lock = NSLock()
  private var node: TailscaleNode?
  private var upTask: Task<Void, Never>?
  private var pollTask: Task<Void, Never>?
  private var logPipe: Pipe?
  private var handle: Int32 = 0
  private var status = "idle"
  private var backendState: String?
  private var tailnetIp: String?
  private var authUrl: String?
  private var lastError: String?
  private var lastSignature = ""
  private var inFlightDials = 0
  private let maxInFlightDials = 8
  private var forwarders: [String: LoopbackForwarder] = [:]

  private let logLock = NSLock()
  private var logBuffer = Data()

  private init() {}

  private func stateDirURL() -> URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("orca-tsnet-state", isDirectory: true)
  }

  func hasSavedIdentity() -> Bool {
    let fm = FileManager.default
    let url = stateDirURL()
    var isDir: ObjCBool = false
    return fm.fileExists(atPath: url.path, isDirectory: &isDir) && isDir.boolValue
  }

  func currentHandle() -> Int32 {
    lock.lock()
    defer { lock.unlock() }
    return handle
  }

  func isBackendRunning() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if status == "connected" || backendState == "Running" { return true }
    // Also read cached status on next poll; avoid C call under lock.
    return false
  }

  func acquireDialSlot() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if inFlightDials >= maxInFlightDials { return false }
    inFlightDials += 1
    return true
  }

  func releaseDialSlot() {
    lock.lock()
    if inFlightDials > 0 { inFlightDials -= 1 }
    lock.unlock()
  }

  func noteDialError(_ message: String) {
    lock.lock()
    lastError = message
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)
  }

  private func snapshotLocked() -> [String: Any] {
    var out: [String: Any] = [
      "status": status,
      "forwarderCount": forwarders.count,
      "inFlightDials": inFlightDials
    ]
    if let backendState { out["backendState"] = backendState }
    if let tailnetIp { out["tailnetIp"] = tailnetIp }
    if let authUrl { out["authUrl"] = authUrl }
    if let lastError { out["lastError"] = lastError }
    out["hasSavedIdentity"] = hasSavedIdentity()
    return out
  }

  func snapshot() -> [String: Any] {
    lock.lock()
    let s = snapshotLocked()
    lock.unlock()
    return s
  }

  private func signature(of dict: [String: Any]) -> String {
    guard JSONSerialization.isValidJSONObject(dict),
      let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
      let s = String(data: data, encoding: .utf8)
    else { return UUID().uuidString }
    return s
  }

  private func emitIfChanged(_ snap: [String: Any]) {
    let sig = signature(of: snap)
    lock.lock()
    if sig == lastSignature {
      lock.unlock()
      return
    }
    lastSignature = sig
    lock.unlock()
    onStatusChange?(snap)
  }

  private func applyFields(status newStatus: String? = nil, backendState newBackend: String? = nil,
                           tailnetIp newIp: String? = nil, clearAuthUrl: Bool = false,
                           authUrl newAuthUrl: String? = nil, clearError: Bool = false,
                           lastError newError: String? = nil) {
    lock.lock()
    if let newStatus { status = newStatus }
    if let newBackend { backendState = newBackend }
    if let newIp { tailnetIp = newIp }
    if clearAuthUrl { authUrl = nil }
    if let newAuthUrl { authUrl = newAuthUrl }
    if clearError { lastError = nil }
    if let newError { lastError = newError }
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)
  }

  func start(authKey: String?, controlUrl: String?) async throws -> [String: Any] {
    let keyToUse = (authKey ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let existingNode: TailscaleNode? = {
      lock.lock()
      defer { lock.unlock() }
      return node
    }()

    if existingNode != nil {
      let st = snapshot()
      let s = st["status"] as? String ?? "idle"
      if s == "connected" || (keyToUse.isEmpty && (s == "starting" || s == "needs-login")) {
        return st
      }
      // Previous attempt failed or caller supplied a fresh auth key: close old node fully first.
      await teardownNode(wipeIdentity: false, resetToIdle: true)
    }

    let dir = stateDirURL()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

    let pipe = Pipe()
    let logger = TsnetLogSink(fd: pipe.fileHandleForWriting.fileDescriptor)
    let urlToUse = (controlUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let config = Configuration(
      hostName: "orca-ts-iphone",
      path: dir.path,
      authKey: keyToUse,
      controlURL: urlToUse.isEmpty ? kDefaultControlURL : urlToUse,
      ephemeral: false
    )

    let newNode: TailscaleNode
    do {
      newNode = try TailscaleNode(config: config, logger: logger)
    } catch {
      applyFields(status: "failed", lastError: String(describing: error))
      throw makeNSError(String(describing: error))
    }

    let h: Int32 = await newNode.tailscale ?? 0

    lock.lock()
    node = newNode
    handle = h
    logPipe = pipe
    logLock.lock()
    logBuffer = Data()
    logLock.unlock()
    status = "starting"
    backendState = nil
    authUrl = nil
    lastError = nil
    let snap = snapshotLocked()
    lock.unlock()

    installLogReader(pipe: pipe)
    emitIfChanged(snap)

    let upTask = Task { [weak self, weak newNode] in
      guard let newNode else { return }
      do {
        try await newNode.up()
        let ips = try await newNode.addrs()
        guard let self, self.isCurrentNode(newNode) else { return }
        self.applyFields(
          status: "connected",
          backendState: "Running",
          tailnetIp: ips.ip4,
          clearAuthUrl: true
        )
      } catch {
        guard let self, self.isCurrentNode(newNode) else { return }
        self.applyFields(status: "failed", lastError: String(describing: error))
      }
    }
    lock.lock()
    if node === newNode {
      self.upTask = upTask
    }
    lock.unlock()

    startPoller(n: newNode)
    return snapshot()
  }

  private func installLogReader(pipe: Pipe) {
    let fh = pipe.fileHandleForReading
    fh.readabilityHandler = { [weak self] handle in
      let data = handle.availableData
      guard !data.isEmpty, let self else { return }
      self.logLock.lock()
      self.logBuffer.append(data)
      var lines: [String] = []
      while let idx = self.logBuffer.firstIndex(of: 0x0A) {
        let lineData = self.logBuffer.subdata(in: 0..<idx)
        self.logBuffer.removeSubrange(0...idx)
        if let s = String(data: lineData, encoding: .utf8) {
          lines.append(s.trimmingCharacters(in: CharacterSet(charactersIn: "\r")))
        }
      }
      self.logLock.unlock()
      for line in lines {
        self.consumeLogLine(line)
      }
    }
  }

  private func consumeLogLine(_ line: String) {
    if let r = line.range(of: "AuthURL is ") {
      let rest = String(line[r.upperBound...])
      let candidate = rest.components(separatedBy: .whitespacesAndNewlines).first ?? ""
      if candidate.hasPrefix("https://") || candidate.hasPrefix("http://") {
        applyFields(
          status: "needs-login",
          backendState: "NeedsLogin",
          authUrl: candidate
        )
        return
      }
    }
    if line.contains("Switching ipn state") && line.contains("-> Running") {
      applyFields(status: "connected", backendState: "Running", clearAuthUrl: true)
      let n: TailscaleNode? = {
        lock.lock()
        defer { lock.unlock() }
        return node
      }()
      if let n {
        Task { [weak self] in
          if let ips = try? await n.addrs(), let ip4 = ips.ip4 {
            self?.applyFields(status: "connected", backendState: "Running", tailnetIp: ip4)
          }
        }
      }
    } else if line.contains("Switching ipn state") && line.contains("-> NeedsLogin") {
      applyFields(backendState: "NeedsLogin")
      if let snapStatus = snapshot()["status"] as? String, snapStatus == "connected" {
        applyFields(status: "needs-login")
      }
    }
  }

  private func isCurrentNode(_ n: TailscaleNode) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return node === n
  }

  private func startPoller(n: TailscaleNode) {
    let t = Task { [weak self, weak n] in
      while !Task.isCancelled {
        if let n {
          await self?.pollOnce(n)
        } else {
          break
        }
        try? await Task.sleep(nanoseconds: 2_000_000_000)
      }
    }
    lock.lock()
    pollTask?.cancel()
    pollTask = t
    lock.unlock()
  }

  private func pollOnce(_ n: TailscaleNode) async {
    guard isCurrentNode(n) else { return }
    guard let data = try? await n.statusJSON(),
      let raw = try? JSONSerialization.jsonObject(with: data),
      let obj = raw as? [String: Any]
    else { return }
    guard isCurrentNode(n) else { return }

    let backend = obj["BackendState"] as? String
    var ip = tailnetIpSnapshot()
    if let list = obj["TailscaleIPs"] as? [String], let first = list.first {
      ip = first
    } else if let selfObj = obj["Self"] as? [String: Any],
      let list = selfObj["TailscaleIPs"] as? [String],
      let first = list.first
    {
      ip = first
    }

    switch backend {
    case "Running":
      applyFields(status: "connected", backendState: "Running", tailnetIp: ip, clearAuthUrl: true)
    case "NeedsLogin", "NeedsMachineAuth":
      let cur = snapshot()["status"] as? String ?? ""
      if cur != "idle" {
        applyFields(status: "needs-login", backendState: backend)
      }
    case "NoState", "Starting":
      let cur = snapshot()["status"] as? String ?? ""
      if cur == "connected" {
        applyFields(status: "starting", backendState: backend)
      } else {
        applyFields(backendState: backend)
      }
    default:
      break
    }
  }

  private func tailnetIpSnapshot() -> String? {
    lock.lock()
    defer { lock.unlock() }
    return tailnetIp
  }

  func startLogin(authKey: String?, controlUrl: String?) async throws -> [String: Any] {
    _ = try await start(authKey: authKey, controlUrl: controlUrl)
    for _ in 0..<100 {
      let s = snapshot()
      if let u = s["authUrl"] as? String, !u.isEmpty {
        return s
      }
      if (s["status"] as? String) == "connected" {
        return s
      }
      if (s["status"] as? String) == "failed" {
        return s
      }
      try? await Task.sleep(nanoseconds: 200_000_000)
    }
    return snapshot()
  }

  func startForwarder(host: String, port: Int) throws -> Int {
    let cleanHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanHost.isEmpty, !cleanHost.contains(":"), !cleanHost.contains("/"),
      !cleanHost.contains(where: { $0.isWhitespace }),
      port >= 1 && port <= 65535
    else {
      throw makeNSError("Invalid forwarder target \(host):\(port)")
    }
    let key = "\(cleanHost.lowercased()):\(port)"

    lock.lock()
    if let existing = forwarders[key] {
      lock.unlock()
      return existing.localPort
    }
    let hasNode = node != nil && handle != 0
    lock.unlock()

    guard hasNode else {
      throw makeNSError("Tailscale node is not started yet")
    }

    guard let created = LoopbackForwarder(key: key, host: cleanHost, port: port, core: self) else {
      throw makeNSError("Failed to bind loopback forwarder for \(key)")
    }

    lock.lock()
    if let existing = forwarders[key] {
      lock.unlock()
      created.close()
      return existing.localPort
    }
    forwarders[key] = created
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)
    return created.localPort
  }

  func stopAllForwarders() {
    lock.lock()
    let list = Array(forwarders.values)
    forwarders.removeAll()
    let snap = snapshotLocked()
    lock.unlock()
    for f in list {
      f.close()
    }
    emitIfChanged(snap)
  }

  private func teardownNode(wipeIdentity: Bool, resetToIdle: Bool) async {
    stopAllForwarders()

    lock.lock()
    upTask?.cancel()
    upTask = nil
    pollTask?.cancel()
    pollTask = nil
    let oldNode = node
    let oldPipe = logPipe
    node = nil
    handle = 0
    logPipe = nil
    if resetToIdle {
      status = "idle"
      backendState = nil
      authUrl = nil
      lastError = nil
      tailnetIp = nil
    }
    lock.unlock()

    if let pipe = oldPipe {
      pipe.fileHandleForReading.readabilityHandler = nil
      try? pipe.fileHandleForReading.close()
      try? pipe.fileHandleForWriting.close()
    }
    if let oldNode {
      // close() cancels an in-progress tailscale_up and releases the state-dir lock.
      try? await oldNode.close()
    }
    if wipeIdentity {
      try? FileManager.default.removeItem(at: stateDirURL())
    }
    if resetToIdle {
      applyFields(status: "idle")
    }
  }

  func stop(wipeIdentity: Bool) async -> [String: Any] {
    await teardownNode(wipeIdentity: wipeIdentity, resetToIdle: true)
    return snapshot()
  }

  func logout() async -> [String: Any] {
    await teardownNode(wipeIdentity: true, resetToIdle: true)
    return snapshot()
  }
}
