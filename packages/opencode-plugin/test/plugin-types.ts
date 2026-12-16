import type { Plugin } from '@opencode/plugin'
import daytonaPlugin from '../.opencode/plugin/daytona/index'

// Fails the build if the local structural context type drifts from OpenCode's
// actual plugin API (for example a renamed hook or event subscription shape).
daytonaPlugin satisfies Plugin.Plugin