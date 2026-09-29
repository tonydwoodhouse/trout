import * as sqlserver from './sqlserver.mjs';
import * as postgres from './postgres.mjs';

const DIALECTS = { sqlserver, postgres };

export const DIALECT_NAMES = Object.keys(DIALECTS);

export function getDialect(name) {
  const d = DIALECTS[name];
  if (!d) {
    throw new Error(`Unknown dialect "${name}". Known dialects: ${DIALECT_NAMES.join(', ')}.`);
  }
  return d;
}
