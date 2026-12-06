/**
 * WhatsApp client service using Baileys — equivalent to Go's whatsapp.go
 * Handles: connection, QR code generation, presence subscription, event handling.
 */

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const { state, loadState, saveState, calculateOnlineRanges } = require('./state');
const { sendNtfyNotification } = require('./ntfy');
const { broadcastUpdate } = require('./websocket');

const AUTH_DIR = path.join(__dirname, '..', '..', 'auth_info');
const CONTACTS_CACHE_FILE = path.join(__dirname, '..', '..', 'contacts_cache.json');
const BAILEYS_VERSION = require('@whiskeysockets/baileys/package.json').version;

let sock = null;
let qrDataURL = null;
let connectionStatus = 'disconnected'; // 'disconnected' | 'waiting_qr' | 'connected'
let allContacts = {}; // cached contacts from WhatsApp store
let isLoggingOut = false;
let globalWss = null;
let reconnectTimeout = null;
let reconnectAttempts = 0;
let isSettingUp = false;

const MAX_RECONNECT_ATTEMPTS = 10;
const BASE_RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60000;

/**
 * Recursively unwrap WhatsApp message wrappers to get the actual content.
 * WhatsApp can nest messages in ephemeral, viewOnce, documentWithCaption, etc.
 */
function unwrapMessage(message) {
  if (!message) return null;
  const wrappers = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'senderKeyDistributionMessage', // sometimes wraps status text messages
  ];
  for (const wrapper of wrappers) {
    if (message[wrapper]?.message) {
      return unwrapMessage(message[wrapper].message);
    }
  }
  // Also strip senderKeyDistributionMessage as a sibling key (doesn't wrap, just co-exists)
  // Return the message minus that key so contentKeys check finds the real payload
  if (message.senderKeyDistributionMessage && Object.keys(message).length > 1) {
    const { senderKeyDistributionMessage: _, ...rest } = message;
    return Object.keys(rest).length > 0 ? rest : message;
  }
  return message;
}

function loadContactsCache() {
  try {
    if (fs.existsSync(CONTACTS_CACHE_FILE)) {
      const data = fs.readFileSync(CONTACTS_CACHE_FILE, 'utf8');
      allContacts = JSON.parse(data);
      console.log(`📇 Contact cache loaded: ${Object.keys(allContacts).length} kontak`);
    }
  } catch (err) {
    console.error('Error loading contacts cache:', err.message);
  }
}

function saveContactsCache() {
  try {
    fs.writeFileSync(CONTACTS_CACHE_FILE, JSON.stringify(allContacts, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving contacts cache:', err.message);
  }
}

const lidToJid = {}; // lid -> jid mapping
const jidToLid = {}; // jid -> lid mapping

function getSocket() { return sock; }
function getQRDataURL() { return qrDataURL; }
function getConnectionStatus() { return connectionStatus; }
function getAllContacts() { return allContacts; }

async function resolveContactLid(...jids) {
  if (!sock || jids.length === 0) return;
  try {
    const waInfo = await sock.onWhatsApp(...jids);
    for (const info of waInfo || []) {
      if (info.exists && info.lid) {
        lidToJid[info.lid] = info.jid;
        jidToLid[info.jid] = info.lid;
      }
    }
    return waInfo;
  } catch (err) {
    console.error('Failed to resolve LID(s):', err.message);
    return null;
  }
}

// In-memory store for getMessage (required for SenderKey decryption of status messages)
const messageStore = new Map();

async function getOrFetchProfilePic(lid) {
  const phoneJid = state.phoneMapping[lid] || lidToJid[lid] || lid;
  const name = state.userNames[lid] || phoneJid;
  
  // check if we already fetched it recently
  const contact = allContacts[lid] || allContacts[phoneJid] || {};
  if (contact.profilePicUrl !== undefined) {
     // Check if we need to refresh (e.g. > 24 hours)
     if (contact.profilePicFetchedAt && (Date.now() - contact.profilePicFetchedAt < 24 * 60 * 60 * 1000)) {
         return contact.profilePicUrl;
     }
  }

  // fetch from WA
  let profilePicUrl = null;
  if (sock) {
     try {
         profilePicUrl = await sock.profilePictureUrl(phoneJid, 'image');
         console.log(`🖼️ Foto profil diambil untuk ${name}: berhasil`);
     } catch(err) {
         console.log(`🖼️ Foto profil diambil untuk ${name}: tidak tersedia/private`);
     }
  }

  // update allContacts and save
  if (!allContacts[lid]) allContacts[lid] = { id: lid };
  allContacts[lid].profilePicUrl = profilePicUrl;
  allContacts[lid].profilePicFetchedAt = Date.now();
  saveContactsCache();
  
  return profilePicUrl;
}

function stripDeviceSuffix(jid) {
  if (!jid || typeof jid !== 'string') return jid;
  if (jid.includes(':') && jid.includes('@')) {
    return jid.substring(0, jid.indexOf(':')) + jid.substring(jid.indexOf('@'));
  }
  return jid;
}

function resolveTrackedJid(rawJid, presences) {
  const candidates = [rawJid, stripDeviceSuffix(rawJid)];
  if (presences && typeof presences === 'object') {
    for (const key of Object.keys(presences)) {
      candidates.push(key, stripDeviceSuffix(key));
    }
  }

  for (const jid of candidates) {
    if (!jid) continue;
    if (jid in state.userStatus) return jid;
    if (jidToLid[jid] && jidToLid[jid] in state.userStatus) return jidToLid[jid];
    if (lidToJid[jid] && lidToJid[jid] in state.userStatus) return lidToJid[jid];
  }

  if (state.phoneMapping) {
    for (const jid of candidates) {
      if (!jid) continue;
      for (const [lid, phoneJid] of Object.entries(state.phoneMapping)) {
        if (phoneJid === jid || lid === jid) {
          if (lid in state.userStatus) return lid;
          if (phoneJid in state.userStatus) return phoneJid;
        }
      }
    }
  }

  return null;
}

async function subscribeAllTrackedContacts(activeSock) {
  if (!activeSock) return;

  // Populate in-memory JID-to-LID mapping from persistent phoneMapping
  if (state.phoneMapping) {
    for (const [lid, phoneJid] of Object.entries(state.phoneMapping)) {
      lidToJid[lid] = phoneJid;
      jidToLid[phoneJid] = lid;
    }
  }

  // Also populate from cached contacts if available
  for (const [jid, contact] of Object.entries(allContacts)) {
    if (jid.endsWith('@s.whatsapp.net') && contact?.lid) {
      lidToJid[contact.lid] = jid;
      jidToLid[jid] = contact.lid;
    }
  }

  console.log(`🔗 Loaded ${Object.keys(jidToLid).length} LID mappings`);

  // Migrate existing state from JID to LID if resolvable
  const trackedKeys = Object.keys(state.userStatus);
  const jidsToResolve = trackedKeys.filter(k => k.includes('@s.whatsapp.net'));

  if (jidsToResolve.length > 0) {
    await resolveContactLid(...jidsToResolve);
    let migrated = false;
    for (const jid of jidsToResolve) {
      const lid = jidToLid[jid];
      if (lid && lid !== jid) {
        state.userStatus[lid] = state.userStatus[jid];
        state.userNames[lid] = state.userNames[jid];
        state.userStatusLog[lid] = state.userStatusLog[jid];
        state.phoneMapping[lid] = jid;

        delete state.userStatus[jid];
        delete state.userNames[jid];
        delete state.userStatusLog[jid];
        migrated = true;
      }
    }
    if (migrated) saveState();
  }

  // Re-subscribe all tracked contacts (both phone JID and LID when available)
  const updatedKeys = Object.keys(state.userStatus);
  for (const id of updatedKeys) {
    const phoneJid = state.phoneMapping[id] || lidToJid[id];
    const lidJid = id.includes('@lid') ? id : jidToLid[id];
    const targets = Array.from(new Set([phoneJid, lidJid, id].filter(Boolean)));

    for (const targetJid of targets) {
      try {
        await activeSock.presenceSubscribe(targetJid);
        console.log(`📡 Subscribed presence: ${targetJid}`);
      } catch (err) {
        console.error(`⚠️ Gagal subscribe presence ${targetJid}:`, err.message);
      }
    }

    getOrFetchProfilePic(id).catch(err => console.error('Error fetching profile pic:', err.message));
  }
}

async function setupWhatsApp(wss) {
  if (wss) globalWss = wss;
  if (isSettingUp) return;
  isSettingUp = true;

  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }

  try {
    // Pastikan hanya ada satu instance socket aktif
    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch (_) { /* ignore cleanup error */ }
      sock = null;
    }

    loadState();
    loadContactsCache();

    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`📦 Baileys v${BAILEYS_VERSION} | WA Web v${version.join('.')} (latest: ${isLatest})`);

    sock = makeWASocket({
      version,
      auth: authState,
      logger: pino({ level: 'silent' }),
      browser: ['WA-Tracker', 'Chrome', '4.0.0'],
      syncFullHistory: false, // Dimatikan untuk mencegah Bad MAC spam dari history lama — story saver tetap berfungsi dari event notify baru
      // Required for SenderKey decryption (status/story messages use Signal SenderKey protocol)
      getMessage: async (key) => {
        if (!key) return undefined;
        const remoteJid = key.remoteJid;
        const msgId = key.id;
        return messageStore.get(`${remoteJid}:${msgId}`) ||
               messageStore.get(msgId) ||
               undefined;
      },
    });
  } catch (err) {
    isSettingUp = false;
    console.error('❌ Gagal inisialisasi WhatsApp socket:', err.message);
    return;
  }

  isSettingUp = false;
  const currentSock = sock;

  // Handle connection updates (QR code, connected, disconnected)
  sock.ev.on('connection.update', async (update) => {
    if (sock !== currentSock) return; // Mencegah socket lama (zombie) memicu loop reconnect

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      connectionStatus = 'waiting_qr';
      console.log('📱 Scan QR Code di bawah ini dengan WhatsApp di HP Anda:');
      qrcodeTerminal.generate(qr, { small: true });
      try {
        qrDataURL = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
        console.log('📱 QR Code juga tersedia di /api/qr');
      } catch (err) {
        console.error('QR generation error:', err.message);
      }

      // Broadcast QR update via WebSocket
      broadcastUpdate({ type: 'qr', qr: qrDataURL });
    }

    if (connection === 'close') {
      const reason = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || '';
      connectionStatus = 'disconnected';
      qrDataURL = null;

      if (isLoggingOut) {
        console.log('⏭️ Skip auto-restart handler — logout manual sedang berjalan, akan di-handle oleh logoutWhatsApp()');
        return;
      }

      if (reason === DisconnectReason.loggedOut) {
        reconnectAttempts = 0;
        console.error('🚪 Session logged out (Reason: 401). Reconnect otomatis dihentikan.');
        console.error(`👉 Hapus folder auth secara manual jika ingin login ulang: ${AUTH_DIR}`);
        console.error('👉 Setelah menghapus folder tersebut, jalankan ulang aplikasi dan scan QR code baru.');
        broadcastUpdate({ type: 'connection', status: 'logged_out' });
        return;
      }

      reconnectAttempts += 1;
      if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
        console.error(`❌ Gagal reconnect setelah ${MAX_RECONNECT_ATTEMPTS} percobaan beruntun (Reason terakhir: ${reason}). Reconnect dihentikan.`);
        if (reason === 405) {
          console.error(`👉 Error 405 berulang. Jika folder auth korup, pertimbangkan hapus manual folder: ${AUTH_DIR}`);
        }
        broadcastUpdate({ type: 'connection', status: 'disconnected' });
        return;
      }

      const delayMs = Math.min(
        BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts - 1),
        MAX_RECONNECT_DELAY_MS
      );
      console.log(`🔄 Reconnecting in ${Math.round(delayMs / 1000)}s... (Percobaan ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}, Reason: ${reason}${errMsg ? ` - ${errMsg}` : ''})`);
      reconnectTimeout = setTimeout(() => {
        reconnectTimeout = null;
        setupWhatsApp(wss);
      }, delayMs);
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      connectionStatus = 'connected';
      qrDataURL = null;
      console.log('✅ WhatsApp terhubung!');

      try {
        // Send presence available (like Go's client.SendPresence)
        await sock.sendPresenceUpdate('available');
      } catch (err) {
        console.warn('⚠️ Gagal mengirim presence available:', err.message);
      }

      await subscribeAllTrackedContacts(sock);

      broadcastUpdate({ type: 'connection', status: 'connected' });
    }
  });

  // Save credentials on update
  sock.ev.on('creds.update', async (creds) => {
    if (sock !== currentSock) return;
    if (isLoggingOut) {
      console.log('⏭️ Skip saveCreds — sedang proses logout');
      return;
    }
    await saveCreds(creds);
  });



  // Handle contacts sync
  sock.ev.on('messaging-history.set', ({ contacts }) => {
    if (sock !== currentSock) return;
    let newCount = 0;
    for (const contact of contacts) {
      if (contact.id) {
        allContacts[contact.id] = contact;
        newCount++;
      }
    }
    saveContactsCache();
    console.log(`📂 Sinkronisasi awal: ${newCount} kontak diterima dari riwayat WhatsApp`);
  });

  sock.ev.on('contacts.upsert', (contacts) => {
    if (sock !== currentSock) return;
    let newCount = 0;
    for (const contact of contacts) {
      if (contact.id) {
        allContacts[contact.id] = Object.assign(allContacts[contact.id] || {}, contact);
        newCount++;
      }
    }
    saveContactsCache();
    if (newCount > 0) console.log(`📇 Contact cache updated: +${newCount} kontak baru (upsert)`);
  });

  sock.ev.on('contacts.update', (contacts) => {
    if (sock !== currentSock) return;
    for (const contact of contacts) {
      if (contact.id) {
        allContacts[contact.id] = Object.assign(allContacts[contact.id] || {}, contact);
      }
    }
    saveContactsCache();
  });

  // Handle presence updates — the core tracking logic (like Go's eventHandler for *events.Presence)
  sock.ev.on('presence.update', (presenceUpdate) => {
    if (sock !== currentSock) return;
    const rawJid = presenceUpdate.id;
    const presences = presenceUpdate.presences;
    if (!rawJid || !presences) return;

    const normalizedJid = resolveTrackedJid(rawJid, presences);
    if (!normalizedJid) return;

    for (const [, presence] of Object.entries(presences)) {
      const isOnline = presence.lastKnownPresence === 'available' || presence.lastKnownPresence === 'composing';
      const statusText = isOnline ? 'Online' : 'Offline';

      const prevStatus = state.userStatus[normalizedJid];
      state.userStatus[normalizedJid] = statusText;

      if (!state.userStatusLog[normalizedJid]) {
        state.userStatusLog[normalizedJid] = [];
      }
      state.userStatusLog[normalizedJid].push({
        time: new Date().toISOString(),
        status: statusText,
      });

      const name = state.userNames[normalizedJid] || normalizedJid;
      console.log(`👀 Presence [${name} (${rawJid} -> ${normalizedJid})]: ${statusText} (${presence.lastKnownPresence})`);

      // Only send notification if status actually changed (like Go version)
      if (prevStatus !== statusText) {
        if (statusText === 'Online') {
          console.log(`🟢 ${name} Online`);
          sendNtfyNotification(`${name} sedang Online! 🟢`);
        } else {
          console.log(`🔴 ${name} Offline`);
          sendNtfyNotification(`${name} sekarang Offline 🔴`);
        }
      }

      // Broadcast via WebSocket for real-time update
      const logs = state.userStatusLog[normalizedJid] || [];
      const onlineRanges = calculateOnlineRanges(logs);
      
      const phoneJid = state.phoneMapping[normalizedJid] || normalizedJid;
      const contactInfo = allContacts[normalizedJid] || allContacts[phoneJid] || {};
      const profilePicUrl = contactInfo.profilePicUrl || null;

      broadcastUpdate({
        type: 'presence',
        jid: normalizedJid,
        username: state.userNames[normalizedJid] || '',
        status: statusText,
        isOnline,
        onlineRanges,
        logs,
        profilePicUrl,
      });

      saveState();
    }
  });

  // Handle Status updates (Story saver)
  // Debug: log EVERY messages.upsert RAW to diagnose delivery
  sock.ev.on('messages.upsert', async (m) => {
    if (sock !== currentSock) return;
    // ── Store ALL messages for getMessage callback (SenderKey decryption) ──
    for (const msg of m.messages || []) {
      if (msg.key && msg.message) {
        const msgId = msg.key.id;
        const remoteJid = msg.key.remoteJid;
        const participant = msg.key.participant || msg.participant || remoteJid;
        
        // Strip device ID (e.g. 628123:12@s.whatsapp.net -> 628123@s.whatsapp.net)
        const participantJid = participant.includes(':')
          ? participant.substring(0, participant.indexOf(':')) + participant.substring(participant.indexOf('@'))
          : participant;

        messageStore.set(`${remoteJid}:${msgId}`, msg.message);
        messageStore.set(`${participantJid}:${msgId}`, msg.message);
        messageStore.set(msgId, msg.message);
        
        // Keep store bounded — remove oldest if over 1500 entries
        if (messageStore.size > 1500) {
          const keysToDelete = Array.from(messageStore.keys()).slice(0, 300);
          for (const k of keysToDelete) {
            messageStore.delete(k);
          }
        }
      }
    }

    // ── DEBUG: always log to see what's coming in ──────────────────
    const hasStatusBroadcast = m.messages && m.messages.some(msg => msg.key && msg.key.remoteJid === 'status@broadcast');
    if (hasStatusBroadcast) {
      console.log('📡 [STORY DEBUG] status@broadcast message received!');
      console.log('📡 [STORY DEBUG] RAW:', JSON.stringify(m, null, 2));
    } else {
      // Log non-story upserts briefly (not full dump)
      console.log(`📩 [messages.upsert] type=${m.type} count=${m.messages?.length}`);
    }
    // ──────────────────────────────────────────────────────────────

    // Accept both 'notify' (new msg) and 'append' (history-synced status)
    if (m.type !== 'notify' && m.type !== 'append') return;

    for (const msg of m.messages) {
      if (msg.key.remoteJid !== 'status@broadcast') continue;

      // participant field holds the real sender JID for status@broadcast
      // For self-stories it is absent — skip those
      let rawParticipant = msg.key.participant || msg.participant;
      if (!rawParticipant) continue;
      
      // Strip device ID (e.g. 628123:12@s.whatsapp.net -> 628123@s.whatsapp.net)
      const participantJid = rawParticipant.includes(':') 
        ? rawParticipant.substring(0, rawParticipant.indexOf(':')) + rawParticipant.substring(rawParticipant.indexOf('@'))
        : rawParticipant;

      console.log(`📡 [STORY DEBUG] participant=${participantJid} (raw=${rawParticipant}) fromMe=${msg.key.fromMe}`);

      // Find normalized JID (LID or phone JID)
      let normalizedJid = participantJid;
      let contactName = null;

      // 1. Check if participantJid is mapped to an LID in phoneMapping
      for (const [lid, phoneJid] of Object.entries(state.phoneMapping)) {
        if (phoneJid === participantJid) {
          normalizedJid = lid;
          break;
        }
      }

      // 2. Try to get display name from state.userNames or allContacts
      if (state.userNames[normalizedJid]) {
        contactName = state.userNames[normalizedJid];
      } else {
        const contactInfo = allContacts[normalizedJid] || allContacts[participantJid] || {};
        contactName = contactInfo.name || contactInfo.notify || contactInfo.verifiedName || null;
      }

      // 3. Determine if we should track this story.
      // We track if:
      // - The contact is explicitly tracked in presence list (state.userStatus)
      const isExplicitlyTracked = (state.userStatus[normalizedJid] !== undefined) || (state.userStatus[participantJid] !== undefined);

      if (!isExplicitlyTracked) {
        console.log(`📡 [STORY DEBUG] participant ${participantJid} is not explicitly tracked — skip`);
        continue;
      }

      console.log(`📡 [STORY DEBUG] ✅ Matched contact: ${normalizedJid} (${contactName || 'No Name'}), explicitlyTracked=${isExplicitlyTracked}`);

      const msgId = msg.key.id;
      console.log(`📡 [STORY DEBUG] raw messageTimestamp=${msg.messageTimestamp} type=${typeof msg.messageTimestamp}`);
      if (typeof msg.messageTimestamp === 'object' && msg.messageTimestamp !== null) {
        console.log(`📡 [STORY DEBUG] messageTimestamp is object, .low=${msg.messageTimestamp.low}, .high=${msg.messageTimestamp.high}, .unsigned=${msg.messageTimestamp.unsigned}`);
      }
      const timestamp = (msg.messageTimestamp
        ? (typeof msg.messageTimestamp === 'object' ? Number(msg.messageTimestamp.low || msg.messageTimestamp) : msg.messageTimestamp)
        : Math.floor(Date.now() / 1000)) * 1000;
      console.log(`📡 [STORY DEBUG] computed timestamp=${timestamp} (Date: ${new Date(timestamp).toISOString()})`);

      let messageContent = msg.message;
      if (!messageContent) {
        console.log('📡 [STORY DEBUG] msg.message is empty — skip');
        continue;
      }

      // Recursively unwrap all known wrapper formats
      messageContent = unwrapMessage(messageContent);
      if (!messageContent) {
        console.log('📡 [STORY DEBUG] msg.message is empty after unwrap — skip');
        continue;
      }

      const contentKeys = Object.keys(messageContent);
      console.log(`📡 [STORY DEBUG] contentKeys after unwrap: ${contentKeys.join(', ')}`);

      // Try to find the real content — imageMessage, videoMessage, extendedTextMessage, or plain conversation
      let contentKey = contentKeys.find(k => ['imageMessage', 'videoMessage', 'extendedTextMessage', 'conversation'].includes(k));

      if (!contentKey) {
        console.log(`📡 [STORY DEBUG] No usable content key found in: ${contentKeys.join(', ')}`);
        continue;
      }

      try {
        let type = 'unknown';
        let caption = '';
        let mediaUrl = null;
        let textOptions = null;
        let buffer = null;

        if (contentKey === 'imageMessage' || contentKey === 'videoMessage') {
          type = contentKey === 'imageMessage' ? 'image' : 'video';
          const mediaObj = messageContent[contentKey];
          caption = mediaObj.caption || '';

          const ext = type === 'image' ? 'jpg' : 'mp4';
          const jidFolder = normalizedJid.replace(/[^a-zA-Z0-9]/g, '_');
          const saveDir = path.join(__dirname, '..', '..', 'storage', 'statuses', jidFolder);
          if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, { recursive: true });

          const fileName = `${timestamp}_${msgId}.${ext}`;
          const savePath = path.join(saveDir, fileName);

          if (!fs.existsSync(savePath)) {
            // Retry logic: up to 2 attempts for media download (handles expired links / network timeouts)
            const MAX_RETRIES = 2;
            for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
              try {
                buffer = await downloadMediaMessage(msg, 'buffer', {}, {
                  logger: pino({ level: 'silent' }),
                  reuploadRequest: sock.updateMediaMessage, // important: retry if media link expired
                });
                break; // success — exit retry loop
              } catch (dlErr) {
                console.warn(`⚠️ Download attempt ${attempt}/${MAX_RETRIES} gagal untuk ${type} story: ${dlErr.message}`);
                if (attempt === MAX_RETRIES) throw dlErr; // re-throw on final attempt
                await new Promise(r => setTimeout(r, 2000)); // wait 2s before retry
              }
            }
            fs.writeFileSync(savePath, buffer);
          }
          mediaUrl = `/storage/statuses/${jidFolder}/${fileName}`;

        } else if (contentKey === 'extendedTextMessage') {
          type = 'text';
          const textMsg = messageContent[contentKey];
          caption = textMsg.text || '';
          let bgHex = '#000000';
          if (textMsg.backgroundArgb) {
            bgHex = '#' + (textMsg.backgroundArgb >>> 0).toString(16).padStart(8, '0').slice(2);
          }
          textOptions = { backgroundColor: bgHex, font: textMsg.font || 0 };

        } else if (contentKey === 'conversation') {
          // Plain text story without styling (no background color / font)
          type = 'text';
          caption = messageContent.conversation || '';
          textOptions = null; // null signals plain text without background styling
        }

        if (type !== 'unknown') {
          if (!state.userStatuses[normalizedJid]) state.userStatuses[normalizedJid] = [];
          const exists = state.userStatuses[normalizedJid].find(s => s.id === msgId);
          if (!exists) {
            // Resolve best display name: state names > contactName from allContacts > JID
            const resolvedName = state.userNames[normalizedJid] || contactName || normalizedJid;
            // Save the resolved name to userNames so it persists
            if (!state.userNames[normalizedJid] && contactName) {
              state.userNames[normalizedJid] = contactName;
            }
            state.userStatuses[normalizedJid].push({
              id: msgId, timestamp, type, mediaUrl, caption, textOptions,
              contactName: resolvedName,  // store at save-time for guaranteed name
            });
            saveState();
            // Detailed log with file size for media types
            const sizeInfo = buffer ? ` — ${(buffer.length / 1024).toFixed(1)} KB` : '';
            console.log(`📖 Story baru disimpan dari ${resolvedName} (${normalizedJid}): ${type}${sizeInfo}`);
            console.log(`📖 [VERIFY] state.userStatuses["${normalizedJid}"] sekarang punya ${state.userStatuses[normalizedJid].length} story`);
          } else {
            console.log(`📡 [STORY DEBUG] Duplicate story ${msgId} — skip`);
          }
        }
      } catch (err) {
        // Specific handling for encryption/decryption failures
        if (err.message?.includes('Bad MAC') || err.message?.includes('decrypt')) {
          console.error(`🔐 Story dari ${participantJid} GAGAL didekripsi (sesi enkripsi bermasalah) — minta kontak kirim chat biasa dulu untuk re-sync sesi`);
        } else {
          console.error(`❌ Failed to save story from ${participantJid}:`, err.message);
        }
      }
    }
  });

  // Also listen on 'status.update' if it exists in this Baileys version
  if (typeof sock.ev.on === 'function') {
    try {
      sock.ev.on('status.update', (update) => {
    if (sock !== currentSock) return;
        console.log('📡 [STATUS.UPDATE]', JSON.stringify(update, null, 2));
      });
    } catch(_) { /* event may not exist */ }
  }
}


async function logoutWhatsApp() {
  isLoggingOut = true;
  let success = true;
  let errorMsg = null;

  try {
    if (sock) {
      console.log('🔄 Memulai proses logout dari server WhatsApp...');
      await sock.logout();
      await new Promise(r => setTimeout(r, 1000));
      console.log('✅ Berhasil logout dari server WhatsApp, device akan hilang dari Perangkat Tertaut di HP');
    }
  } catch (err) {
    success = false;
    errorMsg = err.message;
    console.error('⚠️ sock.logout() GAGAL:', err.message);
    console.error('⚠️ Device KEMUNGKINAN TIDAK ter-unlink dari HP karena request logout ke server gagal. Folder lokal tetap akan dihapus untuk reset aplikasi, tapi user perlu unlink manual dari HP jika device masih muncul.');
  } finally {
    if (fs.existsSync(AUTH_DIR)) {
      try {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        console.log('🗑️ Folder auth_info lokal berhasil dihapus.');
      } catch(e) {
        console.error('⚠️ Gagal menghapus folder auth_info lokal:', e.message);
      }
    }
    setTimeout(() => {
      isLoggingOut = false;
      console.log('🔁 setupWhatsApp() dipanggil ulang setelah logout');
      if (globalWss) setupWhatsApp(globalWss);
    }, 3000);
  }

  return { success, error: errorMsg };
}

module.exports = {
  setupWhatsApp,
  getSocket,
  getQRDataURL,
  getConnectionStatus,
  getAllContacts,
  resolveContactLid,
  jidToLid,
  getOrFetchProfilePic,
  logoutWhatsApp,
};
