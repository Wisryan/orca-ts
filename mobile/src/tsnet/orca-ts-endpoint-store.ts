import AsyncStorage from '@react-native-async-storage/async-storage'
import { isTailscaleEndpoint } from '../../../src/shared/remote-runtime/remote-runtime-tailscale-hint'
import { isLinkLocalEndpoint } from '../../../src/shared/network/link-local-address'
import { isLoopbackEndpoint } from '../../../src/shared/network/loopback-address'
import { normalizePairingBase64 } from '../../../src/shared/remote-runtime/pairing/mobile-pairing-base64'

const STORAGE_KEY = 'orca:ts:endpoints:v1'
const MAX_LEARNED_LAN_PER_HOST = 6
const MAX_FALLBACK_URLS = 8

export type OrcaTsTransportKind = 'lan' | 'tailscale-p2p' | 'tailscale-derp' | 'private-wss'

export type OrcaTsHostTelemetry = {
  hostId: string
  activeEndpoint: string | null
  activeKind: OrcaTsTransportKind | null
  activeLabel: string | null
  lastConnectedAt: number | null
  lastRaceSummary: string | null
  lastRaceMs: number | null
}

type PersistedEndpointState = {
  fallbackUrls: string[]
  lanByHost: Record<string, string[]>
}

export type OrcaTsEndpointSnapshot = {
  loaded: boolean
  fallbackUrls: readonly string[]
  lanByHost: Readonly<Record<string, readonly string[]>>
  telemetryByHost: Readonly<Record<string, OrcaTsHostTelemetry>>
}

let persisted: PersistedEndpointState = {
  fallbackUrls: [],
  lanByHost: {}
}
let loaded = false
let initPromise: Promise<void> | null = null
const telemetryByHost: Record<string, OrcaTsHostTelemetry> = {}
let snapshot: OrcaTsEndpointSnapshot = buildSnapshot()
const listeners = new Set<() => void>()
const manualOptimizeListeners = new Set<() => void>()

function buildSnapshot(): OrcaTsEndpointSnapshot {
  return {
    loaded,
    fallbackUrls: [...persisted.fallbackUrls],
    lanByHost: Object.fromEntries(
      Object.entries(persisted.lanByHost).map(([k, v]) => [k, [...v]])
    ),
    telemetryByHost: { ...telemetryByHost }
  }
}

function emit(): void {
  snapshot = buildSnapshot()
  for (const listener of listeners) {
    listener()
  }
}

async function savePersisted(): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(persisted))
  } catch {
    // Non-fatal: keep in-memory state active for this session.
  }
}

export function getOrcaTsEndpointSnapshot(): OrcaTsEndpointSnapshot {
  return snapshot
}

export function subscribeOrcaTsEndpoints(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function subscribeManualPathOptimize(listener: () => void): () => void {
  manualOptimizeListeners.add(listener)
  return () => {
    manualOptimizeListeners.delete(listener)
  }
}

export function triggerManualPathOptimize(): void {
  for (const listener of manualOptimizeListeners) {
    try {
      listener()
    } catch {
      // Ignore single-host errors.
    }
  }
}

export function initializeOrcaTsEndpointStore(): Promise<void> {
  if (initPromise) return initPromise
  initPromise = AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedEndpointState>
        const fallbackUrls = Array.isArray(parsed.fallbackUrls)
          ? dedupeNormalizedUrls(parsed.fallbackUrls, normalizeFallbackUrl).slice(0, MAX_FALLBACK_URLS)
          : []
        const lanByHost: Record<string, string[]> = {}
        if (parsed.lanByHost && typeof parsed.lanByHost === 'object') {
          for (const [hostId, list] of Object.entries(parsed.lanByHost)) {
            if (Array.isArray(list)) {
              const cleaned = dedupeNormalizedUrls(list, normalizeLanEndpoint).slice(
                0,
                MAX_LEARNED_LAN_PER_HOST
              )
              if (cleaned.length > 0) {
                lanByHost[hostId] = cleaned
              }
            }
          }
        }
        persisted = { fallbackUrls, lanByHost }
      }
      loaded = true
      emit()
    })
    .catch(() => {
      loaded = true
      emit()
    })
  return initPromise
}

function dedupeNormalizedUrls(
  rawList: readonly unknown[],
  normalizer: (raw: string) => string | null
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    if (typeof item !== 'string') continue
    const normalized = normalizer(item)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

export function normalizeFallbackUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
      return null
    }
    if (!parsed.hostname) return null
    if (isLoopbackEndpoint(trimmed) || isLinkLocalEndpoint(trimmed)) {
      return null
    }
    // Preserve exact path (e.g. secret path token), strip fragment.
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

export function isPrivateLanIpv4Host(hostname: string): boolean {
  const h = hostname.trim().toLowerCase()
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)
  if (m172) {
    const second = Number(m172[1])
    return second >= 16 && second <= 31
  }
  return false
}

export function normalizeLanEndpoint(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (isTailscaleEndpoint(trimmed) || isLoopbackEndpoint(trimmed) || isLinkLocalEndpoint(trimmed)) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      return null
    }
    if (!isPrivateLanIpv4Host(parsed.hostname)) {
      return null
    }
    parsed.hash = ''
    // Strip trailing slash on bare host:port for canonical dedup.
    const str = parsed.toString()
    return parsed.pathname === '/' && !parsed.search ? str.replace(/\/$/, '') : str
  } catch {
    return null
  }
}

export function isPrivateWssEndpoint(endpoint: string): boolean {
  const lower = endpoint.trim().toLowerCase()
  return lower.startsWith('wss://') && !isTailscaleEndpoint(endpoint)
}

export function formatEndpointShortHost(endpoint: string): string {
  try {
    const u = new URL(endpoint)
    return u.port ? `${u.hostname}:${u.port}` : u.hostname
  } catch {
    return endpoint
  }
}

export function describeTransportEndpoint(
  endpoint: string,
  tsnetPeerRoute?: string | null
): { kind: OrcaTsTransportKind; label: string } {
  if (isTailscaleEndpoint(endpoint)) {
    if (tsnetPeerRoute === 'direct') {
      return { kind: 'tailscale-p2p', label: 'Tailscale P2P 直连' }
    }
    if (tsnetPeerRoute?.startsWith('relay:')) {
      const region = tsnetPeerRoute.slice('relay:'.length)
      return { kind: 'tailscale-derp', label: `Tailscale 中转 (${region})` }
    }
    return { kind: 'tailscale-derp', label: 'Tailscale 内置通道' }
  }
  if (normalizeLanEndpoint(endpoint) !== null) {
    return { kind: 'lan', label: `局域网 / 校园内网直连 (${formatEndpointShortHost(endpoint)})` }
  }
  return { kind: 'private-wss', label: `私有 WSS (${formatEndpointShortHost(endpoint)})` }
}

export function getFallbackUrlsSnapshot(): readonly string[] {
  return persisted.fallbackUrls
}

export function getLearnedLanEndpoints(hostId: string): readonly string[] {
  return persisted.lanByHost[hostId] ?? []
}

export async function setGlobalFallbackUrls(urls: readonly string[]): Promise<string[]> {
  await initializeOrcaTsEndpointStore()
  const cleaned = dedupeNormalizedUrls(urls, normalizeFallbackUrl).slice(0, MAX_FALLBACK_URLS)
  persisted = { ...persisted, fallbackUrls: cleaned }
  await savePersisted()
  emit()
  triggerManualPathOptimize()
  return cleaned
}

export async function addGlobalFallbackUrls(urls: readonly string[]): Promise<string[]> {
  await initializeOrcaTsEndpointStore()
  const merged = dedupeNormalizedUrls(
    [...urls, ...persisted.fallbackUrls],
    normalizeFallbackUrl
  ).slice(0, MAX_FALLBACK_URLS)
  persisted = { ...persisted, fallbackUrls: merged }
  await savePersisted()
  emit()
  triggerManualPathOptimize()
  return merged
}

/**
 * Records desktop-reported direct LAN/campus endpoints (keeping most-recently-working first).
 * Returns true if any previously unseen LAN address was learned.
 */
export async function recordLearnedLanEndpoints(
  hostId: string,
  desktopEndpoints: readonly string[]
): Promise<boolean> {
  await initializeOrcaTsEndpointStore()
  const incoming = dedupeNormalizedUrls(desktopEndpoints, normalizeLanEndpoint)
  if (incoming.length === 0) return false
  const existing = persisted.lanByHost[hostId] ?? []
  const existingSet = new Set(existing)
  const hasNew = incoming.some((ep) => !existingSet.has(ep))
  // Put newly advertised live desktop LAN addresses first, followed by previously known ones.
  const merged = dedupeNormalizedUrls([...incoming, ...existing], normalizeLanEndpoint).slice(
    0,
    MAX_LEARNED_LAN_PER_HOST
  )
  const unchanged =
    merged.length === existing.length && merged.every((ep, idx) => ep === existing[idx])
  if (unchanged) return false
  persisted = {
    ...persisted,
    lanByHost: { ...persisted.lanByHost, [hostId]: merged }
  }
  await savePersisted()
  emit()
  return hasNew
}

export function promoteSucceededEndpoint(
  hostId: string,
  endpoint: string,
  tsnetPeerRoute?: string | null,
  raceSummary?: string | null,
  raceMs?: number | null
): void {
  const normalizedLan = normalizeLanEndpoint(endpoint)
  if (normalizedLan) {
    const existing = persisted.lanByHost[hostId] ?? []
    if (existing[0] !== normalizedLan) {
      const next = [normalizedLan, ...existing.filter((e) => e !== normalizedLan)].slice(
        0,
        MAX_LEARNED_LAN_PER_HOST
      )
      persisted = {
        ...persisted,
        lanByHost: { ...persisted.lanByHost, [hostId]: next }
      }
      void savePersisted()
    }
  }
  const desc = describeTransportEndpoint(endpoint, tsnetPeerRoute)
  telemetryByHost[hostId] = {
    hostId,
    activeEndpoint: endpoint,
    activeKind: desc.kind,
    activeLabel: desc.label,
    lastConnectedAt: Date.now(),
    lastRaceSummary: raceSummary ?? telemetryByHost[hostId]?.lastRaceSummary ?? null,
    lastRaceMs: raceMs ?? telemetryByHost[hostId]?.lastRaceMs ?? null
  }
  emit()
}

export function updateHostActiveTransportLabel(
  hostId: string,
  tsnetPeerRoute?: string | null
): void {
  const cur = telemetryByHost[hostId]
  if (!cur?.activeEndpoint) return
  const desc = describeTransportEndpoint(cur.activeEndpoint, tsnetPeerRoute)
  if (cur.activeKind === desc.kind && cur.activeLabel === desc.label) return
  telemetryByHost[hostId] = {
    ...cur,
    activeKind: desc.kind,
    activeLabel: desc.label
  }
  emit()
}

/**
 * Parses a one-scan / one-paste private channel configuration link:
 *   orca://ts-config?fallbacks=<base64url-json-string-array>
 * or
 *   orca://ts-config?url=<encoded-wss-1>&url=<encoded-wss-2>
 */
export function parseOrcaTsConfigUrl(raw: string): string[] | null {
  const trimmed = raw.trim()
  if (!/^orca:\/\/ts-config(?:[/?#]|$)/i.test(trimmed)) {
    return null
  }
  const qIdx = trimmed.indexOf('?')
  if (qIdx === -1) return null
  const query = trimmed.slice(qIdx + 1).split('#')[0] ?? ''
  const params = new URLSearchParams(query)
  const urls: string[] = []

  const b64 = params.get('fallbacks')
  if (b64) {
    try {
      const decoded = atob(normalizePairingBase64(b64))
      const parsed = JSON.parse(decoded) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') urls.push(item)
        }
      }
    } catch {
      return null
    }
  }

  for (const u of params.getAll('url')) {
    urls.push(u)
  }

  const cleaned = dedupeNormalizedUrls(urls, normalizeFallbackUrl)
  return cleaned.length > 0 ? cleaned : null
}

/**
 * Extracts optional `&fallback=...` parameters from an `orca://pair?code=...&fallback=...` link.
 */
export function extractFallbacksFromPairingUrl(raw: string): string[] {
  const trimmed = raw.trim()
  if (!/^orca:\/\/pair(?:[/?#]|$)/i.test(trimmed)) return []
  const qIdx = trimmed.indexOf('?')
  if (qIdx === -1) return []
  const query = trimmed.slice(qIdx + 1).split('#')[0] ?? ''
  const params = new URLSearchParams(query)
  const out: string[] = []
  for (const val of params.getAll('fallback')) {
    out.push(val)
  }
  const b64 = params.get('fallbacks')
  if (b64) {
    try {
      const parsed = JSON.parse(atob(normalizePairingBase64(b64))) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') out.push(item)
        }
      }
    } catch {
      // Ignore malformed optional fallbacks param.
    }
  }
  return dedupeNormalizedUrls(out, normalizeFallbackUrl)
}
