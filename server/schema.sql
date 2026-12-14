-- 1. 统一条目表（覆盖 Task / Note / Event、四级时间锚点、子条目、迁移溯源与乐观锁）
CREATE TABLE entries (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  type          TEXT NOT NULL CHECK (type IN ('task', 'note', 'event')),
  status        TEXT NOT NULL CHECK (status IN ('open', 'completed', 'cancelled', 'migrated', 'scheduled')),
  title         TEXT NOT NULL,
  content_md    TEXT NOT NULL DEFAULT '',
  scope         TEXT NOT NULL CHECK (scope IN ('day', 'week', 'month', 'year')),
  scope_key     TEXT NOT NULL, -- 格式: YYYY-MM-DD | YYYY-Www | YYYY-MM | YYYY
  parent_id     TEXT REFERENCES entries(id) ON DELETE CASCADE,
  sort_order    REAL NOT NULL DEFAULT 0,
  migrated_from TEXT REFERENCES entries(id) ON DELETE SET NULL,
  archived      INTEGER NOT NULL DEFAULT 0,
  deleted_at    INTEGER,       -- 软删除时间戳，用于支持 Undo 撤回
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  completed_at  INTEGER
);

CREATE INDEX idx_entries_user_scope ON entries(user_id, scope, scope_key, archived, deleted_at);
CREATE INDEX idx_entries_parent ON entries(parent_id);

-- 2. 每日焦点 / 复盘卡片表
CREATE TABLE daily_focus (
  user_id    TEXT NOT NULL,
  date       TEXT NOT NULL, -- YYYY-MM-DD
  content    TEXT NOT NULL DEFAULT '',
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, date)
);

-- 3. 习惯定义表
CREATE TABLE habits (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  name        TEXT NOT NULL,
  icon        TEXT NOT NULL DEFAULT 'check',
  color       TEXT NOT NULL DEFAULT '#c084fc',
  repeat_days TEXT NOT NULL DEFAULT '[1,2,3,4,5,6,7]', -- ISO 星期: 1=周一 ... 7=周日
  daily_goal  INTEGER NOT NULL DEFAULT 1,
  archived    INTEGER NOT NULL DEFAULT 0,
  sort_order  REAL NOT NULL DEFAULT 0,
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX idx_habits_user ON habits(user_id, archived);

-- 4. 习惯打卡记录表（热力图与连续天数数据源）
CREATE TABLE habit_logs (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  habit_id   TEXT NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
  date       TEXT NOT NULL, -- YYYY-MM-DD
  count      INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  UNIQUE (habit_id, date)
);

CREATE INDEX idx_habit_logs_habit_date ON habit_logs(habit_id, date);

-- 5. MCP 写入审计与幂等表
CREATE TABLE mcp_audit_logs (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  tool_name       TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  before_snapshot TEXT,
  created_at      INTEGER NOT NULL
);
