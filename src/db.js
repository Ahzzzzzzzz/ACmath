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
  max_participants INTEGER,
  is_rated INTEGER NOT NULL DEFAULT 0,
  rating_applied INTEGER NOT NULL DEFAULT 0,
  rating_applied_at INTEGER,
  author TEXT NOT NULL DEFAULT '',
  editorial_pdf TEXT,
  editorial_name TEXT,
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
  is_rated INTEGER NOT NULL DEFAULT 1,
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

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  session_ver INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  rating INTEGER NOT NULL DEFAULT 0,
  max_rating INTEGER NOT NULL DEFAULT 0,
  internal_rating INTEGER NOT NULL DEFAULT 1500,
  rated_contests INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  last_login_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_email ON accounts(lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_username ON accounts(lower(username));

CREATE TABLE IF NOT EXISTS rating_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  rank INTEGER NOT NULL,
  expected_rank INTEGER NOT NULL,
  total_participants INTEGER NOT NULL,
  solved INTEGER NOT NULL DEFAULT 0,
  penalty REAL NOT NULL DEFAULT 0,
  performance INTEGER NOT NULL,
  old_rating INTEGER NOT NULL,
  new_rating INTEGER NOT NULL,
  delta INTEGER NOT NULL,
  old_internal_rating INTEGER,
  new_internal_rating INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  UNIQUE (contest_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_rc_account ON rating_changes(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rc_contest ON rating_changes(contest_id);

CREATE TABLE IF NOT EXISTS email_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'reset')),
  code TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(lower(email), purpose, created_at);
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
// 迁移：关联全站个人账户（支持保留历史旧数据，同时新比赛报名绑定 accounts.id）
if (!userCols.includes('account_id')) {
  db.exec('ALTER TABLE users ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE');
}
// 迁移：选手单场报名是否计入 Rating（仅当比赛本身为 Rated 时可选择 Rated / Unrated）
if (!userCols.includes('is_rated')) {
  db.exec('ALTER TABLE users ADD COLUMN is_rated INTEGER NOT NULL DEFAULT 1');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_contest_account ON users(contest_id, account_id) WHERE account_id IS NOT NULL');

// 迁移：多图提交字段（JSON 数组，向后兼容旧单图 answer_image）
const subCols = db.prepare('PRAGMA table_info(submissions)').all().map(c => c.name);
if (!subCols.includes('answer_images')) {
  db.exec('ALTER TABLE submissions ADD COLUMN answer_images TEXT');
}

// 迁移：比赛人数限制与 Rated / Rating 结算状态字段
const contestCols = db.prepare('PRAGMA table_info(contests)').all().map(c => c.name);
if (!contestCols.includes('max_participants')) {
  db.exec('ALTER TABLE contests ADD COLUMN max_participants INTEGER');
}
if (!contestCols.includes('is_rated')) {
  db.exec('ALTER TABLE contests ADD COLUMN is_rated INTEGER NOT NULL DEFAULT 0');
}
if (!contestCols.includes('rating_applied')) {
  db.exec('ALTER TABLE contests ADD COLUMN rating_applied INTEGER NOT NULL DEFAULT 0');
}
if (!contestCols.includes('rating_applied_at')) {
  db.exec('ALTER TABLE contests ADD COLUMN rating_applied_at INTEGER');
}
if (!contestCols.includes('author')) {
  db.exec("ALTER TABLE contests ADD COLUMN author TEXT NOT NULL DEFAULT ''");
}
if (!contestCols.includes('editorial_pdf')) {
  db.exec('ALTER TABLE contests ADD COLUMN editorial_pdf TEXT');
}
if (!contestCols.includes('editorial_name')) {
  db.exec('ALTER TABLE contests ADD COLUMN editorial_name TEXT');
}

// 迁移：个人账户 Rating 字段（展示分从 0 起步，内部 Elo 基准 1500）
const acctCols = db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name);
if (!acctCols.includes('rating')) {
  db.exec('ALTER TABLE accounts ADD COLUMN rating INTEGER NOT NULL DEFAULT 0');
}
if (!acctCols.includes('max_rating')) {
  db.exec('ALTER TABLE accounts ADD COLUMN max_rating INTEGER NOT NULL DEFAULT 0');
}
if (!acctCols.includes('internal_rating')) {
  db.exec('ALTER TABLE accounts ADD COLUMN internal_rating INTEGER NOT NULL DEFAULT 1500');
}
if (!acctCols.includes('rated_contests')) {
  db.exec('ALTER TABLE accounts ADD COLUMN rated_contests INTEGER NOT NULL DEFAULT 0');
}
// 统一确保尚未参加任何已结算 Rated 比赛的账户展示 Rating 为 0
db.exec('UPDATE accounts SET rating = 0, max_rating = 0 WHERE rated_contests = 0 AND (rating != 0 OR max_rating != 0)');

// 迁移：rating_changes 记录结算前后内部 Elo，确保撤销结算精确回滚
const rcCols = db.prepare('PRAGMA table_info(rating_changes)').all().map(c => c.name);
if (!rcCols.includes('old_internal_rating')) {
  db.exec('ALTER TABLE rating_changes ADD COLUMN old_internal_rating INTEGER');
}
if (!rcCols.includes('new_internal_rating')) {
  db.exec('ALTER TABLE rating_changes ADD COLUMN new_internal_rating INTEGER');
}

// 迁移：题目标准答案图片字段（供填空题 / 大题上传标准答案或参考解答图）
const probCols = db.prepare('PRAGMA table_info(problems)').all().map(c => c.name);
if (!probCols.includes('answer_image')) {
  db.exec('ALTER TABLE problems ADD COLUMN answer_image TEXT');
}

module.exports = db;
