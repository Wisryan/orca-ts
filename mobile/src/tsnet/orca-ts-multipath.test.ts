import { describe, expect, it, vi } from 'vitest'

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined)
  }
}))

vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })), currentState: 'active' },
  Platform: { OS: 'ios' }
}))

vi.mock('expo-web-browser', () => ({
  dismissBrowser: vi.fn(async () => undefined),
  openBrowserAsync: vi.fn(async () => ({ type: 'dismiss' }))
}))

vi.mock('../../modules/orca-tsnet/src', () => ({
  OrcaTsnet: null
}))

vi.mock('../../modules/orca-bg-keepalive/src', () => ({
  OrcaBgKeepalive: null
}))

vi.mock('../background-keepalive/keepalive-state', () => ({
  isBackgroundKeepaliveEnabled: () => false
}))

vi.mock('../transport/encryption/mobile-device-key-auth-session', () => ({
  prepareMobileDeviceKeyAuthSession: () => undefined
}))

import {
  describeTransportEndpoint,
  extractFallbacksFromPairingUrl,
  normalizeFallbackUrl,
  normalizeLanEndpoint,
  parseOrcaTsConfigUrl
} from './orca-ts-endpoint-store'
import {
  buildMultiPathCandidates,
  shouldPromoteFromWssToTailscale
} from './orca-ts-multipath-lifecycle'

describe('orca-ts-endpoint-store helpers', () => {
  it('validates and normalizes fallback wss URLs while rejecting loopback and http', () => {
    expect(normalizeFallbackUrl('  wss://example.com:8443/secret-path#frag  ')).toBe(
      'wss://example.com:8443/secret-path'
    )
    expect(normalizeFallbackUrl('https://example.com/path')).toBeNull()
    expect(normalizeFallbackUrl('ws://127.0.0.1:6768')).toBeNull()
    expect(normalizeFallbackUrl('ws://169.254.1.2:6768')).toBeNull()
    expect(normalizeFallbackUrl('not-a-url')).toBeNull()
  })

  it('accepts only RFC1918 private LAN/campus ws endpoints', () => {
    expect(normalizeLanEndpoint('ws://10.20.30.40:6768/')).toBe('ws://10.20.30.40:6768')
    expect(normalizeLanEndpoint('ws://192.168.1.55:6768')).toBe('ws://192.168.1.55:6768')
    expect(normalizeLanEndpoint('ws://172.20.10.2:6768')).toBe('ws://172.20.10.2:6768')
    expect(normalizeLanEndpoint('ws://100.64.0.10:6768')).toBeNull()
    expect(normalizeLanEndpoint('ws://172.32.0.1:6768')).toBeNull()
    expect(normalizeLanEndpoint('ws://8.8.8.8:6768')).toBeNull()
    expect(normalizeLanEndpoint('ws://127.0.0.1:6768')).toBeNull()
  })

  it('parses orca://ts-config base64url and query url forms', () => {
    const urls = ['wss://direct.example.com:8443/ws-a', 'wss://cf.example.com/ws-a']
    const b64 = Buffer.from(JSON.stringify(urls), 'utf8').toString('base64url')
    expect(parseOrcaTsConfigUrl(`orca://ts-config?fallbacks=${b64}`)).toEqual(urls)
    expect(
      parseOrcaTsConfigUrl(
        `orca://ts-config?url=${encodeURIComponent(urls[0]!)}&url=${encodeURIComponent(urls[1]!)}`
      )
    ).toEqual(urls)
    expect(parseOrcaTsConfigUrl('orca://pair?code=abc')).toBeNull()
  })

  it('extracts optional fallback parameters from pairing URLs', () => {
    const u = 'wss://direct.example.com:8443/secret'
    expect(extractFallbacksFromPairingUrl(`orca://pair?code=xyz&fallback=${encodeURIComponent(u)}`)).toEqual([u])
  })

  it('describes transport kinds accurately', () => {
    expect(describeTransportEndpoint('ws://10.20.30.40:6768').kind).toBe('lan')
    expect(describeTransportEndpoint('ws://100.64.0.10:6768', 'direct').kind).toBe('tailscale-p2p')
    expect(describeTransportEndpoint('ws://100.64.0.10:6768', 'relay:sg').kind).toBe(
      'tailscale-derp'
    )
    expect(describeTransportEndpoint('wss://edge.example.com:8443/x').kind).toBe('private-wss')
  })
})

describe('buildMultiPathCandidates & promotion policy', () => {
  it('ranks LAN < Tailscale < ordered private WSS and caps LAN at 3', () => {
    const list = buildMultiPathCandidates({
      tailscaleEndpoint: 'ws://100.64.0.10:6768',
      learnedLanEndpoints: [
        'ws://10.20.30.40:6768',
        'ws://192.168.1.5:6768',
        'ws://172.20.10.2:6768',
        'ws://10.0.0.2:6768'
      ],
      fallbackUrls: ['wss://direct.example.com:8443/a', 'wss://cf.example.com/a'],
      includeTailscale: true
    })
    expect(list.map((c) => [c.tier, c.rank, c.endpoint])).toEqual([
      ['lan', 1, 'ws://10.20.30.40:6768'],
      ['lan', 1, 'ws://192.168.1.5:6768'],
      ['lan', 1, 'ws://172.20.10.2:6768'],
      ['tailscale', 2, 'ws://100.64.0.10:6768'],
      ['private-wss', 3, 'wss://direct.example.com:8443/a'],
      ['private-wss', 4, 'wss://cf.example.com/a']
    ])
  })

  it('promotes from WSS to Tailscale on P2P direct or fast ping, but avoids slow DERP regression', () => {
    expect(shouldPromoteFromWssToTailscale({ status: 'connected', peerRoute: 'direct' })).toBe(true)
    expect(
      shouldPromoteFromWssToTailscale({ status: 'connected', peerRoute: 'relay:sg', lastPingMs: 95 })
    ).toBe(true)
    expect(
      shouldPromoteFromWssToTailscale({ status: 'connected', peerRoute: 'relay:nue', lastPingMs: 320 })
    ).toBe(false)
    expect(shouldPromoteFromWssToTailscale({ status: 'starting', peerRoute: 'direct' })).toBe(false)
  })
})
