import AVFoundation
import Foundation

final class KeepaliveAudioManager {
  static let shared = KeepaliveAudioManager()

  private let queue = DispatchQueue(label: "orca.bg.keepalive.audio")
  private var player: AVAudioPlayer?
  private var enabled = false
  private var mixWithOthers = false
  private var observers: [NSObjectProtocol] = []

  private init() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
        guard let self else { return }
        let typeValue = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        self.queue.async {
          guard self.enabled, typeValue == AVAudioSession.InterruptionType.ended.rawValue else { return }
          self.reactivate()
        }
      }
    )
    observers.append(
      center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] note in
        guard let self else { return }
        self.queue.async {
          guard self.enabled else { return }
          if self.player?.isPlaying != true {
            self.reactivate()
          }
        }
      }
    )
  }

  deinit {
    for o in observers {
      NotificationCenter.default.removeObserver(o)
    }
  }

  private func silenceFileURL() -> URL {
    let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    return dir.appendingPathComponent("orca-ts-silence.wav")
  }

  private func ensureSilenceFile() -> URL? {
    let url = silenceFileURL()
    let fm = FileManager.default
    if fm.fileExists(atPath: url.path) { return url }

    let sampleRate: UInt32 = 8000
    let seconds: UInt32 = 2
    let dataSize: UInt32 = sampleRate * seconds * 2
    var bytes: [UInt8] = []
    bytes.reserveCapacity(44 + Int(dataSize))

    func appendLE32(_ v: UInt32) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { bytes.append(contentsOf: $0) }
    }
    func appendLE16(_ v: UInt16) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { bytes.append(contentsOf: $0) }
    }

    bytes.append(contentsOf: Array("RIFF".utf8))
    appendLE32(36 + dataSize)
    bytes.append(contentsOf: Array("WAVE".utf8))
    bytes.append(contentsOf: Array("fmt ".utf8))
    appendLE32(16)
    appendLE16(1)
    appendLE16(1)
    appendLE32(sampleRate)
    appendLE32(sampleRate * 2)
    appendLE16(2)
    appendLE16(16)
    bytes.append(contentsOf: Array("data".utf8))
    appendLE32(dataSize)
    bytes.append(contentsOf: [UInt8](repeating: 0, count: Int(dataSize)))

    do {
      try Data(bytes).write(to: url, options: .atomic)
      return url
    } catch {
      return nil
    }
  }

  private func reactivate() {
    guard enabled else { return }
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .default, options: mixWithOthers ? [.mixWithOthers] : [])
      try session.setActive(true)
      if player == nil, let url = ensureSilenceFile() {
        let p = try AVAudioPlayer(contentsOf: url)
        p.numberOfLoops = -1
        p.volume = 1.0
        p.prepareToPlay()
        player = p
      }
      if player?.isPlaying != true {
        _ = player?.play()
      }
    } catch {
      // Session temporarily unavailable (e.g. phone call still active); next interruption-ended retries.
    }
  }

  private func statusOnQueue() -> [String: Any] {
    return [
      "enabled": enabled,
      "playing": player?.isPlaying == true,
      "mixWithOthers": mixWithOthers
    ]
  }

  func setEnabled(enabled: Bool, mixWithOthers: Bool) async -> [String: Any] {
    await withCheckedContinuation { continuation in
      queue.async {
        self.enabled = enabled
        self.mixWithOthers = mixWithOthers
        if enabled {
          self.reactivate()
        } else {
          self.player?.stop()
          try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        continuation.resume(returning: self.statusOnQueue())
      }
    }
  }

  func status() -> [String: Any] {
    return queue.sync { self.statusOnQueue() }
  }
}
