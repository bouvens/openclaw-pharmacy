#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SHEET_ID = process.env.PHARMACY_SHEET_ID;
const TAB = process.env.PHARMACY_TAB || 'Аптечка';
const CREDS = process.env.GDOCS_CREDS_DIR || '/etc/gdocs';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets/';
const COLUMNS = [
  { field: 'name', title: 'Название', width: 190 },
  { field: 'ingredient', title: 'Действующее вещество', width: 210 },
  { field: 'dose', title: 'Дозировка', width: 190 },
  { field: 'purpose', title: 'Назначение', width: 380 },
  { field: 'expiry', title: 'Срок годности', width: 115, date: true },
  { field: 'qty', title: 'Количество', width: 180 },
  { field: 'added', title: 'Добавлено', width: 100, date: true, muted: true },
  { field: 'id', title: 'ID', width: 70, muted: true },
];
const FIELDS = COLUMNS.map((c) => c.field);
const EDITABLE = ['name', 'ingredient', 'dose', 'purpose', 'expiry', 'qty'];
const col = (field) => String.fromCharCode(65 + FIELDS.indexOf(field));
const LAST_COL = col('id');
const STATUS_COL = String.fromCharCode(66 + FIELDS.indexOf('id'));
const EXPIRING_DAYS = 30;
const STATUS = { out: 'нет в наличии', expired: 'просрочено', expiring: 'истекает', ok: 'в наличии' };
const LEGACY_DELETED_TITLE = 'Удалено';

function fail(msg) { console.log('ERR ' + msg); process.exit(1); }

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) fail(`unexpected argument "${argv[i]}"`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { o[argv[i].slice(2)] = ''; continue; }
    o[argv[i].slice(2)] = next;
    i++;
  }
  return o;
}

const NETWORK_ATTEMPTS = 3;

async function request(url, init) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (attempt >= NETWORK_ATTEMPTS) fail(`network: ${e.cause?.code || e.message}`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

let accessToken;
const token = async () => (accessToken ??= await refreshToken());

async function refreshToken() {
  const { client_id, client_secret, token_uri } = JSON.parse(fs.readFileSync(path.join(CREDS, 'client_secret.json'), 'utf8')).installed;
  const { refresh_token } = JSON.parse(fs.readFileSync(path.join(CREDS, 'token.json'), 'utf8'));
  const r = await request(token_uri, { method: 'POST', body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: 'refresh_token' }) });
  const j = await r.json();
  if (!r.ok) fail(`token refresh failed: ${j.error} ${j.error_description || ''}`);
  return j.access_token;
}

async function api(suffix, { method = 'GET', body } = {}) {
  if (!SHEET_ID) fail('PHARMACY_SHEET_ID is not set');
  const r = await request(SHEETS + SHEET_ID + suffix, {
    method,
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok) fail(`${r.status} ${j.error?.message || JSON.stringify(j).slice(0, 200)}`);
  return j;
}

const range = (a1) => encodeURIComponent(`'${TAB}'!${a1}`);

const newId = (taken) => {
  let id;
  do id = crypto.randomBytes(3).toString('hex'); while (taken.has(id));
  taken.add(id);
  return id;
};

async function readRows() {
  const j = await api(`/values/${range(`A2:${LAST_COL}`)}`);
  const rows = (j.values || []).map((v, i) => {
    const r = { row: i + 2, ...Object.fromEntries(FIELDS.map((f, k) => [f, String(v[k] ?? '').trim()])) };
    if (r.expiry) r.expiry = normDate(r.expiry) ?? r.expiry;
    return r;
  }).filter((r) => r.name);
  const taken = new Set(rows.map((r) => r.id).filter(Boolean));
  const withoutId = rows.filter((r) => !r.id);
  for (const r of withoutId) r.id = newId(taken);
  if (withoutId.length) {
    await api('/values:batchUpdate', { method: 'POST', body: {
      valueInputOption: 'RAW',
      data: withoutId.map((r) => ({ range: `'${TAB}'!${LAST_COL}${r.row}`, values: [[r.id]] })),
    } });
  }
  return rows;
}

const toCells = (rec) => FIELDS.map((f) => rec[f] ?? '');

const eom = (y, mo) => `${y}-${String(mo).padStart(2, '0')}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;

function normDate(s) {
  s = String(s).trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) return s;
  if ((m = s.match(/^(\d{4})-(\d{2})$/))) return eom(+m[1], +m[2]);
  if ((m = s.match(/^(\d{2})[./ ](\d{2})[./ ](\d{4})$/))) return `${m[3]}-${m[2]}-${m[1]}`;
  if ((m = s.match(/^(\d{2})[./ ](\d{4})$/))) return eom(+m[2], +m[1]);
  if ((m = s.match(/^(\d{2})[./ ](\d{2})[./ ](\d{2})$/)) || (m = s.match(/^(\d{2})(\d{2})(\d{2})$/))) return `20${m[3]}-${m[2]}-${m[1]}`;
  if ((m = s.match(/^(\d{2})[./ ](\d{2})$/))) return eom(2000 + +m[2], +m[1]);
  return null;
}

const dateArg = (s) => normDate(s) ?? fail(`unrecognized date "${s}"`);
const today = () => new Date().toISOString().slice(0, 10);
const daysUntil = (iso) => Math.floor((Date.parse(iso) - Date.parse(today())) / 86400000);

function status(r) {
  if (!r.qty || /^0(\D|$)/.test(r.qty)) return STATUS.out;
  if (!r.expiry) return STATUS.ok;
  const d = daysUntil(r.expiry);
  if (d < 0) return STATUS.expired;
  return d < EXPIRING_DAYS ? STATUS.expiring : STATUS.ok;
}

const norm = (s) => s.toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
const ingredients = (s) => norm(s).split(/\s*(?:\+|,|;|\/)\s*/).filter(Boolean);
const doseTokens = (s) => new Set([...norm(s).replace(/(\d),(\d)/g, '$1.$2')
  .matchAll(/(\d+(?:\.\d+)?)\s*(мкг|мг|г|мл|ме|ед|%)(?:\s*\/\s*(\d*\s*(?:мл|г|доза|таб)))?/g)]
  .map((m) => `${+m[1]}${m[2]}${m[3] ? '/' + m[3].replace(/\s/g, '') : ''}`));

const words = (s) => s.split(/[^a-zа-я0-9]+/i).filter(Boolean);
const componentMatches = (have, want) => words(want).every((w) => words(have).some((h) => h.startsWith(w)));

function matchesIngredient(r, query) {
  const have = ingredients(r.ingredient);
  return ingredients(query).every((q) => have.some((h) => componentMatches(h, q)));
}

function sameDose(r, query) {
  const want = doseTokens(query);
  if (want.size === 0) return null;
  const have = new Set([...doseTokens(r.dose), ...doseTokens(r.ingredient)]);
  return [...want].every((t) => have.has(t));
}

function check(a, allowed) {
  for (const k of Object.keys(a)) if (!allowed.includes(k)) fail(`unknown flag --${k}; allowed: ${allowed.map((x) => '--' + x).join(' ')}`);
}

function fields(a) {
  const out = {};
  for (const f of EDITABLE) if (a[f] != null) out[f] = f === 'expiry' ? dateArg(a[f]) : a[f];
  return out;
}

async function byId(id) {
  const r = (await readRows()).find((x) => x.id === id);
  if (!r) fail(`id ${id} not found`);
  return r;
}

async function tabSheetId() {
  const meta = await api('?fields=sheets.properties');
  const sheet = meta.sheets.find((s) => s.properties.title === TAB);
  if (!sheet) fail(`no tab "${TAB}" in the spreadsheet; create or rename one`);
  return sheet.properties.sheetId;
}

const deleteRows = (sheetId, rows) => [...rows].sort((x, y) => y - x)
  .map((row) => ({ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row } } }));

async function dropLegacyDeletedColumn(sheetId) {
  const [header = [], ...data] = (await api(`/values/${range('A1:Z')}`)).values || [];
  const c = header.indexOf(LEGACY_DELETED_TITLE);
  if (c < 0) return;
  const marked = data.flatMap((v, i) => (String(v[c] ?? '').trim() ? [i + 2] : []));
  const requests = [
    ...deleteRows(sheetId, marked),
    { deleteDimension: { range: { sheetId, dimension: 'COLUMNS', startIndex: c, endIndex: c + 1 } } },
  ];
  await api(':batchUpdate', { method: 'POST', body: { requests } });
  console.log(`OK dropped column "${LEGACY_DELETED_TITLE}" and ${marked.length} rows marked in it`);
}

async function write(r) {
  await api(`/values/${range(`A${r.row}:${LAST_COL}${r.row}`)}?valueInputOption=RAW`, { method: 'PUT', body: { values: [toCells(r)] } });
  console.log('OK id=' + r.id);
}

function statusFormula(locale) {
  const [e, q, n] = [col('expiry'), col('qty'), col('name')];
  const date = `IF(ISNUMBER(${e}2:${e}), ${e}2:${e}, IFERROR(DATEVALUE(${e}2:${e})))`;
  const formula = `={"Статус"; ARRAYFORMULA(IF(${n}2:${n} = "", ,
    IF((${q}2:${q} = "") + REGEXMATCH(${q}2:${q} & "", "^0(\\D|$)"), "${STATUS.out}",
    IF(${e}2:${e} = "", "${STATUS.ok}",
    IF(${date} < TODAY(), "${STATUS.expired}",
    IF(${date} < TODAY() + ${EXPIRING_DAYS}, "${STATUS.expiring}", "${STATUS.ok}"))))))}`.replace(/\n\s*/g, ' ');
  const decimalComma = new Intl.NumberFormat(locale.replace('_', '-')).format(1.5).includes(',');
  return decimalComma ? formula.replace(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/g, ';') : formula;
}

function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { red: (n >> 16) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255 };
}

const STATUS_STYLE = [
  [STATUS.expired, { backgroundColor: rgb('#f8d7d4'), textFormat: { foregroundColor: rgb('#8c1d18') } }],
  [STATUS.expiring, { backgroundColor: rgb('#fdefc8'), textFormat: { foregroundColor: rgb('#7a5300') } }],
  [STATUS.out, { textFormat: { foregroundColor: rgb('#9aa0a6') } }],
];

async function init() {
  await dropLegacyDeletedColumn(await tabSheetId());
  const meta = await api('?fields=properties.locale,sheets(properties,conditionalFormats,bandedRanges)');
  const sheet = meta.sheets.find((s) => s.properties.title === TAB);
  if (!sheet) fail(`no tab "${TAB}" in the spreadsheet; create or rename one`);
  const sheetId = sheet.properties.sheetId;
  const width = COLUMNS.length + 1;
  const whole = { sheetId, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: width };
  const body = { sheetId, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: width };
  const column = (i) => ({ sheetId, startRowIndex: 1, startColumnIndex: i, endColumnIndex: i + 1 });
  const requests = [
    ...(sheet.conditionalFormats || []).map(() => ({ deleteConditionalFormatRule: { sheetId, index: 0 } })),
    ...(sheet.bandedRanges || []).map((b) => ({ deleteBanding: { bandedRangeId: b.bandedRangeId } })),
    ...(sheet.properties.gridProperties.columnCount > width
      ? [{ deleteDimension: { range: { sheetId, dimension: 'COLUMNS', startIndex: width, endIndex: sheet.properties.gridProperties.columnCount } } }]
      : []),
    { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1, frozenColumnCount: 1 } }, fields: 'gridProperties.frozenRowCount,gridProperties.frozenColumnCount' } },
    { repeatCell: { range: whole, cell: { userEnteredFormat: { verticalAlignment: 'TOP', wrapStrategy: 'WRAP', textFormat: { fontFamily: 'Roboto', fontSize: 10 } } }, fields: 'userEnteredFormat(verticalAlignment,wrapStrategy,textFormat)' } },
    { repeatCell: {
      range: { ...whole, endRowIndex: 1 },
      cell: { userEnteredFormat: { backgroundColor: rgb('#1f5f5b'), verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP', textFormat: { bold: true, fontFamily: 'Roboto', fontSize: 10, foregroundColor: rgb('#ffffff') } } },
      fields: 'userEnteredFormat(backgroundColor,verticalAlignment,wrapStrategy,textFormat)',
    } },
    { updateDimensionProperties: { range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 }, properties: { pixelSize: 40 }, fields: 'pixelSize' } },
    ...COLUMNS.map((c, i) => ({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: c.width }, fields: 'pixelSize' } })),
    { updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: COLUMNS.length, endIndex: width }, properties: { pixelSize: 120 }, fields: 'pixelSize' } },
    ...COLUMNS.flatMap((c, i) => [
      ...(c.date ? [{ repeatCell: { range: column(i), cell: { userEnteredFormat: { numberFormat: { type: 'DATE', pattern: 'yyyy-mm-dd' }, horizontalAlignment: 'CENTER' } }, fields: 'userEnteredFormat(numberFormat,horizontalAlignment)' } }] : []),
      ...(c.muted ? [{ repeatCell: { range: column(i), cell: { userEnteredFormat: { textFormat: { fontSize: 9, foregroundColor: rgb('#80868b') } } }, fields: 'userEnteredFormat.textFormat' } }] : []),
    ]),
    { repeatCell: { range: column(0), cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: 'userEnteredFormat.textFormat.bold' } },
    { repeatCell: { range: column(COLUMNS.length), cell: { userEnteredFormat: { horizontalAlignment: 'CENTER' } }, fields: 'userEnteredFormat.horizontalAlignment' } },
    { addBanding: { bandedRange: { range: whole, rowProperties: { headerColor: rgb('#1f5f5b'), firstBandColor: rgb('#ffffff'), secondBandColor: rgb('#f3f7f6') } } } },
    ...STATUS_STYLE.map(([value, format], index) => ({
      addConditionalFormatRule: { index, rule: { ranges: [body], booleanRule: { condition: { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: `=$${STATUS_COL}2="${value}"` }] }, format } } },
    })),
    { setBasicFilter: { filter: { range: whole } } },
  ];
  await api(':batchUpdate', { method: 'POST', body: { requests } });
  await api(`/values/${range(`A1:${STATUS_COL}1`)}?valueInputOption=USER_ENTERED`, { method: 'PUT', body: { values: [[...COLUMNS.map((c) => c.title), statusFormula(meta.properties.locale)]] } });
  console.log('OK init');
}

const commands = {
  init,
  async url(a) {
    check(a, []);
    if (!SHEET_ID) fail('PHARMACY_SHEET_ID is not set');
    console.log(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`);
  },
  async add(a) {
    check(a, EDITABLE);
    const rec = fields(a);
    if (!rec.name) fail('add: --name required');
    const rows = await readRows();
    const hit = rec.expiry && rows.find((r) => norm(r.name) === norm(rec.name) && r.expiry === rec.expiry);
    if (hit) fail(`duplicate: "${rec.name}" срок ${rec.expiry} уже есть (id=${hit.id} qty="${hit.qty}") — update для +1, или это дубль`);
    const id = newId(new Set(rows.map((r) => r.id)));
    const full = { qty: '1 упаковка', ...rec, id, added: today() };
    await api(`/values/${range('A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: 'POST', body: { values: [toCells(full)] } });
    console.log('OK id=' + id);
  },
  async update(a) {
    check(a, ['id', ...EDITABLE]);
    if (!a.id) fail('update: --id required');
    const changes = fields(a);
    if (Object.keys(changes).length === 0) fail('update: nothing to change');
    await write({ ...(await byId(a.id)), ...changes });
  },
  async delete(a) {
    check(a, ['id']);
    if (!a.id) fail('delete: --id required');
    const r = await byId(a.id);
    await api(':batchUpdate', { method: 'POST', body: { requests: deleteRows(await tabSheetId(), [r.row]) } });
    console.log('OK id=' + r.id);
  },
  async find(a) {
    check(a, ['name', 'text', 'ingredient', 'dose', 'before', 'in-stock', 'all']);
    if (a.dose && !a.ingredient) fail('find: --dose works only with --ingredient');
    if (!a.name && !a.text && !a.ingredient && !a.before && !('all' in a)) fail('find: --name, --text, --ingredient, --before or --all required');
    const before = a.before && dateArg(a.before);
    const inStock = 'in-stock' in a;
    const rows = (await readRows()).filter((r) => (!a.name || norm(r.name).includes(norm(a.name)))
      && (!a.text || [r.name, r.ingredient, r.purpose].some((v) => norm(v).includes(norm(a.text))))
      && (!a.ingredient || matchesIngredient(r, a.ingredient))
      && (!before || (r.expiry && r.expiry < before))
      && (!inStock || [STATUS.ok, STATUS.expiring].includes(status(r))));
    rows.sort((x, y) => (x.expiry || '9999').localeCompare(y.expiry || '9999'));
    for (const r of rows) {
      const out = { ...Object.fromEntries(FIELDS.filter((f) => f !== 'added').map((f) => [f, r[f]])), status: status(r) };
      if (a.dose) out.same_dose = sameDose(r, a.dose);
      console.log(JSON.stringify(out));
    }
  },
};

const [cmd, ...rest] = process.argv.slice(2);
if (!commands[cmd]) fail(`unknown command "${cmd}". Use: ${Object.keys(commands).join(' | ')}`);
commands[cmd](parseArgs(rest)).catch((e) => fail(e.message));
