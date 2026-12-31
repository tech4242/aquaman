/** The docs of an earlier release without its notes on how it was tested. */
const SECTION = /^(#+) (What was run|Run by hand for this release|Hosts this release was run with)\s*$/;
const LINE = /^\s*(?:[-*] )?(?:\*\*)?What (?:this )?was run\b/;
const SENTENCE = new RegExp([
  String.raw`\bstand-ins?\b`, 'live account', 'against its real provider', 'Treat this as unverified',
  String.raw`\brun in aquaman's test`, String.raw`not run in (?:aquaman's|the) tests`, String.raw`(?:is|are) not run by the tests`,
  'checked by hand at release time', 'were run against a local server', 'tested only on machines', 'dialogs were not shown by the tests',
  String.raw`^(?:[-*] )?Run (?:on|with) [A-Z\x60@]`, 'cache is tested in the repository', 'output of a run on 20',
  'was run inside Claude Code', '^The same run ', '^Each test checks that', '^Versions run:',
].join('|'), 'i');
/** Remarks inside a sentence that is kept. */
const CLAUSES = [
  [/ ?\bRun with OpenClaw [^;]*; the refusal itself [^\n]*?\d\./g, ''],
  [/ Not run in aquaman's tests\.\*\*/g, '**'],
  [/, which aquaman's tests do not run\./g, '.'],
  [/; this run used the [\w-]+ vault\./g, '.'],
  [/Reading linked items is tested against [^.]*?, and 1Password/g, '1Password'],
];
const ASIDE = / \((?:run|verified) (?:on|with|in|against) [^()]*\)/g;

export function withoutTestNotes(markdown) {
  const out = [];
  let fence = false, skip = 0;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const heading = fence ? null : /^(#+) /.exec(line);
    if (heading && skip && heading[1].length <= skip) skip = 0;
    const section = heading && SECTION.exec(line);
    if (section && !skip) skip = section[1].length;
    if (skip) continue;
    if (fence || heading || line.trimStart().startsWith('|')) { out.push(line); continue; }
    if (LINE.test(line)) continue;
    const plain = CLAUSES.reduce((t, [from, to]) => t.replace(from, to), line.replace(ASIDE, ''));
    if (!SENTENCE.test(plain)) { out.push(plain); continue; }
    const kept = plain.split(/(?<=[.!?](?:\*\*)?)\s+(?=[A-Z`*[])/).filter((s) => !SENTENCE.test(s)).join(' ');
    if (/[\p{L}\p{N}]/u.test(kept)) out.push(kept);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
