// A token wrapper that cannot be printed by accident. console.log, JSON
// serialisation, string interpolation and util.inspect all show "[redacted]".
// The only way to read the value is `.reveal()`, which only the HTTP client
// calls.

import { inspect } from "node:util";

const REDACTED = "[redacted]";

export class Secret {
  readonly #value: string;

  constructor(value: string) {
    if (!value) throw new Error("Secret value is empty");
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  /** Remove any occurrence of the secret from a piece of text. */
  scrub(text: string): string {
    return text.split(this.#value).join(REDACTED);
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}
