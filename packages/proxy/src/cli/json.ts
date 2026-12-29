/**
 * What a command prints with `--json`: one object that carries the version of
 * its form. The Mac app reads these, and is installed on its own: a field that
 * goes away or changes its meaning needs a new number here. The forms it reads
 * are kept in test/fixtures/app-contract.
 */
export const JSON_FORM = 1;
export function printJson(value: object): void { console.log(JSON.stringify({ v: JSON_FORM, ...value }, null, 2)); }
