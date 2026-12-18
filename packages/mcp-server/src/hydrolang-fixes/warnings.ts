// Warnings a fixed function gives about its inputs while it runs, collected for the call it is
// part of (the provider runs each call inside `collecting`). A function deep in a chain warns
// without every caller passing a list down: the units of a stored input other than the method's,
// used as given (decided 2026-10-14: warn, never convert, never refuse for units).

import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage<string[]>();

/** Says something the caller should know about the call running now. Outside a call, nothing. */
export function warn(text: string): void {
  const list = current.getStore();
  if (list && !list.includes(text)) list.push(text);
}

/** Runs `fn`, and gives what it returned (awaited) with the warnings given while it ran. When it
 *  fails, its error says them too: a call refused for another reason after a warning of units. */
export async function collecting<T>(fn: () => T | Promise<T>): Promise<{ value: T; warnings: string[] }> {
  const warnings: string[] = [];
  try {
    const value = await current.run(warnings, fn);
    return { value, warnings };
  } catch (e) {
    if (warnings.length && e instanceof Error) e.message = `${e.message.trim().replace(/([^.!?])$/, "$1.")} ${warnings.join(" ")}`;
    throw e;
  }
}
