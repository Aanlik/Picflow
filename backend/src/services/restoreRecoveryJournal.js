'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncFile(filename) {
  const handle = await fs.open(filename, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function recoveryDataDirectory(knexConfig) {
  return process.env.DATA_DIR || (knexConfig.client === 'sqlite3'
    ? path.dirname(path.resolve(knexConfig.connection.filename))
    : path.resolve(__dirname, '../../data'));
}

class RestoreRecoveryJournal {
  constructor(dataDirectory) {
    this.directory = path.join(dataDirectory, 'restore-recovery');
    this.stateFile = path.join(this.directory, 'active.json');
  }

  async read() {
    let contents;
    try {
      contents = await fs.readFile(this.stateFile, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const state = JSON.parse(contents);
    if (state.version !== 1 || !/^[a-f0-9-]{36}$/.test(state.id)
        || !['active', 'committed', 'rolled-back', 'unchanged'].includes(state.phase)) {
      throw new Error('Invalid Picflow restore recovery journal');
    }
    return state;
  }

  entryFile(id) {
    return path.join(this.directory, `${id}.jsonl`);
  }

  async write(state) {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temp = path.join(this.directory, `state-${randomUUID()}.tmp`);
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(state));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temp, this.stateFile);
      await syncDirectory(this.directory);
      await syncDirectory(path.dirname(this.directory));
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
  }

  async append(state, entry) {
    const handle = await fs.open(this.entryFile(state.id), 'a', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(entry)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(this.directory);
  }

  async entries(state) {
    let contents;
    try {
      contents = await fs.readFile(this.entryFile(state.id), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    // A torn final append never reached the caller that publishes the entry.
    return contents.split('\n').slice(0, -1).map(line => JSON.parse(line));
  }

  async clear(state) {
    // Clear the authoritative marker first. A crash can leave a sidecar,
    // but must never make a finished transaction look active without it.
    await fs.unlink(this.stateFile);
    await syncDirectory(this.directory);
    await fs.unlink(this.entryFile(state.id)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

module.exports = { RestoreRecoveryJournal, recoveryDataDirectory, syncDirectory, syncFile };
