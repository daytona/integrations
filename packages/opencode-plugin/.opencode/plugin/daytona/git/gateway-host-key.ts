/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { logger } from '../core/logger'

export type GatewayEndpoint = { host: string; port: number }

/**
 * Which known_hosts file (if any) is the trust root for sandbox git transfers in this
 * process, and where it came from. Always the OUTPUT of resolution, never a user
 * input: there is no mode that disables host verification. The weakest outcome,
 * 'inherited', is the SSH client's own verification.
 */
export type HostKeyVerification =
  | { mode: 'manual'; knownHostsFile: string }
  | { mode: 'pinned'; knownHostsFile: string }
  | { mode: 'inherited'; reason: string }

/**
 * Decides, once per process, how transfers to the SSH gateways verify their host keys.
 * Daytona serves each sandbox through the SSH gateway of its region, and each gateway
 * presents one stable host key for every sandbox it serves. Daytona does not publish
 * those keys, so the default is to pin each gateway's key on first use:
 *
 * 1. DAYTONA_SSH_KNOWN_HOSTS set  -> that file is the only trust root ("manual").
 * 2. Otherwise, unless DAYTONA_SSH_AUTO_PIN=false, a plugin-managed known_hosts file is
 *    the only trust root ("pinned"): the first transfer through a gateway records its
 *    key there (OpenSSH StrictHostKeyChecking=accept-new), and every later transfer
 *    must present the same key. A changed key is refused, never replaced.
 * 3. DAYTONA_SSH_AUTO_PIN=false -> the SSH client's normal verification ("inherited").
 */
export class GatewayHostKeyPin {
  private resolved?: Promise<HostKeyVerification>

  constructor(private readonly storageDir: string) {}

  get pinFile(): string {
    return join(this.storageDir, 'gateway_known_hosts')
  }

  resolve(): Promise<HostKeyVerification> {
    this.resolved ??= Promise.resolve().then(() => this.resolveOnce())
    return this.resolved
  }

  private resolveOnce(): HostKeyVerification {
    const manual = process.env.DAYTONA_SSH_KNOWN_HOSTS?.trim()
    if (manual) {
      if (!existsSync(manual)) {
        logger.warn(`[host-key] DAYTONA_SSH_KNOWN_HOSTS (${manual}) does not exist; transfers will be refused until it lists the gateway keys`)
      }
      logger.info(`[host-key] verifying SSH gateways against ${manual}`)
      return { mode: 'manual', knownHostsFile: manual }
    }
    if (process.env.DAYTONA_SSH_AUTO_PIN?.trim().toLowerCase() === 'false') {
      logger.info("[host-key] DAYTONA_SSH_AUTO_PIN=false; using the SSH client's own host verification")
      return { mode: 'inherited', reason: 'DAYTONA_SSH_AUTO_PIN=false' }
    }
    // ssh appends first-use keys to the file, so its directory must exist.
    mkdirSync(this.storageDir, { recursive: true })
    logger.info(`[host-key] pinning SSH gateway host keys on first use in ${this.pinFile}`)
    return { mode: 'pinned', knownHostsFile: this.pinFile }
  }
}

/** OpenSSH known_hosts host field: bare host on port 22, `[host]:port` otherwise. */
export function knownHostsHost(endpoint: GatewayEndpoint): string {
  return endpoint.port === 22 ? endpoint.host : `[${endpoint.host}]:${endpoint.port}`
}

/**
 * The SSH gateway of a sandbox, as its detail read reports it. Both parts are required
 * (the regional gateways listen on their own port, not 22), and validated because they
 * end up in a URL and in ssh options.
 */
export function gatewayEndpoint(sandboxId: string, host: string | undefined, port: number | undefined): GatewayEndpoint {
  if (!host || !/^[A-Za-z0-9.-]+$/.test(host)) {
    throw new Error(`Daytona reported no usable SSH gateway host for sandbox ${sandboxId}`)
  }
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Daytona reported no usable SSH gateway port for sandbox ${sandboxId}: ${port}`)
  }
  return { host, port }
}
