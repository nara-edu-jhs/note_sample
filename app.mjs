import * as pdfjs from './vendor/pdf.min.mjs';
import { PDFDocument, degrees } from './vendor/pdf-lib.mjs';
import { listWorksheets, saveWorksheet, today, worksheetTitle } from './notebook.mjs';

const $ = (id) => document.getElementById(id);
const vendor = new URL('./vendor/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = vendor + 'pdf.worker.min.mjs';

let doc, sheet, notes = {}, undo = {}, current = 1, mode = 'browse';
let sheets = [], pendingSource;
let viewport, stroke, textPosition, busy = false, pendingDraft = Promise.resolve();
const ink = $('ink');
const workspace = $('workspace');
const paper = $('paper');
const minZoom = .6, maxZoom = 4;
let zoom = 1;
const say = (message) => { $('status').textContent = message; };

const formatDate = (date) => date.replaceAll('-', '/');
const notebookOrder = (a, b) => a.created - b.created || a.id.localeCompare(b.id);
const orderedSheets = () => [...sheets].sort(notebookOrder);

function renderList() {
  const query = $('search').value.trim().toLocaleLowerCase();
  const cards = $('cards');
  cards.replaceChildren();
  for (const [index, entry] of orderedSheets().entries()) {
    if (![entry.title, entry.reflection].some((value) => value.toLocaleLowerCase().includes(query))) continue;
    const row = document.createElement('li');
    row.value = index + 1;
    const card = document.createElement('button');
    card.className = 'sheet-card';
    const number = document.createElement('span');
    number.className = 'sheet-number';
    number.textContent = index + 1;
    number.setAttribute('aria-hidden', 'true');
    const title = document.createElement('strong');
    title.textContent = entry.title;
    const date = document.createElement('span');
    date.className = 'sheet-date';
    date.textContent = formatDate(entry.date);
    card.append(number, title, date);
    if (entry.reflection) {
      const reflection = document.createElement('p');
      reflection.textContent = entry.reflection;
      card.append(reflection);
    }
    card.onclick = () => openSheet(entry);
    row.append(card);
    cards.append(row);
  }
  if (sheets.length && !cards.children.length) {
    const message = document.createElement('li');
    message.className = 'no-results';
    message.textContent = '条件に合うプリントがありません。';
    cards.append(message);
  }
  $('empty').hidden = sheets.length > 0;
  $('sampleMore').hidden = !sheets.length;
  updateButtons();
}
function renderIndex() {
  const list = $('indexEntries');
  const hadFocus = list.contains(document.activeElement);
  let active;
  list.replaceChildren();
  for (const [index, entry] of orderedSheets().entries()) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    const number = document.createElement('strong');
    const title = document.createElement('span');
    number.textContent = index + 1;
    title.textContent = entry.title;
    button.title = entry.title;
    button.setAttribute('aria-label', (index + 1) + '．' + entry.title);
    button.append(number, title);
    if (entry.id === sheet.id) {
      button.setAttribute('aria-current', 'true');
      const headingNumber = $('sheetNumber');
      headingNumber.textContent = index + 1;
      headingNumber.setAttribute('aria-label', 'プリント ' + (index + 1));
      active = button;
    }
    button.onclick = () => {
      if (!busy && entry.id !== sheet.id) openSheet(entry, false, 'first');
    };
    row.append(button);
    list.append(row);
  }
  if (hadFocus) active?.focus({ preventScroll: true });
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function showSheetInfo() {
  $('filename').textContent = sheet.title;
  $('sheetMeta').textContent = formatDate(sheet.date);
}
function adjacentSheet(direction) {
  if (!sheet) return undefined;
  const sequence = orderedSheets();
  const index = sequence.findIndex((entry) => entry.id === sheet.id);
  return sequence[index + direction];
}
function storeDraft() {
  sheet = { ...sheet, notes, current, updated: Date.now() };
  const snapshot = structuredClone(sheet);
  const index = sheets.findIndex((entry) => entry.id === snapshot.id);
  if (index === -1) sheets.push(snapshot);
  else sheets[index] = snapshot;
  pendingDraft = pendingDraft.catch(() => {}).then(() => saveWorksheet(snapshot));
  pendingDraft.catch(() => say('端末に保存できません。編集内容を残すには提出用PDFを保存してください。'));
}
function updateButtons() {
  $('save').disabled = busy || !doc;
  $('open').disabled = $('addInEditor').disabled = $('sample').disabled = $('sampleMore').disabled = busy;
  $('back').disabled = $('info').disabled = busy;
  const firstPage = current <= 1;
  const lastPage = current >= (doc?.numPages ?? 0);
  $('prev').disabled = busy || !doc || (firstPage && !adjacentSheet(-1));
  $('next').disabled = busy || !doc || (lastPage && !adjacentSheet(1));
  $('prev').textContent = firstPage && adjacentSheet(-1) ? '前の用紙' : '前のページ';
  $('next').textContent = lastPage && adjacentSheet(1) ? '次の用紙' : '次のページ';
  $('undo').disabled = busy || !undo[current]?.length;
  $('notebookExport').disabled = busy || !sheets.length;
  $('page').textContent = doc ? current + ' / ' + doc.numPages + ' ページ' : '';
  $('zoomOut').disabled = busy || zoom <= minZoom;
  $('zoomIn').disabled = busy || zoom >= maxZoom;
  $('zoomFit').disabled = busy || zoom === 1;
}
function sizePaper() {
  paper.style.aspectRatio = viewport.width + ' / ' + viewport.height;
  paper.style.setProperty('--paper-width', zoom * 100 + '%');
  workspace.classList.toggle('zoomed', zoom > 1);
}

function paperAnchor(x, y) {
  const rect = paper.getBoundingClientRect();
  return { x: (x - rect.left) / rect.width, y: (y - rect.top) / rect.height };
}
function applyZoom(value, x, y, anchor = paperAnchor(x, y)) {
  zoom = Math.max(minZoom, Math.min(maxZoom, value));
  sizePaper();
  const rect = paper.getBoundingClientRect();
  workspace.scrollLeft = zoom > 1 ? workspace.scrollLeft + rect.left + anchor.x * rect.width - x : 0;
  workspace.scrollTop += rect.top + anchor.y * rect.height - y;
  $('zoomLevel').value = Math.round(zoom * 100) + '%';
  updateButtons();
}
for (const [id, step] of [['zoomOut', 1 / 1.25], ['zoomIn', 1.25], ['zoomFit', 0]]) {
  $(id).onclick = () => {
    const area = workspace.getBoundingClientRect();
    applyZoom(step ? zoom * step : 1, area.left + workspace.clientWidth / 2, area.top + workspace.clientHeight / 2);
  };
}

const strokeWidths = {
  pen: { thin: 1.1, normal: 2.2, thick: 4, bold: 7 },
  mark: { thin: 6, normal: 13, thick: 20, bold: 28 }
};
const strokeSettings = {
  pen: { width: 'normal', pattern: 'solid' },
  mark: { width: 'normal', pattern: 'solid' }
};
const strokePatterns = {
  solid: [],
  dash: [3, 2],
  dot: [.08, 2]
};

const inkColors = $('inkColors');
const inkColorButtons = [...inkColors.querySelectorAll('button')];
const penPalette = inkColorButtons.map((button) => [button.dataset.color, button.title]);
const markerPalette = [
  ['#ffcf32', '黄色'], ['#ff4fa3', 'ピンク'], ['#32cc70', '緑色'],
  ['#26b8f0', '水色'], ['#ff8028', 'オレンジ色'], ['#a16af6', '紫色']
];
let inkColor = penPalette[0][0];
let markerColor = markerPalette[0][0];

function showInkColors() {
  const marker = mode === 'mark';
  const palette = marker ? markerPalette : penPalette;
  const selected = marker ? markerColor : inkColor;
  inkColors.setAttribute('aria-label', marker ? '蛍光ペンの色' : 'ペンと文字の色');
  inkColorButtons.forEach((button, index) => {
    const [color, label] = palette[index];
    button.dataset.color = color;
    button.style.setProperty('--swatch', color);
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(color === selected));
  });
}
for (const button of inkColorButtons) {
  button.onclick = () => {
    if (mode === 'mark') markerColor = button.dataset.color;
    else inkColor = button.dataset.color;
    showStrokeSettings();
  };
}

const strokeGroups = [
  { setting: 'width', buttons: $('strokeWidth').querySelectorAll('button') },
  { setting: 'pattern', buttons: $('strokePattern').querySelectorAll('button') }
];

function showStrokeSettings() {
  const settings = strokeSettings[mode];
  showInkColors();
  $('strokeControls').hidden = !settings;
  if (!settings) return;
  $('strokeControls').style.setProperty('--stroke-preview', mode === 'mark' ? markerColor : inkColor);
  for (const { setting, buttons } of strokeGroups) {
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(button.dataset[setting] === settings[setting]));
    }
  }
}
for (const { setting, buttons } of strokeGroups) {
  for (const button of buttons) {
    button.onclick = () => {
      if (!strokeSettings[mode]) return;
      strokeSettings[mode][setting] = button.dataset[setting];
      showStrokeSettings();
    };
  }
}

function draw(canvas, entries, view) {
  const ctx = canvas.getContext('2d');
  ctx.setTransform(canvas.width / view.width, 0, 0, canvas.height / view.height, 0, 0);
  ctx.clearRect(0, 0, view.width, view.height);
  for (const entry of entries) {
    ctx.fillStyle = ctx.strokeStyle = entry.color;
    if (entry.kind === 'text') {
      ctx.font = '15px system-ui, sans-serif';
      ctx.textBaseline = 'top';
      entry.text.split('\n').forEach((line, i) => ctx.fillText(line, entry.x, entry.y + 19 * i));
      continue;
    }
    ctx.lineWidth = entry.width;
    const pattern = strokePatterns[entry.pattern] ?? strokePatterns.solid;
    ctx.setLineDash(pattern.map((part) => part * entry.width));
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.globalAlpha = entry.kind === 'mark' ? 0.34 : 1;
    ctx.beginPath();
    const [first, ...rest] = entry.points;
    ctx.moveTo(first.x, first.y);
    if (rest.length) {
      rest.forEach((p) => ctx.lineTo(p.x, p.y));
      ctx.stroke();
    } else {
      ctx.arc(first.x, first.y, entry.width / 2, 0, 2 * Math.PI);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}
function redraw() {
  if (!viewport) return;
  const entries = notes[current] ?? [];
  const visible = stroke?.kind === 'erase' ? entries.filter((entry) => !stroke.removed.has(entry)) :
    stroke ? [...entries, stroke] : entries;
  draw(ink, visible, viewport);
  updateButtons();
}
async function render() {
  const page = await doc.getPage(current);
  viewport = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 2200 / Math.max(viewport.width, viewport.height));
  const display = page.getViewport({ scale });
  for (const canvas of [$('pdf'), ink]) {
    canvas.width = Math.ceil(display.width);
    canvas.height = Math.ceil(display.height);
  }
  sizePaper();
  await page.render({ canvas: $('pdf'), viewport: display }).promise;
  redraw();
}
async function transact(task, message) {
  busy = true;
  updateButtons();
  try { await task(); }
  catch (error) {
    console.error(error);
    say(message);
  } finally {
    busy = false;
    updateButtons();
  }
}
function readPdf(file) {
  return file.arrayBuffer().then((buffer) => pdfjs.getDocument({
    data: new Uint8Array(buffer), cMapUrl: vendor + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: vendor + 'standard_fonts/', wasmUrl: vendor + 'wasm/', iccUrl: vendor + 'iccs/'
  }).promise);
}
async function openSheet(entry, isNew = false, edge) {
  if (busy) return;
  await transact(async () => {
    say('PDFを読み込んでいます…');
    const nextDoc = await readPdf(entry.source.file);
    const old = doc;
    doc = nextDoc;
    sheet = entry;
    notes = structuredClone(entry.notes);
    undo = {};
    stroke = null;
    current = edge === 'last' ? doc.numPages : edge === 'first' ? 1 : Math.min(entry.current, doc.numPages);
    showSheetInfo();
    $('start').hidden = true;
    $('editor').hidden = false;
    await render();
    $('workspace').scrollTo(0, 0);
    if (old) await old.destroy();
    say(isNew ? 'プリントを追加しました。ペンや文字で書き込めます。' : '前回の書き込みを表示しました。');
    if (isNew || edge) storeDraft();
    renderIndex();
  }, 'PDFを開けませんでした。通常のPDFを選び直してください。');
}
function showList() {
  $('editor').hidden = true;
  $('start').hidden = false;
  renderList();
  say('');
}
function openInfo(entry, adding) {
  $('infoTitle').textContent = adding ? '授業ノートにプリントを追加' : 'プリント情報・振り返り';
  $('sheetName').value = entry.title;
  $('sheetDate').value = entry.date;
  $('reflection').value = entry.reflection;
  $('infoDialog').returnValue = '';
  $('infoDialog').showModal();
}
function newSheet(source) {
  pendingSource = source;
  openInfo({
    title: worksheetTitle(source.name),
    date: today(), reflection: ''
  }, true);
}
$('info').onclick = () => openInfo(sheet, false);
$('infoDialog').addEventListener('close', () => {
  const source = pendingSource;
  pendingSource = null;
  if ($('infoDialog').returnValue !== 'commit') return;
  const data = {
    title: $('sheetName').value.trim() || '授業プリント',
    date: $('sheetDate').value, reflection: $('reflection').value.trim()
  };
  if (source) {
    openSheet({ ...data, source, id: crypto.randomUUID(), notes: {}, current: 1, created: Date.now(), updated: Date.now() }, true);
  } else {
    sheet = { ...sheet, ...data };
    showSheetInfo();
    storeDraft();
    renderIndex();
  }
});
$('back').onclick = showList;
$('search').oninput = renderList;
function point(event) {
  const box = ink.getBoundingClientRect();
  return {
    x: (event.clientX - box.left) * viewport.width / box.width,
    y: (event.clientY - box.top) * viewport.height / box.height
  };
}
function edit(entries) {
  (undo[current] ??= []).push(notes[current] ?? []);
  notes[current] = entries;
  redraw();
  storeDraft();
}
function touches(entry, p) {
  if (entry.kind === 'text') {
    const lines = entry.text.split('\n');
    const ctx = ink.getContext('2d');
    ctx.font = '15px system-ui, sans-serif';
    const width = Math.max(...lines.map((line) => ctx.measureText(line).width));
    return p.x >= entry.x - 6 && p.x <= entry.x + width + 6 &&
      p.y >= entry.y - 6 && p.y <= entry.y + lines.length * 19 + 6;
  }
  return entry.points.some((q, i) => {
    const r = entry.points[i - 1] ?? q;
    const dx = q.x - r.x, dy = q.y - r.y;
    const t = Math.min(1, Math.max(0, ((p.x - r.x) * dx + (p.y - r.y) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p.x - r.x - t * dx, p.y - r.y - t * dy) < entry.width / 2 + 8;
  });
}
function eraseAt(gesture, position) {
  const entry = (notes[current] ?? []).findLast((candidate) =>
    !gesture.removed.has(candidate) && touches(candidate, position));
  if (entry) gesture.removed.add(entry);
}

function extendErasure(gesture, next) {
  const previous = gesture.last;
  const dx = next.x - previous.x;
  const dy = next.y - previous.y;
  const steps = Math.ceil(Math.hypot(dx, dy) / 4);
  for (let step = 1; step <= steps; step++) {
    const fraction = step / steps;
    eraseAt(gesture, { x: previous.x + dx * fraction, y: previous.y + dy * fraction });
  }
  gesture.last = next;
}

function activateTool(event) {
  const p = point(event);
  if (mode === 'text') {
    textPosition = p;
    $('answer').value = '';
    $('textDialog').returnValue = '';
    $('textDialog').showModal();
    $('answer').focus();
  } else if (mode === 'erase') {
    stroke = { kind: 'erase', pointer: event.pointerId, last: p, removed: new Set() };
    eraseAt(stroke, p);
    redraw();
  } else {
    const settings = strokeSettings[mode];
    stroke = { kind: mode, color: mode === 'mark' ? markerColor : inkColor,
      width: strokeWidths[mode][settings.width], pattern: settings.pattern,
      points: [p], pointer: event.pointerId };
    redraw();
  }
}
function extendStroke(event) {
  if (stroke?.pointer !== event.pointerId) return;
  const position = point(event);
  if (stroke.kind === 'erase') extendErasure(stroke, position);
  else stroke.points.push(position);
  redraw();
}
function completeStroke(event) {
  if (stroke?.pointer !== event.pointerId) return;
  const finished = stroke;
  stroke = null;
  const entries = notes[current] ?? [];
  if (finished.kind !== 'erase') {
    edit([...entries, finished]);
    return;
  }
  extendErasure(finished, point(event));
  if (finished.removed.size) edit(entries.filter((entry) => !finished.removed.has(entry)));
  else redraw();
}
function cancelStroke(pointerId) {
  if (stroke?.pointer !== pointerId) return;
  stroke = null;
  redraw();
}
ink.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'touch' || busy || mode === 'browse' || stroke || event.button !== 0) return;
  ink.setPointerCapture(event.pointerId);
  activateTool(event);
});
ink.addEventListener('pointermove', (event) => {
  if (event.pointerType !== 'touch') extendStroke(event);
});
ink.addEventListener('pointerup', (event) => {
  if (event.pointerType !== 'touch') completeStroke(event);
});
ink.addEventListener('pointercancel', (event) => cancelStroke(event.pointerId));

const fingers = new Map();
let pinch, usedPinch = false;
function measurePinch() {
  const [a, b] = fingers.values();
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
}
workspace.addEventListener('pointerdown', (event) => {
  if (event.pointerType !== 'touch' || busy || !viewport) return;
  const finger = { x: event.clientX, y: event.clientY, tap: event.target === ink, mode };
  fingers.set(event.pointerId, finger);
  workspace.setPointerCapture(event.pointerId);
  if (fingers.size === 2) {
    usedPinch = true;
    if (fingers.has(stroke?.pointer)) cancelStroke(stroke.pointer);
    const reading = measurePinch();
    pinch = { zoom, distance: reading.distance, anchor: paperAnchor(reading.x, reading.y) };
  } else if (fingers.size === 1 && finger.tap && !stroke && (strokeSettings[mode] || mode === 'erase')) {
    activateTool(event);
  }
});
workspace.addEventListener('pointermove', (event) => {
  const finger = fingers.get(event.pointerId);
  if (!finger || busy) return;
  const dx = event.clientX - finger.x, dy = event.clientY - finger.y;
  finger.x = event.clientX;
  finger.y = event.clientY;
  if (fingers.size >= 2 && pinch) {
    const reading = measurePinch();
    applyZoom(pinch.zoom * reading.distance / pinch.distance, reading.x, reading.y, pinch.anchor);
  } else if (!usedPinch && finger.mode === 'browse') {
    workspace.scrollLeft -= dx;
    workspace.scrollTop -= dy;
  } else if (!usedPinch) {
    extendStroke(event);
  }
});
function endTouch(event) {
  const finger = fingers.get(event.pointerId);
  if (!finger) return;
  fingers.delete(event.pointerId);
  if (!busy && !usedPinch && event.type === 'pointerup') {
    if (finger.tap && mode === finger.mode && mode === 'text') activateTool(event);
    completeStroke(event);
  } else {
    cancelStroke(event.pointerId);
  }
  if (fingers.size < 2) pinch = null;
  if (!fingers.size) usedPinch = false;
  if (fingers.size === 2 && pinch) {
    const reading = measurePinch();
    pinch = { zoom, distance: reading.distance, anchor: paperAnchor(reading.x, reading.y) };
  }
}
workspace.addEventListener('pointerup', endTouch);
workspace.addEventListener('pointercancel', endTouch);
workspace.addEventListener('lostpointercapture', endTouch);

$('textDialog').addEventListener('close', () => {
  const text = $('answer').value.trim();
  if ($('textDialog').returnValue === 'add' && text) {
    edit([...(notes[current] ?? []), { kind: 'text', text, color: inkColor, ...textPosition }]);
  }
});
const toolButtons = $('modes').querySelectorAll('button');
for (const button of toolButtons) {
  button.onclick = () => {
    mode = mode === button.dataset.mode ? 'browse' : button.dataset.mode;
    ink.classList.toggle('browse', mode === 'browse');
    showStrokeSettings();
    for (const option of toolButtons) {
      option.setAttribute('aria-pressed', String(option.dataset.mode === mode));
    }
  };
}
$('open').onclick = $('addInEditor').onclick = () => $('file').click();
$('file').onchange = () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (file) newSheet({ file, name: file.name });
};
$('sample').onclick = $('sampleMore').onclick = async () => {
  try {
    const response = await fetch('./sample.pdf');
    if (!response.ok) throw new Error('Sample unavailable');
    newSheet({ file: await response.blob(), name: '理科・天気の観察.pdf' });
  } catch { say('サンプルを開けませんでした。手元のPDFをお試しください。'); }
};
for (const [id, delta] of [['prev', -1], ['next', 1]]) {
  $(id).onclick = () => {
    const next = current + delta;
    if (next < 1 || next > doc.numPages) {
      const neighbor = adjacentSheet(delta);
      if (neighbor) openSheet(neighbor, false, delta < 0 ? 'last' : 'first');
      return;
    }
    transact(async () => {
      current = next;
      await render();
      $('workspace').scrollTo(0, 0);
      storeDraft();
    }, 'ページを表示できませんでした。');
  };
}
$('undo').onclick = () => {
  notes[current] = undo[current].pop();
  redraw();
  storeDraft();
};
async function makePdf(entry, viewDoc) {
  const output = await PDFDocument.load(await entry.source.file.arrayBuffer());
  for (const [number, entries] of Object.entries(entry.notes)) {
    if (!entries.length) continue;
    const view = (await viewDoc.getPage(Number(number))).getViewport({ scale: 1 });
    const canvas = document.createElement('canvas');
    const scale = Math.min(2, 2400 / Math.max(view.width, view.height));
    canvas.width = Math.ceil(view.width * scale);
    canvas.height = Math.ceil(view.height * scale);
    draw(canvas, entries, view);
    const png = await output.embedPng(canvas.toDataURL('image/png'));
    const [x, y] = view.convertToPdfPoint(0, view.height);
    const [rightX, rightY] = view.convertToPdfPoint(view.width, view.height);
    const [topX, topY] = view.convertToPdfPoint(0, 0);
    const rotation = Math.atan2(rightY - y, rightX - x) * 180 / Math.PI;
    output.getPage(Number(number) - 1).drawImage(png, {
      x, y, width: Math.hypot(rightX - x, rightY - y), height: Math.hypot(topX - x, topY - y),
      rotate: degrees(rotation)
    });
  }
  return output;
}

function download(bytes, filename) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function appendReflection(output, entry) {
  if (!entry.reflection) return;
  const canvas = document.createElement('canvas');
  canvas.width = 1190;
  canvas.height = 1684;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#172d43';
  ctx.font = 'bold 46px system-ui, sans-serif';
  ctx.fillText('授業の振り返り', 96, 136);
  ctx.font = '28px system-ui, sans-serif';
  ctx.fillText(entry.title, 96, 202, 998);
  ctx.fillText(formatDate(entry.date), 96, 250, 998);
  const lines = entry.reflection.split('\n').flatMap((line) => {
    const chunks = [];
    let chunk = '';
    for (const char of line) {
      if (ctx.measureText(chunk + char).width > 998) {
        chunks.push(chunk);
        chunk = '';
      }
      chunk += char;
    }
    chunks.push(chunk);
    return chunks;
  });
  for (let start = 0; start < lines.length; start += 32) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 278, canvas.width, canvas.height - 278);
    ctx.fillStyle = '#172d43';
    lines.slice(start, start + 32).forEach((line, i) => ctx.fillText(line, 96, 330 + 39 * i));
    const image = await output.embedPng(canvas.toDataURL('image/png'));
    const page = output.addPage([595, 842]);
    page.drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
  }
}

$('save').onclick = () => transact(async () => {
  say('提出用PDFを作成しています…');
  const output = await makePdf(sheet, doc);
  download(await output.save(), sheet.title + '_提出用.pdf');
  say('提出用PDFを作成しました。必要に応じてClassroomの課題に添付してください。');
}, 'PDFを保存できませんでした。');

$('notebookExport').onclick = () => transact(async () => {
  const entries = orderedSheets();
  say('ノート全体のPDFを作成しています…');
  const output = await PDFDocument.create();
  for (const entry of entries) {
    const viewDoc = await readPdf(entry.source.file);
    try {
      const pages = await makePdf(entry, viewDoc);
      for (const page of await output.copyPages(pages, pages.getPageIndices())) output.addPage(page);
      await appendReflection(output, entry);
    } finally {
      await viewDoc.destroy();
    }
  }
  download(await output.save(), '授業ノート.pdf');
  say('ノート全体のPDFを作成しました。');
}, 'ノート全体をPDFにまとめられませんでした。プリントごとのPDF保存をお試しください。');

busy = true;
updateButtons();
try {
  sheets = (await listWorksheets()).map((entry) => ({ ...entry, created: entry.created ?? entry.updated }));
  say('');
} catch {
  say('このブラウザではノートを保存できません。保存したPDFを手元に残してください。');
} finally {
  busy = false;
  renderList();
}
