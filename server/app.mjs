import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, hashPassword, verifyPassword, nowISO } from './db.mjs';

const SESSION_COOKIE = 'pf_session';
const SESSION_DAYS = 7;
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

const PROJECT_STATUSES = ['presales', 'in_progress', 'completed', 'cancelled'];
const PROJECT_CATEGORIES = ['erp_delivery', 'custom_development', 'integration_implementation', 'operations_service', 'consulting_service', 'other'];
const PERSON_ROLES = ['project_manager', 'consultant', 'developer', 'designer', 'qa', 'other'];
const USER_ROLES = ['admin', 'manager', 'employee'];
const TRANSACTION_TYPES = ['income', 'expense'];
const INVOICE_STATUSES = ['unbilled', 'invoiced', 'collected'];
const BUDGET_CATEGORIES = ['labor', 'travel', 'other'];
const ATTACHMENT_CATEGORIES = ['cost_sheet', 'contract', 'sow', 'blueprint', 'test_confirmation', 'go_live', 'closure', 'other'];
const ATTACHMENT_EXTENSIONS = ['.xlsx', '.xls', '.doc', '.docx', '.pdf'];
const TIME_UNITS = { hour: 1, day: 8, week: 40, month: 174, year: 2088 };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const boolInt = (value) => (value ? 1 : 0);

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return cookies;
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name,
    role: row.role,
    is_active: !!row.is_active,
    person_id: row.person_id ?? null,
    created_at: row.created_at,
  };
}

function mapPerson(row) {
  return { ...row, is_active: !!row.is_active };
}

function mapAttachment(row) {
  const { storage_path: _storagePath, ...rest } = row;
  return rest;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        reject(new HttpError(413, '请求内容过大，单个文件不能超过 10 MB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, '请求格式不正确'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function requiredString(value, label, { max = 500 } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HttpError(400, `${label}不能为空`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new HttpError(400, `${label}不能超过 ${max} 个字符`);
  return trimmed;
}

function optionalString(value, { max = 5000 } = {}) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, '参数格式不正确');
  const trimmed = value.trim();
  if (trimmed.length > max) throw new HttpError(400, `内容不能超过 ${max} 个字符`);
  return trimmed;
}

function requiredNumber(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) throw new HttpError(400, `${label}必须是数字`);
  if (num < min || num > max) throw new HttpError(400, `${label}超出允许范围`);
  return num;
}

function optionalNumber(value, label, options = {}) {
  if (value === undefined || value === null || value === '') return 0;
  return requiredNumber(value, label, options);
}

function requiredDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(400, `${label}格式应为 YYYY-MM-DD`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${label}不是有效日期`);
  }
  return value;
}

function optionalDate(value, label) {
  if (value === undefined || value === null || value === '') return null;
  return requiredDate(value, label);
}

function validEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function createApp({
  dbPath = path.resolve('data/profinance.db'),
  uploadDir = path.resolve('data/uploads'),
  secureCookie = false,
} = {}) {
  const db = openDatabase(dbPath);
  fs.mkdirSync(uploadDir, { recursive: true });

  const rowById = (table, id) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    if (!row) throw new HttpError(404, '记录不存在');
    return row;
  };

  const PROJECT_SELECT = `SELECT p.*, COALESCE(mp.name, legacy_manager.full_name) AS manager_name,
      (SELECT u.id FROM users u WHERE u.person_id = p.manager_person_id AND u.role = 'manager' LIMIT 1) AS linked_manager_user_id,
      (SELECT COALESCE(SUM(t.amount), 0) FROM transactions t WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.type = 'income') AS aggregate_income,
      (SELECT COALESCE(SUM(t.amount), 0) FROM transactions t WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.type = 'expense') AS aggregate_expense,
      (SELECT COALESCE(SUM(ts.hours), 0) FROM timesheets ts WHERE ts.project_id = p.id) AS aggregate_hours,
      (SELECT COALESCE(SUM(a.planned_hours), 0) FROM project_assignments a WHERE a.project_id = p.id) AS aggregate_planned_hours,
      (SELECT COALESCE(SUM(t.amount), 0) FROM transactions t WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.type = 'income' AND substr(t.transaction_date, 1, 7) = strftime('%Y-%m', 'now', 'localtime')) AS aggregate_month_income,
      (SELECT COALESCE(SUM(t.amount), 0) FROM transactions t WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.type = 'expense' AND substr(t.transaction_date, 1, 7) = strftime('%Y-%m', 'now', 'localtime')) AS aggregate_month_expense,
      (SELECT v.details_json FROM project_cost_sheet_versions v WHERE v.project_id = p.id AND v.is_current = 1 LIMIT 1) AS cost_sheet_json,
      (SELECT v.version FROM project_cost_sheet_versions v WHERE v.project_id = p.id AND v.is_current = 1 LIMIT 1) AS cost_sheet_version,
      (SELECT v.created_at FROM project_cost_sheet_versions v WHERE v.project_id = p.id AND v.is_current = 1 LIMIT 1) AS cost_sheet_updated_at,
      (SELECT v.version FROM project_cost_sheet_versions v WHERE v.project_id = p.id AND v.is_baseline = 1 LIMIT 1) AS cost_sheet_baseline_version
    FROM projects p
    LEFT JOIN persons mp ON mp.id = p.manager_person_id
    LEFT JOIN users legacy_manager ON legacy_manager.id = p.manager_user_id`;

  const mapProject = (row) => {
    if (!row) return row;
    const rawCostSheet = row.cost_sheet_json ?? row.cost_sheet;
    let costSheet = null;
    if (rawCostSheet) {
      try { costSheet = JSON.parse(rawCostSheet); } catch { costSheet = null; }
    }
    const {
      cost_sheet_json: _costSheetJson,
      cost_sheet: _legacyCostSheet,
      linked_manager_user_id: _linkedManagerUserId,
      ...rest
    } = row;
    const coManagers = db.prepare(
      `SELECT pcm.person_id, p.name,
              EXISTS(
                SELECT 1 FROM users u
                WHERE u.person_id = p.id AND u.role = 'manager' AND u.is_active = 1
              ) AS has_manager_account
       FROM project_co_managers pcm
       JOIN persons p ON p.id = pcm.person_id
       WHERE pcm.project_id = ?
       ORDER BY p.name COLLATE NOCASE`
    ).all(row.id).map((manager) => ({ ...manager, has_manager_account: Boolean(manager.has_manager_account) }));
    return {
      ...rest,
      manager_user_id: row.manager_person_id
        ? (row.linked_manager_user_id ?? null)
        : (row.manager_user_id ?? null),
      co_managers: coManagers,
      cost_sheet: costSheet,
      cost_sheet_version: row.cost_sheet_version ?? null,
      cost_sheet_updated_at: row.cost_sheet_updated_at ?? null,
      cost_sheet_baseline_version: row.cost_sheet_baseline_version ?? null,
    };
  };

  function getProjectManagerOptions() {
    return db.prepare(
      `SELECT p.id, p.name AS full_name, 'manager' AS role,
              EXISTS(
                SELECT 1 FROM users u
                WHERE u.person_id = p.id AND u.role = 'manager' AND u.is_active = 1
              ) AS has_manager_account
       FROM persons p
       WHERE p.is_active = 1
         AND (
           p.role = 'project_manager'
           OR EXISTS(
             SELECT 1 FROM users u
             WHERE u.person_id = p.id AND u.role = 'manager' AND u.is_active = 1
           )
         )
       ORDER BY p.name COLLATE NOCASE`
    ).all().map((row) => ({ ...row, has_manager_account: Boolean(row.has_manager_account) }));
  }

  function linkedManagerUserId(personId) {
    if (!personId) return null;
    return db.prepare(
      'SELECT id FROM users WHERE person_id = ? AND role = ? LIMIT 1'
    ).get(personId, 'manager')?.id ?? null;
  }

  function setProjectCoManagers(projectId, personIds, primaryPersonId) {
    const ids = [...new Set((personIds || []).filter((id) => id && id !== primaryPersonId))];
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM project_co_managers WHERE project_id = ?').run(projectId);
      const insert = db.prepare(
        'INSERT OR IGNORE INTO project_co_managers (project_id, person_id, created_at) VALUES (?, ?, ?)'
      );
      for (const personId of ids) insert.run(projectId, personId, nowISO());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const projectWithManager = (id) => {
    const row = db.prepare(`${PROJECT_SELECT} WHERE p.id = ? AND p.deleted_at IS NULL`).get(id);
    if (!row) throw new HttpError(404, '项目不存在');
    return mapProject(row);
  };

  function writeAudit(req, user, action, entityType, entityId, { projectId = null, before = null, after = null } = {}) {
    try {
      const safe = (value) => {
        if (value === undefined || value === null) return null;
        const text = JSON.stringify(value);
        return text.length > 20000 ? `${text.slice(0, 20000)}…` : text;
      };
      db.prepare(
        `INSERT INTO audit_logs (
          id, actor_user_id, actor_name, action, entity_type, entity_id, project_id,
          before_json, after_json, ip, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        randomUUID(), user.id, user.full_name, action, entityType, entityId ?? null, projectId,
        safe(before), safe(after), req?.socket?.remoteAddress || '', nowISO(),
      );
    } catch (err) {
      console.error('[audit]', err);
    }
  }

  function normalizeCostSheetJson(jsonText) {
    try {
      const parsed = JSON.parse(jsonText);
      delete parsed.updated_at;
      const ordered = {};
      for (const key of Object.keys(parsed).sort()) ordered[key] = parsed[key];
      return JSON.stringify(ordered);
    } catch {
      return null;
    }
  }

  function saveCostSheetVersion(projectId, jsonText, userId, changeReason = '') {
    const current = db.prepare(
      'SELECT version, details_json FROM project_cost_sheet_versions WHERE project_id = ? AND is_current = 1'
    ).get(projectId);
    if (current && normalizeCostSheetJson(current.details_json) === normalizeCostSheetJson(jsonText)) {
      return current.version;
    }
    let data;
    try { data = JSON.parse(jsonText); } catch { throw new HttpError(400, 'Cost Sheet 数据格式不正确'); }
    const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const max = db.prepare(
      'SELECT COALESCE(MAX(version), 0) AS version FROM project_cost_sheet_versions WHERE project_id = ?'
    ).get(projectId).version;
    const version = max + 1;
    const hasBaseline = db.prepare(
      'SELECT id FROM project_cost_sheet_versions WHERE project_id = ? AND is_baseline = 1 LIMIT 1'
    ).get(projectId);
    const id = randomUUID();
    const now = nowISO();
    db.exec('BEGIN');
    try {
      db.prepare(
        'UPDATE project_cost_sheet_versions SET is_current = 0, status = ? WHERE project_id = ? AND is_current = 1'
      ).run('superseded', projectId);
      db.prepare(
        `INSERT INTO project_cost_sheet_versions (
          id, project_id, version, status, is_current, is_baseline,
          total_contract, revenue_without_tax, total_cost, gross_margin, approval_margin,
          details_json, created_by, created_at, approved_by, approved_at, change_reason
        ) VALUES (?, ?, ?, 'saved', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
      ).run(
        id, projectId, version, hasBaseline ? 0 : 1,
        number(data.total_contract_with_tax), number(data.total_revenue_without_tax),
        number(data.total_cost), number(data.gross_margin), number(data.approval_margin),
        jsonText, userId, now, changeReason,
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return version;
  }

  const userById = (id) => {
    const row = db.prepare(
      'SELECT id, email, full_name, role, is_active, person_id, created_at FROM users WHERE id = ?'
    ).get(id);
    if (!row) throw new HttpError(404, '用户不存在');
    return row;
  };

  const updateRow = (table, id, fields) => {
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
    if (entries.length === 0) throw new HttpError(400, '没有需要更新的内容');
    const sql = `UPDATE ${table} SET ${entries.map(([key]) => `${key} = ?`).join(', ')} WHERE id = ?`;
    db.prepare(sql).run(...entries.map(([, value]) => value), id);
    return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  };

  function createSession(userId) {
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
    ).run(sha256(token), userId, expires, nowISO());
    return { token, expires };
  }

  function sessionCookie(token, expires) {
    const attrs = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${Math.max(0, Math.floor((new Date(expires).getTime() - Date.now()) / 1000))}`,
    ];
    if (secureCookie) attrs.push('Secure');
    return attrs.join('; ');
  }

  function clearSessionCookie() {
    const attrs = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
    if (secureCookie) attrs.push('Secure');
    return attrs.join('; ');
  }

  function currentUser(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const tokenHash = sha256(token);
    const session = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash);
    if (!session) return null;
    if (new Date(session.expires_at).getTime() < Date.now()) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    const row = db.prepare(
      'SELECT id, email, full_name, role, is_active, person_id, created_at FROM users WHERE id = ?'
    ).get(session.user_id);
    if (!row || !row.is_active) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    return publicUser(row);
  }

  function requireAuth(req) {
    const user = currentUser(req);
    if (!user) throw new HttpError(401, '请先登录');
    return user;
  }

  function requireManager(user) {
    if (user.role !== 'admin' && user.role !== 'manager') {
      throw new HttpError(403, '没有执行此操作的权限');
    }
  }

  function requireAdmin(user) {
    if (user.role !== 'admin') throw new HttpError(403, '仅管理员可以执行此操作');
  }

  function getPrimaryProjectManager(projectId) {
    return db.prepare(
      'SELECT manager_person_id, manager_user_id FROM projects WHERE id = ? AND deleted_at IS NULL'
    ).get(projectId);
  }

  function isPrimaryProjectManager(user, projectId) {
    if (user.role !== 'manager') return false;
    const project = getPrimaryProjectManager(projectId);
    if (!project) return false;
    return project.manager_person_id
      ? project.manager_person_id === user.person_id
      : project.manager_user_id === user.id;
  }

  function isProjectCoManager(user, projectId) {
    if (user.role !== 'manager' || !user.person_id) return false;
    return Boolean(db.prepare(
      'SELECT 1 FROM project_co_managers WHERE project_id = ? AND person_id = ?'
    ).get(projectId, user.person_id));
  }

  function isProjectManager(user, projectId) {
    if (user.role === 'admin') return true;
    return isPrimaryProjectManager(user, projectId) || isProjectCoManager(user, projectId);
  }

  function requireProjectManager(user, projectId) {
    if (user.role === 'admin') return;
    if (user.role !== 'manager') throw new HttpError(403, '没有执行此操作的权限');
    const project = getPrimaryProjectManager(projectId);
    if (!project) throw new HttpError(404, '项目不存在');
    if (!isProjectManager(user, projectId)) {
      throw new HttpError(403, '只能管理与自己相关的项目');
    }
  }

  function requireProjectPrimary(user, projectId) {
    if (user.role === 'admin') return;
    if (user.role !== 'manager') throw new HttpError(403, '没有执行此操作的权限');
    const project = getPrimaryProjectManager(projectId);
    if (!project) throw new HttpError(404, '项目不存在');
    if (!isPrimaryProjectManager(user, projectId)) {
      throw new HttpError(403, '只有项目主负责人可以修改项目设置');
    }
  }

  function ensureProjectAccess(user, projectId) {
    if (user.role !== 'employee') return;
    if (!user.person_id) throw new HttpError(403, '当前账号未关联人员档案');
    const assignment = db.prepare(
      'SELECT a.id FROM project_assignments a JOIN projects p ON p.id = a.project_id WHERE a.project_id = ? AND a.person_id = ? AND p.deleted_at IS NULL'
    ).get(projectId, user.person_id);
    if (!assignment) throw new HttpError(403, '无权访问该项目');
  }

  function buildBootstrap(user, { light = false } = {}) {
    const allPersons = db.prepare('SELECT * FROM persons ORDER BY name COLLATE NOCASE').all().map(mapPerson);
    const projectOptions = db.prepare(
      `SELECT id, name, status, category, manager_user_id, manager_person_id, client, revenue, contract_sign_date, start_date, end_date
       FROM projects WHERE deleted_at IS NULL ORDER BY created_at DESC`
    ).all();
    if (light) {
      const managerOptions = getProjectManagerOptions();
      const permissions = user.role === 'admin'
        ? { canManage: true, isAdmin: true, canViewAllProjectStats: true }
        : user.role === 'manager'
          ? { canManage: true, isAdmin: false, canViewAllProjectStats: true }
          : { canManage: false, isAdmin: false, canViewAllProjectStats: false };
      let visiblePersons = allPersons;
      let visibleProjectOptions = projectOptions;
      if (user.role === 'employee') {
        if (!user.person_id) {
          visiblePersons = [];
          visibleProjectOptions = [];
        } else {
          const ids = db.prepare('SELECT project_id FROM project_assignments WHERE person_id = ?').all(user.person_id).map((row) => row.project_id);
          const allowed = new Set(ids);
          visibleProjectOptions = projectOptions.filter((project) => allowed.has(project.id));
          const personIds = new Set(
            db.prepare(`SELECT person_id FROM project_assignments WHERE project_id IN (${ids.map(() => '?').join(',') || 'NULL'})`)
              .all(...ids).map((row) => row.person_id)
          );
          personIds.add(user.person_id);
          visiblePersons = allPersons.filter((person) => personIds.has(person.id)).map((person) => ({ ...person, email: '', phone: '' }));
        }
      }
      const users = user.role === 'admin'
        ? db.prepare('SELECT id, email, full_name, role, is_active, person_id, created_at FROM users ORDER BY created_at ASC').all().map(publicUser)
        : [];
      let assignments = db.prepare('SELECT * FROM project_assignments').all().filter((row) => visibleProjectOptions.some((project) => project.id === row.project_id));
      if (user.role === 'employee') {
        assignments = assignments.filter((row) => row.person_id === user.person_id);
      }
      return {
        user, projects: [], assignments, timesheets: [], transactions: [], invoicePlans: [], attachments: [],
        persons: visiblePersons, users, managerOptions, projectOptions: visibleProjectOptions, permissions,
      };
    }
    const allProjects = db.prepare(`${PROJECT_SELECT} WHERE p.deleted_at IS NULL ORDER BY p.created_at DESC`).all().map(mapProject);
    const activeProjectIds = new Set(allProjects.map((project) => project.id));
    const allAssignments = db.prepare('SELECT * FROM project_assignments').all().filter((row) => activeProjectIds.has(row.project_id));
    const allTimesheets = db.prepare('SELECT * FROM timesheets ORDER BY date DESC').all().filter((row) => !row.project_id || activeProjectIds.has(row.project_id));
    const allTransactions = db.prepare(
      `SELECT t.* FROM transactions t
       WHERE t.deleted_at IS NULL
         AND (t.project_id IS NULL OR EXISTS (
           SELECT 1 FROM projects p WHERE p.id = t.project_id AND p.deleted_at IS NULL
         ))
       ORDER BY t.transaction_date DESC`
    ).all();
    const allInvoices = db.prepare('SELECT * FROM invoice_plans ORDER BY date ASC').all().filter((row) => activeProjectIds.has(row.project_id));
    const allAttachments = db.prepare('SELECT * FROM attachments ORDER BY created_at DESC').all().filter((row) => activeProjectIds.has(row.project_id)).map(mapAttachment);

    const managerOptions = getProjectManagerOptions();

    if (user.role === 'employee') {
      const projectIds = new Set(
        allAssignments.filter((a) => a.person_id === user.person_id).map((a) => a.project_id)
      );
      const projects = allProjects.filter((p) => projectIds.has(p.id)).map((p) => ({
        ...p,
        budget_labor: 0,
        budget_travel: 0,
        budget_other: 0,
        revenue: 0,
        cost_sheet: null,
      }));
      const scopedAssignments = allAssignments
        .filter((a) => projectIds.has(a.project_id))
        .map((a) => (a.person_id === user.person_id ? a : { ...a, planned_hours: 0 }));
      const personIds = new Set(scopedAssignments.map((a) => a.person_id));
      if (user.person_id) personIds.add(user.person_id);
      return {
        user,
        projects,
        persons: allPersons
          .filter((p) => personIds.has(p.id))
          .map((p) => ({ ...p, email: '', phone: '' })),
        assignments: scopedAssignments,
        timesheets: allTimesheets.filter((t) => t.person_id === user.person_id),
        transactions: [],
        invoicePlans: [],
        attachments: [],
        users: [],
        managerOptions: [],
        permissions: { canManage: false, isAdmin: false, canViewAllProjectStats: false },
      };
    }

    if (user.role === 'manager') {
      const coManagedProjectIds = new Set(
        db.prepare('SELECT project_id FROM project_co_managers WHERE person_id = ?')
          .all(user.person_id).map((row) => row.project_id)
      );
      const ownedProjectIds = new Set(
        allProjects
          .filter((p) => p.manager_person_id === user.person_id || coManagedProjectIds.has(p.id))
          .map((p) => p.id)
      );
      return {
        user,
        projects: allProjects,
        persons: allPersons,
        assignments: allAssignments.filter((a) => ownedProjectIds.has(a.project_id)),
        timesheets: allTimesheets.filter((t) => ownedProjectIds.has(t.project_id)),
        transactions: allTransactions.filter((t) => t.project_id && ownedProjectIds.has(t.project_id)),
        invoicePlans: allInvoices.filter((i) => ownedProjectIds.has(i.project_id)),
        attachments: allAttachments.filter((a) => ownedProjectIds.has(a.project_id)),
        users: [],
        managerOptions,
        projectOptions,
        permissions: { canManage: true, isAdmin: false, canViewAllProjectStats: true },
      };
    }

    const users = db.prepare(
      'SELECT id, email, full_name, role, is_active, person_id, created_at FROM users ORDER BY created_at ASC'
    ).all().map(publicUser);

    return {
      user,
      projects: allProjects,
      persons: allPersons,
      assignments: allAssignments,
      timesheets: allTimesheets,
      transactions: allTransactions,
      invoicePlans: allInvoices,
      attachments: allAttachments,
      users,
      managerOptions,
      projectOptions,
      permissions: { canManage: true, isAdmin: true, canViewAllProjectStats: true },
    };
  }

  function annualYearFromDate(value) {
    const year = Number.parseInt(String(value || '').slice(0, 4), 10);
    return Number.isFinite(year) && year > 0 ? year : null;
  }

  function getAnnualPeriod(year) {
    return db.prepare('SELECT * FROM annual_periods WHERE year = ?').get(year) || null;
  }

  function ensureAnnualPeriod(year) {
    db.prepare(
      `INSERT OR IGNORE INTO annual_periods (year, status, created_at, updated_at)
       VALUES (?, 'open', ?, ?)`
    ).run(year, nowISO(), nowISO());
    return getAnnualPeriod(year);
  }

  function ensureYearWritable(year) {
    if (!Number.isInteger(year)) throw new HttpError(400, '年度无效');
    const period = getAnnualPeriod(year);
    if (period?.status === 'closed') {
      throw new HttpError(409, `${year} 年度已关账，无法修改数据`);
    }
  }

  function ensureDateYearWritable(value, label = '日期') {
    const year = annualYearFromDate(value);
    if (!year) throw new HttpError(400, `${label}格式不正确`);
    ensureYearWritable(year);
  }

  function accessibleAnnualProjects(user) {
    if (user.role === 'admin') {
      return db.prepare(`${PROJECT_SELECT} WHERE p.deleted_at IS NULL ORDER BY p.created_at DESC`).all().map(mapProject);
    }
    if (user.role !== 'manager' || !user.person_id) return [];
    return db.prepare(
      `${PROJECT_SELECT}
       WHERE p.deleted_at IS NULL
         AND (p.manager_person_id = ? OR EXISTS (
           SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?
         ))
       ORDER BY p.created_at DESC`
    ).all(user.person_id, user.person_id).map(mapProject);
  }

  function annualPlanRows(year, projects) {
    const rows = db.prepare('SELECT * FROM project_year_plans WHERE year = ?').all(year);
    const allowed = new Set(projects.map((project) => project.id));
    return new Map(rows.filter((row) => allowed.has(row.project_id)).map((row) => [row.project_id, row]));
  }

  function annualProjectPlannedProfit(plan) {
    if (!plan) return 0;
    return plan.planned_revenue - plan.budget_labor - plan.budget_travel - plan.budget_other;
  }

  function annualProjectCumulativeProfit(project) {
    const cost = project.cost_sheet?.gross_margin;
    if (typeof cost === 'number') return cost;
    const budget = project.budget_labor + project.budget_travel + project.budget_other;
    const netRevenue = project.revenue / (1 + (project.tax_rate || 0) / 100);
    return netRevenue - budget;
  }

  function projectAnnualListSummaries(year, projects) {
    if (projects.length === 0) return new Map();
    const ids = projects.map((project) => project.id);
    const placeholders = ids.map(() => '?').join(', ');
    const transactionRows = db.prepare(
      `SELECT project_id,
              COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
              COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense
       FROM transactions
       WHERE deleted_at IS NULL AND substr(transaction_date, 1, 4) = ? AND project_id IN (${placeholders})
       GROUP BY project_id`
    ).all(String(year), ...ids);
    const planRows = db.prepare(
      `SELECT * FROM project_year_plans WHERE year = ? AND project_id IN (${placeholders})`
    ).all(year, ...ids);
    const transactionByProject = new Map(transactionRows.map((row) => [row.project_id, row]));
    const planByProject = new Map(planRows.map((row) => [row.project_id, row]));
    return new Map(projects.map((project) => {
      const transaction = transactionByProject.get(project.id);
      const plan = planByProject.get(project.id) || null;
      const income = transaction?.income ?? 0;
      const expense = transaction?.expense ?? 0;
      return [project.id, {
        year,
        income,
        expense,
        net: income - expense,
        newContract: annualYearFromDate(project.contract_sign_date) === year ? project.revenue : 0,
        hasPlan: Boolean(plan),
        plan,
        plannedProfit: plan ? annualProjectPlannedProfit(plan) : null,
      }];
    }));
  }

  function annualYears() {
    const years = new Set([new Date().getFullYear()]);
    const add = (sql) => {
      for (const row of db.prepare(sql).all()) {
        const year = Number(row.year);
        if (Number.isFinite(year) && year > 0) years.add(year);
      }
    };
    add('SELECT year FROM annual_periods');
    add("SELECT DISTINCT substr(contract_sign_date, 1, 4) AS year FROM projects WHERE contract_sign_date IS NOT NULL AND deleted_at IS NULL");
    add("SELECT DISTINCT substr(transaction_date, 1, 4) AS year FROM transactions WHERE deleted_at IS NULL");
    add("SELECT DISTINCT substr(date, 1, 4) AS year FROM timesheets");
    add("SELECT DISTINCT substr(date, 1, 4) AS year FROM invoice_plans");
    add('SELECT DISTINCT year FROM project_year_plans');
    return [...years].filter((year) => year >= 2000 && year <= 2100).sort((a, b) => b - a);
  }

  function annualPeriodSummary(year, user) {
    const projects = accessibleAnnualProjects(user);
    const projectIds = new Set(projects.map((project) => project.id));
    const plans = annualPlanRows(year, projects);
    const scopedFilter = (rows) => rows.filter((row) => {
      if (row.project_id) return projectIds.has(row.project_id);
      return user.role === 'admin';
    });
    const allTx = db.prepare('SELECT * FROM transactions WHERE deleted_at IS NULL').all();
    const txInYear = scopedFilter(allTx.filter((row) => annualYearFromDate(row.transaction_date) === year));
    const allTimesheets = db.prepare('SELECT * FROM timesheets').all();
    const timesheetsInYear = scopedFilter(allTimesheets.filter((row) => annualYearFromDate(row.date) === year));
    const allInvoices = db.prepare('SELECT * FROM invoice_plans').all();
    const invoicesInYear = scopedFilter(allInvoices.filter((row) => annualYearFromDate(row.date) === year));
    const annualPlans = [...plans.values()];
    const plannedContract = annualPlans.reduce((sum, plan) => sum + plan.planned_contract, 0);
    const plannedRevenue = annualPlans.reduce((sum, plan) => sum + plan.planned_revenue, 0);
    const budgetPlan = annualPlans.reduce((sum, plan) => sum + plan.budget_labor + plan.budget_travel + plan.budget_other, 0);
    const annualProfit = annualPlans.reduce((sum, plan) => sum + annualProjectPlannedProfit(plan), 0);
    const annualIncome = txInYear.filter((row) => row.type === 'income').reduce((sum, row) => sum + row.amount, 0);
    const annualExpense = txInYear.filter((row) => row.type === 'expense').reduce((sum, row) => sum + row.amount, 0);
    const newContractProjects = projects.filter((project) => annualYearFromDate(project.contract_sign_date) === year);
    const missingSignDateCount = projects.filter((project) => !project.contract_sign_date).length;
    const unplannedProjects = projects.filter((project) => !plans.has(project.id));
    const contractTotal = projects.reduce((sum, project) => sum + project.revenue, 0);
    const budgetTotal = projects.reduce((sum, project) => sum + project.budget_labor + project.budget_travel + project.budget_other, 0);
    const projectById = new Map(projects.map((project) => [project.id, project]));
    let contractMismatchProjectCount = 0;
    let budgetMismatchProjectCount = 0;
    for (const plan of annualPlans) {
      const project = projectById.get(plan.project_id);
      if (!project) continue;
      const planBudget = plan.budget_labor + plan.budget_travel + plan.budget_other;
      const projectBudget = project.budget_labor + project.budget_travel + project.budget_other;
      if (Math.abs(plan.planned_contract - project.revenue) > 0.004) contractMismatchProjectCount += 1;
      if (Math.abs(planBudget - projectBudget) > 0.004) budgetMismatchProjectCount += 1;
    }
    const contractDelta = plannedContract - contractTotal;
    const budgetDelta = budgetPlan - budgetTotal;

    const monthly = Array.from({ length: 12 }, (_, index) => {
      const monthPrefix = `${year}-${String(index + 1).padStart(2, '0')}`;
      const monthTx = txInYear.filter((row) => row.transaction_date.slice(0, 7) === monthPrefix);
      const income = monthTx.filter((row) => row.type === 'income').reduce((sum, row) => sum + row.amount, 0);
      const expense = monthTx.filter((row) => row.type === 'expense').reduce((sum, row) => sum + row.amount, 0);
      const hours = timesheetsInYear.filter((row) => row.date.slice(0, 7) === monthPrefix).reduce((sum, row) => sum + row.hours, 0);
      const newContracts = newContractProjects.filter((project) => project.contract_sign_date.slice(0, 7) === monthPrefix).reduce((sum, project) => sum + project.revenue, 0);
      return { month: index + 1, income, expense, net: income - expense, hours, newContracts };
    });

    const cumulativeTx = allTx.filter((row) => row.project_id ? projectIds.has(row.project_id) : user.role === 'admin');
    const cumulativeTimesheets = allTimesheets.filter((row) => projectIds.has(row.project_id));
    const cumulativeIncome = cumulativeTx.filter((row) => row.type === 'income').reduce((sum, row) => sum + row.amount, 0);
    const cumulativeExpense = cumulativeTx.filter((row) => row.type === 'expense').reduce((sum, row) => sum + row.amount, 0);

    const period = getAnnualPeriod(year) || { year, status: 'open', target_contract: 0, target_revenue: 0, target_profit: 0, target_cash: 0, remark: '' };
    return {
      period,
      years: annualYears(),
      summary: {
        annual: {
          contractNew: newContractProjects.reduce((sum, project) => sum + project.revenue, 0),
          contractPlan: plannedContract,
          revenuePlan: plannedRevenue,
          budgetPlan,
          plannedProfit: annualProfit,
          cashIncome: annualIncome,
          cashExpense: annualExpense,
          cashNet: annualIncome - annualExpense,
          hours: timesheetsInYear.reduce((sum, row) => sum + row.hours, 0),
          invoicePlan: invoicesInYear.reduce((sum, row) => sum + (row.percentage / 100) * (projects.find((project) => project.id === row.project_id)?.revenue || 0), 0),
        },
        cumulative: {
          contractTotal,
          budgetTotal,
          plannedProfit: projects.reduce((sum, project) => sum + annualProjectCumulativeProfit(project), 0),
          cashIncome: cumulativeIncome,
          cashExpense: cumulativeExpense,
          cashNet: cumulativeIncome - cumulativeExpense,
          hours: cumulativeTimesheets.reduce((sum, row) => sum + row.hours, 0),
        },
        counts: {
          projectCount: projects.length,
          plannedProjectCount: annualPlans.length,
          unplannedProjectCount: unplannedProjects.length,
          newContractProjectCount: newContractProjects.length,
          missingSignDateCount,
        },
        deviations: {
          contract: {
            planTotal: plannedContract,
            projectTotal: contractTotal,
            delta: contractDelta,
            deltaPercent: contractTotal > 0 ? (contractDelta / contractTotal) * 100 : null,
            mismatchProjectCount: contractMismatchProjectCount,
          },
          budget: {
            planTotal: budgetPlan,
            projectTotal: budgetTotal,
            delta: budgetDelta,
            deltaPercent: budgetTotal > 0 ? (budgetDelta / budgetTotal) * 100 : null,
            mismatchProjectCount: budgetMismatchProjectCount,
          },
        },
      },
      monthly,
    };
  }

  function annualProjectRows(year, user) {
    const projects = accessibleAnnualProjects(user);
    const plans = annualPlanRows(year, projects);
    const transactions = db.prepare(
      'SELECT * FROM transactions WHERE deleted_at IS NULL AND substr(transaction_date, 1, 4) = ?'
    ).all(String(year));
    const timesheets = db.prepare(
      'SELECT * FROM timesheets WHERE substr(date, 1, 4) = ?'
    ).all(String(year));
    const allowed = new Set(projects.map((project) => project.id));
    return projects.map((project) => {
      const projectTx = transactions.filter((row) => row.project_id === project.id);
      const annualIncome = projectTx.filter((row) => row.type === 'income').reduce((sum, row) => sum + row.amount, 0);
      const annualExpense = projectTx.filter((row) => row.type === 'expense').reduce((sum, row) => sum + row.amount, 0);
      const annualHours = timesheets.filter((row) => row.project_id === project.id).reduce((sum, row) => sum + row.hours, 0);
      const plan = plans.get(project.id) || null;
      const projectBudget = project.budget_labor + project.budget_travel + project.budget_other;
      const planBudget = plan ? plan.budget_labor + plan.budget_travel + plan.budget_other : 0;
      return {
        id: project.id,
        name: project.name,
        status: project.status,
        manager_person_id: project.manager_person_id,
        manager_name: project.manager_name,
        co_managers: project.co_managers,
        contract_sign_date: project.contract_sign_date,
        start_date: project.start_date,
        end_date: project.end_date,
        revenue: project.revenue,
        budget: projectBudget,
        annualIncome,
        annualExpense,
        annualCashNet: annualIncome - annualExpense,
        annualHours,
        plan,
        plannedProfit: plan ? annualProjectPlannedProfit(plan) : null,
        hasPlan: Boolean(plan),
        contractDeviation: plan ? plan.planned_contract - project.revenue : null,
        budgetDeviation: plan ? planBudget - projectBudget : null,
      };
    });
  }

  async function login(req, res) {
    const body = await readJson(req);
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const row = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
    if (!row || !verifyPassword(password, row.password_hash)) {
      throw new HttpError(401, '邮箱或密码错误');
    }
    if (!row.is_active) throw new HttpError(403, '该账号已停用，请联系管理员');
    const { token, expires } = createSession(row.id);
    res.setHeader('Set-Cookie', sessionCookie(token, expires));
    sendJson(res, 200, { user: publicUser(row) });
  }

  async function logout(req, res) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    res.setHeader('Set-Cookie', clearSessionCookie());
    sendJson(res, 200, { ok: true });
  }

  async function updateOwnProfile(req, res) {
    const user = requireAuth(req);
    const body = await readJson(req);
    const fields = {};
    if (body.full_name !== undefined) fields.full_name = requiredString(body.full_name, '姓名', { max: 80 });
    if (body.email !== undefined) {
      const email = requiredString(body.email, '邮箱', { max: 200 }).toLowerCase();
      if (!validEmail(email)) throw new HttpError(400, '邮箱格式不正确');
      const conflict = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id <> ?').get(email, user.id);
      if (conflict) throw new HttpError(400, '该邮箱已被使用');
      fields.email = email;
    }
    if (Object.keys(fields).length === 0) throw new HttpError(400, '没有需要更新的内容');
    const previous = db.prepare('SELECT id, email, person_id FROM users WHERE id = ?').get(user.id);
    const person = previous?.person_id
      ? db.prepare('SELECT * FROM persons WHERE id = ?').get(previous.person_id)
      : null;
    const updated = updateRow('users', user.id, fields);
    if (person) {
      if (fields.full_name !== undefined) {
        db.prepare('UPDATE persons SET name = ? WHERE id = ?').run(fields.full_name, person.id);
      }
      if (fields.email !== undefined && (!person.email || person.email.toLowerCase() === previous.email.toLowerCase())) {
        db.prepare('UPDATE persons SET email = ? WHERE id = ?').run(fields.email, person.id);
      }
    }
    sendJson(res, 200, { user: publicUser(updated) });
  }

  async function resetPasswordWithToken(req, res) {
    const body = await readJson(req);
    const token = typeof body.token === 'string' ? body.token : '';
    const newPassword = typeof body.new_password === 'string' ? body.new_password : '';
    if (!token || newPassword.length < 6) throw new HttpError(400, '重置链接无效或密码不符合要求');
    const reset = db.prepare(
      'SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL'
    ).get(sha256(token));
    if (!reset || new Date(reset.expires_at).getTime() < Date.now()) {
      throw new HttpError(400, '重置链接无效或已过期');
    }
    const account = db.prepare('SELECT * FROM users WHERE id = ?').get(reset.user_id);
    if (!account || !account.is_active) throw new HttpError(400, '重置链接无效或账号已停用');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), account.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(account.id);
    db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(nowISO(), sha256(token));
    sendJson(res, 200, { ok: true });
  }

  async function changeOwnPassword(req, res) {
    const user = requireAuth(req);
    const body = await readJson(req);
    const currentPassword = typeof body.current_password === 'string' ? body.current_password : '';
    const newPassword = typeof body.new_password === 'string' ? body.new_password : '';
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    if (!row || !verifyPassword(currentPassword, row.password_hash)) {
      throw new HttpError(400, '当前密码不正确');
    }
    if (newPassword.length < 6) throw new HttpError(400, '新密码至少需要 6 个字符');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), user.id);
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) {
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(user.id, sha256(token));
    }
    sendJson(res, 200, { ok: true });
  }

  function parseProject(body, { partial = false } = {}) {
    const out = {};
    const has = (key) => !partial || body[key] !== undefined;
    if (has('name')) out.name = requiredString(body.name, '项目名称', { max: 120 });
    if (has('description')) out.description = optionalString(body.description, { max: 5000 });
    if (has('status')) {
      if (!PROJECT_STATUSES.includes(body.status)) throw new HttpError(400, '项目状态无效');
      out.status = body.status;
    }
    if (body.category !== undefined) {
      if (body.category === null || body.category === '') {
        out.category = null;
      } else if (!PROJECT_CATEGORIES.includes(body.category)) {
        throw new HttpError(400, '项目分类无效');
      } else {
        out.category = body.category;
      }
    }
    if (has('manager_user_id')) {
      if (body.manager_user_id) {
        const manager = db.prepare('SELECT id, role, person_id FROM users WHERE id = ?').get(body.manager_user_id);
        if (!manager) throw new HttpError(400, '项目经理账号不存在');
        if (manager.role !== 'manager') {
          throw new HttpError(400, '项目经理必须是角色为“项目经理”的用户账号');
        }
        if (!manager.person_id) throw new HttpError(400, '项目经理账号未关联人员档案');
        out.manager_person_id = manager.person_id;
      } else {
        out.manager_person_id = null;
      }
    }
    if (has('manager_person_id')) {
      if (body.manager_person_id) {
        const person = db.prepare('SELECT id, role, is_active FROM persons WHERE id = ?').get(body.manager_person_id);
        if (!person) throw new HttpError(400, '项目经理人员不存在');
        if (!person.is_active) throw new HttpError(400, '该项目经理已停用');
        const managerAccount = db.prepare(
          "SELECT id FROM users WHERE person_id = ? AND role = 'manager' AND is_active = 1 LIMIT 1"
        ).get(person.id);
        if (person.role !== 'project_manager' && !managerAccount) {
          throw new HttpError(400, '该人员不是项目经理');
        }
        out.manager_person_id = person.id;
      } else {
        out.manager_person_id = null;
      }
    }
    if (body.co_manager_person_ids !== undefined) {
      if (!Array.isArray(body.co_manager_person_ids)) throw new HttpError(400, '协作项目经理格式不正确');
      const ids = [...new Set(body.co_manager_person_ids.filter(Boolean))];
      for (const personId of ids) {
        const person = db.prepare('SELECT id, role, is_active FROM persons WHERE id = ?').get(personId);
        if (!person) throw new HttpError(400, '协作项目经理人员不存在');
        if (!person.is_active) throw new HttpError(400, '协作项目经理已停用');
        const managerAccount = db.prepare(
          "SELECT id FROM users WHERE person_id = ? AND role = 'manager' AND is_active = 1 LIMIT 1"
        ).get(person.id);
        if (person.role !== 'project_manager' && !managerAccount) {
          throw new HttpError(400, '协作人员不是项目经理');
        }
      }
      out.co_manager_person_ids = ids;
    }
    if (has('client')) out.client = optionalString(body.client, { max: 200 });
    if (has('start_date')) out.start_date = optionalDate(body.start_date, '开始日期');
    if (has('end_date')) out.end_date = optionalDate(body.end_date, '结束日期');
    if (has('contract_sign_date')) out.contract_sign_date = optionalDate(body.contract_sign_date, '签约日期');
    if (has('budget_labor')) out.budget_labor = optionalNumber(body.budget_labor, '人力预算');
    if (has('budget_travel')) out.budget_travel = optionalNumber(body.budget_travel, '差旅预算');
    if (has('budget_other')) out.budget_other = optionalNumber(body.budget_other, '其他预算');
    if (has('revenue')) out.revenue = optionalNumber(body.revenue, '合同收入');
    if (body.tax_rate !== undefined) out.tax_rate = requiredNumber(body.tax_rate, '税率', { min: 0, max: 100 });
    if (body.cost_sheet !== undefined) {
      if (body.cost_sheet === null || body.cost_sheet === '') {
        out.cost_sheet = null;
      } else {
        const json = typeof body.cost_sheet === 'string' ? body.cost_sheet : JSON.stringify(body.cost_sheet);
        if (json.length > 200_000) throw new HttpError(400, 'Cost Sheet 数据过大');
        try { JSON.parse(json); } catch { throw new HttpError(400, 'Cost Sheet 数据格式不正确'); }
        out.cost_sheet = json;
      }
    }
    return out;
  }

  function parseTransaction(body, { partial = false } = {}) {
    const out = {};
    const has = (key) => !partial || body[key] !== undefined;
    if (has('type')) {
      if (!TRANSACTION_TYPES.includes(body.type)) throw new HttpError(400, '收支类型无效');
      out.type = body.type;
    }
    if (has('category')) out.category = requiredString(body.category, '分类', { max: 80 });
    if (has('description')) out.description = optionalString(body.description, { max: 2000 });
    if (has('amount')) out.amount = requiredNumber(body.amount, '金额', { min: 0.01 });
    if (has('transaction_date')) out.transaction_date = requiredDate(body.transaction_date, '交易日期');
    if (has('project_id')) {
      if (body.project_id) {
        const project = rowById('projects', body.project_id);
        if (project.deleted_at) throw new HttpError(404, '项目不存在');
        out.project_id = body.project_id;
      } else {
        out.project_id = null;
      }
    }
    if (body.budget_category !== undefined) {
      if (body.budget_category !== null && !BUDGET_CATEGORIES.includes(body.budget_category)) {
        throw new HttpError(400, '预算分类无效');
      }
      out.budget_category = body.budget_category ?? null;
    }
    if (body.invoice_plan_id !== undefined) {
      out.invoice_plan_id = body.invoice_plan_id || null;
    }
    return out;
  }

  function defaultBudgetCategory(category) {
    if (category === '工资' || category === 'Salary') return 'labor';
    if (category === '差旅' || category === 'Travel') return 'travel';
    return 'other';
  }

  function normalizeTransactionLinks({ type, projectId, category, budgetCategory, invoicePlanId }) {
    if (type === 'income') {
      if (!invoicePlanId) return { budget_category: null, invoice_plan_id: null };
      if (!projectId) throw new HttpError(400, '关联回款节点前请先选择项目');
      const plan = db.prepare('SELECT id, project_id FROM invoice_plans WHERE id = ?').get(invoicePlanId);
      if (!plan) throw new HttpError(400, '关联的回款节点不存在');
      if (plan.project_id !== projectId) throw new HttpError(400, '回款节点与收入所属项目不一致');
      return { budget_category: null, invoice_plan_id: invoicePlanId };
    }
    if (invoicePlanId) throw new HttpError(400, '只有收入记录可以关联回款节点');
    const budget = budgetCategory || defaultBudgetCategory(category);
    if (!BUDGET_CATEGORIES.includes(budget)) throw new HttpError(400, '预算分类无效');
    return { budget_category: budget, invoice_plan_id: null };
  }

  function parsePerson(body, { partial = false } = {}) {
    const out = {};
    const has = (key) => !partial || body[key] !== undefined;
    if (has('name')) out.name = requiredString(body.name, '姓名', { max: 80 });
    if (has('role')) {
      if (!PERSON_ROLES.includes(body.role)) throw new HttpError(400, '人员角色无效');
      out.role = body.role;
    }
    if (has('email')) out.email = optionalString(body.email, { max: 200 });
    if (has('phone')) out.phone = optionalString(body.phone, { max: 60 });
    if (has('department')) out.department = optionalString(body.department, { max: 120 });
    if (has('is_active')) out.is_active = boolInt(body.is_active);
    return out;
  }

  function parseTimesheet(body, user, { partial = false, existing = null } = {}) {
    const out = {};
    const has = (key) => !partial || body[key] !== undefined;
    if (has('project_id')) {
      const projectId = requiredString(body.project_id, '项目');
      const project = rowById('projects', projectId);
      if (project.deleted_at) throw new HttpError(404, '项目不存在');
      if (user.role === 'manager') requireProjectManager(user, projectId);
      out.project_id = projectId;
    }
    if (has('person_id')) {
      const personId = requiredString(body.person_id, '人员');
      rowById('persons', personId);
      if (user.role === 'employee') {
        if (!user.person_id || personId !== user.person_id) {
          throw new HttpError(403, '只能为自己填报工时');
        }
      }
      out.person_id = personId;
    }
    if (has('date')) out.date = requiredDate(body.date, '日期');
    if (has('hours')) {
      const unit = body.hours_unit ?? 'hour';
      if (!(unit in TIME_UNITS)) throw new HttpError(400, '工时单位无效');
      const value = requiredNumber(body.hours, '工时', { min: 0.01, max: 100000 });
      const canonical = Math.round(value * TIME_UNITS[unit] * 100) / 100;
      if (canonical < 0.25 || canonical > 2088) {
        throw new HttpError(400, '折算后单条工时需在 0.25–2088 小时之间');
      }
      out.hours = canonical;
    }
    if (has('description')) out.description = optionalString(body.description, { max: 1000 });

    if (user.role === 'employee') {
      const projectId = out.project_id ?? existing?.project_id;
      if (!projectId) throw new HttpError(400, '项目不能为空');
      ensureProjectAccess(user, projectId);
      if (existing && existing.person_id !== user.person_id) {
        throw new HttpError(403, '只能修改自己的工时记录');
      }
      if (!has('person_id') && !existing) out.person_id = user.person_id;
    }
    if (user.role === 'manager') {
      const projectId = out.project_id ?? existing?.project_id;
      if (!projectId) throw new HttpError(400, '项目不能为空');
      requireProjectManager(user, projectId);
    }
    if (!partial) {
      if (!out.project_id) throw new HttpError(400, '项目不能为空');
      if (!out.person_id) throw new HttpError(400, '人员不能为空');
    }
    return out;
  }

  async function handleApi(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';
    let match;

    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, time: nowISO() });
      return true;
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      await login(req, res);
      return true;
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      await logout(req, res);
      return true;
    }
    if (pathname === '/api/auth/password' && method === 'POST') {
      await changeOwnPassword(req, res);
      return true;
    }
    if (pathname === '/api/auth/reset-password' && method === 'POST') {
      await resetPasswordWithToken(req, res);
      return true;
    }

    const user = requireAuth(req);

    if (pathname === '/api/auth/profile' && method === 'PATCH') {
      await updateOwnProfile(req, res);
      return true;
    }

    if (pathname === '/api/bootstrap' && method === 'GET') {
      sendJson(res, 200, buildBootstrap(user, { light: true }));
      return true;
    }

    if (pathname === '/api/audit-logs' && method === 'GET') {
      requireAdmin(user);
      const urlObj = new URL(req.url, 'http://localhost');
      const page = Math.max(1, Number.parseInt(urlObj.searchParams.get('page') || '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(urlObj.searchParams.get('page_size') || '50', 10) || 50));
      const filters = [];
      const params = [];
      const action = urlObj.searchParams.get('action');
      const entityType = urlObj.searchParams.get('entity_type');
      const projectId = urlObj.searchParams.get('project_id');
      const actorId = urlObj.searchParams.get('actor_id');
      const search = (urlObj.searchParams.get('search') || '').trim();
      if (action) { filters.push('action = ?'); params.push(action); }
      if (entityType) { filters.push('entity_type = ?'); params.push(entityType); }
      if (projectId) { filters.push('project_id = ?'); params.push(projectId); }
      if (actorId) { filters.push('actor_user_id = ?'); params.push(actorId); }
      if (search) {
        filters.push('(actor_name LIKE ? OR action LIKE ? OR entity_id LIKE ? OR project_id LIKE ?)');
        const like = `%${search}%`;
        params.push(like, like, like, like);
      }
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const total = db.prepare(`SELECT COUNT(*) AS count FROM audit_logs ${where}`).get(...params).count;
      const rows = db.prepare(
        `SELECT a.*, p.name AS project_name
         FROM audit_logs a
         LEFT JOIN projects p ON p.id = a.project_id
         ${where.replace(/\baction\b/g, 'a.action').replace(/\bentity_type\b/g, 'a.entity_type').replace(/\bproject_id\b/g, 'a.project_id').replace(/\bactor_user_id\b/g, 'a.actor_user_id').replace(/\bactor_name\b/g, 'a.actor_name').replace(/\bentity_id\b/g, 'a.entity_id')}
         ORDER BY a.created_at DESC
         LIMIT ? OFFSET ?`
      ).all(...params, pageSize, (page - 1) * pageSize);
      sendJson(res, 200, {
        items: rows.map((row) => {
          let before = null;
          let after = null;
          try { before = row.before_json ? JSON.parse(row.before_json) : null; } catch { /* ignore */ }
          try { after = row.after_json ? JSON.parse(row.after_json) : null; } catch { /* ignore */ }
          const { before_json: _before, after_json: _after, ...rest } = row;
          return { ...rest, before, after };
        }),
        total,
        page,
        page_size: pageSize,
      });
      return true;
    }

    if (pathname === '/api/reports' && method === 'GET') {
      requireManager(user);
      const projectFilters = ['p.deleted_at IS NULL'];
      const projectParams = [];
      if (user.role === 'manager') {
        projectFilters.push('(p.manager_person_id = ? OR EXISTS (SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?))');
        projectParams.push(user.person_id, user.person_id);
      }
      const projects = db.prepare(
        `${PROJECT_SELECT} WHERE ${projectFilters.join(' AND ')} ORDER BY p.created_at DESC`
      ).all(...projectParams).map(mapProject);
      const projectIds = projects.map((project) => project.id);
      const allowed = new Set(projectIds);
      const transactions = db.prepare(
        'SELECT * FROM transactions WHERE deleted_at IS NULL ORDER BY transaction_date DESC'
      ).all().filter((row) => !row.project_id || allowed.has(row.project_id));
      const timesheets = db.prepare('SELECT * FROM timesheets ORDER BY date DESC').all().filter((row) => allowed.has(row.project_id));
      const invoicePlans = db.prepare('SELECT * FROM invoice_plans ORDER BY date ASC').all().filter((row) => allowed.has(row.project_id));
      const persons = db.prepare('SELECT * FROM persons ORDER BY name COLLATE NOCASE').all().map(mapPerson);
      const years = [...new Set([
        ...transactions.map((row) => new Date(row.transaction_date).getFullYear()),
        ...timesheets.map((row) => new Date(row.date).getFullYear()),
        ...invoicePlans.map((row) => new Date(row.date).getFullYear()),
      ])].filter((year) => Number.isFinite(year)).sort((a, b) => b - a);
      const urlObj = new URL(req.url, 'http://localhost');
      const selectedYear = Number.parseInt(urlObj.searchParams.get('year') || String(new Date().getFullYear()), 10);
      const selectedMonth = Number.parseInt(urlObj.searchParams.get('month') || String(new Date().getMonth()), 10);
      const yearly = urlObj.searchParams.get('mode') === 'yearly';
      const periodTransactions = transactions.filter((row) => {
        const date = new Date(row.transaction_date);
        if (date.getFullYear() !== selectedYear) return false;
        return yearly || date.getMonth() === selectedMonth;
      });
      const summary = {
        totalIncome: periodTransactions.filter((row) => row.type === 'income').reduce((sum, row) => sum + row.amount, 0),
        totalExpense: periodTransactions.filter((row) => row.type === 'expense').reduce((sum, row) => sum + row.amount, 0),
      };
      sendJson(res, 200, { projects, persons, transactions, timesheets, invoicePlans, years, summary });
      return true;
    }

    if (pathname === '/api/personnel' && method === 'GET') {
      requireManager(user);
      const projectFilters = ['p.deleted_at IS NULL'];
      const projectParams = [];
      if (user.role === 'manager') {
        projectFilters.push('(p.manager_person_id = ? OR EXISTS (SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?))');
        projectParams.push(user.person_id, user.person_id);
      }
      const activeProjectIds = db.prepare(
        `SELECT p.id FROM projects p WHERE ${projectFilters.join(' AND ')}`
      ).all(...projectParams).map((row) => row.id);
      const allowed = new Set(activeProjectIds);
      const persons = db.prepare('SELECT * FROM persons ORDER BY name COLLATE NOCASE').all().map(mapPerson);
      const assignments = db.prepare('SELECT * FROM project_assignments').all().filter((row) => allowed.has(row.project_id));
      const timesheets = db.prepare('SELECT * FROM timesheets').all().filter((row) => !row.project_id || allowed.has(row.project_id));
      const users = user.role === 'admin'
        ? db.prepare('SELECT id, email, full_name, role, is_active, person_id, created_at FROM users ORDER BY created_at ASC').all().map(publicUser)
        : [];
      sendJson(res, 200, { persons, users, assignments, timesheets, projectIds: activeProjectIds });
      return true;
    }

    if (pathname === '/api/project-managers' && method === 'GET') {
      requireManager(user);
      sendJson(res, 200, getProjectManagerOptions());
      return true;
    }

    if (pathname === '/api/annual-periods' && method === 'GET') {
      requireManager(user);
      const years = annualYears().map((year) => {
        const period = getAnnualPeriod(year) || {
          year, status: 'open', target_contract: 0, target_revenue: 0, target_profit: 0, target_cash: 0, remark: '',
        };
        return {
          year, status: period.status, target_contract: period.target_contract,
          target_revenue: period.target_revenue, target_profit: period.target_profit,
          target_cash: period.target_cash, remark: period.remark,
        };
      });
      sendJson(res, 200, { years });
      return true;
    }

    match = pathname.match(/^\/api\/annual-periods\/(\d+)\/projects$/);
    if (match && method === 'GET') {
      requireManager(user);
      const year = Number.parseInt(match[1], 10);
      if (year < 2000 || year > 2100) throw new HttpError(400, '年度无效');
      sendJson(res, 200, { year, items: annualProjectRows(year, user) });
      return true;
    }

    match = pathname.match(/^\/api\/annual-periods\/(\d+)\/plans\/([^/]+)$/);
    if (match && method === 'PUT') {
      requireManager(user);
      const year = Number.parseInt(match[1], 10);
      const projectId = match[2];
      if (year < 2000 || year > 2100) throw new HttpError(400, '年度无效');
      const project = rowById('projects', projectId);
      if (project.deleted_at) throw new HttpError(404, '项目不存在');
      if (user.role === 'manager' && !isProjectManager(user, projectId)) {
        throw new HttpError(403, '只能维护自己负责项目的年度计划');
      }
      ensureYearWritable(year);
      const body = await readJson(req);
      const number = (value, label) => {
        if (value === undefined || value === '' || value === null) return 0;
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) throw new HttpError(400, `${label}必须为非负数`);
        return parsed;
      };
      const existing = db.prepare('SELECT * FROM project_year_plans WHERE project_id = ? AND year = ?').get(projectId, year);
      const fields = {
        planned_contract: number(body.planned_contract, '年度合同计划'),
        planned_revenue: number(body.planned_revenue, '年度收入计划'),
        budget_labor: number(body.budget_labor, '年度人力预算'),
        budget_travel: number(body.budget_travel, '年度差旅预算'),
        budget_other: number(body.budget_other, '年度其他预算'),
        remark: optionalString(body.remark, { max: 500 }),
      };
      const now = nowISO();
      db.prepare(
        `INSERT INTO project_year_plans (
          project_id, year, planned_contract, planned_revenue, budget_labor, budget_travel, budget_other,
          remark, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, year) DO UPDATE SET
          planned_contract = excluded.planned_contract, planned_revenue = excluded.planned_revenue,
          budget_labor = excluded.budget_labor, budget_travel = excluded.budget_travel,
          budget_other = excluded.budget_other, remark = excluded.remark, updated_at = excluded.updated_at`
      ).run(projectId, year, fields.planned_contract, fields.planned_revenue, fields.budget_labor,
        fields.budget_travel, fields.budget_other, fields.remark, now, now);
      const saved = db.prepare('SELECT * FROM project_year_plans WHERE project_id = ? AND year = ?').get(projectId, year);
      writeAudit(req, user, 'annual_plan.update', 'project', projectId, {
        projectId, before: existing || null,
        after: { year, ...saved },
      });
      sendJson(res, 200, saved);
      return true;
    }

    match = pathname.match(/^\/api\/annual-periods\/(\d+)\/targets$/);
    if (match && method === 'PUT') {
      requireAdmin(user);
      const year = Number.parseInt(match[1], 10);
      if (year < 2000 || year > 2100) throw new HttpError(400, '年度无效');
      ensureAnnualPeriod(year);
      ensureYearWritable(year);
      const body = await readJson(req);
      const number = (value, label) => {
        const parsed = Number(value ?? 0);
        if (!Number.isFinite(parsed) || parsed < 0) throw new HttpError(400, `${label}必须为非负数`);
        return parsed;
      };
      const before = getAnnualPeriod(year);
      const targets = {
        target_contract: number(body.target_contract, '年度合同目标'),
        target_revenue: number(body.target_revenue, '年度收入目标'),
        target_profit: number(body.target_profit, '年度利润目标'),
        target_cash: number(body.target_cash, '年度回款目标'),
        remark: optionalString(body.remark, { max: 1000 }),
      };
      db.prepare(
        `UPDATE annual_periods SET target_contract = ?, target_revenue = ?, target_profit = ?, target_cash = ?,
           remark = ?, updated_at = ? WHERE year = ?`
      ).run(targets.target_contract, targets.target_revenue, targets.target_profit, targets.target_cash,
        targets.remark, nowISO(), year);
      writeAudit(req, user, 'annual_period.targets_update', 'annual_period', String(year), {
        before, after: { year, ...targets },
      });
      sendJson(res, 200, getAnnualPeriod(year));
      return true;
    }

    match = pathname.match(/^\/api\/annual-periods\/(\d+)\/(close|reopen)$/);
    if (match && method === 'POST') {
      requireAdmin(user);
      const year = Number.parseInt(match[1], 10);
      if (year < 2000 || year > 2100) throw new HttpError(400, '年度无效');
      ensureAnnualPeriod(year);
      const closing = match[2] === 'close';
      db.prepare(
        `UPDATE annual_periods
         SET status = ?, closed_at = ?, closed_by = ?, updated_at = ?
         WHERE year = ?`
      ).run(closing ? 'closed' : 'open', closing ? nowISO() : null, closing ? user.id : null, nowISO(), year);
      writeAudit(req, user, closing ? 'annual_period.close' : 'annual_period.reopen', 'annual_period', String(year), {
        after: { year, status: closing ? 'closed' : 'open' },
      });
      sendJson(res, 200, getAnnualPeriod(year));
      return true;
    }

    match = pathname.match(/^\/api\/annual-periods\/(\d+)(?:\/overview)?$/);
    if (match && method === 'GET') {
      requireManager(user);
      const year = Number.parseInt(match[1], 10);
      if (year < 2000 || year > 2100) throw new HttpError(400, '年度无效');
      ensureAnnualPeriod(year);
      sendJson(res, 200, annualPeriodSummary(year, user));
      return true;
    }

    if (pathname === '/api/dashboard' && method === 'GET') {
      const filters = ['p.deleted_at IS NULL'];
      const params = [];
      if (user.role === 'employee') {
        if (!user.person_id) {
          sendJson(res, 200, {
            projects: [], transactions: [], timesheets: [],
            recentProjects: [], recentTransactions: [], recentTimesheets: [],
            summary: {
              totalIncome: 0, totalExpense: 0, totalBudget: 0, monthIncome: 0, monthExpense: 0,
              activeProjectCount: 0, statusCounts: { presales: 0, in_progress: 0, completed: 0, cancelled: 0 },
              monthHours: 0, totalHours: 0,
            },
          });
          return true;
        }
        filters.push('EXISTS (SELECT 1 FROM project_assignments pa WHERE pa.project_id = p.id AND pa.person_id = ?)');
        params.push(user.person_id);
      }
      const projects = db.prepare(`${PROJECT_SELECT} WHERE ${filters.join(' AND ')} ORDER BY p.created_at DESC`).all(...params).map(mapProject);
      const txFilters = ['t.deleted_at IS NULL', '(t.project_id IS NULL OR EXISTS (SELECT 1 FROM projects pj WHERE pj.id = t.project_id AND pj.deleted_at IS NULL))'];
      const txParams = [];
      if (user.role === 'manager') {
        txFilters.push('t.project_id IN (SELECT p.id FROM projects p WHERE (p.manager_person_id = ? OR EXISTS (SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?)))');
        txParams.push(user.person_id, user.person_id);
      } else if (user.role === 'employee') {
        txFilters.push('1 = 0');
      }
      const transactions = user.role === 'employee' ? [] : db.prepare(
        `SELECT t.* FROM transactions t WHERE ${txFilters.join(' AND ')} ORDER BY t.transaction_date DESC, t.created_at DESC`
      ).all(...txParams);
      const tsFilters = ['(ts.project_id IS NULL OR EXISTS (SELECT 1 FROM projects pj WHERE pj.id = ts.project_id AND pj.deleted_at IS NULL))'];
      const tsParams = [];
      if (user.role === 'employee') {
        if (!user.person_id) tsFilters.push('1 = 0');
        else { tsFilters.push('ts.person_id = ?'); tsParams.push(user.person_id); }
      } else if (user.role === 'manager') {
        tsFilters.push('ts.project_id IN (SELECT p.id FROM projects p WHERE (p.manager_person_id = ? OR EXISTS (SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?)))');
        tsParams.push(user.person_id, user.person_id);
      }
      const timesheets = db.prepare(
        `SELECT ts.* FROM timesheets ts WHERE ${tsFilters.join(' AND ')} ORDER BY ts.date DESC`
      ).all(...tsParams);
      const nowMonth = new Date().toISOString().slice(0, 7);
      const totalIncome = user.role === 'manager'
        ? projects.reduce((sum, project) => sum + (project.aggregate_income ?? 0), 0)
        : transactions.filter((tx) => tx.type === 'income').reduce((sum, tx) => sum + tx.amount, 0);
      const totalExpense = user.role === 'manager'
        ? projects.reduce((sum, project) => sum + (project.aggregate_expense ?? 0), 0)
        : transactions.filter((tx) => tx.type === 'expense').reduce((sum, tx) => sum + tx.amount, 0);
      const monthIncome = user.role === 'manager'
        ? projects.reduce((sum, project) => sum + (project.aggregate_month_income ?? 0), 0)
        : transactions.filter((tx) => tx.type === 'income' && tx.transaction_date.slice(0, 7) === nowMonth).reduce((sum, tx) => sum + tx.amount, 0);
      const monthExpense = user.role === 'manager'
        ? projects.reduce((sum, project) => sum + (project.aggregate_month_expense ?? 0), 0)
        : transactions.filter((tx) => tx.type === 'expense' && tx.transaction_date.slice(0, 7) === nowMonth).reduce((sum, tx) => sum + tx.amount, 0);
      const statusCounts = { presales: 0, in_progress: 0, completed: 0, cancelled: 0 };
      projects.forEach((project) => { statusCounts[project.status] = (statusCounts[project.status] || 0) + 1; });
      sendJson(res, 200, {
        projects,
        transactions,
        timesheets,
        recentProjects: projects.slice(0, 5),
        recentTransactions: transactions.slice(0, 10),
        recentTimesheets: timesheets.slice(0, 8),
        summary: {
          totalIncome, totalExpense, totalBudget: projects.reduce((sum, project) => sum + project.budget_labor + project.budget_travel + project.budget_other, 0),
          monthIncome, monthExpense, activeProjectCount: projects.filter((project) => project.status === 'in_progress').length,
          statusCounts,
          monthHours: timesheets.filter((entry) => entry.date.slice(0, 7) === nowMonth).reduce((sum, entry) => sum + entry.hours, 0),
          totalHours: timesheets.reduce((sum, entry) => sum + entry.hours, 0),
        },
      });
      return true;
    }

    if (pathname === '/api/page-data' && method === 'GET') {
      sendJson(res, 200, buildBootstrap(user));
      return true;
    }

    if (pathname === '/api/users' && method === 'GET') {
      requireAdmin(user);
      const users = db.prepare(
        'SELECT id, email, full_name, role, is_active, person_id, created_at FROM users ORDER BY created_at ASC'
      ).all().map(publicUser);
      sendJson(res, 200, users);
      return true;
    }

    if (pathname === '/api/users' && method === 'POST') {
      requireAdmin(user);
      const body = await readJson(req);
      const email = requiredString(body.email, '邮箱', { max: 200 }).toLowerCase();
      if (!validEmail(email)) throw new HttpError(400, '邮箱格式不正确');
      if (db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email)) {
        throw new HttpError(400, '该邮箱已被使用');
      }
      const password = typeof body.password === 'string' ? body.password : '';
      if (password.length < 6) throw new HttpError(400, '密码至少需要 6 个字符');
      if (!USER_ROLES.includes(body.role)) throw new HttpError(400, '用户角色无效');
      let person = null;
      if (body.person_id) {
        person = rowById('persons', body.person_id);
        const existingAccount = db.prepare('SELECT id FROM users WHERE person_id = ?').get(body.person_id);
        if (existingAccount) throw new HttpError(400, '该人员已开通登录账号');
      }
      if (body.role !== 'admin' && !person) {
        throw new HttpError(400, '项目经理和普通员工必须关联人员档案');
      }
      const fullName = person
        ? person.name
        : requiredString(body.full_name, '姓名', { max: 80 });
      const id = randomUUID();
      db.prepare(
        `INSERT INTO users (id, email, password_hash, full_name, role, is_active, person_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, email, hashPassword(password), fullName,
        body.role, boolInt(body.is_active !== false), person?.id ?? null, nowISO()
      );
      if (person && !person.email) {
        db.prepare('UPDATE persons SET email = ? WHERE id = ? AND (email IS NULL OR email = \'\')').run(email, person.id);
      }
      const createdUser = publicUser(userById(id));
      writeAudit(req, user, 'account.create', 'user', id, { after: createdUser });
      sendJson(res, 201, { user: createdUser });
      return true;
    }

    match = pathname.match(/^\/api\/users\/([^/]+)\/reset-token$/);
    if (match && method === 'POST') {
      requireAdmin(user);
      const target = userById(match[1]);
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      db.prepare('DELETE FROM password_resets WHERE expires_at < ? OR used_at IS NOT NULL').run(nowISO());
      db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(target.id);
      db.prepare(
        'INSERT INTO password_resets (token_hash, user_id, expires_at, used_at, created_at) VALUES (?, ?, ?, NULL, ?)'
      ).run(sha256(token), target.id, expiresAt, nowISO());
      sendJson(res, 201, { token, expires_at: expiresAt });
      return true;
    }

    match = pathname.match(/^\/api\/users\/([^/]+)$/);
    if (match && method === 'PATCH') {
      requireAdmin(user);
      const id = match[1];
      const target = userById(id);
      const body = await readJson(req);
      const fields = {};
      if (body.full_name !== undefined) fields.full_name = requiredString(body.full_name, '姓名', { max: 80 });
      if (body.email !== undefined) {
        const email = requiredString(body.email, '邮箱', { max: 200 }).toLowerCase();
        if (!validEmail(email)) throw new HttpError(400, '邮箱格式不正确');
        const conflict = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id <> ?').get(email, id);
        if (conflict) throw new HttpError(400, '该邮箱已被使用');
        fields.email = email;
      }
      if (body.role !== undefined) {
        if (!USER_ROLES.includes(body.role)) throw new HttpError(400, '用户角色无效');
        fields.role = body.role;
      }
      if (body.is_active !== undefined) fields.is_active = boolInt(body.is_active);
      let linkedPerson = target.person_id
        ? db.prepare('SELECT * FROM persons WHERE id = ?').get(target.person_id)
        : null;
      if (body.person_id !== undefined) {
        if (body.person_id) {
          linkedPerson = rowById('persons', body.person_id);
          const existingAccount = db.prepare('SELECT id FROM users WHERE person_id = ? AND id <> ?').get(body.person_id, id);
          if (existingAccount) throw new HttpError(400, '该人员已开通登录账号');
          fields.person_id = body.person_id;
        } else {
          linkedPerson = null;
          fields.person_id = null;
        }
      }
      if (body.password) {
        if (String(body.password).length < 6) throw new HttpError(400, '密码至少需要 6 个字符');
        fields.password_hash = hashPassword(String(body.password));
      }

      const nextRole = fields.role ?? target.role;
      const nextPersonId = fields.person_id !== undefined ? fields.person_id : target.person_id;
      const nextActive = fields.is_active ?? target.is_active;
      const removesActiveAdmin = target.role === 'admin' && !!target.is_active &&
        (nextRole !== 'admin' || !nextActive);
      if (removesActiveAdmin) {
        const activeAdmins = db.prepare(
          'SELECT COUNT(*) AS count FROM users WHERE role = ? AND is_active = 1 AND id <> ?'
        ).get('admin', id).count;
        if (activeAdmins === 0) throw new HttpError(400, '系统必须至少保留一个启用的管理员');
      }
      if (nextRole !== 'admin' && !nextPersonId) {
        throw new HttpError(400, '项目经理和普通员工必须关联人员档案');
      }
      if (id === user.id && fields.is_active !== undefined && !fields.is_active) {
        throw new HttpError(400, '不能停用当前登录账号');
      }
      const updated = updateRow('users', id, fields);
      if (linkedPerson) {
        if (fields.full_name !== undefined) {
          db.prepare('UPDATE persons SET name = ? WHERE id = ?').run(fields.full_name, linkedPerson.id);
        }
        if (fields.email !== undefined && (!linkedPerson.email || linkedPerson.email.toLowerCase() === target.email.toLowerCase())) {
          db.prepare('UPDATE persons SET email = ? WHERE id = ?').run(fields.email, linkedPerson.id);
        }
      }
      if (fields.password_hash && id !== user.id) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      const updatedUser = publicUser(updated);
      writeAudit(req, user, 'account.update', 'user', id, { before: publicUser(target), after: updatedUser });
      sendJson(res, 200, { user: updatedUser });
      return true;
    }

    if (match && method === 'DELETE') {
      requireAdmin(user);
      const id = match[1];
      if (id === user.id) throw new HttpError(400, '不能删除当前登录账号');
      const target = userById(id);
      if (target.role === 'admin' && target.is_active) {
        const otherAdmins = db.prepare(
          'SELECT COUNT(*) AS count FROM users WHERE role = ? AND is_active = 1 AND id <> ?'
        ).get('admin', id).count;
        if (otherAdmins === 0) throw new HttpError(400, '系统必须至少保留一个启用的管理员');
      }
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      writeAudit(req, user, 'account.delete', 'user', id, { before: publicUser(target) });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/projects' && method === 'GET') {
      const urlObj = new URL(req.url, 'http://localhost');
      const page = Math.max(1, Number.parseInt(urlObj.searchParams.get('page') || '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(urlObj.searchParams.get('page_size') || '12', 10) || 12));
      const search = (urlObj.searchParams.get('search') || '').trim();
      const category = urlObj.searchParams.get('category') || '';
      const statuses = (urlObj.searchParams.get('status') || '').split(',').filter((status) => PROJECT_STATUSES.includes(status));
      const yearText = urlObj.searchParams.get('year');
      let annualYear = new Date().getFullYear();
      if (yearText !== null && yearText !== '') {
        annualYear = Number.parseInt(yearText, 10);
        if (!/^\d{4}$/.test(yearText) || annualYear < 2000 || annualYear > 2100) {
          throw new HttpError(400, '年度无效');
        }
      }
      const filters = ['p.deleted_at IS NULL'];
      const params = [];
      if (user.role === 'employee') {
        if (!user.person_id) {
          sendJson(res, 200, { items: [], total: 0, page, page_size: pageSize, summary: { contract: 0, income: 0, expense: 0, status_counts: {} } });
          return true;
        }
        filters.push('EXISTS (SELECT 1 FROM project_assignments pa WHERE pa.project_id = p.id AND pa.person_id = ?)');
        params.push(user.person_id);
      }
      if (search) {
        filters.push('(p.name LIKE ? OR p.client LIKE ?)');
        const like = `%${search}%`;
        params.push(like, like);
      }
      if (category === 'unclassified') filters.push('p.category IS NULL');
      else if (category) { filters.push('p.category = ?'); params.push(category); }
      if (statuses.length > 0) {
        filters.push(`p.status IN (${statuses.map(() => '?').join(', ')})`);
        params.push(...statuses);
      }
      const where = `WHERE ${filters.join(' AND ')}`;
      const total = db.prepare(`SELECT COUNT(*) AS count FROM projects p ${where}`).get(...params).count;
      const summary = db.prepare(
        `SELECT COALESCE(SUM(p.revenue), 0) AS contract,
                COALESCE(SUM((SELECT COALESCE(SUM(t.amount), 0) FROM transactions t WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.type = 'income')), 0) AS income,
                COALESCE(SUM((SELECT COALESCE(SUM(t.amount), 0) FROM transactions t WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.type = 'expense')), 0) AS expense
         FROM projects p ${where}`
      ).get(...params);
      const statusRows = db.prepare(
        `SELECT p.status, COUNT(*) AS count FROM projects p ${where} GROUP BY p.status`
      ).all(...params);
      const statusCounts = Object.fromEntries(statusRows.map((row) => [row.status, row.count]));
      const items = db.prepare(
        `${PROJECT_SELECT} ${where} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`
      ).all(...params, pageSize, (page - 1) * pageSize).map(mapProject);
      let myHours = 0;
      if (user.role === 'employee' && user.person_id) {
        for (const project of items) {
          const assignment = db.prepare(
            'SELECT planned_hours FROM project_assignments WHERE project_id = ? AND person_id = ?'
          ).get(project.id, user.person_id);
          const hours = db.prepare(
            'SELECT COALESCE(SUM(hours), 0) AS hours FROM timesheets WHERE project_id = ? AND person_id = ?'
          ).get(project.id, user.person_id).hours;
          project.my_planned_hours = assignment?.planned_hours ?? 0;
          project.my_hours = hours;
          myHours += hours;
        }
      }
      const includesAnnual = user.role !== 'employee';
      if (includesAnnual) {
        const annualSummaries = projectAnnualListSummaries(annualYear, items);
        for (const project of items) project.annual = annualSummaries.get(project.id) || null;
      }
      sendJson(res, 200, {
        items, total, page, page_size: pageSize,
        summary: {
          contract: summary.contract, income: summary.income, expense: summary.expense,
          status_counts: statusCounts, my_hours: myHours,
        },
        ...(includesAnnual ? { annual_year: annualYear, annual_years: annualYears() } : {}),
      });
      return true;
    }

    if (pathname === '/api/projects' && method === 'POST') {
      requireManager(user);
      const body = await readJson(req);
      const fields = parseProject(body);
      const costSheetChangeReason = optionalString(body.cost_sheet_change_reason, { max: 500 }) || '初始版本';
      if (!fields.category) throw new HttpError(400, '请选择项目分类');
      if (fields.contract_sign_date) ensureDateYearWritable(fields.contract_sign_date, '签约日期');
      if (user.role === 'manager') fields.manager_person_id = user.person_id;
      if (fields.manager_person_id !== undefined) fields.manager_user_id = linkedManagerUserId(fields.manager_person_id);
      const id = randomUUID();
      const now = nowISO();
      db.prepare(
        `INSERT INTO projects (id, name, description, status, category, manager_user_id, manager_person_id, client, start_date, end_date, contract_sign_date,
          budget_labor, budget_travel, budget_other, revenue, tax_rate, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, fields.name, fields.description ?? '', fields.status ?? 'presales', fields.category,
        fields.manager_user_id ?? null, fields.manager_person_id ?? null, fields.client ?? '', fields.start_date ?? null, fields.end_date ?? null, fields.contract_sign_date ?? null,
        fields.budget_labor ?? 0, fields.budget_travel ?? 0, fields.budget_other ?? 0,
        fields.revenue ?? 0, fields.tax_rate ?? 6, now, now
      );
      setProjectCoManagers(id, fields.co_manager_person_ids || [], fields.manager_person_id || null);
      if (fields.cost_sheet) saveCostSheetVersion(id, fields.cost_sheet, user.id, costSheetChangeReason);
      const createdProject = projectWithManager(id);
      writeAudit(req, user, 'project.create', 'project', id, { projectId: id, after: createdProject });
      if (fields.cost_sheet) {
        writeAudit(req, user, 'cost_sheet.version.create', 'project', id, {
          projectId: id,
          after: { version: createdProject.cost_sheet_version },
        });
      }
      sendJson(res, 201, createdProject);
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/invoice-plans$/);
    if (match && method === 'GET') {
      const projectId = match[1];
      rowById('projects', projectId);
      requireProjectManager(user, projectId);
      const plans = db.prepare('SELECT * FROM invoice_plans WHERE project_id = ? ORDER BY date ASC').all(projectId);
      sendJson(res, 200, plans);
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/detail$/);
    if (match && method === 'GET') {
      const projectId = match[1];
      const project = projectWithManager(projectId);
      if (user.role === 'employee') ensureProjectAccess(user, projectId);
      const canManage = user.role === 'admin'
        || (user.role === 'manager' && (project.manager_person_id === user.person_id
          || project.co_managers.some((manager) => manager.person_id === user.person_id)));
      const canViewDetails = canManage || user.role === 'employee';
      if (!canViewDetails) {
        sendJson(res, 200, {
          project,
          transactions: [], assignments: [], timesheets: [], invoicePlans: [], attachments: [],
          canManage: false, canViewDetails: false,
        });
        return true;
      }
      let visibleProject = project;
      if (user.role === 'employee') {
        visibleProject = { ...project, budget_labor: 0, budget_travel: 0, budget_other: 0, revenue: 0, cost_sheet: null };
      }
      const transactions = db.prepare(
        'SELECT * FROM transactions WHERE project_id = ? AND deleted_at IS NULL ORDER BY transaction_date DESC, created_at DESC'
      ).all(projectId);
      const assignments = db.prepare('SELECT * FROM project_assignments WHERE project_id = ?').all(projectId);
      const timesheets = user.role === 'employee'
        ? db.prepare('SELECT * FROM timesheets WHERE project_id = ? AND person_id = ? ORDER BY date DESC').all(projectId, user.person_id)
        : db.prepare('SELECT * FROM timesheets WHERE project_id = ? ORDER BY date DESC').all(projectId);
      const invoicePlans = db.prepare('SELECT * FROM invoice_plans WHERE project_id = ? ORDER BY date ASC').all(projectId);
      const attachments = db.prepare('SELECT * FROM attachments WHERE project_id = ? ORDER BY created_at DESC').all(projectId).map(mapAttachment);
      sendJson(res, 200, {
        project: visibleProject,
        transactions, assignments, timesheets, invoicePlans, attachments,
        canManage, canViewDetails: true,
      });
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/cost-sheet-versions$/);
    if (match && method === 'GET') {
      const projectId = match[1];
      rowById('projects', projectId);
      requireProjectManager(user, projectId);
      const versions = db.prepare(
        `SELECT v.id, v.version, v.status, v.is_current, v.is_baseline,
                v.total_contract, v.revenue_without_tax, v.total_cost, v.gross_margin, v.approval_margin,
                v.created_at, v.approved_at, v.change_reason,
                creator.full_name AS created_by_name, approver.full_name AS approved_by_name
         FROM project_cost_sheet_versions v
         LEFT JOIN users creator ON creator.id = v.created_by
         LEFT JOIN users approver ON approver.id = v.approved_by
         WHERE v.project_id = ?
         ORDER BY v.version DESC`
      ).all(projectId).map((row) => ({
        ...row,
        is_current: !!row.is_current,
        is_baseline: !!row.is_baseline,
      }));
      sendJson(res, 200, versions);
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/cost-sheet-versions\/(\d+)\/restore$/);
    if (match && method === 'POST') {
      requireManager(user);
      const projectId = match[1];
      const versionNumber = Number.parseInt(match[2], 10);
      rowById('projects', projectId);
      requireProjectManager(user, projectId);
      const versionRow = db.prepare(
        'SELECT * FROM project_cost_sheet_versions WHERE project_id = ? AND version = ?'
      ).get(projectId, versionNumber);
      if (!versionRow) throw new HttpError(404, '版本不存在');
      const body = await readJson(req);
      const reason = optionalString(body.change_reason, { max: 500 }) || `恢复自 v${versionNumber}`;
      const previousVersion = db.prepare(
        'SELECT version FROM project_cost_sheet_versions WHERE project_id = ? AND is_current = 1'
      ).get(projectId)?.version ?? null;
      saveCostSheetVersion(projectId, versionRow.details_json, user.id, reason);
      const restored = projectWithManager(projectId);
      writeAudit(req, user, 'cost_sheet.version.restore', 'project', projectId, {
        projectId,
        before: { version: previousVersion },
        after: { version: restored.cost_sheet_version, restored_from: versionNumber, change_reason: reason },
      });
      sendJson(res, 200, restored);
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/cost-sheet-versions\/(\d+)$/);
    if (match && method === 'GET') {
      const projectId = match[1];
      const versionNumber = Number.parseInt(match[2], 10);
      rowById('projects', projectId);
      requireProjectManager(user, projectId);
      const version = db.prepare(
        `SELECT v.*, creator.full_name AS created_by_name, approver.full_name AS approved_by_name
         FROM project_cost_sheet_versions v
         LEFT JOIN users creator ON creator.id = v.created_by
         LEFT JOIN users approver ON approver.id = v.approved_by
         WHERE v.project_id = ? AND v.version = ?`
      ).get(projectId, versionNumber);
      if (!version) throw new HttpError(404, '版本不存在');
      let details = null;
      try { details = JSON.parse(version.details_json); } catch { /* ignore invalid snapshot */ }
      const { details_json: _json, ...summary } = version;
      sendJson(res, 200, { ...summary, is_current: !!version.is_current, is_baseline: !!version.is_baseline, details });
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (match && method === 'PATCH') {
      requireManager(user);
      const id = match[1];
      rowById('projects', id);
      requireProjectPrimary(user, id);
      const body = await readJson(req);
      const fields = parseProject(body, { partial: true });
      const costSheetChangeReason = optionalString(body.cost_sheet_change_reason, { max: 500 }) || '';
      if (fields.contract_sign_date !== undefined && fields.contract_sign_date !== null) {
        ensureDateYearWritable(fields.contract_sign_date, '签约日期');
      }
      const previousSignDate = db.prepare('SELECT contract_sign_date FROM projects WHERE id = ?').get(id)?.contract_sign_date;
      if (fields.contract_sign_date !== undefined && previousSignDate) {
        ensureDateYearWritable(previousSignDate, '原签约日期');
      }
      if (user.role === 'manager' && fields.manager_person_id !== undefined && fields.manager_person_id !== user.person_id) {
        throw new HttpError(403, '项目经理不能将项目转交给其他人');
      }
      if (fields.manager_person_id !== undefined) fields.manager_user_id = linkedManagerUserId(fields.manager_person_id);
      const costSheetJson = fields.cost_sheet;
      const coManagerIds = fields.co_manager_person_ids;
      const beforeProject = projectWithManager(id);
      delete fields.cost_sheet;
      delete fields.co_manager_person_ids;
      fields.updated_at = nowISO();
      updateRow('projects', id, fields);
      if (coManagerIds !== undefined) {
        setProjectCoManagers(id, coManagerIds, fields.manager_person_id !== undefined
          ? fields.manager_person_id
          : beforeProject.manager_person_id);
      } else if (fields.manager_person_id) {
        db.prepare('DELETE FROM project_co_managers WHERE project_id = ? AND person_id = ?')
          .run(id, fields.manager_person_id);
      }
      if (costSheetJson !== undefined && costSheetJson !== null) {
        saveCostSheetVersion(id, costSheetJson, user.id, costSheetChangeReason);
      }
      const updatedProject = projectWithManager(id);
      writeAudit(req, user, 'project.update', 'project', id, { projectId: id, before: beforeProject, after: updatedProject });
      if (updatedProject.cost_sheet_version !== beforeProject.cost_sheet_version) {
        writeAudit(req, user, 'cost_sheet.version.create', 'project', id, {
          projectId: id,
          after: { version: updatedProject.cost_sheet_version, baseline: updatedProject.cost_sheet_baseline_version },
        });
      }
      sendJson(res, 200, updatedProject);
      return true;
    }
    if (match && method === 'DELETE') {
      requireManager(user);
      const id = match[1];
      rowById('projects', id);
      requireProjectPrimary(user, id);
      const beforeProject = projectWithManager(id);
      const body = await readJson(req);
      const reason = optionalString(body.delete_reason, { max: 500 }) || '';
      db.prepare(
        'UPDATE projects SET deleted_at = ?, deleted_by = ?, delete_reason = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL'
      ).run(nowISO(), user.id, reason, nowISO(), id);
      writeAudit(req, user, 'project.delete', 'project', id, {
        projectId: id, before: beforeProject, after: { deleted_at: nowISO(), delete_reason: reason },
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/restore$/);
    if (match && method === 'POST') {
      requireManager(user);
      const id = match[1];
      const project = db.prepare('SELECT * FROM projects WHERE id = ? AND deleted_at IS NOT NULL').get(id);
      if (!project) throw new HttpError(404, '回收站中不存在该项目');
      if (user.role === 'manager' && project.manager_person_id !== user.person_id) {
        throw new HttpError(403, '只有项目主负责人可以恢复项目');
      }
      db.prepare('UPDATE projects SET deleted_at = NULL, deleted_by = NULL, delete_reason = \'\', updated_at = ? WHERE id = ?').run(nowISO(), id);
      const restored = projectWithManager(id);
      writeAudit(req, user, 'project.restore', 'project', id, { projectId: id, before: { deleted_at: project.deleted_at, delete_reason: project.delete_reason }, after: restored });
      sendJson(res, 200, restored);
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/permanent$/);
    if (match && method === 'DELETE') {
      requireAdmin(user);
      const id = match[1];
      const project = rowById('projects', id);
      if (!project.deleted_at) throw new HttpError(400, '只能永久删除回收站中的项目');
      const files = db.prepare('SELECT storage_path FROM attachments WHERE project_id = ?').all(id);
      db.exec('BEGIN');
      try {
        db.prepare('UPDATE transactions SET project_id = NULL, invoice_plan_id = NULL WHERE project_id = ?').run(id);
        db.prepare('DELETE FROM projects WHERE id = ?').run(id);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      for (const file of files) {
        try { fs.unlinkSync(path.join(uploadDir, file.storage_path)); } catch { /* ignore missing file */ }
      }
      writeAudit(req, user, 'project.purge', 'project', id, { projectId: id, before: project });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/transactions' && method === 'GET') {
      requireManager(user);
      const urlObj = new URL(req.url, 'http://localhost');
      const page = Math.max(1, Number.parseInt(urlObj.searchParams.get('page') || '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(urlObj.searchParams.get('page_size') || '25', 10) || 25));
      const search = (urlObj.searchParams.get('search') || '').trim();
      const type = urlObj.searchParams.get('type') || '';
      const projectId = urlObj.searchParams.get('project_id') || '';
      const category = urlObj.searchParams.get('category') || '';
      const filters = ['t.deleted_at IS NULL', '(t.project_id IS NULL OR EXISTS (SELECT 1 FROM projects pj WHERE pj.id = t.project_id AND pj.deleted_at IS NULL))'];
      const params = [];
      if (user.role === 'manager') {
        filters.push('t.project_id IN (SELECT p.id FROM projects p WHERE (p.manager_person_id = ? OR EXISTS (SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?)))');
        params.push(user.person_id, user.person_id);
      }
      if (type === 'income' || type === 'expense') { filters.push('t.type = ?'); params.push(type); }
      if (projectId) { filters.push('t.project_id = ?'); params.push(projectId); }
      if (category) { filters.push('t.category = ?'); params.push(category); }
      if (search) {
        filters.push('(t.description LIKE ? OR t.category LIKE ?)');
        const like = `%${search}%`;
        params.push(like, like);
      }
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const summary = db.prepare(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(CASE WHEN t.type = 'income' THEN t.amount ELSE 0 END), 0) AS income,
                COALESCE(SUM(CASE WHEN t.type = 'expense' THEN t.amount ELSE 0 END), 0) AS expense
         FROM transactions t ${where}`
      ).get(...params);
      const items = db.prepare(
        `SELECT t.* FROM transactions t ${where}
         ORDER BY t.transaction_date DESC, t.created_at DESC
         LIMIT ? OFFSET ?`
      ).all(...params, pageSize, (page - 1) * pageSize);
      const categories = db.prepare(
        `SELECT DISTINCT t.category FROM transactions t ${where} ORDER BY t.category`
      ).all(...params).map((row) => row.category);
      sendJson(res, 200, {
        items, total: summary.count, page, page_size: pageSize,
        summary: { income: summary.income, expense: summary.expense },
        categories,
      });
      return true;
    }

    if (pathname === '/api/transactions/check-duplicates' && method === 'POST') {
      requireManager(user);
      const body = await readJson(req);
      if (!Array.isArray(body.rows)) throw new HttpError(400, '导入数据格式不正确');
      const results = body.rows.map((row) => {
        if (!row || typeof row !== 'object') return { duplicate: false };
        if (user.role === 'manager') {
          if (!row.project_id) return { duplicate: false, error: '项目经理导入时必须指定项目' };
          requireProjectManager(user, row.project_id);
        }
        const projectId = row.project_id || null;
        const duplicate = db.prepare(
          `SELECT id FROM transactions
           WHERE deleted_at IS NULL
             AND COALESCE(project_id, '') = ?
             AND type = ? AND transaction_date = ? AND amount = ?
             AND category = ? AND description = ?
           LIMIT 1`
        ).get(projectId || '', row.type, row.transaction_date, row.amount, row.category, row.description || '');
        return { duplicate: Boolean(duplicate) };
      });
      sendJson(res, 200, { results });
      return true;
    }

    if (pathname === '/api/transactions' && method === 'POST') {
      requireManager(user);
      const body = await readJson(req);
      const fields = parseTransaction(body);
      ensureDateYearWritable(fields.transaction_date, '交易日期');
      if (user.role === 'manager') {
        if (!fields.project_id) throw new HttpError(403, '项目经理只能为负责的项目记账');
        requireProjectManager(user, fields.project_id);
      }
      const normalized = normalizeTransactionLinks({
        type: fields.type,
        projectId: fields.project_id ?? null,
        category: fields.category,
        budgetCategory: fields.budget_category,
        invoicePlanId: fields.invoice_plan_id,
      });
      fields.budget_category = normalized.budget_category;
      fields.invoice_plan_id = normalized.invoice_plan_id;
      const id = randomUUID();
      db.prepare(
        `INSERT INTO transactions (id, project_id, type, category, description, amount, transaction_date, created_by, budget_category, invoice_plan_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, fields.project_id ?? null, fields.type, fields.category, fields.description ?? '',
        fields.amount, fields.transaction_date, user.id, fields.budget_category, fields.invoice_plan_id, nowISO()
      );
      const createdTransaction = rowById('transactions', id);
      writeAudit(req, user, 'transaction.create', 'transaction', id, {
        projectId: fields.project_id ?? null, after: createdTransaction,
      });
      sendJson(res, 201, createdTransaction);
      return true;
    }

    match = pathname.match(/^\/api\/transactions\/([^/]+)$/);
    if (match && method === 'PATCH') {
      requireManager(user);
      const id = match[1];
      const existing = rowById('transactions', id);
      if (existing.deleted_at) throw new HttpError(404, '收支记录不存在');
      if (existing.project_id) {
        const parent = rowById('projects', existing.project_id);
        if (parent.deleted_at) throw new HttpError(404, '项目不存在');
      }
      if (user.role === 'manager') {
        if (!existing.project_id) throw new HttpError(403, '只能管理自己负责项目的收支');
        requireProjectManager(user, existing.project_id);
      }
      const fields = parseTransaction(await readJson(req), { partial: true });
      ensureDateYearWritable(existing.transaction_date, '交易日期');
      ensureDateYearWritable(fields.transaction_date ?? existing.transaction_date, '交易日期');
      const nextType = fields.type ?? existing.type;
      const nextProjectId = fields.project_id !== undefined ? fields.project_id : existing.project_id;
      if (user.role === 'manager') {
        if (!nextProjectId) throw new HttpError(403, '项目经理只能为负责的项目记账');
        requireProjectManager(user, nextProjectId);
      }
      const nextCategory = fields.category ?? existing.category;
      let nextBudget = fields.budget_category !== undefined ? fields.budget_category : existing.budget_category;
      let nextInvoice = fields.invoice_plan_id !== undefined ? fields.invoice_plan_id : existing.invoice_plan_id;

      if (fields.project_id !== undefined && fields.project_id !== existing.project_id && fields.invoice_plan_id === undefined) {
        nextInvoice = null;
      }
      if (fields.type !== undefined && fields.type !== existing.type) {
        if (nextType === 'income') {
          nextBudget = null;
          if (fields.invoice_plan_id === undefined) nextInvoice = null;
        } else {
          nextInvoice = null;
        }
      }
      if (fields.category !== undefined && fields.budget_category === undefined && nextType === 'expense') {
        nextBudget = defaultBudgetCategory(nextCategory);
      }

      const normalized = normalizeTransactionLinks({
        type: nextType,
        projectId: nextProjectId,
        category: nextCategory,
        budgetCategory: nextBudget,
        invoicePlanId: nextInvoice,
      });
      fields.budget_category = normalized.budget_category;
      fields.invoice_plan_id = normalized.invoice_plan_id;
      const updatedTransaction = updateRow('transactions', id, fields);
      writeAudit(req, user, 'transaction.update', 'transaction', id, {
        projectId: updatedTransaction.project_id, before: existing, after: updatedTransaction,
      });
      sendJson(res, 200, updatedTransaction);
      return true;
    }
    if (match && method === 'DELETE') {
      requireManager(user);
      const id = match[1];
      const existing = rowById('transactions', id);
      if (existing.deleted_at) throw new HttpError(404, '收支记录不存在');
      if (existing.project_id) {
        const parent = rowById('projects', existing.project_id);
        if (parent.deleted_at) throw new HttpError(404, '项目不存在');
      }
      if (user.role === 'manager') {
        if (!existing.project_id) throw new HttpError(403, '只能管理自己负责项目的收支');
        requireProjectManager(user, existing.project_id);
      }
      const body = await readJson(req);
      const reason = optionalString(body.delete_reason, { max: 500 }) || '';
      ensureDateYearWritable(existing.transaction_date, '交易日期');
      db.prepare(
        'UPDATE transactions SET deleted_at = ?, deleted_by = ?, delete_reason = ? WHERE id = ?'
      ).run(nowISO(), user.id, reason, id);
      writeAudit(req, user, 'transaction.delete', 'transaction', id, {
        projectId: existing.project_id, before: existing,
        after: { deleted_at: nowISO(), delete_reason: reason },
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    match = pathname.match(/^\/api\/transactions\/([^/]+)\/restore$/);
    if (match && method === 'POST') {
      requireManager(user);
      const id = match[1];
      const existing = db.prepare('SELECT * FROM transactions WHERE id = ? AND deleted_at IS NOT NULL').get(id);
      if (!existing) throw new HttpError(404, '回收站中不存在该收支记录');
      ensureDateYearWritable(existing.transaction_date, '交易日期');
      if (user.role === 'manager') {
        if (!existing.project_id) throw new HttpError(403, '只能恢复自己负责项目的收支');
        requireProjectManager(user, existing.project_id);
      }
      db.prepare('UPDATE transactions SET deleted_at = NULL, deleted_by = NULL, delete_reason = \'\' WHERE id = ?').run(id);
      const restored = rowById('transactions', id);
      writeAudit(req, user, 'transaction.restore', 'transaction', id, {
        projectId: existing.project_id, before: { deleted_at: existing.deleted_at, delete_reason: existing.delete_reason }, after: restored,
      });
      sendJson(res, 200, restored);
      return true;
    }

    match = pathname.match(/^\/api\/transactions\/([^/]+)\/permanent$/);
    if (match && method === 'DELETE') {
      requireAdmin(user);
      const id = match[1];
      const existing = rowById('transactions', id);
      if (!existing.deleted_at) throw new HttpError(400, '只能永久删除回收站中的收支记录');
      ensureDateYearWritable(existing.transaction_date, '交易日期');
      db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
      writeAudit(req, user, 'transaction.purge', 'transaction', id, {
        projectId: existing.project_id, before: existing,
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/persons' && method === 'POST') {
      requireManager(user);
      const body = await readJson(req);
      const fields = parsePerson(body);
      const id = randomUUID();
      db.prepare(
        'INSERT INTO persons (id, name, role, email, phone, department, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        id, fields.name, fields.role ?? 'other', fields.email ?? '', fields.phone ?? '',
        fields.department ?? '', fields.is_active ?? 1, nowISO()
      );
      const createdPerson = mapPerson(rowById('persons', id));
      writeAudit(req, user, 'person.create', 'person', id, { after: createdPerson });
      sendJson(res, 201, createdPerson);
      return true;
    }

    match = pathname.match(/^\/api\/persons\/([^/]+)$/);
    if (match && method === 'PATCH') {
      requireManager(user);
      const id = match[1];
      const existingPerson = rowById('persons', id);
      const fields = parsePerson(await readJson(req), { partial: true });
      const linkedAccount = db.prepare(
        'SELECT id, email FROM users WHERE person_id = ?'
      ).get(id);
      if (fields.email !== undefined && linkedAccount && fields.email && (
        !existingPerson.email || existingPerson.email.toLowerCase() === linkedAccount.email.toLowerCase()
      )) {
        const conflict = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id <> ?')
          .get(fields.email, linkedAccount.id);
        if (conflict) throw new HttpError(400, '该邮箱已被其他账号使用');
      }
      const updatedPerson = updateRow('persons', id, fields);
      if (linkedAccount) {
        if (fields.name !== undefined) {
          db.prepare('UPDATE users SET full_name = ? WHERE id = ?').run(fields.name, linkedAccount.id);
        }
        if (fields.email !== undefined && fields.email && (
          !existingPerson.email || existingPerson.email.toLowerCase() === linkedAccount.email.toLowerCase()
        )) {
          db.prepare('UPDATE users SET email = ? WHERE id = ?').run(fields.email, linkedAccount.id);
        }
      }
      const auditPerson = mapPerson(updatedPerson);
      writeAudit(req, user, 'person.update', 'person', id, { before: mapPerson(existingPerson), after: auditPerson });
      sendJson(res, 200, auditPerson);
      return true;
    }
    if (match && method === 'DELETE') {
      requireManager(user);
      const id = match[1];
      rowById('persons', id);
      const linkedUser = db.prepare('SELECT full_name FROM users WHERE person_id = ?').get(id);
      if (linkedUser) {
        throw new HttpError(400, `该人员已开通登录账号“${linkedUser.full_name}”，请先在账号管理中删除对应账号`);
      }
      const deletedPerson = mapPerson(rowById('persons', id));
      db.prepare('DELETE FROM persons WHERE id = ?').run(id);
      writeAudit(req, user, 'person.delete', 'person', id, { before: deletedPerson });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/assignments' && method === 'POST') {
      requireManager(user);
      const body = await readJson(req);
      const projectId = requiredString(body.project_id, '项目');
      const personId = requiredString(body.person_id, '人员');
      rowById('projects', projectId);
      requireProjectManager(user, projectId);
      rowById('persons', personId);
      const existing = db.prepare(
        'SELECT a.id FROM project_assignments a JOIN projects p ON p.id = a.project_id WHERE a.project_id = ? AND a.person_id = ? AND p.deleted_at IS NULL'
      ).get(projectId, personId);
      if (existing) throw new HttpError(400, '该人员已分配到该项目');
      const hours = requiredNumber(body.planned_hours, '计划工时', { min: 1, max: 100000 });
      const id = randomUUID();
      db.prepare(
        'INSERT INTO project_assignments (id, project_id, person_id, planned_hours, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(id, projectId, personId, hours, nowISO());
      sendJson(res, 201, rowById('project_assignments', id));
      return true;
    }

    match = pathname.match(/^\/api\/assignments\/([^/]+)$/);
    if (match && method === 'PATCH') {
      requireManager(user);
      const id = match[1];
      const existingAssignment = rowById('project_assignments', id);
      requireProjectManager(user, existingAssignment.project_id);
      const body = await readJson(req);
      const hours = requiredNumber(body.planned_hours, '计划工时', { min: 1, max: 100000 });
      sendJson(res, 200, updateRow('project_assignments', id, { planned_hours: hours }));
      return true;
    }
    if (match && method === 'DELETE') {
      requireManager(user);
      const id = match[1];
      const existingAssignment = rowById('project_assignments', id);
      requireProjectManager(user, existingAssignment.project_id);
      db.prepare('DELETE FROM project_assignments WHERE id = ?').run(id);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/timesheets' && method === 'GET') {
      const urlObj = new URL(req.url, 'http://localhost');
      const page = Math.max(1, Number.parseInt(urlObj.searchParams.get('page') || '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(urlObj.searchParams.get('page_size') || '25', 10) || 25));
      const search = (urlObj.searchParams.get('search') || '').trim();
      const projectId = urlObj.searchParams.get('project_id') || '';
      const personId = urlObj.searchParams.get('person_id') || '';
      const filters = ['(ts.project_id IS NULL OR EXISTS (SELECT 1 FROM projects pj WHERE pj.id = ts.project_id AND pj.deleted_at IS NULL))'];
      const params = [];
      if (user.role === 'employee') {
        if (!user.person_id) throw new HttpError(403, '当前账号未关联人员档案');
        filters.push('ts.person_id = ?');
        params.push(user.person_id);
      } else if (user.role === 'manager') {
        filters.push('ts.project_id IN (SELECT p.id FROM projects p WHERE (p.manager_person_id = ? OR EXISTS (SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?)))');
        params.push(user.person_id, user.person_id);
      }
      if (projectId) { filters.push('ts.project_id = ?'); params.push(projectId); }
      if (personId) { filters.push('ts.person_id = ?'); params.push(personId); }
      if (search) {
        filters.push('(ts.description LIKE ? OR p.name LIKE ?)');
        const like = `%${search}%`;
        params.push(like, like);
      }
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const summary = db.prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(ts.hours), 0) AS hours,
                COUNT(DISTINCT ts.person_id) AS persons
         FROM timesheets ts LEFT JOIN persons p ON p.id = ts.person_id ${where}`
      ).get(...params);
      const items = db.prepare(
        `SELECT ts.* FROM timesheets ts LEFT JOIN persons p ON p.id = ts.person_id ${where}
         ORDER BY ts.date DESC, ts.created_at DESC
         LIMIT ? OFFSET ?`
      ).all(...params, pageSize, (page - 1) * pageSize);
      sendJson(res, 200, {
        items, total: summary.count, page, page_size: pageSize,
        summary: { hours: summary.hours, persons: summary.persons },
      });
      return true;
    }

    if (pathname === '/api/timesheets' && method === 'POST') {
      const body = await readJson(req);
      const fields = parseTimesheet(body, user);
      ensureDateYearWritable(fields.date, '日期');
      const id = randomUUID();
      db.prepare(
        'INSERT INTO timesheets (id, project_id, person_id, date, hours, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(
        id, fields.project_id, fields.person_id, fields.date, fields.hours,
        fields.description ?? '', nowISO()
      );
      const createdTimesheet = rowById('timesheets', id);
      writeAudit(req, user, 'timesheet.create', 'timesheet', id, {
        projectId: createdTimesheet.project_id, after: createdTimesheet,
      });
      sendJson(res, 201, createdTimesheet);
      return true;
    }

    match = pathname.match(/^\/api\/timesheets\/([^/]+)$/);
    if (match && method === 'PATCH') {
      const id = match[1];
      const existing = rowById('timesheets', id);
      if (user.role === 'employee' && existing.person_id !== user.person_id) {
        throw new HttpError(403, '只能修改自己的工时记录');
      }
      const fields = parseTimesheet(await readJson(req), user, { partial: true, existing });
      ensureDateYearWritable(existing.date, '日期');
      ensureDateYearWritable(fields.date ?? existing.date, '日期');
      const updatedTimesheet = updateRow('timesheets', id, fields);
      writeAudit(req, user, 'timesheet.update', 'timesheet', id, {
        projectId: updatedTimesheet.project_id, before: existing, after: updatedTimesheet,
      });
      sendJson(res, 200, updatedTimesheet);
      return true;
    }
    if (match && method === 'DELETE') {
      const id = match[1];
      const existing = rowById('timesheets', id);
      if (user.role === 'employee' && existing.person_id !== user.person_id) {
        throw new HttpError(403, '只能删除自己的工时记录');
      }
      if (user.role === 'manager') requireProjectManager(user, existing.project_id);
      ensureDateYearWritable(existing.date, '日期');
      db.prepare('DELETE FROM timesheets WHERE id = ?').run(id);
      writeAudit(req, user, 'timesheet.delete', 'timesheet', id, {
        projectId: existing.project_id, before: existing,
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/invoices' && method === 'POST') {
      requireManager(user);
      const body = await readJson(req);
      const projectId = requiredString(body.project_id, '项目');
      rowById('projects', projectId);
      requireProjectManager(user, projectId);
      if (!INVOICE_STATUSES.includes(body.status ?? 'unbilled')) throw new HttpError(400, '回款状态无效');
      const invoiceDate = requiredDate(body.date, '日期');
      ensureDateYearWritable(invoiceDate, '日期');
      const percentage = requiredNumber(body.percentage, '比例', { min: 1, max: 100 });
      const used = db.prepare(
        'SELECT COALESCE(SUM(percentage), 0) AS total FROM invoice_plans WHERE project_id = ?'
      ).get(projectId).total;
      if (used + percentage > 100) {
        throw new HttpError(400, `回款比例合计不能超过 100%，剩余 ${Math.max(0, 100 - used)}%`);
      }
      const id = randomUUID();
      db.prepare(
        'INSERT INTO invoice_plans (id, project_id, date, stage, percentage, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(
        id, projectId, invoiceDate, requiredString(body.stage, '阶段', { max: 120 }),
        percentage, body.status ?? 'unbilled', nowISO()
      );
      const createdInvoice = rowById('invoice_plans', id);
      writeAudit(req, user, 'invoice.create', 'invoice', id, { projectId, after: createdInvoice });
      sendJson(res, 201, createdInvoice);
      return true;
    }

    match = pathname.match(/^\/api\/invoices\/([^/]+)$/);
    if (match && method === 'PATCH') {
      requireManager(user);
      const id = match[1];
      const existing = rowById('invoice_plans', id);
      requireProjectManager(user, existing.project_id);
      const body = await readJson(req);
      const fields = {};
      if (body.status !== undefined) {
        if (!INVOICE_STATUSES.includes(body.status)) throw new HttpError(400, '回款状态无效');
        fields.status = body.status;
      }
      if (body.date !== undefined) fields.date = requiredDate(body.date, '日期');
      ensureDateYearWritable(existing.date, '日期');
      if (fields.date !== undefined) ensureDateYearWritable(fields.date, '日期');
      if (body.stage !== undefined) fields.stage = requiredString(body.stage, '阶段', { max: 120 });
      if (body.percentage !== undefined) {
        const percentage = requiredNumber(body.percentage, '比例', { min: 1, max: 100 });
        const used = db.prepare(
          'SELECT COALESCE(SUM(percentage), 0) AS total FROM invoice_plans WHERE project_id = ? AND id <> ?'
        ).get(existing.project_id, id).total;
        if (used + percentage > 100) {
          throw new HttpError(400, `回款比例合计不能超过 100%，剩余 ${Math.max(0, 100 - used)}%`);
        }
        fields.percentage = percentage;
      }
      sendJson(res, 200, updateRow('invoice_plans', id, fields));
      return true;
    }
    if (match && method === 'DELETE') {
      requireManager(user);
      const id = match[1];
      const existingInvoice = rowById('invoice_plans', id);
      requireProjectManager(user, existingInvoice.project_id);
      ensureDateYearWritable(existingInvoice.date, '日期');
      db.prepare('UPDATE transactions SET invoice_plan_id = NULL WHERE invoice_plan_id = ?').run(id);
      const deletedInvoice = rowById('invoice_plans', id);
      db.prepare('DELETE FROM invoice_plans WHERE id = ?').run(id);
      writeAudit(req, user, 'invoice.delete', 'invoice', id, {
        projectId: deletedInvoice.project_id, before: deletedInvoice,
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    match = pathname.match(/^\/api\/projects\/([^/]+)\/attachments$/);
    if (match && method === 'POST') {
      requireManager(user);
      const projectId = match[1];
      rowById('projects', projectId);
      requireProjectManager(user, projectId);
      const body = await readJson(req);
      const fileName = requiredString(body.file_name, '文件名', { max: 255 });
      const ext = path.extname(fileName).toLowerCase();
      if (!ATTACHMENT_EXTENSIONS.includes(ext)) {
        throw new HttpError(400, '仅支持上传 Excel、Word、PDF 文件（.xlsx / .xls / .doc / .docx / .pdf）');
      }
      const category = body.category ?? 'other';
      if (!ATTACHMENT_CATEGORIES.includes(category)) throw new HttpError(400, '文档类型无效');
      if (typeof body.data_base64 !== 'string' || body.data_base64.length === 0) {
        throw new HttpError(400, '文件内容为空');
      }
      const buffer = Buffer.from(body.data_base64, 'base64');
      if (buffer.length === 0) throw new HttpError(400, '文件内容为空');
      if (buffer.length > MAX_FILE_BYTES) throw new HttpError(413, '文件大小不能超过 10 MB');
      const id = randomUUID();
      const storedName = `${id}${ext}`;
      fs.writeFileSync(path.join(uploadDir, storedName), buffer);
      db.prepare(
        `INSERT INTO attachments (id, project_id, file_name, file_type, file_size, category, storage_path, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, projectId, fileName, optionalString(body.file_type, { max: 200 }) || 'application/octet-stream',
        buffer.length, category, storedName, user.id, nowISO()
      );
      const createdAttachment = mapAttachment(rowById('attachments', id));
      writeAudit(req, user, 'attachment.upload', 'attachment', id, {
        projectId, after: createdAttachment,
      });
      sendJson(res, 201, createdAttachment);
      return true;
    }

    match = pathname.match(/^\/api\/attachments\/([^/]+)\/download$/);
    if (match && method === 'GET') {
      requireManager(user);
      const row = rowById('attachments', match[1]);
      requireProjectManager(user, row.project_id);
      const fullPath = path.join(uploadDir, row.storage_path);
      if (!fullPath.startsWith(path.resolve(uploadDir) + path.sep) || !fs.existsSync(fullPath)) {
        throw new HttpError(404, '附件文件不存在');
      }
      res.writeHead(200, {
        'Content-Type': row.file_type || 'application/octet-stream',
        'Content-Length': row.file_size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.file_name)}`,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(fullPath).pipe(res);
      return true;
    }

    match = pathname.match(/^\/api\/attachments\/([^/]+)$/);
    if (match && method === 'DELETE') {
      requireManager(user);
      const id = match[1];
      const row = rowById('attachments', id);
      requireProjectManager(user, row.project_id);
      db.prepare('DELETE FROM attachments WHERE id = ?').run(id);
      try { fs.unlinkSync(path.join(uploadDir, row.storage_path)); } catch { /* ignore missing file */ }
      writeAudit(req, user, 'attachment.delete', 'attachment', id, {
        projectId: row.project_id, before: mapAttachment(row),
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/recycle-bin' && method === 'GET') {
      requireManager(user);
      const urlObj = new URL(req.url, 'http://localhost');
      const type = urlObj.searchParams.get('type') === 'transaction' ? 'transaction' : 'project';
      const page = Math.max(1, Number.parseInt(urlObj.searchParams.get('page') || '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(urlObj.searchParams.get('page_size') || '30', 10) || 30));
      const params = [];
      let filters = type === 'project' ? 'p.deleted_at IS NOT NULL' : 't.deleted_at IS NOT NULL';
      if (user.role === 'manager') {
        if (type === 'project') {
          filters += ' AND p.manager_person_id = ?';
          params.push(user.person_id);
        } else {
          filters += ' AND t.project_id IN (SELECT p.id FROM projects p WHERE (p.manager_person_id = ? OR EXISTS (SELECT 1 FROM project_co_managers pcm WHERE pcm.project_id = p.id AND pcm.person_id = ?)))';
          params.push(user.person_id, user.person_id);
        }
      }
      if (type === 'project') {
        const total = db.prepare(`SELECT COUNT(*) AS count FROM projects p WHERE ${filters}`).get(...params).count;
        const items = db.prepare(
          `SELECT p.id, p.name, p.client, p.revenue, p.deleted_at, p.delete_reason,
                  d.full_name AS deleted_by_name
           FROM projects p LEFT JOIN users d ON d.id = p.deleted_by
           WHERE ${filters} ORDER BY p.deleted_at DESC LIMIT ? OFFSET ?`
        ).all(...params, pageSize, (page - 1) * pageSize);
        sendJson(res, 200, {
          type, total, page, page_size: pageSize,
          items: items.map((row) => ({
            ...row,
            days_remaining: Math.max(0, 30 - Math.floor((Date.now() - new Date(row.deleted_at).getTime()) / 86400000)),
          })),
        });
        return true;
      }
      const total = db.prepare(`SELECT COUNT(*) AS count FROM transactions t WHERE ${filters}`).get(...params).count;
      const items = db.prepare(
        `SELECT t.*, p.name AS project_name, d.full_name AS deleted_by_name
         FROM transactions t
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN users d ON d.id = t.deleted_by
         WHERE ${filters} ORDER BY t.deleted_at DESC LIMIT ? OFFSET ?`
      ).all(...params, pageSize, (page - 1) * pageSize);
      sendJson(res, 200, {
        type, total, page, page_size: pageSize,
        items: items.map((row) => ({
          ...row,
          days_remaining: Math.max(0, 30 - Math.floor((Date.now() - new Date(row.deleted_at).getTime()) / 86400000)),
        })),
      });
      return true;
    }

    sendJson(res, 404, { error: '接口不存在' });
    return true;
  }

  async function handler(req, res) {
    try {
      const handled = await handleApi(req, res);
      if (!handled) sendJson(res, 404, { error: '接口不存在' });
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        console.error('[api]', err);
        sendJson(res, 500, { error: '服务器内部错误，请稍后重试' });
      }
    }
  }

  return {
    handler,
    db,
    uploadDir,
    close() { db.close(); },
  };
}
