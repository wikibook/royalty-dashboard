{
  const CFG = window.DASHBOARD_CONFIG || { mode: 'file', dataUrl: 'data.json' };
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => Math.round(v).toLocaleString('ko-KR');
  const won = (v) => num(v) + '원';
  const man = (v) => (Math.abs(v) >= 1e8 ? (v / 1e8).toFixed(2).replace(/\.?0+$/, '') + '억' : num(v / 1e4) + '만');
  const ymLabel = (ym) => `${ym.slice(0, 4)}년 ${+ym.slice(5)}월`;
  const ymShort = (ym) => `${ym.slice(2, 4)}.${ym.slice(5)}`;
  const STORE_ORDER = ['kyobo', 'aladin', 'yes24', 'ridibook'];
  const STORE_VAR = { kyobo: '--s1', aladin: '--s2', yes24: '--s3', ridibook: '--s4' };
  const CH = { b2c: 'B2C', b2b: 'B2B' };
  const KIND = { purchase: '소장', rental: '대여', set: '세트', subscription: '구독', other: '기타' };
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
                  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* 저장 불가 환경 */ } } };

  let DATA = null, ROWS = [], MONTHS = [], LABELS = {}, BOOKS = {};
  const st = { start: '', end: '', stores: new Set(STORE_ORDER), chans: new Set(['b2c', 'b2b']), book: '', bookSort: 'settle' };
  let BOOK_LIST = [];   // 현재 기간·필터의 도서별 합계 (정산액 내림차순)

  // ---------------------------------------------------------------- 데이터 불러오기
  async function fetchWithProgress(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`자료 파일을 읽지 못했습니다 (${res.status})`);
    if (!res.body || !res.body.getReader) return res.json();
    const reader = res.body.getReader(); const parts = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
      $('loading').textContent = `자료를 불러오는 중… ${(got / 1048576).toFixed(1)} MB`;
    }
    const all = new Uint8Array(got); let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    return JSON.parse(new TextDecoder().decode(all));
  }

  let sb = null;
  async function loadSupabase() {
    if (!CFG.supabaseUrl || !CFG.supabaseAnonKey || !window.supabase) {
      $('loading').textContent = '설정이 아직 끝나지 않았습니다. 관리자에게 문의하세요.';
      $('finding').textContent = '전자책 인세 정산 대시보드';
      return null;
    }
    sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey);
    const { data: { session } } = await sb.auth.getSession();
    if (!session) { showLogin(); return null; }
    $('loading').hidden = false; $('login').hidden = true;
    const { data, error } = await sb.rpc('ebook_dashboard_rows');
    if (error) {
      const msg = error.message.includes('allow') ? '허용 목록에 없는 계정입니다. 관리자에게 등록을 요청하세요.' : '자료를 불러오지 못했습니다: ' + error.message;
      await sb.auth.signOut(); showLogin(msg); return null;
    }
    $('logout').hidden = false;
    return data;
  }
  function showLogin(msg = '') {
    document.body.classList.add('auth');                      // 로그인 전: 로그인 카드만 화면 가운데에
    $('loading').hidden = true; $('login').hidden = false; $('login-msg').textContent = msg;
    $('login-btn').disabled = false; $('login-btn').textContent = '로그인';
    ($('email').value ? $('password') : $('email')).focus();
  }
  $('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('email').value.trim(), password = $('password').value;
    if (!email || !password) { $('login-msg').textContent = '이메일과 비밀번호를 입력하세요.'; return; }
    $('login-btn').disabled = true; $('login-btn').textContent = '확인 중…'; $('login-msg').textContent = '';
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) {
      $('login-btn').disabled = false; $('login-btn').textContent = '로그인';
      $('login-msg').textContent = /invalid/i.test(error.message) ? '이메일 또는 비밀번호가 맞지 않습니다.' : '로그인하지 못했습니다: ' + error.message;
      $('password').value = ''; $('password').focus();
      return;
    }
    start();
  });
  $('logout').addEventListener('click', async () => { await sb.auth.signOut(); location.reload(); });

  function ingest(d) {
    DATA = d; LABELS = d.stores || {}; BOOKS = d.books || {};
    const f = d.fields; const ix = Object.fromEntries(f.map((k, i) => [k, i]));
    ROWS = d.rows.map((r) => ({ ym: r[ix.ym], store: r[ix.store], ch: r[ix.ch], kind: r[ix.kind], key: r[ix.key],
      price: r[ix.price], gross: r[ix.gross], cancel: r[ix.cancel], net: r[ix.net], list: r[ix.list_amt], settle: r[ix.settle] }));
    MONTHS = [...new Set(ROWS.map((r) => r.ym))].sort();
    const last = MONTHS[MONTHS.length - 1];
    const s0 = store.get('royalty.start'), e0 = store.get('royalty.end');
    st.end = MONTHS.includes(e0) ? e0 : last;
    st.start = MONTHS.includes(s0) && s0 <= st.end ? s0 : MONTHS[Math.max(0, MONTHS.indexOf(st.end) - 5)];
    st.bookSort = store.get('royalty.bookSort') === 'title' ? 'title' : 'settle';
  }

  // ---------------------------------------------------------------- 집계
  const sum = (rs, k) => rs.reduce((a, r) => a + r[k], 0);
  function groupBy(rs, keyFn) {
    const m = new Map();
    for (const r of rs) { const k = keyFn(r); (m.get(k) || m.set(k, []).get(k)).push(r); }
    return m;
  }
  const range = () => MONTHS.filter((m) => m >= st.start && m <= st.end);
  const filtered = () => ROWS.filter((r) => r.ym >= st.start && r.ym <= st.end && st.stores.has(r.store) && st.chans.has(r.ch));
  const title = (k) => BOOKS[k] || k.replace(/^\?/, '');

  // 도서 한 권의 보고서 표: 판매처·채널·판매형태별
  function bookReport(rs, months) {
    const g = groupBy(rs, (r) => `${r.store}|${r.ch}|${r.kind}`);
    const lines = [...g.entries()].map(([k, list]) => {
      const [s, ch, kind] = k.split('|');
      const qty = sum(list, 'net'), settle = sum(list, 'settle'), lst = sum(list, 'list');
      const by = groupBy(list, (r) => r.ym);
      return { s, ch, kind, price: Math.max(...list.map((r) => r.price)), qty, settle,
        unit: qty ? settle / qty : null, rate: lst ? (100 * settle) / lst : null,
        months: months.map((m) => (by.get(m) ? sum(by.get(m), 'net') : 0)) };
    }).sort((a, b) => STORE_ORDER.indexOf(a.s) - STORE_ORDER.indexOf(b.s) || a.ch.localeCompare(b.ch) || (a.kind !== 'purchase') - (b.kind !== 'purchase'));
    return lines;
  }
  const chanLabel = (l) => `${CH[l.ch]}${l.kind === 'purchase' ? '' : ' ' + (KIND[l.kind] || l.kind)}`;

  function reportTable(lines, months) {
    const head = ['판매처', '판매유형', '정가', '정산단가', '적용률(%)', ...months.map(ymShort), '합계', '정산액'];
    const tot = months.map((_, i) => lines.reduce((a, l) => a + l.months[i], 0));
    return `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${lines.map((l) => `<tr>
      <td>${esc(LABELS[l.s] || l.s)}</td><td>${esc(chanLabel(l))}</td><td class="n">${num(l.price)}</td>
      <td class="n">${l.unit == null ? '' : num(l.unit)}</td><td class="n">${l.rate == null ? '' : l.rate.toFixed(1)}</td>
      ${l.months.map((q) => `<td class="n">${q ? num(q) : ''}</td>`).join('')}
      <td class="n">${num(l.qty)}</td><td class="n">${num(l.settle)}</td></tr>`).join('')}
      <tr class="total"><td>총계</td><td></td><td></td><td></td><td></td>${tot.map((q) => `<td class="n">${num(q)}</td>`).join('')}
      <td class="n">${num(sum(lines, 'qty'))}</td><td class="n">${num(sum(lines, 'settle'))}</td></tr></tbody></table>`;
  }

  // ---------------------------------------------------------------- 차트 (SVG, 실제 픽셀 크기로)
  // 눈금 간격을 1·2·5 단위로 고르고, 최댓값은 그 간격의 배수로
  function scale(v, want = 4) {
    if (v <= 0) return { max: 1, step: 1 };
    const raw = v / want, p = 10 ** Math.floor(Math.log10(raw)), n = raw / p;
    const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
    return { max: step * Math.ceil(v / step), step };
  }
  function stacked(boxId, months, seriesKeys, valueOf, fmtAxis, fmtTip) {
    const s = $(boxId).querySelector('svg');
    const draw = () => {
      const W = s.clientWidth, H = s.clientHeight; if (!W || !H) return;
      const L = W < 520 ? 44 : 62, R = 8, T = 22, B = 30;
      const totals = months.map((m) => seriesKeys.reduce((a, k) => a + Math.max(0, valueOf(m, k)), 0));
      const { max, step: tick } = scale(Math.max(...totals, 1), H < 300 ? 3 : 4); const y = (v) => T + (H - T - B) * (1 - v / max);
      const bw = (W - L - R) / months.length, gap = Math.min(10, bw * 0.25);
      const step = Math.ceil(months.length / Math.max(1, Math.floor((W - L) / (W < 520 ? 46 : 58))));
      let out = '';
      for (let v = 0; v <= max + tick / 2; v += tick) {
        out += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)" stroke-width="${v ? 1 : 1.5}"/>`;
        out += `<text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmtAxis(v))}</text>`;
      }
      months.forEach((m, i) => {
        const x = L + i * bw + gap / 2, w = bw - gap; let acc = 0;
        seriesKeys.forEach((k) => {
          const v = Math.max(0, valueOf(m, k)); if (!v) return;
          const y0 = y(acc + v), h = y(acc) - y0; acc += v;
          out += `<rect x="${x}" y="${y0}" width="${w}" height="${Math.max(0, h - 1)}" rx="2" fill="var(${STORE_VAR[k]})"><title>${esc(`${ymLabel(m)} ${LABELS[k] || k}: ${fmtTip(v)}`)}</title></rect>`;
        });
        if (totals[i] && (months.length <= 14 || i % step === 0)) out += `<text class="tot" x="${x + w / 2}" y="${y(totals[i]) - 6}" text-anchor="middle">${esc(fmtAxis(totals[i]))}</text>`;
        if (i % step === 0) out += `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${esc(ymShort(m))}</text>`;
      });
      s.innerHTML = out;
    };
    s._draw = draw; draw();
  }
  function lines(boxId, months, series) {
    const s = $(boxId).querySelector('svg');
    const draw = () => {
      const W = s.clientWidth, H = s.clientHeight; if (!W || !H) return;
      const L = W < 520 ? 44 : 62, R = 44, T = 14, B = 28;
      const { max, step: tick } = scale(Math.max(1, ...series.flatMap((se) => se.values)), 3);
      const x = (i) => L + (months.length < 2 ? (W - L - R) / 2 : (i * (W - L - R)) / (months.length - 1));
      const y = (v) => T + (H - T - B) * (1 - v / max);
      let out = '';
      for (let v = 0; v <= max + tick / 2; v += tick) { out += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${esc(man(v))}</text>`; }
      const step = Math.ceil(months.length / Math.max(1, Math.floor((W - L) / 58)));
      months.forEach((m, i) => { if (i % step === 0) out += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(ymShort(m))}</text>`; });
      series.forEach((se) => {
        out += `<polyline fill="none" stroke="${se.color}" stroke-width="2.5" points="${se.values.map((v, i) => `${x(i)},${y(v)}`).join(' ')}"/>`;
        se.values.forEach((v, i) => { out += `<circle cx="${x(i)}" cy="${y(v)}" r="3.5" fill="${se.color}"><title>${esc(`${ymLabel(months[i])} ${se.name}: ${won(v)}`)}</title></circle>`; });
        const lv = se.values[se.values.length - 1];
        out += `<text x="${x(months.length - 1) + 8}" y="${y(lv) + 4}" style="fill:${se.color};font-weight:700">${esc(se.name)}</text>`;
      });
      s.innerHTML = out;
    };
    s._draw = draw; draw();
  }
  const resizer = new ResizeObserver((entries) => { for (const e of entries) e.target.querySelector('svg')?._draw?.(); });

  // ---------------------------------------------------------------- 화면 그리기
  function render() {
    const months = range(), rs = filtered();
    store.set('royalty.start', st.start); store.set('royalty.end', st.end);
    const total = sum(rs, 'settle');
    const byMonth = groupBy(rs, (r) => r.ym);
    const mSettle = (m) => (byMonth.get(m) ? sum(byMonth.get(m), 'settle') : 0);
    const last = months[months.length - 1], prev = months[months.length - 2];
    const lastV = mSettle(last), prevV = prev ? mSettle(prev) : null;

    const dot = (ym) => `${ym.slice(0, 4)}.${+ym.slice(5)}`;
    $('finding').innerHTML = `${esc(dot(st.start))}–${esc(dot(st.end))} 정산액 <b>${esc(won(total))}</b>`;
    $('sub').textContent = `${months.length}개월 · ${[...st.stores].map((s) => LABELS[s]).join(' · ')} · 자료 기준 ${DATA.generated}`;
    const bookCount = new Set(rs.filter((r) => r.net > 0).map((r) => r.key)).size;
    $('kpis').innerHTML = [
      ['기간 순판매 수량', `${num(sum(rs, 'net'))}부`, ''],
      [`${ymLabel(last)} 정산액`, won(lastV), prevV == null ? '' : `전월 대비 ${lastV - prevV >= 0 ? '+' : ''}${num(lastV - prevV)}원`],
      ['월평균 정산액', won(total / Math.max(1, months.length)), ''],
      ['판매 도서 수', `${num(bookCount)}종`, ''],
    ].map(([l, v, e]) => `<div class="kpi"><span>${esc(l)}</span><strong>${esc(v)}</strong><em>${esc(e)}</em></div>`).join('');

    const cell = new Map();
    for (const r of rs) { const k = r.ym + '|' + r.store; cell.set(k, (cell.get(k) || 0) + r.settle); }
    stacked('fig-month', months, STORE_ORDER.filter((s) => st.stores.has(s)), (m, s) => cell.get(m + '|' + s) || 0, man, won);

    const byCh = (ch) => months.map((m) => sum((byMonth.get(m) || []).filter((r) => r.ch === ch), 'settle'));
    lines('fig-ch', months, [...st.chans].map((ch) => ({ name: CH[ch], color: ch === 'b2c' ? 'var(--ink)' : 'var(--accent)', values: byCh(ch) })));

    // 도서 순위·파레토
    const books = [...groupBy(rs, (r) => r.key).entries()].map(([k, l]) => ({ key: k, settle: sum(l, 'settle'), qty: sum(l, 'net') }))
      .sort((a, b) => b.settle - a.settle);
    const top = books.slice(0, 20), topMax = Math.max(1, top[0]?.settle || 1);
    $('h-books').textContent = `정산액 상위 ${top.length}종`;
    $('top-books').innerHTML = top.map((b) => `<button type="button" class="bar" data-key="${esc(b.key)}" title="${esc(title(b.key))}">
      <span class="lbl">${esc(title(b.key))}</span><span class="val">${esc(won(b.settle))}</span>
      <span class="track"><span class="fill" style="width:${((100 * Math.max(0, b.settle)) / topMax).toFixed(1)}%"></span></span></button>`).join('');
    let acc = 0; const abc = { A: [0, 0], B: [0, 0], C: [0, 0] };
    for (const b of books) { acc += b.settle; const share = total ? (100 * acc) / total : 100; const g = share <= 80 ? 'A' : share <= 95 ? 'B' : 'C'; abc[g][0]++; abc[g][1] += b.settle; }
    $('abc').innerHTML = `<table><thead><tr><th>등급</th><th>기준</th><th>도서 수</th><th>정산액</th></tr></thead><tbody>${[['A', '상위 80%'], ['B', '80~95%'], ['C', '나머지']]
      .map(([g, d]) => `<tr><td>${g}</td><td>${d}</td><td class="n">${num(abc[g][0])}</td><td class="n">${num(abc[g][1])}</td></tr>`).join('')}</tbody></table>`;

    // 도서 선택
    if (!books.some((b) => b.key === st.book)) st.book = books[0]?.key || '';   // 기본은 정산액 1위 도서
    BOOK_LIST = books; fillBookPick();
    renderBook(rs, months);

    // 서점·채널, 판매형태
    const sc = [...groupBy(rs, (r) => r.store + '|' + r.ch).entries()].map(([k, l]) => {
      const [s, ch] = k.split('|'); const g = sum(l, 'gross'), c = sum(l, 'cancel'), q = sum(l, 'net'), v = sum(l, 'settle'), li = sum(l, 'list');
      return { s, ch, g, c, q, v, rate: li ? (100 * v) / li : null, cr: g ? (100 * c) / g : null, unit: q ? v / q : null };
    }).sort((a, b) => STORE_ORDER.indexOf(a.s) - STORE_ORDER.indexOf(b.s) || a.ch.localeCompare(b.ch));
    $('store-table').innerHTML = `<table><thead><tr><th>서점</th><th>채널</th><th>정산액</th><th>비중(%)</th><th>판매</th><th>취소</th><th>순수량</th><th>정산단가</th><th>적용률(%)</th><th>취소율(%)</th></tr></thead><tbody>${sc.map((x) => `<tr>
      <td>${esc(LABELS[x.s])}</td><td>${CH[x.ch]}</td><td class="n">${num(x.v)}</td><td class="n">${total ? ((100 * x.v) / total).toFixed(1) : ''}</td>
      <td class="n">${num(x.g)}</td><td class="n">${num(x.c)}</td><td class="n">${num(x.q)}</td><td class="n">${x.unit == null ? '' : num(x.unit)}</td>
      <td class="n">${x.rate == null ? '' : x.rate.toFixed(1)}</td><td class="n">${x.cr == null ? '' : x.cr.toFixed(1)}</td></tr>`).join('')}
      <tr class="total"><td>합계</td><td></td><td class="n">${num(total)}</td><td class="n">100.0</td><td class="n">${num(sum(rs, 'gross'))}</td><td class="n">${num(sum(rs, 'cancel'))}</td><td class="n">${num(sum(rs, 'net'))}</td><td></td><td></td><td></td></tr></tbody></table>`;
    const kinds = [...new Set(rs.map((r) => r.kind))].sort((a, b) => Object.keys(KIND).indexOf(a) - Object.keys(KIND).indexOf(b));
    const ks = groupBy(rs, (r) => r.store + '|' + r.kind);
    $('kind-table').innerHTML = `<table><thead><tr><th>서점</th>${kinds.map((k) => `<th>${esc(KIND[k] || k)}</th>`).join('')}</tr></thead><tbody>${STORE_ORDER.filter((s) => st.stores.has(s)).map((s) => `<tr><td>${esc(LABELS[s])}</td>${kinds.map((k) => `<td class="n">${num(sum(ks.get(s + '|' + k) || [], 'settle'))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    $('foot').textContent = `정산액은 각 서점 정산 파일의 출판사 정산액 합계입니다. 북큐브(2026-11 계약 해지)는 제외했습니다. 자료 기준: ${DATA.generated}`;
  }

  // 도서 선택 목록: 정산액순(기본) 또는 도서명순(가나다·숫자 자연 정렬)
  const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });
  function fillBookPick() {
    const list = st.bookSort === 'title'
      ? BOOK_LIST.slice().sort((a, b) => collator.compare(title(a.key), title(b.key)))
      : BOOK_LIST;
    $('book-pick').innerHTML = list.map((b) => `<option value="${esc(b.key)}"${b.key === st.book ? ' selected' : ''}>${esc(title(b.key))} (${esc(won(b.settle))})</option>`).join('');
    for (const btn of $('book-sort').querySelectorAll('.chip')) btn.setAttribute('aria-pressed', btn.dataset.s === st.bookSort);
  }

  function renderBook(rs = filtered(), months = range()) {
    const one = rs.filter((r) => r.key === st.book);
    if (!one.length) { $('book-sum').textContent = '선택한 조건에 판매 내역이 없습니다.'; $('book-table').innerHTML = ''; return; }
    const isbn = st.book.startsWith('?') ? 'ISBN 미확인' : 'ISBN ' + st.book;
    $('book-sum').textContent = `${isbn} · 순판매 ${num(sum(one, 'net'))}부 · 정산액 ${won(sum(one, 'settle'))}`;
    const cell = new Map();
    for (const r of one) { const k = r.ym + '|' + r.store; cell.set(k, (cell.get(k) || 0) + r.net); }
    stacked('fig-book', months, STORE_ORDER.filter((s) => st.stores.has(s)), (m, s) => cell.get(m + '|' + s) || 0, (v) => num(v), (v) => `${num(v)}부`);
    $('book-table').innerHTML = reportTable(bookReport(one, months), months);
  }

  // ---------------------------------------------------------------- 내려받기 (아티팩트에서는 복사)
  const canDownload = CFG.mode !== 'file';
  function deliver(name, text, mime, what) {
    if (canDownload) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: mime + ';charset=utf-8' })); a.download = name;
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      $('copy-note').textContent = `${name} 파일을 내려받았습니다.`;
    } else {
      navigator.clipboard.writeText(text).then(
        () => { $('copy-note').textContent = `${what}을(를) 클립보드에 복사했습니다. 메모장·엑셀 등에 붙여 넣으세요.`; },
        () => { $('copy-note').textContent = '이 화면에서는 복사가 허용되지 않았습니다.'; });
    }
  }
  $('dl-tsv').addEventListener('click', () => {
    const head = ['월', '서점', '채널', '판매형태', 'ISBN', '도서명', '정가', '판매수량', '취소수량', '순수량', '정산액'];
    const body = filtered().map((r) => [r.ym, LABELS[r.store], CH[r.ch], KIND[r.kind] || r.kind, r.key.startsWith('?') ? '' : r.key,
      title(r.key), r.price, r.gross, r.cancel, r.net, r.settle].join('\t'));
    deliver(`ebook_sales_${st.start}_${st.end}.tsv`, [head.join('\t'), ...body].join('\n'), 'text/tab-separated-values', 'TSV');
  });
  $('dl-report').addEventListener('click', () => {
    const months = range(), rs = filtered();
    const books = [...groupBy(rs, (r) => r.key).entries()].map(([k, l]) => ({ k, l, v: sum(l, 'settle') })).sort((a, b) => b.v - a.v);
    const page = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>전자책 인세 정산 보고서 ${st.start} ~ ${st.end}</title>
<style>body{font:14px/1.5 "Malgun Gothic",sans-serif;margin:24px}table{border-collapse:collapse;margin-bottom:24px}th,td{border:1px solid #ccc;padding:4px 8px;white-space:nowrap}th{background:#f3f4f6}td.n{text-align:right}tr.total td{font-weight:700;background:#f3f4f6}h2{font-size:16px;margin:28px 0 8px}</style></head><body>
<h1>전자책 인세 정산 보고서 ${esc(st.start)} ~ ${esc(st.end)}</h1><p>도서 ${books.length}종 · 정산액 합계 ${esc(won(sum(rs, 'settle')))} · 자료 기준 ${esc(DATA.generated)}</p>
${books.map((b) => `<h2>${esc(title(b.k))}${b.k.startsWith('?') ? '' : ' <small>' + esc(b.k) + '</small>'}</h2>${reportTable(bookReport(b.l, months), months)}`).join('')}
<p>수량은 판매 − 취소(환불) 순수량, 정산단가 = 정산액 ÷ 수량, 적용률 = 정산액 ÷ (정가 × 수량). B2BC는 B2B에 합쳐 표시.</p></body></html>`;
    deliver(`royalty_report_${st.start}_${st.end}.html`, page, 'text/html', `보고서 HTML(${books.length}종)`);
  });
  if (!canDownload) { $('dl-tsv').textContent = '원본 TSV 복사'; $('dl-report').textContent = '전체 도서 보고서 복사'; }

  // ---------------------------------------------------------------- 필터
  function setupFilters() {
    const opts = (list, sel) => list.slice().reverse().map((m) => `<option value="${m}"${m === sel ? ' selected' : ''}>${ymLabel(m)}</option>`).join('');
    const sync = () => { $('start').innerHTML = opts(MONTHS.filter((m) => m <= st.end), st.start); $('end').innerHTML = opts(MONTHS.filter((m) => m >= st.start), st.end); };
    sync();
    $('start').addEventListener('change', (e) => { st.start = e.target.value; sync(); render(); });
    $('end').addEventListener('change', (e) => { st.end = e.target.value; sync(); render(); });
    const chip = (id, items, set, color) => {
      $(id).innerHTML = items.map(([k, l]) => `<button type="button" class="chip" data-k="${k}" aria-pressed="${set.has(k)}">${color ? `<i style="background:var(${color(k)})"></i>` : ''}${esc(l)}</button>`).join('');
      $(id).addEventListener('click', (e) => {
        const b = e.target.closest('.chip'); if (!b) return;
        const k = b.dataset.k; if (set.has(k) && set.size === 1) return;   // 하나는 남긴다
        set.has(k) ? set.delete(k) : set.add(k); b.setAttribute('aria-pressed', set.has(k)); render();
      });
    };
    chip('store-chips', STORE_ORDER.map((s) => [s, LABELS[s] || s]), st.stores, (k) => STORE_VAR[k]);
    chip('ch-chips', Object.entries(CH), st.chans);
    $('book-pick').addEventListener('change', (e) => { st.book = e.target.value; renderBook(); });
    $('book-sort').addEventListener('click', (e) => {
      const b = e.target.closest('.chip'); if (!b || b.dataset.s === st.bookSort) return;
      st.bookSort = b.dataset.s; store.set('royalty.bookSort', st.bookSort); fillBookPick();   // 선택한 도서는 그대로
    });
    $('top-books').addEventListener('click', (e) => {
      const b = e.target.closest('.bar'); if (!b) return;
      st.book = b.dataset.key; $('book-pick').value = st.book; renderBook(); $('book').scrollIntoView({ behavior: 'smooth' });
    });
    for (const id of ['fig-month', 'fig-ch', 'fig-book']) resizer.observe($(id));
  }

  async function start() {
    try {
      const d = CFG.mode === 'supabase' ? await loadSupabase() : await fetchWithProgress(CFG.dataUrl || 'data.json');
      if (!d) return;
      ingest(d);
      document.body.classList.remove('auth');
      $('loading').hidden = true; $('login').hidden = true;
      $('app').hidden = false; $('main').hidden = false; $('acts').hidden = false;
      setupFilters(); render();
    } catch (err) {
      $('loading').textContent = '자료를 불러오지 못했습니다: ' + err.message;
    }
  }
  start();
}
