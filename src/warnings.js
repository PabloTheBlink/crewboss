/**
 * Node 22 and 24 print an ExperimentalWarning when node:sqlite is loaded. crewboss
 * silences that one warning only; every other warning is still emitted.
 * Must run before node:sqlite is imported.
 */
export function isSqliteExperimentalWarning(warning, typeOrOptions) {
  const type = typeof typeOrOptions === 'string' ? typeOrOptions : typeOrOptions?.type;
  const name = type ?? (warning instanceof Error ? warning.name : undefined);
  const message = warning instanceof Error ? warning.message : String(warning);
  return name === 'ExperimentalWarning' && /sqlite/i.test(message);
}

export function silenceSqliteExperimentalWarning(proc = process) {
  const emitWarning = proc.emitWarning;
  proc.emitWarning = function filteredEmitWarning(warning, ...rest) {
    if (isSqliteExperimentalWarning(warning, rest[0])) return undefined;
    return emitWarning.call(this, warning, ...rest);
  };
}
