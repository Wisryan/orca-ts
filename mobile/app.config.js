module.exports = ({ config }) => ({
  ...config,
  buildCacheProvider: { plugin: './scripts/native-build-cache.cjs' },
  ios: {
    ...config.ios,
    entitlements: Object.fromEntries(
      Object.entries(config.ios?.entitlements ?? {}).filter(([key]) => key !== 'aps-environment')
    )
  },
  plugins: (config.plugins ?? []).map((plugin) =>
    plugin === 'expo-notifications'
      ? [
          'expo-notifications',
          {
            enableRemoteNotifications: false,
            enableBackgroundRemoteNotifications: false,
            icon: './assets/notification-icon.png'
          }
        ]
      : plugin
  )
})
