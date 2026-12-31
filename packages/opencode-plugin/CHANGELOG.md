# Changelog

## [3.0.1](https://github.com/daytona/integrations/compare/opencode-plugin-v3.0.0...opencode-plugin-v3.0.1) (2026-12-31)


### Bug Fixes

* **opencode-plugin:** require Daytona SDK 2.20 and wait for starts already queued ([#219](https://github.com/daytona/integrations/issues/219)) ([5aa0401](https://github.com/daytona/integrations/commit/5aa0401d7e7bc4e44153511d9367bd8910c6471e))

## [3.0.0](https://github.com/daytona/integrations/compare/opencode-plugin-v2.0.1...opencode-plugin-v3.0.0) (2026-12-22)


### ⚠ BREAKING CHANGES

* **opencode-plugin:** migrate to the Daytona v2 API ([#192](https://github.com/daytona/integrations/issues/192))

### Features

* **opencode-plugin:** migrate to the Daytona v2 API ([#192](https://github.com/daytona/integrations/issues/192)) ([3b0f784](https://github.com/daytona/integrations/commit/3b0f7841c935a6c067b862e2c656afdf92af04dd))

## [2.0.1](https://github.com/daytona/integrations/compare/opencode-plugin-v2.0.0...opencode-plugin-v2.0.1) (2026-12-22)


### Bug Fixes

* **opencode-plugin:** keep the SSH access token out of process arguments ([#186](https://github.com/daytona/integrations/issues/186)) ([5684d22](https://github.com/daytona/integrations/commit/5684d22fcd11c9a43b376224d4afa75825080bf4))

## [2.0.0](https://github.com/daytona/integrations/compare/opencode-plugin-v1.0.2...opencode-plugin-v2.0.0) (2026-12-16)


### ⚠ BREAKING CHANGES

* **opencode-plugin:** migrate to OpenCode V2 plugins ([#158](https://github.com/daytona/integrations/issues/158))

### Features

* **opencode-plugin:** migrate to OpenCode V2 plugins ([#158](https://github.com/daytona/integrations/issues/158)) ([93f184a](https://github.com/daytona/integrations/commit/93f184aa88b353a0b758cf6847ea242a8dd81b23))


### Bug Fixes

* **opencode-plugin:** sandbox the built-in patch tool ([#160](https://github.com/daytona/integrations/issues/160)) ([fa8d02a](https://github.com/daytona/integrations/commit/fa8d02a36bd80259cf2cec508bc5916a53618b7a))

## [1.0.2](https://github.com/daytona/integrations/compare/opencode-plugin-v1.0.1...opencode-plugin-v1.0.2) (2026-11-26)


### Bug Fixes

* **opencode-plugin:** look up the SSH gateway on the API the SDK uses ([#150](https://github.com/daytona/integrations/issues/150)) ([3bb7319](https://github.com/daytona/integrations/commit/3bb73198949b2b9dd6bcb873d34950bcd4bd217e))

## [1.0.1](https://github.com/daytona/integrations/compare/opencode-plugin-v1.0.0...opencode-plugin-v1.0.1) (2026-11-26)


### Bug Fixes

* **opencode-plugin:** match errors from any loaded copy of the SDK ([#147](https://github.com/daytona/integrations/issues/147)) ([7336c4c](https://github.com/daytona/integrations/commit/7336c4c606e52542f38f96c285d102670b9b8b93))

## [1.0.0](https://github.com/daytona/integrations/compare/opencode-plugin-v0.193.0...opencode-plugin-v1.0.0) (2026-11-25)


### ⚠ BREAKING CHANGES

* **opencode-plugin:** requires Node.js >= 22.15.0 and the Daytona SDK 2.x v0 namespace (@daytona/sdk >= 2).

### Features

* **opencode-plugin:** migrate to Daytona SDK 2.x (v0 namespace) ([#115](https://github.com/daytona/integrations/issues/115)) ([e57cf7e](https://github.com/daytona/integrations/commit/e57cf7ec73a419410b6a9b810c07c7053ad6b56c))

## [0.193.0](https://github.com/daytona/integrations/compare/opencode-plugin-v0.192.1...opencode-plugin-v0.193.0) (2026-09-14)


### Features

* **opencode-plugin:** pin the SSH gateway host key from the Daytona API by default ([#59](https://github.com/daytona/integrations/issues/59)) ([7b286ce](https://github.com/daytona/integrations/commit/7b286ce283a0c728d40098ad8abf38fa20c33e4c))

## [0.192.1](https://github.com/daytona/integrations/compare/opencode-plugin-v0.192.0...opencode-plugin-v0.192.1) (2026-09-03)


### Bug Fixes

* **opencode-plugin:** keep SSH access tokens out of git config and logs ([#56](https://github.com/daytona/integrations/issues/56)) ([017da24](https://github.com/daytona/integrations/commit/017da247bced37d062bd9a6f728fcb26c7d1fdaf))
* **opencode-plugin:** persist per-session git-return state and worktree ([#54](https://github.com/daytona/integrations/issues/54)) ([0cad0ca](https://github.com/daytona/integrations/commit/0cad0cac24aedfd6428d3bf2f31235c88d81c763))

## [0.192.0](https://github.com/daytona/integrations/compare/opencode-plugin-v0.191.0...opencode-plugin-v0.192.0) (2026-08-14)


### Features

* **opencode-plugin,opencode-workspaces-plugin:** support creating sandboxes from a snapshot via DAYTONA_SNAPSHOT ([#47](https://github.com/daytona/integrations/issues/47)) ([8b6d46e](https://github.com/daytona/integrations/commit/8b6d46e907b22f4cd3471dfb58a81236ff8e5d3f))
* **opencode-plugin:** make the git return path awaitable and guard sandbox deletion ([#49](https://github.com/daytona/integrations/issues/49)) ([8c1c6e9](https://github.com/daytona/integrations/commit/8c1c6e96403948843b8d297844d75a0226c2d8d6))
* **opencode-plugin:** support pinned SSH host keys for noninteractive git sync ([#50](https://github.com/daytona/integrations/issues/50)) ([8ebc8f5](https://github.com/daytona/integrations/commit/8ebc8f561e864ea481c5ca1867b00f56b4661f57))


### Bug Fixes

* **opencode-plugin:** bind git sync and tools to the active worktree ([#48](https://github.com/daytona/integrations/issues/48)) ([2288e08](https://github.com/daytona/integrations/commit/2288e08913e3f232cf12401dc4e719414ef212ff))
* **opencode-plugin:** update @daytona/sdk to 0.204 to clear high-severity audit findings ([#51](https://github.com/daytona/integrations/issues/51)) ([d03ea54](https://github.com/daytona/integrations/commit/d03ea54db923a43ea6cbc3068f1ca93dbf40f778))

## [0.191.0](https://github.com/daytona/integrations/compare/opencode-plugin-v0.190.1...opencode-plugin-v0.191.0) (2026-07-08)


### Features

* **opencode-plugin:** address Cubic PR [#4](https://github.com/daytona/integrations/issues/4) findings ([#25](https://github.com/daytona/integrations/issues/25)) ([88157a2](https://github.com/daytona/integrations/commit/88157a214a2b974968fb872255264b53b5449397))
