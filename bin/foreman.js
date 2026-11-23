#!/usr/bin/env node
import { silenceSqliteExperimentalWarning } from '../src/warnings.js';

// Before node:sqlite is loaded (through the CLI), so its ExperimentalWarning is dropped.
silenceSqliteExperimentalWarning();
const { main } = await import('../src/cli.js');

process.exitCode = await main(process.argv.slice(2));
