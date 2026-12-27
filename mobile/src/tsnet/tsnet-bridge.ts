import { AppState, Platform } from 'react-native'
import * as WebBrowser from 'expo-web-browser'
import {
  OrcaTsnet,
  type TsnetNodeStatus,
  type TsnetPingResult
} from '../../modules/orca-tsnet/src'
import { tailscaleHostOfEndpoint } from '../../../src/shared/remote-runtime/remote-runtime-tailscale-hint'
import { initializeOrcaTsEndpointStore } from './orca-ts-endpoint-store'

const IDLE_SNAPSHOT: TsnetNodeStatus = {
  status: 'idle',
  forwarderCount: 0,
  inFlightDials: 0
}

let current: TsnetNodeStatus = IDLE_SNAPSHOT
let initialized = false
const listeners = new Set<() => void>()
const forwarderPortCache = new Map<string, number>()
let loginInFlight: Promise<TsnetNodeStatus> | null = null

function readNativeSnapshot(): TsnetNodeStatus {
  if (!OrcaTsnet) return IDLE_SNAPSHOT
  try {
    return OrcaTsnet.getStatus()
  } catch {
    return IDLE_SNAPSHOT
  }
}

function publish(next: TsnetNodeStatus): void {
  const prevStatus = current.status
  current = next
  // Only drop cached loopback forwarder ports when the node actually reset or forwarders cleared.
  if (
    next.status === 'idle' ||
    next.status === 'failed' ||
    next.forwarderCount === 0 ||
    (prevStatus !== 'connected' && next.status === 'connected')
  ) {
    forwarderPortCache.clear()
  }
  for (const listener of listeners) {
    listener()
  }
}

export function getTsnetStatusSnapshot(): TsnetNodeStatus {
  return current
}

export function subscribeTsnetStatus(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isEmbeddedTsnetAvailable(): boolean {
  return Platform.OS === 'ios' && OrcaTsnet !== null
}

export function startEmbeddedTailscale(): Promise<TsnetNodeStatus> {
  if (!OrcaTsnet) return Promise.resolve(current)
  return OrcaTsnet.start(null, null).then((s) => {
    publish(s)
    return s
  })
}

export async function restartEmbeddedTailscale(): Promise<TsnetNodeStatus> {
  if (!OrcaTsnet) return current
  forwarderPortCache.clear()
  const stopped = await OrcaTsnet.stop()
  publish(stopped)
  const started = await OrcaTsnet.start(null, null)
  publish(started)
  return started
}

export async function pingTailscalePeer(ip: string): Promise<TsnetPingResult> {
  if (!OrcaTsnet || !ip.trim()) {
    return { ok: false, error: 'unavailable' }
  }
  try {
    return await OrcaTsnet.pingPeer(ip.trim())
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function nudgeEmbeddedTailscaleNetwork(peerIp?: string | null): Promise<void> {
  if (!OrcaTsnet) return
  try {
    await OrcaTsnet.nudgeNetwork(peerIp ?? null)
    publish(readNativeSnapshot())
  } catch {
    // Best-effort network nudge.
  }
}

export function initializeEmbeddedTsnet(): () => void {
  void initializeOrcaTsEndpointStore()
  if (!isEmbeddedTsnetAvailable() || initialized) return () => {}
  initialized = true
  current = readNativeSnapshot()

  const sub = OrcaTsnet!.addListener('onTsnetStatus', (next) => {
    publish(next)
  })

  // Bring up the node immediately (reuses saved credentials without browser login).
  startEmbeddedTailscale().catch(() => {})

  let lastNudgeAt = 0
  const appSub = AppState.addEventListener('change', (state) => {
    if (state !== 'active') return
    const s = readNativeSnapshot()
    publish(s)
    if (s.status === 'idle' || s.status === 'failed') {
      startEmbeddedTailscale().catch(() => {})
    } else if (s.status === 'connected') {
      const now = Date.now()
      if (now - lastNudgeAt >= 8_000) {
        lastNudgeAt = now
        void nudgeEmbeddedTailscaleNetwork()
      }
    }
  })

  return () => {
    sub.remove()
    appSub.remove()
  }
}

function parsePortAndSuffix(endpoint: string): { port: number; suffix: string } | null {
  const m = endpoint.match(/^[a-z]+:\/\/(?:\[[^\]]+\]|[^/?#]+)([^#]*)$/i)
  if (!m) return null
  const afterScheme = endpoint.replace(/^[a-z]+:\/\//i, '')
  const authorityEnd = afterScheme.search(/[/?#]/)
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd)
  const suffix = authorityEnd === -1 ? '' : afterScheme.slice(authorityEnd)
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']')
    const rest = authority.slice(closeIdx + 1)
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : endpoint.startsWith('wss:') ? 443 : 80
    return { port, suffix }
  }
  const colonIdx = authority.lastIndexOf(':')
  if (colonIdx === -1) {
    return { port: endpoint.startsWith('wss:') ? 443 : 80, suffix }
  }
  const port = Number(authority.slice(colonIdx + 1))
  return { port, suffix }
}

export function resolveDirectSocketEndpoint(endpoint: string): string {
  try {
    if (!isEmbeddedTsnetAvailable()) return endpoint
    const host = tailscaleHostOfEndpoint(endpoint)
    if (!host || host.includes(':')) return endpoint

    const nativeStatus = readNativeSnapshot()
    if (
      nativeStatus.status !== 'starting' &&
      nativeStatus.status !== 'needs-login' &&
      nativeStatus.status !== 'connected'
    ) {
      if (nativeStatus.status === 'idle') {
        startEmbeddedTailscale().catch(() => {})
      }
      return endpoint
    }

    const parsed = parsePortAndSuffix(endpoint)
    if (!parsed || !(parsed.port >= 1 && parsed.port <= 65535)) return endpoint

    const key = `${host.toLowerCase()}:${parsed.port}`
    let localPort = forwarderPortCache.get(key)
    if (localPort === undefined) {
      localPort = OrcaTsnet!.startForwarder(host, parsed.port)
      forwarderPortCache.set(key, localPort)
    }

    const schemeMatch = endpoint.match(/^([a-z]+):\/\//i)
    const scheme = schemeMatch ? schemeMatch[1] : 'ws'
    return `${scheme}://127.0.0.1:${localPort}${parsed.suffix}`
  } catch {
    return endpoint
  }
}

export async function loginEmbeddedTailscale(): Promise<TsnetNodeStatus> {
  const mod = OrcaTsnet
  if (!mod) return current
  if (loginInFlight) return loginInFlight

  loginInFlight = (async () => {
    const started = await mod.startLogin(null, null)
    publish(started)
    if (started.status === 'connected') return started
    const authUrl = started.authUrl ?? readNativeSnapshot().authUrl
    if (!authUrl) return started

    const connectedPromise = new Promise<void>((resolve) => {
      const sub = mod.addListener('onTsnetStatus', (s) => {
        publish(s)
        if (s.status === 'connected') {
          sub.remove()
          resolve()
        }
      })
    })

    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      setTimeout(() => resolve('timeout'), 10 * 60 * 1000)
    })

    await WebBrowser.dismissBrowser().catch(() => {})
    const browserPromise = WebBrowser.openBrowserAsync(authUrl, {
      dismissButtonStyle: 'cancel',
      showTitle: true
    })

    const winner = await Promise.race([
      connectedPromise.then(() => 'connected' as const),
      browserPromise.then(() => 'dismissed' as const),
      timeoutPromise
    ])

    if (winner !== 'dismissed') {
      await WebBrowser.dismissBrowser().catch(() => {})
    }
    try {
      await browserPromise
    } catch {
      // Dismissed.
    }
    return readNativeSnapshot()
  })().finally(() => {
    loginInFlight = null
  })

  return loginInFlight
}

export async function loginEmbeddedTailscaleWithKey(
  authKey: string
): Promise<TsnetNodeStatus> {
  const mod = OrcaTsnet
  if (!mod) return current
  const trimmed = authKey.trim()
  if (!trimmed) return current
  const started = await mod.startLogin(trimmed, null)
  publish(started)
  if (started.status === 'connected') return started

  return new Promise<TsnetNodeStatus>((resolve) => {
    const timer = setTimeout(() => {
      sub.remove()
      resolve(readNativeSnapshot())
    }, 45_000)
    const sub = mod.addListener('onTsnetStatus', (s) => {
      publish(s)
      if (s.status === 'connected' || s.status === 'failed') {
        clearTimeout(timer)
        sub.remove()
        resolve(s)
      }
    })
  })
}

export async function logoutEmbeddedTailscale(): Promise<TsnetNodeStatus> {
  if (!OrcaTsnet) return current
  forwarderPortCache.clear()
  const next = await OrcaTsnet.logout()
  publish(next)
  return next
}
