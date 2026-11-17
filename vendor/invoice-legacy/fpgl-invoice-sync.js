const {rememberPayee,listPayees,managePayee,assertPayeeEnabled}=require('./payee-directory');
const {registrationFields}=require('./invoice-registration-rules.cjs');
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerFpglInvoiceSyncRoutes = registerFpglInvoiceSyncRoutes;
const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const path = require("path");
const DEFAULT_TENANT_ID = "unt_demo";
const DEFAULT_TENANT_NAME = "演示单位";
const DEFAULT_DESKTOP_TOKEN = "dev-desktop-token";
const workflowDatabases = new WeakSet();
function registrationLocked(db, captureId, tenantId) {
    if (!workflowDatabases.has(db)) return false;
    const state = db.prepare("SELECT stage FROM fpgl_invoice_workflow WHERE capture_id=? AND tenant_id=?").get(captureId, tenantId);
    return Boolean(state && state.stage !== "submitted");
}
function nowIso() {
    return new Date().toISOString();
}
function randomId(prefix) {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}
function normalizeText(value, maxLength = 200) {
    if (value === undefined || value === null) {
        return "";
    }
    return String(value).trim().replace(/\s+/g, " ").slice(0, maxLength);
}
function decodeHeaderText(value, maxLength = 200) {
    const raw = normalizeText(value, maxLength * 3);
    if (!raw) {
        return "";
    }
    try {
        return normalizeText(decodeURIComponent(raw), maxLength);
    }
    catch {
        return normalizeText(raw, maxLength);
    }
}
function stringOrNull(value, maxLength = 500) {
    const text = normalizeText(value, maxLength);
    return text || null;
}
function numberOrNull(value) {
    if (value === undefined || value === null || value === "") {
        return null;
    }
    const num = Number(String(value).replace(/[,\s]/g, ""));
    return Number.isFinite(num) ? num : null;
}
function base64url(input) {
    return Buffer.from(input).toString("base64url");
}
function signToken(payload, secret) {
    const body = base64url(JSON.stringify(payload));
    const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
    return `${body}.${sig}`;
}
function verifyToken(token, secret) {
    const [body, sig] = String(token || "").split(".");
    if (!body || !sig) {
        throw Object.assign(new Error("Invalid token"), { statusCode: 401 });
    }
    const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
    if (Buffer.byteLength(sig) !== Buffer.byteLength(expected) ||
        !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
        throw Object.assign(new Error("Invalid token"), { statusCode: 401 });
    }
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (payload.exp && Date.now() / 1000 > payload.exp) {
        throw Object.assign(new Error("Token expired"), { statusCode: 401 });
    }
    return payload;
}
function getBearer(req) {
    const header = req.headers.authorization || "";
    const match = String(header).match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : "";
}
function normalizeStatus(value) {
    const allowed = new Set(["pending", "buyer_mismatch", "pulled", "imported", "duplicate", "rejected", "error"]);
    const status = normalizeText(value, 32) || "pending";
    if (!allowed.has(status)) {
        throw Object.assign(new Error("Invalid status"), { statusCode: 400 });
    }
    return status;
}
function readRequestBuffer(req, maxBytes = 10 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on("data", chunk => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(Object.assign(new Error("文件不能超过 10MB"), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}
function parseContentDisposition(value) {
    const result = {};
    for (const part of String(value || "").split(";")) {
        const [rawKey, ...rawValue] = part.trim().split("=");
        if (!rawKey || !rawValue.length) {
            continue;
        }
        result[rawKey.toLowerCase()] = rawValue.join("=").replace(/^"|"$/g, "");
    }
    return result;
}
async function readMultipart(req) {
    const contentType = String(req.headers["content-type"] || "");
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!match) {
        throw Object.assign(new Error("Missing multipart boundary"), { statusCode: 400 });
    }
    const boundaryText = match[1] || match[2];
    const body = await readRequestBuffer(req);
    const boundary = Buffer.from(`--${boundaryText}`);
    const headerSep = Buffer.from("\r\n\r\n");
    const fields = {};
    const files = [];
    let cursor = body.indexOf(boundary);
    while (cursor !== -1) {
        cursor += boundary.length;
        if (body[cursor] === 45 && body[cursor + 1] === 45) {
            break;
        }
        if (body[cursor] === 13 && body[cursor + 1] === 10) {
            cursor += 2;
        }
        const headerEnd = body.indexOf(headerSep, cursor);
        if (headerEnd === -1) {
            break;
        }
        const headersText = body.slice(cursor, headerEnd).toString("utf8");
        const dataStart = headerEnd + headerSep.length;
        const next = body.indexOf(Buffer.from(`\r\n--${boundaryText}`), dataStart);
        if (next === -1) {
            break;
        }
        const headers = {};
        for (const line of headersText.split(/\r\n/)) {
            const pos = line.indexOf(":");
            if (pos > 0) {
                headers[line.slice(0, pos).trim().toLowerCase()] = line.slice(pos + 1).trim();
            }
        }
        const disposition = parseContentDisposition(headers["content-disposition"]);
        const name = disposition.name || "";
        const data = body.slice(dataStart, next);
        if (disposition.filename) {
            files.push({
                fieldName: name,
                fileName: path.basename(disposition.filename),
                mimeType: headers["content-type"] || "application/octet-stream",
                data,
            });
        }
        else if (name) {
            fields[name] = data.toString("utf8");
        }
        cursor = next + 2;
    }
    return { fields, files };
}
function ensureDir(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}
function sanitizeFileName(name) {
    const fallback = `attachment_${Date.now()}`;
    return path.basename(String(name || fallback))
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
        .replace(/\s+/g, "_")
        .slice(0, 120) || fallback;
}
function extensionFromFile(fileName, mimeType) {
    const ext = path.extname(fileName || "").toLowerCase();
    if (ext) {
        return ext;
    }
    const map = {
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
        "image/bmp": ".bmp",
        "application/pdf": ".pdf",
    };
    return map[String(mimeType || "").toLowerCase()] || ".bin";
}
function attachmentStorageKey(tenantId, captureId, attachmentId, ext) {
    return path.join(sanitizeFileName(tenantId), sanitizeFileName(captureId), `${attachmentId}${ext}`);
}
function attachmentAbsolutePath(options, storageKey) {
    const base = path.resolve(options.attachmentDir);
    const target = path.resolve(base, storageKey);
    if (!target.startsWith(base + path.sep) && target !== base) {
        throw Object.assign(new Error("Invalid attachment path"), { statusCode: 400 });
    }
    return target;
}
function attachmentView(row) {
    return {
        id: row.id,
        capture_id: row.capture_id,
        file_name: row.file_name,
        mime_type: row.mime_type,
        file_size: row.file_size,
        sha256: row.sha256,
        created_at: row.created_at,
    };
}
function listAttachments(db, captureId) {
    return db.prepare(`
    SELECT * FROM fpgl_invoice_attachments
    WHERE capture_id = ?
    ORDER BY created_at ASC
  `).all(captureId).map(attachmentView);
}
function migrate(db) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS fpgl_units (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fpgl_users (
      id TEXT PRIMARY KEY,
      wechat_openid TEXT NOT NULL UNIQUE,
      wechat_unionid TEXT,
      name TEXT,
      phone TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fpgl_unit_members (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS fpgl_mobile_accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fpgl_mobile_account_units (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(account_id, tenant_id)
    );

    CREATE TABLE IF NOT EXISTS fpgl_desktop_clients (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT,
      license_key TEXT,
      status TEXT NOT NULL,
      last_seen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, device_id)
    );

    CREATE TABLE IF NOT EXISTS fpgl_invoice_facts (
      id TEXT PRIMARY KEY,
      invoice_key TEXT NOT NULL UNIQUE,
      qr_raw TEXT,
      invoice_type TEXT,
      invoice_code TEXT,
      invoice_no TEXT,
      issue_date TEXT,
      check_code TEXT,
      total_amount NUMERIC,
      amount_without_tax NUMERIC,
      tax_amount NUMERIC,
      seller_name TEXT,
      seller_tax_no TEXT,
      buyer_name TEXT,
      buyer_tax_no TEXT,
      remark TEXT,
      verify_status TEXT,
      verify_provider TEXT,
      verify_message TEXT,
      verify_raw TEXT,
      verified_at TEXT,
      first_capture_id TEXT,
      first_tenant_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fpgl_invoice_captures (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      created_by TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      qr_raw TEXT,
      invoice_type TEXT,
      invoice_code TEXT,
      invoice_no TEXT,
      issue_date TEXT,
      check_code TEXT,
      total_amount NUMERIC,
      amount_without_tax NUMERIC,
      tax_amount NUMERIC,
      seller_name TEXT,
      seller_tax_no TEXT,
      buyer_name TEXT,
      buyer_tax_no TEXT,
      remark TEXT,
      client_request_id TEXT NOT NULL,
      desktop_invoice_id TEXT,
      desktop_result TEXT,
      duplicate_reason TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, client_request_id)
    );

    CREATE TABLE IF NOT EXISTS fpgl_invoice_attachments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      capture_id TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      file_name TEXT,
      mime_type TEXT,
      file_size INTEGER,
      sha256 TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_fpgl_invoice_attachments_capture
      ON fpgl_invoice_attachments(capture_id, created_at);

    CREATE TABLE IF NOT EXISTS fpgl_sync_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_fpgl_invoice_captures_tenant_status_updated
      ON fpgl_invoice_captures(tenant_id, status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_fpgl_invoice_captures_tenant_invoice_no
      ON fpgl_invoice_captures(tenant_id, invoice_no);
    CREATE INDEX IF NOT EXISTS idx_fpgl_invoice_captures_tenant_qr_raw
      ON fpgl_invoice_captures(tenant_id, qr_raw);
    CREATE INDEX IF NOT EXISTS idx_fpgl_invoice_facts_qr_raw
      ON fpgl_invoice_facts(qr_raw);
    CREATE INDEX IF NOT EXISTS idx_fpgl_invoice_facts_invoice_no
      ON fpgl_invoice_facts(invoice_no, invoice_code);
    CREATE INDEX IF NOT EXISTS idx_fpgl_invoice_facts_buyer
      ON fpgl_invoice_facts(buyer_name, buyer_tax_no);

    CREATE TABLE IF NOT EXISTS fpgl_account_subjects (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      dept_eco_class TEXT,
      default_summary TEXT,
      sort_order INTEGER,
      is_common INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, name)
    );

    CREATE INDEX IF NOT EXISTS idx_fpgl_account_subjects_tenant
      ON fpgl_account_subjects(tenant_id, is_common DESC, sort_order, name);
  `);
    ensureColumn(db, "fpgl_invoice_captures", "global_invoice_id", "TEXT");
    ensureColumn(db, "fpgl_invoice_captures", "verify_status", "TEXT");
    ensureColumn(db, "fpgl_invoice_captures", "verify_provider", "TEXT");
    ensureColumn(db, "fpgl_invoice_captures", "verify_message", "TEXT");
    ensureColumn(db, "fpgl_invoice_captures", "verify_raw", "TEXT");
    ensureColumn(db, "fpgl_invoice_captures", "verified_at", "TEXT");
    ensureColumn(db, "fpgl_invoice_captures", "account_subject", "TEXT");
    ensureColumn(db, "fpgl_users", "account_id", "TEXT");
    for(const key of registrationFields)ensureColumn(db,'fpgl_invoice_captures',key,key==='pay_amount'?'NUMERIC':'TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS fpgl_payee_directory(tenant_id TEXT NOT NULL,source_uid TEXT NOT NULL,payee_name TEXT NOT NULL,payee_bank TEXT NOT NULL,payee_account TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,source_uid));`);

}
function ensureColumn(db, tableName, columnName, columnSql) {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!rows.some(row => row.name === columnName)) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnSql}`);
    }
}
function seedDefaultUnit(db, options) {
    const now = nowIso();
    db.prepare(`
    INSERT OR IGNORE INTO fpgl_units (id, name, code, status, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(options.defaultTenantId, options.defaultTenantName, options.defaultTenantCode || "DEMO", now, now);
}
function event(db, tenantId, entityType, entityId, eventType, payload) {
    db.prepare(`
    INSERT INTO fpgl_sync_events (id, tenant_id, entity_type, entity_id, event_type, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(randomId("evt"), tenantId, entityType, entityId, eventType, JSON.stringify(payload || {}), nowIso());
}
function upsertUser(db, openid, unionid, accountId) {
    const now = nowIso();
    const existing = db.prepare("SELECT * FROM fpgl_users WHERE wechat_openid = ?").get(openid);
    if (existing) {
        db.prepare("UPDATE fpgl_users SET wechat_unionid = COALESCE(?, wechat_unionid), account_id = COALESCE(?, account_id), updated_at = ? WHERE id = ?")
            .run(unionid || null, accountId || null, now, existing.id);
        return db.prepare("SELECT * FROM fpgl_users WHERE id = ?").get(existing.id);
    }
    const user = {
        id: randomId("usr"),
        wechat_openid: openid,
        wechat_unionid: unionid || null,
        account_id: accountId || null,
        name: null,
        phone: null,
        status: "active",
        created_at: now,
        updated_at: now,
    };
    db.prepare(`
    INSERT INTO fpgl_users (id, wechat_openid, wechat_unionid, account_id, name, phone, status, created_at, updated_at)
    VALUES (@id, @wechat_openid, @wechat_unionid, @account_id, @name, @phone, @status, @created_at, @updated_at)
  `).run(user);
    return user;
}
function ensureMembership(db, tenantId, userId, role) {
    const now = nowIso();
    db.prepare(`
    INSERT OR IGNORE INTO fpgl_unit_members (id, tenant_id, user_id, role, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?)
  `).run(randomId("mem"), tenantId, userId, role || "staff", now, now);
    db.prepare(`
    UPDATE fpgl_unit_members
    SET role = ?, status = 'active', updated_at = ?
    WHERE tenant_id = ? AND user_id = ?
  `).run(role || "staff", now, tenantId, userId);
}
function getMembership(db, tenantId, userId) {
    return db.prepare(`
    SELECT * FROM fpgl_unit_members
    WHERE tenant_id = ? AND user_id = ? AND status = 'active'
  `).get(tenantId, userId);
}
function listUnitsForUser(db, userId) {
    return db.prepare(`
    SELECT u.id, u.name, u.code, m.role
    FROM fpgl_unit_members m
    JOIN fpgl_units u ON u.id = m.tenant_id
    WHERE m.user_id = ? AND m.status = 'active' AND u.status = 'active'
    ORDER BY u.created_at ASC
  `).all(userId);
}
function normalizeAccountName(value) {
    const text = normalizeText(value, 80);
    return text ? text.toLowerCase() : null;
}
function hashPassword(password) {
    const iterations = 120000;
    const salt = crypto.randomBytes(16).toString("base64url");
    const hash = crypto.pbkdf2Sync(String(password), salt, iterations, 32, "sha256").toString("base64url");
    return `pbkdf2_sha256$${iterations}$${salt}$${hash}`;
}
function verifyPassword(password, storedHash) {
    const parts = String(storedHash || "").split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256")
        return false;
    const iterations = Number(parts[1]);
    if (!Number.isSafeInteger(iterations) || iterations < 10000)
        return false;
    const expected = Buffer.from(parts[3], "base64url");
    const actual = crypto.pbkdf2Sync(String(password), parts[2], iterations, expected.length, "sha256");
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
function ensureAccountUnitMembership(db, accountId, tenantId, role) {
    const now = nowIso();
    db.prepare(`
    INSERT OR IGNORE INTO fpgl_mobile_account_units (id, account_id, tenant_id, role, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?)
  `).run(randomId("mau"), accountId, tenantId, role || "staff", now, now);
    db.prepare(`
    UPDATE fpgl_mobile_account_units
    SET role = ?, status = 'active', updated_at = ?
    WHERE account_id = ? AND tenant_id = ?
  `).run(role || "staff", now, accountId, tenantId);
}
function seedConfiguredMobileAccount(db, options) {
    const username = normalizeAccountName(options.mobileDemoUsername);
    const password = normalizeText(options.mobileDemoPassword, 200);
    if (!username || !password)
        return;
    const now = nowIso();
    const existing = db.prepare("SELECT * FROM fpgl_mobile_accounts WHERE username = ?").get(username);
    const displayName = normalizeText(options.mobileDemoDisplayName, 80) || username;
    let accountId = existing && existing.id;
    if (existing) {
        db.prepare(`
      UPDATE fpgl_mobile_accounts
      SET display_name = ?, status = 'active', updated_at = ?
      WHERE id = ?
    `).run(displayName, now, existing.id);
    }
    else {
        accountId = randomId("acct");
        db.prepare(`
      INSERT INTO fpgl_mobile_accounts (id, username, password_hash, display_name, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?)
    `).run(accountId, username, hashPassword(password), displayName, now, now);
    }
    ensureAccountUnitMembership(db, accountId, options.defaultTenantId, "owner");
}
function authenticateMobileAccount(db, username, password) {
    const accountName = normalizeAccountName(username);
    const rawPassword = normalizeText(password, 200);
    if (!accountName || !rawPassword)
        return null;
    const account = db.prepare(`
    SELECT * FROM fpgl_mobile_accounts WHERE username = ? AND status = 'active'
  `).get(accountName);
    if (!account || !verifyPassword(rawPassword, account.password_hash))
        return null;
    return account;
}
function changeMobileAccountPassword(db, accountId, oldPassword, newPassword) {
    const oldRaw = normalizeText(oldPassword, 200);
    const nextRaw = normalizeText(newPassword, 200);
    if (!oldRaw || !nextRaw) {
        throw Object.assign(new Error("请输入原密码和新密码"), { statusCode: 400 });
    }
    if (nextRaw.length < 6) {
        throw Object.assign(new Error("新密码至少 6 位"), { statusCode: 400 });
    }
    const account = db.prepare(`
    SELECT * FROM fpgl_mobile_accounts WHERE id = ? AND status = 'active'
  `).get(accountId);
    if (!account) {
        throw Object.assign(new Error("账号不存在"), { statusCode: 404 });
    }
    if (!verifyPassword(oldRaw, account.password_hash)) {
        throw Object.assign(new Error("原密码错误"), { statusCode: 401 });
    }
    db.prepare(`
    UPDATE fpgl_mobile_accounts SET password_hash = ?, updated_at = ? WHERE id = ?
  `).run(hashPassword(nextRaw), nowIso(), account.id);
    return account;
}
function syncUserMembershipsFromAccount(db, userId, accountId) {
    const now = nowIso();
    const units = db.prepare(`
    SELECT m.tenant_id, m.role
    FROM fpgl_mobile_account_units m
    JOIN fpgl_units u ON u.id = m.tenant_id
    JOIN fpgl_mobile_accounts a ON a.id = m.account_id
    WHERE m.account_id = ? AND m.status = 'active' AND u.status = 'active' AND a.status = 'active'
  `).all(accountId);
    db.prepare("UPDATE fpgl_unit_members SET status = ?, updated_at = ? WHERE user_id = ?")
        .run("disabled", now, userId);
    for (const unit of units) {
        ensureMembership(db, unit.tenant_id, userId, unit.role);
    }
    return listUnitsForUser(db, userId);
}
function normalizeAccountRole(value) {
    const role = normalizeText(value, 32);
    return ["owner", "manager", "staff"].includes(role) ? role : "staff";
}
function accountView(row) {
    return {
        id: row.id,
        username: row.username,
        display_name: row.display_name,
        account_status: row.account_status || row.status,
        role: row.role || "staff",
        binding_status: row.binding_status || row.status,
        capture_count: Number(row.capture_count || 0),
        updated_at: row.updated_at,
    };
}
function listDesktopMobileAccounts(db, tenantId) {
    return db.prepare(`
    SELECT a.id, a.username, a.display_name, a.status AS account_status,
      b.role, b.status AS binding_status, b.updated_at,
      (SELECT COUNT(1)
       FROM fpgl_invoice_captures c
       JOIN fpgl_users u ON u.id = c.created_by
       WHERE c.tenant_id = ? AND u.account_id = a.id) AS capture_count
    FROM fpgl_mobile_account_units b
    JOIN fpgl_mobile_accounts a ON a.id = b.account_id
    WHERE b.tenant_id = ?
    ORDER BY CASE WHEN b.status = 'active' AND a.status = 'active' THEN 0 ELSE 1 END,
      a.username ASC
  `).all(tenantId, tenantId).map(accountView);
}
function ensureDesktopUnit(db, desktop, options) {
    const tenantId = normalizeText(desktop.tenant_id, 80);
    if (!tenantId) {
        throw Object.assign(new Error("缺少单位ID"), { statusCode: 400 });
    }
    const now = nowIso();
    const name = normalizeText(desktop.tenant_name, 120)
        || (tenantId === options.defaultTenantId ? options.defaultTenantName : tenantId);
    const code = normalizeText(desktop.tenant_code, 80)
        || (tenantId === options.defaultTenantId ? options.defaultTenantCode : "");
    db.prepare(`
    INSERT OR IGNORE INTO fpgl_units (id, name, code, status, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(tenantId, name, code || null, now, now);
    db.prepare(`
    UPDATE fpgl_units
    SET name = COALESCE(NULLIF(?, ''), name),
        code = COALESCE(NULLIF(?, ''), code),
        status = 'active',
        updated_at = ?
    WHERE id = ?
  `).run(name, code, now, tenantId);
}
function getDesktopAccountBinding(db, tenantId, accountId) {
    return db.prepare(`
    SELECT a.*, b.role, b.status AS binding_status
    FROM fpgl_mobile_accounts a
    JOIN fpgl_mobile_account_units b ON b.account_id = a.id
    WHERE a.id = ? AND b.tenant_id = ?
  `).get(accountId, tenantId);
}
function syncAllUsersFromAccount(db, accountId) {
    const users = db.prepare("SELECT id FROM fpgl_users WHERE account_id = ?").all(accountId);
    for (const user of users) {
        syncUserMembershipsFromAccount(db, user.id, accountId);
    }
}
function saveDesktopMobileAccount(db, tenantId, payload) {
    const id = normalizeText(payload?.id, 80);
    const username = normalizeAccountName(payload?.username || payload?.phone);
    const displayName = normalizeText(payload?.display_name || payload?.displayName, 80) || username;
    const password = normalizeText(payload?.password, 200);
    const role = normalizeAccountRole(payload?.role);
    if (!username) {
        throw Object.assign(new Error("请输入手机号"), { statusCode: 400 });
    }
    if (password && password.length < 6) {
        throw Object.assign(new Error("密码至少 6 位"), { statusCode: 400 });
    }
    const now = nowIso();
    let accountId = id;
    if (id) {
        const binding = getDesktopAccountBinding(db, tenantId, id);
        if (!binding) {
            throw Object.assign(new Error("账号未绑定当前单位"), { statusCode: 404 });
        }
        const sameName = db.prepare("SELECT id FROM fpgl_mobile_accounts WHERE username = ? AND id != ?").get(username, id);
        if (sameName) {
            throw Object.assign(new Error("手机号已存在"), { statusCode: 409 });
        }
        db.prepare(`
      UPDATE fpgl_mobile_accounts
      SET username = ?, display_name = ?, status = 'active', updated_at = ?
      WHERE id = ?
    `).run(username, displayName, now, id);
        if (password) {
            db.prepare("UPDATE fpgl_mobile_accounts SET password_hash = ?, updated_at = ? WHERE id = ?")
                .run(hashPassword(password), now, id);
        }
    }
    else {
        const existing = db.prepare("SELECT * FROM fpgl_mobile_accounts WHERE username = ?").get(username);
        if (existing) {
            accountId = existing.id;
            db.prepare(`
        UPDATE fpgl_mobile_accounts
        SET display_name = ?, status = 'active', updated_at = ?
        WHERE id = ?
      `).run(displayName, now, existing.id);
            if (password) {
                db.prepare("UPDATE fpgl_mobile_accounts SET password_hash = ?, updated_at = ? WHERE id = ?")
                    .run(hashPassword(password), now, existing.id);
            }
        }
        else {
            accountId = randomId("acct");
            db.prepare(`
        INSERT INTO fpgl_mobile_accounts (id, username, password_hash, display_name, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?)
      `).run(accountId, username, hashPassword(password || "123456"), displayName, now, now);
        }
    }
    ensureAccountUnitMembership(db, accountId, tenantId, role);
    syncAllUsersFromAccount(db, accountId);
    return accountId;
}
function resetDesktopMobileAccountPassword(db, tenantId, accountId, password) {
    const raw = normalizeText(password, 200);
    if (raw.length < 6) {
        throw Object.assign(new Error("密码至少 6 位"), { statusCode: 400 });
    }
    const binding = getDesktopAccountBinding(db, tenantId, normalizeText(accountId, 80));
    if (!binding) {
        throw Object.assign(new Error("账号未绑定当前单位"), { statusCode: 404 });
    }
    db.prepare("UPDATE fpgl_mobile_accounts SET password_hash = ?, status = 'active', updated_at = ? WHERE id = ?")
        .run(hashPassword(raw), nowIso(), binding.id);
    syncAllUsersFromAccount(db, binding.id);
}
function disableDesktopMobileAccount(db, tenantId, accountId) {
    const binding = getDesktopAccountBinding(db, tenantId, normalizeText(accountId, 80));
    if (!binding) {
        throw Object.assign(new Error("账号未绑定当前单位"), { statusCode: 404 });
    }
    db.prepare(`
    UPDATE fpgl_mobile_account_units
    SET status = 'disabled', updated_at = ?
    WHERE account_id = ? AND tenant_id = ?
  `).run(nowIso(), binding.id, tenantId);
    syncAllUsersFromAccount(db, binding.id);
}
function requestWechatSession(code, options) {
    return new Promise((resolve, reject) => {
        if (!options.wechatAppId || !options.wechatAppSecret) {
            const hash = crypto.createHash("sha256").update(String(code || "dev")).digest("hex").slice(0, 24);
            resolve({ openid: `dev_${hash}`, unionid: null, dev: true });
            return;
        }
        const url = new URL("https://api.weixin.qq.com/sns/jscode2session");
        url.searchParams.set("appid", options.wechatAppId);
        url.searchParams.set("secret", options.wechatAppSecret);
        url.searchParams.set("js_code", String(code || ""));
        url.searchParams.set("grant_type", "authorization_code");
        https.get(url, (response) => {
            const chunks = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("end", () => {
                try {
                    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    if (data.errcode) {
                        reject(Object.assign(new Error(data.errmsg || "WeChat login failed"), { statusCode: 401 }));
                        return;
                    }
                    resolve({ openid: data.openid, unionid: data.unionid || null, dev: false });
                }
                catch (error) {
                    reject(error);
                }
            });
        }).on("error", reject);
    });
}
function normalizeCaptureFields(payload) {
    const fields = payload && typeof payload.fields === "object" ? payload.fields : {};
    return {
        invoice_type: stringOrNull(fields.invoice_type || fields.invoiceType, 80),
        invoice_code: stringOrNull(fields.invoice_code || fields.invoiceCode, 40),
        invoice_no: stringOrNull(fields.invoice_no || fields.invoiceNo, 80),
        issue_date: stringOrNull(fields.issue_date || fields.issueDate, 20),
        check_code: stringOrNull(fields.check_code || fields.checkCode, 80),
        total_amount: numberOrNull(fields.total_amount || fields.totalAmount),
        amount_without_tax: numberOrNull(fields.amount_without_tax || fields.amountWithoutTax),
        tax_amount: numberOrNull(fields.tax_amount || fields.taxAmount),
        seller_name: stringOrNull(fields.seller_name || fields.sellerName, 200),
        seller_tax_no: stringOrNull(fields.seller_tax_no || fields.sellerTaxNo, 80),
        buyer_name: stringOrNull(fields.buyer_name || fields.buyerName, 200),
        buyer_tax_no: stringOrNull(fields.buyer_tax_no || fields.buyerTaxNo, 80),
    };
}
function safeJsonParse(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return null;
    }
}
function captureView(row) {
    return {
        ...Object.fromEntries(registrationFields.map(key=>[key,row[key]??null])),
        id: row.id,
        tenant_id: row.tenant_id,
        created_by: row.created_by,
        source: row.source,
        status: row.status,
        global_invoice_id: row.global_invoice_id,
        qr_raw: row.qr_raw,
        invoice_type: row.invoice_type,
        invoice_code: row.invoice_code,
        invoice_no: row.invoice_no,
        issue_date: row.issue_date,
        check_code: row.check_code,
        total_amount: row.total_amount,
        amount_without_tax: row.amount_without_tax,
        tax_amount: row.tax_amount,
        seller_name: row.seller_name,
        seller_tax_no: row.seller_tax_no,
        buyer_name: row.buyer_name,
        buyer_tax_no: row.buyer_tax_no,
        account_subject: row.account_subject,
        remark: row.remark,
        desktop_invoice_id: row.desktop_invoice_id,
        desktop_result: row.desktop_result ? JSON.parse(row.desktop_result) : null,
        duplicate_reason: row.duplicate_reason,
        verify_status: row.verify_status,
        verify_provider: row.verify_provider,
        verify_message: row.verify_message,
        verify_result: row.verify_raw ? safeJsonParse(row.verify_raw) : null,
        verified_at: row.verified_at,
        attachment_count: Number(row.attachment_count || 0),
        attachments: Array.isArray(row.attachments) ? row.attachments : undefined,
        version: row.version,
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
}
function accountSubjectView(row) {
    return {
        id: row.id,
        name: row.name,
        dept_eco_class: row.dept_eco_class,
        default_summary: row.default_summary,
        sort_order: row.sort_order,
        is_common: Number(row.is_common || 0),
    };
}
function listAccountSubjects(db, tenantId) {
    return db.prepare(`
    SELECT * FROM fpgl_account_subjects
    WHERE tenant_id = ?
    ORDER BY is_common DESC, sort_order ASC, name ASC
  `).all(tenantId).map(accountSubjectView);
}
function findDeepValue(source, keys) {
    if (!source || typeof source !== "object") {
        return null;
    }
    const queue = [source];
    const lowered = new Set(keys.map(key => String(key).toLowerCase()));
    while (queue.length) {
        const current = queue.shift();
        if (!current || typeof current !== "object") {
            continue;
        }
        for (const [key, value] of Object.entries(current)) {
            if (lowered.has(String(key).toLowerCase()) && value !== undefined && value !== null && value !== "") {
                return value;
            }
            if (value && typeof value === "object") {
                queue.push(value);
            }
        }
    }
    return null;
}
function normalizeVerifiedInvoice(raw, fallbackFields) {
    const amountWithoutTax = numberOrNull(findDeepValue(raw, [
        "amount_without_tax", "amountWithoutTax", "invoiceAmt", "hjje", "jehj", "bhsje", "金额合计", "不含税金额",
    ]));
    const taxAmount = numberOrNull(findDeepValue(raw, [
        "tax_amount", "taxAmount", "totalTaxAmt", "sehj", "tax", "税额合计", "税额",
    ]));
    const totalAmount = numberOrNull(findDeepValue(raw, [
        "total_amount", "totalAmount", "totalAmt", "jshj", "价税合计", "价税合计金额",
    ]));
    return {
        invoice_type: stringOrNull(findDeepValue(raw, ["invoice_type", "invoiceType", "fpzl", "fplx", "发票类型"]), 80) || fallbackFields.invoice_type,
        invoice_code: stringOrNull(findDeepValue(raw, ["invoice_code", "invoiceCode", "fpdm", "发票代码"]), 40) || fallbackFields.invoice_code,
        invoice_no: stringOrNull(findDeepValue(raw, ["invoice_no", "invoiceNo", "fphm", "发票号码"]), 80) || fallbackFields.invoice_no,
        issue_date: stringOrNull(findDeepValue(raw, ["issue_date", "issueDate", "kprq", "开票日期"]), 20) || fallbackFields.issue_date,
        check_code: stringOrNull(findDeepValue(raw, ["check_code", "checkCode", "jym", "校验码"]), 80) || fallbackFields.check_code,
        amount_without_tax: amountWithoutTax ?? fallbackFields.amount_without_tax,
        tax_amount: taxAmount ?? fallbackFields.tax_amount,
        total_amount: totalAmount ?? fallbackFields.total_amount,
        seller_name: stringOrNull(findDeepValue(raw, ["seller_name", "sellerName", "salerName", "xfmc", "xhdwmc", "销方名称", "销售方名称"]), 200) || fallbackFields.seller_name,
        seller_tax_no: stringOrNull(findDeepValue(raw, ["seller_tax_no", "sellerTaxNo", "salerTaxNo", "xfsbh", "xhdwsbh", "销方税号", "销售方税号"]), 80) || fallbackFields.seller_tax_no,
        buyer_name: stringOrNull(findDeepValue(raw, ["buyer_name", "buyerName", "gfmc", "ghdwmc", "购方名称", "购买方名称"]), 200) || fallbackFields.buyer_name,
        buyer_tax_no: stringOrNull(findDeepValue(raw, ["buyer_tax_no", "buyerTaxNo", "gfsbh", "ghdwsbh", "购方税号", "购买方税号"]), 80) || fallbackFields.buyer_tax_no,
        invoice_status: stringOrNull(findDeepValue(raw, ["invoice_status", "invoiceStatus", "fpzt", "status", "发票状态"]), 80),
    };
}
function comparableName(value) {
    return normalizeText(value, 200).replace(/\s+/g, "");
}
function invoiceFieldsFromRow(row) {
    return normalizeCaptureFields({ fields: row || {} });
}
function invoiceFactKey(fields, qrRaw) {
    const qr = stringOrNull(qrRaw, 4000);
    if (qr) {
        return `qr:${crypto.createHash("sha256").update(qr).digest("hex")}`;
    }
    const no = stringOrNull(fields.invoice_no, 80);
    const code = stringOrNull(fields.invoice_code, 40) || "";
    const date = stringOrNull(fields.issue_date, 20) || "";
    const amount = fields.total_amount !== null && fields.total_amount !== undefined
        ? String(fields.total_amount)
        : "";
    if (no) {
        return `no:${code}:${no}:${date}:${amount}`;
    }
    return `manual:${crypto.randomBytes(12).toString("hex")}`;
}
function findGlobalInvoice(db, fields, qrRaw) {
    const qr = stringOrNull(qrRaw, 4000);
    if (qr) {
        const row = db.prepare(`
      SELECT * FROM fpgl_invoice_facts
      WHERE qr_raw = ?
      ORDER BY created_at ASC
      LIMIT 1
    `).get(qr);
        if (row) {
            return row;
        }
    }
    const invoiceNo = stringOrNull(fields.invoice_no, 80);
    if (invoiceNo) {
        const code = stringOrNull(fields.invoice_code, 40) || "";
        const row = db.prepare(`
      SELECT * FROM fpgl_invoice_facts
      WHERE invoice_no = ? AND COALESCE(invoice_code, '') = ?
      ORDER BY created_at ASC
      LIMIT 1
    `).get(invoiceNo, code);
        if (row) {
            return row;
        }
    }
    if (invoiceNo && fields.issue_date && fields.total_amount !== null && fields.total_amount !== undefined) {
        const row = db.prepare(`
      SELECT * FROM fpgl_invoice_facts
      WHERE invoice_no = ? AND issue_date = ? AND total_amount = ?
      ORDER BY created_at ASC
      LIMIT 1
    `).get(invoiceNo, fields.issue_date, fields.total_amount);
        if (row) {
            return row;
        }
    }
    return null;
}
function upsertGlobalInvoice(db, fields, qrRaw, source = {}) {
    const existing = findGlobalInvoice(db, fields, qrRaw);
    const now = nowIso();
    const verifyRaw = source.verifyRaw !== undefined
        ? source.verifyRaw
        : source.verification?.raw
            ? JSON.stringify(source.verification.raw)
            : null;
    const verifyStatus = source.verifyStatus !== undefined
        ? source.verifyStatus
        : source.verification?.status || null;
    const verifyProvider = source.verifyProvider !== undefined
        ? source.verifyProvider
        : source.verification?.provider || null;
    const verifyMessage = source.verifyMessage !== undefined
        ? source.verifyMessage
        : source.verification?.message || null;
    const verifiedAt = source.verifiedAt !== undefined
        ? source.verifiedAt
        : source.verification
            ? now
            : null;
    if (existing) {
        db.prepare(`
      UPDATE fpgl_invoice_facts
      SET qr_raw = COALESCE(qr_raw, ?),
          invoice_type = COALESCE(?, invoice_type),
          invoice_code = COALESCE(?, invoice_code),
          invoice_no = COALESCE(?, invoice_no),
          issue_date = COALESCE(?, issue_date),
          check_code = COALESCE(?, check_code),
          total_amount = COALESCE(?, total_amount),
          amount_without_tax = COALESCE(?, amount_without_tax),
          tax_amount = COALESCE(?, tax_amount),
          seller_name = COALESCE(?, seller_name),
          seller_tax_no = COALESCE(?, seller_tax_no),
          buyer_name = COALESCE(?, buyer_name),
          buyer_tax_no = COALESCE(?, buyer_tax_no),
          remark = COALESCE(?, remark),
          verify_status = COALESCE(?, verify_status),
          verify_provider = COALESCE(?, verify_provider),
          verify_message = COALESCE(?, verify_message),
          verify_raw = COALESCE(?, verify_raw),
          verified_at = COALESCE(?, verified_at),
          first_capture_id = COALESCE(first_capture_id, ?),
          first_tenant_id = COALESCE(first_tenant_id, ?),
          updated_at = ?
      WHERE id = ?
    `).run(qrRaw || null, fields.invoice_type, fields.invoice_code, fields.invoice_no, fields.issue_date, fields.check_code, fields.total_amount, fields.amount_without_tax, fields.tax_amount, fields.seller_name, fields.seller_tax_no, fields.buyer_name, fields.buyer_tax_no, source.remark || null, verifyStatus, verifyProvider, verifyMessage, verifyRaw, verifiedAt, source.captureId || null, source.tenantId || null, now, existing.id);
        return db.prepare("SELECT * FROM fpgl_invoice_facts WHERE id = ?").get(existing.id);
    }
    const id = randomId("inv");
    db.prepare(`
    INSERT INTO fpgl_invoice_facts (
      id, invoice_key, qr_raw, invoice_type, invoice_code, invoice_no, issue_date,
      check_code, total_amount, amount_without_tax, tax_amount, seller_name,
      seller_tax_no, buyer_name, buyer_tax_no, remark, verify_status, verify_provider,
      verify_message, verify_raw, verified_at, first_capture_id, first_tenant_id,
      created_at, updated_at
    ) VALUES (
      @id, @invoice_key, @qr_raw, @invoice_type, @invoice_code, @invoice_no, @issue_date,
      @check_code, @total_amount, @amount_without_tax, @tax_amount, @seller_name,
      @seller_tax_no, @buyer_name, @buyer_tax_no, @remark, @verify_status, @verify_provider,
      @verify_message, @verify_raw, @verified_at, @first_capture_id, @first_tenant_id,
      @created_at, @updated_at
    )
  `).run({
        id,
        invoice_key: invoiceFactKey(fields, qrRaw),
        qr_raw: qrRaw || null,
        ...fields,
        remark: source.remark || null,
        verify_status: verifyStatus,
        verify_provider: verifyProvider,
        verify_message: verifyMessage,
        verify_raw: verifyRaw,
        verified_at: verifiedAt,
        first_capture_id: source.captureId || null,
        first_tenant_id: source.tenantId || null,
        created_at: now,
        updated_at: now,
    });
    return db.prepare("SELECT * FROM fpgl_invoice_facts WHERE id = ?").get(id);
}
function applyInvoiceFactToCapture(db, captureId, tenantId, fact) {
    if (registrationLocked(db, captureId, tenantId)) return;
    if (!fact) {
        return;
    }
    const updatedAt = nowIso();
    db.prepare(`
    UPDATE fpgl_invoice_captures
    SET global_invoice_id = ?,
        invoice_type = COALESCE(?, invoice_type),
        invoice_code = COALESCE(?, invoice_code),
        invoice_no = COALESCE(?, invoice_no),
        issue_date = COALESCE(?, issue_date),
        check_code = COALESCE(?, check_code),
        total_amount = COALESCE(?, total_amount),
        amount_without_tax = COALESCE(?, amount_without_tax),
        tax_amount = COALESCE(?, tax_amount),
        seller_name = COALESCE(?, seller_name),
        seller_tax_no = COALESCE(?, seller_tax_no),
        buyer_name = COALESCE(?, buyer_name),
        buyer_tax_no = COALESCE(?, buyer_tax_no),
        verify_status = COALESCE(?, verify_status),
        verify_provider = COALESCE(?, verify_provider),
        verify_message = COALESCE(?, verify_message),
        verify_raw = COALESCE(?, verify_raw),
        verified_at = COALESCE(?, verified_at),
        updated_at = ?
    WHERE id = ? AND tenant_id = ?
  `).run(fact.id, fact.invoice_type, fact.invoice_code, fact.invoice_no, fact.issue_date, fact.check_code, fact.total_amount, fact.amount_without_tax, fact.tax_amount, fact.seller_name, fact.seller_tax_no, fact.buyer_name, fact.buyer_tax_no, fact.verify_status, fact.verify_provider, fact.verify_message, fact.verify_raw, fact.verified_at, updatedAt, captureId, tenantId);
}
function resolveBuyerMatch(db, tenantId, fields) {
    const buyerName = stringOrNull(fields.buyer_name, 200);
    if (!buyerName) {
        return { status: "pending", message: "" };
    }
    const unit = db.prepare("SELECT name FROM fpgl_units WHERE id = ?").get(tenantId);
    const unitName = stringOrNull(unit?.name, 120);
    if (!unitName) {
        return { status: "pending", message: "" };
    }
    if (comparableName(buyerName) && comparableName(unitName) && comparableName(buyerName) !== comparableName(unitName)) {
        return { status: "buyer_mismatch", message: `发票购方为“${buyerName}”，当前绑定单位为“${unitName}”` };
    }
    return { status: "pending", message: "" };
}
function updateCaptureBuyerMatchStatus(db, captureId, tenantId, fields) {
    const match = resolveBuyerMatch(db, tenantId, fields);
    if (registrationLocked(db, captureId, tenantId)) return match;
    const row = db.prepare("SELECT status, duplicate_reason FROM fpgl_invoice_captures WHERE id = ? AND tenant_id = ?").get(captureId, tenantId);
    if (!row || !["pending", "buyer_mismatch"].includes(row.status)) {
        return match;
    }
    const reason = match.status === "buyer_mismatch"
        ? JSON.stringify({ layer: "buyer_mismatch", message: match.message, buyer_name: fields.buyer_name || null })
        : row.duplicate_reason;
    db.prepare(`
    UPDATE fpgl_invoice_captures
    SET status = ?, duplicate_reason = ?, updated_at = ?
    WHERE id = ? AND tenant_id = ?
  `).run(match.status, reason || null, nowIso(), captureId, tenantId);
    return match;
}
function ensureInvoiceFactsBackfill(db) {
    const rows = db.prepare(`
    SELECT * FROM fpgl_invoice_captures
    WHERE global_invoice_id IS NULL
      AND (qr_raw IS NOT NULL OR invoice_no IS NOT NULL)
    ORDER BY created_at ASC
    LIMIT 1000
  `).all();
    const run = db.transaction(() => {
        for (const row of rows) {
            const fields = invoiceFieldsFromRow(row);
            const fact = upsertGlobalInvoice(db, fields, row.qr_raw, {
                verifyStatus: row.verify_status || null,
                verifyProvider: row.verify_provider || null,
                verifyMessage: row.verify_message || null,
                verifyRaw: row.verify_raw || null,
                verifiedAt: row.verified_at || null,
                captureId: row.id,
                tenantId: row.tenant_id,
                remark: row.remark || null,
            });
            applyInvoiceFactToCapture(db, row.id, row.tenant_id, fact);
            updateCaptureBuyerMatchStatus(db, row.id, row.tenant_id, invoiceFieldsFromRow(fact || row));
        }
    });
    run();
}
function buildShulianyunQuery(fields) {
    const invoiceNo = stringOrNull(fields.invoice_no, 80);
    const invoiceDate = stringOrNull(fields.issue_date, 20);
    const invoiceAmt = fields.total_amount !== null && fields.total_amount !== undefined
        ? String(fields.total_amount)
        : fields.amount_without_tax !== null && fields.amount_without_tax !== undefined
            ? String(fields.amount_without_tax)
            : "";
    if (!invoiceNo || !invoiceDate || !invoiceAmt) {
        return { error: "缺少发票号码、开票日期或查验金额" };
    }
    const query = new URLSearchParams();
    if (fields.invoice_code) {
        query.set("invoiceCode", fields.invoice_code);
    }
    query.set("invoiceNo", invoiceNo);
    query.set("invoiceDate", invoiceDate);
    query.set("invoiceAmt", invoiceAmt);
    if (fields.check_code) {
        query.set("verCode", fields.check_code);
    }
    return { query };
}
function requestJson(url, headers = {}) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers }, (res) => {
            const chunks = [];
            res.on("data", chunk => chunks.push(chunk));
            res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                try {
                    const json = text ? JSON.parse(text) : {};
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        const error = new Error(json.message || json.error || `HTTP ${res.statusCode}`);
                        error.raw = json;
                        reject(error);
                        return;
                    }
                    resolve(json);
                }
                catch (error) {
                    reject(error);
                }
            });
        }).on("error", reject);
    });
}
function isVerifySuccess(raw) {
    const successValue = findDeepValue(raw, ["success", "ok", "valid"]);
    if (successValue === true || successValue === "true" || successValue === 1 || successValue === "1") {
        return true;
    }
    const code = String(findDeepValue(raw, ["code", "status", "errcode", "errorCode"]) ?? "").toLowerCase();
    if (["0", "200", "success", "ok"].includes(code)) {
        return true;
    }
    return Boolean(findDeepValue(raw, ["xfmc", "sellerName", "seller_name", "jshj", "totalAmount"]));
}
function extractVerifyMessage(raw, fallback) {
    return stringOrNull(findDeepValue(raw, ["message", "msg", "reason", "error", "errmsg", "错误信息"]), 500) || fallback || "";
}
async function verifyInvoiceWithProvider(fields, options) {
    if (!options.verifyOnCapture || !options.shulianyunAppCode) {
        return null;
    }
    if (options.invoiceVerifyProvider !== "shulianyun") {
        return null;
    }
    const built = buildShulianyunQuery(fields);
    if (built.error) {
        return {
            status: "skipped",
            provider: "shulianyun",
            message: built.error,
            raw: null,
            fields,
        };
    }
    const url = `https://slyreceipt.market.alicloudapi.com/invoice/check?${built.query.toString()}`;
    try {
        const raw = await requestJson(url, {
            Authorization: `APPCODE ${options.shulianyunAppCode}`,
        });
        const ok = isVerifySuccess(raw);
        return {
            status: ok ? "verified" : "failed",
            provider: "shulianyun",
            message: extractVerifyMessage(raw, ok ? "查验成功" : "查验失败"),
            raw,
            fields: normalizeVerifiedInvoice(raw, fields),
        };
    }
    catch (error) {
        return {
            status: "error",
            provider: "shulianyun",
            message: error.message || String(error),
            raw: error.raw || null,
            fields,
        };
    }
}
function updateCaptureVerification(db, id, tenantId, verification) {
    if (registrationLocked(db, id, tenantId)) return;
    if (!verification) {
        return;
    }
    const fields = verification.fields || {};
    const checkedAt = nowIso();
    db.prepare(`
    UPDATE fpgl_invoice_captures
    SET invoice_type = COALESCE(?, invoice_type),
        invoice_code = COALESCE(?, invoice_code),
        invoice_no = COALESCE(?, invoice_no),
        issue_date = COALESCE(?, issue_date),
        check_code = COALESCE(?, check_code),
        total_amount = COALESCE(?, total_amount),
        amount_without_tax = COALESCE(?, amount_without_tax),
        tax_amount = COALESCE(?, tax_amount),
        seller_name = COALESCE(?, seller_name),
        seller_tax_no = COALESCE(?, seller_tax_no),
        buyer_name = COALESCE(?, buyer_name),
        buyer_tax_no = COALESCE(?, buyer_tax_no),
        verify_status = ?,
        verify_provider = ?,
        verify_message = ?,
        verify_raw = ?,
        verified_at = ?,
        updated_at = ?
    WHERE id = ? AND tenant_id = ?
  `).run(fields.invoice_type, fields.invoice_code, fields.invoice_no, fields.issue_date, fields.check_code, fields.total_amount, fields.amount_without_tax, fields.tax_amount, fields.seller_name, fields.seller_tax_no, fields.buyer_name, fields.buyer_tax_no, verification.status, verification.provider, verification.message, verification.raw ? JSON.stringify(verification.raw) : null, checkedAt, checkedAt, id, tenantId);
}
function findDuplicateHint(db, tenantId, fields, qrRaw, excludeId) {
    const exclude = excludeId || "";
    if (qrRaw) {
        const hit = db.prepare(`
      SELECT id FROM fpgl_invoice_captures
      WHERE tenant_id = ? AND qr_raw = ? AND id != ? LIMIT 1
    `).get(tenantId, qrRaw, exclude);
        if (hit) {
            return { layer: "qr_raw", existing_id: hit.id };
        }
    }
    if (fields.invoice_no) {
        const code = fields.invoice_code || "";
        const hit = db.prepare(`
      SELECT id FROM fpgl_invoice_captures
      WHERE tenant_id = ? AND invoice_no = ? AND COALESCE(invoice_code, '') = ? AND id != ? LIMIT 1
    `).get(tenantId, fields.invoice_no, code, exclude);
        if (hit) {
            return { layer: "invoice_no", existing_id: hit.id };
        }
    }
    if (fields.seller_name && fields.issue_date && fields.total_amount !== null) {
        const hit = db.prepare(`
      SELECT id FROM fpgl_invoice_captures
      WHERE tenant_id = ? AND seller_name = ? AND issue_date = ? AND total_amount = ? AND id != ? LIMIT 1
    `).get(tenantId, fields.seller_name, fields.issue_date, fields.total_amount, exclude);
        if (hit) {
            return { layer: "seller_date_amount", existing_id: hit.id };
        }
    }
    return null;
}
function findReusableCapture(db, tenantId, fields, qrRaw) {
    if (qrRaw) {
        const row = db.prepare(`
      SELECT * FROM fpgl_invoice_captures
      WHERE tenant_id = ? AND qr_raw = ?
      ORDER BY created_at ASC
      LIMIT 1
    `).get(tenantId, qrRaw);
        if (row) {
            return { row, hint: { layer: "qr_raw", existing_id: row.id } };
        }
    }
    if (fields.invoice_no) {
        const code = fields.invoice_code || "";
        const row = db.prepare(`
      SELECT * FROM fpgl_invoice_captures
      WHERE tenant_id = ? AND invoice_no = ? AND COALESCE(invoice_code, '') = ?
      ORDER BY created_at ASC
      LIMIT 1
    `).get(tenantId, fields.invoice_no, code);
        if (row) {
            return { row, hint: { layer: "invoice_no", existing_id: row.id } };
        }
    }
    return null;
}
function findCaptureForInvoiceFact(db, tenantId, fact) {
    if (!fact) {
        return null;
    }
    let row = db.prepare(`
    SELECT * FROM fpgl_invoice_captures
    WHERE tenant_id = ? AND global_invoice_id = ?
    ORDER BY created_at ASC
    LIMIT 1
  `).get(tenantId, fact.id);
    if (row) {
        return row;
    }
    if (fact.qr_raw) {
        row = db.prepare(`
      SELECT * FROM fpgl_invoice_captures
      WHERE tenant_id = ? AND qr_raw = ?
      ORDER BY created_at ASC
      LIMIT 1
    `).get(tenantId, fact.qr_raw);
        if (row) {
            return row;
        }
    }
    if (fact.invoice_no) {
        row = db.prepare(`
      SELECT * FROM fpgl_invoice_captures
      WHERE tenant_id = ? AND invoice_no = ? AND COALESCE(invoice_code, '') = ?
      ORDER BY created_at ASC
      LIMIT 1
    `).get(tenantId, fact.invoice_no, fact.invoice_code || "");
    }
    return row || null;
}
function createClaimCaptureForInvoiceFact(db, tenantId, fact) {
    const existing = findCaptureForInvoiceFact(db, tenantId, fact);
    if (existing) {
        applyInvoiceFactToCapture(db, existing.id, tenantId, fact);
        updateCaptureBuyerMatchStatus(db, existing.id, tenantId, invoiceFieldsFromRow(fact));
        return existing.id;
    }
    const id = randomId("cap");
    const now = nowIso();
    db.prepare(`
    INSERT INTO fpgl_invoice_captures (
      id, tenant_id, created_by, source, status, qr_raw, invoice_type, invoice_code,
      invoice_no, issue_date, check_code, total_amount, amount_without_tax, tax_amount,
      seller_name, seller_tax_no, buyer_name, buyer_tax_no, remark, client_request_id,
      duplicate_reason, global_invoice_id, verify_status, verify_provider, verify_message,
      verify_raw, verified_at, version, created_at, updated_at
    ) VALUES (
      @id, @tenant_id, 'system', 'cloud_claim', 'pending', @qr_raw, @invoice_type, @invoice_code,
      @invoice_no, @issue_date, @check_code, @total_amount, @amount_without_tax, @tax_amount,
      @seller_name, @seller_tax_no, @buyer_name, @buyer_tax_no, @remark, @client_request_id,
      NULL, @global_invoice_id, @verify_status, @verify_provider, @verify_message,
      @verify_raw, @verified_at, 1, @created_at, @updated_at
    )
  `).run({
        id,
        tenant_id: tenantId,
        qr_raw: fact.qr_raw,
        invoice_type: fact.invoice_type,
        invoice_code: fact.invoice_code,
        invoice_no: fact.invoice_no,
        issue_date: fact.issue_date,
        check_code: fact.check_code,
        total_amount: fact.total_amount,
        amount_without_tax: fact.amount_without_tax,
        tax_amount: fact.tax_amount,
        seller_name: fact.seller_name,
        seller_tax_no: fact.seller_tax_no,
        buyer_name: fact.buyer_name,
        buyer_tax_no: fact.buyer_tax_no,
        remark: fact.remark,
        client_request_id: `claim:${fact.id}`,
        global_invoice_id: fact.id,
        verify_status: fact.verify_status,
        verify_provider: fact.verify_provider,
        verify_message: fact.verify_message,
        verify_raw: fact.verify_raw,
        verified_at: fact.verified_at,
        created_at: now,
        updated_at: now,
    });
    updateCaptureBuyerMatchStatus(db, id, tenantId, invoiceFieldsFromRow(fact));
    event(db, tenantId, "invoice_capture", id, "claim_from_global_invoice", { global_invoice_id: fact.id });
    return id;
}
function ensureClaimableInvoiceCaptures(db, desktop, limit) {
    const unit = db.prepare("SELECT name FROM fpgl_units WHERE id = ?").get(desktop.tenant_id);
    const unitName = normalizeText(desktop.tenant_name || unit?.name, 120);
    if (!unitName) {
        return 0;
    }
    const rows = db.prepare(`
    SELECT f.*
    FROM fpgl_invoice_facts f
    WHERE f.buyer_name IS NOT NULL
      AND f.verify_status = 'verified'
      AND NOT EXISTS (
        SELECT 1 FROM fpgl_invoice_captures c
        WHERE c.tenant_id = ? AND c.global_invoice_id = f.id
      )
    ORDER BY f.updated_at DESC
    LIMIT ?
  `).all(desktop.tenant_id, Math.max(1, Math.min(200, limit)));
    let created = 0;
    for (const fact of rows) {
        const fields = invoiceFieldsFromRow(fact);
        if (resolveBuyerMatch(db, desktop.tenant_id, fields).status !== "pending") {
            continue;
        }
        if (comparableName(fact.buyer_name) !== comparableName(unitName)) {
            continue;
        }
        createClaimCaptureForInvoiceFact(db, desktop.tenant_id, fact);
        created += 1;
    }
    return created;
}
function requireMiniProgramUser(req, options) {
    const token = getBearer(req);
    if (!token) {
        throw Object.assign(new Error("Missing token"), { statusCode: 401 });
    }
    const payload = verifyToken(token, options.sessionSecret);
    if (payload.kind !== "mp" || !payload.sub) {
        throw Object.assign(new Error("Invalid mini program token"), { statusCode: 401 });
    }
    return payload;
}
function requireDesktopClient(req, options) {
    const token = getBearer(req);
    if (!token || token !== options.desktopToken) {
        throw Object.assign(new Error("Invalid desktop token"), { statusCode: 401 });
    }
    return {
        tenant_id: options.allowDesktopTenantOverride
            ? normalizeText(req.headers["x-tenant-id"] || options.defaultTenantId, 80)
            : options.defaultTenantId,
        tenant_name: decodeHeaderText(req.headers["x-tenant-name"], 120),
        tenant_code: normalizeText(req.headers["x-tenant-code"], 80),
    };
}
function asyncRoute(handler) {
    return (req, res) => {
        Promise.resolve(handler(req, res)).catch((error) => {
            res.status(error.statusCode || 500).json({ error: error.message || String(error) });
        });
    };
}
function getAccessibleCapture(db, id, tenantId, userId) {
    const row = db.prepare(`
    SELECT c.*,
      (SELECT COUNT(1) FROM fpgl_invoice_attachments a WHERE a.capture_id = c.id) AS attachment_count
    FROM fpgl_invoice_captures c
    WHERE c.id = ? AND c.tenant_id = ?
  `).get(id, tenantId);
    if (!row) {
        throw Object.assign(new Error("扫码记录不存在"), { statusCode: 404 });
    }
    if (!getMembership(db, tenantId, userId)) {
        throw Object.assign(new Error("No access to tenant"), { statusCode: 403 });
    }
    row.attachments = listAttachments(db, row.id);
    return row;
}
function registerFpglInvoiceSyncRoutes(app, db, rawOptions = {}) {
    const options = {
        sessionSecret: rawOptions.sessionSecret || process.env.FPGL_SESSION_SECRET || process.env.LICENSE_SESSION_SECRET || "dev-session-secret",
        desktopToken: rawOptions.desktopToken || process.env.FPGL_DESKTOP_SYNC_TOKEN || DEFAULT_DESKTOP_TOKEN,
        defaultTenantId: rawOptions.defaultTenantId || process.env.FPGL_DEFAULT_TENANT_ID || DEFAULT_TENANT_ID,
        defaultTenantName: rawOptions.defaultTenantName || process.env.FPGL_DEFAULT_TENANT_NAME || DEFAULT_TENANT_NAME,
        defaultTenantCode: rawOptions.defaultTenantCode || process.env.FPGL_DEFAULT_TENANT_CODE || "DEMO",
        allowDesktopTenantOverride: rawOptions.allowDesktopTenantOverride ?? process.env.FPGL_ALLOW_DESKTOP_TENANT_OVERRIDE !== "0",
        wechatAppId: rawOptions.wechatAppId ?? process.env.WECHAT_APP_ID ?? "",
        wechatAppSecret: rawOptions.wechatAppSecret ?? process.env.WECHAT_APP_SECRET ?? "",
        mobileDemoUsername: rawOptions.mobileDemoUsername || process.env.FPGL_MOBILE_DEMO_USERNAME || "",
        mobileDemoPassword: rawOptions.mobileDemoPassword || process.env.FPGL_MOBILE_DEMO_PASSWORD || "",
        mobileDemoDisplayName: rawOptions.mobileDemoDisplayName || process.env.FPGL_MOBILE_DEMO_DISPLAY_NAME || "",
        invoiceVerifyProvider: rawOptions.invoiceVerifyProvider || process.env.FPGL_INVOICE_VERIFY_PROVIDER || "shulianyun",
        shulianyunAppCode: rawOptions.shulianyunAppCode || process.env.FPGL_SHULIANYUN_APPCODE || "",
        verifyOnCapture: rawOptions.verifyOnCapture ?? process.env.FPGL_INVOICE_VERIFY_ON_CAPTURE !== "0",
        attachmentDir: rawOptions.attachmentDir || process.env.FPGL_ATTACHMENT_DIR || path.join(process.cwd(), "data", "fpgl-attachments"),
    };
    migrate(db);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fpgl_invoice_workflow'").get()) workflowDatabases.add(db);
    seedDefaultUnit(db, options);
    seedConfiguredMobileAccount(db, options);
    let invoiceWorkflow;
    const webBridgeSecret = rawOptions.webBridgeSecret ?? process.env.FPGL_WEB_BRIDGE_SECRET;
    if (webBridgeSecret) {
        if (typeof webBridgeSecret !== "string" || webBridgeSecret.length < 32) throw Error("Invoice web bridge secret must be at least 32 characters");
        invoiceWorkflow = require("./invoice-workflow-routes").registerInvoiceWorkflowRoutes(app, db, {
            readMultipart, attachmentDir: options.attachmentDir,
            createCapture(req, res, actor) {
                return createCaptureForUser({body:{fields:req.body.values,client_request_id:req.body.requestId,account_subject:req.body.values.account_subject,remark:req.body.values.remark}}, res, {sub:actor.actorId,invoiceRole:actor.role}, actor.tenantId, "web");
            },
            resolveActor(req) {
                const token = getBearer(req);
                if (token.split(".").length !== 2) throw Object.assign(Error("Invalid web session"), { statusCode: 401 });
                const actor = verifyToken(token, webBridgeSecret);
                const now = Math.floor(Date.now() / 1000);
                if (actor.kind !== "invoice-web" || !Number.isInteger(actor.exp) || actor.exp <= now || actor.exp > now + 60 || !/^web:[1-9][0-9]*$/.test(actor.sub) || !/^\d{6}$/.test(actor.schoolCode) || !["finance", "admin", "registrar"].includes(actor.role)) throw Object.assign(Error("Invalid web session"), { statusCode: 401 });
                const units = db.prepare("SELECT id,name,code FROM fpgl_units WHERE code=? AND status='active'").all(actor.schoolCode);
                if (units.length !== 1) throw Object.assign(Error("学校财政编码未唯一关联发票单位，请管理员核实"), { statusCode: 403 });
                return { tenantId: units[0].id, schoolName: units[0].name, schoolCode: units[0].code, actorId: actor.sub, role: actor.role };
            }
        });
        workflowDatabases.add(db);
    }
    ensureInvoiceFactsBackfill(db);
    app.get("/api/fpgl/health", (_req, res) => {
        res.json({ ok: true, time: nowIso() });
    });
    app.post("/api/fpgl/mp/session", asyncRoute(async (req, res) => {
        const wxSession = await requestWechatSession(req.body?.code, options);
        if (!wxSession.openid) {
            throw Object.assign(new Error("Missing WeChat OpenID"), { statusCode: 401 });
        }
        const account = authenticateMobileAccount(db, req.body?.account || req.body?.username, req.body?.password);
        if (!account) {
            throw Object.assign(new Error("账号或密码错误"), { statusCode: 401 });
        }
        const user = upsertUser(db, wxSession.openid, wxSession.unionid, account.id);
        const units = syncUserMembershipsFromAccount(db, user.id, account.id);
        if (!units.length) {
            throw Object.assign(new Error("账号未绑定单位"), { statusCode: 403 });
        }
        const token = signToken({
            kind: "mp",
            sub: user.id,
            account_id: account.id,
            openid: wxSession.openid,
            exp: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
        }, options.sessionSecret);
        res.json({
            token,
            user: {
                id: user.id,
                name: account.display_name || user.name || account.username,
                account: account.username,
                dev_login: Boolean(wxSession.dev),
            },
            units,
        });
    }));
    app.post("/api/fpgl/mp/password", asyncRoute(async (req, res) => {
        const user = requireMiniProgramUser(req, options);
        if (!user.account_id) {
            throw Object.assign(new Error("Invalid account token"), { statusCode: 401 });
        }
        changeMobileAccountPassword(db, user.account_id, req.body?.old_password || req.body?.oldPassword, req.body?.new_password || req.body?.newPassword);
        res.json({ ok: true });
    }));
    async function createCaptureForUser(req, res, user, tenantId, source = "mini_program") {
        const clientRequestId = normalizeText(req.body?.client_request_id, 120);
        if (!clientRequestId) {
            throw Object.assign(new Error("Missing client_request_id"), { statusCode: 400 });
        }
        const existing = db.prepare(`
      SELECT * FROM fpgl_invoice_captures WHERE tenant_id = ? AND client_request_id = ?
    `).get(tenantId, clientRequestId);
        if (existing) {
            if(source==='web'&&registrationFields.some(key=>(existing[key]??null)!==(req.body.fields?.[key]??null)))throw Object.assign(Error('请求编号已用于不同登记内容'),{statusCode:409});
            if (user.invoiceRole === "registrar" && existing.created_by !== user.sub) throw Object.assign(Error("该发票已登记，请联系本校财务核对"), {statusCode:409});
            return res.json({
                ...captureView(existing),
                duplicate_hint: findDuplicateHint(db, tenantId, normalizeCaptureFields({ fields: existing }), existing.qr_raw, existing.id),
            });
        }
        const fields = normalizeCaptureFields(req.body || {});
        const qrRaw = stringOrNull(req.body?.qr_raw || req.body?.qrRaw, 4000);
        if (source !== "web" && !qrRaw && !fields.invoice_no) {
            throw Object.assign(new Error("Missing qr_raw or invoice_no"), { statusCode: 400 });
        }
        let globalInvoice = findGlobalInvoice(db, fields, qrRaw);
        const reusable = findReusableCapture(db, tenantId, fields, qrRaw);
        if (reusable) {
            if (user.invoiceRole === "registrar" && reusable.row.created_by !== user.sub) throw Object.assign(Error("该发票已登记，请联系本校财务核对"), {statusCode:409});
            if (registrationLocked(db, reusable.row.id, tenantId)) {
                return res.json({ ...captureView(reusable.row), duplicate_hint: reusable.hint, duplicate_reused: true });
            }
            if (globalInvoice) {
                applyInvoiceFactToCapture(db, reusable.row.id, tenantId, globalInvoice);
                updateCaptureBuyerMatchStatus(db, reusable.row.id, tenantId, invoiceFieldsFromRow(globalInvoice));
            }
            const row = db.prepare("SELECT * FROM fpgl_invoice_captures WHERE id = ?").get(reusable.row.id);
            event(db, tenantId, "invoice_capture", reusable.row.id, "duplicate_reused", {
                by: user.sub,
                client_request_id: clientRequestId,
                duplicate_hint: reusable.hint,
            });
            return res.json({
                ...captureView(row),
                duplicate_hint: reusable.hint,
                duplicate_reused: true,
            });
        }
        const duplicateHint = findDuplicateHint(db, tenantId, fields, qrRaw);
        const id = randomId("cap");
        const createdAt = nowIso();
        db.transaction(()=>{
        db.prepare(`
      INSERT INTO fpgl_invoice_captures (
        id, tenant_id, created_by, source, status, qr_raw, invoice_type, invoice_code, invoice_no,
        issue_date, check_code, total_amount, amount_without_tax, tax_amount, seller_name,
        seller_tax_no, buyer_name, buyer_tax_no, account_subject, remark, payee_type,payee_name,payee_bank,payee_account,reimburser_name,pay_amount,summary,notes, client_request_id, duplicate_reason,
        version, created_at, updated_at
      ) VALUES (
        @id, @tenant_id, @created_by, @source, 'pending', @qr_raw, @invoice_type,
        @invoice_code, @invoice_no, @issue_date, @check_code, @total_amount, @amount_without_tax,
        @tax_amount, @seller_name, @seller_tax_no, @buyer_name, @buyer_tax_no, @account_subject, @remark,
        @payee_type,@payee_name,@payee_bank,@payee_account,@reimburser_name,@pay_amount,@summary,@notes, @client_request_id, @duplicate_reason, 1, @created_at, @updated_at
      )
    `).run({
            id,
            tenant_id: tenantId,
            created_by: user.sub,
            source,
            qr_raw: qrRaw,
            ...fields,
            account_subject: stringOrNull(req.body?.account_subject || req.body?.accountSubject, 120),
            remark: stringOrNull(req.body?.remark, 500),
            ...Object.fromEntries(registrationFields.map(key=>[key,source==='web'?(req.body.fields[key]??null):null])),
            client_request_id: clientRequestId,
            duplicate_reason: duplicateHint ? JSON.stringify(duplicateHint) : null,
            created_at: createdAt,
            updated_at: createdAt,
        });
        if(source==='web'){assertPayeeEnabled(db,tenantId,req.body.fields);rememberPayee(db,tenantId,req.body.fields);}
        }).immediate();
        event(db, tenantId, "invoice_capture", id, "created", { by: user.sub, duplicate_hint: duplicateHint });
        let verification = null;
        if (globalInvoice) {
            applyInvoiceFactToCapture(db, id, tenantId, globalInvoice);
            event(db, tenantId, "invoice_capture", id, "global_invoice_reused", {
                global_invoice_id: globalInvoice.id,
            });
        }
        else {
            verification = await verifyInvoiceWithProvider(fields, options);
            updateCaptureVerification(db, id, tenantId, verification);
            const verifiedRow = db.prepare("SELECT * FROM fpgl_invoice_captures WHERE id = ?").get(id);
            globalInvoice = upsertGlobalInvoice(db, invoiceFieldsFromRow(verifiedRow), verifiedRow.qr_raw, {
                verification,
                verifyStatus: verifiedRow.verify_status || verification?.status || null,
                verifyProvider: verifiedRow.verify_provider || verification?.provider || null,
                verifyMessage: verifiedRow.verify_message || verification?.message || null,
                verifyRaw: verifiedRow.verify_raw || (verification?.raw ? JSON.stringify(verification.raw) : null),
                verifiedAt: verifiedRow.verified_at || (verification ? nowIso() : null),
                captureId: id,
                tenantId,
                remark: verifiedRow.remark || null,
            });
            applyInvoiceFactToCapture(db, id, tenantId, globalInvoice);
            if (verification) {
                event(db, tenantId, "invoice_capture", id, "verified", {
                    provider: verification.provider,
                    status: verification.status,
                    message: verification.message,
                });
            }
        }
        const match = updateCaptureBuyerMatchStatus(db, id, tenantId, invoiceFieldsFromRow(globalInvoice || db.prepare("SELECT * FROM fpgl_invoice_captures WHERE id = ?").get(id)));
        if (match.status === "buyer_mismatch") {
            event(db, tenantId, "invoice_capture", id, "buyer_mismatch", { message: match.message });
        }
        const row = db.prepare("SELECT * FROM fpgl_invoice_captures WHERE id = ?").get(id);
        res.status(201).json({ ...captureView(row), duplicate_hint: duplicateHint });
        }
    app.post("/api/fpgl/mp/invoice-captures", asyncRoute(async (req, res) => {
        const user = requireMiniProgramUser(req, options);
        const tenantId = normalizeText(req.body?.tenant_id, 80);
        if (!tenantId) {
            throw Object.assign(new Error("Missing tenant_id"), { statusCode: 400 });
        }
        if (!getMembership(db, tenantId, user.sub)) {
            throw Object.assign(new Error("No access to tenant"), { statusCode: 403 });
        }
        return createCaptureForUser(req, res, user, tenantId);
    }));
    app.get("/api/fpgl/mp/invoice-captures", asyncRoute(async (req, res) => {
        const user = requireMiniProgramUser(req, options);
        const tenantId = normalizeText(req.query?.tenant_id, 80);
        if (!tenantId) {
            throw Object.assign(new Error("Missing tenant_id"), { statusCode: 400 });
        }
        if (!getMembership(db, tenantId, user.sub)) {
            throw Object.assign(new Error("No access to tenant"), { statusCode: 403 });
        }
        const status = normalizeText(req.query?.status, 32);
        const mineOnly = req.query?.all !== "1";
        const limit = Math.max(1, Math.min(200, Number(req.query?.limit || 100)));
        const values = [tenantId];
        let where = "tenant_id = ?";
        if (status) {
            where += " AND status = ?";
            values.push(status);
        }
        if (mineOnly) {
            where += " AND created_by = ?";
            values.push(user.sub);
        }
        values.push(limit);
        const items = db.prepare(`
      SELECT c.*,
        (SELECT COUNT(1) FROM fpgl_invoice_attachments a WHERE a.capture_id = c.id) AS attachment_count
      FROM fpgl_invoice_captures c
      WHERE ${where}
      ORDER BY created_at DESC
      LIMIT ?
    `).all(...values).map(captureView);
        res.json({ items });
    }));
    app.get("/api/fpgl/mp/invoice-captures/:id", asyncRoute(async (req, res) => {
        const user = requireMiniProgramUser(req, options);
        const tenantId = normalizeText(req.query?.tenant_id, 80);
        if (!tenantId) {
            throw Object.assign(new Error("Missing tenant_id"), { statusCode: 400 });
        }
        const row = getAccessibleCapture(db, req.params.id, tenantId, user.sub);
        res.json(captureView(row));
    }));
    app.post("/api/fpgl/mp/invoice-captures/:id/attachments", asyncRoute(async (req, res) => {
        const user = requireMiniProgramUser(req, options);
        const { fields, files } = await readMultipart(req);
        const tenantId = normalizeText(fields.tenant_id || req.query?.tenant_id, 80);
        if (!tenantId) {
            throw Object.assign(new Error("Missing tenant_id"), { statusCode: 400 });
        }
        getAccessibleCapture(db, req.params.id, tenantId, user.sub);
        if (registrationLocked(db, req.params.id, tenantId)) throw Object.assign(Error("财务已处理，登记附件已锁定"), { statusCode: 409 });
        const file = files.find(item => item.fieldName === "file") || files[0];
        if (!file || !file.data || !file.data.length) {
            throw Object.assign(new Error("请选择要上传的附件"), { statusCode: 400 });
        }
        const safeName = sanitizeFileName(file.fileName || "invoice.jpg");
        const attachmentId = randomId("att");
        const ext = extensionFromFile(safeName, file.mimeType);
        const storageKey = attachmentStorageKey(tenantId, req.params.id, attachmentId, ext);
        const target = attachmentAbsolutePath(options, storageKey);
        ensureDir(path.dirname(target));
        fs.writeFileSync(target, file.data);
        const sha256 = crypto.createHash("sha256").update(file.data).digest("hex");
        const createdAt = nowIso();
        db.prepare(`
      INSERT INTO fpgl_invoice_attachments (
        id, tenant_id, capture_id, storage_key, file_name, mime_type, file_size, sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(attachmentId, tenantId, req.params.id, storageKey, safeName, file.mimeType, file.data.length, sha256, createdAt);
        db.prepare(`
      UPDATE fpgl_invoice_captures
      SET version = version + 1, updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(createdAt, req.params.id, tenantId);
        event(db, tenantId, "invoice_attachment", attachmentId, "created", { capture_id: req.params.id, file_name: safeName });
        const row = db.prepare("SELECT * FROM fpgl_invoice_attachments WHERE id = ?").get(attachmentId);
        res.status(201).json({ attachment: attachmentView(row), attachments: listAttachments(db, req.params.id) });
    }));
    app.get("/api/fpgl/desktop/mobile-accounts", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        ensureDesktopUnit(db, desktop, options);
        res.json({
            tenant_id: desktop.tenant_id,
            accounts: listDesktopMobileAccounts(db, desktop.tenant_id),
        });
    }));
    app.post("/api/fpgl/desktop/mobile-accounts", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        ensureDesktopUnit(db, desktop, options);
        const accountId = saveDesktopMobileAccount(db, desktop.tenant_id, req.body || {});
        event(db, desktop.tenant_id, "mobile_account", accountId, "desktop_save", {
            username: normalizeAccountName(req.body?.username || req.body?.phone),
        });
        res.json({
            tenant_id: desktop.tenant_id,
            accounts: listDesktopMobileAccounts(db, desktop.tenant_id),
        });
    }));
    app.post("/api/fpgl/desktop/mobile-accounts/:id/reset-password", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        ensureDesktopUnit(db, desktop, options);
        resetDesktopMobileAccountPassword(db, desktop.tenant_id, req.params.id, req.body?.password);
        event(db, desktop.tenant_id, "mobile_account", req.params.id, "desktop_reset_password", {});
        res.json({
            tenant_id: desktop.tenant_id,
            accounts: listDesktopMobileAccounts(db, desktop.tenant_id),
        });
    }));
    app.post("/api/fpgl/desktop/mobile-accounts/:id/disable", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        ensureDesktopUnit(db, desktop, options);
        disableDesktopMobileAccount(db, desktop.tenant_id, req.params.id);
        event(db, desktop.tenant_id, "mobile_account", req.params.id, "desktop_disable_binding", {});
        res.json({
            tenant_id: desktop.tenant_id,
            accounts: listDesktopMobileAccounts(db, desktop.tenant_id),
        });
    }));
    app.post('/api/fpgl/desktop/payee-directory/operations',asyncRoute(async(req,res)=>{
        const desktop=requireDesktopClient(req,options);ensureDesktopUnit(db,desktop,options);
        const transfer=req.body?.transfer;
        if(!transfer||![transfer.originalActor,transfer.originNode,transfer.senderActor,transfer.senderNode].every(value=>typeof value==='string'&&/^[^\x00-\x1f\x7f]{1,120}$/.test(value)))throw Object.assign(Error('缺少账户操作和传输身份'),{statusCode:400});
        const {transfer:ignored,...input}=req.body;
        res.json(managePayee(db,{tenantId:desktop.tenant_id,role:'finance',actorId:`desktop:${transfer.originNode}:${transfer.originalActor}`},input));
    }));
    app.post('/api/fpgl/desktop/payee-directory',asyncRoute(async(req,res)=>{
        const desktop=requireDesktopClient(req,options);ensureDesktopUnit(db,desktop,options);
        if(req.body?.protocol!==2)throw Object.assign(Error('账户状态协议已升级，请升级桌面端，不能丢弃停用状态'),{statusCode:409});
        const items=req.body?.items;
        if(!Array.isArray(items)||items.length>10000)throw Object.assign(Error('收款人资料最多10000条'),{statusCode:400});
        const seen=new Set();for(const row of items){
            if(!row||typeof row.source_uid!=='string'||!/^[a-zA-Z0-9:_-]{1,160}$/.test(row.source_uid)||seen.has(row.source_uid)||!['payee_name','payee_bank','payee_account'].every(k=>typeof row[k]==='string'&&row[k].length<=4000)||!row.payee_name.trim())throw Object.assign(Error('收款人资料格式或标识无效'),{statusCode:400});
            seen.add(row.source_uid);
        }
        const result=db.transaction(()=>{
            for(const row of items)rememberPayee(db,desktop.tenant_id,row,row.source_uid);
            return listPayees(db,desktop.tenant_id);
        }).immediate();
        res.json({count:items.length,items:result});
    }));
    app.post("/api/fpgl/desktop/account-subjects", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        ensureDesktopUnit(db, desktop, options);
        const tenantId = desktop.tenant_id;
        const subjects = Array.isArray(req.body?.subjects) ? req.body.subjects : [];
        const now = nowIso();
        const insert = db.prepare(`
      INSERT INTO fpgl_account_subjects (id, tenant_id, name, dept_eco_class, default_summary, sort_order, is_common, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, name) DO UPDATE SET
        dept_eco_class = excluded.dept_eco_class,
        default_summary = excluded.default_summary,
        sort_order = excluded.sort_order,
        is_common = excluded.is_common,
        updated_at = excluded.updated_at
    `);
        const seen = new Set();
        // 全量覆盖：先清掉该单位旧科目，再写入本次推送。
        const run = db.transaction(() => {
            db.prepare("DELETE FROM fpgl_account_subjects WHERE tenant_id = ?").run(tenantId);
            for (const subject of subjects) {
                const name = stringOrNull(subject && subject.name, 120);
                if (!name || seen.has(name)) {
                    continue;
                }
                seen.add(name);
                insert.run(randomId("subj"), tenantId, name, stringOrNull(subject.dept_eco_class || subject.deptEcoClass, 120), stringOrNull(subject.default_summary || subject.defaultSummary, 200), numberOrNull(subject.sort_order ?? subject.sortOrder), (subject.is_common || subject.isCommon) ? 1 : 0, now);
            }
        });
        run();
        event(db, tenantId, "account_subject", tenantId, "desktop_push", { count: seen.size });
        res.json({ tenant_id: tenantId, count: seen.size, subjects: listAccountSubjects(db, tenantId) });
    }));
    app.get("/api/fpgl/mp/account-subjects", asyncRoute(async (req, res) => {
        const user = requireMiniProgramUser(req, options);
        const tenantId = normalizeText(req.query?.tenant_id, 80);
        if (!tenantId) {
            throw Object.assign(new Error("Missing tenant_id"), { statusCode: 400 });
        }
        if (!getMembership(db, tenantId, user.sub)) {
            throw Object.assign(new Error("No access to tenant"), { statusCode: 403 });
        }
        res.json({ subjects: listAccountSubjects(db, tenantId) });
    }));
    // ADMIN-INVOICE-QUERY-V1 教育局统一管理入口「扫码发票」页用的跨单位只读接口。
    // 未配置 FPGL_ADMIN_TOKEN 时整组接口返回 404（默认关闭，无默认口令）。
    const adminInvoiceToken = String(process.env.FPGL_ADMIN_TOKEN || "");
    const requireAdminClient = (req) => {
        if (!adminInvoiceToken) {
            throw Object.assign(new Error("Not found"), { statusCode: 404 });
        }
        const left = Buffer.from(String(getBearer(req) || ""));
        const right = Buffer.from(adminInvoiceToken);
        if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
            throw Object.assign(new Error("Invalid admin token"), { statusCode: 401 });
        }
    };
    const ADMIN_LOCAL_DATE = "substr(datetime(c.created_at, '+8 hours'), 1, 10)";
    const ADMIN_ISSUE_DATE = "replace(replace(replace(ifnull(c.issue_date, ''), '-', ''), '/', ''), '.', '')";
    const adminNormalizeDate = (value) => {
        const digits = String(value || "").replace(/[^0-9]/g, "");
        if (digits.length !== 8) {
            return null;
        }
        return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
    };
    const buildAdminCaptureFilter = (query) => {
        const values = [];
        const clauses = [];
        const tenantId = normalizeText(query?.tenant_id, 80);
        if (tenantId) {
            clauses.push("c.tenant_id = ?");
            values.push(tenantId);
        }
        const statusParam = normalizeText(query?.status, 200);
        if (statusParam) {
            const statuses = statusParam.split(",").map(item => item.trim()).filter(Boolean).map(item => normalizeStatus(item));
            if (statuses.length) {
                clauses.push(`c.status IN (${statuses.map(() => "?").join(", ")})`);
                values.push(...statuses);
            }
        }
        const keyword = normalizeText(query?.keyword, 80);
        if (keyword) {
            const like = `%${keyword.replace(/[%_]/g, ch => `\\${ch}`)}%`;
            clauses.push(`(
        ifnull(c.invoice_no, '') LIKE ? ESCAPE '\\'
        OR ifnull(c.invoice_code, '') LIKE ? ESCAPE '\\'
        OR ifnull(c.seller_name, '') LIKE ? ESCAPE '\\'
        OR ifnull(c.buyer_name, '') LIKE ? ESCAPE '\\'
        OR ifnull(c.account_subject, '') LIKE ? ESCAPE '\\'
        OR ifnull(c.remark, '') LIKE ? ESCAPE '\\'
      )`);
            values.push(like, like, like, like, like, like);
        }
        const byIssueDate = query?.date_field === "issue";
        const from = adminNormalizeDate(query?.from);
        const to = adminNormalizeDate(query?.to);
        if (from) {
            clauses.push(byIssueDate ? `${ADMIN_ISSUE_DATE} >= ?` : `${ADMIN_LOCAL_DATE} >= ?`);
            values.push(byIssueDate ? from.replace(/-/g, "") : from);
        }
        if (to) {
            clauses.push(byIssueDate ? `${ADMIN_ISSUE_DATE} <= ?` : `${ADMIN_LOCAL_DATE} <= ?`);
            values.push(byIssueDate ? to.replace(/-/g, "") : to);
        }
        return { where: clauses.length ? clauses.join(" AND ") : "1 = 1", values };
    };
    const adminCaptureRow = (row) => ({
        ...captureView(row),
        tenant_name: row.tenant_name,
        tenant_code: row.tenant_code,
        created_by_name: row.created_by_name,
        attachments: listAttachments(db, row.id),
    });
    app.get("/api/fpgl/admin/tenants", asyncRoute(async (req, res) => {
        requireAdminClient(req);
        res.json({
            items: db.prepare(`
        SELECT u.id, u.name, u.code, u.status,
          (SELECT COUNT(1) FROM fpgl_invoice_captures c WHERE c.tenant_id = u.id) AS capture_count,
          (SELECT MAX(c.created_at) FROM fpgl_invoice_captures c WHERE c.tenant_id = u.id) AS last_capture_at
        FROM fpgl_units u
        ORDER BY capture_count DESC, u.name ASC
      `).all(),
        });
    }));
    app.get("/api/fpgl/admin/invoice-captures", asyncRoute(async (req, res) => {
        requireAdminClient(req);
        const { where, values } = buildAdminCaptureFilter(req.query || {});
        const limit = Math.max(1, Math.min(500, Number(req.query?.limit || 50)));
        const rawOffset = Number(req.query?.offset || 0);
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
        const summary = db.prepare(`
      SELECT COUNT(1) AS total, ifnull(SUM(c.total_amount), 0) AS total_amount
      FROM fpgl_invoice_captures c
      WHERE ${where}
    `).get(...values);
        const statusCounts = db.prepare(`
      SELECT c.status, COUNT(1) AS count
      FROM fpgl_invoice_captures c
      WHERE ${where}
      GROUP BY c.status
      ORDER BY count DESC
    `).all(...values);
        const rows = db.prepare(`
      SELECT c.*, t.name AS tenant_name, t.code AS tenant_code,
        COALESCE(ma.display_name, u.name, ma.username) AS created_by_name,
        (SELECT COUNT(1) FROM fpgl_invoice_attachments a WHERE a.capture_id = c.id) AS attachment_count
      FROM fpgl_invoice_captures c
      LEFT JOIN fpgl_units t ON t.id = c.tenant_id
      LEFT JOIN fpgl_users u ON u.id = c.created_by
      LEFT JOIN fpgl_mobile_accounts ma ON ma.id = u.account_id
      WHERE ${where}
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ? OFFSET ?
    `).all(...values, limit, offset);
        res.json({
            total: Number(summary?.total || 0),
            total_amount: Number(summary?.total_amount || 0),
            status_counts: statusCounts,
            limit,
            offset,
            items: rows.map(adminCaptureRow),
        });
    }));
    app.get("/api/fpgl/admin/invoice-captures/:id", asyncRoute(async (req, res) => {
        requireAdminClient(req);
        const row = db.prepare(`
      SELECT c.*, t.name AS tenant_name, t.code AS tenant_code,
        COALESCE(ma.display_name, u.name, ma.username) AS created_by_name,
        (SELECT COUNT(1) FROM fpgl_invoice_attachments a WHERE a.capture_id = c.id) AS attachment_count
      FROM fpgl_invoice_captures c
      LEFT JOIN fpgl_units t ON t.id = c.tenant_id
      LEFT JOIN fpgl_users u ON u.id = c.created_by
      LEFT JOIN fpgl_mobile_accounts ma ON ma.id = u.account_id
      WHERE c.id = ?
    `).get(req.params.id);
        if (!row) {
            throw Object.assign(new Error("Capture not found"), { statusCode: 404 });
        }
        res.json({ capture: adminCaptureRow(row) });
    }));
    app.get("/api/fpgl/admin/invoice-captures/:captureId/attachments/:attachmentId", asyncRoute(async (req, res) => {
        requireAdminClient(req);
        const row = db.prepare(`
      SELECT a.* FROM fpgl_invoice_attachments a
      WHERE a.id = ? AND a.capture_id = ?
    `).get(req.params.attachmentId, req.params.captureId);
        if (!row) {
            throw Object.assign(new Error("附件不存在"), { statusCode: 404 });
        }
        const filePath = attachmentAbsolutePath(options, row.storage_key);
        if (!fs.existsSync(filePath)) {
            throw Object.assign(new Error("附件文件不存在"), { statusCode: 404 });
        }
        res.setHeader("content-type", row.mime_type || "application/octet-stream");
        res.setHeader("content-length", fs.statSync(filePath).size);
        res.setHeader("content-disposition", `inline; filename="${encodeURIComponent(row.file_name || row.id)}"`);
        fs.createReadStream(filePath).pipe(res);
    }));
    app.get("/api/fpgl/desktop/invoice-captures/:id/workflow", asyncRoute(async (req,res) => {
        const desktop=requireDesktopClient(req,options);
        if(!invoiceWorkflow)throw Object.assign(Error("发票协作尚未启用"),{statusCode:503});
        const actor={tenantId:desktop.tenant_id,role:"finance",actorId:"desktop-preview"};
        res.json({...invoiceWorkflow.view(actor,req.params.id),conflicts:invoiceWorkflow.conflicts(actor,req.params.id)});
    }));
    app.post("/api/fpgl/desktop/invoice-captures/:id/workflow", asyncRoute(async (req,res) => {
        const desktop=requireDesktopClient(req,options);
        if(!invoiceWorkflow)throw Object.assign(Error("发票协作尚未启用"),{statusCode:503});
        const transfer=req.body?.transfer;
        if(!transfer||![transfer.originalActor,transfer.originNode,transfer.senderActor,transfer.senderNode].every(value=>typeof value==='string'&&/^[^\x00-\x1f\x7f]{1,120}$/.test(value)))throw Object.assign(Error("缺少有效的本地操作与传输身份"),{statusCode:400});
        if(!["finance-save","report-status"].includes(req.body?.operation))throw Object.assign(Error("桌面回传仅接受财务修改"),{statusCode:400});
        const actor={tenantId:desktop.tenant_id,role:"finance",source:"desktop",actorId:`desktop:${transfer.originNode}:${transfer.originalActor}`,originalActor:`local-account:${transfer.originNode}:${transfer.originalActor}`,transferredBy:`desktop:${transfer.senderNode}:${transfer.senderActor}`};
        res.json(invoiceWorkflow.save(actor,req.params.id,req.body));
    }));
    app.get("/api/fpgl/desktop/invoice-captures/pull", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        ensureDesktopUnit(db, desktop, options);
        const limit = Math.max(1, Math.min(200, Number(req.query?.limit || 100)));
        const statuses = String(req.query?.status || "pending,buyer_mismatch")
            .split(",")
            .map(status => normalizeStatus(status.trim()));
        if (statuses.includes("pending")) {
            ensureClaimableInvoiceCaptures(db, desktop, limit);
        }
        const placeholders = statuses.map(() => "?").join(", ");
        const rows = db.prepare(`
      SELECT c.*, u.name AS created_by_name,
        (SELECT COUNT(1) FROM fpgl_invoice_attachments a WHERE a.capture_id = c.id) AS attachment_count
      FROM fpgl_invoice_captures c
      LEFT JOIN fpgl_users u ON u.id = c.created_by
      WHERE c.tenant_id = ? AND c.status IN (${placeholders})
      ORDER BY c.created_at ASC
      LIMIT ?
    `).all(desktop.tenant_id, ...statuses, limit);
        if(req.query?.registration!=='1'&&rows.some(row=>row.payee_type|| (workflowDatabases.has(db)&&JSON.parse(db.prepare('SELECT finance_json FROM fpgl_invoice_workflow WHERE capture_id=?').get(row.id)?.finance_json||'null')?.payee_type)))throw Object.assign(Error('本批包含新版收款与支付资料，请升级桌面端后同步'),{statusCode:409});
        // 旧端不读取独立财务结果，不能把原登记值作为处理后的发票继续入库。
        if (req.query?.workflow !== "1" && rows.some(row => registrationLocked(db, row.id, desktop.tenant_id))) {
            throw Object.assign(new Error("本批发票包含财务已处理的记录，请升级桌面端后重新同步；本次未返回发票数据。"), { statusCode: 409 });
        }
        res.json({
            cursor: nowIso(),
            items: rows.map(row => {
                const item = { ...captureView(row), created_by_name: row.created_by_name, attachments: listAttachments(db, row.id) };
                if (req.query?.workflow === "1" && workflowDatabases.has(db)) {
                    const state = db.prepare("SELECT stage,finance_json,updated_at FROM fpgl_invoice_workflow WHERE capture_id=? AND tenant_id=?").get(row.id,desktop.tenant_id);
                    item.workflow = {protocol:1,captureVersion:row.version,stage:state?.stage||"submitted",finance:state?.finance_json?JSON.parse(state.finance_json):null,updatedAt:state?.updated_at||row.updated_at};
                }
                return item;
            }),
        });
    }));
    app.get("/api/fpgl/desktop/invoice-captures/:captureId/attachments/:attachmentId", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        const row = db.prepare(`
      SELECT a.*
      FROM fpgl_invoice_attachments a
      JOIN fpgl_invoice_captures c ON c.id = a.capture_id
      WHERE a.id = ? AND a.capture_id = ? AND c.tenant_id = ?
    `).get(req.params.attachmentId, req.params.captureId, desktop.tenant_id);
        if (!row) {
            throw Object.assign(new Error("附件不存在"), { statusCode: 404 });
        }
        const filePath = attachmentAbsolutePath(options, row.storage_key);
        if (!fs.existsSync(filePath)) {
            throw Object.assign(new Error("附件文件不存在"), { statusCode: 404 });
        }
        res.setHeader("content-type", row.mime_type || "application/octet-stream");
        res.setHeader("content-length", fs.statSync(filePath).size);
        res.setHeader("content-disposition", `attachment; filename="${encodeURIComponent(row.file_name || row.id)}"`);
        fs.createReadStream(filePath).pipe(res);
    }));
    app.post("/api/fpgl/desktop/invoice-captures/:id/ack", asyncRoute(async (req, res) => {
        const desktop = requireDesktopClient(req, options);
        const status = normalizeStatus(req.body?.status);
        const version = Number(req.body?.version);
        if (!Number.isInteger(version) || version < 1) {
            throw Object.assign(new Error("Invalid version"), { statusCode: 400 });
        }
        const row = db.prepare(`
      SELECT * FROM fpgl_invoice_captures WHERE id = ? AND tenant_id = ?
    `).get(req.params.id, desktop.tenant_id);
        if (!row) {
            throw Object.assign(new Error("Capture not found"), { statusCode: 404 });
        }
        const requestId=req.body?.request_id;
        if(requestId!==undefined&&(typeof requestId!=="string"||!/^[-a-zA-Z0-9:_]{1,100}$/.test(requestId)))throw Object.assign(Error("Invalid receipt request ID"),{statusCode:400});
        const receiptId=requestId?"ack:"+crypto.createHash("sha256").update(JSON.stringify([desktop.tenant_id,req.params.id,requestId])).digest("hex"):null;
        const requestHash=crypto.createHash("sha256").update(JSON.stringify([version,status,stringOrNull(req.body?.desktop_invoice_id,80),req.body?.desktop_result||null])).digest("hex");
        const saved=receiptId?db.prepare("SELECT payload_json FROM fpgl_sync_events WHERE id=? AND tenant_id=? AND entity_id=? AND event_type='desktop_ack_receipt'").get(receiptId,desktop.tenant_id,req.params.id):null;
        if(saved){const prior=JSON.parse(saved.payload_json);if(prior.requestHash!==requestHash)throw Object.assign(Error("Receipt request content changed"),{statusCode:409});res.json(prior.result);return;}
        const result=db.transaction(()=>{
        if (row.version !== version) {
            throw Object.assign(new Error("Capture version conflict"), { statusCode: 409 });
        }
        const previousResult=row.desktop_result?JSON.parse(row.desktop_result):{};
        const desktopResult=req.body?.desktop_result?{...req.body.desktop_result}:{};
        if(previousResult.reimbursement)desktopResult.reimbursement=previousResult.reimbursement;
        const updatedAt = nowIso();
        const changed=db.prepare(`
      UPDATE fpgl_invoice_captures
      SET status = ?, desktop_invoice_id = ?, desktop_result = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND version = ?
    `).run(status, stringOrNull(req.body?.desktop_invoice_id, 80), Object.keys(desktopResult).length ? JSON.stringify(desktopResult) : null, updatedAt, req.params.id, desktop.tenant_id, version);
        if(changed.changes!==1)throw Object.assign(Error("Capture version conflict"),{statusCode:409});
        event(db, desktop.tenant_id, "invoice_capture", req.params.id, "desktop_ack", {
            status,
            desktop_invoice_id: req.body?.desktop_invoice_id || null,
        });
        const next = db.prepare("SELECT * FROM fpgl_invoice_captures WHERE id = ?").get(req.params.id);
        const result=captureView(next);
        if(receiptId)db.prepare("INSERT INTO fpgl_sync_events(id,tenant_id,entity_type,entity_id,event_type,payload_json,created_at) VALUES(?,?,?,?,'desktop_ack_receipt',?,?)").run(receiptId,desktop.tenant_id,"invoice_capture",req.params.id,JSON.stringify({requestHash,result}),updatedAt);
        return result;
        })();
        res.json(result);
    }));
}
