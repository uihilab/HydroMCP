// What a function hands back when it has more to say than its value: how the result should
// be stored, and a sentence for the reply. The gateway core does the storing.

import type { GatewayResult } from "./types.ts";

export class Outcome implements GatewayResult {
  readonly value: unknown;
  readonly meta?: GatewayResult["meta"];
  readonly note?: string;
  readonly structured?: Record<string, unknown>;
  readonly job?: GatewayResult["job"];

  constructor(value: unknown, extra: Omit<GatewayResult, "value"> = {}) {
    this.value = value;
    this.meta = extra.meta;
    this.note = extra.note;
    this.structured = extra.structured;
    this.job = extra.job;
  }
}

/** A result with its storage metadata, its note for the reply, or both. */
export const outcome = (value: unknown, extra: Omit<GatewayResult, "value"> = {}): Outcome => new Outcome(value, extra);

/** A function's return as a gateway result: a bare value is one with nothing more to say. */
export const asResult = (returned: unknown): GatewayResult => (returned instanceof Outcome ? returned : { value: returned });
