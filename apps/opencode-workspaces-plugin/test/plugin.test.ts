/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createServer } from 'node:net'
import { resolve } from 'node:path'

import { readFile } from 'node:fs/promises'

import { Daytona } from '@daytona/sdk'
import { createOpencode } from '@opencode-ai/sdk/v2'

const PLUGIN_PATH = resolve(import.meta.dir, '../.opencode/plugin/index.ts')
const PLUGIN_SPEC = `file://${PLUGIN_PATH}`

const HAS_DAYTONA_KEY = Boolean(process.env.DAYTONA_API_KEY)

// The plugin's debug log records the id of every sandbox it creates.
const PLUGIN_LOG = '/tmp/daytona-plugin.log'
async function readLog(): Promise<string> {
  return await readFile(PLUGIN_LOG, 'utf8').catch(() => '')
}

// Pick an OS-assigned free port so concurrent opencode servers (e.g. the
// developer's own session) don't collide with the test on 4096.
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (typeof addr !== 'object' || addr === null) {
        srv.close()
        reject(new Error('failed to obtain port'))
        return
      }
      const port = addr.port
      srv.close(() => resolve(port))
    })
  })
}

describe('opencode-plugin', () => {
  test('registers the daytona workspace adapter', async () => {
    const { client, server } = await createOpencode({
      port: await freePort(),
      timeout: 30_000,
      config: { plugin: [PLUGIN_SPEC] },
    })
    try {
      const { data, error } = await client.experimental.workspace.adapter.list()
      expect(error).toBeUndefined()
      expect(data?.some((a) => a.type === 'daytona')).toBe(true)
    } finally {
      server.close()
    }
  })

  describe.skipIf(!HAS_DAYTONA_KEY)('partial-create cleanup (requires DAYTONA_API_KEY)', () => {
    let daytona: Daytona['v2']
    const createdIds: string[] = []

    beforeAll(() => {
      daytona = new Daytona({ apiKey: process.env.DAYTONA_API_KEY }).v2
    })

    // Belt-and-suspenders: any sandbox the plugin created during the test gets
    // deleted here, so a red test does not also burn money.
    afterAll(async () => {
      for (const id of createdIds) {
        await daytona.delete(id).catch(() => undefined)
      }
    })

    test('removes sandbox when create() fails partway', async () => {
      // Workspace endpoints are gated behind this opencode feature flag.
      process.env.OPENCODE_EXPERIMENTAL_WORKSPACES = 'true'

      const { client, server } = await createOpencode({
        port: await freePort(),
        timeout: 30_000,
        config: { plugin: [PLUGIN_SPEC] },
      })

      // opencode assigns a random petname for `config.name`, so the sandbox
      // can't be predicted up front; the plugin log records its id instead,
      // next to the workspace id. Matching on our workspace id keeps sandboxes
      // from other test processes sharing the log out of this test.
      const logOffset = (await readLog()).length
      const workspaceId = `wrk-e2e-cleanup-${Date.now()}`

      try {
        // The bad branch makes the host-side `git clone --branch ...` fail;
        // by then the plugin has already created the Daytona sandbox.
        const { error } = await client.experimental.workspace.create({
          id: workspaceId,
          type: 'daytona',
          branch: `does-not-exist-${Date.now()}`,
          extra: null,
        })

        if (!error) throw new Error('expected workspace.create to fail')

        const log = (await readLog()).slice(logOffset)
        for (const m of log.matchAll(/v2\.create\(\) returned sandbox id=(\S+) .*workspace=(\S+)/g)) {
          if (m[2] === workspaceId) createdIds.push(m[1])
        }
        expect(createdIds.length, 'the plugin should have created a sandbox before failing').toBe(1)

        // get() reads the sandbox directly (no search lag). The plugin's delete
        // waits for completion, so the sandbox must already be gone.
        const leaks: Array<{ id: string; state: string }> = []
        for (const id of createdIds) {
          const sandbox = await daytona.get(id).catch(() => undefined)
          if (sandbox && sandbox.state !== 'destroyed' && sandbox.state !== 'destroying') {
            leaks.push({ id, state: sandbox.state })
          }
        }
        console.log(`[partial-create] leaks detected: ${leaks.length}`, leaks)

        // Sandbox must be gone — leaving it would silently burn money.
        expect(leaks).toEqual([])
      } finally {
        server.close()
      }
    }, 300_000)
  })
})
