/**
 * Turns free text (a voice transcript, or text read from a photo) into form values, and validates
 * values that come back from the AI scanner.
 *
 * Everything here is deterministic and dependency-free, so voice entry still works with no AI key.
 *
 * fields: [{ name, label, type: text|number|date|tel|email|select|textarea|checkbox, options: [{value,label}] }]
 */

const TZ = parseInt(process.env.BUSINESS_TZ_OFFSET || '3', 10);
const localNow = () => new Date(Date.now() + TZ * 3600 * 1000);
const localToday = () => localNow().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Spoken numbers ("two thousand five hundred" -> 2500, "elfu mbili na mia tano" -> 2500)
// ---------------------------------------------------------------------------

const EN_UNITS = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const EN_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const EN_SCALES = { hundred: 100, thousand: 1000, million: 1000000 };

const SW_SMALL = {
    moja: 1, mbili: 2, tatu: 3, nne: 4, tano: 5, sita: 6, saba: 7, nane: 8, tisa: 9, kumi: 10,
    ishirini: 20, thelathini: 30, arobaini: 40, hamsini: 50, sitini: 60, sabini: 70, themanini: 80, tisini: 90,
};
const SW_SCALES = { mia: 100, elfu: 1000 };

const isEnNumberWord = (w) => w in EN_UNITS || w in EN_TENS || w in EN_SCALES;

/** Convert one run of English number words to a number. */
function englishRunToNumber(words) {
    let total = 0;
    let current = 0;
    for (const w of words) {
        if (w === 'and') continue;
        if (w in EN_UNITS) current += EN_UNITS[w];
        else if (w in EN_TENS) current += EN_TENS[w];
        else if (w === 'hundred') current = (current || 1) * 100;
        else if (w in EN_SCALES) { total += (current || 1) * EN_SCALES[w]; current = 0; }
    }
    return total + current;
}

/** Convert one run of Swahili number words to a number. */
function swahiliRunToNumber(words) {
    const ws = words;
    let total = 0;
    let i = 0;
    const isSmall = (w) => w in SW_SMALL;

    // "kumi na tano" -> 15 (tens/units joined by "na", stopping before a scale word)
    const readSmall = () => {
        let value = 0;
        while (i < ws.length) {
            if (isSmall(ws[i])) { value += SW_SMALL[ws[i]]; i += 1; }
            else break;
            if (ws[i] === 'na' && isSmall(ws[i + 1])) i += 1; else break;
        }
        return value;
    };

    while (i < ws.length) {
        const w = ws[i];
        if (w === 'na') { i += 1; continue; }
        if (w in SW_SCALES) {
            i += 1;
            const coefficient = isSmall(ws[i]) ? readSmall() : 1;
            total += SW_SCALES[w] * coefficient;
        } else if (isSmall(w)) {
            total += readSmall();
        } else {
            i += 1;
        }
    }
    return total;
}

/**
 * Replace spoken-number phrases in `text` with digits. English is always handled;
 * Swahili number words are only converted when locale is "sw" (so a name like "Mia" is safe).
 */
function normalizeNumbers(text, locale = 'en') {
    const tokens = String(text || '').split(/(\s+)/); // keep whitespace tokens
    const out = [];
    const swahili = String(locale).toLowerCase().startsWith('sw');

    const wordOf = (t) => t.toLowerCase().replace(/[^a-z-]/g, '');
    const isNum = (t) => {
        const w = wordOf(t);
        if (!w) return false;
        if (w.includes('-')) return w.split('-').every((p) => isEnNumberWord(p));
        return isEnNumberWord(w) || (swahili && (w in SW_SMALL || w in SW_SCALES));
    };

    let i = 0;
    while (i < tokens.length) {
        const t = tokens[i];
        if (/^\s+$/.test(t) || !isNum(t)) { out.push(t); i += 1; continue; }

        // Gather a run of number words (allowing "and" / "na" connectors between them)
        const words = [];
        let j = i;
        let lastNumIndex = i;
        while (j < tokens.length) {
            const tk = tokens[j];
            if (/^\s+$/.test(tk)) { j += 1; continue; }
            const w = wordOf(tk);
            if (isNum(tk)) {
                words.push(...w.split('-').filter(Boolean));
                lastNumIndex = j;
                j += 1;
            } else if ((w === 'and' || (swahili && w === 'na')) && j + 1 < tokens.length) {
                // only a connector if a number word follows
                let k = j + 1;
                while (k < tokens.length && /^\s+$/.test(tokens[k])) k += 1;
                if (k < tokens.length && isNum(tokens[k])) { words.push(w); j = k; } else break;
            } else break;
        }

        const swahiliRun = swahili && words.some((w) => w in SW_SMALL || w in SW_SCALES);
        const value = swahiliRun ? swahiliRunToNumber(words) : englishRunToNumber(words);
        // A lone "one" / "ten" inside ordinary sentences is still a number; keep it as digits
        out.push(String(value));
        i = lastNumIndex + 1;
    }
    return out.join('');
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
    jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
    nov: 11, november: 11, dec: 12, december: 12,
};

function isoFromParts(y, m, d) {
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return dt.toISOString().slice(0, 10);
}

function addDays(iso, days) {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

/** Understands ISO, 12/11/2026 (day first), "12 Nov 2026", "November 12", today/yesterday/leo/jana. Returns YYYY-MM-DD or null. */
function parseDate(input) {
    const s = String(input || '').trim().toLowerCase();
    if (!s) return null;
    const today = localToday();
    const year = Number(today.slice(0, 4));

    if (/\b(today|leo)\b/.test(s)) return today;
    if (/\b(yesterday|jana)\b/.test(s)) return addDays(today, -1);
    if (/\b(tomorrow|kesho)\b/.test(s)) return addDays(today, 1);

    let m = s.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
    if (m) return isoFromParts(+m[1], +m[2], +m[3]);

    m = s.match(/\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})\b/);
    if (m) {
        const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
        return isoFromParts(y, +m[2], +m[1]);
    }

    m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,9})\.?(?:,?\s+(\d{4}))?\b/);
    if (m && MONTHS[m[2]]) return isoFromParts(m[3] ? +m[3] : year, MONTHS[m[2]], +m[1]);

    m = s.match(/\b([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/);
    if (m && MONTHS[m[1]]) return isoFromParts(m[3] ? +m[3] : year, MONTHS[m[1]], +m[2]);

    return null;
}

// ---------------------------------------------------------------------------
// Value coercion (also used to validate whatever the AI scanner returns)
// ---------------------------------------------------------------------------

const FIELD_TYPES = ['text', 'number', 'date', 'tel', 'email', 'select', 'textarea', 'checkbox'];

function parseNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const s = String(value ?? '').toLowerCase().replace(/(ksh|kes|shillings?|sh)\.?/g, ' ').replace(/,/g, '');
    const m = s.match(/-?\d+(?:\.\d+)?\s*k?\b/);
    if (!m) return null;
    let n = parseFloat(m[0]);
    if (/k\s*$/.test(m[0])) n *= 1000;
    return Number.isFinite(n) ? n : null;
}

// "M-Pesa", "m pesa" and "mpesa" should all be the same choice
const squash = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function matchOption(value, options = []) {
    const v = squash(value);
    if (!v || !options.length) return null;
    const exact = options.find((o) => squash(o.value) === v || squash(o.label) === v);
    if (exact) return exact.value;
    // looser: the spoken/printed text contains the option label (or the other way round)
    const loose = options.find((o) => {
        const label = squash(o.label);
        const val = squash(o.value);
        return (label && (v.includes(label) || (v.length >= 3 && label.includes(v)))) || (val && val.length >= 3 && v.includes(val));
    });
    return loose ? loose.value : null;
}

const clip = (s, n) => String(s).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function coerceValue(value, field) {
    if (value === null || value === undefined || value === '') return undefined;
    switch (field.type) {
        case 'number': {
            const n = parseNumber(value);
            return n !== null && n >= 0 && n < 1e10 ? n : undefined;
        }
        case 'date': return parseDate(value) || undefined;
        case 'select': {
            const opt = matchOption(value, field.options);
            return opt === null ? undefined : opt;
        }
        case 'checkbox': return typeof value === 'boolean' ? value : /^(yes|true|1|ndiyo)$/i.test(String(value));
        case 'tel': {
            const t = String(value).replace(/[^\d+]/g, '').slice(0, 15);
            return t.length >= 7 ? t : undefined;
        }
        case 'email': {
            const e = clip(value, 120);
            return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : undefined;
        }
        case 'textarea': { const t = clip(value, 1000); return t || undefined; }
        default: { const t = clip(value, 300); return t || undefined; }
    }
}

/** Keep only known fields, coerce each to its type, drop anything that does not validate. */
function coerceValues(raw, fields) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const f of fields) {
        if (!(f.name in raw)) continue;
        const v = coerceValue(raw[f.name], f);
        if (v !== undefined) out[f.name] = v;
    }
    return out;
}

/** Validate/clean a field descriptor list sent by the client. Throws on nonsense. */
function cleanFields(list) {
    if (!Array.isArray(list) || list.length === 0) throw new Error('No form fields were provided');
    if (list.length > 40) throw new Error('Too many fields');
    return list.map((f) => {
        const name = String(f && f.name || '');
        if (!/^[A-Za-z0-9_]{1,40}$/.test(name)) throw new Error('Invalid field name');
        const type = FIELD_TYPES.includes(f.type) ? f.type : 'text';
        const field = { name, label: clip(f.label || name, 80), type };
        if (type === 'select') {
            field.options = (Array.isArray(f.options) ? f.options : []).slice(0, 40)
                .map((o) => ({ value: String(o.value ?? ''), label: clip(o.label ?? o.value ?? '', 60) }))
                .filter((o) => o.value !== '' || o.label !== '');
        }
        return field;
    });
}

// ---------------------------------------------------------------------------
// Spoken / typed entry -> values (no AI)
// ---------------------------------------------------------------------------

const ALIASES = {
    amount: ['amount', 'total'], total_cost: ['total cost', 'total', 'cost'], unit_cost: ['unit cost', 'price each'],
    unit_price: ['unit price', 'price each'], selling_price: ['selling price', 'price'], cost_price: ['cost price', 'buying price'],
    quantity: ['quantity', 'qty'], phone: ['phone', 'telephone'], notes: ['notes', 'note', 'remarks'],
    description: ['description', 'details'], supplier: ['supplier'], counterparty: ['paid to', 'counterparty'],
    buyer_name: ['buyer'], category: ['category'],
};
const FILLER_EDGE = /^(?:\s|:|=|-|,|\.|is|of|equals|at|was|ni|ya)+|(?:\s|:|=|,|\.|and|na)+$/gi;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const labelPhrase = (label) => String(label).toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[*:]/g, ' ').replace(/\s+/g, ' ').trim();

function fieldPhrases(f) {
    const set = new Set();
    const label = labelPhrase(f.label);
    if (label) set.add(label);
    set.add(f.name.replace(/_/g, ' ').toLowerCase());
    (ALIASES[f.name] || []).forEach((a) => set.add(a));
    return [...set].filter((p) => p.length >= 3);
}

const MAIN_AMOUNT = /(amount|total|price|cost|value|paid|revenue|wage)/i;

function parseSpoken(text, fields, { locale = 'en' } = {}) {
    const clean = normalizeNumbers(String(text || '').replace(/\s+/g, ' ').trim(), locale);
    const lower = clean.toLowerCase();
    const values = {};
    if (!clean) return values;

    // 1. "label value label value" style: find where each field is named in the text
    const hits = [];
    for (const f of fields) {
        if (f.type === 'checkbox') continue;
        for (const phrase of fieldPhrases(f)) {
            const re = new RegExp(`\\b${escapeRe(phrase)}\\b`, 'g');
            let m;
            while ((m = re.exec(lower))) hits.push({ field: f, start: m.index, end: m.index + phrase.length, len: phrase.length });
        }
    }
    // earliest first; on a tie the longer phrase wins; drop overlaps
    hits.sort((a, b) => a.start - b.start || b.len - a.len);
    const anchors = [];
    for (const h of hits) {
        const last = anchors[anchors.length - 1];
        if (last && h.start < last.end) continue;
        if (anchors.some((a) => a.field.name === h.field.name)) continue;
        anchors.push(h);
    }

    anchors.forEach((a, i) => {
        const stop = anchors[i + 1] ? anchors[i + 1].start : clean.length;
        const segment = clean.slice(a.end, stop).replace(FILLER_EDGE, '');
        const v = coerceValue(segment, a.field);
        if (v !== undefined) values[a.field.name] = v;
    });
    if (Object.keys(values).length > 0) return values;

    // 2. Plain sentence: pick out dates, choices, numbers, then use the rest as text
    let rest = clean;
    const dateField = fields.find((f) => f.type === 'date');
    if (dateField) {
        const d = parseDate(rest);
        if (d) {
            values[dateField.name] = d;
            rest = rest.replace(/\b(today|yesterday|tomorrow|leo|jana|kesho)\b/gi, ' ');
        }
    }
    for (const f of fields.filter((x) => x.type === 'select')) {
        const opt = (f.options || []).find((o) => o.label && new RegExp(`\\b${escapeRe(String(o.label).toLowerCase())}\\b`).test(lower));
        if (opt) values[f.name] = opt.value;
    }

    const numberFields = fields.filter((f) => f.type === 'number' && !(f.name in values));
    const ordered = [...numberFields.filter((f) => MAIN_AMOUNT.test(f.name) || MAIN_AMOUNT.test(f.label)), ...numberFields.filter((f) => !(MAIN_AMOUNT.test(f.name) || MAIN_AMOUNT.test(f.label)))];
    const nums = (rest.replace(/,/g, '').match(/\d+(?:\.\d+)?\s*k?\b/gi) || []).map((n) => parseNumber(n)).filter((n) => n !== null);
    // With several numbers, the biggest is most likely the money amount; others fill quantity-like fields in order
    if (nums.length && ordered.length) {
        const amountField = ordered[0];
        if (nums.length === 1) values[amountField.name] = nums[0];
        else {
            const max = Math.max(...nums);
            values[amountField.name] = max;
            const others = nums.filter((n, idx) => idx !== nums.indexOf(max));
            ordered.slice(1).forEach((f, idx) => { if (others[idx] !== undefined) values[f.name] = others[idx]; });
        }
    }

    const textField = fields.find((f) => (f.type === 'text' || f.type === 'textarea') && /^(description|notes?|details|name|item)$/i.test(f.name))
        || fields.find((f) => f.type === 'textarea')
        || fields.find((f) => f.type === 'text');
    if (textField && !(textField.name in values)) {
        const words = rest.replace(/\d+(?:\.\d+)?\s*k?\b/gi, ' ').replace(/\b(ksh|kes|shillings?)\b/gi, ' ').replace(/\s+/g, ' ').replace(FILLER_EDGE, '');
        const v = coerceValue(words, textField);
        if (v !== undefined) values[textField.name] = v;
    }
    return values;
}

module.exports = {
    normalizeNumbers, parseDate, parseNumber, parseSpoken, coerceValue, coerceValues, cleanFields, matchOption, localToday, FIELD_TYPES,
};
