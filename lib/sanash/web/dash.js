// Dashboard «📋 Sanash» bo'limi (lib/dashboard-page.js ichidagi <div id="sanash"> ni to'ldiradi)
(() => {
  const key = window.__DK || '';
  const root = document.getElementById('sanash');
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const fmt = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const dt = (ms) => (ms ? new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', '') : '—');
  const api = (q) => `/api/dashboard?k=${encodeURIComponent(key)}&${q}`;
  const post = async (a, b) => { try { return await (await fetch(api('action=' + a), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) })).json(); } catch (e) { return { ok: false, message: e.message }; } };
  root.innerHTML = `
  <style>
    #sanash{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
    #sanash h3{margin:0}
    #sanash input,#sanash select{background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:inherit;max-width:100%}
    #sanash input[type=checkbox]{width:18px;height:18px;padding:0;flex:none}
    #sanash .f{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
    #sanash .p{background:var(--accent);border-color:var(--accent);color:#fff}
    #sanash .d{color:var(--bad);border-color:var(--bad)}
    #sanash button{min-height:38px}
    #sanash button:disabled{opacity:.5}
    #sanash .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:8px}
    #sanash .tile{text-align:left;padding:10px 12px;border-radius:10px;display:grid;gap:1px;background:var(--card);color:var(--ink);border:1px solid var(--line)}
    #sanash .tile.on{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
    #sanash .tile b{font-size:22px;font-variant-numeric:tabular-nums}
    #sanash .tile small{color:var(--muted)}
    #sanash .jv{display:flex;flex-wrap:wrap;gap:5px}
    #sanash .jv span{min-width:36px;text-align:center;padding:5px 6px;border-radius:7px;border:1px solid var(--line);font-variant-numeric:tabular-nums}
    #sanash .jv .ok{background:var(--ok-soft);color:var(--ok)} #sanash .jv .go{background:var(--warn-soft);color:var(--warn)}
    #sanash .it{display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)}
    #sanash .it img,#sanash .it .no{width:68px;height:68px;border-radius:9px;object-fit:cover;flex:none;background:var(--bg);display:block}
    #sanash .it .no{display:grid;place-items:center;text-align:center;font-size:11px;line-height:1.2;color:var(--muted);border:1px dashed var(--line)}
    #sanash .it .zoom{padding:0;border:0;background:none;min-height:0;flex:none;cursor:zoom-in;border-radius:9px}
    #sanash .bar{height:10px;border-radius:5px;background:var(--line);overflow:hidden} #sanash .bar i{display:block;height:100%;background:var(--accent);border-radius:5px}
    #sanash #sn-pic{padding:12px;text-align:center} #sanash #sn-pic img{width:min(420px,82vw);max-height:66vh;object-fit:contain;border-radius:10px;background:#fff;display:block;margin:0 auto 10px}
    #sanash .it .n{flex:1;min-width:0;overflow-wrap:anywhere}
    #sanash .it .r{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
    #sanash .it .r b{font-size:17px}
    #sanash .tag2{display:inline-block;background:var(--warn-soft);color:var(--warn);border-radius:6px;padding:1px 7px;font-size:12px}
    #sanash details{border-top:1px solid var(--line);padding-top:10px} #sanash summary{cursor:pointer;font-weight:600;font-size:15px;color:var(--ink)}
    #sanash details>div{margin-top:10px;display:grid;gap:10px}
    #sanash .warnbox{background:var(--warn-soft);color:var(--warn);border-radius:10px;padding:10px 12px}
    #sanash dialog{border:1px solid var(--line);border-radius:14px;background:var(--card);color:var(--ink);max-width:min(440px,92vw);padding:18px}
    #sanash dialog::backdrop{background:rgba(0,0,0,.5)}
    #sanash dialog form{display:grid;gap:12px}
  </style>
  <div><h3>📋 Do'kon qoldig'ini sanash</h3><div class="sub">Xodimlar «Mix Sanash» ilovasida sanaydi, natija shu yerda yig'iladi. BITO'dagi qoldiq faqat siz tasdiqlaganingizda o'zgaradi. Kompyuterda USB skaner bilan sanash: <a href="/api/sanash" target="_blank" rel="noopener" style="color:var(--accent)">sanash sahifasi ↗</a></div></div>
  <div class="ig-msg" id="sn-msg" role="status"></div>
  <div id="sn-file" class="card" role="status" hidden></div>
  <div id="sn-main" style="display:grid;gap:14px">Yuklanmoqda…</div>
  <div id="sn-list" style="display:grid;gap:8px"></div>
  <details id="sn-new" hidden><summary>▶️ Yangi sanash boshlash</summary><div>
    <label class="f">Nomi <input id="sn-name" maxlength="50" placeholder="masalan: Yanvar"></label>
    <label class="f">Turi <select id="sn-kind"><option value="sinov">Sinov: bitta javon (topilmaganlar chiqmaydi)</option><option value="toliq">Butun do'kon</option></select></label>
    <label class="f">Javonlar soni <input id="sn-shelves" type="number" min="0" max="300" value="1" style="width:90px"> <span class="sub">0 = javonsiz</span></label>
    <div class="sub">Boshlashdan oldin kelgan tovarlarni BITO'ga kirim qilib qo'ying, aks holda ular «ortiq» bo'lib chiqadi.</div>
    <div><button type="button" class="p" id="sn-start">Sanashni boshlash</button></div>
  </div></details>
  <details id="sn-users"><summary>👥 Xodimlar (login va parol)</summary><div>
    <div id="sn-ulist"></div>
    <div class="f" id="sn-uform"><input id="sn-un" placeholder="Ismi" maxlength="40" size="14"><input id="sn-ul" placeholder="Login" autocapitalize="none" size="12"><input id="sn-up" placeholder="Parol" autocomplete="off" size="12"><button type="button" class="p" id="sn-uadd">Qo'shish</button></div>
    <div class="sub">Xodim ilovada bir marta kiradi. Bu login bilan faqat sanash ochiladi.</div>
  </div></details>
  <details id="sn-old" hidden><summary>🗂 Oldingi sanashlar</summary><div id="sn-olist" class="f"></div></details>
  <dialog id="sn-pic" aria-label="Mahsulot rasmi"><img alt=""><div id="sn-pn" style="margin-bottom:10px"></div><form method="dialog"><button>Yopish</button></form></dialog>
  <dialog id="sn-dlg"><form method="dialog"><div id="sn-dt" style="white-space:pre-line"></div><input id="sn-di" autocomplete="off" hidden><div class="f" style="justify-content:flex-end"><button value="no" formnovalidate>Yopish</button><button value="yes" class="p" id="sn-dy">Ha</button></div></form></dialog>`;
  const $ = (id) => document.getElementById(id);
  const say = (d) => { $('sn-msg').className = 'ig-msg ' + (d.ok ? 'ok' : 'bad'); $('sn-msg').textContent = d.message || ''; clearTimeout(say.t); if (d.ok) say.t = setTimeout(() => { $('sn-msg').textContent = ''; }, 8000); };
  // need: yozilishi shart bo'lgan matn; input: erkin matn so'raladi. Natija: matn yoki null
  const dialog = (text, { need = '', input = false, yes = 'Ha' } = {}) => new Promise((ok) => {
    const d = $('sn-dlg'), i = $('sn-di');
    $('sn-dt').textContent = text; i.hidden = !need && !input; i.value = ''; $('sn-dy').textContent = yes; $('sn-dy').disabled = Boolean(need);
    i.oninput = () => { if (need) $('sn-dy').disabled = i.value.replace(/\s/g, '') !== need; };
    d.returnValue = 'no'; d.onclose = () => ok(d.returnValue === 'yes' && (!need || i.value.replace(/\s/g, '') === need) ? i.value || 'ha' : null);
    d.showModal(); if (!i.hidden) i.focus();
  });
  const NAMES = { hammasi: '📦 Sanalgan', togri: "✅ To'g'ri", kam: '🔻 Kam', ortiq: '🔺 Ortiq', topilmadi: '❓ Topilmadi', begona: '👽 Begona', fix: '🛠 Tuzatilgan' };
  let D = null, sid = '', g = 'hammasi', off = 0, q = '', timer = 0, seq = 0;
  const sel = new Set();
  const visible = () => !$('sanash-wrap')?.hidden && !document.hidden;

  async function load() {
    clearTimeout(timer);
    const n = ++seq;
    let d;
    try { d = await (await fetch(api(`format=json&part=sanash&sid=${sid}&g=${g}&off=${off}&q=${encodeURIComponent(q)}`), { cache: 'no-store' })).json(); } catch (e) { d = { ok: false, message: 'Internet yoki server bilan aloqa yo\'q' }; }
    if (n !== seq) return;
    if (d.ok) { D = d; if (d.g) g = d.g; draw(); } else if (!D) $('sn-main').textContent = '❌ ' + (d.message || d.error);
    if (visible()) timer = setTimeout(load, D?.job?.running || D?.sess?.state === 'prep' ? 3000 : 15000);
  }

  function draw() {
    const s = D.sess, cur = s && s.id === D.cur, act = cur && ['prep', 'open'].includes(s.state);
    $('sn-new').hidden = Boolean(D.list.find((x) => x.id === D.cur && ['prep', 'open'].includes(x.state)));
    $('sn-users').hidden = !D.admin;
    $('sn-ulist').innerHTML = D.users.map((u) => `<div class="it"><div class="n"><b>${esc(u.name)}</b> ${u.on ? '' : '<span class="tag2">o\'chirilgan</span>'}<div class="sub">login: ${esc(u.login)}</div></div><button type="button" data-pass="${u.id}">Yangi parol</button><button type="button" data-on="${u.id}" data-v="${u.on ? '' : 1}">${u.on ? "O'chirish" : 'Yoqish'}</button></div>`).join('') || '<div class="sub">Hali xodim yo\'q. Avval xodim qo\'shing.</div>';
    const old = D.list.filter((x) => x.id !== D.cur);
    $('sn-old').hidden = !old.length;
    $('sn-olist').innerHTML = old.map((x) => `<button type="button" data-sid="${x.id}" class="${x.id === sid ? 'on' : ''}">${x.bekor ? '🚫 ' : ''}${esc(x.name)} · ${dt(x.at)}</button>`).join('') + (sid ? '<button type="button" data-sid="">← Hozirgisi</button>' : '');
    if (!s) { $('sn-main').innerHTML = `<div class="card">Hali sanash boshlanmagan. <b>Tartibi:</b> xodim qo'shing, keyin «Yangi sanash boshlash» dan bitta javonda sinab ko'ring.</div>`; $('sn-list').innerHTML = ''; return; }
    const state = { prep: '⏳ Tayyorlanyapti', open: '🟢 Sanalyapti', closed: '🏁 Yakunlangan', arxiv: s.canceled_at ? '🚫 Bekor qilingan' : '🗂 Eski' }[s.state];
    let h = `<div class="f" style="justify-content:space-between"><div><b style="font-size:17px">${esc(s.name)}</b> <span class="sub">${s.kind === 'sinov' ? 'sinov' : "butun do'kon"} · ${state}${s.started_at ? ` · ${dt(s.started_at)} dan` : ''}</span></div><div class="f">${act ? '<button type="button" class="d" data-act="cancel">Bekor qilish</button>' : ''}${cur && s.canceled_at ? '<button type="button" data-act="open">↩ Qayta ochish</button>' : ''}${s.started_at ? `<button type="button" data-file="xlsx">Excel</button><button type="button" data-file="pdf">PDF</button><button type="button" data-file="kamomat">🖼 Kamomat PDF</button>${cur && s.state === 'open' ? '<button type="button" class="p" data-act="close">🏁 Yakunlash</button>' : ''}${cur && s.state === 'closed' ? '<button type="button" data-act="open">▶️ Davom ettirish</button>' : ''}` : ''}</div></div>`;
    if (cur && s.canceled_at) { $('sn-main').innerHTML = h + '<div class="card">Bu sanash bekor qilingan, u orqali BITO\'da hech narsa o\'zgarmaydi. Pastdan yangisini boshlang yoki «↩ Qayta ochish» bilan davom ettiring.</div>'; $('sn-list').innerHTML = ''; return; }
    if (s.state === 'prep') h += `<div class="card">Mahsulotlar ro'yxati BITO'dan o'qilyapti, 1–3 daqiqa. Xodimlar ilovada kutib tursa bo'ladi.${s.error ? `<div style="color:var(--bad);margin-top:6px">❌ ${esc(s.error)}. O'zi qayta urinadi.</div>` : ''}</div>`;
    if (!s.started_at) { $('sn-main').innerHTML = h; $('sn-list').innerHTML = ''; return; }
    const open = s.state === 'open', T = D.totals;
    const P = D.prog, all = P.done + P.left, pc = all ? Math.floor((P.done / all) * 100) : 0;
    h += `<div><div class="f" style="justify-content:space-between;margin-bottom:6px"><span><b style="font-size:20px">${fmt(P.done)}</b> ta mahsulot sanaldi</span><span class="sub">${pc}%</span><span><b style="font-size:20px">${fmt(P.left)}</b> ta qoldi</span></div><div class="bar"><i style="width:${pc}%"></i></div></div>`;
    h += `<div class="tiles"><button type="button" class="tile${g === 'hammasi' ? ' on' : ''}" data-g="hammasi"><small>${NAMES.hammasi}</small><b>${fmt(D.prog.done)}</b><small>mahsulot</small></button>${['togri', 'kam', 'ortiq', ...(s.kind === 'toliq' ? ['topilmadi'] : [])].map((x) => `<button type="button" class="tile${g === x ? ' on' : ''}" data-g="${x}"><small>${x === 'topilmadi' && open ? '⏳ Hali sanalmagan' : NAMES[x]}</small><b>${fmt(T[x].n)}</b><small>${x === 'togri' ? 'mahsulot' : `${fmt(T[x].qty)} dona · ${fmt(T[x].sum)} so'm`}</small></button>`).join('')}<button type="button" class="tile${g === 'begona' ? ' on' : ''}" data-g="begona"><small>${NAMES.begona}</small><b>${D.foreign.length}</b><small>BITO'da yo'q</small></button>${D.fixes.length ? `<button type="button" class="tile${g === 'fix' ? ' on' : ''}" data-g="fix"><small>${NAMES.fix}</small><b>${D.fixes.reduce((a, d) => a + d.items.length, 0)}</b><small>qaytarish mumkin</small></button>` : ''}</div>`;
    if (D.staff.length) h += `<div style="overflow-x:auto"><table><tr><th>Xodim</th><th style="text-align:right">Yozuv</th><th style="text-align:right">Dona</th><th>Javon</th><th>Oxirgi aloqa</th></tr>${D.staff.map((x) => `<tr><td>${esc(x.name)}</td><td class="n">${fmt(x.items)}</td><td class="n">${fmt(x.qty)}</td><td>${x.shelf || ''}</td><td>${dt(x.seen)}${x.pend ? ` <span class="tag2">${x.pend} ta yuborilmagan</span>` : ''}</td></tr>`).join('')}</table></div>`;
    if (s.shelves) { const done = Object.values(D.shelves).filter((x) => x.done).length; h += `<div><div class="sub" style="margin-bottom:6px">Javonlar: ${done} / ${s.shelves} tugagan</div><div class="jv">${Array.from({ length: s.shelves }, (_, i) => { const x = D.shelves[i + 1]; return `<span class="${x ? (x.done ? 'ok' : 'go') : ''}" title="${x ? esc(x.name) + (x.done ? ' tugatdi' : ' sanayapti') : "bo'sh"}">${i + 1}${x?.done ? '✓' : ''}</span>`; }).join('')}</div></div>`; }
    const j = D.job;
    if (j && (j.running || Date.now() - j.at < 3600000)) h += `<div class="card"><b>${j.running ? `⏳ BITO tuzatilyapti: ${j.done} / ${j.total}` : `${j.fixed && j.fixed === j.total ? '✅ ' : ''}Tuzatish tugadi: ${j.fixed} / ${j.total} ta mahsulot BITO'ga yozildi`}</b>${j.running ? '<div class="sub" style="margin-top:6px">Bir necha soniyadan 3 daqiqagacha. Qayta bosmang, tugagach shu yerda yoziladi.</div>' : ''}${j.errors.length ? `<div class="sub" style="margin-top:6px">${j.errors.slice(0, 30).map((e) => `❌ ${esc(e)}`).join('<br>')}${j.errors.length > 30 ? `<br>… yana ${j.errors.length - 30} ta` : ''}</div>` : ''}</div>`;
    $('sn-main').innerHTML = h;
    drawList();
  }

  const pic = (x) => (x.img ? `<button type="button" class="zoom" data-pic="/api/sanash?img=${x.pid}&h=${x.img}" data-name="${esc(x.name)}" aria-label="Rasmni kattalashtirish"><img loading="lazy" alt="" src="/api/sanash?img=${x.pid}&h=${x.img}"></button>` : '<span class="no">BITO\'da rasmi yo\'q</span>');
  // rasm bor, lekin ochilmadi: «rasmi yo'q» dan farqi ko'rinib tursin
  root.addEventListener('error', (e) => { const z = e.target.tagName === 'IMG' && e.target.closest('.zoom'); if (z) z.outerHTML = '<span class="no">rasm ochilmadi</span>'; }, true);
  function drawList() {
    const s = D.sess, el = $('sn-list'), focus = document.activeElement?.id === 'sn-q', pos = $('sn-q')?.selectionStart;
    if (g === 'begona') {
      el.innerHTML = `<b>${NAMES.begona}: BITO'da yo'q tovarlar</b><div class="sub">Bularni «Mahsulot qo'shish» boti orqali BITO'ga qo'shing.</div>` + (D.foreign.map((x) => `<div class="it">${x.img ? `<a href="${esc(x.img)}" target="_blank" rel="noopener"><img loading="lazy" alt="Rasm" src="${esc(x.img)}"></a>` : '<span class="no"></span>'}<div class="n"><b>${esc(x.note || 'Izohsiz')}</b><div class="sub">${x.code ? `kod ${esc(x.code)} · ` : ''}${esc(x.u)}${x.shelf ? ` · ${x.shelf}-javon` : ''} · ${dt(x.at)}</div></div><div class="r"><b>${x.qty}</b> ta</div></div>`).join('') || '<div class="sub">Yo\'q.</div>');
      return;
    }
    if (g === 'fix') {
      el.innerHTML = `<b>${NAMES.fix}</b><div class="sub">«↩ Qaytarish» bosilsa, BITO'dagi qoldiq tuzatishdan oldingi holiga qaytadi.</div>` + D.fixes.map((d) => `<div class="card"><div class="f" style="justify-content:space-between"><div><b>${d.kind === 'chiqim' ? 'Hisobdan chiqarildi' : 'Kirim qilindi'}${d.number ? ` №${esc(d.number)}` : ''}</b> <span class="sub">${NAMES[d.group]} · ${dt(d.at)}${d.state !== 'done' ? " · ⏳ BITO javobi noma'lum, tekshirilyapti" : ''}</span></div>${D.admin && d.state === 'done' && d.items.length > 1 ? `<button type="button" data-undo="${d.key}">↩ Hammasini qaytarish</button>` : ''}</div>${d.items.map(([pid, delta, name, sku]) => `<div class="it"><div class="n">${esc(name)}<div class="sub">SKU ${esc(sku)}</div></div><div class="r"><b>${delta > 0 ? '+' : ''}${delta}</b></div>${D.admin && d.state === 'done' ? `<button type="button" data-undo="${d.key}" data-pid="${pid}">↩ Qaytarish</button>` : ''}</div>`).join('')}</div>`).join('');
      return;
    }
    const can = D.admin && s.state === 'closed' && s.id === D.cur && ['kam', 'ortiq', 'topilmadi'].includes(g) && !D.job?.running;
    const what = { kam: "BITO'dan chiqarish", ortiq: "BITO'ga kirim qilish", topilmadi: '0 qilish' }[g];
    const title = g === 'topilmadi' && s.state === 'open' ? '⏳ Hali sanalmagan' : NAMES[g];
    el.innerHTML = `<div class="f" style="justify-content:space-between"><b>${title}: ${fmt(D.count)} ta</b><input id="sn-q" type="search" placeholder="Nomi, SKU, kategoriya" value="${esc(q)}"></div>
      ${s.state === 'open' && ['kam', 'ortiq', 'topilmadi'].includes(g) ? '<div class="sub">BITO\'ni to\'g\'rilash tugmasi sanash yakunlangach chiqadi.</div>' : ''}
      ${can && D.count ? `<div class="f"><button type="button" data-all="1">${sel.size && D.pids.every((p) => sel.has(p)) ? 'Belgini olib tashlash' : `Hammasini belgilash (${fmt(D.pids.length)})`}</button><button type="button" class="p" data-act="fix"${sel.size ? '' : ' disabled'}>${what}: ${fmt(sel.size)} ta</button></div>${D.pids.length < D.count ? `<div class="sub">⚠️ belgili ${fmt(D.count - D.pids.length)} ta mahsulot «hammasi» ga kirmaydi: sanash paytida qoldig'i o'zgargan, tekshirib o'zingiz belgilang.</div>` : ''}` : ''}
      <div>${D.rows.map((x) => `<label class="it">${can ? `<input type="checkbox" data-pid="${x.pid}"${sel.has(x.pid) ? ' checked' : ''}${x.busy ? ' disabled' : ''}>` : ''}${pic(x)}<div class="n">${esc(x.name)}<div class="sub">SKU ${esc(x.sku)} · ${fmt(x.price)} so'm${x.by.length ? '<br>' + x.by.map((b) => `${esc(b.u)}: ${b.q}${b.j ? ` (${b.j}-javon)` : ''}`).join(', ') : ''}</div>${x.moved ? '<span class="tag2">⚠️ sanash orasida qoldiq o\'zgargan</span>' : ''}${x.fresh ? '<span class="tag2">⚠️ sanash paytida kelgan</span>' : ''}${x.busy ? '<span class="tag2">BITO javobi kutilmoqda</span>' : ''}</div><div class="r">${x.group === 'topilmadi' ? `<div class="sub">BITO'da</div><b>${fmt(x.now)} ta</b>` : `<div class="sub">Sanaldi</div><b>${fmt(x.counted)} ta</b><div class="sub">BITO'da ${fmt(x.exp + x.fixed)} ta</div><div style="font-weight:600;color:var(--${x.diff < 0 ? 'bad' : x.diff > 0 ? 'warn' : 'ok'})">${x.diff ? `${fmt(Math.abs(x.diff))} ta ${x.diff < 0 ? 'kam' : 'ortiq'}` : "to'g'ri"}</div>`}</div></label>`).join('') || `<div class="sub">${q ? 'Bu so\'z bilan topilmadi.' : g === 'hammasi' ? 'Hali hech narsa sanalmagan. Xodim birinchi mahsulotni saqlagach, rasmi bilan shu yerda chiqadi.' : 'Bu ro\'yxat bo\'sh.'}</div>`}</div>
      ${D.count > D.page ? `<div class="f"><button type="button" data-off="${off - D.page}"${off ? '' : ' disabled'}>← Oldingi</button><span class="sub">${off + 1}–${Math.min(off + D.page, D.count)} / ${fmt(D.count)}</span><button type="button" data-off="${off + D.page}"${off + D.page < D.count ? '' : ' disabled'}>Keyingi →</button></div>` : ''}`;
    if (focus) { $('sn-q').focus(); $('sn-q').setSelectionRange(pos, pos); }
  }

  // Fayl serverda tayyor bo'lgach havola chiqadi. Tez tayyor bo'lsa o'zi ochiladi (keyinroq brauzer yangi oynani to'sadi).
  let filing = false;
  async function getFile(f) {
    if (filing) return;
    filing = true;
    const box = $('sn-file'), name = { xlsx: 'Excel', pdf: 'PDF', kamomat: 'Kamomat PDF' }[f], t0 = Date.now();
    box.hidden = false; box.textContent = `⏳ ${name} tayyorlanyapti…`;
    box.scrollIntoView({ block: 'nearest' });
    try {
      const d = await post('sanash_file', { sid: D.sess.id, f });
      let r = d, bad = 0;
      while (d.ok && !r.ready) {
        r = await post('sanash_ready', { t: d.t });
        if (!r.ok && (r.stop || ++bad > 10)) break;
        if (r.ok) bad = 0;
        if (r.ready) break;
        if (r.all) box.textContent = `⏳ ${name} tayyorlanyapti: ${fmt(r.n)} / ${fmt(r.all)} rasm. Sahifani yopmang.`;
        await new Promise((ok) => setTimeout(ok, Date.now() - t0 < 3000 ? 400 : 1500));
      }
      if (!r.ready) { box.textContent = `⚠️ ${r.message || r.error || 'Fayl tayyorlanmadi, qayta bosing.'}`; return; }
      box.innerHTML = `<div class="f">✅ ${name} tayyor <a href="${esc(d.url)}" target="_blank" rel="noopener" style="background:var(--accent);color:#fff;border-radius:8px;padding:10px 16px;text-decoration:none">📄 Ochish</a></div>`;
      if (Date.now() - t0 < 4000) window.open(d.url, '_blank', 'noopener');
    } finally { filing = false; }
  }

  let qt = 0;
  root.addEventListener('input', (e) => { if (e.target.id === 'sn-q') { q = e.target.value; off = 0; clearTimeout(qt); qt = setTimeout(load, 350); } });
  root.addEventListener('change', (e) => { const p = e.target.dataset?.pid; if (p && e.target.type === 'checkbox') { if (e.target.checked) sel.add(p); else sel.delete(p); drawList(); } if (e.target.id === 'sn-kind') $('sn-shelves').value = e.target.value === 'sinov' ? 1 : 20; });
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || b.closest('dialog')) return;
    const x = b.dataset;
    const run = async (a, body) => { b.disabled = true; const d = await post(a, body); say(d); b.disabled = false; await load(); return d; };
    if (x.pic) { $('sn-pic').querySelector('img').src = x.pic; $('sn-pn').textContent = x.name; $('sn-pic').showModal(); return; }
    if (x.g) { g = x.g; off = 0; q = ''; sel.clear(); return load(); }
    if (x.off !== undefined) { off = Math.max(0, Number(x.off)); return load(); }
    if (x.sid !== undefined) { sid = x.sid; g = 'hammasi'; off = 0; sel.clear(); D = null; return load(); }
    if (x.all) { const all = D.pids.every((p) => sel.has(p)); for (const p of D.pids) { if (all) sel.delete(p); else sel.add(p); } return drawList(); }
    if (x.file) return getFile(x.file);
    if (x.on !== undefined) return run('sanash_user_set', { id: x.on, on: Boolean(x.v) });
    if (x.pass) { const p = await dialog("Yangi parolni yozing. Xodim telefonda shu parol bilan qayta kiradi.", { input: true, yes: 'Saqlash' }); if (p && p !== 'ha') run('sanash_user_set', { id: x.pass, pass: p.trim() }); return; }
    if (b.id === 'sn-uadd') { const d = await run('sanash_user_add', { name: $('sn-un').value, login: $('sn-ul').value, pass: $('sn-up').value }); if (d.ok) for (const i of ['sn-un', 'sn-ul', 'sn-up']) $(i).value = ''; return; }
    if (b.id === 'sn-start') { const d = await run('sanash_start', { name: $('sn-name').value, kind: $('sn-kind').value, shelves: $('sn-shelves').value }); if (d.ok) { $('sn-new').open = false; sid = ''; g = 'hammasi'; load(); } return; }
    if (x.act === 'open') return run('sanash_open', { sid: D.sess.id });
    if (x.act === 'cancel') {
      const fixed = (D.fixes || []).length ? "\n\n⚠️ Avval BITO'da qilingan tuzatishlar o'zi qaytmaydi. Ularni avval «🛠 Tuzatilgan» dan qaytaring." : "\n\nBITO'dagi qoldiq o'zgarmaydi.";
      if (await dialog(`«${D.sess.name}» sanashini bekor qilasizmi?${fixed} Xodimlar bu sanashga boshqa yoza olmaydi. Yangi sanash boshlanmaguncha qayta ochsa bo'ladi.`, { yes: 'Bekor qilish' })) run('sanash_cancel', { sid: D.sess.id });
      return;
    }
    if (x.act === 'close') {
      const s = D.sess, left = s.shelves ? s.shelves - Object.values(D.shelves).filter((y) => y.done).length : 0, pend = D.staff.filter((y) => y.pend).map((y) => y.name);
      if (await dialog(`Sanashni yakunlaysizmi?${left ? `\n\n⚠️ ${left} ta javon tugatilmagan.` : ''}${pend.length ? `\n\n⚠️ Telefonida yuborilmagan sonlari bor: ${pend.join(', ')}. Ular internetga ulansin.` : ''}\n\nXodimlar boshqa yoza olmaydi. Keyin yana davom ettirsa bo'ladi.`, { yes: 'Yakunlash' })) run('sanash_close', { sid: s.id });
      return;
    }
    if (x.act === 'fix') {
      const n = sel.size, late = D.staff.filter((y) => y.pend).map((y) => y.name), left = D.sess.shelves - Object.values(D.shelves).filter((y) => y.done).length;
      const text = { kam: `${n} ta mahsulotning kam chiqqan soni BITO'dan «Sanash» sababi bilan hisobdan chiqariladi.`, ortiq: `${n} ta mahsulotning ortiq chiqqan soni BITO'ga tannarxi bilan kirim qilinadi.`, topilmadi: `${n} ta topilmagan mahsulotning BITO'dagi qoldig'i 0 bo'ladi. Nomi, rasmi va narxi qoladi.` }[g];
      const warn = (late.length ? `\n\n⚠️ Yuborilmagan sonlari bor: ${late.join(', ')}.` : '') + (g === 'topilmadi' && left > 0 ? `\n\n⚠️ ${left} ta javon tugatilmagan!` : '');
      if (!(await dialog(`${text}${warn}\n\nKeyin «↩ Qaytarish» mumkin. Tasdiqlash uchun ${n} deb yozing:`, { need: String(n), yes: 'Tasdiqlash' }))) return;
      const d = await run('sanash_fix', { sid: D.sess.id, group: g, pids: [...sel] }); if (d.ok) { sel.clear(); load(); }
      return;
    }
    if (x.undo) { if (await dialog("BITO'dagi qoldiq tuzatishdan oldingi holiga qaytadi. Davom etaymi?", { yes: 'Qaytarish' })) { say({ ok: true, message: '⏳ Qaytarilyapti…' }); run('sanash_undo', { sid: D.sess.id, key: x.undo, pids: x.pid ? [x.pid] : undefined }); } }
  });
  document.addEventListener('visibilitychange', () => { if (visible()) load(); });
  window.__sanashLoad = load;
  if (visible()) load();
})();
