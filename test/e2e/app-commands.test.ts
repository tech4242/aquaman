/**
 * What the Mac app asks the commands for. The list is
 * test/fixtures/app-contract/commands.json; the app's own tests fail when a
 * button asks for something that is not on it, and this one fails when the
 * real command does not have what is on it.
 */
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const LIST = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/app-contract/commands.json'), 'utf-8')) as Record<string, string[]>;

/** The help of a command: its own usage line, and the options it takes. */
function help(command: string): Promise<{ usage: string; options: string[] }> {
  const coder = command.startsWith('coder ');
  const cli = path.join(ROOT, 'packages', coder ? 'coder' : 'proxy', 'dist/cli/index.js');
  const words = (coder ? command.slice(6) : command).split(' ');
  return new Promise((done) => execFile(process.execPath, [cli, ...words, '--help'], { encoding: 'utf-8' }, (_e, out) => done({
    usage: /^Usage: (?:aquaman|aquaman-coder) (.*)$/m.exec(out)?.[1] ?? '',
    options: [...out.matchAll(/^ {2}(-[^ ,]+)(?:, (--[^ ]+))?/gm)].flatMap((m) => [m[1]!, ...(m[2] ? [m[2]] : [])]),
  })));
}

describe('every command the Mac app runs exists as the app runs it', () => {
  it.each(Object.entries(LIST))('aquaman %s', async (command, options) => {
    const said = await help(command);
    expect(`${said.usage} `).toMatch(new RegExp(`^${command.replace(/^coder /, '')} `));
    expect(said.options).toEqual(expect.arrayContaining(options));
  });

  it('notices a command and an option that are not there', async () => {
    expect((await help('keys vanish')).usage).not.toMatch(/^keys vanish/);
    expect((await help('agents off')).options).not.toContain('--timeout');
  });
});
