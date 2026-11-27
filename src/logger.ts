import type { Secret } from "./secret.js";

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

/**
 * Wraps a logger so every line is scrubbed of the given secrets before it is
 * written. Belt and braces: the pipeline never puts the token in a message,
 * but an upstream error body might echo it back.
 */
export function redactingLogger(inner: Logger, secrets: Secret[]): Logger {
  const clean = (m: string) => secrets.reduce((s, sec) => sec.scrub(s), m);
  return {
    info: (m) => inner.info(clean(m)),
    warn: (m) => inner.warn(clean(m)),
    error: (m) => inner.error(clean(m)),
  };
}

export const consoleLogger: Logger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
};

/** Collects lines in memory; used by tests to assert what was logged. */
export function memoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`INFO ${m}`),
    warn: (m) => lines.push(`WARN ${m}`),
    error: (m) => lines.push(`ERROR ${m}`),
  };
}
