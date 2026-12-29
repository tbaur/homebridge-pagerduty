# Changelog

## [2.3.3](https://github.com/tbaur/homebridge-pagerduty/compare/v2.3.2...v2.3.3) (2026-12-29)


### Bug Fixes

* do not take an older copy of the signal store for news when it is put back ([fa6d0ef](https://github.com/tbaur/homebridge-pagerduty/commit/fa6d0efcfe9dc380fcd0b62666779cd6c82b079b))
* end the wait for a lost signal also on a host that restarts often ([fa6d0ef](https://github.com/tbaur/homebridge-pagerduty/commit/fa6d0efcfe9dc380fcd0b62666779cd6c82b079b))
* keep a signal active when its store file is lost while its plugin's setting cannot be read ([fa6d0ef](https://github.com/tbaur/homebridge-pagerduty/commit/fa6d0efcfe9dc380fcd0b62666779cd6c82b079b))
* open the delivery sensor on time when the clock is corrected ([fa6d0ef](https://github.com/tbaur/homebridge-pagerduty/commit/fa6d0efcfe9dc380fcd0b62666779cd6c82b079b))
* run a timer for its full length when Homebridge restarts before the clock is corrected ([fa6d0ef](https://github.com/tbaur/homebridge-pagerduty/commit/fa6d0efcfe9dc380fcd0b62666779cd6c82b079b))
* send a signal's page when the clock is behind after a power cut ([#75](https://github.com/tbaur/homebridge-pagerduty/issues/75)) ([fa6d0ef](https://github.com/tbaur/homebridge-pagerduty/commit/fa6d0efcfe9dc380fcd0b62666779cd6c82b079b))
* stop holding a flapping alert for hours after the clock is corrected back ([fa6d0ef](https://github.com/tbaur/homebridge-pagerduty/commit/fa6d0efcfe9dc380fcd0b62666779cd6c82b079b))

## [2.3.2](https://github.com/tbaur/homebridge-pagerduty/compare/v2.3.1...v2.3.2) (2026-12-29)


### Bug Fixes

* end maintenance and resolve timers on time after a clock correction ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* keep an existing signal switch when a new one passes the limit of 20 ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* keep signals active when the signal store file is lost ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* keep switches and incidents when an alert's id is damaged ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* keep the delivery sensor open across a restart during an outage ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* keep the maintenance switch when its setting cannot be read ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* name signals at startup that have been active for a day or more ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* refuse HomeKit writes while the plugin is stopping or stepping back ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* resolve an incident when the answer to its page was lost ([#73](https://github.com/tbaur/homebridge-pagerduty/issues/73)) ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* show No Response for a cached accessory that cannot be identified ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))
* warn about a checkbox that is not true or false, such as dryRun ([ff621d5](https://github.com/tbaur/homebridge-pagerduty/commit/ff621d554d00c2f3a565378e8970190850707778))

## [2.3.1](https://github.com/tbaur/homebridge-pagerduty/compare/v2.3.0...v2.3.1) (2026-12-20)


### Bug Fixes

* keep lint and test tools away from the published package ([fe9f9f2](https://github.com/tbaur/homebridge-pagerduty/commit/fe9f9f228a29ba357d868e6e1741df87876c3527))

## [2.3.0](https://github.com/tbaur/homebridge-pagerduty/compare/v2.2.0...v2.3.0) (2026-12-06)


### Features

* publish revision 2 of the signal writer module ([#50](https://github.com/tbaur/homebridge-pagerduty/issues/50)) ([c8cb8c6](https://github.com/tbaur/homebridge-pagerduty/commit/c8cb8c689d0f117eb6482e60d66a21b76a9ef6c2))


### Bug Fixes

* end a maintenance window that has no end time ([#61](https://github.com/tbaur/homebridge-pagerduty/issues/61)) ([6dd9e71](https://github.com/tbaur/homebridge-pagerduty/commit/6dd9e7120f7c4a69bd8503ac6b9ce30185d92492))
* forget a removed alert level so adding it back does not page ([#48](https://github.com/tbaur/homebridge-pagerduty/issues/48)) ([0bad305](https://github.com/tbaur/homebridge-pagerduty/commit/0bad305e600605169f233f214403df27552c1b22))
* hold config entries past a limit instead of dropping them ([#59](https://github.com/tbaur/homebridge-pagerduty/issues/59)) ([cb2095e](https://github.com/tbaur/homebridge-pagerduty/commit/cb2095e75d8f44966a8abd58b0d9a5bfbd9b87fe))
* keep only the newest corrupt state files ([#62](https://github.com/tbaur/homebridge-pagerduty/issues/62)) ([a9be090](https://github.com/tbaur/homebridge-pagerduty/commit/a9be090d7190f5ea5481aedca186b6fbac8070db))
* keep paging when an alert name or source is unusable ([#45](https://github.com/tbaur/homebridge-pagerduty/issues/45)) ([b0fb944](https://github.com/tbaur/homebridge-pagerduty/commit/b0fb944b3c0323e071a5da55a257a7d7930883bb))
* keep two instances off one storage directory after a lock race ([#44](https://github.com/tbaur/homebridge-pagerduty/issues/44)) ([ef0b4a2](https://github.com/tbaur/homebridge-pagerduty/commit/ef0b4a241102b8cc6ce1054a18e08f2314f0c211))
* read signal summaries the table accepts ([#49](https://github.com/tbaur/homebridge-pagerduty/issues/49)) ([828c2a2](https://github.com/tbaur/homebridge-pagerduty/commit/828c2a2c8d70eb1aceb7d8a0bb08e09a39eda877))
* report state write failures and delivery faults clearly ([#51](https://github.com/tbaur/homebridge-pagerduty/issues/51)) ([b748324](https://github.com/tbaur/homebridge-pagerduty/commit/b7483242395c7432f35963cdac85fa6fed57fe77))
* say what to do in each error line ([#63](https://github.com/tbaur/homebridge-pagerduty/issues/63)) ([2470ff9](https://github.com/tbaur/homebridge-pagerduty/commit/2470ff9432f30975582f3377f819e7d1af608c0d))
* send a page that turns on while a recovery resolve is pending ([#46](https://github.com/tbaur/homebridge-pagerduty/issues/46)) ([f28e25f](https://github.com/tbaur/homebridge-pagerduty/commit/f28e25f42cf995da3b0616d3f4cefb0127ca6c89))
* tighten the plugin's folders to owner-only ([#53](https://github.com/tbaur/homebridge-pagerduty/issues/53)) ([f900d62](https://github.com/tbaur/homebridge-pagerduty/commit/f900d62624faa381e276d4b6cf0868e419ee56de))
* treat null as not set in every setting ([#60](https://github.com/tbaur/homebridge-pagerduty/issues/60)) ([9269a67](https://github.com/tbaur/homebridge-pagerduty/commit/9269a67e3e26588371b75483762604620d4550d9))


### Performance Improvements

* batch state writes for signal summary changes ([#52](https://github.com/tbaur/homebridge-pagerduty/issues/52)) ([1338c13](https://github.com/tbaur/homebridge-pagerduty/commit/1338c13a7eb2b46043d1ce1597892956c8053f93))

## [2.2.0](https://github.com/tbaur/homebridge-pagerduty/compare/v2.1.1...v2.2.0) (2026-11-28)


### Features

* damp flapping alerts and harden signal store and delivery ([#35](https://github.com/tbaur/homebridge-pagerduty/issues/35)) ([0de1561](https://github.com/tbaur/homebridge-pagerduty/commit/0de156109b8026817325940c38fcde5f93de6d80))

## [2.1.1](https://github.com/tbaur/homebridge-pagerduty/compare/v2.1.0...v2.1.1) (2026-10-26)


### Bug Fixes

* show the severity a plugin signal already has ([#25](https://github.com/tbaur/homebridge-pagerduty/issues/25)) ([36f139e](https://github.com/tbaur/homebridge-pagerduty/commit/36f139e6b5d630a64e20deb4d34f4b7b2bf09505))

## [2.1.0](https://github.com/tbaur/homebridge-pagerduty/compare/v2.0.2...v2.1.0) (2026-10-25)


### Documentation

* add the verified by Homebridge badge ([e26ecc3](https://github.com/tbaur/homebridge-pagerduty/commit/e26ecc35ab43b1dcfa55fa63ca0b758b7f53ce82))

## [2.0.2](https://github.com/tbaur/homebridge-pagerduty/compare/v2.0.1...v2.0.2) (2026-10-25)


### Bug Fixes

* correct dry-run recovery, timers, and alert logging ([2ff1591](https://github.com/tbaur/homebridge-pagerduty/commit/2ff1591972ebd854677fc35b7c810b0f34b78696))

## [2.0.1](https://github.com/tbaur/homebridge-pagerduty/compare/v2.0.0...v2.0.1) (2026-10-25)


### Bug Fixes

* **config:** stop the blank alert from saving an invalid entry ([#17](https://github.com/tbaur/homebridge-pagerduty/issues/17)) ([3133a36](https://github.com/tbaur/homebridge-pagerduty/commit/3133a364756ec2b07a98ad4439e7a3d696ea87d7))

## [2.0.0](https://github.com/tbaur/homebridge-pagerduty/compare/v1.1.2...v2.0.0) (2026-10-25)


### ⚠ BREAKING CHANGES

* signals.sources, the alert signal field and level names are removed. Allow each plugin under Plugin Signals instead. Plugins that write signals must copy the new module from docs/SIGNALS-AGENT.md, which writes to the signals-2026-10-24 directory.

### Features

* let other plugins page through Plugin Signals settings ([#15](https://github.com/tbaur/homebridge-pagerduty/issues/15)) ([ad7d0bc](https://github.com/tbaur/homebridge-pagerduty/commit/ad7d0bcf2b66b52474647960ca8e7a8eb995793b))

## [1.1.2](https://github.com/tbaur/homebridge-pagerduty/compare/v1.1.1...v1.1.2) (2026-10-24)


### Bug Fixes

* make Follow Signal clearer and list available signals at startup ([#12](https://github.com/tbaur/homebridge-pagerduty/issues/12)) ([1ab8fba](https://github.com/tbaur/homebridge-pagerduty/commit/1ab8fba90f373cd3ee52e68220d3efcb8e3c1fe0))

## [1.1.1](https://github.com/tbaur/homebridge-pagerduty/compare/v1.1.0...v1.1.1) (2026-10-24)


### Bug Fixes

* mark new alert switches in the startup report ([#10](https://github.com/tbaur/homebridge-pagerduty/issues/10)) ([fc81da4](https://github.com/tbaur/homebridge-pagerduty/commit/fc81da435f58f2bdf8a65de5a40e3b72fc559e62))

## [1.1.0](https://github.com/tbaur/homebridge-pagerduty/compare/v1.0.0...v1.1.0) (2026-10-24)


### Features

* simpler settings, custom accessory names and a startup report ([#8](https://github.com/tbaur/homebridge-pagerduty/issues/8)) ([f1cb3de](https://github.com/tbaur/homebridge-pagerduty/commit/f1cb3dec07d215cfac8c741fb02f8e7b65eadbb9))

## [1.0.0](https://github.com/tbaur/homebridge-pagerduty/compare/v0.1.1...v1.0.0) (2026-10-24)


### Miscellaneous Chores

* set the next release to 1.0.0 ([db8cd3f](https://github.com/tbaur/homebridge-pagerduty/commit/db8cd3ff0c6caffe6a02fba51e14fdad731f4d79))

## [0.1.1](https://github.com/tbaur/homebridge-pagerduty/compare/v0.1.0...v0.1.1) (2026-10-24)


### Features

* add Homebridge PagerDuty plugin ([a7194ca](https://github.com/tbaur/homebridge-pagerduty/commit/a7194ca037c02d9250e29c0a72b075ae012d82c6))

## Changelog

All notable changes to this project are documented here. Releases are managed by release-please from Conventional Commits.
