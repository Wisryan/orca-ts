import ExpoModulesCore

public class OrcaBgKeepaliveModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OrcaBgKeepalive")

    Function("status") { () -> [String: Any] in
      KeepaliveAudioManager.shared.status()
    }

    AsyncFunction("setEnabled") { (enabled: Bool, mixWithOthers: Bool?) async -> [String: Any] in
      await KeepaliveAudioManager.shared.setEnabled(enabled: enabled, mixWithOthers: mixWithOthers ?? false)
    }
  }
}
