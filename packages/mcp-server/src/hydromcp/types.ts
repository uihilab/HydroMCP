// The shape of an analysis function of this server's own (functions.ts, and a file in
// functions/). In a module of its own so that a function's file can name it without
// importing functions.ts, which loads that folder.

import type { FnInput, GatewayResult, InvokeContext } from "../gateway/types.ts";
import type { Call } from "../hydrolang-fixes/index.ts";

/** A call with known inputs and the result it must give, run by test/added-functions.test.ts. */
export interface FunctionCase {
  inputs: Record<string, unknown>;
  /** The result: a number, or JSON whose numbers are compared within `tolerance`. */
  returns: unknown;
  /** Largest difference allowed between a number and the one in `returns` (default 1e-9). */
  tolerance?: number;
}

export interface OwnFunction {
  /** The id after the prefix: "frequency.analysis". */
  name: string;
  topic: string;
  summary: string;
  inputs: FnInput[];
  output: { kind: string; description: string };
  limits?: string;
  /** The `inputs` of a call that runs. */
  example: Record<string, unknown>;
  /** The function's work is done by the geo service (./noahmp.ts, ./nn.ts, ./noaa-lstm.ts): a call needs it running. */
  remote?: boolean;
  /** The function names the fields it doesn't read itself, so the gateway doesn't. */
  checksNames?: boolean;
  run(call: Call, context: InvokeContext): GatewayResult | Promise<GatewayResult>;

  // A function in its own file in functions/ carries what the server and the tests need of it,
  // so adding it is adding that file. The functions in functions.ts have these in
  // gateway/keywords.ts, test/analysis-queries.ts and gateway/recorded-examples.json instead.

  /** The heading it is listed under: one of the groups in gateway/keywords.ts (GROUP_ORDER). */
  group?: string;
  /** At least three phrases a user would search for it by (see gateway/keywords.ts). */
  keywords?: string[];
  /** Searches a user would make for it: each must list it among the first five results. */
  searches?: string[];
  /** Calls with known results, checked through invoke_analysis_function. */
  cases?: FunctionCase[];
}
