import Darwin
import Foundation
import Network
import TailscaleKit

private struct TsnetLogSink: LogSink {
  let fd: Int32
  var logFileHandle: Int32? { fd }
  func log(_ message: String) {}
}

private struct LoopbackSnapshot {
  let host: String
  let port: UInt16
  let address: String
  let proxyCredential: String
  let localAPIKey: String
}

private func makeNSError(_ message: String, code: Int = 1) -> NSError {
  NSError(domain: "OrcaTsnet", code: code, userInfo: [NSLocalizedDescriptionKey: message])
}

private func monotonicMs() -> Int64 {
  var ts = timespec()
  clock_gettime(CLOCK_MONOTONIC, &ts)
  return Int64(ts.tv_sec) * 1000 + Int64(ts.tv_nsec) / 1_000_000
}

private func setNoSigPipe(_ fd: Int32) {
  var one: Int32 = 1
  _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
}

private func setTcpNoDelay(_ fd: Int32) {
  var one: Int32 = 1
  _ = setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
}

private func setKeepAlive(_ fd: Int32) {
  var one: Int32 = 1
  _ = setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, socklen_t(MemoryLayout<Int32>.size))
}

private func setNonBlocking(_ fd: Int32, enabled: Bool) -> Bool {
  let flags = fcntl(fd, F_GETFL, 0)
  if flags < 0 { return false }
  let next = enabled ? (flags | O_NONBLOCK) : (flags & ~O_NONBLOCK)
  return fcntl(fd, F_SETFL, next) == 0
}

private func isClientDisconnected(_ clientFd: Int32) -> Bool {
  var pfd = pollfd(fd: clientFd, events: 0, revents: 0)
  let rc = Darwin.poll(&pfd, 1, 0)
  if rc > 0 {
    return (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0
  }
  return false
}

/// Waits until `fd` is ready for `events`, `clientFd` hangs up, or `deadlineMs` expires.
private func waitSocketReady(
  fd: Int32,
  events: Int16,
  clientFd: Int32,
  deadlineMs: Int64
) -> Result<Void, NSError> {
  while true {
    let remaining = deadlineMs - monotonicMs()
    if remaining <= 0 {
      return .failure(makeNSError("dial timed out", code: Int(ETIMEDOUT)))
    }
    var fds: [pollfd] = [
      pollfd(fd: fd, events: events, revents: 0),
      // events=0 still wakes on POLLHUP/POLLERR/POLLNVAL without triggering on unread client HTTP Upgrade bytes.
      pollfd(fd: clientFd, events: 0, revents: 0)
    ]
    let timeoutMs = Int32(min(remaining, 250))
    let rc = fds.withUnsafeMutableBufferPointer { bp in
      Darwin.poll(bp.baseAddress, nfds_t(bp.count), timeoutMs)
    }
    if rc < 0 {
      if errno == EINTR { continue }
      return .failure(makeNSError("poll failed (errno \(errno))", code: Int(errno)))
    }
    if rc == 0 { continue }
    if (fds[1].revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 {
      return .failure(makeNSError("client closed while dialing", code: Int(ECANCELED)))
    }
    if (fds[0].revents & Int16(POLLERR | POLLNVAL)) != 0 {
      return .failure(makeNSError("proxy socket error", code: Int(ECONNRESET)))
    }
    if (fds[0].revents & (events | Int16(POLLHUP))) != 0 {
      return .success(())
    }
  }
}

private func writeAllNonBlocking(
  fd: Int32,
  bytes: [UInt8],
  clientFd: Int32,
  deadlineMs: Int64
) -> Result<Void, NSError> {
  var sent = 0
  while sent < bytes.count {
    switch waitSocketReady(fd: fd, events: Int16(POLLOUT), clientFd: clientFd, deadlineMs: deadlineMs) {
    case .failure(let err):
      return .failure(err)
    case .success:
      break
    }
    let written = bytes.withUnsafeBytes { raw -> Int in
      guard let base = raw.baseAddress else { return -1 }
      return Darwin.write(fd, base.advanced(by: sent), bytes.count - sent)
    }
    if written > 0 {
      sent += written
    } else if written < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
      continue
    } else {
      return .failure(makeNSError("socks5 write failed (errno \(errno))", code: Int(errno)))
    }
  }
  return .success(())
}

private func readExactNonBlocking(
  fd: Int32,
  count: Int,
  clientFd: Int32,
  deadlineMs: Int64
) -> Result<[UInt8], NSError> {
  var out = [UInt8](repeating: 0, count: count)
  var got = 0
  while got < count {
    switch waitSocketReady(fd: fd, events: Int16(POLLIN), clientFd: clientFd, deadlineMs: deadlineMs) {
    case .failure(let err):
      return .failure(err)
    case .success:
      break
    }
    let n = out.withUnsafeMutableBytes { raw -> Int in
      guard let base = raw.baseAddress else { return -1 }
      return Darwin.read(fd, base.advanced(by: got), count - got)
    }
    if n > 0 {
      got += n
    } else if n == 0 {
      return .failure(makeNSError("socks5 EOF before handshake finished", code: Int(ECONNRESET)))
    } else if errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK {
      continue
    } else {
      return .failure(makeNSError("socks5 read failed (errno \(errno))", code: Int(errno)))
    }
  }
  return .success(out)
}

/// Dials `targetHost:targetPort` through tsnet's local SOCKS5 loopback proxy with a hard deadline
/// and instant cancellation when `clientFd` disconnects.
private func dialViaLoopbackSocks5(
  loopback: LoopbackSnapshot,
  targetHost: String,
  targetPort: Int,
  clientFd: Int32,
  timeoutMs: Int64
) -> Result<Int32, NSError> {
  let deadlineMs = monotonicMs() + timeoutMs
  let fd = socket(AF_INET, SOCK_STREAM, 0)
  guard fd >= 0 else {
    return .failure(makeNSError("socket() failed (errno \(errno))", code: Int(errno)))
  }
  setNoSigPipe(fd)
  setTcpNoDelay(fd)
  setKeepAlive(fd)
  guard setNonBlocking(fd, enabled: true) else {
    _ = Darwin.close(fd)
    return .failure(makeNSError("fcntl O_NONBLOCK failed"))
  }

  var addr = sockaddr_in()
  addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
  addr.sin_family = sa_family_t(AF_INET)
  addr.sin_port = loopback.port.bigEndian
  if inet_pton(AF_INET, loopback.host, &addr.sin_addr) != 1 {
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
  }

  let connectRc = withUnsafePointer(to: &addr) { p in
    p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
      Darwin.connect(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
    }
  }
  if connectRc != 0 && errno != EINPROGRESS {
    let err = errno
    _ = Darwin.close(fd)
    return .failure(makeNSError("loopback connect failed (errno \(err))", code: Int(err)))
  }

  if connectRc != 0 {
    switch waitSocketReady(fd: fd, events: Int16(POLLOUT), clientFd: clientFd, deadlineMs: deadlineMs) {
    case .failure(let err):
      _ = Darwin.close(fd)
      return .failure(err)
    case .success:
      var soErr: Int32 = 0
      var soLen = socklen_t(MemoryLayout<Int32>.size)
      if getsockopt(fd, SOL_SOCKET, SO_ERROR, &soErr, &soLen) != 0 || soErr != 0 {
        _ = Darwin.close(fd)
        return .failure(makeNSError("loopback connect error \(soErr)", code: Int(soErr)))
      }
    }
  }

  // 1. SOCKS5 greeting: version 5, 1 method, username/password (0x02)
  if case .failure(let err) = writeAllNonBlocking(
    fd: fd, bytes: [0x05, 0x01, 0x02], clientFd: clientFd, deadlineMs: deadlineMs
  ) {
    _ = Darwin.close(fd)
    return .failure(err)
  }

  let methodReply: [UInt8]
  switch readExactNonBlocking(fd: fd, count: 2, clientFd: clientFd, deadlineMs: deadlineMs) {
  case .failure(let err):
    _ = Darwin.close(fd)
    return .failure(err)
  case .success(let b):
    methodReply = b
  }
  guard methodReply[0] == 0x05 else {
    _ = Darwin.close(fd)
    return .failure(makeNSError("invalid socks5 version \(methodReply[0])"))
  }

  // 2. RFC 1929 username/password auth (username is literally "tsnet" per libtailscale)
  if methodReply[1] == 0x02 {
    let userBytes = Array("tsnet".utf8)
    let passBytes = Array(loopback.proxyCredential.utf8)
    guard userBytes.count <= 255, passBytes.count <= 255 else {
      _ = Darwin.close(fd)
      return .failure(makeNSError("socks5 credential too long"))
    }
    var authReq: [UInt8] = [0x01, UInt8(userBytes.count)]
    authReq.append(contentsOf: userBytes)
    authReq.append(UInt8(passBytes.count))
    authReq.append(contentsOf: passBytes)
    if case .failure(let err) = writeAllNonBlocking(
      fd: fd, bytes: authReq, clientFd: clientFd, deadlineMs: deadlineMs
    ) {
      _ = Darwin.close(fd)
      return .failure(err)
    }
    let authReply: [UInt8]
    switch readExactNonBlocking(fd: fd, count: 2, clientFd: clientFd, deadlineMs: deadlineMs) {
    case .failure(let err):
      _ = Darwin.close(fd)
      return .failure(err)
    case .success(let b):
      authReply = b
    }
    guard authReply[1] == 0x00 else {
      _ = Darwin.close(fd)
      return .failure(makeNSError("socks5 auth rejected (\(authReply[1]))"))
    }
  } else if methodReply[1] != 0x00 {
    _ = Darwin.close(fd)
    return .failure(makeNSError("socks5 method rejected (\(methodReply[1]))"))
  }

  // 3. SOCKS5 CONNECT targetHost:targetPort
  var connectReq: [UInt8] = [0x05, 0x01, 0x00]
  var ipv4 = in_addr()
  if inet_pton(AF_INET, targetHost, &ipv4) == 1 {
    connectReq.append(0x01)
    withUnsafeBytes(of: ipv4.s_addr) { connectReq.append(contentsOf: $0) }
  } else {
    let hostBytes = Array(targetHost.utf8)
    guard hostBytes.count >= 1 && hostBytes.count <= 255 else {
      _ = Darwin.close(fd)
      return .failure(makeNSError("invalid target host length"))
    }
    connectReq.append(0x03)
    connectReq.append(UInt8(hostBytes.count))
    connectReq.append(contentsOf: hostBytes)
  }
  let p = UInt16(targetPort)
  connectReq.append(UInt8((p >> 8) & 0xFF))
  connectReq.append(UInt8(p & 0xFF))

  if case .failure(let err) = writeAllNonBlocking(
    fd: fd, bytes: connectReq, clientFd: clientFd, deadlineMs: deadlineMs
  ) {
    _ = Darwin.close(fd)
    return .failure(err)
  }

  let head: [UInt8]
  switch readExactNonBlocking(fd: fd, count: 4, clientFd: clientFd, deadlineMs: deadlineMs) {
  case .failure(let err):
    _ = Darwin.close(fd)
    return .failure(err)
  case .success(let b):
    head = b
  }
  guard head[0] == 0x05 else {
    _ = Darwin.close(fd)
    return .failure(makeNSError("invalid socks5 connect reply version"))
  }
  guard head[1] == 0x00 else {
    _ = Darwin.close(fd)
    return .failure(makeNSError("socks5 connect rejected (code \(head[1]))", code: Int(head[1])))
  }

  let drainCount: Int
  switch head[3] {
  case 0x01:
    drainCount = 6
  case 0x04:
    drainCount = 18
  case 0x03:
    switch readExactNonBlocking(fd: fd, count: 1, clientFd: clientFd, deadlineMs: deadlineMs) {
    case .failure(let err):
      _ = Darwin.close(fd)
      return .failure(err)
    case .success(let lenBytes):
      drainCount = Int(lenBytes[0]) + 2
    }
  default:
    _ = Darwin.close(fd)
    return .failure(makeNSError("unsupported socks5 atyp \(head[3])"))
  }

  if case .failure(let err) = readExactNonBlocking(
    fd: fd, count: drainCount, clientFd: clientFd, deadlineMs: deadlineMs
  ) {
    _ = Darwin.close(fd)
    return .failure(err)
  }

  _ = setNonBlocking(fd, enabled: false)
  setTcpNoDelay(fd)
  setKeepAlive(fd)
  return .success(fd)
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
    _ = Darwin.shutdown(fdA, SHUT_RDWR)
    _ = Darwin.shutdown(fdB, SHUT_RDWR)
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
        if n < 0 {
          if errno == EINTR { continue }
          break
        }
        if n == 0 {
          break
        }
        var written = 0
        var failed = false
        while written < n {
          let w = Darwin.write(dst, buf.advanced(by: written), n - written)
          if w < 0 {
            if errno == EINTR { continue }
            failed = true
            break
          }
          if w == 0 {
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
      setKeepAlive(clientFd)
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
    core.noteTargetHost(targetHost)

    // Wait briefly if tsnet is mid-startup, aborting immediately if client closes.
    var waitedMs = 0
    while !core.isBackendRunning() && waitedMs < 4000 {
      if isClosed() || isClientDisconnected(clientFd) {
        closePending(clientFd)
        return
      }
      usleep(100_000)
      waitedMs += 100
    }
    guard core.isBackendRunning(), !isClosed(), !isClientDisconnected(clientFd) else {
      closePending(clientFd)
      return
    }

    guard core.acquireDialSlot() else {
      closePending(clientFd)
      return
    }
    defer { core.releaseDialSlot() }

    let dialStart = monotonicMs()
    var connFd: Int32 = -1

    if let lb = core.currentLoopback() {
      // Preferred path: timeout-bounded, client-cancellable SOCKS5 over tsnet loopback (never leaks dial slots).
      switch dialViaLoopbackSocks5(
        loopback: lb,
        targetHost: targetHost,
        targetPort: targetPort,
        clientFd: clientFd,
        timeoutMs: 6_500
      ) {
      case .success(let fd):
        connFd = fd
      case .failure(let err):
        if err.code != Int(ECANCELED) {
          core.noteDialFailure("\(targetHost):\(targetPort): \(err.localizedDescription)")
        }
        closePending(clientFd)
        return
      }
    } else {
      // Fallback if loopback config wasn't obtained.
      var rawFd: Int32 = 0
      let target = "\(targetHost):\(targetPort)"
      let res = target.withCString { addrPtr in
        "tcp".withCString { protoPtr in
          tailscale_dial(core.currentHandle(), protoPtr, addrPtr, &rawFd)
        }
      }
      guard res == 0, rawFd > 0 else {
        var buf = [CChar](repeating: 0, count: 512)
        let h = core.currentHandle()
        let msg: String = buf.withUnsafeMutableBufferPointer { bp in
          guard h != 0, tailscale_errmsg(h, bp.baseAddress, bp.count) == 0 else {
            return "dial failed (code \(res))"
          }
          return String(cString: bp.baseAddress!)
        }
        core.noteDialFailure("\(target): \(msg)")
        closePending(clientFd)
        return
      }
      connFd = rawFd
      setNoSigPipe(connFd)
      setTcpNoDelay(connFd)
      setKeepAlive(connFd)
    }

    let elapsedMs = max(1, Int(monotonicMs() - dialStart))
    core.noteDialSuccess(rttMs: elapsedMs)

    let bridgeId = UUID()
    lock.lock()
    pendingClientFds.remove(clientFd)
    if closed || isClientDisconnected(clientFd) {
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
  private var cachedLoopback: LoopbackSnapshot?
  private var upTask: Task<Void, Never>?
  private var pollTask: Task<Void, Never>?
  private var logPipe: Pipe?
  private var handle: Int32 = 0
  private var status = "idle"
  private var backendState: String?
  private var tailnetIp: String?
  private var authUrl: String?
  private var lastError: String?
  private var selfRelay: String?
  private var peerRoute: String?
  private var peerCurAddr: String?
  private var peerRelay: String?
  private var peerOnline: Bool?
  private var lastDialRttMs: Int?
  private var lastPingMs: Int?
  private var lastPingRoute: String?
  private var healthSummary: String?
  private var networkPathKey: String = "unknown"
  private var lastTargetHost: String?
  private var consecutiveDialFailures = 0
  private var lastSelfHealAtMs: Int64 = 0
  private var selfHealInFlight = false
  private var lastSignature = ""
  private var inFlightDials = 0
  private let maxInFlightDials = 16
  private var forwarders: [String: LoopbackForwarder] = [:]

  private let logLock = NSLock()
  private var logBuffer = Data()

  private let pathMonitor = NWPathMonitor()
  private let pathQueue = DispatchQueue(label: "orca.tsnet.nwpath")
  private var pathDebounceItem: DispatchWorkItem?
  private var pathMonitorStarted = false

  private lazy var localApiSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.connectionProxyDictionary = [:]
    cfg.timeoutIntervalForRequest = 4
    cfg.timeoutIntervalForResource = 5
    cfg.waitsForConnectivity = false
    return URLSession(configuration: cfg)
  }()

  private init() {
    startPathMonitor()
  }

  private func startPathMonitor() {
    lock.lock()
    if pathMonitorStarted {
      lock.unlock()
      return
    }
    pathMonitorStarted = true
    lock.unlock()

    pathMonitor.pathUpdateHandler = { [weak self] path in
      guard let self else { return }
      let nextKey = Self.describePath(path)
      self.lock.lock()
      let prevKey = self.networkPathKey
      let changed = prevKey != "unknown" && prevKey != nextKey
      self.networkPathKey = nextKey
      let snap = self.snapshotLocked()
      self.lock.unlock()
      self.emitIfChanged(snap)

      guard changed, path.status == .satisfied else { return }
      self.pathDebounceItem?.cancel()
      let work = DispatchWorkItem { [weak self] in
        guard let self else { return }
        Task {
          await self.handleNetworkTransition()
        }
      }
      self.pathDebounceItem = work
      self.pathQueue.asyncAfter(deadline: .now() + 1.5, execute: work)
    }
    pathMonitor.start(queue: pathQueue)
  }

  private static func describePath(_ path: NWPath) -> String {
    let state: String
    switch path.status {
    case .satisfied: state = "up"
    case .unsatisfied: state = "down"
    case .requiresConnection: state = "pending"
    @unknown default: state = "other"
    }
    var ifaces: [String] = []
    if path.usesInterfaceType(.wifi) { ifaces.append("wifi") }
    if path.usesInterfaceType(.cellular) { ifaces.append("cellular") }
    if path.usesInterfaceType(.wiredEthernet) { ifaces.append("wired") }
    if path.usesInterfaceType(.other) { ifaces.append("vpn") }
    let ifaceText = ifaces.isEmpty ? "none" : ifaces.joined(separator: "+")
    return "\(state):\(ifaceText)"
  }

  private func handleNetworkTransition() async {
    let target: String? = {
      lock.lock()
      defer { lock.unlock() }
      return status == "connected" ? lastTargetHost : nil
    }()
    guard let target else { return }
    // Kick magicsock with a disco ping; if the underlying DERP socket went blackhole on iOS interface switch, self-heal.
    let first = await pingPeer(ip: target)
    if (first["ok"] as? Bool) == true {
      return
    }
    try? await Task.sleep(nanoseconds: 2_000_000_000)
    let second = await pingPeer(ip: target)
    if (second["ok"] as? Bool) == true {
      return
    }
    await triggerSelfHealIfAllowed(reason: "network transition probe failed")
  }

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

  fileprivate func currentLoopback() -> LoopbackSnapshot? {
    lock.lock()
    defer { lock.unlock() }
    return cachedLoopback
  }

  func noteTargetHost(_ host: String) {
    lock.lock()
    lastTargetHost = host
    lock.unlock()
  }

  func isBackendRunning() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return status == "connected" || backendState == "Running"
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

  func noteDialSuccess(rttMs: Int) {
    lock.lock()
    consecutiveDialFailures = 0
    lastDialRttMs = rttMs
    lastError = nil
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)
  }

  func noteDialFailure(_ message: String) {
    lock.lock()
    consecutiveDialFailures += 1
    let failures = consecutiveDialFailures
    let isConnected = status == "connected"
    lastError = message
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)

    if isConnected && failures >= 3 {
      Task { [weak self] in
        await self?.triggerSelfHealIfAllowed(reason: "consecutive dial failures (\(failures))")
      }
    }
  }

  private func triggerSelfHealIfAllowed(reason: String) async {
    let now = monotonicMs()
    lock.lock()
    if selfHealInFlight || (now - lastSelfHealAtMs) < 25_000 || status != "connected" {
      lock.unlock()
      return
    }
    selfHealInFlight = true
    lastSelfHealAtMs = now
    consecutiveDialFailures = 0
    lastError = "auto-recovering (\(reason))"
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)

    defer {
      lock.lock()
      selfHealInFlight = false
      lock.unlock()
    }

    await teardownNode(wipeIdentity: false, resetToIdle: true)
    _ = try? await start(authKey: nil, controlUrl: nil)
  }

  private func snapshotLocked() -> [String: Any] {
    var out: [String: Any] = [
      "status": status,
      "forwarderCount": forwarders.count,
      "inFlightDials": inFlightDials,
      "hasSavedIdentity": hasSavedIdentity(),
      "networkPath": networkPathKey,
      "consecutiveDialFailures": consecutiveDialFailures
    ]
    if let backendState { out["backendState"] = backendState }
    if let tailnetIp { out["tailnetIp"] = tailnetIp }
    if let authUrl { out["authUrl"] = authUrl }
    if let lastError { out["lastError"] = lastError }
    if let selfRelay { out["selfRelay"] = selfRelay }
    if let peerRoute { out["peerRoute"] = peerRoute }
    if let peerCurAddr { out["peerCurAddr"] = peerCurAddr }
    if let peerRelay { out["peerRelay"] = peerRelay }
    if let peerOnline { out["peerOnline"] = peerOnline }
    if let lastDialRttMs { out["lastDialRttMs"] = lastDialRttMs }
    if let lastPingMs { out["lastPingMs"] = lastPingMs }
    if let lastPingRoute { out["lastPingRoute"] = lastPingRoute }
    if let healthSummary { out["healthSummary"] = healthSummary }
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

  private func applyFields(
    status newStatus: String? = nil,
    backendState newBackend: String? = nil,
    tailnetIp newIp: String? = nil,
    clearAuthUrl: Bool = false,
    authUrl newAuthUrl: String? = nil,
    clearError: Bool = false,
    lastError newError: String? = nil
  ) {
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

  private static func parseLoopback(_ cfg: TailscaleNode.LoopbackConfig) -> LoopbackSnapshot? {
    let addr = cfg.address
    guard let colon = addr.lastIndex(of: ":"),
      let port = UInt16(addr[addr.index(after: colon)...])
    else { return nil }
    let host = String(addr[..<colon])
    return LoopbackSnapshot(
      host: host.isEmpty ? "127.0.0.1" : host,
      port: port,
      address: addr,
      proxyCredential: cfg.proxyCredential,
      localAPIKey: cfg.localAPIKey
    )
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

    // Critical: resolve and cache loopback config BEFORE calling up() so LocalAPI & SOCKS5 never deadlock on the TailscaleNode actor.
    let rawLoopback = try? await newNode.loopback()
    let parsedLoopback = rawLoopback.flatMap(Self.parseLoopback)
    let h: Int32 = await newNode.tailscale ?? 0

    lock.lock()
    node = newNode
    cachedLoopback = parsedLoopback
    handle = h
    logPipe = pipe
    logLock.lock()
    logBuffer = Data()
    logLock.unlock()
    status = "starting"
    backendState = nil
    authUrl = nil
    lastError = nil
    consecutiveDialFailures = 0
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
          clearAuthUrl: true,
          clearError: true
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
      applyFields(status: "connected", backendState: "Running", clearAuthUrl: true, clearError: true)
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
        try? await Task.sleep(nanoseconds: 2_500_000_000)
      }
    }
    lock.lock()
    pollTask?.cancel()
    pollTask = t
    lock.unlock()
  }

  private func localApiRequest(path: String, method: String = "GET") async -> Data? {
    guard let lb = currentLoopback(),
      let url = URL(string: "http://\(lb.address)\(path)")
    else { return nil }
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.setValue("localapi", forHTTPHeaderField: "Sec-Tailscale")
    let basic = Data("tsnet:\(lb.localAPIKey)".utf8).base64EncodedString()
    req.setValue("Basic \(basic)", forHTTPHeaderField: "Authorization")
    do {
      let (data, resp) = try await localApiSession.data(for: req)
      guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
        return nil
      }
      return data
    } catch {
      return nil
    }
  }

  private func pollOnce(_ n: TailscaleNode) async {
    guard isCurrentNode(n) else { return }
    let data: Data?
    if currentLoopback() != nil {
      // Non-blocking direct LocalAPI HTTP (never contends on TailscaleNode actor while up() runs).
      data = await localApiRequest(path: "/localapi/v0/status")
    } else {
      data = try? await n.statusJSON()
    }
    guard isCurrentNode(n),
      let data,
      let raw = try? JSONSerialization.jsonObject(with: data),
      let obj = raw as? [String: Any]
    else { return }

    let backend = obj["BackendState"] as? String
    var ip = tailnetIpSnapshot()
    if let list = obj["TailscaleIPs"] as? [String], let first = list.first(where: { !$0.contains(":") }) ?? list.first {
      ip = first
    } else if let selfObj = obj["Self"] as? [String: Any],
      let list = selfObj["TailscaleIPs"] as? [String],
      let first = list.first(where: { !$0.contains(":") }) ?? list.first
    {
      ip = first
    }

    let selfObj = obj["Self"] as? [String: Any]
    let nextSelfRelay = (selfObj?["Relay"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let healthArr = obj["Health"] as? [String] ?? []
    let nextHealth = healthArr.isEmpty ? nil : healthArr.prefix(2).joined(separator: "; ")

    let targetHost: String? = {
      lock.lock()
      defer { lock.unlock() }
      return lastTargetHost
    }()

    var nextPeerRoute: String?
    var nextPeerCurAddr: String?
    var nextPeerRelay: String?
    var nextPeerOnline: Bool?

    if let peers = obj["Peer"] as? [String: Any] {
      var matched: [String: Any]?
      for val in peers.values {
        guard let p = val as? [String: Any] else { continue }
        if let target = targetHost, !target.isEmpty {
          let ips = p["TailscaleIPs"] as? [String] ?? []
          let dns = (p["DNSName"] as? String ?? "").trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
          if ips.contains(target) || dns == target.lowercased() || dns.hasPrefix("\(target.lowercased()).") {
            matched = p
            break
          }
        } else if (p["Active"] as? Bool) == true || (p["Online"] as? Bool) == true {
          matched = p
        }
      }
      if let p = matched {
        let curAddr = (p["CurAddr"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let relay = (p["Relay"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        nextPeerOnline = p["Online"] as? Bool
        nextPeerCurAddr = curAddr.isEmpty ? nil : curAddr
        nextPeerRelay = relay.isEmpty ? nil : relay
        if !curAddr.isEmpty {
          nextPeerRoute = "direct"
        } else if !relay.isEmpty {
          nextPeerRoute = "relay:\(relay)"
        } else {
          nextPeerRoute = "idle"
        }
      }
    }

    lock.lock()
    selfRelay = nextSelfRelay
    healthSummary = nextHealth
    peerRoute = nextPeerRoute
    peerCurAddr = nextPeerCurAddr
    peerRelay = nextPeerRelay
    peerOnline = nextPeerOnline
    if let ip { tailnetIp = ip }
    if let backend { backendState = backend }
    switch backend {
    case "Running":
      status = "connected"
      authUrl = nil
    case "NeedsLogin", "NeedsMachineAuth":
      if status != "idle" { status = "needs-login" }
    case "NoState", "Starting":
      if status == "connected" { status = "starting" }
    default:
      break
    }
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)
  }

  /// Sends a Tailscale disco ping via LocalAPI to measure RTT and nudge P2P hole-punching.
  func pingPeer(ip: String) async -> [String: Any] {
    let trimmed = ip.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)
    else {
      return ["ok": false, "error": "invalid peer ip"]
    }
    noteTargetHost(trimmed)
    guard let data = await localApiRequest(
      path: "/localapi/v0/ping?ip=\(encoded)&type=disco&size=0",
      method: "POST"
    ),
      let raw = try? JSONSerialization.jsonObject(with: data),
      let obj = raw as? [String: Any]
    else {
      return ["ok": false, "error": "localapi ping unavailable"]
    }

    let errStr = (obj["Err"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !errStr.isEmpty {
      return ["ok": false, "error": errStr]
    }
    let latencySec = obj["LatencySeconds"] as? Double ?? 0
    let ms = max(1, Int((latencySec * 1000.0).rounded()))
    let endpoint = (obj["Endpoint"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let derpRegion = (obj["DERPRegionCode"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let route = !endpoint.isEmpty ? "direct" : (!derpRegion.isEmpty ? "relay:\(derpRegion)" : "unknown")

    lock.lock()
    lastPingMs = ms
    lastPingRoute = route
    if !endpoint.isEmpty {
      peerRoute = "direct"
      peerCurAddr = endpoint
    } else if !derpRegion.isEmpty {
      peerRoute = "relay:\(derpRegion)"
      peerRelay = derpRegion
    }
    let snap = snapshotLocked()
    lock.unlock()
    emitIfChanged(snap)

    var res: [String: Any] = [
      "ok": true,
      "latencyMs": ms,
      "route": route
    ]
    if !endpoint.isEmpty { res["endpoint"] = endpoint }
    if !derpRegion.isEmpty { res["derpRegion"] = derpRegion }
    return res
  }

  func nudgeNetwork(peerIp: String?) async -> [String: Any] {
    let target = (peerIp ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveTarget: String? = !target.isEmpty ? target : {
      lock.lock()
      defer { lock.unlock() }
      return lastTargetHost
    }()
    if let n: TailscaleNode = {
      lock.lock()
      defer { lock.unlock() }
      return node
    }() {
      await pollOnce(n)
    }
    if let ip = effectiveTarget, isBackendRunning() {
      let ping = await pingPeer(ip: ip)
      if (ping["ok"] as? Bool) != true {
        // One quiet retry before considering self-heal.
        try? await Task.sleep(nanoseconds: 1_200_000_000)
        let retry = await pingPeer(ip: ip)
        if (retry["ok"] as? Bool) != true {
          await triggerSelfHealIfAllowed(reason: "nudge ping failed")
        }
        return retry
      }
      return ping
    }
    return snapshot()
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
    noteTargetHost(cleanHost)
    let key = "\(cleanHost.lowercased()):\(port)"

    lock.lock()
    if let existing = forwarders[key] {
      lock.unlock()
      return existing.localPort
    }
    let hasNode = node != nil && (cachedLoopback != nil || handle != 0)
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
    cachedLoopback = nil
    handle = 0
    logPipe = nil
    if resetToIdle {
      status = "idle"
      backendState = nil
      authUrl = nil
      lastError = nil
      tailnetIp = nil
      selfRelay = nil
      peerRoute = nil
      peerCurAddr = nil
      peerRelay = nil
      peerOnline = nil
      consecutiveDialFailures = 0
    }
    lock.unlock()

    if let pipe = oldPipe {
      pipe.fileHandleForReading.readabilityHandler = nil
      try? pipe.fileHandleForReading.close()
      try? pipe.fileHandleForWriting.close()
    }
    if let oldNode {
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
