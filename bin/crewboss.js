#!/usr/bin/env node
import { silenceSqliteExperimentalWarning } from '../src/warnings.js';

// A closed pipe (`crewboss … | head -1`) is not an error: stop quietly. Any other stdout error is rethrown.
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

// Before node:sqlite is loaded (through the CLI), so its ExperimentalWarning is dropped.
silenceSqliteExperimentalWarning();
const { main } = await import('../src/cli.js');

process.exitCode = await main(process.argv.slice(2));
