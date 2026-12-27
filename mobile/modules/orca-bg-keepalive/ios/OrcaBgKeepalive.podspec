Pod::Spec.new do |s|
  s.name = 'OrcaBgKeepalive'
  s.version = '0.0.1'
  s.summary = 'Optional silent-audio background keepalive for Orca TS'
  s.description = s.summary
  s.license = { :type => 'MIT' }
  s.author = 'Orca TS'
  s.homepage = 'https://github.com/Wisryan/orca-ts'
  s.source = { :git => 'https://github.com/Wisryan/orca-ts.git' }
  s.platforms = { :ios => '17.0' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
  s.frameworks = 'AVFoundation', 'Foundation', 'UIKit'
end
