const crypto = require('crypto');
const { sendMail } = require('./mailer');

const CODE_TTL_SECONDS = 10 * 60;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_SENDS_PER_HOUR = 5;
const MAX_WRONG_CODES = 5;

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();
const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 200;
const nowSeconds = () => Math.floor(Date.now() / 1000);

function newCode() {
    return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// The code is stored as a keyed hash, so a copy of the database does not reveal live codes.
function hashCode(code, email) {
    return crypto.createHmac('sha256', String(process.env.JWT_SECRET || '')).update(`${email}|${code}`).digest('hex');
}

function codeMatches(code, email, storedHash) {
    const a = Buffer.from(hashCode(String(code || '').trim(), email), 'hex');
    const b = Buffer.from(String(storedHash || ''), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function sendVerificationEmail(email, name, code) {
    const minutes = Math.round(CODE_TTL_SECONDS / 60);
    const first = String(name || '').trim().split(/\s+/)[0] || 'there';
    const text = [
        `Hi ${first},`,
        '',
        `Your MovyQ verification code is ${code}.`,
        `It works for ${minutes} minutes. Enter it in the app to finish creating your account.`,
        '',
        'If you did not try to sign up, you can ignore this email and no account will be created.',
        '',
        'MovyQ. Optimizing Money. Creating Value. Delivering Quality Returns.',
    ].join('\n');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0c263f">
<h2 style="margin:0 0 4px;color:#0c263f">MovyQ</h2>
<p style="margin:0 0 20px;color:#027d58;font-size:13px">Optimizing Money. Creating Value. Delivering Quality Returns.</p>
<p>Hi ${first.replace(/[<>&"]/g, '')},</p>
<p>Your verification code is</p>
<p style="font-size:34px;letter-spacing:8px;font-weight:700;margin:12px 0;color:#0c263f">${code}</p>
<p>It works for ${minutes} minutes. Enter it in the app to finish creating your account.</p>
<p style="color:#6b7280;font-size:13px">If you did not try to sign up, you can ignore this email and no account will be created.</p>
</div>`;
    return sendMail({ to: email, subject: `${code} is your MovyQ verification code`, text, html });
}

async function sendPasswordResetEmail(email, code) {
    const minutes = Math.round(CODE_TTL_SECONDS / 60);
    const text = [
        'Hello,',
        '',
        `Your MovyQ password reset code is ${code}.`,
        `It works for ${minutes} minutes. Enter it in the app to choose a new password.`,
        '',
        'If you did not request a password reset, you can ignore this email.',
        '',
        'MovyQ. Optimizing Money. Creating Value. Delivering Quality Returns.',
    ].join('\n');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0c263f">
<h2 style="margin:0 0 4px;color:#0c263f">MovyQ</h2>
<p style="margin:0 0 20px;color:#027d58;font-size:13px">Optimizing Money. Creating Value. Delivering Quality Returns.</p>
<p>Your password reset code is</p>
<p style="font-size:34px;letter-spacing:8px;font-weight:700;margin:12px 0;color:#0c263f">${code}</p>
<p>It works for ${minutes} minutes. Enter it in the app to choose a new password.</p>
<p style="color:#6b7280;font-size:13px">If you did not request a password reset, you can ignore this email.</p>
</div>`;
    return sendMail({ to: email, subject: `${code} is your MovyQ password reset code`, text, html });
}

module.exports = {
    CODE_TTL_SECONDS, RESEND_COOLDOWN_SECONDS, MAX_SENDS_PER_HOUR, MAX_WRONG_CODES,
    normalizeEmail, isValidEmail, nowSeconds, newCode, hashCode, codeMatches, sendVerificationEmail, sendPasswordResetEmail,
};
