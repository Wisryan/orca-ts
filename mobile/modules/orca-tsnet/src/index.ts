import { requireOptionalNativeModule } from 'expo-modules-core'

export type TsnetNodeStatus = {
  status: 'idle' | 'starting' | 'needs-login' | 'connected' | 'failed' | string
  backendState?: string
  tailnetIp?: string
  authUrl?: string
  lastError?: string
  selfRelay?: string
  peerRoute?: string
  peerCurAddr?: string
  peerRelay?: string
  peerOnline?: boolean
  lastDialRttMs?: number
  lastPingMs?: number
  lastPingRoute?: string
  healthSummary?: string
  networkPath?: string
  consecutiveDialFailures?: number
  forwarderCount: number
  inFlightDials: number
  hasSavedIdentity?: boolean
}

export type TsnetPingResult = {
  ok: boolean
  latencyMs?: number
  route?: string
  endpoint?: string
  derpRegion?: string
  error?: string
}

export type OrcaTsnetModule = {
  getStatus(): TsnetNodeStatus
  startForwarder(host: string, port: number): number
  stopAllForwarders(): void
  start(authKey?: string | null, controlUrl?: string | null): Promise<TsnetNodeStatus>
  startLogin(authKey?: string | null, controlUrl?: string | null): Promise<TsnetNodeStatus>
  pingPeer(ip: string): Promise<TsnetPingResult>
  nudgeNetwork(peerIp?: string | null): Promise<TsnetPingResult | TsnetNodeStatus>
  stop(): Promise<TsnetNodeStatus>
  logout(): Promise<TsnetNodeStatus>
  addListener(
    eventName: 'onTsnetStatus',
    listener: (status: TsnetNodeStatus) => void
  ): { remove(): void }
}

export const OrcaTsnet =
  requireOptionalNativeModule<OrcaTsnetModule>('OrcaTsnet')
