export interface Logger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
  debug?(message: string, meta?: Record<string, unknown>): void;
}

export const NOOP_LOGGER: Required<Logger> = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

export type SelectMatchMode = 'strict' | 'first' | 'random';
export type NormalizeKind = 'trim' | 'upper' | 'lower' | 'digits';
export type Normalizer = NormalizeKind | ((value: string) => string);

export interface ActionOpts {
  log?: Logger;
  signal?: AbortSignal;
  /** Overrides the default 10s wait timeout inside helpers. */
  timeoutMs?: number;
}
