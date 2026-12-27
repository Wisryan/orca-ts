import ExpoModulesCore

public class OrcaTsnetModule: Module {
  private let core = TsnetBridgeCore.shared

  public func definition() -> ModuleDefinition {
    Name("OrcaTsnet")

    Events("onTsnetStatus")

    OnCreate {
      self.core.onStatusChange = { [weak self] snapshot in
        self?.sendEvent("onTsnetStatus", snapshot)
      }
      self.sendEvent("onTsnetStatus", self.core.snapshot())
    }

    Function("getStatus") { () -> [String: Any] in
      self.core.snapshot()
    }

    Function("startForwarder") { (host: String, port: Int) throws -> Int in
      try self.core.startForwarder(host: host, port: port)
    }

    Function("stopAllForwarders") {
      self.core.stopAllForwarders()
    }

    AsyncFunction("start") { (authKey: String?, controlUrl: String?) async throws -> [String: Any] in
      try await self.core.start(authKey: authKey, controlUrl: controlUrl)
    }

    AsyncFunction("startLogin") { (authKey: String?, controlUrl: String?) async throws -> [String: Any] in
      try await self.core.startLogin(authKey: authKey, controlUrl: controlUrl)
    }

    AsyncFunction("pingPeer") { (ip: String) async -> [String: Any] in
      await self.core.pingPeer(ip: ip)
    }

    AsyncFunction("nudgeNetwork") { (peerIp: String?) async -> [String: Any] in
      await self.core.nudgeNetwork(peerIp: peerIp)
    }

    AsyncFunction("stop") { () async -> [String: Any] in
      await self.core.stop(wipeIdentity: false)
    }

    AsyncFunction("logout") { () async -> [String: Any] in
      await self.core.logout()
    }
  }
}
