import { requireOptionalNativeModule } from 'expo-modules-core'

export type TsnetNodeStatus = {
  status: 'idle' | 'starting' | 'needs-login' | 'connected' | 'failed' | string
  backendState?: string
  tailnetIp?: string
  authUrl?: string
  lastError?: string
  forwarderCount: number
  inFlightDials: number
  hasSavedIdentity?: boolean
}

export type OrcaTsnetModule = {
  getStatus(): TsnetNodeStatus
  startForwarder(host: string, port: number): number
  stopAllForwarders(): void
  start(authKey?: string | null, controlUrl?: string | null): Promise<TsnetNodeStatus>
  startLogin(authKey?: string | null, controlUrl?: string | null): Promise<TsnetNodeStatus>
  stop(): Promise<TsnetNodeStatus>
  logout(): Promise<TsnetNodeStatus>
  addListener(
    eventName: 'onTsnetStatus',
    listener: (status: TsnetNodeStatus) => void
  ): { remove(): void }
}

export const OrcaTsnet =
  requireOptionalNativeModule<OrcaTsnetModule>('OrcaTsnet')
