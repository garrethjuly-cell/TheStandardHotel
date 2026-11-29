'use strict';

const { REQUIRED_SCHEMA } = require('../database-schema');

function createRequiredSchema(db, options = {}) {
  for (const [table, spec] of Object.entries(REQUIRED_SCHEMA)) {
    if (options.omitTable === table) continue;
    const entries = Object.entries(spec.columns).filter(([column]) =>
      !(options.omitColumn && options.omitColumn.table === table && options.omitColumn.column === column)
    );
    const definitions = entries.map(([column, type]) => `"${column}" ${type}`);
    definitions.push(`PRIMARY KEY (${spec.primaryKey.map(column => `"${column}"`).join(', ')})`);
    if (options.wrongType && options.wrongType.table === table) {
      const index = entries.findIndex(([column]) => column === options.wrongType.column);
      if (index >= 0) definitions[index] = `"${options.wrongType.column}" ${options.wrongType.type}`;
    }
    db.exec(`CREATE TABLE "${table}" (${definitions.join(', ')})`);
  }
}

module.exports = { createRequiredSchema };
