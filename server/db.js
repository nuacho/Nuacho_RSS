'use strict';

// База данных серверной версии RSS Reader (node:sqlite — встроенный модуль Node.js,
// без npm-зависимостей). Каждый пользователь видит только свои источники и историю.
//
// Таблицы:
//   users    — учётки (email, хэш пароля scrypt, соль)
//   sessions — сессии по токenu (httpOnly-cookie)
//   sources  — источники пользователя; история прочтения (seen) хранится
//              прямо в строке источника JSON-массивом — при правке ссылки
//              история автоматически остаётся у источника

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'rss-server.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    email      TEXT NOT NULL UNIQUE,
    pass_hash  TEXT NOT NULL,
    salt       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sources (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    url      TEXT NOT NULL,
    name     TEXT NOT NULL DEFAULT '',
    folder   TEXT NOT NULL DEFAULT '',
    pos      INTEGER NOT NULL DEFAULT 0,
    seen     TEXT,
    UNIQUE(user_id, url)
  );
`);

// Миграция для старых баз: добавляем колонку папки, если её ещё нет
if (!db.prepare('PRAGMA table_info(sources)').all().some((c) => c.name === 'folder')) {
  db.exec("ALTER TABLE sources ADD COLUMN folder TEXT NOT NULL DEFAULT ''");
}

/* ---------- Пароли ---------- */

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, salt, expectedHex) {
  const actual = Buffer.from(hashPassword(password, salt), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/* ---------- Пользователи ---------- */

const qUserByEmail = db.prepare('SELECT * FROM users WHERE email = ?');
const qUserById = db.prepare('SELECT id, email, created_at FROM users WHERE id = ?');
const qInsertUser = db.prepare('INSERT INTO users (email, pass_hash, salt, created_at) VALUES (?, ?, ?, ?)');

function createUser(email, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const info = qInsertUser.run(email, hashPassword(password, salt), salt, Date.now());
  return { id: Number(info.lastInsertRowid), email };
}

function findUserByEmail(email) {
  return qUserByEmail.get(email) || null;
}

function getUserById(id) {
  return qUserById.get(id) || null;
}

/* ---------- Сессии ---------- */

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 дней

const qInsertSession = db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)');
const qSession = db.prepare(`
  SELECT s.token, s.user_id, s.expires_at, u.email
  FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.token = ? AND s.expires_at > ?
`);
const qDeleteSession = db.prepare('DELETE FROM sessions WHERE token = ?');
const qDeleteExpired = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  qInsertSession.run(token, userId, now, now + SESSION_TTL_MS);
  return token;
}

/** Активная сессия по токену (просроченные отсекает SQL-запрос) */
function getSession(token) {
  if (!token) return null;
  return qSession.get(token, Date.now()) || null;
}

function deleteSession(token) {
  qDeleteSession.run(token);
}

// Периодическая уборка просроченных сессий (каждый час)
setInterval(() => {
  try { qDeleteExpired.run(Date.now()); } catch { /* сервер выключается — не критично */ }
}, 3600 * 1000).unref();

/* ---------- Источники ---------- */

const qListSources = db.prepare('SELECT url, name, folder, seen FROM sources WHERE user_id = ? ORDER BY pos, id');
const qCountSources = db.prepare('SELECT COUNT(*) AS n FROM sources WHERE user_id = ?');
const qInsertSource = db.prepare('INSERT INTO sources (user_id, url, name, folder, pos) VALUES (?, ?, ?, ?, ?)');
const qUpdateSource = db.prepare('UPDATE sources SET url = ?, name = ? WHERE user_id = ? AND url = ?');
const qDeleteSource = db.prepare('DELETE FROM sources WHERE user_id = ? AND url = ?');
const qSetSeen = db.prepare('UPDATE sources SET seen = ? WHERE user_id = ? AND url = ?');

/** Источники пользователя: [{url, name, folder}] + карта seen {url: [ссылки постов]} */
function getUserState(userId) {
  const rows = qListSources.all(userId);
  const sources = [];
  const seen = {};
  for (const row of rows) {
    sources.push({ url: row.url, name: row.name || '', folder: row.folder || '' });
    if (row.seen) {
      try {
        const arr = JSON.parse(row.seen);
        if (Array.isArray(arr)) seen[row.url] = arr;
      } catch { /* повреждённая строка — источник без истории */ }
    }
  }
  return { sources, seen };
}

function hasSources(userId) {
  return qCountSources.get(userId).n > 0;
}

/** Добавить источник; бросает { duplicate: true }, если ссылка уже есть */
function addSource(userId, url, name, folder) {
  if (qListSources.all(userId).some((s) => s.url === url)) {
    throw Object.assign(new Error('Источник с такой ссылкой уже есть'), { duplicate: true });
  }
  const pos = qCountSources.get(userId).n;
  qInsertSource.run(userId, url, name || '', folder || '', pos);
}

/**
 * Переименовать/исправить ссылку источника.
 * История прочтения (seen) привязана к строке источника, поэтому при смене
 * URL она автоматически остаётся у него же.
 */
function updateSource(userId, oldUrl, newUrl, name) {
  const exists = qListSources.all(userId).some((s) => s.url === oldUrl);
  if (!exists) return false;
  if (newUrl !== oldUrl && qListSources.all(userId).some((s) => s.url === newUrl)) {
    throw Object.assign(new Error('Источник с такой ссылкой уже есть'), { duplicate: true });
  }
  qUpdateSource.run(newUrl, name || '', userId, oldUrl);
  return true;
}

function deleteSource(userId, url) {
  qDeleteSource.run(userId, url);
}

/** Заменить историю прочтения источника (массив ссылок постов) */
function setSeen(userId, url, links) {
  qSetSeen.run(JSON.stringify(Array.isArray(links) ? links : []), userId, url);
}

module.exports = {
  createUser,
  findUserByEmail,
  getUserById,
  verifyPassword,
  createSession,
  getSession,
  deleteSession,
  getUserState,
  hasSources,
  addSource,
  updateSource,
  deleteSource,
  setSeen,
  SESSION_TTL_MS,
};
