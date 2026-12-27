const { withEntitlementsPlist, withInfoPlist } = require('expo/config-plugins')

module.exports = function withOrcaTsInfoPlist(config) {
  config = withEntitlementsPlist(config, (cfg) => {
    delete cfg.modResults['aps-environment']
    return cfg
  })
  return withInfoPlist(config, (cfg) => {
    const plist = cfg.modResults
    plist.CFBundleDisplayName = 'Orca TS'
    const modes = Array.isArray(plist.UIBackgroundModes) ? plist.UIBackgroundModes : []
    const strings = modes.filter((m) => typeof m === 'string')
    if (!strings.includes('audio')) {
      strings.push('audio')
    }
    plist.UIBackgroundModes = strings
    return cfg
  })
}
