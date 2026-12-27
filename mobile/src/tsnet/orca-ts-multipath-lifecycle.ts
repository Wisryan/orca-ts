import {
  PAIRING_GET_DIRECT_ENDPOINTS_METHOD,
  PairingGetDirectEndpointsResultSchema
} from '../../../src/shared/remote-runtime/pairing/pairing-direct-endpoints-contract'
import {
  isTailscaleEndpoint,
  tailscaleHostOfEndpoint
} from '../../../src/shared/remote-runtime/remote-runtime-tailscale-hint'
import type { ConnectionLogSink } from '../diagnostics/connection/connection-log-types'
import type { HostProfile } from '../host-catalog/host-profile'
import { isBackgroundKeepaliveEnabled } from '../background-keepalive/keepalive-state'
import { prepareMobileDeviceKeyAuthSession } from '../transport/encryption/mobile-device-key-auth-session'
import { connect } from '../transport/rpc/direct-rpc-connect'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'
import { bindDeferredRpcOperation, defineRpcOperation } from '../transport/rpc/rpc-operation'
import { rpcResultVariant } from '../transport/rpc/rpc-operation-result-reader'
import type { ForegroundNudgeReason } from '../transport/connection/connection-state'
import type {
  MobileConnectionPath,
  StableLogicalRpcClient
} from '../transport/connection/stable-logical-rpc-client'
import { waitForAuthenticated } from '../transport/relay/replacement-session-authentication'
import {
  formatEndpointShortHost,
  getFallbackUrlsSnapshot,
  getLearnedLanEndpoints,
  initializeOrcaTsEndpointStore,
  normalizeLanEndpoint,
  promoteSucceededEndpoint,
  recordLearnedLanEndpoints,
  subscribeManualPathOptimize,
  subscribeOrcaTsEndpoints,
  updateHostActiveTransportLabel
} from './orca-ts-endpoint-store'
import {
  getTsnetStatusSnapshot,
  nudgeEmbeddedTailscaleNetwork,
  pingTailscalePeer,
  subscribeTsnetStatus
} from './tsnet-bridge'

const pairingDirectEndpointsRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'pairing.direct-endpoints',
    method: PAIRING_GET_DIRECT_ENDPOINTS_METHOD,
    acceptance: 'require-result-or-throw',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('direct-endpoints', PairingGetDirectEndpointsResultSchema)
  })
)

const RACE_HEADSTART_MS = 250
const RACE_AUTH_TIMEOUT_MS = 9_000
const LAN_PROMOTE_TIMEOUT_MS = 1_800
const TAILSCALE_PROMOTE_TIMEOUT_MS = 4_500
const PROMOTE_COOLDOWN_MS = 20_000
const PROMOTE_PERIODIC_MS = 35_000
const DIRECT_ENDPOINTS_REFRESH_MIN_MS = 15_000
const TAILSCALE_FAST_PING_THRESHOLD_MS = 140
const RECOVERY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000]

export type MultiPathCandidate = {
  endpoint: string
  tier: 'lan' | 'tailscale' | 'private-wss'
  /** Lower rank is strictly preferred (1 = LAN, 2 = Tailscale, 3+ = Private WSS in configured order). */
  rank: number
  logicalPath: MobileConnectionPath
}

export function buildMultiPathCandidates(args: {
  tailscaleEndpoint: string
  learnedLanEndpoints: readonly string[]
  fallbackUrls: readonly string[]
  includeTailscale: boolean
}): MultiPathCandidate[] {
  const out: MultiPathCandidate[] = []
  const seen = new Set<string>()
  const push = (candidate: MultiPathCandidate) => {
    if (seen.has(candidate.endpoint)) return
    seen.add(candidate.endpoint)
    out.push(candidate)
  }

  for (const lan of args.learnedLanEndpoints.slice(0, 3)) {
    push({ endpoint: lan, tier: 'lan', rank: 1, logicalPath: 'lan' })
  }

  if (args.includeTailscale && args.tailscaleEndpoint) {
    push({
      endpoint: args.tailscaleEndpoint,
      tier: 'tailscale',
      rank: 2,
      logicalPath: 'tailscale'
    })
  }

  args.fallbackUrls.forEach((url, idx) => {
    push({
      endpoint: url,
      tier: 'private-wss',
      rank: 3 + idx,
      // Keep 'tailscale' logical path so upstream Orca Relay suspension/billing logic never triggers.
      logicalPath: 'tailscale'
    })
  })

  return out
}

export function shouldPromoteFromWssToTailscale(tsStatus: {
  status: string
  peerRoute?: string
  lastPingMs?: number
}): boolean {
  if (tsStatus.status !== 'connected') return false
  if (tsStatus.peerRoute === 'direct') return true
  if (typeof tsStatus.lastPingMs === 'number' && tsStatus.lastPingMs <= TAILSCALE_FAST_PING_THRESHOLD_MS) {
    return true
  }
  return false
}

type MultiPathLifecycle = {
  setForeground(foreground: boolean, fromBackground?: boolean): void
  setHeld?(held: boolean): void
  demand?(): void
  nudge(reason: ForegroundNudgeReason): void
  stop(): void
}

/**
 * Orca TS 4-path parallel racing + seamless zero-drop hot-migration lifecycle:
 *   Tier 1: Auto-learned LAN / campus direct (2-8ms)
 *   Tier 2: Embedded userspace Tailscale (P2P 20-45ms / private DERP)
 *   Tier 3+: User-configured private WSS tunnels (zero wakeup penalty, Shadowrocket-proof)
 * Never auto-upgrades to or touches official Orca Relay.
 */
export function startOrcaTsMultiPathLifecycle(
  logical: StableLogicalRpcClient,
  host: HostProfile,
  onLog: ConnectionLogSink
): MultiPathLifecycle {
  let stopped = false
  let foreground = true
  let held = true
  let activeEndpoint = host.endpoint
  let activeRank = isTailscaleEndpoint(host.endpoint) ? 2 : 1
  let raceSeq = 0
  let raceInFlight: { seq: number; startedAt: number; abort: AbortController } | null = null
  let promoteInFlight = false
  let lastPromoteAt = 0
  let lastEndpointsReadAt = 0
  let recoveryAttempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let periodicPromoteTimer: ReturnType<typeof setInterval> | null = null
  let initialRaceTimer: ReturnType<typeof setTimeout> | null = null
  let lastTsnetStatus = getTsnetStatusSnapshot().status

  const tsPeerHost = tailscaleHostOfEndpoint(host.endpoint)

  const logInfo = (message: string, detail: string) => {
    onLog({
      id: `ts-mp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      level: 'info',
      message,
      detail
    })
  }

  const canRunNetworkWork = (): boolean =>
    !stopped && (foreground || isBackgroundKeepaliveEnabled())

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const openCandidate = (endpoint: string): RpcClient =>
    connect(endpoint, host.deviceToken, host.publicKeyB64, {
      onLog,
      hostId: host.id,
      previouslyConnected: true,
      prepareDeviceKeyAuth: (allowDeviceKey) =>
        prepareMobileDeviceKeyAuthSession({
          hostId: host.id,
          allowDeviceKey,
          deviceToken: host.deviceToken
        })
    })

  const refreshDesktopLanEndpoints = async (force = false): Promise<void> => {
    if (stopped || logical.getState() !== 'connected') return
    const now = Date.now()
    if (!force && now - lastEndpointsReadAt < DIRECT_ENDPOINTS_REFRESH_MIN_MS) return
    lastEndpointsReadAt = now
    try {
      const reply = await pairingDirectEndpointsRead.request(logical, {})
      const parsed = pairingDirectEndpointsRead.interpret(reply)
      const learnedNew = await recordLearnedLanEndpoints(host.id, parsed.endpoints)
      if (learnedNew && activeRank > 1 && canRunNetworkWork()) {
        logInfo('Learned new desktop LAN address', 'Probing LAN fast path')
        void runPromotionProbe(true)
      }
    } catch {
      // Older desktops or brief transient drops; try again on next connect/resume.
    }
  }

  const scheduleRecoveryRetry = () => {
    clearRetryTimer()
    if (!canRunNetworkWork() || logical.getState() === 'connected' || !held) return
    const delay =
      RECOVERY_RETRY_DELAYS_MS[Math.min(recoveryAttempt, RECOVERY_RETRY_DELAYS_MS.length - 1)]!
    recoveryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (canRunNetworkWork() && logical.getState() !== 'connected') {
        void startRecoveryRace('backoff-retry')
      }
    }, delay)
  }

  const cancelActiveRace = () => {
    if (raceInFlight) {
      raceInFlight.abort.abort()
      raceInFlight = null
    }
  }

  const startRecoveryRace = async (reason: string, forceReplaceStale = false): Promise<void> => {
    await initializeOrcaTsEndpointStore()
    if (!canRunNetworkWork() || logical.getState() === 'connected') return

    const now = Date.now()
    if (raceInFlight) {
      if (!forceReplaceStale || now - raceInFlight.startedAt < 1_200) {
        return
      }
      cancelActiveRace()
    }

    clearRetryTimer()
    const tsSnap = getTsnetStatusSnapshot()
    const candidates = buildMultiPathCandidates({
      tailscaleEndpoint: host.endpoint,
      learnedLanEndpoints: getLearnedLanEndpoints(host.id),
      fallbackUrls: getFallbackUrlsSnapshot(),
      includeTailscale: tsSnap.status === 'connected' || tsSnap.status === 'starting'
    })

    // Nothing beyond the single active endpoint to race.
    const racers = candidates.filter(
      (c) => c.endpoint !== activeEndpoint || logical.getState() === 'disconnected'
    )
    if (racers.length === 0) {
      return
    }

    const seq = ++raceSeq
    const abort = new AbortController()
    const startedAt = Date.now()
    raceInFlight = { seq, startedAt, abort }

    const fastTier = racers.filter((c) => c.tier === 'lan' || c.tier === 'tailscale')
    const wssTier = racers.filter((c) => c.tier === 'private-wss')
    const tsReady = tsSnap.status === 'connected'
    const wssHeadstartMs = fastTier.length > 0 && tsReady ? RACE_HEADSTART_MS : 0

    logInfo(
      `Multi-path race started (${reason})`,
      racers.map((r) => `${r.tier}:${formatEndpointShortHost(r.endpoint)}`).join(', ')
    )

    const sessions = new Set<RpcClient>()
    let winnerSettled = false
    let remaining = racers.length
    let staggerTimer: ReturnType<typeof setTimeout> | null = null

    const closeAllExcept = (keep?: RpcClient) => {
      for (const s of sessions) {
        if (s !== keep) {
          try {
            s.close()
          } catch {
            // Ignore close errors.
          }
        }
      }
      sessions.clear()
    }

    const cleanup = (keep?: RpcClient) => {
      if (staggerTimer !== null) {
        clearTimeout(staggerTimer)
        staggerTimer = null
      }
      closeAllExcept(keep)
      if (raceInFlight?.seq === seq) {
        raceInFlight = null
      }
    }

    abort.signal.addEventListener(
      'abort',
      () => {
        if (!winnerSettled) {
          winnerSettled = true
          cleanup()
        }
      },
      { once: true }
    )

    const finishLoss = () => {
      remaining -= 1
      if (remaining <= 0 && !winnerSettled) {
        winnerSettled = true
        cleanup()
        if (!stopped && logical.getState() !== 'connected') {
          scheduleRecoveryRetry()
        }
      }
    }

    const launchCandidate = (candidate: MultiPathCandidate) => {
      if (winnerSettled || abort.signal.aborted || stopped || logical.getState() === 'connected') {
        finishLoss()
        return
      }
      let session: RpcClient
      try {
        session = openCandidate(candidate.endpoint)
      } catch {
        finishLoss()
        return
      }
      sessions.add(session)
      const subscribeAbort = (check: () => void) => {
        abort.signal.addEventListener('abort', check, { once: true })
        return () => abort.signal.removeEventListener('abort', check)
      }
      void waitForAuthenticated(
        session,
        RACE_AUTH_TIMEOUT_MS,
        () => winnerSettled || abort.signal.aborted || stopped || logical.getState() === 'connected',
        subscribeAbort
      ).then(
        async () => {
          if (
            winnerSettled ||
            abort.signal.aborted ||
            stopped ||
            logical.getState() === 'connected'
          ) {
            try {
              session.close()
            } catch {
              // Ignore.
            }
            sessions.delete(session)
            finishLoss()
            return
          }
          winnerSettled = true
          const elapsedMs = Math.max(1, Date.now() - startedAt)
          cleanup(session)
          try {
            await logical.migrateTo(
              session,
              candidate.logicalPath,
              2_500,
              () => stopped || logical.getState() === 'connected'
            )
            activeEndpoint = candidate.endpoint
            activeRank = candidate.rank
            recoveryAttempt = 0
            promoteSucceededEndpoint(
              host.id,
              candidate.endpoint,
              getTsnetStatusSnapshot().peerRoute,
              `${candidate.tier} won in ${elapsedMs}ms (${reason})`,
              elapsedMs
            )
            logInfo(
              `Multi-path winner: ${candidate.tier}`,
              `${formatEndpointShortHost(candidate.endpoint)} (${elapsedMs}ms)`
            )
            void refreshDesktopLanEndpoints(false)
            // If fallback WSS won first, quietly probe faster LAN/Tailscale P2P shortly after.
            if (candidate.rank > 1) {
              setTimeout(() => {
                if (canRunNetworkWork() && logical.getState() === 'connected') {
                  void runPromotionProbe(true)
                }
              }, 2_000)
            }
          } catch {
            // Active session already recovered on its own before migration completed.
            try {
              session.close()
            } catch {
              // Ignore.
            }
          }
        },
        () => {
          try {
            session.close()
          } catch {
            // Ignore.
          }
          sessions.delete(session)
          finishLoss()
        }
      )
    }

    for (const c of fastTier) {
      launchCandidate(c)
    }

    if (wssTier.length > 0) {
      if (wssHeadstartMs <= 0) {
        for (const c of wssTier) {
          launchCandidate(c)
        }
      } else {
        staggerTimer = setTimeout(() => {
          staggerTimer = null
          for (const c of wssTier) {
            launchCandidate(c)
          }
        }, wssHeadstartMs)
      }
    }
  }

  /**
   * Quietly checks strictly faster paths while already connected, and hot-migrates with zero drop.
   */
  const runPromotionProbe = async (bypassCooldown = false): Promise<void> => {
    await initializeOrcaTsEndpointStore()
    if (!canRunNetworkWork() || logical.getState() !== 'connected' || promoteInFlight) return
    if (activeRank <= 1) return

    const now = Date.now()
    if (!bypassCooldown && now - lastPromoteAt < PROMOTE_COOLDOWN_MS) return

    const tsSnap = getTsnetStatusSnapshot()
    const lanCandidates = getLearnedLanEndpoints(host.id)
      .slice(0, 2)
      .map(
        (ep): MultiPathCandidate => ({
          endpoint: ep,
          tier: 'lan',
          rank: 1,
          logicalPath: 'lan'
        })
      )

    const betterCandidates: MultiPathCandidate[] = [...lanCandidates]

    if (activeRank > 2) {
      // Trigger a quick disco ping first when considering promoting from WSS -> Tailscale.
      if (tsPeerHost && tsSnap.status === 'connected') {
        const ping = await pingTailscalePeer(tsPeerHost)
        const latestTs = getTsnetStatusSnapshot()
        if (
          shouldPromoteFromWssToTailscale({
            status: latestTs.status,
            peerRoute: ping.ok ? ping.route : latestTs.peerRoute,
            lastPingMs: ping.ok ? ping.latencyMs : latestTs.lastPingMs
          })
        ) {
          betterCandidates.push({
            endpoint: host.endpoint,
            tier: 'tailscale',
            rank: 2,
            logicalPath: 'tailscale'
          })
        }
      }
      // Also allow promoting from secondary WSS (e.g. CF 443) back to primary WSS (Direct 8443).
      const fallbacks = getFallbackUrlsSnapshot()
      for (let i = 0; i < fallbacks.length; i += 1) {
        const rank = 3 + i
        if (rank < activeRank) {
          betterCandidates.push({
            endpoint: fallbacks[i]!,
            tier: 'private-wss',
            rank,
            logicalPath: 'tailscale'
          })
        }
      }
    }

    if (betterCandidates.length === 0) return

    promoteInFlight = true
    lastPromoteAt = Date.now()
    try {
      for (const candidate of betterCandidates) {
        if (!canRunNetworkWork() || logical.getState() !== 'connected' || candidate.rank >= activeRank) {
          return
        }
        const t0 = Date.now()
        const timeoutMs =
          candidate.tier === 'lan' ? LAN_PROMOTE_TIMEOUT_MS : TAILSCALE_PROMOTE_TIMEOUT_MS
        const probeSession = openCandidate(candidate.endpoint)
        try {
          await waitForAuthenticated(
            probeSession,
            timeoutMs,
            () => stopped || logical.getState() !== 'connected' || candidate.rank >= activeRank
          )
          if (stopped || logical.getState() !== 'connected' || candidate.rank >= activeRank) {
            probeSession.close()
            return
          }
          await logical.migrateTo(
            probeSession,
            candidate.logicalPath,
            2_500,
            () => stopped || logical.getState() !== 'connected' || candidate.rank >= activeRank
          )
          const elapsedMs = Math.max(1, Date.now() - t0)
          activeEndpoint = candidate.endpoint
          activeRank = candidate.rank
          promoteSucceededEndpoint(
            host.id,
            candidate.endpoint,
            getTsnetStatusSnapshot().peerRoute,
            `promoted to ${candidate.tier} (${elapsedMs}ms)`,
            elapsedMs
          )
          logInfo(
            `Promoted silently to ${candidate.tier}`,
            `${formatEndpointShortHost(candidate.endpoint)} (${elapsedMs}ms)`
          )
          return
        } catch {
          try {
            probeSession.close()
          } catch {
            // Ignore.
          }
        }
      }
    } finally {
      promoteInFlight = false
    }
  }

  // Track logical connection state transitions.
  const unsubState = logical.onStateChange((next) => {
    if (stopped) return
    if (next === 'connected') {
      recoveryAttempt = 0
      clearRetryTimer()
      cancelActiveRace()
      promoteSucceededEndpoint(host.id, activeEndpoint, getTsnetStatusSnapshot().peerRoute)
      void refreshDesktopLanEndpoints(false)
      return
    }
    if (next === 'reconnecting' || next === 'disconnected') {
      if (canRunNetworkWork()) {
        void startRecoveryRace(`state:${next}`)
      }
    }
  })

  // React to embedded Tailscale becoming ready or changing P2P/DERP state.
  const unsubTsnet = subscribeTsnetStatus(() => {
    if (stopped) return
    const snap = getTsnetStatusSnapshot()
    const prev = lastTsnetStatus
    lastTsnetStatus = snap.status
    updateHostActiveTransportLabel(host.id, snap.peerRoute)

    if (prev !== 'connected' && snap.status === 'connected' && canRunNetworkWork()) {
      if (logical.getState() !== 'connected') {
        void startRecoveryRace('tsnet-ready', true)
      } else if (activeRank > 2) {
        void runPromotionProbe(true)
      }
    }
  })

  // React to fallback list changes or manual "立即优选最快通道" button.
  const unsubEndpoints = subscribeOrcaTsEndpoints(() => {
    if (stopped || !canRunNetworkWork()) return
    if (logical.getState() !== 'connected') {
      void startRecoveryRace('endpoints-updated')
    }
  })

  const unsubManual = subscribeManualPathOptimize(() => {
    if (stopped) return
    if (tsPeerHost) {
      void nudgeEmbeddedTailscaleNetwork(tsPeerHost)
    }
    if (logical.getState() === 'connected') {
      void refreshDesktopLanEndpoints(true)
      void runPromotionProbe(true)
    } else {
      recoveryAttempt = 0
      void startRecoveryRace('manual-optimize', true)
    }
  })

  // Kick off fast initial multi-path race shortly after boot if primary Tailscale isn't already connected.
  initialRaceTimer = setTimeout(() => {
    initialRaceTimer = null
    if (!stopped && canRunNetworkWork() && logical.getState() !== 'connected') {
      void startRecoveryRace('initial-boot')
    }
  }, 150)

  // Gentle foreground-only periodic promotion check (e.g. walked back into campus Wi-Fi or P2P hole punched).
  periodicPromoteTimer = setInterval(() => {
    if (!stopped && foreground && logical.getState() === 'connected' && activeRank > 1) {
      void runPromotionProbe(false)
    }
  }, PROMOTE_PERIODIC_MS)

  // If already connected at mount time, sync desktop LAN endpoints right away.
  if (logical.getState() === 'connected') {
    promoteSucceededEndpoint(host.id, activeEndpoint, getTsnetStatusSnapshot().peerRoute)
    void refreshDesktopLanEndpoints(true)
  }

  return {
    setForeground(next, fromBackground) {
      foreground = next
      if (!next && !isBackgroundKeepaliveEnabled()) {
        clearRetryTimer()
        cancelActiveRace()
        return
      }
      if (next && fromBackground) {
        recoveryAttempt = 0
        if (tsPeerHost) {
          void nudgeEmbeddedTailscaleNetwork(tsPeerHost)
        }
        if (logical.getState() === 'connected') {
          void refreshDesktopLanEndpoints(false)
          if (activeRank > 1) {
            void runPromotionProbe(true)
          }
        } else {
          void startRecoveryRace('foreground-resume', true)
        }
      }
    },
    setHeld(next) {
      held = next
      if (!next) {
        clearRetryTimer()
      }
    },
    demand() {
      recoveryAttempt = 0
      if (logical.getState() !== 'connected') {
        void startRecoveryRace('demand', true)
      }
    },
    nudge(reason) {
      if (stopped) return
      if (reason !== 'network-change') {
        foreground = true
      }
      if (tsPeerHost && (reason === 'network-change' || reason === 'app-resume')) {
        void nudgeEmbeddedTailscaleNetwork(tsPeerHost)
      }
      if (logical.getState() === 'connected') {
        if (reason === 'network-change' || reason === 'app-resume') {
          void refreshDesktopLanEndpoints(reason === 'network-change')
          if (activeRank > 1 || normalizeLanEndpoint(activeEndpoint) !== null) {
            void runPromotionProbe(true)
          }
        }
      } else if (canRunNetworkWork()) {
        recoveryAttempt = 0
        void startRecoveryRace(`nudge:${reason}`, true)
      }
    },
    stop() {
      stopped = true
      if (initialRaceTimer !== null) {
        clearTimeout(initialRaceTimer)
        initialRaceTimer = null
      }
      if (periodicPromoteTimer !== null) {
        clearInterval(periodicPromoteTimer)
        periodicPromoteTimer = null
      }
      clearRetryTimer()
      cancelActiveRace()
      unsubState()
      unsubTsnet()
      unsubEndpoints()
      unsubManual()
    }
  }
}
