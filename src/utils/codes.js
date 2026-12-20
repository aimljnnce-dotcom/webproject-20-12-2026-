const { httpError } = require("./http");

function nextSequentialCode(db, tableName, columnName, codePrefix) {
  const year = new Date().getFullYear();
  const prefix = `${codePrefix}-${year}-`;
  const existing = db.prepare(`SELECT ${columnName} AS code FROM ${tableName} WHERE ${columnName} LIKE ?`).all(`${prefix}%`);
  const matcher = new RegExp(`^${codePrefix}-\\d{4}-(\\d+)$`);
  const usedNumbers = new Set(existing.map(row => {
    const match = String(row.code).match(matcher);
    return match ? Number(match[1]) : 0;
  }));

  for (let number = 1; number <= 999; number += 1) {
    if (!usedNumbers.has(number)) {
      return `${prefix}${String(number).padStart(3, "0")}`;
    }
  }
  throw httpError(409, `The maximum number of ${codePrefix} records for this year has been reached.`);
}

module.exports = { nextSequentialCode };
