/**
 * Configurable debug logger with level-based output.
 *
 * Levels:
 *   0 = silent (production default).
 *   1 = errors only.
 *   2 = warnings + errors.
 *   3 = full debug (logs + warnings + errors).
 */

export enum LogLevel {
  SILENT = 0,
  ERROR = 1,
  WARN = 2,
  DEBUG = 3,
}

type Writer = (message: string, ...args: unknown[]) => void

export class Logger {
  private static instance: Logger | null = null

  /**
   * Get or create the shared logger instance.
   * Reads REDIS_CACHE_DEBUG_LEVEL from the environment on first call.
   */
  static getInstance(): Logger {
    if (!Logger.instance) {
      const level = parseInt(process.env.REDIS_CACHE_DEBUG_LEVEL || '0', 10)
      Logger.instance = new Logger(level)
    }
    return Logger.instance
  }

  constructor(private readonly level: number = LogLevel.SILENT) {}

  private write(threshold: number, prefix: string, writer: Writer, message: string, data?: unknown): void {
    if (this.level < threshold) {
      return
    }

    const formatted = `[${prefix}] ${message}`

    if (data !== undefined) {
      writer(formatted, data)
    } else {
      writer(formatted)
    }
  }

  /** Log at debug level (3). */
  log(message: string, data?: unknown): void {
    this.write(LogLevel.DEBUG, 'Info', console.log, message, data)
  }

  /** Log at warn level (2). */
  warn(message: string, data?: unknown): void {
    this.write(LogLevel.WARN, 'Warning', console.warn, message, data)
  }

  /** Log at error level (1). */
  error(message: string, data?: unknown): void {
    this.write(LogLevel.ERROR, 'Error', console.error, message, data)
  }
}
