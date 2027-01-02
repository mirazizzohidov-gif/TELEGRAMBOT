// Mix Sanash: xodim sahifasi. Hamma narsa avval telefon xotirasiga (IndexedDB) yoziladi, internet bo'lsa serverga ketadi.
(() => {
  const URL0 = '/api/sanash';
  const $ = (id) => document.getElementById(id);
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const fmt = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const id = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');

  // ---- telefon xotirasi ----
  let dbp = null;
  const openDb = () => (dbp ||= new Promise((ok, bad) => {
    const q = indexedDB.open('sanash', 1);
    q.onupgradeneeded = () => { q.result.createObjectStore('kv'); q.result.createObjectStore('ops', { keyPath: 'id' }); };
    q.onsuccess = () => ok(q.result);
    q.onerror = () => { dbp = null; bad(q.error); };
  }));
  const tx = async (store, mode, fn) => {
    const d = await openDb();
    return new Promise((ok, bad) => {
      const t = d.transaction(store, mode, { durability: mode === 'readwrite' ? 'strict' : 'default' });
      const q = fn(t.objectStore(store));
      t.oncomplete = () => ok(q?.result);
      t.onerror = t.onabort = () => bad(t.error || new Error('xotira'));
    });
  };
  const kget = (k) => tx('kv', 'readonly', (s) => s.get(k));
  const kset = (k, v) => tx('kv', 'readwrite', (s) => s.put(v, k));

  // ---- holat ----
  let token = null, user = null, sess = null, cat = null, shelf = 0, shelves = {}, prog = null, others = null, ops = new Map();
  let online = navigator.onLine, view = '', prod = null, foreign = null;
  let byPid = new Map(), byCode = new Map();
  const strip = (c) => String(c).trim().replace(/^0+(?=\d)/, '');
  function index() {
    byPid = new Map(); byCode = new Map();
    for (const x of cat?.rows || []) {
      byPid.set(x[0], x);
      if (x[1]) byCode.set(strip(x[1]), x);
    }
    for (const x of cat?.rows || []) for (const b of x[6] || []) if (!byCode.has(strip(b))) byCode.set(strip(b), x);
  }
  const imgUrl = (x) => `${URL0}?img=${x[0]}&h=${x[5]}`;
  const mine = () => [...ops.values()].filter((o) => o.uid === user?.id && o.sess === sess?.id);
  const live = () => mine().filter((o) => !o.del && o.t !== 's').sort((a, b) => b.at - a.at);
  const pending = () => [...ops.values()].filter((o) => o.uid === user?.id && !o.ok);

  // ---- ovoz ----
  let ac = null;
  function beep(good) {
    try {
      ac ||= new AudioContext();
      if (ac.state === 'suspended') ac.resume();
      const play = (f, at, len) => {
        const o = ac.createOscillator(), g = ac.createGain();
        o.frequency.value = f; o.type = 'square'; g.gain.value = 0.12;
        o.connect(g).connect(ac.destination); o.start(ac.currentTime + at); o.stop(ac.currentTime + at + len);
      };
      if (good) play(1800, 0, 0.09); else { play(320, 0, 0.16); play(240, 0.2, 0.25); }
    } catch {}
    try { navigator.vibrate?.(good ? 60 : [120, 60, 120]); } catch {}
  }
  let toastT = 0;
  function toast(t, ms = 1600) { $('toast').textContent = t; $('toast').hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { $('toast').hidden = true; }, ms); }
  let askDone = null;
  const ask = (text) => new Promise((ok) => { $('a-text').textContent = text; $('ask').hidden = false; askDone = (v) => { $('ask').hidden = true; askDone = null; ok(v); }; $('a-no').focus(); });
  $('a-yes').onclick = () => askDone?.(true);
  $('a-no').onclick = () => askDone?.(false);

  // ---- ko'rinish ----
  function show(v) {
    view = v;
    for (const x of ['login', 'wait', 'shelves', 'scan']) $('v-' + x).hidden = x !== v;
    $('top').hidden = $('net').hidden = v === 'login'; if (v === 'login') $('prog').hidden = true;
    if (v !== 'scan') camOff(); else if (coarse) camOn();
    head();
  }
  function route() {
    if (!token) return show('login');
    const wait = (t, x) => { $('w-title').textContent = t; $('w-text').textContent = x; show('wait'); };
    if (!sess || sess.state === 'arxiv') return wait('Sanash hali boshlanmagan', "Rahbaringiz boshlagach, shu yerda o'zi ochiladi.");
    if (sess.state === 'prep') return wait('Sanash tayyorlanyapti', "Mahsulotlar ro'yxati yig'ilyapti, 1–3 daqiqa kuting.");
    if (cat?.sid !== sess.id) return wait('Mahsulotlar yuklanyapti…', online ? "Bir marta yuklab olinadi, keyin internetsiz ham ishlaydi." : "Birinchi marta internet kerak. Internetga ulaning.");
    if (sess.state === 'closed') return wait('Sanash yakunlangan', pending().length ? `Yana ${pending().length} ta yozuv yuborilyapti, ilovani yopmang.` : 'Hamma sonlaringiz yuborilgan. Rahmat!');
    if (sess.shelves && !shelf) { drawShelves(); return show('shelves'); }
    show('scan'); drawLast();
  }
  function head() {
    if (!user) return;
    $('t-title').textContent = view === 'scan' && shelf ? `${shelf}-javon` : sess?.name || 'Mix Sanash';
    $('t-sub').textContent = user.name + (view === 'scan' && shelf ? ' · almashtirish ›' : '');
    $('t-mine').hidden = !(cat && cat.sid === sess?.id);
    $('b-done').hidden = !sess?.shelves;
    // butun sanash bo'yicha, hamma xodimlar birga (oxirgi aloqadagi holat)
    const pr = prog?.sid === sess?.id && ['shelves', 'scan'].includes(view) ? prog : null;
    $('prog').hidden = !pr;
    if (pr) {
      $('g-done').textContent = fmt(pr.done); $('g-left').textContent = fmt(pr.left);
      $('g-bar').style.width = `${pr.done + pr.left ? (pr.done / (pr.done + pr.left)) * 100 : 0}%`;
    }
    const n = pending().length;
    $('net').className = 'net' + (online ? '' : ' off');
    $('net').textContent = (online ? (n ? `Yuborilyapti: ${n} ta` : 'Hammasi yuborilgan') : `Internet yo'q. Sanayvering, ${n} ta yozuv telefonda saqlangan`) + (imgLeft > 0 ? ` · rasmlar yuklanyapti: ${imgLeft} ta qoldi` : '');
  }
  $('t-title').parentElement.onclick = () => { if (view === 'scan' && shelf) setShelf(0); };

  function shelfState() {
    const s = { ...shelves };
    for (const o of mine()) if (o.t === 's' && (!s[o.shelf] || s[o.shelf].at <= o.at || !o.ok)) s[o.shelf] = { uid: user.id, name: user.name, done: o.done, at: o.at };
    return s;
  }
  function drawShelves() {
    const st = shelfState();
    $('s-list').innerHTML = Array.from({ length: sess.shelves }, (_, i) => { const s = st[i + 1]; return `<button type="button" data-n="${i + 1}" class="${s ? (s.done ? 'done' : 'busy') : ''}"><b>${i + 1}</b><small>${s ? (s.done ? '✓ ' : '') + esc(s.name) : 'bo\'sh'}</small></button>`; }).join('');
  }
  $('s-list').onclick = async (e) => {
    const n = Number(e.target.closest('[data-n]')?.dataset.n);
    if (!n) return;
    const s = shelfState()[n];
    if (s?.done && !(await ask(`${n}-javonni ${s.name} sanab bo'lgan. Yana sanasangiz, sonlar ustiga qo'shiladi. Baribir ochaymi?`))) return;
    if (s && !s.done && s.uid !== user.id && !(await ask(`${n}-javonni hozir ${s.name} sanayapti. Birga sanaysizmi?`))) return;
    if (!s) await addOp({ t: 's', shelf: n, done: false });
    setShelf(n);
  };
  function setShelf(n) { shelf = n; kset('shelf', n); route(); }
  $('b-done').onclick = async () => {
    const n = live().filter((o) => o.shelf === shelf).length;
    if (!(await ask(`${shelf}-javon tugadimi? Siz bu javonda ${n} ta yozuv qildingiz.`))) return;
    await addOp({ t: 's', shelf, done: true });
    toast(`${shelf}-javon tugadi ✓`); setShelf(0);
  };

  // hamma joyda, hamma xodim sanagan sonlarning jami BITO'dagi son bilan solishtiriladi
  const otherOps = () => (others?.sid === sess?.id ? Object.values(others?.ops || {}) : []);
  const totals = (but) => { const m = new Map(); for (const o of live()) if (o.t === 'n' && o.id !== but) m.set(o.pid, (m.get(o.pid) || 0) + o.qty); for (const o of otherOps()) m.set(o.pid, (m.get(o.pid) || 0) + o.qty); return m; };
  const diffOf = (n, stock) => { const d = n - stock; return d ? { cls: d < 0 ? 'less' : 'more', text: `${fmt(Math.abs(d))} ta ${d < 0 ? 'kam' : 'ortiq'}` } : { cls: 'same', text: "to'g'ri" }; };
  const itemHtml = (sums) => (o) => {
    const x = o.t === 'n' ? byPid.get(o.pid) : null;
    const sum = sums.get(o.pid) || 0, d = x && diffOf(sum, x[4]);
    const pic = x?.[5] ? `<img src="${imgUrl(x)}" alt="" loading="lazy">` : `<span class="no">${o.t === 'f' ? '❔' : '📦'}</span>`;
    return `<button type="button" class="item" data-op="${o.id}">${pic}<div class="n"><div>${esc(o.t === 'f' ? "BITO'da yo'q: " + (o.note || o.code || 'nomsiz') : x?.[2] || '?')}</div><div class="mut">${[o.t === 'n' ? 'SKU ' + esc(x?.[1]) : '', o.shelf ? `<span style="white-space:nowrap">${o.shelf}-javon</span>` : '', o.ok ? '' : 'yuborilmagan'].filter(Boolean).join(' · ')}</div>${x ? `<div class="pr">${x[3] ? `${fmt(x[3])} so'm` : "narxi yo'q"}</div>` : ''}</div><div class="r"><small>Sanaldi</small><div class="q">${fmt(o.qty)} ta</div>${d ? `${sum !== o.qty ? `<small>jami ${fmt(sum)} ta</small>` : ''}<small>BITO'da ${fmt(x[4])} ta</small><b class="${d.cls}">${d.text}</b>` : ''}</div></button>`;
  };
  function drawLast() {
    const all = live().filter((o) => !shelf || o.shelf === shelf), l = all.slice(0, 6);
    $('last-t').hidden = !l.length; $('last-t').textContent = `${shelf ? 'Bu javonda' : 'Jami'} sanadingiz: ${all.length} ta yozuv, ${fmt(all.reduce((a, o) => a + o.qty, 0))} dona`;
    $('last').innerHTML = l.map(itemHtml(totals())).join('');
  }
  function drawMine() { const l = live(); $('m-title').textContent = `Sonlarim: ${l.length} ta`; $('m-list').innerHTML = l.slice(0, 400).map(itemHtml(totals())).join('') || '<div class="mut">Hali sanamagansiz.</div>'; }
  $('t-mine').onclick = () => { drawMine(); $('v-mine').hidden = false; };
  $('m-no').onclick = () => { $('v-mine').hidden = true; };
  const editClick = (e) => {
    const o = ops.get(e.target.closest('[data-op]')?.dataset.op);
    if (!o) return;
    if (o.t === 'n') openProd(byPid.get(o.pid) || [o.pid, '', "O'chirilgan mahsulot", 0, 0, '', []], o);
    else openForeign(o.code, o);
  };
  $('last').onclick = $('m-list').onclick = editClick;

  // ---- yozuvlar ----
  async function putOp(o) {
    try { await tx('ops', 'readwrite', (s) => s.put(o)); } catch (e) { beep(false); toast(`Saqlanmadi: ${e.message}. Telefonda joy bormi?`, 5000); throw e; }
    ops.set(o.id, o);
    head(); syncSoon();
  }
  const addOp = (o) => putOp({ id: id(), v: 1, sess: sess.id, uid: user.id, at: Date.now(), ok: 0, ...o });
  const editOp = (o, p) => putOp({ ...o, ...p, v: o.v + 1, ok: 0 });

  // ---- mahsulot oynasi ----
  let qty = '', edit = null, before = '', noteText = '';
  const paused = () => !$('v-prod').hidden || !$('v-foreign').hidden || !$('v-mine').hidden || !$('ask').hidden;
  // rasm birinchi marta serverda tayyorlanadi: kutayotgani yozilib turadi, ochilmasa bir marta qayta so'raladi
  function drawPic(x, again = false) {
    const box = $('p-img');
    box.classList.remove('big');
    box.innerHTML = x[5] ? '<span>Rasm yuklanyapti…</span>' : "<span>Bu mahsulotning BITO'da rasmi yo'q</span>";
    if (!x[5]) return;
    const im = new Image();
    im.alt = '';
    im.onload = () => { if (prod === x) box.replaceChildren(im); };
    im.onerror = () => {
      if (prod !== x) return;
      if (!again && online) { setTimeout(() => { if (prod === x) drawPic(x, true); }, 1500); return; }
      box.innerHTML = `<span>${online ? 'Rasm ochilmadi' : "Rasm hali yuklanmagan, internet yo'q"}</span>`;
    };
    im.src = imgUrl(x) + (again ? '&r=1' : '');
  }
  $('p-img').onclick = () => { if ($('p-img').querySelector('img')) $('p-img').classList.toggle('big'); };
  function openProd(x, op = null) {
    if (sess?.state !== 'open') return;
    prod = x; edit = op; qty = ''; before = '';
    drawPic(x);
    $('p-name').textContent = x[2]; $('p-sku').textContent = `SKU ${x[1]}`;
    $('p-stock').textContent = `${fmt(x[4])} ta`; $('p-price').textContent = x[3] ? `${fmt(x[3])} so'm` : "yo'q";
    const old = live().filter((o) => o.pid === x[0] && o.id !== op?.id), oth = otherOps().filter((o) => o.pid === x[0]);
    const place = (o) => `${fmt(o.qty)} ta${o.shelf ? ` (${o.shelf}-javon)` : ''}`;
    const was = [old.length ? `siz ${old.map(place).join(', ')}` : '', ...oth.map((o) => `${o.name} ${place(o)}`)].filter(Boolean).join(', ');
    const twice = !op && old.some((o) => o.shelf === shelf);
    const note = op ? `Avval ${op.qty} yozgansiz. Yangi sonini yozing${op.shelf ? ` (${op.shelf}-javon)` : ''}. O'chirish uchun «O'chirish» ni bosing.${was ? ` Boshqa joyda: ${was}.` : ''}` : was ? `Avval sanalgan: ${was}. ${twice ? (shelf ? "Shu javonda yozib bo'lgansiz! Faqat yangi topilganini yozing, bo'lmasa «Bekor»" : "Faqat yangi topilganini yozing, qayta skanerlagan bo'lsangiz «Bekor»") : 'Endi faqat shu yerdagisini yozing'}.` : '';
    noteText = note; $('p-note').hidden = !note;
    $('p-no').textContent = op ? "O'chirish" : 'Bekor';
    drawQty(); $('found').innerHTML = ''; $('q').value = ''; $('under').hidden = false;
    document.activeElement?.blur?.();
    $('v-prod').hidden = false;
  }
  function closeProd() { $('v-prod').hidden = true; prod = null; edit = null; drawLast(); if (!$('v-mine').hidden) drawMine(); }
  function drawQty() {
    $('p-qty').textContent = qty === '' ? 'Nechta bor?' : qty; $('p-qty').className = qty === '' ? 'empty' : '';
    const base = prod ? totals(edit?.id).get(prod[0]) || 0 : 0, sum = base + Number(qty);
    const d = qty !== '' && prod ? diffOf(sum, prod[4]) : null;
    $('p-note').textContent = noteText;
    if (d && base) { const b = document.createElement('b'); b.textContent = `Jami: ${fmt(base)} + ${fmt(qty)} = ${fmt(sum)} ta`; $('p-note').append(document.createElement('br'), b); }
    $('p-diff').textContent = d ? d.text : '—'; $('p-diff').className = d ? d.cls : '';
  }
  function digit(d) { if (d === '<') qty = qty.slice(0, -1); else if (qty.length < 5) qty = String(Number(qty + d)); drawQty(); }
  $('p-pad').innerHTML = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'x', '0', '<'].map((d) => `<button type="button" data-d="${d}"${d === 'x' ? ' aria-label="Tozalash"' : d === '<' ? " aria-label=\"Bitta o'chirish\"" : ''}>${d === 'x' ? 'C' : d === '<' ? '⌫' : d}</button>`).join('');
  $('p-pad').onclick = (e) => { const d = e.target.closest('[data-d]')?.dataset.d; if (d === 'x') { qty = ''; drawQty(); } else if (d) digit(d); };
  let saving = false;
  async function saveProd() {
    if (saving || !prod) return false;
    if (qty === '') { $('p-qty').classList.remove('shake'); void $('p-qty').offsetWidth; $('p-qty').classList.add('shake'); return false; }
    saving = true;
    try {
      const n = Number(qty);
      if (edit) await editOp(edit, { qty: n }); else await addOp({ t: 'n', pid: prod[0], qty: n, shelf });
      toast(`✓ ${n} ta saqlandi`); closeProd(); return true;
    } catch { return false; } finally { saving = false; }
  }
  $('p-ok').onclick = saveProd;
  $('p-no').onclick = async () => {
    if (!edit) return closeProd();
    const o = edit;
    if (!(await ask("Bu yozuvni o'chiraymi?"))) return;
    await editOp(o, { del: 1 }); toast("O'chirildi"); closeProd();
  };

  // ---- BITO'da yo'q tovar ----
  function openForeign(code, op = null) {
    if (sess?.state !== 'open') return;
    foreign = { code: code || '', photo: '', op };
    $('f-code').textContent = code ? `Kod: ${code}` : "Shtrix-kodi yo'q";
    $('f-note').value = op?.note || ''; $('f-qty').value = op ? op.qty : ''; $('f-err').textContent = '';
    $('f-photo').hidden = true; $('f-shot').textContent = '📷 Rasmga olish';
    $('f-video').hidden = $('f-shot').hidden = !stream || Boolean(op); if (stream && !op) { $('f-video').srcObject = stream; $('f-video').play().catch(() => {}); }
    $('f-no').textContent = op ? "O'chirish" : 'Bekor';
    $('v-foreign').hidden = false;
  }
  function closeForeign() { $('v-foreign').hidden = true; $('f-video').srcObject = null; foreign = null; drawLast(); if (!$('v-mine').hidden) drawMine(); }
  $('f-shot').onclick = () => {
    if (foreign.photo) { foreign.photo = ''; $('f-photo').hidden = true; $('f-video').hidden = false; $('f-shot').textContent = '📷 Rasmga olish'; return; }
    const v = $('f-video'), k = Math.min(1, 900 / Math.max(v.videoWidth, v.videoHeight, 1)), c = document.createElement('canvas');
    c.width = v.videoWidth * k; c.height = v.videoHeight * k;
    if (!c.width) return;
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    foreign.photo = c.toDataURL('image/jpeg', 0.72);
    $('f-photo').src = foreign.photo; $('f-photo').hidden = false; v.hidden = true; $('f-shot').textContent = 'Qayta olish';
  };
  $('f-ok').onclick = async () => {
    const n = $('f-qty').value.trim(), note = $('f-note').value.trim();
    if (!/^\d{1,5}$/.test(n)) { $('f-err').textContent = 'Sonini yozing'; return; }
    if (!foreign.op && !foreign.photo && !note && !foreign.code) { $('f-err').textContent = 'Rasmga oling yoki nima ekanini yozing'; return; }
    try {
      if (foreign.op) await editOp(foreign.op, { qty: Number(n), note });
      else await addOp({ t: 'f', code: foreign.code, note, qty: Number(n), shelf, photo: foreign.photo });
      toast('✓ Saqlandi'); closeForeign();
    } catch {}
  };
  $('f-no').onclick = async () => {
    const o = foreign.op;
    if (o) { if (!(await ask("Bu yozuvni o'chiraymi?"))) return; await editOp(o, { del: 1 }); }
    closeForeign();
  };
  $('b-foreign').onclick = () => openForeign('');

  // ---- qidirish ----
  $('q').oninput = () => {
    const w = $('q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    $('under').hidden = w.length > 0;
    if (!w.length) { $('found').innerHTML = ''; return; }
    const hit = [];
    for (const x of cat.rows) { const t = `${x[2]} ${x[1]}`.toLowerCase(); if (w.every((y) => t.includes(y))) hit.push(x); }
    hit.sort((a, b) => (b[1] === w[0]) - (a[1] === w[0]) || (b[4] > 0) - (a[4] > 0));
    $('found').innerHTML = hit.slice(0, 40).map((x) => `<button type="button" class="item" data-pid="${x[0]}">${x[5] ? `<img src="${imgUrl(x)}" alt="" loading="lazy">` : '<span class="no">📦</span>'}<div class="n"><div>${esc(x[2])}</div><div class="mut">SKU ${esc(x[1])}</div><div class="pr">${x[3] ? `${fmt(x[3])} so'm` : "narxi yo'q"}</div></div><div class="mut" style="text-align:right">BITO'da<br><b style="color:var(--ink);font-size:17px">${fmt(x[4])} ta</b></div></button>`).join('') || '<div class="mut">Topilmadi. Boshqa so\'z bilan qidiring yoki «BITO\'da yo\'q tovar» deb yozing.</div>';
  };
  $('q').onkeydown = (e) => { if (e.key !== 'Enter') return; e.preventDefault(); const x = byCode.get(strip($('q').value)); if (x) { beep(true); openProd(x); } };
  $('found').onclick = (e) => { const x = byPid.get(e.target.closest('[data-pid]')?.dataset.pid); if (x) openProd(x); };

  // ---- skaner natijasi ----
  function scanned(code) {
    const x = byCode.get(strip(code));
    if (x) { beep(true); openProd(x); } else { beep(false); openForeign(code); }
  }
  // USB skaner klaviatura kabi juda tez yozadi va Enter bosadi
  let buf = '', bufAt = 0, qtyBefore = '';
  document.addEventListener('keydown', async (e) => {
    if (view !== 'scan' || e.ctrlKey || e.altKey || e.metaKey || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
    const now = performance.now();
    if (e.key.length === 1) {
      if (now - bufAt > 60) { buf = ''; qtyBefore = qty; }
      buf += e.key; bufAt = now;
      if (prod && /\d/.test(e.key)) { digit(e.key); e.preventDefault(); }
    } else if (e.key === 'Enter') {
      const code = buf.length >= 4 && now - bufAt < 120 ? buf : ''; buf = '';
      if (code) {
        e.preventDefault();
        if (prod) { qty = qtyBefore; drawQty(); if (!(await saveProd())) { beep(false); toast('Avval sonini yozing, keyin keyingisini skanerlang', 3000); return; } }
        if (!paused()) scanned(code);
      } else if (prod) { e.preventDefault(); saveProd(); }
    } else if (prod && e.key === 'Backspace') { digit('<'); } else if (prod && e.key === 'Escape' && !edit) closeProd();
  });

  // ---- kamera ----
  // telefon: kamera o'zi yoqiladi; kompyuter: USB skaner kutiladi
  const coarse = /Android|iPhone|iPad/i.test(navigator.userAgent) || matchMedia('(pointer: coarse)').matches;
  document.body.classList.toggle('pc', !coarse);
  let stream = null, camWant = false, camBusy = false, zxOk = null, lastCode = '', lastAt = 0, seenCode = '', seenN = 0;
  const canvas = document.createElement('canvas');
  const cx = canvas.getContext('2d', { willReadFrequently: true });
  const OPT = { formats: ['Code128', 'EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code39', 'QRCode', 'DataMatrix'], tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 1 };
  const zx = () => (zxOk ||= fetch(`${URL0}?f=zxing.wasm`).then((r) => { if (!r.ok) throw new Error('skaner yuklanmadi'); return r.arrayBuffer(); }).then((b) => ZXingWASM.prepareZXingModule({ overrides: { wasmBinary: b }, fireImmediately: true })).catch((e) => { zxOk = null; throw e; }));
  async function camOn() {
    camWant = true;
    if (stream || camBusy) return;
    camBusy = true; $('c-say').hidden = false; $('c-start').hidden = true; $('c-text').textContent = 'Kamera yoqilyapti…';
    try {
      await zx();
      const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      if (!camWant) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s; $('video').srcObject = s; await $('video').play().catch(() => {});
      const t = s.getVideoTracks()[0], c = t.getCapabilities?.() || {};
      if (c.focusMode?.includes('continuous')) t.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      $('c-torch').hidden = !c.torch; $('c-torch').className = '';
      $('c-zoom').hidden = !(c.zoom?.max >= 2); $('c-zoom').className = '';
      t.onended = () => { camOff(); if (view === 'scan') camOn(); };
      $('c-say').hidden = true; $('cam').classList.remove('idle');
      loop(s);
    } catch (e) {
      $('c-text').textContent = e.name === 'NotAllowedError' ? 'Kameraga ruxsat berilmagan. Ruxsat bering yoki pastda nomi, SKU bo\'yicha qidiring.' : e.name === 'NotFoundError' ? 'Kamera topilmadi. USB skaner yoki qidiruv bilan sanang.' : `Kamera ochilmadi: ${e.message}`;
      $('c-start').hidden = false;
    } finally { camBusy = false; if (camWant && !stream && view !== 'scan') camWant = false; }
  }
  function camOff() { camWant = false; stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); }); stream = null; $('video').srcObject = null; $('cam').classList.add('idle'); $('c-zoom').hidden = $('c-torch').hidden = true; if (!coarse) { $('c-say').hidden = false; $('c-start').hidden = false; $('c-text').textContent = 'USB skaner bilan skanerlang yoki kamerani yoqing.'; } }
  $('c-start').onclick = camOn;
  const cons = (o) => stream?.getVideoTracks()[0].applyConstraints({ advanced: [o] }).catch(() => {});
  $('c-torch').onclick = (e) => cons({ torch: e.currentTarget.classList.toggle('on') });
  $('c-zoom').onclick = (e) => cons({ zoom: e.currentTarget.classList.toggle('on') ? 2 : 1 });
  async function loop(s) {
    const v = $('video');
    while (stream === s) {
      if (paused() || document.hidden || !v.videoWidth) { await sleep(120); continue; }
      const box = v.getBoundingClientRect(), k = Math.max(box.width / v.videoWidth, box.height / v.videoHeight);
      const w = Math.min(v.videoWidth, (box.width / k) * 0.9), h = Math.min(v.videoHeight, (box.height / k) * 0.8);
      canvas.width = Math.round(w); canvas.height = Math.round(h);
      cx.drawImage(v, (v.videoWidth - w) / 2, (v.videoHeight - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
      let code = '';
      try { code = (await ZXingWASM.readBarcodes(cx.getImageData(0, 0, canvas.width, canvas.height), OPT)).find((r) => r.isValid && r.text)?.text.trim() || ''; } catch {}
      const now = Date.now();
      if (code && !paused() && stream === s) {
        seenN = code === seenCode ? seenN + 1 : 1; seenCode = code;
        const again = code === lastCode && now - lastAt < 1500; // hozirgina sanalgan yorliq kadrda turibdi
        if (code === lastCode) lastAt = now;
        // notanish kod xato o'qilgan bo'lishi mumkin: ketma-ket 3 marta bir xil chiqsa qabul qilinadi
        if (!again && (byCode.has(strip(code)) || seenN >= 3)) { lastCode = code; lastAt = now; seenN = 0; scanned(code); }
      }
      if (paused() && lastCode) lastAt = now;
      await sleep(40);
    }
  }
  new MutationObserver(() => { lastAt = Date.now(); }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { if (stream) { camOff(); camWant = true; } } else { if (camWant && view === 'scan') camOn(); syncSoon(); } });

  // ---- internet ----
  const call = async (a, body, ms = 30000) => {
    const r = await fetch(`${URL0}?a=${a}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sanash': token || '' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
    if (r.status === 401) { const e = new Error('401'); e.auth = true; throw e; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  };
  let syncing = false, syncT = 0, again = false;
  function syncSoon(ms = 300) { clearTimeout(syncT); syncT = setTimeout(sync, ms); }
  async function sync() {
    if (!token) return;
    if (syncing) { again = true; return; }
    syncing = true; again = false;
    const t0 = token;
    try {
      let more = true;
      while (more && token === t0) {
        const batch = []; let size = 0;
        const all = pending().sort((a, b) => a.at - b.at);
        for (const o of all) { size += o.photo?.length || 200; if (batch.length && (batch.length >= 60 || size > 1500000)) break; batch.push(o); }
        const d = await call('sync', { now: Date.now(), pend: all.length - batch.length, shelf, cat: cat?.sid, since: cat?.at, oth: others && { sid: others.sid, at: others.at }, ops: batch.map(({ ok, uid, ...o }) => o) }, 60000);
        if (token !== t0) return;
        online = true;
        for (const a of d.acks || []) {
          const o = ops.get(a.id);
          if (!o || o.v !== a.v) continue;
          const n = { ...o, ok: 1 }; delete n.photo;
          ops.set(o.id, n); await tx('ops', 'readwrite', (s) => s.put(n));
        }
        if (batch.length && view === 'scan') drawLast();
        await gotState(d);
        more = pending().length > 0 && (d.acks || []).length > 0;
      }
    } catch (e) {
      if (e.auth) { if (token === t0) await logout("Login o'chirilgan yoki parol almashgan. Qayta kiring. Yuborilmagan sonlar telefonda turibdi."); } else online = false;
    } finally {
      syncing = false; head();
      if (view === 'wait') route();
      syncSoon(again ? 300 : !token ? 60000 : online ? 15000 : 8000);
    }
  }
  async function gotState(d) {
    if (d.user) { user = d.user; await kset('user', user); }
    const was = `${sess?.id} ${sess?.state} ${sess?.shelves}`;
    sess = d.sess; shelves = d.shelves || {}; prog = d.prog && sess ? { ...d.prog, sid: sess.id } : null;
    await kset('prog', prog);
    if (d.others && sess) {
      // boshqa xodimlar sanaganlari (bir mahsulot ikki joyda tursa jami ko'rinadi)
      const first = others?.sid !== sess.id;
      if (first) others = { sid: sess.id, at: 0, ops: {} };
      for (const o of d.others.ops) { if (o.del) delete others.ops[o.id]; else others.ops[o.id] = o; }
      others.at = d.others.at;
      if (first || d.others.ops.length) { await kset('others', others); if (view === 'scan') drawLast(); if (!$('v-mine').hidden) drawMine(); }
    }
    await kset('sess', sess); await kset('shelves', shelves);
    if (sess && cat?.sid !== sess.id && ['open', 'closed'].includes(sess.state)) {
      if (was !== `${sess.id} ${sess.state} ${sess.shelves}`) { shelf = 0; await kset('shelf', 0); }
      route();
      const c = await call('cat', {}, 120000);
      if (c.ok) {
        for (const o of c.mine || []) if (!ops.has(o.id)) { const n = { ...o, uid: user.id, ok: 1 }; ops.set(o.id, n); await tx('ops', 'readwrite', (s) => s.put(n)); }
        cat = { sid: c.sid, at: c.at - 2000, rows: c.rows };
        await kset('cat', cat); index(); route(); images();
      }
    } else if (d.delta && cat) {
      const pids = Object.keys(d.delta.amt);
      for (const p of pids) { const x = byPid.get(p); if (x) x[4] = d.delta.amt[p]; }
      const add = d.delta.rows.filter((x) => !byPid.has(x[0]));
      cat.at = d.delta.at;
      if (pids.length || add.length) { cat.rows.push(...add); await kset('cat', cat); if (add.length) { index(); images(); } }
    }
    if (was !== `${sess?.id} ${sess?.state} ${sess?.shelves}`) route();
    else if (view === 'shelves') drawShelves();
  }

  // Rasmlar oldindan yuklab olinadi (avval do'konda borlari), internetsiz ham ko'rinishi uchun
  let imgLeft = 0, imgRun = false;
  async function images() {
    if (imgRun || !window.caches || !cat) return;
    imgRun = true;
    try {
      const c = await caches.open('sanash-img');
      const want = new Set(cat.rows.filter((x) => x[5]).map(imgUrl));
      const have = new Set();
      for (const q of await c.keys()) { const u = new URL(q.url), p = u.pathname + u.search; if (want.has(p)) have.add(p); else await c.delete(q); }
      const list = cat.rows.filter((x) => x[5] && !have.has(imgUrl(x))).sort((a, b) => (b[4] !== 0) - (a[4] !== 0)).map(imgUrl);
      imgLeft = list.length; head();
      let fails = 0;
      const work = async () => {
        while (list.length) {
          const u = list.shift();
          try { const r = await fetch(u, { signal: AbortSignal.timeout(40000) }); if (r.ok) await c.put(u, r); fails = 0; } catch { if (++fails > 12) { list.length = 0; } await sleep(1500); }
          imgLeft = list.length; if (imgLeft % 20 === 0) head();
        }
      };
      await Promise.all([work(), work(), work(), work()]);
    } catch (e) { console.log('rasm', e); } finally { imgRun = false; imgLeft = 0; head(); }
  }
  setInterval(() => { if (online && token) images(); }, 180000);
  addEventListener('online', () => syncSoon(100));
  addEventListener('offline', () => { online = false; head(); });

  // ---- kirish ----
  $('login').onsubmit = async (e) => {
    e.preventDefault(); $('l-err').textContent = ''; $('l-go').disabled = true;
    try {
      const d = await call('login', { login: $('l-login').value, pass: $('l-pass').value });
      if (!d.ok) { $('l-err').textContent = d.message; return; }
      if (user && user.id !== d.user.id) { shelf = 0; await kset('shelf', 0); cat = null; await kset('cat', null); others = null; await kset('others', null); }
      token = d.token; user = d.user; await kset('token', token); await kset('user', user); $('l-pass').value = '';
      navigator.storage?.persist?.().catch(() => {});
      online = true; route(); sync();
    } catch { $('l-err').textContent = "Internet yo'q. Birinchi marta kirish uchun internet kerak."; } finally { $('l-go').disabled = false; }
  };
  async function logout(msg = '') { token = null; await kset('token', null); $('l-err').textContent = msg; route(); }
  $('t-menu').onclick = async () => {
    const n = pending().length;
    if (await ask(n ? `${n} ta yozuv hali yuborilmagan! Chiqsangiz, faqat shu login bilan qayta kirilganda yuboriladi. Baribir chiqasizmi?` : 'Logindan chiqasizmi?')) logout();
  };

  // ---- boshlash ----
  (async () => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register(`${URL0}?f=sw.js`, { scope: URL0 }).catch((e) => console.log('sw', e));
    [token, user, sess, cat, shelf, shelves, prog, others] = await Promise.all(['token', 'user', 'sess', 'cat', 'shelf', 'shelves', 'prog', 'others'].map(kget));
    shelf ||= 0; shelves ||= {};
    for (const o of await tx('ops', 'readonly', (s) => s.getAll())) ops.set(o.id, o);
    // eski sanashlarning yuborilgan yozuvlari telefonda joy egallamasin
    for (const o of [...ops.values()]) if (o.ok && sess && o.sess !== sess.id && Date.now() - o.at > 14 * 86400000) { ops.delete(o.id); tx('ops', 'readwrite', (s) => s.delete(o.id)); }
    index(); camOff(); route(); images();
    if (token) sync();
  })().catch((e) => { document.body.textContent = `Telefon xotirasi ochilmadi: ${e.message}`; });
})();
