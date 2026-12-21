const express = require('express');
const { getDb } = require('../db');
const fs = require('fs');
const path = require('path');

// Note: In production, you'll need to install:
// npm install googleapis

// This is a placeholder implementation
// Full Google Drive integration would require OAuth2 setup

const router = express.Router();

// ============================================
// GOOGLE DRIVE BACKUP
// ============================================

// Backup database to Google Drive
router.post('/backup', (req, res) => {
    // No upload is implemented yet, so never report success. When it is built, export only this
    // account's rows: the database file holds every user's data.
    res.status(501).json({ error: 'Google Drive backup is not available yet.' });
});

// Get backup history
router.get('/backups', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        
        const stmt = db.prepare(`
            SELECT * FROM google_drive_backups 
            WHERE user_id = ? 
            ORDER BY created_at DESC
        `);
        const backups = stmt.all(userId);
        
        res.json({ backups });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch backup history' });
    }
});

// Connect Google Drive
router.post('/connect', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { access_token, refresh_token } = req.body;
        
        if (!access_token) {
            return res.status(400).json({ error: 'Access token is required' });
        }
        
        // Store tokens (in production, store refresh token securely)
        const stmt = db.prepare(`
            UPDATE users SET google_drive_token = ? WHERE id = ?
        `);
        
        // Store both tokens as JSON
        const tokenData = JSON.stringify({ access_token, refresh_token });
        stmt.run(tokenData, userId);
        
        res.json({ success: true, message: 'Google Drive connected successfully' });
    } catch (error) {
        console.error('Connect error:', error);
        res.status(500).json({ error: 'Failed to connect Google Drive' });
    }
});

// Disconnect Google Drive
router.post('/disconnect', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        
        const stmt = db.prepare('UPDATE users SET google_drive_token = NULL WHERE id = ?');
        stmt.run(userId);
        
        res.json({ success: true, message: 'Google Drive disconnected' });
    } catch (error) {
        res.status(500).json({ error: 'Failed to disconnect Google Drive' });
    }
});

module.exports = router;