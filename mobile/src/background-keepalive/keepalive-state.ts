import AsyncStorage from '@react-native-async-storage/async-storage'
import { OrcaBgKeepalive } from '../../modules/orca-bg-keepalive/src'

const ENABLED_KEY = 'orca:backgroundKeepaliveEnabled:v1'
const MIX_KEY = 'orca:backgroundKeepaliveMixWithOthers:v1'

export type KeepaliveSnapshot = {
  enabled: boolean
  mixWithOthers: boolean
  playing: boolean
  loaded: boolean
}

let snapshot: KeepaliveSnapshot = {
  enabled: false,
  mixWithOthers: false,
  playing: false,
  loaded: false
}
const listeners = new Set<() => void>()
let initStarted = false

function emit(next: KeepaliveSnapshot): void {
  snapshot = next
  for (const listener of listeners) {
    listener()
  }
}

export function getKeepaliveSnapshot(): KeepaliveSnapshot {
  return snapshot
}

export function subscribeKeepalive(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isBackgroundKeepaliveEnabled(): boolean {
  return snapshot.enabled
}

export async function setBackgroundKeepaliveEnabled(
  enabled: boolean,
  mixWithOthers?: boolean
): Promise<void> {
  const mix = mixWithOthers ?? snapshot.mixWithOthers
  snapshot = { ...snapshot, enabled, mixWithOthers: mix }
  for (const listener of listeners) listener()

  await AsyncStorage.setItem(ENABLED_KEY, enabled ? 'true' : 'false').catch(() => {})
  await AsyncStorage.setItem(MIX_KEY, mix ? 'true' : 'false').catch(() => {})

  if (OrcaBgKeepalive) {
    try {
      const st = await OrcaBgKeepalive.setEnabled(enabled, mix)
      emit({ enabled: st.enabled, mixWithOthers: st.mixWithOthers, playing: st.playing, loaded: true })
      return
    } catch {
      // Keep requested state in JS; native status re-syncs on next read.
    }
  }
  emit({ ...snapshot, loaded: true })
}

export function initializeBackgroundKeepalive(): Promise<void> {
  if (initStarted) {
    return Promise.resolve()
  }
  initStarted = true
  return Promise.all([
    AsyncStorage.getItem(ENABLED_KEY).catch(() => null),
    AsyncStorage.getItem(MIX_KEY).catch(() => null)
  ]).then(([rawEnabled, rawMix]) => {
    const enabled = rawEnabled === 'true'
    const mix = rawMix === 'true'
    emit({ enabled, mixWithOthers: mix, playing: false, loaded: true })
    if (OrcaBgKeepalive) {
      return OrcaBgKeepalive.setEnabled(enabled, mix)
        .then((st) => {
          emit({ enabled: st.enabled, mixWithOthers: st.mixWithOthers, playing: st.playing, loaded: true })
        })
        .catch(() => {})
    }
    return undefined
  })
}
