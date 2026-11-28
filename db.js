'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

function resolveSslConfig(env = process.env) {
  if (env.PGSSLMODE === 'disable') return false;
  const caPath = env.PG_CA_CERT_PATH
    ? path.resolve(env.PG_CA_CERT_PATH)
    : path.join(__dirname, 'ca.pem');

  if (env.PG_CA_CERT && env.PG_CA_CERT.includes('BEGIN CERTIFICATE')) {
    return { rejectUnauthorized: true, ca: env.PG_CA_CERT.replace(/\\n/g, '\n') };
  }
  if (fs.existsSync(caPath)) {
    return { rejectUnauthorized: true, ca: fs.readFileSync(caPath, 'utf8') };
  }
  return { rejectUnauthorized: false };
}

function createDb(env = process.env) {
  const connStr = (env.DATABASE_URL || env.POSTGRES_URL || '').trim();
  if (!connStr) {
    console.warn('DATABASE_URL not set — running with in-memory session storage.');
    return {
      enabled: false,
      async init() {},
      async upsertRoom() {},
      async deleteRoom() {},
      async saveParticipant() {},
      async removeParticipant() {},
      async getActiveSession() { return null; },
      async loadAllRooms() { return []; },
    };
  }

  let cleanConnStr = connStr;
  try {
    const u = new URL(connStr);
    u.searchParams.delete('sslmode');
    cleanConnStr = u.toString();
  } catch {}

  const pool = new Pool({
    connectionString: cleanConnStr,
    ssl: resolveSslConfig(env),
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });

  pool.on('error', (err) => {
    console.error('PostgreSQL pool error:', err.message);
  });

  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS together_rooms (
        code VARCHAR(16) PRIMARY KEY,
        admin_sub TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS together_participants (
        user_sub TEXT PRIMARY KEY,
        room_code VARCHAR(16) NOT NULL REFERENCES together_rooms(code) ON DELETE CASCADE,
        user_name TEXT NOT NULL,
        user_picture TEXT,
        is_admin BOOLEAN NOT NULL DEFAULT FALSE,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_together_participants_room
      ON together_participants(room_code);
    `);
  }

  async function upsertRoom(code, adminSub) {
    await pool.query(
      `INSERT INTO together_rooms (code, admin_sub, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (code) DO UPDATE SET admin_sub = EXCLUDED.admin_sub, updated_at = NOW()`,
      [code, adminSub]
    );
  }

  async function deleteRoom(code) {
    await pool.query('DELETE FROM together_rooms WHERE code = $1', [code]);
  }

  async function saveParticipant({ userSub, roomCode, userName, userPicture, isAdmin }) {
    await pool.query(
      `INSERT INTO together_participants (user_sub, room_code, user_name, user_picture, is_admin, last_seen)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (user_sub) DO UPDATE SET
         room_code = EXCLUDED.room_code,
         user_name = EXCLUDED.user_name,
         user_picture = EXCLUDED.user_picture,
         is_admin = EXCLUDED.is_admin,
         last_seen = NOW()`,
      [userSub, roomCode, userName, userPicture || null, !!isAdmin]
    );
  }

  async function removeParticipant(userSub) {
    await pool.query('DELETE FROM together_participants WHERE user_sub = $1', [userSub]);
  }

  async function getActiveSession(userSub) {
    const res = await pool.query(
      `SELECT p.room_code, p.user_name, p.user_picture, p.is_admin, r.admin_sub
       FROM together_participants p
       JOIN together_rooms r ON r.code = p.room_code
       WHERE p.user_sub = $1`,
      [userSub]
    );
    return res.rows[0] || null;
  }

  async function loadAllRooms() {
    const roomsRes = await pool.query('SELECT code, admin_sub FROM together_rooms');
    const partsRes = await pool.query(
      'SELECT user_sub, room_code, user_name, user_picture, is_admin FROM together_participants ORDER BY joined_at ASC'
    );
    const byRoom = new Map();
    for (const r of roomsRes.rows) {
      byRoom.set(r.code, { code: r.code, adminSub: r.admin_sub, participants: [] });
    }
    for (const p of partsRes.rows) {
      const r = byRoom.get(p.room_code);
      if (r) r.participants.push(p);
    }
    return Array.from(byRoom.values());
  }

  return {
    enabled: true,
    pool,
    init,
    upsertRoom,
    deleteRoom,
    saveParticipant,
    removeParticipant,
    getActiveSession,
    loadAllRooms,
  };
}

module.exports = { createDb, resolveSslConfig };
