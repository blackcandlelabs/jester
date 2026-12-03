/**
 * Served model IDs that report Jev 1.14 on OpenCode Go.
 *
 * The endpoint has only been documented to return `jev-1.14`, but its naming
 * may add a patch version or a date alias, with the date written either compact
 * (`20261014`) or dashed (`2026-10-14`). One predicate lives here so the reply
 * check and the billing check cannot drift apart.
 */
export const jev14ServedPattern = /^jev-1\.14(?:\.0)?(?:-(?:\d{8}|\d{4}-\d{2}-\d{2}))?$/;

export function isJev14Served(model: string) {
  return jev14ServedPattern.test(model);
}
