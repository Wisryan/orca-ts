import type { ConnectionState } from '../connection/connection-state'

// Replace dials predating revival, but coalesce back-to-back foreground and network-change nudges.
const STALE_DIAL_AGE_MS = 2_000
export const NETWORK_FOLLOW_UP_STALE_DIAL_AGE_MS = 2 * STALE_DIAL_AGE_MS

// Never abort an in-progress handshake from nudges: an open socket owns its own handshake deadline.
export function isStaleForegroundDial(
  state: ConnectionState,
  dialAgeMs: number,
  followUp = false
): boolean {
  if (state === 'handshaking') {
    return false
  }
  if (followUp) {
    return state === 'connecting' && dialAgeMs >= NETWORK_FOLLOW_UP_STALE_DIAL_AGE_MS
  }
  return state === 'connecting' && dialAgeMs >= STALE_DIAL_AGE_MS
}
