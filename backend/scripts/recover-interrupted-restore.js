'use strict';

const { restoreService } = require('../src/services/restoreService');
const { db } = require('../src/database/db');
const logger = require('../src/utils/logger');

(async () => {
  try {
    await restoreService.recoverInterruptedRestore();
  } finally {
    await db.destroy();
  }
})().catch(error => {
  const message = `Interrupted restore could not be recovered; Picflow will not start: ${error.message}`;
  logger.error(message);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
