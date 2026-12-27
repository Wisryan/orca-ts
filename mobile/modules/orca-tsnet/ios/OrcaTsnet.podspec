Pod::Spec.new do |s|
  s.name = 'OrcaTsnet'
  s.version = '0.0.1'
  s.summary = 'Embedded userspace Tailscale (tsnet) bridge for Orca TS'
  s.description = s.summary
  s.license = { :type => 'MIT' }
  s.author = 'Orca TS'
  s.homepage = 'https://github.com/Wisryan/orca-ts'
  s.source = { :git => 'https://github.com/Wisryan/orca-ts.git' }
  s.platforms = { :ios => '17.0' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.vendored_frameworks = 'Frameworks/TailscaleKit.xcframework'
  s.source_files = '**/*.swift'
  s.frameworks = 'Foundation', 'Network'
end
