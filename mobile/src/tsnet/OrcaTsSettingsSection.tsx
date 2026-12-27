import { useEffect, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Pressable, Switch, Text, TextInput, View } from 'react-native'
import { SettingsSection } from '../settings/settings-screen-frame'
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
  formatEndpointShortHost,
  getOrcaTsEndpointSnapshot,
  parseOrcaTsConfigUrl,
  setGlobalFallbackUrls,
  subscribeOrcaTsEndpoints,
  triggerManualPathOptimize
} from './orca-ts-endpoint-store'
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

function peerRouteLabel(s: ReturnType<typeof getTsnetStatusSnapshot>): string {
  if (s.status !== 'connected') return '未连接'
  const parts: string[] = []
  if (s.peerRoute === 'direct') {
    parts.push('P2P 直连')
  } else if (s.peerRoute?.startsWith('relay:')) {
    parts.push(`中转 DERP (${s.peerRoute.slice('relay:'.length)})`)
  } else if (s.selfRelay) {
    parts.push(`就绪 · 默认中转 ${s.selfRelay}`)
  } else {
    parts.push('待探测')
  }
  const rtt = s.lastPingMs ?? s.lastDialRttMs
  if (typeof rtt === 'number') {
    parts.push(`${rtt}ms`)
  }
  return parts.join(' · ')
}

export function OrcaTsSettingsSection() {
  const ts = useSyncExternalStore(subscribeTsnetStatus, getTsnetStatusSnapshot)
  const ep = useSyncExternalStore(subscribeOrcaTsEndpoints, getOrcaTsEndpointSnapshot)
  const ka = useSyncExternalStore(subscribeKeepalive, getKeepaliveSnapshot)
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const [busy, setBusy] = useState(false)
  const [authKey, setAuthKey] = useState('')
  const [fallbackDraft, setFallbackDraft] = useState(() => ep.fallbackUrls.join('\n'))
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null)

  useEffect(() => {
    if (ep.loaded) {
      setFallbackDraft(ep.fallbackUrls.join('\n'))
    }
  }, [ep.loaded, ep.fallbackUrls])

  const activeTelemetries = Object.values(ep.telemetryByHost)
  const primaryTelemetry = activeTelemetries[0] ?? null
  const allLearnedLans = Array.from(new Set(Object.values(ep.lanByHost).flat()))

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

  const saveFallbacks = async (): Promise<void> => {
    setBusy(true)
    setFallbackNotice(null)
    try {
      const trimmed = fallbackDraft.trim()
      const fromConfigLink = parseOrcaTsConfigUrl(trimmed)
      const list =
        fromConfigLink ??
        trimmed
          .split(/[\r\n,]+/)
          .map((item) => item.trim())
          .filter(Boolean)
      const saved = await setGlobalFallbackUrls(list)
      setFallbackDraft(saved.join('\n'))
      setFallbackNotice(
        saved.length > 0
          ? `已保存 ${saved.length} 条私有通道，并已触发全路径优选`
          : '已清空私有备选通道'
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <SettingsSection
        title="多路径智能加速（Orca TS）"
        footer="自动并发竞速：同局域网/校园网直连 (2–8ms) → 内置 Tailscale P2P → 私有 WSS 通道。全程使用 Orca 端到端加密，不走官方中继；发现更快链路时在后台无缝热切换，不中断对话与终端。"
      >
        <View style={styles.block}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>当前活跃通道</Text>
            <Text style={[styles.value, primaryTelemetry && { color: colors.accentBlue }]}>
              {primaryTelemetry?.activeLabel ?? '等待连接…'}
            </Text>
          </View>
          {primaryTelemetry?.lastRaceSummary ? (
            <View style={styles.rowBetween}>
              <Text style={styles.label}>最近优选</Text>
              <Text style={styles.value}>{primaryTelemetry.lastRaceSummary}</Text>
            </View>
          ) : null}
          <View style={styles.rowBetween}>
            <Text style={styles.label}>自动学到的局域网 IP</Text>
            <Text style={styles.value}>
              {allLearnedLans.length > 0
                ? allLearnedLans.map(formatEndpointShortHost).join(', ')
                : '连上电脑后自动同步'}
            </Text>
          </View>
          <Pressable
            style={[styles.buttonPrimary, busy && { opacity: 0.6 }]}
            disabled={busy}
            onPress={() => {
              triggerManualPathOptimize()
            }}
          >
            <Text style={[styles.buttonPrimaryText, { color: colors.bgBase }]}>
              立即优选最快通道（测速 + P2P 打洞）
            </Text>
          </Pressable>
        </View>
      </SettingsSection>

      <SettingsSection
        title="私有备选 WSS 通道（抗小火箭 / 弱网秒连）"
        footer="每行填一条你自己的 wss:// 通道地址（按优先级从上到下排序），也可直接粘贴 orca://ts-config?... 一键导入链接，或在首页点「扫码」扫配置二维码导入。"
      >
        <View style={styles.block}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>已配置通道数</Text>
            <Text style={[styles.value, ep.fallbackUrls.length > 0 && { color: colors.accentBlue }]}>
              {ep.fallbackUrls.length > 0 ? `${ep.fallbackUrls.length} 条已启用` : '未配置'}
            </Text>
          </View>
          <TextInput
            style={[styles.input, styles.multilineInput]}
            value={fallbackDraft}
            onChangeText={setFallbackDraft}
            placeholder={'wss://your-vps:8443/secret-path\nwss://your-cf-domain/secret-path'}
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            multiline
            numberOfLines={3}
            textAlignVertical="top"
          />
          <Pressable
            style={[styles.button, busy && { opacity: 0.6 }]}
            disabled={busy}
            onPress={() => void saveFallbacks()}
          >
            <Text style={[styles.buttonText, { color: colors.accentBlue }]}>
              {busy ? '保存中…' : '保存并立即生效'}
            </Text>
          </Pressable>
          {fallbackNotice ? <Text style={styles.hint}>{fallbackNotice}</Text> : null}
        </View>
      </SettingsSection>

      <SettingsSection
        title="内置 Tailscale（无需单独装 App）"
        footer="内置 Tailscale 运行在 App 进程内，不占系统 VPN 名额、可与小火箭共存，并已启用切网自动感知与断链自愈。"
      >
        <View style={styles.block}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>节点状态</Text>
            <Text style={[styles.value, ts.status === 'connected' && { color: colors.accentBlue }]}>
              {statusLabel(ts)}
            </Text>
          </View>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>对端路径</Text>
            <Text style={styles.value}>{peerRouteLabel(ts)}</Text>
          </View>
          {ts.networkPath && ts.networkPath !== 'unknown' ? (
            <View style={styles.rowBetween}>
              <Text style={styles.label}>系统网络</Text>
              <Text style={styles.value}>{ts.networkPath}</Text>
            </View>
          ) : null}
          {ts.healthSummary ? (
            <Text style={styles.hint}>诊断提示：{ts.healthSummary}</Text>
          ) : null}
          <Pressable
            style={styles.button}
            disabled={busy}
            onPress={async () => {
              setBusy(true)
              try {
                await restartEmbeddedTailscale()
                triggerManualPathOptimize()
              } finally {
                setBusy(false)
              }
            }}
          >
            <Text style={[styles.buttonText, { color: colors.accentBlue }]}>
              {busy ? '正在重新连接…' : '重启内置 Tailscale（重测直连 / 不退出登录）'}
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
                    {ts.status === 'needs-login' || ts.authUrl
                      ? '打开浏览器完成登录'
                      : '登录 Tailscale（浏览器授权）'}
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
                  <Text style={[styles.buttonText, { color: colors.accentBlue }]}>
                    重新尝试启动节点
                  </Text>
                </Pressable>
              ) : null}
              <View style={styles.keyBox}>
                <Text style={styles.hint}>
                  或者用 Auth Key 免浏览器登录（在 Tailscale 后台 Keys 页生成）：
                </Text>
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
                  <Text style={[styles.buttonText, { color: colors.accentBlue }]}>
                    使用 Auth Key 登录
                  </Text>
                </Pressable>
              </View>
            </>
          )}
        </View>
      </SettingsSection>

      <SettingsSection
        title="后台保活开关（实验性）"
        footer="默认关闭以省电且不打断听歌（回前台靠多路径 1 秒内秒恢复）。需要长时间锁屏盯任务时再开启，锁屏时会播放无声音频防挂起；上滑划掉 App 或重启手机后需重新打开。"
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
            <Text style={[styles.label, !ka.enabled && { color: colors.textMuted }]}>
              不打断正在播放的音乐（混音）
            </Text>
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
                : '当前未开启（默认省电模式 · 回前台多路径秒连）'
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
  },
  multilineInput: {
    minHeight: 74,
    fontSize: 12
  }
}))
