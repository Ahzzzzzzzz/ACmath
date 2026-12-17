'use strict';
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

const db = new DatabaseSync(config.dbFile);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS contests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  start_time INTEGER NOT NULL,
  end_time INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE TABLE IF NOT EXISTS problems (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  letter TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN ('choice', 'blank', 'proof')),
  statement_image TEXT,
  answer_text TEXT,
  answer_image TEXT,
  rubric TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  password TEXT NOT NULL,
  username TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  UNIQUE (contest_id, password)
);

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  answer_text TEXT,
  answer_image TEXT,
  answer_images TEXT,
  verdict TEXT NOT NULL DEFAULT 'pending',
  judge_reason TEXT,
  judge_meta TEXT,
  submit_time INTEGER NOT NULL,
  judged_time INTEGER,
  judged_by TEXT NOT NULL DEFAULT 'ai'
);

CREATE INDEX IF NOT EXISTS idx_sub_contest ON submissions(contest_id);
CREATE INDEX IF NOT EXISTS idx_sub_user ON submissions(user_id);

CREATE TABLE IF NOT EXISTS sub_admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  password TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  last_login_at INTEGER
);
`);

// 迁移：用户名唯一索引从全局改为按比赛隔离（允许老选手在新比赛复用同名）
db.exec(`
DROP INDEX IF EXISTS idx_users_username;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_contest_username ON users(contest_id, lower(username));
`);

// 迁移：单会话版本号（同一账号同时只允许一个登录，新登录踢掉旧会话）
const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
if (!userCols.includes('session_ver')) {
  db.exec('ALTER TABLE users ADD COLUMN session_ver INTEGER NOT NULL DEFAULT 0');
}

// 迁移：多图提交字段（JSON 数组，向后兼容旧单图 answer_image）
const subCols = db.prepare('PRAGMA table_info(submissions)').all().map(c => c.name);
if (!subCols.includes('answer_images')) {
  db.exec('ALTER TABLE submissions ADD COLUMN answer_images TEXT');
}

// 迁移：题目标准答案图片字段（供填空题 / 大题上传标准答案或参考解答图）
const probCols = db.prepare('PRAGMA table_info(problems)').all().map(c => c.name);
if (!probCols.includes('answer_image')) {
  db.exec('ALTER TABLE problems ADD COLUMN answer_image TEXT');
}

module.exports = db;
