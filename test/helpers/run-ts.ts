/**
 * How a test starts one of the command line programs from its source and stops
 * it again: as one process. The `tsx` command puts a second one in front, which
 * kills the program when it does not answer a signal within some milliseconds,
 * so on a busy machine a daemon would not get to end by itself.
 */
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export const TS_LOADER = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href;
/** The arguments for `process.execPath`, before those of the program. */
export const runTs = (file: string): string[] => ['--import', TS_LOADER, file];
