const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

class DatabaseManager {
  constructor(dbPath = path.join(process.cwd(), 'storage', 'print_queue.sqlite')) {
    this.dbPath = dbPath;
    this.db = null;
  }

  async init() {
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const SQL = await initSqlJs();
    if (fs.existsSync(this.dbPath)) {
      const buffer = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(buffer);
    } else {
      this.db = new SQL.Database();
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS print_jobs (
        id TEXT PRIMARY KEY,
        sender_jid TEXT NOT NULL,
        sender_name TEXT,
        original_files TEXT NOT NULL,
        processed_pdf TEXT,
        instruction_text TEXT,
        copies INTEGER NOT NULL,
        page_count INTEGER DEFAULT 1,
        total_sheets INTEGER DEFAULT 1,
        paper_size TEXT DEFAULT 'F4',
        color_mode TEXT DEFAULT 'monochrome',
        layout_mode TEXT DEFAULT 'normal',
        urgency_level TEXT DEFAULT 'normal',
        priority_score INTEGER DEFAULT 2,
        queue_type TEXT DEFAULT 'ACTIVE',
        activate_at TEXT,
        target_printer TEXT,
        status TEXT DEFAULT 'PENDING',
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    this.save();
    return this;
  }

  save() {
    if (!this.db) return;
    const data = this.db.export();
    fs.writeFileSync(this.dbPath, Buffer.from(data));
  }

  insertJob(req) {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO print_jobs (
        id, sender_jid, sender_name, original_files, processed_pdf, instruction_text,
        copies, page_count, total_sheets, paper_size, color_mode, layout_mode,
        urgency_level, priority_score, queue_type, activate_at, target_printer,
        status, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run([
      req.id, req.senderJid, req.senderName, JSON.stringify(req.files),
      req.processedPdf || null, req.instructionText, req.copies,
      req.pageCount, req.copies * req.pageCount, req.paperSize, req.colorMode,
      req.layoutMode, req.urgencyLevel, req.priorityScore, req.queueType,
      req.activateAt ? req.activateAt.toISOString() : null, req.targetPrinter || null,
      req.status, req.errorMessage || null, now, now
    ]);
    stmt.free();
    this.save();
  }

  updateJobStatus(id, status, extra = {}) {
    const now = new Date().toISOString();
    const fields = ['status = ?', 'updated_at = ?'];
    const values = [status, now];

    if (extra.queueType !== undefined) {
      fields.push('queue_type = ?');
      values.push(extra.queueType);
    }
    if (extra.processedPdf !== undefined) {
      fields.push('processed_pdf = ?');
      values.push(extra.processedPdf);
    }
    if (extra.pageCount !== undefined) {
      fields.push('page_count = ?');
      values.push(extra.pageCount);
    }
    if (extra.totalSheets !== undefined) {
      fields.push('total_sheets = ?');
      values.push(extra.totalSheets);
    }
    if (extra.targetPrinter !== undefined) {
      fields.push('target_printer = ?');
      values.push(extra.targetPrinter);
    }
    if (extra.errorMessage !== undefined) {
      fields.push('error_message = ?');
      values.push(extra.errorMessage);
    }

    values.push(id);
    this.db.run(`UPDATE print_jobs SET ${fields.join(', ')} WHERE id = ?`, values);
    this.save();
  }

  queryAll(sql, params = []) {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();
    return rows;
  }

  getJobById(id) {
    const rows = this.queryAll(`SELECT * FROM print_jobs WHERE id = ? LIMIT 1`, [id.toUpperCase()]);
    return rows[0] || null;
  }

  getNextActiveJob() {
    const rows = this.queryAll(`
      SELECT * FROM print_jobs
      WHERE queue_type = 'ACTIVE' AND status = 'QUEUED'
      ORDER BY priority_score DESC, COALESCE(activate_at, created_at) ASC, created_at ASC
      LIMIT 1
    `);
    return rows[0] || null;
  }

  getActiveJobs(limit = 20) {
    return this.queryAll(`
      SELECT * FROM print_jobs
      WHERE queue_type = 'ACTIVE' AND status IN ('PRINTING', 'QUEUED')
      ORDER BY
        CASE WHEN status = 'PRINTING' THEN 0 ELSE 1 END ASC,
        priority_score DESC,
        COALESCE(activate_at, created_at) ASC,
        created_at ASC
      LIMIT ?
    `, [limit]);
  }

  getStandbyJobs(limit = 15) {
    return this.queryAll(`
      SELECT * FROM print_jobs
      WHERE queue_type = 'STANDBY' AND status = 'STANDBY'
      ORDER BY activate_at ASC, created_at ASC
      LIMIT ?
    `, [limit]);
  }

  getRecentJobs(limit = 10) {
    return this.queryAll(`
      SELECT * FROM print_jobs
      WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED')
      ORDER BY updated_at DESC
      LIMIT ?
    `, [limit]);
  }

  getDueStandbyJobs(nowIso = new Date().toISOString()) {
    return this.queryAll(`
      SELECT * FROM print_jobs
      WHERE queue_type = 'STANDBY' AND status = 'STANDBY' AND activate_at <= ?
      ORDER BY created_at ASC
    `, [nowIso]);
  }

  getAllJobs(limit = 50) {
    return this.queryAll(`SELECT * FROM print_jobs ORDER BY created_at DESC LIMIT ?`, [limit]);
  }

  getSummaryCounts() {
    const rows = this.queryAll(`SELECT status, COUNT(*) as count FROM print_jobs GROUP BY status`);
    const result = {
      QUEUED: 0,
      STANDBY: 0,
      PRINTING: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0
    };
    for (const r of rows) result[r.status] = r.count;
    return result;
  }
}

module.exports = DatabaseManager;