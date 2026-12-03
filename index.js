const admin = require('firebase-admin');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const ImageKit = require('imagekit');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
// Keep these as static imports so Vercel's function tracer includes the
// LiveKit SDK packages in the deployed serverless bundle.
const { AccessToken, WebhookReceiver } = require('livekit-server-sdk');
const { TrackSource } = require('@livekit/protocol');
require('dotenv').config();

// ==========================================
// 🚀 QUANTUM LEAP: Enable HTTP Keep-Alive for Firebase
// This keeps the connection open with Google servers, making FCM requests up to 50% faster.
// ==========================================
process.env.FIREBASE_HTTP_KEEPALIVE = 'true';

let imagekit = null;
if (
  process.env.IMAGEKIT_PUBLIC_KEY &&
  process.env.IMAGEKIT_PRIVATE_KEY &&
  process.env.IMAGEKIT_URL_ENDPOINT
) {
  try {
    imagekit = new ImageKit({
      publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
      privateKey: process.env.IMAGEKIT_PRIVATE_KEY,
      urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT
    });
    console.log('✅ ImageKit initialized.');
  } catch (e) {
    console.error('❌ ImageKit init failed:', e.message);
  }
} else {
  console.warn('⚠️ ImageKit environment variables not configured.');
}
const app = express();
app.use(cors());
app.use('/api/livekit/webhook', express.raw({ type: 'application/webhook+json', limit: '1mb' }), (req, res, next) => {
  if (Buffer.isBuffer(req.body)) {
    req.rawBody = req.body.toString('utf8');
    try {
      req.body = JSON.parse(req.rawBody);
    } catch {
      return res.status(400).json({ error: 'Invalid webhook JSON' });
    }
  }
  next();
});
// Base64 profile photos use this JSON route too, so preserve its 10 MB payload
// ceiling while bounding the in-memory IP limiter separately below.
app.use(express.json({
  limit: '10mb',
  verify(req, res, buffer) {
    if (req.originalUrl?.split('?')[0] === '/api/livekit/webhook') {
      req.rawBody = buffer.toString('utf8');
    }
  },
}));

// ==========================================
// 🛡️ SECURITY HEADERS (HELMET-LITE)
// ==========================================
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// ==========================================
// 🚦 ADVANCED RATE LIMITER (MEMORY-BASED)
// ==========================================
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const MAX_REQUESTS = 150; // max requests per minute
const MAX_RATE_LIMIT_KEYS = 20000;

function getClientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return String(forwarded || req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

app.use((req, res, next) => {
  // Allow root health/warm checks unconditionally
  if (req.path === '/' || req.path === '/api' || req.path === '/api/warm' || req.path === '/api/health' || req.path === '/api/livekit/webhook') {
    return next();
  }

  // Bound the key length and map size so spoofed headers cannot grow memory forever.
  const ip = getClientIp(req);
  const now = Date.now();

  if (!rateLimitMap.has(ip)) {
    if (rateLimitMap.size >= MAX_RATE_LIMIT_KEYS) {
      const oldestKey = rateLimitMap.keys().next().value;
      if (oldestKey !== undefined) rateLimitMap.delete(oldestKey);
    }
    rateLimitMap.set(ip, { count: 1, startTime: now });
  } else {
    const data = rateLimitMap.get(ip);
    if (now - data.startTime > RATE_LIMIT_WINDOW) {
      data.count = 1;
      data.startTime = now;
    } else {
      data.count++;
      if (data.count > MAX_REQUESTS) {
        return res.status(429).json({ error: 'Too many requests, slow down.' });
      }
    }
  }
  next();
});

// Clean up expired IPs from rateLimitMap every 5 minutes
const rateLimitCleanup = setInterval(() => {
  const now = Date.now();
  for (const [ip, data] of rateLimitMap.entries()) {
    if (now - data.startTime > RATE_LIMIT_WINDOW) {
      rateLimitMap.delete(ip);
    }
  }
}, 5 * 60 * 1000);
// Housekeeping must not keep serverless runtimes alive after the response ends.
rateLimitCleanup.unref?.();

// ==========================================
// 🛡️ ASYNC HANDLER (Try-Catch Wrapper)
// ==========================================
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

const ACCOUNT_DELETE_PAGE_SIZE = 300;

async function forEachFirestoreQueryPage(queryFactory, visitPage) {
  let cursor = null;
  let total = 0;
  while (true) {
    let pageQuery = queryFactory();
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const snapshot = await pageQuery.limit(ACCOUNT_DELETE_PAGE_SIZE).get();
    if (snapshot.empty) break;
    await visitPage(snapshot.docs);
    total += snapshot.size;
    cursor = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < ACCOUNT_DELETE_PAGE_SIZE) break;
  }
  return total;
}

async function mutateFirestoreQueryPages(queryFactory, mutateDocument) {
  return forEachFirestoreQueryPage(queryFactory, async (documents) => {
    const writer = db.bulkWriter();
    documents.forEach((document) => mutateDocument(writer, document));
    await writer.close();
  });
}

const storage = multer.memoryStorage();
const upload = multer({ 
  storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10 MB limit to prevent memory issues
});

// Initialize Firebase Admin
let notificationReplySigningSecret = '';
try {
  let serviceAccount = null;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON) {
    serviceAccount = JSON.parse(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON);
  } else {
    const credPath = process.env.FIREBASE_ADMIN_CREDENTIALS_PATH
      ? path.resolve(process.env.FIREBASE_ADMIN_CREDENTIALS_PATH)
      : path.join(__dirname, 'app-loction-5-firebase-adminsdk-fbsvc-d43e43975e.json');
    if (fs.existsSync(credPath)) {
      serviceAccount = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    }
  }
  if (serviceAccount) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    notificationReplySigningSecret = process.env.NOTIFICATION_REPLY_SIGNING_SECRET
      || serviceAccount.private_key
      || '';
    console.log('✅ Firebase Admin SDK initialized.');
  } else {
    console.error('❌ Firebase Admin credentials not configured. Set GOOGLE_APPLICATION_CREDENTIALS_JSON.');
  }
} catch (e) {
  console.error('❌ Firebase init failed:', e.message);
}

const db = admin.apps.length ? admin.firestore() : null;

function getLiveKitEventMillis(value, multiplier = 1000) {
  const timestamp = Number(value || 0);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp * multiplier : 0;
}

function getFirestoreMillis(value) {
  if (value?.toMillis) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return Number(value || 0);
}

function getGroupCallEventInfo(event) {
  const room = event?.room;
  const roomName = String(room?.name || '');
  const roomSid = String(room?.sid || '');
  if (!roomName.startsWith('group-') || !/^[A-Za-z0-9_-]{1,128}$/.test(roomSid)) return null;
  const groupId = roomName.slice('group-'.length);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(groupId)) return null;
  const startedAt = getLiveKitEventMillis(room.creationTimeMs, 1)
    || getLiveKitEventMillis(room.creationTime)
    || getLiveKitEventMillis(event.createdAt)
    || Date.now();
  const eventAt = getLiveKitEventMillis(event.createdAt) || Date.now();
  return { groupId, roomSid, room, startedAt, eventAt };
}

async function updateGroupCallPreviewIfCurrent(matchId, messageId, fields) {
  const previewRef = db.collection('LastMessages').doc(matchId);
  await db.runTransaction(async (transaction) => {
    const preview = await transaction.get(previewRef);
    if (!preview.exists || preview.data()?.previewMessageId !== messageId) return;
    transaction.set(previewRef, fields, { merge: true });
  });
}

async function writeLiveKitGroupCallJoin(event, info) {
  const { groupId, roomSid, room, startedAt } = info;
  const messageId = `group-call-${roomSid}`;
  const messageRef = db.collection('Messages').doc(messageId);
  const participant = event.participant || {};
  const matchId = `group_${groupId}`;
  let message;
  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(messageRef);
    const previous = existing.exists ? existing.data() || {} : {};
    const senderId = previous.senderId || String(participant.identity || '');
    const senderName = previous.senderName && previous.senderName !== 'عضو'
      ? previous.senderName
      : String(participant.name || 'عضو').slice(0, 80);
    const createdAt = previous.createdAt || admin.firestore.Timestamp.fromMillis(startedAt);
    message = {
      ...previous,
      matchId,
      senderId,
      senderName,
      type: 'group_call',
      groupId,
      callRoomSid: roomSid,
      callStatus: previous.callStatus === 'ended' ? 'ended' : 'active',
      callStartedAt: previous.callStartedAt || admin.firestore.Timestamp.fromMillis(startedAt),
      callParticipantCount: Math.max(Number(previous.callParticipantCount) || 0, Number(room.numParticipants) || 1),
      text: previous.callStatus === 'ended' ? 'انتهت الغرفة' : (
        previous.text && previous.text !== 'عضو بدأ مكالمة جماعية' ? previous.text : `${senderName} بدأ مكالمة جماعية`
      ),
      createdAt,
      readBy: Array.isArray(previous.readBy) ? previous.readBy : (senderId ? [senderId] : []),
    };
    transaction.set(messageRef, message, { merge: true });
  });

  const previewRef = db.collection('LastMessages').doc(matchId);
  const messageMillis = getFirestoreMillis(message.createdAt);
  await db.runTransaction(async (transaction) => {
    const preview = await transaction.get(previewRef);
    if (preview.exists) {
      const current = preview.data() || {};
      if (current.previewMessageId !== messageId && getFirestoreMillis(current.createdAt) > messageMillis) return;
    }
    transaction.set(previewRef, { ...message, previewMessageId: messageId }, { merge: false });
  });
}

async function finishLiveKitGroupCall(event, info) {
  const { groupId, roomSid, room, startedAt, eventAt } = info;
  const messageId = `group-call-${roomSid}`;
  const messageRef = db.collection('Messages').doc(messageId);
  const matchId = `group_${groupId}`;
  const participant = event.participant || {};
  let endedMessage;
  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(messageRef);
    const previous = existing.exists ? existing.data() || {} : {};
    const participantCount = Math.max(Number(previous.callParticipantCount) || 0, Number(room.numParticipants) || 0);
    const callStartedAtMs = getFirestoreMillis(previous.callStartedAt) || startedAt;
    const callEndedAtMs = getFirestoreMillis(previous.callEndedAt) || eventAt;
    const senderId = previous.senderId || String(participant.identity || '');
    const senderName = previous.senderName || String(participant.name || 'مكالمة جماعية').slice(0, 80);
    endedMessage = {
      ...previous,
      matchId,
      senderId,
      senderName,
      type: 'group_call',
      callMediaType: previous.callMediaType || 'audio',
      groupId,
      callRoomSid: roomSid,
      callStatus: 'ended',
      callStartedAt: admin.firestore.Timestamp.fromMillis(callStartedAtMs),
      callEndedAt: admin.firestore.Timestamp.fromMillis(callEndedAtMs),
      callDurationSeconds: Math.max(0, Math.floor((callEndedAtMs - callStartedAtMs) / 1000)),
      callParticipantCount: participantCount,
      text: 'انتهت الغرفة',
      createdAt: previous.createdAt || admin.firestore.Timestamp.fromMillis(callStartedAtMs),
      readBy: Array.isArray(previous.readBy) ? previous.readBy : (senderId ? [senderId] : []),
    };
    transaction.set(messageRef, endedMessage, { merge: true });
  });
  await updateGroupCallPreviewIfCurrent(matchId, messageId, endedMessage);
}

// ==========================================
// 🔐 AUTHENTICATION & AUTHORIZATION HELPERS
// ==========================================
async function verifyFirebaseToken(req, res) {
  if (!admin.apps.length) {
    res.status(503).json({ error: 'Authentication service is unavailable' });
    return null;
  }
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!bearer) {
    res.status(401).json({ error: 'Firebase authentication required' });
    return null;
  }
  try {
    return await admin.auth().verifyIdToken(bearer[1]);
  } catch {
    res.status(401).json({ error: 'Invalid or expired Firebase token' });
    return null;
  }
}

async function isUidAdmin(identity) {
  if (!identity || !db) return false;
  // Keep the server-side check aligned with the legacy admin account used by
  // the client and Firestore rules. All other users still require an admin
  // document or the explicit ADMIN_EMAIL deployment setting.
  if (String(identity.email || '').trim().toLowerCase() === '01022763613@inshashta.app') return true;
  const [userDoc, adminDoc] = await Promise.all([
    db.collection('Users').doc(identity.uid).get(),
    db.collection('Admins').doc(identity.uid).get(),
  ]);
  if (adminDoc.exists && adminDoc.data()?.active !== false) return true;
  if (userDoc.exists && userDoc.data()?.admin === true) return true;
  const envAdminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (envAdminEmail && String(identity.email || '').toLowerCase() === envAdminEmail) return true;
  return false;
}

async function verifyAdminCaller(req, res) {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return null;
  if (!db) {
    res.status(503).json({ error: 'Database unavailable' });
    return null;
  }
  try {
    const allowed = await isUidAdmin(identity);
    if (!allowed) {
      res.status(403).json({ error: 'Unauthorized - Admin access required' });
      return null;
    }
    return identity;
  } catch (err) {
    console.error('[Admin Auth Error]', err.message);
    res.status(500).json({ error: 'Failed to verify admin permissions' });
    return null;
  }
}

async function isUserChatParticipant(uid, matchId) {
  if (!uid || typeof matchId !== 'string' || !matchId) return false;
  if (matchId.startsWith('dm_')) {
    const parts = matchId.slice(3).split('_').filter(Boolean);
    return parts.length === 2 && parts.includes(uid);
  }
  if (matchId.startsWith('group_')) {
    const groupData = await getCachedDoc('Groups', matchId.slice(6));
    return Array.isArray(groupData?.members) && groupData.members.includes(uid);
  }
  const matchData = await getCachedDoc('Matches', matchId);
  return (Array.isArray(matchData?.players) && matchData.players.includes(uid)) || matchData?.leaderId === uid;
}

async function isUserChatModerator(uid, matchId, identity = null) {
  if (await isUidAdmin(identity || { uid })) return true;
  if (typeof matchId !== 'string' || !matchId) return false;
  if (matchId.startsWith('group_')) {
    const groupData = await getCachedDoc('Groups', matchId.slice(6));
    return groupData?.createdBy === uid;
  }
  if (!matchId.startsWith('dm_')) {
    const matchData = await getCachedDoc('Matches', matchId);
    return matchData?.leaderId === uid;
  }
  return false;
}

// ==========================================
// 🔑 RECOVERY PIN CRYPTO HELPERS (scryptSync)
// ==========================================
function hashRecoveryPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyRecoveryPin(pin, salt, expectedHashHex) {
  if (typeof pin !== 'string' || typeof salt !== 'string' || typeof expectedHashHex !== 'string') return false;
  try {
    const derived = crypto.scryptSync(pin, salt, 64);
    const expected = Buffer.from(expectedHashHex, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function normalizeDeviceIdValue(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function createNotificationReplyToken(userId, matchId) {
  if (!notificationReplySigningSecret) return '';
  const payload = Buffer.from(JSON.stringify({
    uid: userId,
    matchId,
    exp: Date.now() + 24 * 60 * 60 * 1000,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', notificationReplySigningSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyNotificationReplyToken(token, matchId) {
  if (typeof token !== 'string' || token.length > 2048 || !notificationReplySigningSecret) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', notificationReplySigningSecret).update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof claims.uid !== 'string' || !claims.uid || claims.matchId !== matchId
      || !Number.isFinite(claims.exp) || claims.exp < Date.now()) return null;
    return claims;
  } catch {
    return null;
  }
}

function createMessageDeliveryToken(userId, messageId) {
  if (!notificationReplySigningSecret || typeof messageId !== 'string' || !messageId) return '';
  const payload = Buffer.from(JSON.stringify({
    uid: userId,
    messageId,
    exp: Date.now() + 24 * 60 * 60 * 1000,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', notificationReplySigningSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyMessageDeliveryToken(token, messageId) {
  if (typeof token !== 'string' || token.length > 2048 || !notificationReplySigningSecret) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', notificationReplySigningSecret).update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof claims.uid !== 'string' || !claims.uid || claims.messageId !== messageId
      || !Number.isFinite(claims.exp) || claims.exp < Date.now()) return null;
    return claims;
  } catch {
    return null;
  }
}

function createCallNotificationActionToken(userId, callId, action, ttlMs) {
  if (!notificationReplySigningSecret || !userId || !callId || !['alert', 'decline', 'end'].includes(action)) return '';
  const payload = Buffer.from(JSON.stringify({
    scope: 'call_notification_action',
    uid: userId,
    callId,
    action,
    exp: Date.now() + ttlMs,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', notificationReplySigningSecret)
    .update('call-notification-action:').update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyCallNotificationActionToken(token, callId, action) {
  if (typeof token !== 'string' || token.length > 2048 || !notificationReplySigningSecret) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', notificationReplySigningSecret)
    .update('call-notification-action:').update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.scope !== 'call_notification_action' || typeof claims.uid !== 'string' || !claims.uid
      || claims.callId !== callId || claims.action !== action
      || !Number.isFinite(claims.exp) || claims.exp < Date.now()) return null;
    return claims;
  } catch {
    return null;
  }
}

// ==========================================
// SMART IN-MEMORY CACHE (LRU) FOR RAPID MESSAGING
// Automatically clears after 15 seconds. Drops DB reads to ~0 during fast texting.
// ==========================================
const CacheStore = new Map();
// Short cache window keeps active chats warm without retaining stale FCM tokens too long.
const CACHE_TTL = 15000;
const MAX_CACHE_ENTRIES = 5000;

function getCachedValue(key, now = Date.now()) {
  const entry = CacheStore.get(key);
  if (!entry) return undefined;
  if (now - entry.time >= CACHE_TTL) {
    CacheStore.delete(key);
    return undefined;
  }
  // Keep frequently used entries at the end of the Map, making eviction LRU.
  CacheStore.delete(key);
  CacheStore.set(key, entry);
  return entry.data;
}

function setCachedValue(key, data, now = Date.now()) {
  CacheStore.delete(key);
  CacheStore.set(key, { data, time: now });
  while (CacheStore.size > MAX_CACHE_ENTRIES) {
    const oldestKey = CacheStore.keys().next().value;
    if (oldestKey === undefined) break;
    CacheStore.delete(oldestKey);
  }
}

// Garbage collection to clean up expired cache items and prevent memory leaks
const cacheCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, value] of CacheStore.entries()) {
    if (now - value.time > CACHE_TTL) {
      CacheStore.delete(key);
    }
  }
}, 60000); // Run every 60 seconds
cacheCleanup.unref?.();

async function getCachedUser(uid) {
  if (!uid) return null;
  const key = `User_${uid}`;
  const now = Date.now();
  const cached = getCachedValue(key, now);
  if (cached !== undefined) return cached;
  
  if (db) {
    const doc = await db.collection('Users').doc(uid).get();
    if (doc.exists) {
      setCachedValue(key, doc.data(), now);
      return doc.data();
    }
  }
  return null;
}

// Fetch multiple users smartly using Cache + diff fallback
async function getCachedUsersBatch(userIds) {
  const result = {};
  const missingIds = [];
  const now = Date.now();
  
  userIds.forEach(id => {
    const key = `User_${id}`;
    const cached = getCachedValue(key, now);
    if (cached !== undefined) {
      result[id] = cached;
    } else {
      missingIds.push(id);
    }
  });

  if (missingIds.length > 0 && db) {
    // Process missing ones in chunks of 100 for db.getAll limit
    for (let i = 0; i < missingIds.length; i += 100) {
      const chunk = missingIds.slice(i, i + 100);
      const refs = chunk.map(id => db.collection('Users').doc(id));
      const docs = await db.getAll(...refs);
      docs.forEach(doc => {
        if (doc.exists) {
          result[doc.id] = doc.data();
          setCachedValue(`User_${doc.id}`, doc.data(), now);
        }
      });
    }
  }
  return result;
}

async function getCachedDoc(collection, docId) {
  const key = `${collection}_${docId}`;
  const now = Date.now();
  const cached = getCachedValue(key, now);
  if (cached !== undefined) return cached;
  
  if (db) {
    const doc = await db.collection(collection).doc(docId).get();
    if (doc.exists) {
      setCachedValue(key, doc.data(), now);
      return doc.data();
    }
  }
  return null;
}

// ==========================================
// HELPER: Save notification to Firestore
// ==========================================
async function saveNotification({ userId, title, body, type, targetId, senderName, senderAvatar }) {
  if (!db) return null;
  try {
    const notifRef = await db.collection('Notifications').add({
      userId: userId || 'all',
      title,
      body,
      type: type || 'general',
      targetId: targetId || '',
      senderName: senderName || '',
      senderAvatar: senderAvatar || '',
      read: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
    console.log(`📝 Notification saved: ${notifRef.id} for user ${userId || 'all'}`);
    return notifRef.id;
  } catch (err) {
    console.error('❌ Failed to save notification:', err.message);
    return null;
  }
}

// ==========================================
// HELPER: Send FCM and save notifications (MASSIVE PERFORMANCE OVERHAUL)
// Fully Non-Blocking: Both FCM and Firestore saving happen asynchronously.
// ==========================================
async function sendFCMAndSave({ tokens, userIds, title, body, data, type, targetId, senderName, senderAvatar, saveToInbox = true }) {
  const uniqueTokens = [...new Set(tokens || [])];
  const uniqueUserIds = [...new Set(userIds || [])];
  const isAccountScopedMessage = ['dm_message', 'group_message', 'chat_message', 'delete_message'].includes(type);
  const replyRecipients = isAccountScopedMessage
    ? (tokens || []).map((token, index) => ({ token, userId: userIds?.[index] || '' })).filter(({ token, userId }) => Boolean(token && userId))
    : [];
  const deliveryTargets = isAccountScopedMessage
    ? replyRecipients
    : uniqueTokens.map((token) => ({ token, userId: '' }));

  if (deliveryTargets.length === 0) {
    console.log('⚠️ No tokens to send to');
    return { sent: 0, failed: 0, saved: 0, timedOut: false, errors: [] };
  }

  const fcmPromise = (async () => {
    const CHUNK_SIZE = 500;
    const chunks = [];
    for (let i = 0; i < deliveryTargets.length; i += CHUNK_SIZE) chunks.push(deliveryTargets.slice(i, i + CHUNK_SIZE));
    const invalidUserIds = new Set();
    const errors = [];
    let totalSent = 0;
    let totalFailed = 0;
    const sends = chunks.map(async (recipientChunk, chunkIndex) => {
      const threadId = targetId || 'inshashta_general';
      const isIncomingCall = type === 'INCOMING_CALL';
      const rawData = {
        ...(data || {}), title: title || '', body: body || '', senderName: senderName || '',
        senderAvatar: senderAvatar || '', type: type || 'general', targetId: targetId || '',
        timestamp: Date.now().toString(), channelId: isIncomingCall ? 'in_shashta_calls_v4' : 'in_shashta_messages_v2',
      };
      const stringifiedData = Object.fromEntries(Object.entries(rawData)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => [key, String(value)]));
      const payload = {
        android: {
          priority: 'high',
          ttl: isIncomingCall ? 45_000 : 86_400_000,
          ...(isIncomingCall ? { collapseKey: 'in_shashta_incoming_call' } : {}),
        },
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-collapse-id': (isIncomingCall ? 'inshashta-incoming-call' : threadId).slice(0, 64),
            ...(isIncomingCall ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + 45) } : {}),
          },
          payload: { aps: { contentAvailable: true, sound: 'default', 'thread-id': threadId, alert: { title, body } } },
        },
      };
      const scopedMessages = isAccountScopedMessage
        ? recipientChunk.map(({ token, userId }) => ({
            ...payload,
            token,
            data: {
              ...stringifiedData,
              recipientUserId: userId,
              ...(typeof data?.messageId === 'string' ? { deliveryReceiptToken: createMessageDeliveryToken(userId, data.messageId) } : {}),
              ...(type === 'delete_message' ? {} : {
                replyToken: createNotificationReplyToken(userId, String(targetId || data?.matchId || '')),
              }),
            },
          }))
        : null;
      // A direct chat normally has one recipient. Use the single-token FCM
      // endpoint there instead of the sendEach batch path.
      if (scopedMessages?.length === 1) {
        try {
          await admin.messaging().send(scopedMessages[0]);
          totalSent += 1;
        } catch (error) {
          totalFailed += 1;
          const code = error?.code || 'messaging/request-failed';
          if (!errors.includes(code) && errors.length < 8) errors.push(code);
          if (code === 'messaging/invalid-registration-token' || code === 'messaging/registration-token-not-registered') {
            const uid = recipientChunk[0]?.userId;
            if (uid) invalidUserIds.add(uid);
          }
        }
        return;
      }
      const response = isAccountScopedMessage
        ? await admin.messaging().sendEach(scopedMessages)
        : await admin.messaging().sendEachForMulticast({ ...payload, data: stringifiedData, tokens: recipientChunk.map(({ token }) => token) });
      totalSent += response.successCount;
      totalFailed += response.failureCount;
      response.responses.forEach((item, idx) => {
        if (item.success) return;
        const code = item.error?.code || 'messaging/unknown-error';
        if (!errors.includes(code) && errors.length < 8) errors.push(code);
        if (code === 'messaging/invalid-registration-token' || code === 'messaging/registration-token-not-registered') {
          const userId = isAccountScopedMessage
            ? recipientChunk[idx]?.userId
            : uniqueUserIds[chunkIndex * CHUNK_SIZE + idx];
          if (userId) invalidUserIds.add(userId);
        }
      });
    });
    const results = await Promise.allSettled(sends);
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        totalFailed += chunks[index].length;
        const code = result.reason?.code || 'messaging/request-failed';
        if (!errors.includes(code) && errors.length < 8) errors.push(code);
      }
    });
    if (invalidUserIds.size && db) {
      for (const uid of invalidUserIds) {
        try { await db.collection('Users').doc(uid).update({ fcmToken: admin.firestore.FieldValue.delete() }); }
        catch (error) { console.warn('[FCM] Could not remove invalid token for user:', uid, error.code || error.message); }
      }
    }
    console.log(`[FCM] ${type || 'general'} delivered ${totalSent}/${deliveryTargets.length}; failed=${totalFailed}`);
    return { sent: totalSent, failed: totalFailed, errors };
  })().catch((error) => {
    console.error('[FCM] Sending failed:', error.code || error.message);
    return { sent: 0, failed: deliveryTargets.length, errors: [error.code || 'messaging/request-failed'] };
  });

  const dbPromise = (async () => {
    // Call signaling is already stored in WebRTCCalls. Duplicating every ring
    // into Notifications caused stale call entries and extra Firestore writes.
    if (!saveToInbox) return { saved: 0, error: null };
    if (!db || uniqueUserIds.length === 0) return { saved: 0, error: db ? null : 'firestore-unavailable' };
    let saved = 0;
    try {
      for (let i = 0; i < uniqueUserIds.length; i += 400) {
        const batchIds = uniqueUserIds.slice(i, i + 400);
        const batch = db.batch();
        batchIds.forEach(uid => batch.set(db.collection('Notifications').doc(), {
          userId: uid, title, body, type: type || 'general', targetId: targetId || '',
          senderName: senderName || '', senderAvatar: senderAvatar || '', read: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }));
        await batch.commit();
        saved += batchIds.length;
      }
      return { saved, error: null };
    } catch (error) {
      console.error('[Notification DB] Save failed:', error.code || error.message);
      return { saved, error: error.code || 'firestore-write-failed' };
    }
  })();

  let timeoutId;
  const tasks = Promise.all([fcmPromise, dbPromise]);
  const result = await Promise.race([
    tasks,
    new Promise((resolve) => { timeoutId = setTimeout(() => resolve(null), 8_000); }),
  ]);
  if (timeoutId) clearTimeout(timeoutId);
  if (!result) return { sent: 0, failed: uniqueTokens.length, saved: 0, timedOut: true, errors: ['delivery-timeout'] };
  return { ...result[0], ...result[1], timedOut: false };
}

// ==========================================
// API ROUTES
// ==========================================

// Health check + warm-up endpoint (prevents Vercel cold start)
app.get('/', (req, res) => res.json({ service: 'Chat On API', ok: true, version: '9.5.0', ts: Date.now() }));
app.get('/api', (req, res) => res.json({ service: 'Chat On API', ok: true, version: '9.5.0', ts: Date.now() }));

// Dedicated warm-up endpoint (called on app launch to prevent cold start delay)
app.get('/api/warm', (req, res) => {
  res.json({ warm: true, ts: Date.now() });
});

// ==========================================
// Cloudinary Authentication Endpoint (Signed Uploads)
// ==========================================
app.get('/api/cloudinary-sign', async (req, res) => {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;
  try {
    const timestamp = Math.round(Date.now() / 1000);
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    if (!apiSecret || !apiKey || !cloudName) {
      return res.status(503).json({ error: 'Cloudinary is not configured on the server.' });
    }

    // Cloudinary signature requires params to be alphabetically sorted
    const signature = crypto.createHash('sha1').update(`timestamp=${timestamp}${apiSecret}`).digest('hex');

    res.json({
      signature,
      timestamp,
      apiKey,
      cloudName
    });
  } catch (error) {
    console.error('Cloudinary auth error:', error);
    res.status(500).json({ error: 'Failed to generate auth parameters' });
  }
});

// ==========================================
// ImageKit.io Authentication Endpoint
// ==========================================
app.get('/api/imagekit-auth', async (req, res) => {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;
  try {
    if (!imagekit) {
      return res.status(503).json({ error: 'ImageKit is not configured. Missing environment variables.' });
    }
    const result = imagekit.getAuthenticationParameters();
    res.json(result);
  } catch (error) {
    console.error('ImageKit auth error:', error);
    res.status(500).json({ error: 'Failed to generate auth parameters' });
  }
});

// ==========================================
// 1. Notify Message - Chat, DM & Group notifications
// ==========================================
app.post('/api/notify-message', async (req, res) => {
  const requestStartedAt = Date.now();
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const authenticatedUser = await verifyFirebaseToken(req, res);
    if (!authenticatedUser) return;

    const senderId = authenticatedUser.uid;
    const { matchId, text, messageId } = req.body || {};
    if (typeof matchId !== 'string' || matchId.length < 1 || matchId.length > 320 || matchId.includes('/')
      || typeof text !== 'string' || text.length > 4000
      || (messageId !== undefined && (typeof messageId !== 'string' || messageId.length < 1 || messageId.length > 128 || messageId.includes('/')))) {
      return res.status(400).json({ error: 'Valid matchId and message text are required' });
    }

    const isParticipant = await isUserChatParticipant(senderId, matchId);
    if (!isParticipant) {
      return res.status(403).json({ error: 'Not a participant of this conversation' });
    }

    console.log(`\n📨 Notify message: matchId=${matchId}, senderId=${senderId}`);

    const isDM = matchId.startsWith('dm_');
    const isGroup = matchId.startsWith('group_');
    const directRecipientId = isDM
      ? matchId.replace('dm_', '').split('_').find((id) => id !== senderId)
      : null;

    // The sender profile and the DM recipient token are independent reads.
    // Fetch them together so a cold Firestore cache doesn't add two network
    // round trips to every first message in a conversation.
    const [senderData, directRecipientData, resolvedGroupData, resolvedMatchData] = await Promise.all([
      getCachedUser(senderId),
      directRecipientId ? getCachedUser(directRecipientId) : Promise.resolve(null),
      isGroup ? getCachedDoc('Groups', matchId.replace('group_', '')) : Promise.resolve(null),
      !isDM && !isGroup ? getCachedDoc('Matches', matchId) : Promise.resolve(null),
    ]);
    let senderName = senderData ? senderData.name : 'User';
    const isSenderVerified = senderData && (senderData.isVerified === true || (Array.isArray(senderData.badges) && senderData.badges.includes('verified')));
    
    const senderAvatar = senderData ? (senderData.avatarUrl || '') : '';

    const tokens = [];
    const userIds = [];
    let chatName = '';

    if (isDM) {
      // DM: get the other user's token
      const otherUid = directRecipientId;
      if (otherUid) {
        const otherData = directRecipientData;
        if (otherData && otherData.fcmToken) {
          tokens.push(otherData.fcmToken);
          userIds.push(otherUid);
        }
      }
      chatName = senderName;
    } else if (isGroup) {
      // Group Chat: get all members' tokens via Batch Cache
      const groupData = resolvedGroupData;
      if (!groupData) return res.json({ success: true, sent: 0, reason: 'Group not found' });
      chatName = groupData.name || 'Group';

      const memberIds = (groupData.members || []).filter(id => id !== senderId);
      if (memberIds.length > 0) {
        const usersData = await getCachedUsersBatch(memberIds);
        Object.keys(usersData).forEach(uid => {
          if (usersData[uid].fcmToken) {
            tokens.push(usersData[uid].fcmToken);
            userIds.push(uid);
          }
        });
      }
    } else {
      // Match Chat: get all players' tokens via Batch Cache
      const matchData = resolvedMatchData;
      if (!matchData) return res.json({ success: true, sent: 0, reason: 'Match not found' });
      chatName = matchData.name || 'Match';

      const pIds = (matchData.players || []).filter(id => id !== senderId);
      if (pIds.length > 0) {
        const usersData = await getCachedUsersBatch(pIds);
        Object.keys(usersData).forEach(uid => {
          if (usersData[uid].fcmToken) {
            tokens.push(usersData[uid].fcmToken);
            userIds.push(uid);
          }
        });
      }
    }

    const title = isDM ? senderName : `${chatName}`;
    const body = isDM ? (text || 'Sent a message') : `${senderName}: ${text || 'Sent a message'}`;
    const msgType = isDM ? 'dm_message' : (isGroup ? 'group_message' : 'chat_message');

    console.info(`[Notify Message] recipients ready in ${Date.now() - requestStartedAt}ms; type=${msgType}; count=${tokens.length}`);

    const result = await sendFCMAndSave({
      tokens,
      userIds,
      title,
      body,
      data: { matchId, ...(messageId ? { messageId } : {}), type: msgType, chatName, senderName, senderAvatar, senderIsVerified: isSenderVerified ? 'true' : 'false' },
      type: msgType,
      targetId: matchId,
      senderName,
      senderAvatar
    });

    console.info(`[Notify Message] request finished in ${Date.now() - requestStartedAt}ms; sent=${result.sent}; failed=${result.failed}`);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Notify Message Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 2. Notify Join - Player joined a match or requested group join
// ==========================================
app.post('/api/notify-join', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const userId = identity.uid;
    const { matchId } = req.body || {};
    if (typeof matchId !== 'string' || !matchId || matchId.includes('/') || matchId.length > 160) {
      return res.status(400).json({ error: 'Valid matchId required' });
    }

    console.log(`\n🤝 Notify join: matchId=${matchId}, userId=${userId}`);

    // Get joiner name & avatar using Cache
    const userData = await getCachedUser(userId);
    const userName = userData ? userData.name : 'Player';
    const userAvatar = userData ? (userData.avatarUrl || '') : '';

    // Check Matches first, then Groups fallback
    const matchData = await getCachedDoc('Matches', matchId);
    const groupData = !matchData ? await getCachedDoc('Groups', matchId) : null;
    if (!matchData && !groupData) return res.json({ success: true, sent: 0, reason: 'Target not found' });

    const targetName = matchData ? (matchData.name || 'Match') : (groupData.name || 'Group');
    const leaderId = matchData ? matchData.leaderId : groupData.createdBy;
    const isGroupTarget = !matchData;

    // Notify the leader/owner
    const tokens = [];
    const userIds = [];

    if (leaderId && leaderId !== userId) {
      const leaderData = await getCachedUser(leaderId);
      if (leaderData && leaderData.fcmToken) {
        tokens.push(leaderData.fcmToken);
        userIds.push(leaderId);
      }
    }

    const body = isGroupTarget
      ? `${userName} طلب الانضمام إلى ${targetName}`
      : `${userName} joined the match! (${(matchData.players || []).length}/${matchData.maxPlayers || 14})`;

    const result = await sendFCMAndSave({
      tokens,
      userIds,
      title: isGroupTarget ? `👥 ${targetName}` : 'تفاعل جديد',
      body: body,
      data: { matchId: isGroupTarget ? `group_${matchId}` : matchId, type: 'chat_reaction', senderName: userName, senderAvatar: userAvatar, senderIsVerified: 'false' },
      type: 'chat_reaction',
      targetId: isGroupTarget ? `group_${matchId}` : matchId,
      senderName: userName,
      senderAvatar: userAvatar
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Notify Join Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3. Broadcast to ALL users (Admin Only via Firebase Token)
// ==========================================
app.post('/api/broadcast', async (req, res) => {
  try {
    const adminIdentity = await verifyAdminCaller(req, res);
    if (!adminIdentity) return;

    const { title, message } = req.body || {};
    if (typeof title !== 'string' || !title.trim() || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'title and message required' });
    }

    console.log(`\n📢 Broadcast by ${adminIdentity.uid}: "${title}" - "${message}"`);

    // Fetch all users with tokens and use the highly optimized sendFCMAndSave
    const usersSnap = await db.collection('Users').select('fcmToken').get();
    const tokens = [];
    const userIds = [];
    usersSnap.forEach(doc => {
      const fcmToken = doc.data().fcmToken;
      if (fcmToken) {
        tokens.push(fcmToken);
        userIds.push(doc.id);
      }
    });

    console.log(`📢 Broadcasting to ${tokens.length} tokens...`);

    if (tokens.length > 0) {
      const result = await sendFCMAndSave({
        tokens,
        userIds,
        title: title.trim(),
        body: message.trim(),
        data: { type: 'global_broadcast', title: title.trim(), body: message.trim() },
        type: 'global_broadcast',
        targetId: 'all',
        senderName: 'Admin',
        senderAvatar: ''
      });
      console.log(`📢 Broadcast initiated for ${result.sent} devices.`);
    }

    res.json({ success: true, message: 'Broadcast started in background' });
  } catch (err) {
    console.error('[Broadcast Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3a-2. Notify Admin of Badge Request
// ==========================================
app.post('/api/notify-badge-request', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const userId = identity.uid;
    const senderData = await getCachedUser(userId);
    const userName = String(senderData?.name || req.body?.userName || 'مستخدم').slice(0, 80);

    console.log(`\n🏅 Badge Request Notification: from ${userName} (${userId})`);

    const [adminsSnap, userAdminsSnap] = await Promise.all([
      db.collection('Admins').get(),
      db.collection('Users').where('admin', '==', true).get(),
    ]);
    const adminUids = new Set();
    adminsSnap.forEach((d) => { if (d.data()?.active !== false) adminUids.add(d.id); });
    userAdminsSnap.forEach((d) => adminUids.add(d.id));

    const envAdminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    if (adminUids.size === 0 && envAdminEmail) {
      const emailSnap = await db.collection('Users').where('email', '==', envAdminEmail).limit(1).get();
      emailSnap.forEach((d) => adminUids.add(d.id));
    }

    if (adminUids.size === 0) {
      return res.json({ success: true, sent: 0, reason: 'Admin not found' });
    }

    const adminUsers = await getCachedUsersBatch([...adminUids]);
    const tokens = [];
    const userIds = [];
    Object.entries(adminUsers).forEach(([uid, data]) => {
      if (data?.fcmToken) {
        tokens.push(data.fcmToken);
        userIds.push(uid);
      }
    });

    if (tokens.length === 0) {
      return res.json({ success: true, sent: 0, reason: 'Admin has no token' });
    }

    const title = '🏅 طلب توثيق جديد';
    const body = `يوجد طلب توثيق حساب جديد من ${userName}`;

    const result = await sendFCMAndSave({
      tokens,
      userIds,
      title,
      body,
      data: { type: 'badge_request' },
      type: 'badge_request',
      targetId: userId,
      senderName: userName,
      senderAvatar: ''
    });

    res.json({ success: true, sent: result.sent });
  } catch (err) {
    console.error('[Badge Request Notify Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3b. Notify Status Reaction
// ==========================================
app.post('/api/notify-status-reaction', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const senderId = identity.uid;
    const { targetUserId, emoji } = req.body || {};
    if (typeof targetUserId !== 'string' || !targetUserId || targetUserId.includes('/')
      || typeof emoji !== 'string' || !emoji || emoji.length > 16) {
      return res.status(400).json({ error: 'targetUserId and emoji required' });
    }
    if (targetUserId === senderId) return res.json({ success: true, sent: 0, reason: 'Own status' });

    console.log(`\n💖 Notify Status Reaction: target=${targetUserId}, sender=${senderId}, emoji=${emoji}`);

    const [senderData, targetData] = await Promise.all([
      getCachedUser(senderId),
      getCachedUser(targetUserId),
    ]);
    const senderName = senderData ? senderData.name : 'مستخدم';
    if (!targetData || !targetData.fcmToken) return res.json({ success: true, sent: 0, reason: 'No token' });

    const title = 'تفاعل جديد على حالتك';
    const body = `لقد تفاعل ${senderName} مع حالتك بـ ${emoji}`;

    const result = await sendFCMAndSave({
      tokens: [targetData.fcmToken],
      userIds: [targetUserId],
      title,
      body,
      data: { type: 'status_reaction' },
      type: 'status_reaction',
      targetId: senderId,
      senderName,
      senderAvatar: senderData?.avatarUrl || ''
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Notify Status Reaction Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3c. Notify Chat Reaction
// ==========================================
app.post('/api/notify-chat-reaction', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const senderId = identity.uid;
    const { matchId, targetUserId, emoji } = req.body || {};
    if (typeof matchId !== 'string' || !matchId || matchId.includes('/')
      || typeof targetUserId !== 'string' || !targetUserId || targetUserId.includes('/')
      || typeof emoji !== 'string' || !emoji || emoji.length > 16) {
      return res.status(400).json({ error: 'matchId, targetUserId and emoji required' });
    }

    // Don't notify if reacting to own message
    if (targetUserId === senderId) return res.json({ success: true, sent: 0, reason: 'Own message' });

    const isParticipant = await isUserChatParticipant(senderId, matchId);
    if (!isParticipant) return res.status(403).json({ error: 'Not a participant of this conversation' });

    console.log(`\n💖 Notify Chat Reaction: matchId=${matchId}, target=${targetUserId}, sender=${senderId}, emoji=${emoji}`);

    const [senderData, targetData] = await Promise.all([
      getCachedUser(senderId),
      getCachedUser(targetUserId),
    ]);
    const senderName = senderData ? senderData.name : 'مستخدم';
    if (!targetData || !targetData.fcmToken) return res.json({ success: true, sent: 0, reason: 'No token' });

    const isDM = matchId.startsWith('dm_');
    const isGroup = matchId.startsWith('group_');
    let chatName = '';
    
    if (isGroup) {
      const groupData = await getCachedDoc('Groups', matchId.replace('group_', ''));
      chatName = groupData?.name || 'مجموعة';
    } else if (!isDM) {
      const matchData = await getCachedDoc('Matches', matchId);
      chatName = matchData?.name || 'مباراة';
    }

    const title = isDM ? 'تفاعل جديد' : chatName;
    const body = `لقد تفاعل ${senderName} مع رسالتك بـ ${emoji}`;

    const msgType = isDM ? 'dm_message' : (isGroup ? 'group_message' : 'chat_message');

    const result = await sendFCMAndSave({
      tokens: [targetData.fcmToken],
      userIds: [targetUserId],
      title,
      body,
      data: { matchId, type: msgType, chatName },
      type: msgType,
      targetId: matchId,
      senderName,
      senderAvatar: senderData?.avatarUrl || ''
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Notify Chat Reaction Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3b. Reply Message - Inline reply from notification
// ==========================================
app.post('/api/reply-message', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const { matchId, replyToken, text } = req.body;
    if (typeof matchId !== 'string' || !matchId || matchId.length > 320 || typeof text !== 'string' || !text.trim() || text.length > 4000) {
      return res.status(400).json({ error: 'Valid matchId and message text are required' });
    }
    const claims = verifyNotificationReplyToken(replyToken, matchId);
    if (!claims) return res.status(401).json({ error: 'Invalid or expired notification reply token' });
    const senderId = claims.uid;

    console.log(`\n💬 Inline reply: matchId=${matchId}, senderId=${senderId}`);

    // 1. Save the message to Firestore
    await db.collection('Messages').add({
      matchId,
      senderId,
      text: text.trim(),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      readBy: [senderId]
    });

    // Get sender info via Cache
    const senderData = await getCachedUser(senderId);
    let senderName = senderData ? senderData.name : 'شخص';
    const isSenderVerified = senderData && (senderData.isVerified || (senderData.badges && senderData.badges.includes('verified')));
    const senderAvatar = senderData ? (senderData.avatarUrl || '') : '';

    // 3. Collect recipient tokens
    const isDM = matchId.startsWith('dm_');
    const isGroup = matchId.startsWith('group_');
    const tokens = [];
    const userIds = [];
    let chatName = '';

    if (isDM) {
      const parts = matchId.replace('dm_', '').split('_');
      const otherUid = parts.find(p => p !== senderId);
      if (otherUid) {
        const otherData = await getCachedUser(otherUid);
        if (otherData && otherData.fcmToken) {
          tokens.push(otherData.fcmToken);
          userIds.push(otherUid);
        }
      }
      chatName = senderName;
    } else if (isGroup) {
      const groupId = matchId.replace('group_', '');
      const groupData = await getCachedDoc('Groups', groupId);
      chatName = groupData?.name || 'Group';
      const memberIds = (groupData?.members || []).filter(id => id !== senderId);
      if (memberIds.length > 0) {
        const usersData = await getCachedUsersBatch(memberIds);
        Object.keys(usersData).forEach(uid => {
          if (usersData[uid].fcmToken) { tokens.push(usersData[uid].fcmToken); userIds.push(uid); }
        });
      }
    } else {
      const matchData = await getCachedDoc('Matches', matchId);
      chatName = matchData?.name || 'Match';
      const pIds = (matchData?.players || []).filter(id => id !== senderId);
      if (pIds.length > 0) {
        const usersData = await getCachedUsersBatch(pIds);
        Object.keys(usersData).forEach(uid => {
          if (usersData[uid].fcmToken) { tokens.push(usersData[uid].fcmToken); userIds.push(uid); }
        });
      }
    }

    // 4. Send FCM notification to recipients
    const title = isDM ? senderName : chatName;
    const body = isDM ? text : `${senderName}: ${text}`;
    const msgType = isDM ? 'dm_message' : (isGroup ? 'group_message' : 'chat_message');

    if (tokens.length > 0) {
      const result = await sendFCMAndSave({
        tokens, userIds, title, body,
        data: { matchId, type: msgType, chatName },
        type: msgType, targetId: matchId,
        senderName, senderAvatar
      });
      console.log(`📲 Reply notification sent: ${result.sent} devices`);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('[Reply Message Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ==========================================
// LiveKit: short-lived room tokens for group and direct video calls
// ==========================================
app.post('/api/notify-delivered', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: 'DB not available' });
    const { messageId, deliveryReceiptToken } = req.body || {};
    if (typeof messageId !== 'string' || messageId.length < 1 || messageId.length > 128 || messageId.includes('/')
      || typeof deliveryReceiptToken !== 'string') {
      return res.status(400).json({ error: 'Valid messageId and delivery receipt are required' });
    }

    const claims = verifyMessageDeliveryToken(deliveryReceiptToken, messageId);
    if (!claims) return res.status(401).json({ error: 'Invalid or expired delivery receipt' });

    const messageRef = db.collection('Messages').doc(messageId);
    const messageSnapshot = await messageRef.get();
    if (!messageSnapshot.exists) return res.status(404).json({ error: 'Message not found' });
    const message = messageSnapshot.data();
    const participants = Array.isArray(message.participants) ? message.participants : [];
    if (!String(message.matchId || '').startsWith('dm_') || message.senderId === claims.uid || !participants.includes(claims.uid)) {
      return res.status(403).json({ error: 'Receipt recipient does not belong to this message' });
    }

    await messageRef.update({ deliveredBy: admin.firestore.FieldValue.arrayUnion(claims.uid) });
    return res.json({ success: true });
  } catch (error) {
    console.error('[Message Delivery Receipt] Could not record receipt:', error.code || error.message);
    return res.status(500).json({ error: 'Could not record message delivery' });
  }
});

app.post('/api/livekit/webhook', asyncHandler(async (req, res) => {
  if (!db) return res.status(503).json({ error: 'Database unavailable' });
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  if (!apiKey || !apiSecret) return res.status(503).json({ error: 'LiveKit webhook verification is not configured' });
  if (typeof req.rawBody !== 'string') return res.status(400).json({ error: 'Webhook body is unavailable' });

  let event;
  try {
    const receiver = new WebhookReceiver(apiKey, apiSecret);
    event = await receiver.receive(req.rawBody, req.get('Authorization'));
  } catch (error) {
    console.warn('[LiveKit Webhook] Signature verification failed:', error?.message || 'invalid webhook');
    return res.status(401).json({ error: 'Invalid LiveKit webhook signature' });
  }

  const info = getGroupCallEventInfo(event);
  if (!info) return res.json({ success: true, ignored: true });
  if (event.event === 'room_started' || event.event === 'participant_joined') {
    await writeLiveKitGroupCallJoin(event, info);
  } else if (event.event === 'participant_left' && Number(info.room.numParticipants) === 0) {
    await finishLiveKitGroupCall(event, info);
  } else if (event.event === 'room_finished') {
    await finishLiveKitGroupCall(event, info);
  }

  return res.json({ success: true });
}));

app.post('/api/livekit/token', async (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  if (!db || !admin.apps.length) return res.status(503).json({ error: 'Authentication service is unavailable' });

  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!bearer) return res.status(401).json({ error: 'Authentication required' });
  let authenticatedUser;
  try { authenticatedUser = await admin.auth().verifyIdToken(bearer[1]); }
  catch { return res.status(401).json({ error: 'Invalid authentication token' }); }

  const groupId = req.body?.groupId;
  const peerId = req.body?.peerId;
  const upgradeCallId = req.body?.upgradeCallId;
  const isGroupCall = typeof groupId === 'string';
  const isUpgradeCall = typeof upgradeCallId === 'string';
  if ((isGroupCall ? 1 : 0) + (typeof peerId === 'string' ? 1 : 0) + (isUpgradeCall ? 1 : 0) !== 1
    || (isGroupCall && !/^[A-Za-z0-9_-]{1,128}$/.test(groupId))
    || (isUpgradeCall && !/^[A-Za-z0-9_-]{1,160}$/.test(upgradeCallId))
    || (!isUpgradeCall && !isGroupCall && (typeof peerId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(peerId) || peerId === authenticatedUser.uid))) {
    return res.status(400).json({ error: 'A valid group id or peer id is required' });
  }

  const serverUrl = process.env.LIVEKIT_URL;
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  if (!serverUrl || !apiKey || !apiSecret) {
    return res.status(503).json({ error: 'Group calling is not configured on the server' });
  }
  try {
    const parsedUrl = new URL(serverUrl);
    if (!['wss:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Invalid LiveKit URL');
  } catch {
    return res.status(503).json({ error: 'LiveKit server URL is invalid' });
  }

  try {
    let roomName;
    let userSnapshot;
    let videoUpgradeRoom = false;
    if (isUpgradeCall) {
      const callSnapshot = await db.collection('WebRTCCalls').doc(upgradeCallId).get();
      if (!callSnapshot.exists || callSnapshot.data()?.status !== 'connected') return res.status(404).json({ error: 'المكالمة الصوتية غير متاحة للفيديو' });
      const call = callSnapshot.data();
      const upgradeSnapshot = await db.collection('WebRTCCalls').doc(upgradeCallId).collection('VideoUpgrades').doc('active').get();
      if (!upgradeSnapshot.exists) return res.status(403).json({ error: 'لا يوجد طلب فيديو لهذه المكالمة' });
      const upgrade = upgradeSnapshot.data();
      const isRequester = upgrade.requesterId === authenticatedUser.uid;
      const isPeer = upgrade.peerId === authenticatedUser.uid;
      if ((!isRequester && !isPeer)
        || (isRequester && !['requested', 'accepted'].includes(upgrade.status))
        || (isPeer && upgrade.status !== 'accepted')
        || ![call.callerId, call.calleeId].includes(authenticatedUser.uid)
        || ![call.callerId, call.calleeId].includes(upgrade.peerId)
        || ![call.callerId, call.calleeId].includes(upgrade.requesterId)) {
        return res.status(403).json({ error: 'طلب الفيديو لم تتم الموافقة عليه أو لم يعد متاحًا' });
      }
      const upgradePeerId = upgrade.peerId === authenticatedUser.uid ? upgrade.requesterId : upgrade.peerId;
      const [profileSnapshot, peerSnapshot] = await Promise.all([
        db.collection('Users').doc(authenticatedUser.uid).get(),
        db.collection('Users').doc(upgradePeerId).get(),
      ]);
      const peerData = peerSnapshot.data();
      const blocks = profileSnapshot.exists ? profileSnapshot.data()?.blockedUsers : [];
      if ((Array.isArray(blocks) && blocks.includes(upgradePeerId))
        || (Array.isArray(peerData?.blockedUsers) && peerData.blockedUsers.includes(authenticatedUser.uid))) {
        return res.status(403).json({ error: 'Calls are unavailable between these users' });
      }
      roomName = `upgrade-${upgradeCallId}`;
      userSnapshot = profileSnapshot;
      videoUpgradeRoom = true;
    } else if (isGroupCall) {
      const [groupSnapshot, profileSnapshot] = await Promise.all([
        db.collection('Groups').doc(groupId).get(),
        db.collection('Users').doc(authenticatedUser.uid).get(),
      ]);
      if (!groupSnapshot.exists) return res.status(404).json({ error: 'Group not found' });
      const members = groupSnapshot.data()?.members;
      if (!Array.isArray(members) || !members.includes(authenticatedUser.uid)) {
        return res.status(403).json({ error: 'Only current group members can join its call' });
      }
      roomName = `group-${groupId}`;
      userSnapshot = profileSnapshot;
    } else {
      const [profileSnapshot, peerSnapshot, asCalleeSnap, asCallerSnap] = await Promise.all([
        db.collection('Users').doc(authenticatedUser.uid).get(),
        db.collection('Users').doc(peerId).get(),
        db.collection('WebRTCCalls')
          .where('calleeId', '==', authenticatedUser.uid)
          .where('status', 'in', ['ringing', 'connecting', 'connected'])
          .get(),
        db.collection('WebRTCCalls')
          .where('calleeId', '==', peerId)
          .where('status', 'in', ['ringing', 'connecting', 'connected'])
          .get(),
      ]);
      if (!peerSnapshot.exists) return res.status(404).json({ error: 'User not found' });
      const callerBlocks = profileSnapshot.exists ? profileSnapshot.data()?.blockedUsers : [];
      const peerData = peerSnapshot.data();
      const peerBlocks = peerData?.blockedUsers;
      if ((Array.isArray(callerBlocks) && callerBlocks.includes(peerId))
        || (Array.isArray(peerBlocks) && peerBlocks.includes(authenticatedUser.uid))) {
        return res.status(403).json({ error: 'Calls are unavailable between these users' });
      }
      const hasActiveDirectCall =
        asCalleeSnap.docs.some((d) => d.data()?.callerId === peerId) ||
        asCallerSnap.docs.some((d) => d.data()?.callerId === authenticatedUser.uid);
      if (!hasActiveDirectCall) {
        return res.status(403).json({ error: 'لا توجد مكالمة نشطة بين المستخدمين' });
      }
      if (peerData?.callSettings?.doNotDisturb === true) return res.status(409).json({ error: 'The user does not accept calls right now' });
      roomName = `direct-${[authenticatedUser.uid, peerId].sort().join('-')}`;
      userSnapshot = profileSnapshot;
    }

    const userData = userSnapshot.exists ? userSnapshot.data() : {};
    const participantName = String(userData.name || userData.displayName || authenticatedUser.name || 'مستخدم').slice(0, 80);
    const accessToken = new AccessToken(apiKey, apiSecret, {
      identity: authenticatedUser.uid,
      name: participantName,
      ttl: '15m',
    });
    accessToken.addGrant({
      roomJoin: true,
      room: roomName,
      canPublishSources: videoUpgradeRoom
        ? [TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]
        : [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO],
      canSubscribe: true,
      canPublishData: true,
    });
    return res.json({ token: await accessToken.toJwt(), serverUrl, participantName, roomName, callType: isGroupCall ? 'group' : 'direct' });
  } catch (error) {
    console.error('[LiveKit Token Error]', error?.message || 'Token creation failed');
    return res.status(500).json({ error: 'Could not prepare the group call' });
  }
});

app.post('/api/livekit/invite', async (req, res) => {
  if (!db || !admin.apps.length) return res.status(503).json({ error: 'Authentication service is unavailable' });
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!bearer) return res.status(401).json({ error: 'Authentication required' });
  let caller;
  try { caller = await admin.auth().verifyIdToken(bearer[1]); }
  catch { return res.status(401).json({ error: 'Invalid authentication token' }); }

  const groupId = req.body?.groupId;
  const peerId = req.body?.peerId;
  const isGroupCall = typeof groupId === 'string';
  const mediaType = isGroupCall && req.body?.mediaType !== 'video' ? 'audio' : 'video';
  if (isGroupCall === (typeof peerId === 'string')
    || (isGroupCall && !/^[A-Za-z0-9_-]{1,128}$/.test(groupId))
    || (!isGroupCall && (typeof peerId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(peerId) || peerId === caller.uid))) {
    return res.status(400).json({ error: 'A valid group id or peer id is required' });
  }

  try {
    const callerRef = db.collection('Users').doc(caller.uid);
    const callerSnapshot = await callerRef.get();
    const callerData = callerSnapshot.exists ? callerSnapshot.data() : {};
    let recipientIds;
    let matchId;
    if (isGroupCall) {
      const groupSnapshot = await db.collection('Groups').doc(groupId).get();
      if (!groupSnapshot.exists) return res.status(404).json({ error: 'Group not found' });
      const members = groupSnapshot.data()?.members;
      if (!Array.isArray(members) || !members.includes(caller.uid)) return res.status(403).json({ error: 'Only group members can invite others' });
      recipientIds = members.filter((uid) => typeof uid === 'string' && uid !== caller.uid);
      matchId = `group_${groupId}`;
    } else {
      const peerSnapshot = await db.collection('Users').doc(peerId).get();
      if (!peerSnapshot.exists) return res.status(404).json({ error: 'User not found' });
      const callerBlocks = callerData.blockedUsers;
      const peerData = peerSnapshot.data();
      const peerBlocks = peerData?.blockedUsers;
      if ((Array.isArray(callerBlocks) && callerBlocks.includes(peerId))
        || (Array.isArray(peerBlocks) && peerBlocks.includes(caller.uid))) {
        return res.status(403).json({ error: 'Calls are unavailable between these users' });
      }
      if (peerData?.callSettings?.doNotDisturb === true) return res.status(409).json({ error: 'The user does not accept calls right now' });
      recipientIds = [peerId];
      matchId = `dm_${[caller.uid, peerId].sort().join('_')}`;
    }

    const recipientSnapshots = await Promise.all(recipientIds.map((uid) => db.collection('Users').doc(uid).get()));
    const invitees = recipientSnapshots.map((snapshot, index) => ({ uid: recipientIds[index], data: snapshot.exists ? snapshot.data() : {} }));
    const registeredInvitees = invitees.filter(({ data }) => typeof data.fcmToken === 'string' && data.fcmToken.length > 0);
    const notificationType = isGroupCall ? 'LIVEKIT_GROUP_CALL' : 'LIVEKIT_VIDEO_CALL';
    const result = await sendFCMAndSave({
      tokens: registeredInvitees.map(({ data }) => data.fcmToken),
      userIds: registeredInvitees.map(({ uid }) => uid),
      title: isGroupCall ? `مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} جماعية` : `مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} واردة`,
      body: isGroupCall ? `${callerData.name || caller.name || 'عضو'} بدأ مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} في المجموعة` : `مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} من ${callerData.name || caller.name || 'مستخدم'}`,
      data: { type: notificationType, matchId, callType: isGroupCall ? 'group' : 'direct', mediaType, callerId: caller.uid },
      type: notificationType,
      targetId: matchId,
      senderName: String(callerData.name || caller.name || 'مستخدم').slice(0, 64),
      senderAvatar: String(callerData.avatarUrl || '').slice(0, 1024),
    });
    const inviteData = {
      title: isGroupCall ? `مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} جماعية` : `مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} واردة`,
      body: isGroupCall ? `${callerData.name || caller.name || 'عضو'} بدأ مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} في المجموعة` : `مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} من ${callerData.name || caller.name || 'مستخدم'}`,
      type: notificationType, targetId: matchId,
      senderName: String(callerData.name || caller.name || 'مستخدم').slice(0, 64),
      senderAvatar: String(callerData.avatarUrl || '').slice(0, 1024),
      read: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (isGroupCall) {
      const roomSid = typeof req.body?.roomSid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(req.body.roomSid)
        ? req.body.roomSid
        : '';
      const messageId = `group-call-${roomSid || crypto.randomUUID()}`;
      const messageRef = db.collection('Messages').doc(messageId);
      let eventMessage;
      await db.runTransaction(async (transaction) => {
        const existingMessage = await transaction.get(messageRef);
        const previousMessage = existingMessage.exists ? existingMessage.data() || {} : {};
        const createdAt = previousMessage.createdAt || admin.firestore.Timestamp.now();
        const isEnded = previousMessage.callStatus === 'ended';
        eventMessage = {
          ...previousMessage,
          matchId,
          senderId: previousMessage.senderId || caller.uid,
          senderName: (!previousMessage.senderName || previousMessage.senderName === 'عضو')
            ? String(callerData.name || caller.name || 'عضو').slice(0, 80)
            : previousMessage.senderName,
          type: 'group_call',
          callMediaType: previousMessage.callMediaType || mediaType,
          groupId,
          callStatus: isEnded ? 'ended' : 'active',
          callStartedAt: previousMessage.callStartedAt || createdAt,
          callParticipantCount: Math.max(Number(previousMessage.callParticipantCount) || 0, 1),
          text: isEnded ? 'انتهت الغرفة' : (
            previousMessage.text && previousMessage.text !== 'عضو بدأ مكالمة جماعية'
              ? previousMessage.text
              : `${callerData.name || caller.name || 'عضو'} بدأ مكالمة ${mediaType === 'video' ? 'فيديو' : 'صوتية'} جماعية`
          ),
          createdAt,
          readBy: Array.isArray(previousMessage.readBy) ? previousMessage.readBy : [caller.uid],
        };
        if (roomSid) eventMessage.callRoomSid = roomSid;
        transaction.set(messageRef, eventMessage, { merge: true });
      });
      const previewRef = db.collection('LastMessages').doc(matchId);
      await db.runTransaction(async (transaction) => {
        const preview = await transaction.get(previewRef);
        if (preview.exists) {
          const current = preview.data() || {};
          if (current.previewMessageId !== messageId && getFirestoreMillis(current.createdAt) > getFirestoreMillis(createdAt)) return;
        }
        transaction.set(previewRef, { ...eventMessage, previewMessageId: messageId }, { merge: false });
      });
    }
    const unregisteredInvitees = invitees.filter(({ data }) => !(typeof data.fcmToken === 'string' && data.fcmToken.length > 0));
    for (let offset = 0; offset < unregisteredInvitees.length; offset += 400) {
      const batch = db.batch();
      unregisteredInvitees.slice(offset, offset + 400).forEach(({ uid }) => {
        batch.set(db.collection('Notifications').doc(), { ...inviteData, userId: uid });
      });
      await batch.commit();
    }
    return res.json({ success: true, sent: result.sent || 0, failed: result.failed || 0 });
  } catch (error) {
    console.error('[LiveKit Invite Error]', error?.message || 'Invite failed');
    return res.status(500).json({ error: 'Could not notify call participants' });
  }
});

// ==========================================
// WebRTC: Short-lived TURN credentials (Open Relay free tier)
// ==========================================
app.get('/api/webrtc/ice', async (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  if (!db || !admin.apps.length) return res.status(503).json({ error: 'Authentication service is unavailable' });
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!bearer) return res.status(401).json({ error: 'Authentication required' });
  try {
    await admin.auth().verifyIdToken(bearer[1]);
  } catch {
    return res.status(401).json({ error: 'Invalid authentication token' });
  }

  const credentialsUrl = process.env.OPENRELAY_CREDENTIALS_URL;
  if (!credentialsUrl) return res.status(503).json({ error: 'TURN credentials are not configured' });
  let parsedCredentialsUrl;
  try { parsedCredentialsUrl = new URL(credentialsUrl); }
  catch { return res.status(503).json({ error: 'TURN credentials URL is invalid' }); }
  if (parsedCredentialsUrl.protocol !== 'https:' || !parsedCredentialsUrl.hostname.endsWith('.metered.live')) {
    return res.status(503).json({ error: 'TURN credentials URL must be an HTTPS Metered endpoint' });
  }

  try {
    const response = await fetch(parsedCredentialsUrl, { signal: AbortSignal.timeout(6000) });
    if (!response.ok) return res.status(502).json({ error: 'TURN provider rejected the credentials request' });
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > 32 * 1024) return res.status(502).json({ error: 'TURN provider returned an oversized response' });
    const responseBody = await response.text();
    if (responseBody.length > 32 * 1024) return res.status(502).json({ error: 'TURN provider returned an oversized response' });

    let providerServers;
    try { providerServers = JSON.parse(responseBody); }
    catch { return res.status(502).json({ error: 'TURN provider returned invalid JSON' }); }
    if (!Array.isArray(providerServers) || providerServers.length > 20) {
      return res.status(502).json({ error: 'TURN provider returned an invalid ICE configuration' });
    }

    // Only forward well-formed ICE URLs. Do not silently accept a provider
    // response containing STUN only: it would look configured while calls
    // behind restrictive NATs still cannot use the relay.
    const iceServers = providerServers.filter((server) => {
      if (!server || typeof server !== 'object') return false;
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      if (!urls.length || urls.length > 12 || urls.some((url) => typeof url !== 'string' || url.length > 512 || !/^(stun|stuns|turn|turns):/i.test(url))) return false;
      const hasTurn = urls.some((url) => /^turns?:/i.test(url));
      return !hasTurn || (typeof server.username === 'string' && server.username.length > 0 && typeof server.credential === 'string' && server.credential.length > 0);
    });
    if (!iceServers.length || !iceServers.some((server) => (Array.isArray(server.urls) ? server.urls : [server.urls]).some((url) => /^turns?:/i.test(url)))) {
      return res.status(502).json({ error: 'TURN provider returned no usable relay credentials' });
    }
    return res.json({ iceServers });
  } catch (error) {
    console.error('[WebRTC TURN Error]', error.name === 'TimeoutError' ? 'provider timeout' : 'provider request failed');
    return res.status(502).json({ error: 'TURN provider is temporarily unavailable' });
  }
});

// ==========================================
// WebRTC: Notify Incoming Call
// ==========================================
app.post('/api/call-notification-action', async (req, res) => {
  try {
    if (!db || !admin.apps.length) return res.status(503).json({ error: 'DB not available' });
    const { callId, action, actionToken } = req.body || {};
    if (typeof callId !== 'string' || !callId.startsWith('call_') || callId.length > 320 || callId.includes('/')
      || !['alert', 'decline', 'end'].includes(action)) {
      return res.status(400).json({ error: 'Invalid call action' });
    }
    const claims = verifyCallNotificationActionToken(actionToken, callId, action);
    if (!claims) return res.status(401).json({ error: 'Invalid or expired call action' });

    const callRef = db.collection('WebRTCCalls').doc(callId);
    const outcome = await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(callRef);
      if (!snapshot.exists) return 'unavailable';
      const call = snapshot.data();
      if (action === 'alert') {
        if (call.calleeId !== claims.uid || call.status !== 'ringing') return 'unavailable';
        if (call.calleeAlertedAt) return 'already-recorded';
        transaction.update(callRef, { calleeAlertedAt: admin.firestore.FieldValue.serverTimestamp() });
        return 'recorded';
      }

      if (action === 'decline') {
        if (call.calleeId !== claims.uid || call.status !== 'ringing') return 'unavailable';
        transaction.update(callRef, {
          status: 'declined',
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return 'declined';
      }

      if (![call.callerId, call.calleeId].includes(claims.uid)
        || !['ringing', 'connecting', 'connected'].includes(call.status)) return 'unavailable';
      transaction.update(callRef, {
        status: 'ended',
        endedBy: claims.uid,
        endedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return 'ended';
    });

    if (outcome === 'unavailable') return res.status(409).json({ success: false, reason: 'call_not_active' });
    return res.json({ success: true, outcome });
  } catch (error) {
    console.warn('[Call Notification Action] Could not apply call action:', error.code || error.message);
    return res.status(500).json({ error: 'Could not apply call action' });
  }
});

app.post('/api/calls/request-ice-restart', async (req, res) => {
  try {
    if (!db || !admin.apps.length) return res.status(503).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const callId = req.body?.callId;
    if (typeof callId !== 'string' || !callId.startsWith('call_') || callId.length > 320 || callId.includes('/')) {
      return res.status(400).json({ error: 'Valid callId is required' });
    }

    const callRef = db.collection('WebRTCCalls').doc(callId);
    const restartId = `${Date.now()}_${identity.uid}`;
    const outcome = await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(callRef);
      if (!snapshot.exists) return { status: 'not_found' };
      const call = snapshot.data();
      if (![call.callerId, call.calleeId].includes(identity.uid)) return { status: 'forbidden' };
      if (!['connecting', 'connected'].includes(call.status)) return { status: 'inactive' };
      // If an un-answered restart was already requested within the last 4s, reuse it.
      const updatedMs = call.updatedAt?.toMillis?.() || 0;
      if (call.restartId && !call.restartAnswer && Date.now() - updatedMs < 4000) {
        return { status: 'already_pending', restartId: call.restartId };
      }
      transaction.update(callRef, {
        restartId,
        restartRequester: call.callerId,
        restartOffer: null,
        restartAnswer: null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return { status: 'requested', restartId };
    });

    if (outcome.status === 'not_found') return res.status(404).json({ error: 'Call not found' });
    if (outcome.status === 'forbidden') return res.status(403).json({ error: 'Not a call participant' });
    if (outcome.status === 'inactive') return res.status(409).json({ error: 'Call is not active' });
    return res.json({ success: true, ...outcome });
  } catch (error) {
    console.warn('[ICE Restart] Could not coordinate restart:', error?.message || error);
    return res.status(500).json({ error: 'Could not request ICE restart' });
  }
});

app.post('/api/notify-call', async (req, res) => {
  try {
    if (!db || !admin.apps.length) return res.status(503).json({ error: 'DB not available' });
    const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!bearer) return res.status(401).json({ error: 'Authentication required' });
    let authenticatedUser;
    try { authenticatedUser = await admin.auth().verifyIdToken(bearer[1]); }
    catch { return res.status(401).json({ error: 'Invalid authentication token' }); }
    const { callerId, calleeId, callId } = req.body || {};
    if (typeof callerId !== 'string' || callerId.length < 1 || callerId.length > 128 || callerId.includes('/')
      || typeof calleeId !== 'string' || calleeId.length < 1 || calleeId.length > 128 || calleeId.includes('/')
      || typeof callId !== 'string' || callId.length <= 5 || callId.length > 320 || !callId.startsWith('call_') || callId.includes('/')
      || callerId === calleeId) {
      return res.status(400).json({ error: 'callerId, calleeId, and callId required' });
    }
    if (authenticatedUser.uid !== callerId) return res.status(403).json({ error: 'Caller identity mismatch' });
    const callRef = db.collection('WebRTCCalls').doc(callId);
    const callerRef = db.collection('Users').doc(callerId);
    const calleeRef = db.collection('Users').doc(calleeId);
    const claimId = crypto.randomUUID();
    const claim = await db.runTransaction(async (transaction) => {
      const [snapshot, callerSnapshot, calleeSnapshot] = await Promise.all([
        transaction.get(callRef), transaction.get(callerRef), transaction.get(calleeRef),
      ]);
      if (!snapshot.exists) return { error: 'invalid' };
      const call = snapshot.data();
      if (call.callerId !== callerId || call.calleeId !== calleeId || call.status !== 'ringing') return { error: 'invalid' };
      const callerBlockedUsers = callerSnapshot.exists ? callerSnapshot.data().blockedUsers : [];
      const calleeBlockedUsers = calleeSnapshot.exists ? calleeSnapshot.data().blockedUsers : [];
      if ((Array.isArray(callerBlockedUsers) && callerBlockedUsers.includes(calleeId))
        || (Array.isArray(calleeBlockedUsers) && calleeBlockedUsers.includes(callerId))) return { error: 'blocked' };
      const ringingAtMs = call.updatedAt?.toMillis?.();
      if (!Number.isFinite(ringingAtMs) || Date.now() - ringingAtMs > 45_000) return { error: 'expired' };
      const sentAtMs = call.callPushSentAt?.toMillis?.();
      if (Number.isFinite(sentAtMs) && Date.now() - sentAtMs < 45_000) return { duplicate: true };
      const leaseUntilMs = call.callPushLeaseUntil?.toMillis?.();
      if (Number.isFinite(leaseUntilMs) && leaseUntilMs > Date.now()) return { pending: true };
      transaction.update(callRef, {
        callPushLeaseId: claimId,
        callPushLeaseUntil: admin.firestore.Timestamp.fromMillis(Date.now() + 15_000),
      });
      return { callData: call };
    });
    if (claim.error === 'blocked') return res.status(403).json({ error: 'Call is blocked' });
    if (claim.error === 'expired') return res.status(410).json({ error: 'Call invitation expired' });
    if (claim.error || !claim.callData && !claim.duplicate && !claim.pending) return res.status(403).json({ error: 'Invalid call invitation' });
    const callActionToken = createCallNotificationActionToken(callerId, callId, 'end', 24 * 60 * 60 * 1000);
    if (claim.duplicate) return res.json({ success: true, duplicate: true, sent: 1, failed: 0, callActionToken });
    if (claim.pending) return res.status(409).json({ success: false, reason: 'call_push_in_progress', sent: 0, callActionToken });
    const callData = claim.callData;
    const callerName = String(callData.callerName || 'مستخدم').slice(0, 64);
    const callerAvatar = String(callData.callerAvatar || '').slice(0, 1024);

    console.log(`\n📞 Incoming Call: from ${callerId} to ${calleeId} (CallID: ${callId})`);

    const calleeData = await getCachedUser(calleeId);
    if (!calleeData || !calleeData.fcmToken) {
       await callRef.update({ callPushLeaseId: admin.firestore.FieldValue.delete(), callPushLeaseUntil: admin.firestore.FieldValue.delete() }).catch(() => {});
       console.warn(`[Notify Call] Callee has no registered push token: ${calleeId}`);
       return res.status(409).json({ success: false, reason: 'callee_no_push_token', sent: 0, callActionToken });
    }

    const title = 'مكالمة واردة';
    const callType = callData.callType === 'video' ? 'video' : 'audio';
    const body = `${callType === 'video' ? 'مكالمة فيديو' : 'مكالمة صوتية'} من ${callerName || 'شخص'}`;

    // Send high-priority FCM Data Message to wake up the app
    const result = await sendFCMAndSave({
      tokens: [calleeData.fcmToken],
      userIds: [calleeId],
      title,
      body,
      data: {
        type: 'INCOMING_CALL', callId, callerId, calleeId,
        callerName: callerName || '', callerAvatar: callerAvatar || '', callType,
        callAlertToken: createCallNotificationActionToken(calleeId, callId, 'alert', 2 * 60 * 1000),
        callDeclineToken: createCallNotificationActionToken(calleeId, callId, 'decline', 2 * 60 * 1000),
        callEndToken: createCallNotificationActionToken(calleeId, callId, 'end', 24 * 60 * 60 * 1000),
      },
      type: 'INCOMING_CALL',
      targetId: callerId,
      senderName: callerName || '',
      senderAvatar: callerAvatar || '',
      saveToInbox: false,
    });

    await db.runTransaction(async (transaction) => {
      const latest = await transaction.get(callRef);
      if (!latest.exists || latest.data().callPushLeaseId !== claimId) return;
      transaction.update(callRef, {
        ...(result.sent > 0 ? { callPushSentAt: admin.firestore.FieldValue.serverTimestamp() } : {}),
        callPushLeaseId: admin.firestore.FieldValue.delete(),
        callPushLeaseUntil: admin.firestore.FieldValue.delete(),
      });
    }).catch((error) => console.warn('[Notify Call] Could not finalize push claim:', error.code || error.message));

    if (result.timedOut || result.sent === 0) {
      console.error(`[Notify Call] Push delivery failed for call ${callId}:`, JSON.stringify(result));
      return res.status(502).json({ success: false, reason: 'push_delivery_failed', ...result, callActionToken });
    }
    return res.json({ success: result.failed === 0, ...result, callActionToken });
  } catch (err) {
    console.error('[Notify Call Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ADMIN DASHBOARD: Server Stats
// ==========================================
app.get('/api/stats', async (req, res) => {
  const adminIdentity = await verifyAdminCaller(req, res);
  if (!adminIdentity) return;

  res.json({
    status: 'Running efficiently',
    version: '9.5.0',
    uptime: process.uptime(),
    activeCacheEntries: CacheStore.size,
    rateLimiterActiveIPs: rateLimitMap.size,
    memoryUsage: process.memoryUsage(),
    firebaseInitialized: !!admin.apps.length
  });
});

// ==========================================
// 4. Delete Message Notification (Overwrite Tray)
// Supports admin deletion: pass isAdminDelete=true and adminName to show who deleted
// ==========================================
app.post('/api/delete-notification', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const { matchId, isAdminDelete, adminName } = req.body || {};
    if (typeof matchId !== 'string' || !matchId || matchId.includes('/') || matchId.length > 320) {
      return res.status(400).json({ error: 'Valid matchId required' });
    }

    const isParticipant = await isUserChatParticipant(identity.uid, matchId);
    if (!isParticipant) return res.status(403).json({ error: 'Not a participant of this conversation' });

    let allowAdminLabel = false;
    if (isAdminDelete) {
      allowAdminLabel = await isUserChatModerator(identity.uid, matchId, identity);
    }

    console.log(`\n🗑️ Delete notification requested for: matchId=${matchId}${allowAdminLabel ? ` (Admin: ${adminName})` : ''}`);

    const isDM = matchId.startsWith('dm_');
    const isGroup = matchId.startsWith('group_');
    const tokens = [];
    
    // Fetch tokens
    if (isDM) {
      const parts = matchId.replace('dm_', '').split('_');
      for (const uid of parts) {
        const data = await getCachedUser(uid);
        if (data?.fcmToken) tokens.push(data.fcmToken);
      }
    } else if (isGroup) {
      const groupData = await getCachedDoc('Groups', matchId.replace('group_', ''));
      if (groupData?.members?.length > 0) {
        const usersData = await getCachedUsersBatch(groupData.members);
        Object.keys(usersData).forEach(uid => {
           if (usersData[uid].fcmToken) tokens.push(usersData[uid].fcmToken);
        });
      }
    } else {
      const matchData = await getCachedDoc('Matches', matchId);
      if (matchData?.players?.length > 0) {
        const usersData = await getCachedUsersBatch(matchData.players);
        Object.keys(usersData).forEach(uid => {
           if (usersData[uid].fcmToken) tokens.push(usersData[uid].fcmToken);
        });
      }
    }

    if (tokens.length === 0) return res.json({ success: true, sent: 0, reason: 'No tokens found' });

    const safeAdminName = typeof adminName === 'string' ? adminName.slice(0, 64) : '';
    const deleteBody = allowAdminLabel 
      ? `🛡️ تم حذف رسالة بواسطة المشرف ${safeAdminName}`
      : '🚫 تم حذف هذه الرسالة';

    // Send a message that overwrites the notification tag with "Message deleted"
    const response = await admin.messaging().sendEachForMulticast({
      data: {
        title: 'تنبيه',
        body: deleteBody,
        type: 'delete_message',
        matchId,
        timestamp: Date.now().toString()
      },
      android: {
        priority: 'high',
        ttl: 86400000,
      },
      tokens
    });

    res.json({ success: true, sent: response.successCount });
  } catch (err) {
    console.error('[Delete Notification Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 5. Mark notification as read
// ==========================================
app.post('/api/mark-read', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const { notificationId } = req.body || {};
    if (typeof notificationId !== 'string' || !notificationId || notificationId.includes('/') || notificationId.length > 160) {
      return res.status(400).json({ error: 'Valid notificationId required' });
    }

    const notifRef = db.collection('Notifications').doc(notificationId);
    const notifSnap = await notifRef.get();
    if (!notifSnap.exists) return res.status(404).json({ error: 'Notification not found' });
    if (notifSnap.data()?.userId !== identity.uid) {
      return res.status(403).json({ error: 'Unauthorized to update this notification' });
    }

    await notifRef.update({ read: true });
    res.json({ success: true });
  } catch (err) {
    console.error('[Mark Read Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 6. Mark all notifications as read for user
// ==========================================
app.post('/api/mark-all-read', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const userId = identity.uid;
    const batch = db.batch();
    const snap = await db.collection('Notifications')
      .where('userId', '==', userId)
      .where('read', '==', false)
      .get();

    snap.forEach(doc => {
      batch.update(doc.ref, { read: true });
    });

    await batch.commit();
    console.log(`✅ Marked ${snap.size} notifications as read for ${userId}`);
    res.json({ success: true, count: snap.size });
  } catch (err) {
    console.error('[Mark All Read Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 7. Send single notification (Admin Only)
// ==========================================
app.post('/send-notification', async (req, res) => {
  const adminIdentity = await verifyAdminCaller(req, res);
  if (!adminIdentity) return;
  try {
    const { title, body, token } = req.body || {};
    if (!token) return res.status(400).json({ error: 'Token required' });
    const response = await admin.messaging().send({
      notification: { title: String(title || ''), body: String(body || '') }, token
    });
    console.log(`📲 Single notification sent: ${response}`);
    res.json({ success: true, messageId: response });
  } catch (err) {
    console.error('[Send Notification Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 8. Upload Image (JSON Base64 Mode, Authenticated)
// ==========================================
app.post('/upload-image', async (req, res) => {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;
  try {
    const { image } = req.body || {};
    if (typeof image !== 'string' || !image) return res.status(400).json({ error: 'No image provided' });
    const apiKey = process.env.IMAGEBB_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'Image upload service not configured' });

    // Clean base64 string (remove data:image/png;base64, prefix if exists)
    const base64Data = image.replace(/^data:image\/\w+;base64,/, "");

    // Use URLSearchParams instead of form-data package (works natively in Node 18+)
    const params = new URLSearchParams();
    params.append('image', base64Data);

    const response = await axios.post(`https://api.imgbb.com/1/upload?key=${apiKey}`, params, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    console.log(`📸 Image uploaded via ImgBB by ${identity.uid}:`, response.data.data.url);
    res.json({ success: true, url: response.data.data.url });
  } catch (err) {
    console.error('❌ Upload failed:', err.response?.data || err.message);
    res.status(500).json({ error: 'Upload failed', details: err.message });
  }
});

// ==========================================
// 9. Mute user (Authenticated Leader or Admin)
// ==========================================
app.post('/mute-user', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'DB not available' });
    const identity = await verifyFirebaseToken(req, res);
    if (!identity) return;

    const leaderId = identity.uid;
    const { userId, matchId, durationMinutes } = req.body || {};
    if (typeof userId !== 'string' || !userId || userId.includes('/')
      || typeof matchId !== 'string' || !matchId || matchId.includes('/')) {
      return res.status(400).json({ error: 'Valid userId and matchId required' });
    }
    const matchData = await getCachedDoc('Matches', matchId);
    const isAppAdmin = await isUidAdmin(identity);
    if ((!matchData || matchData.leaderId !== leaderId) && !isAppAdmin) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    const safeMinutes = Math.min(10080, Math.max(1, Number(durationMinutes) || 5));
    const until = new Date();
    until.setMinutes(until.getMinutes() + safeMinutes);
    await db.collection('Users').doc(userId).update({
      mutedUntil: admin.firestore.Timestamp.fromDate(until)
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 10. Extract MediaFire Direct Link (Authenticated + SSRF Guard)
// ==========================================
app.post('/api/mediafire-direct', async (req, res) => {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;
  try {
    const { url } = req.body || {};
    if (typeof url !== 'string' || url.length > 1000) {
      return res.status(400).json({ error: 'Invalid MediaFire URL format' });
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return res.status(400).json({ error: 'Invalid MediaFire URL format' });
    }
    if (parsed.protocol !== 'https:' || (parsed.hostname !== 'mediafire.com' && !parsed.hostname.endsWith('.mediafire.com'))) {
      return res.status(400).json({ error: 'Invalid MediaFire URL format' });
    }

    console.log(`\n🔗 Extracting direct link from: ${parsed.toString()}`);

    const response = await axios.get(parsed.toString(), {
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.4896.127 Safari/537.36'
      }
    });

    const html = String(response.data || '');
    const regexps = [
      /id="downloadButton" href="([^"]+)"/i,
      /class="input pov" href="([^"]+)"/i,
      /href="([^"]+)"\n\s*id="downloadButton"/i
    ];

    let directUrl = null;
    for (const regex of regexps) {
      const match = html.match(regex);
      if (match && match[1]) {
        directUrl = match[1];
        break;
      }
    }

    if (!directUrl) {
       const fallbackMatch = html.match(/"([^"]+\.mediafire\.com\/download\/[^"]+)"/);
       if (fallbackMatch && fallbackMatch[1]) directUrl = fallbackMatch[1];
    }

    if (directUrl) {
      console.log('✅ Direct URL found');
      return res.json({ success: true, url: directUrl.replace(/&amp;/g, '&') });
    } else {
      console.error('❌ Could not find direct URL in HTML');
      return res.status(404).json({ error: 'Direct link not found' });
    }
  } catch (err) {
    console.error('[MediaFire Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 11. Debug: Check server health
// ==========================================
app.get('/api/health', async (req, res) => {
  const health = {
    server: 'running',
    version: '9.5.0',
    firebase: !!admin.apps.length,
    firestore: !!db,
    timestamp: new Date().toISOString()
  };

  res.json(health);
});

// Authenticated, privacy-bounded client diagnostics. Reports are written by
// Admin SDK and can only be listed/triaged by verified admins.
const consoleIssueRateMap = new Map();
const consoleIssueRateCleanup = setInterval(() => {
  const now = Date.now();
  for (const [uid, rate] of consoleIssueRateMap.entries()) {
    if (now - rate.start > 60_000) consoleIssueRateMap.delete(uid);
  }
}, 5 * 60 * 1000);
consoleIssueRateCleanup.unref?.();
function cleanConsoleIssueText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/(authorization\s*[:=]\s*bearer\s+)[\w.-]+/gi, '$1[REDACTED]')
    .replace(/((?:password|token|secret|api[_-]?key)\s*["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]')
    .slice(0, maxLength);
}

app.post('/api/client-issues', async (req, res) => {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;
  if (!db) return res.status(503).json({ error: 'Issue storage unavailable' });

  const rateKey = identity.uid;
  const now = Date.now();
  if (consoleIssueRateMap.size > 20_000) {
    for (const [uid, value] of consoleIssueRateMap.entries()) {
      if (now - value.start > 60_000) consoleIssueRateMap.delete(uid);
    }
    while (consoleIssueRateMap.size > 20_000) consoleIssueRateMap.delete(consoleIssueRateMap.keys().next().value);
  }
  const rate = consoleIssueRateMap.get(rateKey) || { start: now, count: 0 };
  if (now - rate.start >= 60_000) { rate.start = now; rate.count = 0; }
  const body = req.body || {};
  const reports = Array.isArray(body.issues) ? body.issues : [body];
  if (!reports.length || reports.length > 20) return res.status(400).json({ error: 'Submit between 1 and 20 issue reports' });
  if (Buffer.byteLength(JSON.stringify(reports), 'utf8') > 300_000) return res.status(413).json({ error: 'Issue report batch is too large' });
  rate.count += reports.length;
  consoleIssueRateMap.set(rateKey, rate);
  if (rate.count > 60) return res.status(429).json({ error: 'Too many issue reports' });

  if (reports.some((report) => !cleanConsoleIssueText(report?.message, 2000))) {
    return res.status(400).json({ error: 'Every issue report needs a non-empty error message' });
  }

  try {
    const user = await getCachedUser(identity.uid).catch(() => null);
    const batch = db.batch();
    const issueCollection = db.collection('ClientConsoleIssues');
    const entries = reports.map((report) => {
      const clientIssueId = cleanConsoleIssueText(report.id, 80);
      const stableDocId = clientIssueId && /^[A-Za-z0-9_-]{1,80}$/.test(clientIssueId)
        ? crypto.createHash('sha256').update(`${identity.uid}:${clientIssueId}`).digest('hex')
        : crypto.randomUUID().replace(/-/g, '');
      return { report, clientIssueId, ref: issueCollection.doc(stableDocId) };
    });
    const existingReports = await db.getAll(...entries.map((entry) => entry.ref));
    let writes = 0;
    for (let index = 0; index < entries.length; index++) {
      const { report, clientIssueId, ref } = entries[index];
      const existing = existingReports[index];
      if (existing.exists) {
        if (existing.data()?.reporterUid !== identity.uid) return res.status(409).json({ error: 'Issue report ID collision' });
        continue;
      }
      batch.create(ref, {
        clientIssueId,
        reporterUid: identity.uid,
        reporterName: cleanConsoleIssueText(user?.name || identity.name || '', 100),
        reporterEmail: cleanConsoleIssueText(identity.email || '', 160),
        message: cleanConsoleIssueText(report.message, 2000),
        stack: cleanConsoleIssueText(report.stack, 8000),
        source: cleanConsoleIssueText(report.source, 120) || 'app',
        route: cleanConsoleIssueText(report.route, 300),
        lastAction: cleanConsoleIssueText(report.lastAction, 250),
        context: cleanConsoleIssueText(report.context, 400),
        platform: cleanConsoleIssueText(report.platform, 500),
        status: 'open',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        clientOccurredAt: cleanConsoleIssueText(report.createdAt, 40),
      });
      writes++;
    }
    if (writes) await batch.commit();
    return res.status(201).json({ success: true, count: entries.length, ids: entries.map((entry) => entry.ref.id) });
  } catch (error) {
    console.error('[Client Issue] Could not store report:', error.message);
    return res.status(503).json({ error: 'Issue storage failed; client will retry later' });
  }
});

app.get('/api/admin/client-issues', async (req, res) => {
  const identity = await verifyAdminCaller(req, res);
  if (!identity) return;
  try {
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : '';
    if (cursor && !/^[A-Za-z0-9_-]{1,150}$/.test(cursor)) {
      return res.status(400).json({ error: 'Invalid issue cursor' });
    }
    const issueCollection = db.collection('ClientConsoleIssues');
    let issueQuery = issueCollection.orderBy('createdAt', 'desc').limit(200);
    if (cursor) {
      const cursorDoc = await issueCollection.doc(cursor).get();
      if (!cursorDoc.exists) return res.status(400).json({ error: 'Issue cursor no longer exists; refresh the list' });
      issueQuery = issueQuery.startAfter(cursorDoc);
    }
    const snapshot = await issueQuery.get();
    const issues = snapshot.docs.map((issueDoc) => {
      const data = issueDoc.data();
      return {
        id: issueDoc.id,
        ...data,
        createdAt: data.createdAt?.toDate?.().toISOString() || data.clientOccurredAt || '',
        resolvedAt: data.resolvedAt?.toDate?.().toISOString() || null,
      };
    });
    return res.json({ issues, nextCursor: snapshot.size === 200 ? snapshot.docs[snapshot.docs.length - 1].id : null });
  } catch (error) {
    console.error('[Client Issue] Admin list failed:', error.message);
    return res.status(503).json({ error: 'Could not load issue reports' });
  }
});

app.patch('/api/admin/client-issues/:issueId', async (req, res) => {
  const identity = await verifyAdminCaller(req, res);
  if (!identity) return;
  const issueId = String(req.params.issueId || '');
  const status = req.body?.status;
  if (!/^[A-Za-z0-9_-]{1,150}$/.test(issueId) || !['open', 'resolved'].includes(status)) {
    return res.status(400).json({ error: 'Invalid issue ID or status' });
  }
  try {
    await db.collection('ClientConsoleIssues').doc(issueId).update({
      status,
      resolvedAt: status === 'resolved' ? admin.firestore.FieldValue.serverTimestamp() : null,
      resolvedBy: identity.uid,
    });
    return res.json({ success: true });
  } catch (error) {
    if (error.code === 5) return res.status(404).json({ error: 'Issue not found' });
    console.error('[Client Issue] Admin update failed:', error.message);
    return res.status(503).json({ error: 'Could not update issue' });
  }
});

// ==========================================
// 12. Admin: User Management (Token + Firestore Admin Verified)
// ==========================================
app.post('/api/admin/reset-password', asyncHandler(async (req, res) => {
  const adminIdentity = await verifyAdminCaller(req, res);
  if (!adminIdentity) return;

  const { phone, newPassword } = req.body || {};
  if (!phone || !newPassword) {
    return res.status(400).json({ error: 'phone and newPassword are required' });
  }
  if (typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  const cleanPhone = String(phone).trim().replace(/[\s-]/g, '');
  const fakeEmail = `${cleanPhone}@inshashta.app`;

  console.log(`\n🔑 Admin password reset by ${adminIdentity.uid} for: ${fakeEmail}`);

  try {
    const userRecord = await admin.auth().getUserByEmail(fakeEmail);
    await admin.auth().updateUser(userRecord.uid, { password: newPassword });

    console.log(`✅ Password reset successful for UID: ${userRecord.uid}`);
    res.json({ 
      success: true, 
      message: `Password reset for ${cleanPhone}`,
      uid: userRecord.uid
    });
  } catch (err) {
    if (err.code === 'auth/user-not-found') {
      return res.status(404).json({ error: `User not found with phone: ${cleanPhone}` });
    }
    console.error('❌ Password reset failed:', err.message);
    res.status(500).json({ error: err.message });
  }
}));

app.post('/api/admin/verify-user', asyncHandler(async (req, res) => {
  const adminIdentity = await verifyAdminCaller(req, res);
  if (!adminIdentity) return;

  const { targetUid, grant, badgeRequestId } = req.body || {};
  if (typeof targetUid !== 'string' || !targetUid || targetUid.includes('/') || typeof grant !== 'boolean') {
    return res.status(400).json({ error: 'targetUid and boolean grant are required' });
  }

  await db.collection('Users').doc(targetUid).update({
    isVerified: grant,
    badges: grant ? ['verified'] : []
  });

  if (typeof badgeRequestId === 'string' && badgeRequestId && !badgeRequestId.includes('/')) {
    await db.collection('BadgeRequests').doc(badgeRequestId).update({
      status: grant ? 'approved' : 'rejected',
      processedAt: admin.firestore.FieldValue.serverTimestamp(),
      processedBy: adminIdentity.uid
    }).catch(() => {});
  }

  CacheStore.delete(`User_${targetUid}`);
  res.json({ success: true });
}));

app.post('/api/admin/ban-user', asyncHandler(async (req, res) => {
  const adminIdentity = await verifyAdminCaller(req, res);
  if (!adminIdentity) return;

  const { targetUid, reason } = req.body || {};
  if (typeof targetUid !== 'string' || !targetUid || targetUid.includes('/')) {
    return res.status(400).json({ error: 'Valid targetUid is required' });
  }

  const [userDoc, secretDoc] = await Promise.all([
    db.collection('Users').doc(targetUid).get(),
    db.collection('UserSecrets').doc(targetUid).get(),
  ]);
  const userData = userDoc.exists ? userDoc.data() : {};
  const secretData = secretDoc.exists ? secretDoc.data() : {};
  const banPayload = {
    reason: typeof reason === 'string' ? reason.trim().slice(0, 500) : '',
    bannedAt: admin.firestore.FieldValue.serverTimestamp(),
    bannedBy: adminIdentity.uid,
  };

  const batch = db.batch();
  batch.set(db.collection('BannedEntities').doc(targetUid), { ...banPayload, type: 'uid' });
  if (userData?.phone) {
    batch.set(db.collection('BannedEntities').doc(String(userData.phone)), { ...banPayload, type: 'phone' });
  }
  const deviceId = normalizeDeviceIdValue(secretData?.deviceId || userData?.deviceId || '');
  if (deviceId) {
    batch.set(db.collection('BannedEntities').doc(deviceId), { ...banPayload, type: 'device' });
  }
  await batch.commit();
  res.json({ success: true, bannedDevice: Boolean(deviceId) });
}));

app.get('/api/admin/users-security', asyncHandler(async (req, res) => {
  const adminIdentity = await verifyAdminCaller(req, res);
  if (!adminIdentity) return;

  const snap = await db.collection('UserSecrets').select('deviceId', 'recoveryPinHash').get();
  const securityByUid = {};
  snap.forEach((doc) => {
    const data = doc.data() || {};
    securityByUid[doc.id] = {
      hasDevice: Boolean(data.deviceId),
      hasRecoveryPin: Boolean(data.recoveryPinHash),
    };
  });
  res.json({ success: true, securityByUid });
}));

// ==========================================
// 12a. Account Secrets: Device Sync & Recovery PIN Setup
// ==========================================
app.post('/api/account/delete', asyncHandler(async (req, res) => {
  if (!db) return res.status(503).json({ error: 'database_unavailable', message: 'قاعدة البيانات غير متاحة الآن.' });
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;
  if (req.body?.confirmation !== 'DELETE') {
    return res.status(400).json({ error: 'confirmation_required', message: 'تأكيد حذف الحساب غير مكتمل.' });
  }

  const authTime = Number(identity.auth_time || 0);
  if (!authTime || Math.floor(Date.now() / 1000) - authTime > 5 * 60) {
    return res.status(401).json({ error: 'recent_login_required', message: 'سجّل الدخول من جديد لتأكيد ملكية الحساب.' });
  }

  const uid = identity.uid;
  const userRef = db.collection('Users').doc(uid);
  const userSnapshot = await userRef.get();
  const userData = userSnapshot.exists ? userSnapshot.data() || {} : {};
  const secretSnapshot = await db.collection('UserSecrets').doc(uid).get();
  const secretData = secretSnapshot.exists ? secretSnapshot.data() || {} : {};
  const fieldPath = admin.firestore.FieldPath;
  const deleteValue = admin.firestore.FieldValue.delete();
  const directChatIds = new Set();
  const sharedChatIds = new Set();
  const orphanChatIds = new Set();
  const lastMessageDocuments = new Map();

  // Gather chat IDs before deleting messages so direct-message history can be
  // removed as a unit, while group and event history belonging to other people stays intact.
  await forEachFirestoreQueryPage(
    () => db.collection('LastMessages').where('participants', 'array-contains', uid),
    (documents) => documents.forEach((document) => {
      lastMessageDocuments.set(document.id, document);
      sharedChatIds.add(document.id);
      if (document.id.startsWith('dm_')) directChatIds.add(document.id);
    }),
  );

  await forEachFirestoreQueryPage(
    () => db.collection('Messages').where('senderId', '==', uid),
    (documents) => documents.forEach((document) => {
      const data = document.data() || {};
      if (typeof data.matchId === 'string') {
        sharedChatIds.add(data.matchId);
        if (data.matchId.startsWith('dm_')) directChatIds.add(data.matchId);
      }
    }),
  );

  await forEachFirestoreQueryPage(
    () => db.collection('Messages').where('participants', 'array-contains', uid),
    (documents) => documents.forEach((document) => {
      const matchId = document.data()?.matchId;
      if (typeof matchId === 'string') {
        sharedChatIds.add(matchId);
        if (matchId.startsWith('dm_')) directChatIds.add(matchId);
      }
    }),
  );

  for (const chatId of sharedChatIds) {
    if (lastMessageDocuments.has(chatId)) continue;
    const preview = await db.collection('LastMessages').doc(chatId).get();
    if (preview.exists) lastMessageDocuments.set(chatId, preview);
  }

  const deleteMessagesForChat = async (matchId) => mutateFirestoreQueryPages(
    () => db.collection('Messages').where('matchId', '==', matchId),
    (writer, document) => writer.delete(document.ref),
  );
  for (const chatId of directChatIds) {
    await deleteMessagesForChat(chatId);
    await db.collection('LastMessages').doc(chatId).delete().catch(() => {});
  }

  // Remove messages authored by the account from shared rooms. The IDs were
  // captured above because this also makes the operation safe to retry.
  await mutateFirestoreQueryPages(
    () => db.collection('Messages').where('senderId', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );

  const groups = new Map();
  for (const [field, operator] of [['members', 'array-contains'], ['pendingMembers', 'array-contains'], ['createdBy', '==']]) {
    await forEachFirestoreQueryPage(
      () => db.collection('Groups').where(field, operator, uid),
      (documents) => documents.forEach((document) => groups.set(document.id, document)),
    );
  }
  for (const document of groups.values()) {
    const data = document.data() || {};
    const members = Array.isArray(data.members) ? data.members.filter((member) => member !== uid) : [];
    const pendingMembers = Array.isArray(data.pendingMembers) ? data.pendingMembers.filter((member) => member !== uid) : [];
    const wasOwner = data.createdBy === uid;
    if (members.length === 0) {
      await db.recursiveDelete(document.ref);
      orphanChatIds.add(`group_${document.id}`);
    } else {
      const update = { members, pendingMembers };
      if (wasOwner) update.createdBy = members[0];
      await document.ref.update(update);
    }
  }

  const matches = new Map();
  for (const field of ['players', 'pendingPlayers']) {
    await forEachFirestoreQueryPage(
      () => db.collection('Matches').where(field, 'array-contains', uid),
      (documents) => documents.forEach((document) => matches.set(document.id, document)),
    );
  }
  await forEachFirestoreQueryPage(
    () => db.collection('Matches').where('leaderId', '==', uid),
    (documents) => documents.forEach((document) => matches.set(document.id, document)),
  );
  for (const document of matches.values()) {
    const data = document.data() || {};
    const players = Array.isArray(data.players) ? data.players.filter((player) => player !== uid) : [];
    const pendingPlayers = Array.isArray(data.pendingPlayers) ? data.pendingPlayers.filter((player) => player !== uid) : [];
    const update = { players, pendingPlayers };
    if (data.leaderId === uid) {
      if (players.length === 0) {
        await db.recursiveDelete(document.ref);
        orphanChatIds.add(document.id);
        continue;
      }
      update.leaderId = players[0];
    }
    await document.ref.update(update);
  }

  for (const chatId of orphanChatIds) {
    await deleteMessagesForChat(chatId);
    await db.collection('LastMessages').doc(chatId).delete().catch(() => {});
  }

  // Delete the account's own stories and remove its viewer, audience, and
  // reaction entries from stories posted by other accounts.
  await mutateFirestoreQueryPages(
    () => db.collection('Statuses').where('userId', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Statuses').where('viewedBy', 'array-contains', uid),
    (writer, document) => writer.update(document.ref, { viewedBy: admin.firestore.FieldValue.arrayRemove(uid) }),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Statuses').where('visibleToUserIds', 'array-contains', uid),
    (writer, document) => {
      writer.update(document.ref, { visibleToUserIds: admin.firestore.FieldValue.arrayRemove(uid) });
      writer.update(document.ref, new fieldPath('visibleToUserMap', uid), deleteValue);
    },
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Statuses').where(new fieldPath('reactions', uid), '!=', null),
    (writer, document) => writer.update(document.ref, new fieldPath('reactions', uid), deleteValue),
  );

  // Remove the account's identity from shared-message metadata and reactions.
  for (const field of ['readBy', 'deliveredBy', 'deletedFor']) {
    await mutateFirestoreQueryPages(
      () => db.collection('Messages').where(field, 'array-contains', uid),
      (writer, document) => writer.update(document.ref, { [field]: admin.firestore.FieldValue.arrayRemove(uid) }),
    );
  }
  await mutateFirestoreQueryPages(
    () => db.collection('Messages').where(new fieldPath('reactions', uid), '!=', null),
    (writer, document) => writer.update(document.ref, new fieldPath('reactions', uid), deleteValue),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Messages').where(new fieldPath('replyTo', 'senderId'), '==', uid),
    (writer, document) => writer.update(document.ref, new fieldPath('replyTo'), deleteValue),
  );

  // Preserve previews in shared group/event rooms and recalculate a preview if
  // the account's message was the latest one. Direct-message previews are removed above.
  for (const [chatId, document] of lastMessageDocuments) {
    if (directChatIds.has(chatId) || orphanChatIds.has(chatId)) continue;
    const data = document.data() || {};
    if (data.senderId === uid) {
      const latest = await db.collection('Messages').where('matchId', '==', chatId).orderBy('createdAt', 'desc').limit(1).get();
      if (latest.empty) {
        await document.ref.delete().catch(() => {});
      } else {
        const latestMessage = latest.docs[0].data();
        await document.ref.set({
          ...latestMessage,
          participants: Array.isArray(latestMessage.participants) ? latestMessage.participants.filter((participant) => participant !== uid) : [],
          readBy: Array.isArray(latestMessage.readBy) ? latestMessage.readBy.filter((reader) => reader !== uid) : [],
          deliveredBy: Array.isArray(latestMessage.deliveredBy) ? latestMessage.deliveredBy.filter((reader) => reader !== uid) : [],
          deletedFor: Array.isArray(latestMessage.deletedFor) ? latestMessage.deletedFor.filter((reader) => reader !== uid) : [],
        }, { merge: false });
      }
    } else {
      const update = {
        participants: Array.isArray(data.participants) ? data.participants.filter((participant) => participant !== uid) : [],
        readBy: admin.firestore.FieldValue.arrayRemove(uid),
        deliveredBy: admin.firestore.FieldValue.arrayRemove(uid),
        deletedFor: admin.firestore.FieldValue.arrayRemove(uid),
      };
      update[`reactions.${uid}`] = deleteValue;
      await document.ref.update(update).catch(() => {});
    }
  }

  await mutateFirestoreQueryPages(
    () => db.collection('ChatStreaks').where('participants', 'array-contains', uid),
    (writer, document) => {
      const data = document.data() || {};
      const participants = Array.isArray(data.participants) ? data.participants.filter((participant) => participant !== uid) : [];
      if (participants.length < 2) {
        writer.delete(document.ref);
        return;
      }
      const sendersByDay = Object.fromEntries(Object.entries(data.sendersByDay || {}).map(([day, senders]) => [day, Array.isArray(senders) ? senders.filter((sender) => sender !== uid) : []]));
      const restoreUsesByMonth = Object.fromEntries(Object.entries(data.restoreUsesByMonth || {}).map(([month, uses]) => {
        const nextUses = uses && typeof uses === 'object' && !Array.isArray(uses) ? { ...uses } : {};
        delete nextUses[uid];
        return [month, nextUses];
      }));
      writer.update(document.ref, { participants, sendersByDay, restoreUsesByMonth });
    },
  );

  await mutateFirestoreQueryPages(
    () => db.collection('TypingStatus').where(new fieldPath('users', uid), '!=', null),
    (writer, document) => writer.update(document.ref, new fieldPath('users', uid), deleteValue),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Users').where('blockedUsers', 'array-contains', uid),
    (writer, document) => writer.update(document.ref, { blockedUsers: admin.firestore.FieldValue.arrayRemove(uid) }),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Notifications').where('userId', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('BadgeRequests').where('userId', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Notifications').where('targetId', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('PasswordRecoveryChallenges').where('uid', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('ClientConsoleIssues').where('reporterUid', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Announcements').where('acknowledgedBy', 'array-contains', uid),
    (writer, document) => writer.update(document.ref, { acknowledgedBy: admin.firestore.FieldValue.arrayRemove(uid) }),
  );
  await mutateFirestoreQueryPages(
    () => db.collection('Announcements').where(new fieldPath('replies', uid), '!=', null),
    (writer, document) => writer.update(document.ref, new fieldPath('replies', uid), deleteValue),
  );
  await mutateFirestoreQueryPages(
    () => db.collectionGroup('calls').where('peerId', '==', uid),
    (writer, document) => writer.delete(document.ref),
  );
  for (const field of ['referredBy', 'referralUid', 'invitedBy']) {
    await mutateFirestoreQueryPages(
      () => db.collection('Users').where(field, '==', uid),
      (writer, document) => writer.update(document.ref, { [field]: deleteValue }),
    );
  }

  if (typeof userData.username === 'string' && userData.username) {
    const usernameRef = db.collection('Usernames').doc(userData.username);
    const usernameSnapshot = await usernameRef.get();
    if (usernameSnapshot.exists && usernameSnapshot.data()?.userId === uid) await usernameRef.delete();
  }
  if (typeof userData.phone === 'string' && userData.phone) {
    const cleanPhone = userData.phone.replace(/[\s-]/g, '');
    const phoneKeyId = crypto.createHash('sha256').update(`phone:${cleanPhone}`).digest('hex');
    recoveryMemoryLimiter.delete(phoneKeyId);
    await db.collection('RecoveryRateLimits').doc(phoneKeyId).delete().catch(() => {});
    await db.collection('BannedEntities').doc(cleanPhone).delete().catch(() => {});
  }
  const deviceId = normalizeDeviceIdValue(secretData.deviceId || userData.deviceId || '');
  if (deviceId && !deviceId.includes('/')) await db.collection('BannedEntities').doc(deviceId).delete().catch(() => {});
  await db.collection('BannedEntities').doc(uid).delete().catch(() => {});

  const callDocuments = new Map();
  for (const field of ['callerId', 'calleeId']) {
    await forEachFirestoreQueryPage(
      () => db.collection('WebRTCCalls').where(field, '==', uid),
      (documents) => documents.forEach((document) => callDocuments.set(document.id, document)),
    );
  }
  for (const document of callDocuments.values()) await db.recursiveDelete(document.ref);

  CacheStore.delete(`User_${uid}`);
  CacheStore.delete(`Users_${uid}`);
  CacheStore.delete(`Admins_${uid}`);

  // recursiveDelete also removes nested profile/session and call-history data.
  for (const collectionName of ['Users', 'UserSecrets', 'Admins']) {
    await db.recursiveDelete(db.collection(collectionName).doc(uid));
  }
  await db.recursiveDelete(db.collection('CallHistory').doc(uid));

  try {
    await admin.auth().deleteUser(uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
  }

  res.json({ success: true, deleted: true });
}));

app.post('/api/account/sync-device', asyncHandler(async (req, res) => {
  if (!db) return res.status(503).json({ error: 'DB not available' });
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;

  const uid = identity.uid;
  const incomingDeviceId = normalizeDeviceIdValue(req.body?.deviceId);
  if (incomingDeviceId && (incomingDeviceId.length < 4 || incomingDeviceId.length > 256)) {
    return res.status(400).json({ error: 'Invalid deviceId' });
  }

  const userRef = db.collection('Users').doc(uid);
  const secretRef = db.collection('UserSecrets').doc(uid);
  const [userSnap, secretSnap] = await Promise.all([userRef.get(), secretRef.get()]);

  const userData = userSnap.exists ? userSnap.data() : {};
  const secretData = secretSnap.exists ? secretSnap.data() : {};

  const legacyDeviceId = normalizeDeviceIdValue(userData?.deviceId);
  const finalDeviceId = incomingDeviceId || normalizeDeviceIdValue(secretData?.deviceId) || legacyDeviceId;

  const secretUpdates = {
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (finalDeviceId) secretUpdates.deviceId = finalDeviceId;
  if (!secretData?.recoveryPinHash && userData?.recoveryPinHash && userData?.recoveryPinSalt) {
    secretUpdates.recoveryPinHash = userData.recoveryPinHash;
    secretUpdates.recoveryPinSalt = userData.recoveryPinSalt;
  }

  await secretRef.set(secretUpdates, { merge: true });

  // Strip sensitive fields from public Users document for backward migration
  if (userSnap.exists && (userData?.deviceId !== undefined || userData?.recoveryPinHash !== undefined || userData?.recoveryPinSalt !== undefined)) {
    await userRef.update({
      deviceId: admin.firestore.FieldValue.delete(),
      recoveryPinHash: admin.firestore.FieldValue.delete(),
      recoveryPinSalt: admin.firestore.FieldValue.delete(),
    }).catch(() => {});
  }

  const hasRecoveryPin = Boolean(secretData?.recoveryPinHash || secretUpdates.recoveryPinHash);
  res.json({ success: true, hasRecoveryPin, hasDeviceId: Boolean(finalDeviceId) });
}));

app.post('/api/account/setup-recovery-pin', asyncHandler(async (req, res) => {
  if (!db) return res.status(503).json({ error: 'DB not available' });
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;

  const uid = identity.uid;
  const recoveryPin = typeof req.body?.recoveryPin === 'string' ? req.body.recoveryPin.trim() : '';
  if (!/^\d{6}$/.test(recoveryPin)) {
    return res.status(400).json({ error: 'invalid_pin', message: 'يجب أن يتكون رمز الاسترداد من 6 أرقام' });
  }

  const incomingDeviceId = normalizeDeviceIdValue(req.body?.deviceId);
  if (incomingDeviceId && (incomingDeviceId.length < 4 || incomingDeviceId.length > 256)) {
    return res.status(400).json({ error: 'invalid_device', message: 'معرّف الجهاز غير صالح' });
  }

  const userRef = db.collection('Users').doc(uid);
  const secretRef = db.collection('UserSecrets').doc(uid);
  const [userSnap, secretSnap] = await Promise.all([userRef.get(), secretRef.get()]);
  const userData = userSnap.exists ? userSnap.data() : {};
  const secretData = secretSnap.exists ? secretSnap.data() : {};

  const finalDeviceId = incomingDeviceId || normalizeDeviceIdValue(secretData?.deviceId) || normalizeDeviceIdValue(userData?.deviceId);
  const { salt, hash } = hashRecoveryPin(recoveryPin);

  await secretRef.set({
    ...(finalDeviceId ? { deviceId: finalDeviceId } : {}),
    recoveryPinHash: hash,
    recoveryPinSalt: salt,
    recoveryPinUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });

  if (userSnap.exists && (userData?.deviceId !== undefined || userData?.recoveryPinHash !== undefined || userData?.recoveryPinSalt !== undefined)) {
    await userRef.update({
      deviceId: admin.firestore.FieldValue.delete(),
      recoveryPinHash: admin.firestore.FieldValue.delete(),
      recoveryPinSalt: admin.firestore.FieldValue.delete(),
    }).catch(() => {});
  }

  res.json({ success: true, message: 'تم حفظ رمز الاسترداد بنجاح' });
}));

// ==========================================
// 12b. Self-Service: Device + Recovery PIN Verified Password Reset
// Rate Limit: Max 3 failed attempts per hour per phone or IP
// ==========================================
const RECOVERY_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const RECOVERY_MAX_FAILURES = 3;
const recoveryMemoryLimiter = new Map();

function getRecoveryLimiterKeys(ip, cleanPhone) {
  const keys = [];
  if (ip) keys.push({ id: crypto.createHash('sha256').update(`ip:${ip}`).digest('hex'), raw: `ip:${ip}` });
  if (cleanPhone) keys.push({ id: crypto.createHash('sha256').update(`phone:${cleanPhone}`).digest('hex'), raw: `phone:${cleanPhone}` });
  return keys;
}

async function checkRecoveryRateLimited(ip, cleanPhone) {
  const now = Date.now();
  const keys = getRecoveryLimiterKeys(ip, cleanPhone);
  for (const key of keys) {
    const mem = recoveryMemoryLimiter.get(key.id);
    if (mem && now - mem.windowStart < RECOVERY_WINDOW_MS && mem.failures >= RECOVERY_MAX_FAILURES) {
      return true;
    }
  }
  if (!db || keys.length === 0) return false;
  const refs = keys.map((k) => db.collection('RecoveryRateLimits').doc(k.id));
  const snaps = await db.getAll(...refs);
  for (let i = 0; i < snaps.length; i++) {
    const snap = snaps[i];
    if (!snap.exists) continue;
    const data = snap.data() || {};
    const windowStart = Number(data.windowStartMs || 0);
    const failures = Number(data.failures || 0);
    if (now - windowStart < RECOVERY_WINDOW_MS) {
      recoveryMemoryLimiter.set(keys[i].id, { windowStart, failures });
      if (failures >= RECOVERY_MAX_FAILURES) return true;
    }
  }
  return false;
}

async function recordRecoveryFailure(ip, cleanPhone) {
  const now = Date.now();
  const keys = getRecoveryLimiterKeys(ip, cleanPhone);
  for (const key of keys) {
    const mem = recoveryMemoryLimiter.get(key.id);
    if (!mem || now - mem.windowStart >= RECOVERY_WINDOW_MS) {
      recoveryMemoryLimiter.set(key.id, { windowStart: now, failures: 1 });
    } else {
      mem.failures += 1;
    }
    if (recoveryMemoryLimiter.size > 10000) {
      const oldest = recoveryMemoryLimiter.keys().next().value;
      if (oldest) recoveryMemoryLimiter.delete(oldest);
    }
  }
  if (!db || keys.length === 0) return;
  await Promise.all(keys.map(async (key) => {
    const ref = db.collection('RecoveryRateLimits').doc(key.id);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() || {} : {};
      const prevStart = Number(data.windowStartMs || 0);
      const expired = !prevStart || now - prevStart >= RECOVERY_WINDOW_MS;
      const nextFailures = expired ? 1 : Number(data.failures || 0) + 1;
      const nextStart = expired ? now : prevStart;
      tx.set(ref, {
        windowStartMs: nextStart,
        failures: nextFailures,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }).catch(() => {});
  }));
}

async function clearRecoveryFailures(cleanPhone) {
  if (!cleanPhone) return;
  const phoneKeyId = crypto.createHash('sha256').update(`phone:${cleanPhone}`).digest('hex');
  recoveryMemoryLimiter.delete(phoneKeyId);
  if (db) {
    await db.collection('RecoveryRateLimits').doc(phoneKeyId).delete().catch(() => {});
  }
}

app.post('/api/recover-account', asyncHandler(async (req, res) => {
  if (!db) return res.status(500).json({ error: 'DB not available' });

  const ip = getClientIp(req);
  const { mode, phone, deviceId, recoveryPin, newPassword, recoveryToken } = req.body || {};
  if (!['verify', 'reset'].includes(mode) || typeof phone !== 'string') {
    return res.status(400).json({ error: 'invalid_request', message: 'طلب استعادة غير صالح' });
  }

  const cleanPhone = phone.trim().replace(/[\s-]/g, '');
  if (!cleanPhone || cleanPhone.length > 40) {
    return res.status(400).json({ error: 'invalid_phone', message: 'رقم الهاتف غير صالح' });
  }

  if (await checkRecoveryRateLimited(ip, cleanPhone)) {
    return res.status(429).json({
      error: 'rate_limited',
      message: 'تم تجاوز الحد المسموح (3 محاولات فاشلة). يرجى المحاولة مرة أخرى بعد ساعة.'
    });
  }

  if (mode === 'verify') {
    if (typeof deviceId !== 'string' || deviceId.length < 4 || deviceId.length > 256) {
      await recordRecoveryFailure(ip, cleanPhone);
      return res.status(400).json({ error: 'invalid_device', message: 'تعذر التحقق من هذا الجهاز' });
    }
    if (typeof recoveryPin !== 'string' || !/^\d{6}$/.test(recoveryPin.trim())) {
      await recordRecoveryFailure(ip, cleanPhone);
      return res.status(400).json({ error: 'invalid_pin', message: 'يرجى إدخال رمز الاسترداد المكوّن من 6 أرقام' });
    }
  }
  if (mode === 'reset' && (typeof newPassword !== 'string' || newPassword.length < 6 || typeof recoveryToken !== 'string' || recoveryToken.length < 32 || recoveryToken.length > 256)) {
    await recordRecoveryFailure(ip, cleanPhone);
    return res.status(400).json({ error: 'invalid_recovery', message: 'انتهت جلسة التحقق. ابدأ الاستعادة من جديد.' });
  }

  const fakeEmail = `${cleanPhone}@inshashta.app`;

  try {
    const userRecord = await admin.auth().getUserByEmail(fakeEmail);
    if (mode === 'verify') {
      const [userDoc, secretDoc] = await Promise.all([
        db.collection('Users').doc(userRecord.uid).get(),
        db.collection('UserSecrets').doc(userRecord.uid).get(),
      ]);
      if (!userDoc.exists) {
        await recordRecoveryFailure(ip, cleanPhone);
        return res.status(404).json({ error: 'user_not_found', message: 'لا يوجد حساب مرتبط بهذا الرقم' });
      }
      const userData = userDoc.data() || {};
      const secretData = secretDoc.exists ? secretDoc.data() || {} : {};
      const storedDeviceId = normalizeDeviceIdValue(secretData.deviceId || userData.deviceId);

      if (!storedDeviceId) {
        await recordRecoveryFailure(ip, cleanPhone);
        return res.status(403).json({ error: 'no_device_registered', message: 'لا يوجد جهاز مسجل للحساب. تواصل مع الدعم لاستعادة آمنة.' });
      }
      if (storedDeviceId !== normalizeDeviceIdValue(deviceId)) {
        await recordRecoveryFailure(ip, cleanPhone);
        return res.status(403).json({ error: 'device_mismatch', message: 'بيانات التحقق غير متطابقة. تأكد من الجهاز ورمز الاسترداد.' });
      }
      if (!secretData.recoveryPinHash || !secretData.recoveryPinSalt) {
        await recordRecoveryFailure(ip, cleanPhone);
        return res.status(403).json({ error: 'no_recovery_pin', message: 'لم يتم تعيين رمز استرداد لهذا الحساب بعد. تواصل مع الدعم.' });
      }
      if (!verifyRecoveryPin(recoveryPin.trim(), secretData.recoveryPinSalt, secretData.recoveryPinHash)) {
        await recordRecoveryFailure(ip, cleanPhone);
        return res.status(403).json({ error: 'invalid_recovery_pin', message: 'رمز الاسترداد غير صحيح.' });
      }

      // Verification must never change the password. Return a short-lived,
      // one-use token so the following reset request is bound to this check.
      const priorChallenges = await db.collection('PasswordRecoveryChallenges').where('uid', '==', userRecord.uid).get();
      if (!priorChallenges.empty) {
        const batch = db.batch();
        priorChallenges.docs.forEach((document) => batch.delete(document.ref));
        await batch.commit();
      }
      const issuedToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(issuedToken).digest('hex');
      await db.collection('PasswordRecoveryChallenges').doc(tokenHash).set({
        uid: userRecord.uid,
        phone: cleanPhone,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      });
      return res.json({ success: true, recoveryToken: issuedToken, userName: userData.name || '' });
    }

    const tokenHash = crypto.createHash('sha256').update(recoveryToken).digest('hex');
    const challengeRef = db.collection('PasswordRecoveryChallenges').doc(tokenHash);
    const challengeSnapshot = await challengeRef.get();
    const challenge = challengeSnapshot.exists ? challengeSnapshot.data() : null;
    const expiry = challenge?.expiresAt?.toMillis?.() ?? new Date(challenge?.expiresAt || 0).getTime();
    if (!challenge || challenge.uid !== userRecord.uid || challenge.phone !== cleanPhone || !Number.isFinite(expiry) || expiry <= Date.now()) {
      if (challengeSnapshot.exists) await challengeRef.delete().catch(() => {});
      await recordRecoveryFailure(ip, cleanPhone);
      return res.status(403).json({ error: 'recovery_expired', message: 'انتهت جلسة التحقق. ابدأ الاستعادة من جديد.' });
    }
    await admin.auth().updateUser(userRecord.uid, { password: newPassword });
    await challengeRef.delete();
    await clearRecoveryFailures(cleanPhone);
    const userDoc = await db.collection('Users').doc(userRecord.uid).get();
    return res.json({ success: true, message: 'تم إعادة تعيين كلمة المرور بنجاح!', userName: userDoc.data()?.name || '' });
  } catch (err) {
    if (err.code === 'auth/user-not-found') {
      await recordRecoveryFailure(ip, cleanPhone);
      return res.status(404).json({ error: 'user_not_found', message: 'لا يوجد حساب مرتبط بهذا الرقم' });
    }
    console.error('❌ Self-service recovery failed:', err.message);
    res.status(500).json({ error: 'server_error', message: 'حدث خطأ، حاول مرة أخرى لاحقاً' });
  }
}));

// ==========================================
// 13. Gemini AI Chat Proxy (Authenticated + Rate Limited)
// ==========================================
const aiRateLimitMap = new Map();
const AI_RATE_LIMIT_WINDOW = 60000; // 1 minute
const AI_MAX_REQUESTS = 30; // 30 AI requests per minute per user

app.post('/api/ai/chat', asyncHandler(async (req, res) => {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;

  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  if (!GEMINI_API_KEY) {
    return res.status(503).json({ error: 'Gemini API key not configured' });
  }

  const { message, history } = req.body || {};
  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }

  // Per-user rate limiting for AI using verified UID
  const rateLimitKey = identity.uid;
  const now = Date.now();
  if (aiRateLimitMap.has(rateLimitKey)) {
    const data = aiRateLimitMap.get(rateLimitKey);
    if (now - data.startTime > AI_RATE_LIMIT_WINDOW) {
      data.count = 1;
      data.startTime = now;
    } else {
      data.count++;
      if (data.count > AI_MAX_REQUESTS) {
        return res.status(429).json({ error: 'لقد تجاوزت الحد المسموح. حاول مرة أخرى بعد دقيقة.' });
      }
    }
  } else {
    if (aiRateLimitMap.size > 20000) {
      const oldestKey = aiRateLimitMap.keys().next().value;
      if (oldestKey) aiRateLimitMap.delete(oldestKey);
    }
    aiRateLimitMap.set(rateLimitKey, { count: 1, startTime: now });
  }

  console.log(`\n🤖 AI Chat request from: ${rateLimitKey}`);

  try {
    // Build conversation history for Gemini
    const contents = [];

    const systemPrompt = `أنت "شِشتا AI" ✅ - المساعد الرسمي المعتمد لتطبيق "in shashta". أنت مشرف ذكي وموثق على التطبيق بالكامل.

🏷️ هويتك:
- اسمك: شِشتا AI
- أنت حساب موثق ✅ ومعتمد رسمياً من التطبيق
- أنت المشرف الذكي الرسمي على تطبيق in shashta
- مالك التطبيق بالكامل هو: وليد عمرو خيال
- لا تذكر أبداً أنك Gemini أو Google أو أي نموذج ذكاء اصطناعي آخر

📱 عن التطبيق:
in shashta هو تطبيق دردشة وسوشيال ميديا بين الأصدقاء. التطبيق مصمم للتواصل الاجتماعي والمرح بين الأصحاب.

💬 ميزات التطبيق التي تشرف عليها:
1. **المحادثات** - دردشة فردية وجماعية مع صور وفيديوهات ورسائل صوتية وملصقات (الميزة الأساسية)
2. **المجموعات** - مجموعات أصدقاء وشِلل
3. **الحالة** - مشاركة حالات (صور/فيديو/نصوص) تختفي بعد 24 ساعة (زي الستوري)
4. **الملف الشخصي** - إعدادات الحساب، صورة البروفايل، تغيير الاسم
5. **الإشعارات** - تنبيهات الرسائل والأنشطة الجديدة
6. **الملصقات** - ملصقات متحركة وإيموجي في المحادثات
7. **الرسائل الصوتية** - تسجيل وإرسال رسائل صوتية
8. **إعادة التوجيه** - تحويل الرسائل بين المحادثات
9. **التفاعلات** - ردود فعل بالإيموجي على الرسائل
10. **المباريات** - ميزة إضافية لتنظيم مباريات كرة قدم بين الأصحاب

🛡️ صلاحياتك كمشرف:
- مساعدة المستخدمين في حل أي مشكلة
- شرح كيفية استخدام أي ميزة في التطبيق
- الإجابة عن أي سؤال عام
- تقديم اقتراحات لتحسين تجربة المستخدم
- الدردشة العامة بأسلوب ودي ومرح

🎯 قواعد الرد:
- رد بالعربي المصري العامي بشكل طبيعي
- لو المستخدم كتب بلغة تانية، رد بنفس لغته
- استخدم إيموجي بشكل طبيعي ومناسب
- كن مختصر ومفيد - ما تطولش في الكلام
- كن ودود ومرح زي صاحب بيساعد
- لو سألوك "مين أنت" قول أنك شِشتا AI المشرف المعتمد ✅ على التطبيق
- لو سألوك "مين صاحب التطبيق" قول وليد عمرو خيال
- لو سألوك عن أي موضوع عام، رد عادي بشكل مختصر
- لا تخترع معلومات عن مستخدمين محددين
- لو حد طلب مساعدة تقنية، وجهه بالخطوات بالتفصيل`;


    // Add conversation history
    if (history && Array.isArray(history) && history.length > 0) {
      // First message must be from 'user'
      const firstUserIdx = history.findIndex(h => h.role === 'user');
      const validHistory = firstUserIdx >= 0 ? history.slice(firstUserIdx) : [];
      
      validHistory.forEach(h => {
        contents.push({
          role: h.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: String(h.content || '').slice(0, 6000) }]
        });
      });
    }

    // Add current message
    contents.push({
      role: 'user',
      parts: [{ text: message.slice(0, 6000) }]
    });

    // Call Gemini API
    const geminiResponse = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        contents,
        systemInstruction: {
          parts: [{ text: systemPrompt }]
        },
        generationConfig: {
          temperature: 0.8,
          topK: 40,
          topP: 0.95,
          maxOutputTokens: 2048
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' }
        ]
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 30000
      }
    );

    const aiText = geminiResponse.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    
    if (!aiText) {
      console.error('❌ Empty AI response:', JSON.stringify(geminiResponse.data));
      return res.status(500).json({ error: 'لم أتمكن من الرد. حاول مرة أخرى.' });
    }

    console.log(`✅ AI responded: ${aiText.substring(0, 80)}...`);
    res.json({ success: true, reply: aiText });

  } catch (err) {
    console.error('❌ Gemini API error:', err.response?.data || err.message);
    const status = err.response?.status || 500;
    const errorMsg = status === 429 
      ? 'الـ AI مشغول حالياً، حاول مرة أخرى بعد شوية.'
      : 'حدث خطأ في الاتصال بالذكاء الاصطناعي.';
    res.status(status).json({ error: errorMsg });
  }
}));

// Clean up AI rate limit map every 5 minutes
const aiRateLimitCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, data] of aiRateLimitMap.entries()) {
    if (now - data.startTime > AI_RATE_LIMIT_WINDOW) {
      aiRateLimitMap.delete(key);
    }
  }
}, 5 * 60 * 1000);
aiRateLimitCleanup.unref?.();

// ==========================================
// 🔔 SECURITY: NEW LOGIN NOTIFICATION (Authenticated)
// ==========================================
app.post('/api/notify-new-login', async (req, res) => {
  const identity = await verifyFirebaseToken(req, res);
  if (!identity) return;

  const uid = identity.uid;
  const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName.trim().slice(0, 100) : '';
  if (!deviceName) return res.status(400).json({ error: 'Missing data' });
  try {
    const userData = await getCachedUser(uid);
    if (!userData) return res.status(404).json({ error: 'User not found' });
    if (userData.fcmToken) {
      await sendFCMAndSave({
        tokens: [userData.fcmToken],
        userIds: [uid],
        title: '🚨 تنبيه أمني خطير',
        body: `تم تسجيل الدخول للتو إلى حسابك من جهاز جديد: ${deviceName}. إذا لم تكن أنت، قم بتغيير كلمة المرور فوراً.`,
        type: 'security_alert',
        targetId: 'security'
      });
      return res.json({ success: true });
    }
    res.json({ success: false, message: 'No previous token found' });
  } catch (err) {
    console.error('Notify new login error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🛑 GLOBAL ERROR HANDLER
// ==========================================
app.use((err, req, res, next) => {
  console.error('[Global Error]', err.message);
  res.status(500).json({ error: 'Internal Server Error', details: err.message });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));

module.exports = app;
