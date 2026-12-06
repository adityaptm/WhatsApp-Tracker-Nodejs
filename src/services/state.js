/**
 * Persistent state manager — replaces the Go global variables + JSON file persistence.
 * Maps directly to Go's PersistentState struct:
 *   { logs: {jid: [{time, status}]}, names: {jid: name}, status: {jid: status} }
 */

const fs = require('fs');
const path = require('path');

const STATE_FILE = path.join(__dirname, '..', '..', 'logs.json');

// In-memory state (equivalent to Go's global vars)
const state = {
  userStatus: {},    // map[string]string — current status per JID
  userNames: {},     // map[string]string — display name per JID
  userStatusLog: {}, // map[string][]StatusLog — history of status changes
  phoneMapping: {},  // map[string]string — map LID to Phone JID internally
  userStatuses: {},  // map[string][]Story — saved WhatsApp statuses (stories)
};

/**
 * Load state from logs.json (same format as Go version)
 */
function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    if (!raw.trim()) {
      console.warn('⚠️ File state logs.json kosong, menggunakan state default.');
      return;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch (parseErr) {
      console.error('❌ File state logs.json rusak (invalid JSON), menggunakan state default:', parseErr.message);
      return;
    }

    if (!data || typeof data !== 'object') {
      console.warn('⚠️ Format state logs.json tidak valid, menggunakan state default.');
      return;
    }

    if (data.logs) {
      Object.assign(state.userStatusLog, data.logs);
    }
    if (data.names) {
      Object.assign(state.userNames, data.names);
    }
    if (data.status) {
      Object.assign(state.userStatus, data.status);
    }
    if (data.phoneMapping) {
      Object.assign(state.phoneMapping, data.phoneMapping);
    }
    if (data.statuses) {
      Object.assign(state.userStatuses, data.statuses);
    }

    if (!data.logs && !data.names && !data.status) {
      Object.assign(state.userStatusLog, data);
    }

    const count = Object.keys(state.userStatus).length;
    const mappingCount = Object.keys(state.phoneMapping).length;
    console.log(`📂 State dimuat: ${count} kontak terpantau (${mappingCount} mapping LID)`);
  } catch (err) {
    console.error('❌ Error loading state:', err.message);
  }
}

/**
 * Save state to logs.json atomically (write to temp file then rename)
 */
function saveState() {
  const tempFile = `${STATE_FILE}.tmp`;
  try {
    const data = {
      logs: state.userStatusLog,
      names: state.userNames,
      status: state.userStatus,
      phoneMapping: state.phoneMapping,
      statuses: state.userStatuses,
    };
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, STATE_FILE);
  } catch (err) {
    console.error('❌ Error saving state:', err.message);
    try {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    } catch (_) { /* ignore cleanup error */ }
  }
}

/**
 * Calculate online ranges from logs (equivalent to Go's calculateOnlineRanges)
 */
function calculateOnlineRanges(logs) {
  const ranges = [];
  let currentRange = null;

  for (const log of logs) {
    if (log.status === 'Online') {
      if (!currentRange) {
        currentRange = { start: log.time };
      }
    } else if (log.status === 'Offline' && currentRange) {
      currentRange.end = log.time;
      ranges.push({ ...currentRange });
      currentRange = null;
    }
  }

  if (currentRange) {
    currentRange.end = new Date().toISOString();
    ranges.push({ ...currentRange });
  }

  return ranges;
}

module.exports = {
  state,
  loadState,
  saveState,
  calculateOnlineRanges,
};
