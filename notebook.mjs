const firstVersionKey = 'active';

const database = new Promise((resolve) => {
  try {
    const request = indexedDB.open('print-note', 2);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      const notebooks = db.createObjectStore('notebooks', { keyPath: 'id' });
      if (event.oldVersion !== 1) return;

      const drafts = request.transaction.objectStore('drafts');
      const old = drafts.get(firstVersionKey);
      old.onsuccess = () => {
        const value = old.result;
        if (!value?.source) return;
        notebooks.add({ ...value, id: crypto.randomUUID(),
          title: worksheetTitle(value.source.name), unit: '未分類',
          date: today(), reflection: '', updated: Date.now() });
        drafts.delete(firstVersionKey);
      };
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = request.onblocked = () => resolve(null);
  } catch { resolve(null); }
});

async function run(mode, action) {
  const db = await database;
  if (!db) throw new Error('Notebook storage unavailable');
  return new Promise((resolve, reject) => {
    const tx = db.transaction('notebooks', mode);
    const request = action(tx.objectStore('notebooks'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

export function listWorksheets() {
  return run('readonly', (sheets) => sheets.getAll());
}

export function saveWorksheet(sheet) {
  return run('readwrite', (sheets) => sheets.put(sheet));
}

export function worksheetTitle(filename) {
  return filename.replace(/\.pdf$/i, '');
}

export function today() {
  const date = new Date();
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}
