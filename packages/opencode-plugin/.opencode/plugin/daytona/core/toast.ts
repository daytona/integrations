/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * User-facing notifications.
 *
 * OpenCode V2 server plugins do not receive the TUI client that V1 exposed, so
 * notifications are written to the Daytona plugin log instead of shown as TUI
 * toasts. Tool results still surface sandbox and git failures to the model.
 */

import { logger } from './logger'

type ToastVariant = 'success' | 'error' | 'warning' | 'info'

interface ToastOptions {
  title: string
  message: string
  variant?: ToastVariant
}

class NotificationManager {
  show(options: ToastOptions): void {
    const message = `${options.title}: ${options.message}`
    if (options.variant === 'error') {
      logger.error(message)
    } else if (options.variant === 'warning') {
      logger.warn(message)
    } else {
      logger.info(message)
    }
  }
}

export const toast = new NotificationManager()
