# Changelog

## [3.1.1](https://github.com/daytona/integrations/compare/claude-toolsets-v3.1.0...claude-toolsets-v3.1.1) (2026-12-31)


### Bug Fixes

* **claude-toolsets-typescript:** require Daytona SDK 2.20 and wait for starts already queued ([#215](https://github.com/daytona/integrations/issues/215)) ([6136c82](https://github.com/daytona/integrations/commit/6136c82be2bc48bf22674b755bcca11e57d014fe))

## [3.1.0](https://github.com/daytona/integrations/compare/claude-toolsets-v3.0.0...claude-toolsets-v3.1.0) (2026-12-28)


### Features

* **claude-toolsets-typescript:** export a Chromium image helper that follows Daytona's default image ([#209](https://github.com/daytona/integrations/issues/209)) ([a26a7c7](https://github.com/daytona/integrations/commit/a26a7c7a93a214e06ed59c0c694e6028ede51d73))

## [3.0.0](https://github.com/daytona/integrations/compare/claude-toolsets-v2.0.3...claude-toolsets-v3.0.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* **claude-toolsets-typescript:** migrate to the Daytona v2 API ([#203](https://github.com/daytona/integrations/issues/203))

### Features

* **claude-toolsets-typescript:** migrate to the Daytona v2 API ([#203](https://github.com/daytona/integrations/issues/203)) ([fa56f61](https://github.com/daytona/integrations/commit/fa56f619ed8ea1530b8320131d62011a7c1cf495))

## [2.0.3](https://github.com/daytona/integrations/compare/claude-toolsets-v2.0.2...claude-toolsets-v2.0.3) (2026-12-21)


### Bug Fixes

* **claude-toolsets-typescript:** connect CDP only to the signed preview origin ([#171](https://github.com/daytona/integrations/issues/171)) ([da2fa6f](https://github.com/daytona/integrations/commit/da2fa6fe1caf7df7a464ce145154a1dabe931e61))

## [2.0.2](https://github.com/daytona/integrations/compare/claude-toolsets-v2.0.1...claude-toolsets-v2.0.2) (2026-11-30)


### Bug Fixes

* **claude-toolsets-typescript:** always start Chromium with --no-sandbox ([#153](https://github.com/daytona/integrations/issues/153)) ([dfff9b2](https://github.com/daytona/integrations/commit/dfff9b2da9ebfbe0ded23dd9887ff8398fab0b22))

## [2.0.1](https://github.com/daytona/integrations/compare/claude-toolsets-v2.0.0...claude-toolsets-v2.0.1) (2026-11-26)


### Bug Fixes

* **claude-toolsets-typescript:** match SDK errors and clients from any copy or build ([#146](https://github.com/daytona/integrations/issues/146)) ([5d78d63](https://github.com/daytona/integrations/commit/5d78d63bb3e0da30b5099d3596802b609aa8fdf8))

## [2.0.0](https://github.com/daytona/integrations/compare/claude-toolsets-v1.0.0...claude-toolsets-v2.0.0) (2026-11-25)


### ⚠ BREAKING CHANGES

* **claude-toolsets-typescript:** requires Node.js >= 22.15.0 and the Daytona SDK 2.x v0 namespace (@daytona/sdk >= 2); a sandbox or daytona client passed in must come from @daytona/sdk 2.x.

### Features

* **claude-toolsets-typescript:** migrate to Daytona SDK 2.x (v0 namespace) ([#113](https://github.com/daytona/integrations/issues/113)) ([efabcf6](https://github.com/daytona/integrations/commit/efabcf6a8d09ad37b8773f23f9ce4c598f5518d0))

## 1.0.0 (2026-10-08)


### Features

* **claude-toolsets:** add TypeScript computer and browser toolset drivers ([#86](https://github.com/daytona/integrations/issues/86)) ([28acdb6](https://github.com/daytona/integrations/commit/28acdb65ab386f0cf6315ea344e9d14d9dbb0812))
