import { useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Pressable, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import { spacing } from '../theme/mobile-theme'
import {
  getTsnetStatusSnapshot,
  isEmbeddedTsnetAvailable,
  loginEmbeddedTailscale,
  subscribeTsnetStatus
} from './tsnet-bridge'
import { getOrcaTsEndpointSnapshot, subscribeOrcaTsEndpoints } from './orca-ts-endpoint-store'

export function TsnetStatusBanner() {
  const ts = useSyncExternalStore(subscribeTsnetStatus, getTsnetStatusSnapshot)
  const ep = useSyncExternalStore(subscribeOrcaTsEndpoints, getOrcaTsEndpointSnapshot)
  const colors = useMobileColors()
  const router = useRouter()
  const [busy, setBusy] = useState(false)

  if (!isEmbeddedTsnetAvailable() || ts.status === 'connected') {
    return null
  }

  // If private WSS fallbacks are active and Tailscale is merely warming up in background, keep the UI calm.
  const hasFallbacks = ep.fallbackUrls.length > 0
  if (hasFallbacks && ts.status === 'starting' && !ts.authUrl) {
    return null
  }

  const message =
    ts.status === 'needs-login'
      ? '内置 Tailscale 待登录，点击此处授权'
      : ts.status === 'starting'
        ? ts.authUrl
          ? 'Tailscale 登录链接已就绪，点击打开浏览器授权'
          : '内置 Tailscale 正在启动…'
        : ts.status === 'failed'
          ? '内置 Tailscale 连接异常，点设置查看'
          : '内置 Tailscale 未启动，点此连接'

  return (
    <View
      style={{
        backgroundColor: colors.bgPanel,
        borderBottomWidth: 1,
        borderBottomColor: colors.borderSubtle,
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.sm
      }}
    >
      <Pressable
        onPress={() => {
          if (busy) return
          if (ts.status === 'failed') {
            router.push('/settings')
            return
          }
          setBusy(true)
          void loginEmbeddedTailscale().finally(() => setBusy(false))
        }}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: spacing.sm
        }}
      >
        <Text style={{ color: colors.textPrimary, fontSize: 13, flex: 1 }} numberOfLines={2}>
          {busy ? '正在打开登录页…' : message}
        </Text>
        {busy ? <ActivityIndicator size="small" color={colors.accentBlue} /> : null}
      </Pressable>
    </View>
  )
}
