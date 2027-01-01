/** A name from a vault for an error message: one bounded line, with nothing in it a terminal would act on. */
export function displayable(text: string): string {
  return text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?').slice(0, 80);
}
