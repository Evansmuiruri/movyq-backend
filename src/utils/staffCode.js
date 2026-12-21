const crypto = require('crypto');

// No 0/O/1/I/L so a code read out loud or copied from a screen is hard to get wrong
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Random 6-character business code employees type at login, e.g. "K7M2XQ". */
function generateStaffCode(length = 6) {
    let out = '';
    for (let i = 0; i < length; i++) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
    return out;
}

module.exports = { generateStaffCode };
