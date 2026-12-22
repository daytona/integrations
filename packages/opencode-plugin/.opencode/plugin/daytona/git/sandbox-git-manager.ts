/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Sandbox } from '@daytona/sdk/v2'
import { logger } from '../core/logger'

export class DaytonaSandboxGitManager {
  constructor(
    private readonly sandbox: Sandbox,
    private readonly repoPath: string,
  ) {}

  async ensureDirectory(): Promise<void> {
    await this.sandbox.fs.mkdir(this.repoPath, { mode: '755' })
  }

  private async runGitCommand(command: string): Promise<string> {
    const result = await this.sandbox.exec(command, { cwd: this.repoPath })
    const output = result.output.trim()

    if (result.exitCode !== 0) {
      const installHint = output.includes('git: command not found')
        ? '\nHint: git is not installed in this sandbox. Use an image with git installed.'
        : ''
      const status = result.exitCode === undefined ? result.reason : `exit code ${result.exitCode}`
      throw new Error(`Git command failed (${status}): ${command}\nOutput: ${output || '(no output)'}${installHint}`)
    }

    // stdout only: callers parse it (OIDs, branch names), and git writes notices to stderr.
    return result.stdout
  }

  async ensureRepo(): Promise<void> {
    await this.ensureDirectory()
    const isGit = await this.runGitCommand(
      'if [ -e .git ]; then git rev-parse --is-inside-work-tree; else echo false; fi',
    )
    if (isGit.trim() !== 'true') {
      await this.runGitCommand('git init')
      await this.runGitCommand('git config user.email "sandbox@example.com"')
      await this.runGitCommand('git config user.name "Daytona Sandbox"')
      logger.info(`Initialized git repo in sandbox at ${this.repoPath}`)
    }
  }

  async autoCommit(): Promise<boolean> {
    // Check if there are any changes to commit
    const status = await this.runGitCommand('git status --porcelain')
    if (!status.trim()) {
      logger.info(`No changes to commit in sandbox at ${this.repoPath}`)
      return false
    }
    await this.runGitCommand('git add .')
    await this.runGitCommand('git commit -am "Auto-commit from Daytona plugin"')
    logger.info(`Auto-committed changes in sandbox at ${this.repoPath}`)
    return true
  }

  async getCurrentBranch(): Promise<string> {
    const branch = await this.runGitCommand('git rev-parse --abbrev-ref HEAD')
    return branch.trim()
  }

  /**
   * Commit OID of the sandbox HEAD, or '' on an unborn branch (no commits yet).
   * Any other git failure throws: callers use '' as "nothing to pull", and the delete
   * path acts on it, so a masked error here could destroy unsynced commits.
   */
  async getHeadOid(): Promise<string> {
    const out = await this.runGitCommand(
      'if oid=$(git rev-parse --verify --quiet HEAD); then echo "$oid"; else git rev-parse --is-inside-work-tree > /dev/null && echo UNBORN; fi',
    )
    const trimmed = out.trim()
    return trimmed === 'UNBORN' ? '' : trimmed
  }

  async resetToRemote(branch: string): Promise<void> {
    // Check out the branch the host just pushed. Using -f (not -B) checks out the
    // pushed commit instead of resetting the branch ref to the sandbox's current HEAD.
    const checkout = await this.runGitCommand(`git checkout -f ${branch}`)
    logger.info(`Checked out branch '${branch}': ${checkout}`)
    await this.runGitCommand('git reset --hard')
    await this.runGitCommand('git clean -fd')
    logger.info('Reset sandbox worktree to pushed state.')
    const status = await this.runGitCommand('git status --porcelain')
    if (status.trim()) {
      logger.warn(`Sandbox has uncommitted changes after reset:\n${status}`)
    } else {
      logger.info('No uncommitted changes in sandbox after reset.')
    }
  }
}
