/**
 * Combined outreach timetable PDF for one city (built live from shifts; nothing is stored).
 *
 * Layout follows the paper outreach rota the office already uses:
 *   - one landscape page per Mon–Sun week
 *   - header rows: "WEEK n" + dates ("2nd Nov"), then "Days" + weekday names
 *   - one row per (time slot, client); the row label and filled cells take the client's colour
 *   - each cell reads "<client initials>/<staff first names>", e.g. "AR/Seun"; an unfilled
 *     visit shows "AR/" so gaps stand out
 */
const PDFDocument = require('pdfkit');

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// Client colours, taken from the paper template first, then extras for bigger caseloads.
// `text` is the ink colour that stays readable on that fill.
const CLIENT_COLOURS = [
  { fill: '#00FFFF', text: '#000000' }, // cyan
  { fill: '#FFFF00', text: '#000000' }, // yellow
  { fill: '#33FF33', text: '#000000' }, // green
  { fill: '#C65911', text: '#000000' }, // brown
  { fill: '#D9D9D9', text: '#000000' }, // grey
  { fill: '#4472C4', text: '#FFFFFF' }, // dark blue
  { fill: '#00B0F0', text: '#000000' }, // light blue
  { fill: '#FF3399', text: '#000000' }, // pink
  { fill: '#E6A8DC', text: '#000000' }, // lilac
  { fill: '#92D050', text: '#000000' }, // light green
  { fill: '#FFC000', text: '#000000' }, // orange
  { fill: '#F4B084', text: '#000000' }, // peach
  { fill: '#9BC2E6', text: '#000000' }, // pale blue
  { fill: '#7030A0', text: '#FFFFFF' }, // purple
  { fill: '#FFD966', text: '#000000' }, // pale gold
  { fill: '#A9D08E', text: '#000000' }, // sage
  { fill: '#FF6666', text: '#000000' }, // coral
  { fill: '#808080', text: '#FFFFFF' }, // dark grey
  { fill: '#C6E0B4', text: '#000000' }, // mint
  { fill: '#B4A7D6', text: '#000000' } // lavender
];

// Shifts with no service user share one uncoloured row group and carry no initials.
const NO_CLIENT = { id: 'none', name: '', label: '', colour: { fill: '#F2F2F2', text: '#000000' } };

function idStr(v) {
  if (v == null) return '';
  if (typeof v === 'object' && v._id != null && v._id !== v) return String(v._id);
  return String(v);
}

function parseYmd(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function toYmd(date) {
  return date.toISOString().slice(0, 10);
}

/** Monday (UTC) on or before the given YYYY-MM-DD. */
function mondayOf(ymd) {
  const d = parseYmd(ymd);
  if (!d) return null;
  const offset = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - offset);
  return toYmd(d);
}

function addDaysYmd(ymd, n) {
  const d = parseYmd(ymd);
  d.setUTCDate(d.getUTCDate() + n);
  return toYmd(d);
}

function ordinal(n) {
  const j = n % 10;
  const k = n % 100;
  if (j === 1 && k !== 11) return `${n}st`;
  if (j === 2 && k !== 12) return `${n}nd`;
  if (j === 3 && k !== 13) return `${n}rd`;
  return `${n}th`;
}

function dayHeader(ymd) {
  const d = parseYmd(ymd);
  return `${ordinal(d.getUTCDate())} ${MONTHS_SHORT[d.getUTCMonth()]}`;
}

function timeMinutes(t) {
  const m = String(t || '').match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

/** "08:00" -> "8.00" */
function dotTime(t) {
  const m = String(t || '').match(/(\d{1,2}):(\d{2})/);
  return m ? `${Number(m[1])}.${m[2]}` : String(t || '');
}

/**
 * Initials of a service user's name: "Aaron Francis" -> "AF". Bracketed parts and any words of
 * the city ("Aaron Francis (Derby)", "Aaron Francis Nottingham") are left out.
 */
function initialsOf(name, city = '') {
  const cityWords = new Set(String(city).toLowerCase().split(/\s+/).filter(Boolean));
  const cleaned = String(name || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  let words = cleaned.trim().split(/[\s\-–—,/]+/).filter(Boolean);
  const kept = words.filter((w) => !cityWords.has(w.replace(/[^A-Za-z]/g, '').toLowerCase()));
  if (kept.length) words = kept;
  const letters = words.map((w) => w.replace(/[^A-Za-z]/g, '').charAt(0).toUpperCase()).join('');
  return letters || '?';
}

function firstName(name) {
  const s = String(name || '').trim();
  return s ? s.split(/\s+/)[0] : '';
}

const HOME_NAME_NOISE = new Set(['outreach', 'community', 'service', 'services', 'home', 'house']);

/**
 * The client part of a per-client outreach home's name, without "Outreach" and the city:
 * "Outreach Nottingham AG" -> "AG", "Derby Outreach - Aaron Francis" -> "Aaron Francis".
 */
function clientNameFromHome(homeName, city = '') {
  const cityWords = new Set(String(city).toLowerCase().split(/\s+/).filter(Boolean));
  const cleaned = String(homeName || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  return cleaned
    .split(/[\s\-–—,/:]+/)
    .filter(Boolean)
    .filter((w) => {
      const k = w.replace(/[^A-Za-z]/g, '').toLowerCase();
      return k && !cityWords.has(k) && !HOME_NAME_NOISE.has(k);
    })
    .join(' ');
}

/** Initials for a client name; a name that is already initials ("AG") is kept as it is. */
function clientInitials(name, city) {
  const s = String(name || '').trim();
  if (/^[A-Z]{1,4}$/.test(s)) return s;
  return initialsOf(s, city);
}

/**
 * Who a visit is for, in order:
 *   1. the shift's service user (1-to-1 shifts)
 *   2. the home's only active service user (`homeClients`: home id -> name)
 *   3. the home's name minus "Outreach" and the city (one home per client)
 * Returns null when none of these gives a name.
 */
function clientOf(shift, city, homeClients = new Map()) {
  const su = shift.service_user_id;
  if (su && typeof su === 'object' && su.name) {
    return { id: `su:${idStr(su)}`, name: su.name, initials: clientInitials(su.name, city) };
  }
  const homeId = idStr(shift.home_id);
  const homeSu = homeClients.get(homeId);
  if (homeSu) {
    return { id: `home:${homeId}`, name: homeSu, initials: clientInitials(homeSu, city) };
  }
  const homeName = shift.home_id && typeof shift.home_id === 'object' ? shift.home_id.name : '';
  const fromHome = clientNameFromHome(homeName, city);
  if (fromHome) {
    return { id: `home:${homeId}`, name: fromHome, initials: clientInitials(fromHome, city) };
  }
  return null;
}

/** Staff on a shift, in the order they were assigned; drafts and declines are left off. */
function staffNames(shift) {
  return (shift.assigned_staff || [])
    .filter((a) => a && a.is_draft !== true && a.status !== 'declined')
    .map((a) => firstName(a.user_id && typeof a.user_id === 'object' ? a.user_id.name : ''))
    .filter(Boolean);
}

/**
 * Give every client a unique label and a stable colour. Clients are ordered by name so the same
 * caseload gets the same colours from week to week. Two clients with the same initials get a
 * number suffix ("AR", "AR2").
 */
function buildClientLegend(clients) {
  const sorted = [...clients].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const seen = new Map();
  const legend = new Map();
  sorted.forEach((c, i) => {
    const count = (seen.get(c.initials) || 0) + 1;
    seen.set(c.initials, count);
    legend.set(c.id, {
      ...c,
      label: count > 1 ? `${c.initials}${count}` : c.initials,
      colour: CLIENT_COLOURS[i % CLIENT_COLOURS.length]
    });
  });
  return legend;
}

/**
 * Turn the shifts into week grids. `shifts` must have home_id, service_user_id and
 * assigned_staff.user_id populated with names.
 */
function buildOutreachWeeks(shifts, { startDate, weeks, city = '', homeClients }) {
  const clients = new Map();
  for (const s of shifts) {
    const c = clientOf(s, city, homeClients);
    if (c && !clients.has(c.id)) clients.set(c.id, c);
  }
  const legend = buildClientLegend(clients.values());

  const out = [];
  for (let w = 0; w < weeks; w++) {
    const weekStart = addDaysYmd(startDate, w * 7);
    const days = Array.from({ length: 7 }, (_, i) => addDaysYmd(weekStart, i));
    const daySet = new Set(days);
    const rowMap = new Map();

    for (const s of shifts) {
      if (!daySet.has(s.date)) continue;
      const found = clientOf(s, city, homeClients);
      const client = found ? legend.get(found.id) : NO_CLIENT;
      const key = `${s.start_time}|${s.end_time}|${client.id}`;
      let row = rowMap.get(key);
      if (!row) {
        row = {
          start: s.start_time,
          end: s.end_time,
          label: `${dotTime(s.start_time)}-${dotTime(s.end_time)}`,
          client,
          cells: new Map()
        };
        rowMap.set(key, row);
      }
      const names = row.cells.get(s.date) || [];
      for (const n of staffNames(s)) if (!names.includes(n)) names.push(n);
      row.cells.set(s.date, names);
    }

    const rows = [...rowMap.values()].sort(
      (a, b) =>
        timeMinutes(a.start) - timeMinutes(b.start) ||
        timeMinutes(a.end) - timeMinutes(b.end) ||
        a.client.label.localeCompare(b.client.label)
    );
    out.push({ weekNumber: w + 1, weekStart, days, rows });
  }
  return { weeks: out, legend: [...legend.values()] };
}

function cellText(row, date) {
  const names = row.cells.get(date);
  if (!names) return null;
  const staff = names.join(' & ');
  if (!row.client.label) return staff || 'Unfilled';
  return `${row.client.label}/${staff}`;
}

function drawCell(doc, { x, y, w, h, fill, text, ink = '#000000', bold = true, size = 8, align = 'left' }) {
  if (fill) doc.rect(x, y, w, h).fill(fill);
  doc.lineWidth(0.5).strokeColor('#000000').rect(x, y, w, h).stroke();
  if (!text) return;
  doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(ink);
  const pad = 3;
  const textH = doc.heightOfString(text, { width: w - pad * 2, lineBreak: false });
  doc.text(text, x + pad, y + Math.max(1, (h - textH) / 2), {
    width: w - pad * 2,
    height: h,
    align,
    lineBreak: false,
    ellipsis: true
  });
}

/**
 * @param {object} opts
 * @param {string} opts.city       City name for the title
 * @param {string} opts.startDate  Monday, YYYY-MM-DD
 * @param {number} opts.weeks      Number of weeks (one page each, more if a week overflows)
 * @param {Array}  opts.shifts     Populated outreach shifts
 * @param {Array}  opts.homes      Outreach homes included (for the footer)
 * @param {Map}    opts.homeClients Home id -> name of its only active service user
 */
function createOutreachTimetablePdf({ city, startDate, weeks, shifts, homes = [], homeClients }) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 20 });
  const { weeks: grids, legend } = buildOutreachWeeks(shifts, { startDate, weeks, city, homeClients });

  const margin = 20;
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const innerW = pageW - margin * 2;
  const timeColW = 82;
  const dayColW = (innerW - timeColW) / 7;
  const headerRowH = 16;
  const titleH = 22;
  const footerH = 30;
  const minRowH = 13;
  const maxRowH = 20;

  const homeNames = homes.map((h) => h.name).join(', ');
  const legendText = legend
    .filter((c) => c.name !== c.label)
    .map((c) => `${c.label} = ${c.name}`)
    .join('   ');

  const drawFooter = () => {
    doc.font('Helvetica').fontSize(6.5).fillColor('#444444');
    const lines = [];
    if (legendText) lines.push(`Clients: ${legendText}`);
    if (homeNames) lines.push(`Outreach homes: ${homeNames}`);
    lines.push(`Generated ${toYmd(new Date())}. Live from the rota; not saved.`);
    doc.text(lines.join('\n'), margin, pageH - margin - footerH + 4, {
      width: innerW,
      height: footerH,
      ellipsis: true
    });
  };

  grids.forEach((week, wi) => {
    const rowsPerPage = Math.max(
      1,
      Math.floor((pageH - margin * 2 - titleH - headerRowH * 2 - footerH) / minRowH)
    );
    const chunks = [];
    for (let i = 0; i < Math.max(week.rows.length, 1); i += rowsPerPage) {
      chunks.push(week.rows.slice(i, i + rowsPerPage));
    }

    chunks.forEach((rows, ci) => {
      if (wi > 0 || ci > 0) doc.addPage();
      let y = margin;

      const weekEnd = addDaysYmd(week.weekStart, 6);
      const part = chunks.length > 1 ? ` (part ${ci + 1} of ${chunks.length})` : '';
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#000000')
        .text(`${city} Outreach Timetable`, margin, y, { continued: true })
        .font('Helvetica').fontSize(10).fillColor('#444444')
        .text(`   ${dayHeader(week.weekStart)} – ${dayHeader(weekEnd)} ${weekEnd.slice(0, 4)}${part}`);
      y += titleH;

      const space = pageH - margin - footerH - y - headerRowH * 2;
      const rowH = Math.max(minRowH, Math.min(maxRowH, Math.floor(space / Math.max(rows.length, 1))));

      // Header row 1: WEEK n | dates
      drawCell(doc, { x: margin, y, w: timeColW, h: headerRowH, fill: '#A6A6A6', text: `WEEK ${week.weekNumber}`, ink: '#FF0000' });
      week.days.forEach((d, i) => {
        drawCell(doc, { x: margin + timeColW + i * dayColW, y, w: dayColW, h: headerRowH, fill: '#FFFFFF', text: dayHeader(d) });
      });
      y += headerRowH;
      // Header row 2: Days | weekday names
      drawCell(doc, { x: margin, y, w: timeColW, h: headerRowH, fill: '#FFFFFF', text: 'Days' });
      WEEKDAYS.forEach((name, i) => {
        drawCell(doc, { x: margin + timeColW + i * dayColW, y, w: dayColW, h: headerRowH, fill: '#FFFFFF', text: name });
      });
      y += headerRowH;

      if (!rows.length) {
        doc.font('Helvetica').fontSize(10).fillColor('#444444')
          .text('No outreach visits on the rota this week.', margin, y + 10, { width: innerW, align: 'center' });
      }

      for (const row of rows) {
        const { fill, text: ink } = row.client.colour;
        drawCell(doc, { x: margin, y, w: timeColW, h: rowH, fill, ink, text: row.label, align: 'center' });
        week.days.forEach((d, i) => {
          const text = cellText(row, d);
          drawCell(doc, {
            x: margin + timeColW + i * dayColW,
            y,
            w: dayColW,
            h: rowH,
            fill: text ? fill : '#FFFFFF',
            ink,
            text
          });
        });
        y += rowH;
      }

      drawFooter();
    });
  });

  return doc;
}

module.exports = {
  createOutreachTimetablePdf,
  buildOutreachWeeks,
  mondayOf,
  addDaysYmd,
  initialsOf,
  clientNameFromHome
};
