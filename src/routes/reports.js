const express = require('express');
const fs = require('fs');
const path = require('path');
const { getDb } = require('../db');
const { renderReport } = require('../utils/pdf');
const { buildProfitLoss, buildExpenditure } = require('../utils/reportData');

const router = express.Router();

const REPORTS_DIR = path.join(__dirname, '../../reports');
const MODULES = ['agriculture', 'business', 'dairy'];

function ensureReportsDir() {
    if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

/** Resolve a stored report to a file inside REPORTS_DIR (never trust a stored absolute path). */
function reportFilePath(report) {
    const name = path.basename(report.file_name || '');
    if (!name) return null;
    const full = path.join(REPORTS_DIR, name);
    return full.startsWith(REPORTS_DIR + path.sep) ? full : null;
}

function isPdf(file) {
    try {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(5);
        fs.readSync(fd, buf, 0, 5, 0);
        fs.closeSync(fd);
        return buf.toString('latin1') === '%PDF-';
    } catch (e) {
        return false;
    }
}

function sendError(res, error, fallback) {
    if (error && error.status) return res.status(error.status).json({ error: error.message });
    console.error(`${fallback}:`, error);
    return res.status(500).json({ error: fallback });
}

/** Build the report, write it as a PDF, record it, and respond. */
function generate(req, res, reportType, build, fallbackMessage, successMessage) {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { module, id } = req.body || {};

        if (!module || !id) return res.status(400).json({ error: 'Module and ID are required' });
        if (!MODULES.includes(module)) return res.status(400).json({ error: 'Invalid module' });
        const entityId = parseInt(id, 10);
        if (!Number.isInteger(entityId) || entityId <= 0) return res.status(400).json({ error: 'Invalid ID' });

        const built = build(db, userId, module, entityId, req.body);
        const pdf = renderReport(built.spec);

        ensureReportsDir();
        const fileName = `${reportType}_${module}_${entityId}_${Date.now()}.pdf`;
        const filePath = path.join(REPORTS_DIR, fileName);
        fs.writeFileSync(filePath, pdf);

        const result = db.prepare(`
            INSERT INTO generated_reports (user_id, report_type, module, file_name, file_path)
            VALUES (?, ?, ?, ?, ?)
        `).run(userId, reportType, module, fileName, filePath);

        res.json({
            success: true,
            message: successMessage,
            id: Number(result.lastInsertRowid),
            file_name: fileName,
            report_title: built.title,
            record_count: built.record_count,
            size_bytes: pdf.length
        });
    } catch (error) {
        sendError(res, error, fallbackMessage);
    }
}

// ============================================
// REPORT GENERATION
// ============================================

// Profit / Loss report
router.post('/profit-loss', (req, res) => {
    generate(req, res, 'profit_loss',
        (db, userId, module, id) => buildProfitLoss(db, userId, module, id),
        'Failed to generate report', 'Report generated successfully');
});

// Expenditure report. Optional start_date / end_date (YYYY-MM-DD).
router.post('/expenditure', (req, res) => {
    generate(req, res, 'expenditure',
        (db, userId, module, id, body) => buildExpenditure(db, userId, module, id, body),
        'Failed to generate expenditure report', 'Expenditure report generated');
});

// ============================================
// LIST / DOWNLOAD / DELETE
// ============================================

router.get('/reports', (req, res) => {
    try {
        const db = getDb();
        const reports = db.prepare(`
            SELECT id, user_id, report_type, module, file_name, created_at
            FROM generated_reports
            WHERE user_id = ?
            ORDER BY created_at DESC, id DESC
        `).all(req.user.id);
        res.json({ reports });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch reports' });
    }
});

// Download the PDF itself
router.get('/download/:id', (req, res) => {
    try {
        const db = getDb();
        const report = db.prepare('SELECT * FROM generated_reports WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
        if (!report) return res.status(404).json({ error: 'Report not found' });

        const file = reportFilePath(report);
        if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'Report file not found' });

        // Reports made before real PDF output were JSON saved under a .pdf name
        if (!isPdf(file)) {
            return res.status(409).json({ error: 'This report was created by an older version of MovyQ and cannot be opened. Please generate it again.' });
        }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file)}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.sendFile(file, (err) => {
            if (err && !res.headersSent) res.status(500).json({ error: 'Failed to download report' });
        });
    } catch (error) {
        console.error('Download error:', error);
        res.status(500).json({ error: 'Failed to download report' });
    }
});

// Delete a report and its file
router.delete('/:id', (req, res) => {
    try {
        const db = getDb();
        const report = db.prepare('SELECT * FROM generated_reports WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
        if (!report) return res.status(404).json({ error: 'Report not found' });

        const file = reportFilePath(report);
        if (file && fs.existsSync(file)) {
            try { fs.unlinkSync(file); } catch (e) { console.error('Could not remove report file:', e.message); }
        }
        db.prepare('DELETE FROM generated_reports WHERE id = ? AND user_id = ?').run(report.id, req.user.id);
        res.json({ success: true });
    } catch (error) {
        console.error('Delete report error:', error);
        res.status(500).json({ error: 'Failed to delete report' });
    }
});

module.exports = router;
