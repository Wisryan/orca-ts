import { useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Pressable, Switch, Text, TextInput, View } from 'react-native'
import { SettingsSection, SettingsNote } from '../settings/settings-screen-frame'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import { spacing } from '../theme/mobile-theme'
import {
  getTsnetStatusSnapshot,
  isEmbeddedTsnetAvailable,
  loginEmbeddedTailscale,
  loginEmbeddedTailscaleWithKey,
  logoutEmbeddedTailscale,
  restartEmbeddedTailscale,
  startEmbeddedTailscale,
  subscribeTsnetStatus
} from './tsnet-bridge'
import {
  getKeepaliveSnapshot,
  setBackgroundKeepaliveEnabled,
  subscribeKeepalive
} from '../background-keepalive/keepalive-state'

function statusLabel(s: ReturnType<typeof getTsnetStatusSnapshot>): string {
  switch (s.status) {
    case 'connected':
      return `已连接 · ${s.tailnetIp ?? 'Tailnet'}`
    case 'needs-login':
      return '待登录（点下方按钮在浏览器中授权）'
    case 'starting':
      return s.authUrl ? '已获取登录链接，等待授权…' : '正在启动/连接…'
    case 'failed':
      return `连接失败${s.lastError ? `：${s.lastError}` : ''}`
    default:
      return '未启动'
  }
}

export function OrcaTsSettingsSection() {
  const ts = useSyncExternalStore(subscribeTsnetStatus, getTsnetStatusSnapshot)
  const ka = useSyncExternalStore(subscribeKeepalive, getKeepaliveSnapshot)
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const [busy, setBusy] = useState(false)
  const [authKey, setAuthKey] = useState('')

  const runBrowserLogin = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await loginEmbeddedTailscale()
    } finally {
      setBusy(false)
    }
  }

  const runKeyLogin = async (): Promise<void> => {
    if (busy || !authKey.trim()) return
    setBusy(true)
    try {
      await loginEmbeddedTailscaleWithKey(authKey)
      setAuthKey('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <SettingsSection
        title="内置 Tailscale（无需单独装 App）"
        footer="内置 Tailscale 只在这台 App 内运行，不占系统 VPN 开关、可与手机上的其他 VPN 共存。首次点“浏览器登录”授权一次后，之后重开 App 会自动连接。"
      >
        <View style={styles.block}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>连接状态</Text>
            <Text style={[styles.value, ts.status === 'connected' && { color: colors.accentBlue }]}>
              {statusLabel(ts)}
            </Text>
          </View>
          <Pressable
            style={styles.button}
            disabled={busy}
            onPress={async () => {
              setBusy(true)
              try {
                await restartEmbeddedTailscale()
              } finally {
                setBusy(false)
              }
            }}
          >
            <Text style={[styles.buttonText, { color: colors.accentBlue }]}>
              {busy ? '正在重新连接…' : '重测直连 / 重选中转节点（不退出登录）'}
            </Text>
          </Pressable>
          {ts.status === 'connected' ? (
            <Pressable
              style={styles.button}
              disabled={busy}
              onPress={async () => {
                setBusy(true)
                try {
                  await logoutEmbeddedTailscale()
                } finally {
                  setBusy(false)
                }
              }}
            >
              <Text style={[styles.buttonText, { color: colors.textSecondary }]}>
                {busy ? '处理中…' : '退出 Tailscale 登录并清除本机节点身份'}
              </Text>
            </Pressable>
          ) : (
            <>
              <Pressable
                style={[styles.buttonPrimary, busy && { opacity: 0.6 }]}
                disabled={busy}
                onPress={() => void runBrowserLogin()}
              >
                {busy ? (
                  <ActivityIndicator color={colors.bgBase} />
                ) : (
                  <Text style={[styles.buttonPrimaryText, { color: colors.bgBase }]}>
                    {ts.status === 'needs-login' || ts.authUrl ? '打开浏览器完成登录' : '登录 Tailscale（浏览器授权）'}
                  </Text>
                )}
              </Pressable>
              {ts.status === 'failed' ? (
                <Pressable
                  style={styles.button}
                  onPress={() => {
                    void startEmbeddedTailscale()
                  }}
                >
                  <Text style={[styles.buttonText, { color: colors.accentBlue }]}>重新尝试启动节点</Text>
                </Pressable>
              ) : null}
              <View style={styles.keyBox}>
                <Text style={styles.hint}>或者用 Auth Key 免浏览器登录（在 Tailscale 后台 Keys 页生成）：</Text>
                <TextInput
                  style={styles.input}
                  value={authKey}
                  onChangeText={setAuthKey}
                  placeholder="tskey-auth-..."
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                />
                <Pressable
                  style={[styles.button, busy && { opacity: 0.6 }]}
                  disabled={busy || !authKey.trim()}
                  onPress={() => void runKeyLogin()}
                >
                  <Text style={[styles.buttonText, { color: colors.accentBlue }]}>使用 Auth Key 登录</Text>
                </Pressable>
              </View>
            </>
          )}
        </View>
      </SettingsSection>

      <SettingsSection
        title="后台保活开关（实验性）"
        footer="开启后锁屏/切后台时播放无声音频让 iOS 不挂起 App，尽量保持连接在线（会更耗电，锁屏可能显示播放条）。上滑划掉 App 或手机重启后仍会断开，需重新打开。"
      >
        <View style={styles.block}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>保持后台连接</Text>
            <Switch
              value={ka.enabled}
              onValueChange={(v) => void setBackgroundKeepaliveEnabled(v)}
            />
          </View>
          <View style={styles.rowBetween}>
            <Text style={[styles.label, !ka.enabled && { color: colors.textMuted }]}>不打断正在播放的音乐（混音）</Text>
            <Switch
              value={ka.mixWithOthers}
              disabled={!ka.enabled}
              onValueChange={(v) => void setBackgroundKeepaliveEnabled(ka.enabled, v)}
            />
          </View>
          <Text style={styles.hint}>
            {isEmbeddedTsnetAvailable()
              ? ka.enabled
                ? `状态：${ka.playing ? '音频保活播放中' : '已开启（等待音频恢复）'}`
                : '当前未开启'
              : '当前构建不包含保活原生模块'}
          </Text>
        </View>
      </SettingsSection>
    </>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  block: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    backgroundColor: colors.bgBase,
    gap: spacing.sm
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm
  },
  label: {
    color: colors.textPrimary,
    fontSize: 15,
    flexShrink: 1
  },
  value: {
    color: colors.textSecondary,
    fontSize: 13,
    flexShrink: 1,
    textAlign: 'right'
  },
  hint: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 17
  },
  button: {
    marginTop: spacing.xs,
    paddingVertical: 10,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    alignItems: 'center',
    justifyContent: 'center'
  },
  buttonPrimary: {
    marginTop: spacing.xs,
    paddingVertical: 11,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    backgroundColor: colors.accentBlue,
    alignItems: 'center',
    justifyContent: 'center'
  },
  buttonText: {
    fontSize: 14,
    fontWeight: '500'
  },
  buttonPrimaryText: {
    fontSize: 14,
    fontWeight: '600'
  },
  keyBox: {
    marginTop: spacing.sm,
    gap: spacing.xs
  },
  input: {
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: 8,
    paddingHorizontal: spacing.sm,
    paddingVertical: 9,
    color: colors.textPrimary,
    fontSize: 14
  }
}))
