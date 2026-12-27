import type { RefObject } from 'react'
import type { TerminalResumeState } from '../session/streaming/terminal-stream-resume'
import type { ConnectionState } from '../../transport/connection/connection-state'
import type { TerminalWebViewHandle } from './terminal-webview-contract'

export const TERMINAL_FOREGROUND_RECOVERY_DELAY_MS = 120

export type TerminalForegroundRecoveryOutcome = 'recovered' | 'deferred' | 'skipped'

type TerminalForegroundRecoveryOptions = {
  activeHandleRef: RefObject<string | null>
  visibleTerminalHandlesRef?: RefObject<readonly string[]>
  terminalRefs: RefObject<Map<string, TerminalWebViewHandle>>
  initializedHandlesRef: RefObject<Set<string>>
  terminalResume: TerminalResumeState
  connStateRef: RefObject<ConnectionState>
  unsubscribeTerminal: (handle: string) => void
  subscribeToTerminal: (handle: string) => void
  schedule: (fn: () => void, ms: number) => void
  delayMs?: number
}

export function shouldRecoverTerminalOnAppStateChange(
  previousState: string | null | undefined,
  nextState: string,
  platform: string
): boolean {
  return (
    platform === 'ios' &&
    nextState === 'active' &&
    (previousState === 'background' || previousState === 'inactive')
  )
}

// Transport reconnects replay/resume streams via terminalResume cursors, and real WebView reloads are
// handled by handleTerminalWebReady. Do not wipe resume cursors or tear down live subscriptions here.
export function recoverActiveTerminalAfterForeground(
  options: TerminalForegroundRecoveryOptions
): TerminalForegroundRecoveryOutcome {
  return options.connStateRef.current === 'connected' ? 'skipped' : 'deferred'
}
