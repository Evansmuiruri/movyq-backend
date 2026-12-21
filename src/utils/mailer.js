/**
 * Sends email through any SMTP service (Gmail app password, Brevo, Mailgun, Zoho, SendGrid SMTP, and so on).
 * Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and MAIL_FROM in the backend .env.
 *
 * Outside production, when SMTP is not set up, the message is printed in the server console so sign-up can still
 * be tried on a laptop. In production a missing SMTP setup is an error, because nobody could receive their code.
 */
let sender = null; // tests replace this with __setSender

function smtpConfigured() {
    return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function buildTransport() {
    const nodemailer = require('nodemailer');
    const port = Number(process.env.SMTP_PORT || 587);
    const secure = process.env.SMTP_SECURE
        ? String(process.env.SMTP_SECURE).toLowerCase() === 'true'
        : port === 465;
    return nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
}

let transport = null;

async function sendMail({ to, subject, text, html }) {
    if (sender) return sender({ to, subject, text, html });

    if (!smtpConfigured()) {
        if (process.env.NODE_ENV === 'production') {
            const err = new Error('Email is not configured on the server (SMTP_HOST, SMTP_USER, SMTP_PASS).');
            err.code = 'EMAIL_NOT_CONFIGURED';
            throw err;
        }
        console.log(`\n[DEV EMAIL - SMTP not set up, message not sent]\nTo: ${to}\nSubject: ${subject}\n${text}\n`);
        return { dev: true };
    }

    if (!transport) transport = buildTransport();
    const from = process.env.MAIL_FROM || `MovyQ <${process.env.SMTP_USER}>`;
    return transport.sendMail({ from, to, subject, text, html });
}

function __setSender(fn) { sender = fn; }

module.exports = { sendMail, smtpConfigured, __setSender };
