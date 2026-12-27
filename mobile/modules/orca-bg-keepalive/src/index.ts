import { requireOptionalNativeModule } from 'expo-modules-core'

export type OrcaBgKeepaliveStatus = {
  enabled: boolean
  playing: boolean
  mixWithOthers: boolean
}

export type OrcaBgKeepaliveModule = {
  status(): OrcaBgKeepaliveStatus
  setEnabled(enabled: boolean, mixWithOthers?: boolean | null): Promise<OrcaBgKeepaliveStatus>
}

export const OrcaBgKeepalive =
  requireOptionalNativeModule<OrcaBgKeepaliveModule>('OrcaBgKeepalive')
