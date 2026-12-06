(() => {
  const TOTAL_SLOTS = 21;
  const PER_PAGE = 3;
  const MASU_PER_WORD = 9;
  const SENTENCE_ROWS = 25;

  const kvgCache = new Map(); // char -> Promise<{viewBox, paths:[d...], numbers:[{x,y,label}]} | null>
  // render()で描画されたストローク差し替え(fetch→DOM反映)のPromiseを集約する。
  // PDF化する前にこれを全て待たないと、iPhone等では未反映のままキャンバス化されるだけでなく、
  // 大量のfetch/DOM書き換えとhtml2canvasの重い処理が同時に走ってメインスレッドが詰まり、
  // フリーズの一因になっていたため、render()完了ごとに配列を張り替えて追跡する。
  let pendingStrokeRenders = [];

  const inputGroupsEl = document.getElementById("inputGroups");
  const previewEl = document.getElementById("preview");
  const pdfBtn = document.getElementById("pdfBtn");
  const clearBtn = document.getElementById("clearBtn");
  const kaiInputEl = document.getElementById("kaiInput");

  function buildInputUI() {
    inputGroupsEl.innerHTML = "";
    for (let g = 0; g < TOTAL_SLOTS / PER_PAGE; g++) {
      const group = document.createElement("div");
      group.className = "input-group";
      const h = document.createElement("h3");
      const start = g * PER_PAGE + 1;
      const end = start + PER_PAGE - 1;
      h.textContent = `${start}〜${end}`;
      group.appendChild(h);

      const row = document.createElement("div");
      row.className = "input-row";
      for (let i = 0; i < PER_PAGE; i++) {
        const slot = g * PER_PAGE + i + 1;
        const cell = document.createElement("div");
        cell.className = "input-cell";
        const label = document.createElement("label");
        label.textContent = slot;
        const input = document.createElement("input");
        input.type = "text";
        input.maxLength = 4;
        input.dataset.slot = String(slot);
        input.autocapitalize = "off";
        input.autocomplete = "off";
        cell.appendChild(label);
        cell.appendChild(input);
        row.appendChild(cell);
      }
      group.appendChild(row);
      inputGroupsEl.appendChild(group);
    }
  }

  function getWords() {
    const inputs = inputGroupsEl.querySelectorAll("input");
    const words = new Array(TOTAL_SLOTS).fill("");
    inputs.forEach((inp) => {
      const slot = Number(inp.dataset.slot) - 1;
      words[slot] = inp.value.trim();
    });
    return words;
  }

  function charToHex(ch) {
    return ch.codePointAt(0).toString(16).padStart(5, "0");
  }

  function isKanji(ch) {
    return /[一-鿿㐀-䶿]/.test(ch);
  }

  function isHiragana(ch) {
    return /[぀-ゟ]/.test(ch);
  }

  // 単語を「1マスに入れる文字の組」の配列に変換する。
  // 送り仮名(連続するひらがな)は2文字ずつペアにして1マスに収める。
  function buildBaseSlots(word) {
    const slots = [];
    let i = 0;
    while (i < word.length) {
      const ch = word[i];
      const nextCh = word[i + 1];
      if (isHiragana(ch) && nextCh && isHiragana(nextCh)) {
        slots.push([ch, nextCh]);
        i += 2;
      } else {
        slots.push([ch]);
        i += 1;
      }
    }
    return slots;
  }

  // 4文字の単語のみ、ひらがなペアでマス数を圧縮した分だけ単語を繰り返して
  // 9マスを使い切り、複数回練習できるようにする。それ以外の文字数は1マス1文字のまま。
  function buildCellSlots(word) {
    if (word.length !== 4) {
      return word.split("").map((ch) => [ch]);
    }
    const base = buildBaseSlots(word);
    if (base.length === 0) return [];
    const slots = [];
    while (slots.length + base.length <= MASU_PER_WORD) {
      slots.push(...base);
    }
    return slots;
  }

  // 9マスを使い切るために単語を繰り返す仕様上、同じ文字を短時間に複数回フェッチすることが
  // ある。fetchKvgが非同期処理の完了後にキャッシュへ書き込むと、同じ文字への2回目以降の
  // 呼び出しがキャッシュ未設定のうちに重複fetchしてしまい、そのどちらかが原因不明に失敗する
  // ことがあった。Promise自体を同期的にすぐキャッシュすることで重複fetchそのものを防ぐ。
  // 取得順: ①同一サイト内の同梱データ(strokes/*.json、最も確実で速い) → ②複数CDNのKanjiVG。
  // ②は一時的な失敗があるため3回まで再試行する。全て失敗した場合のみnullを返し、
  // その失敗はキャッシュしない(次回の描画で再挑戦する。以前は一度の失敗が永久に残り、
  // 「道・源・郵」などが毎回プレーンな文字表示+書き順なしになっていた)。
  const KVG_SOURCES = [
    "https://cdn.jsdelivr.net/gh/KanjiVG/kanjivg/kanji/",
    "https://raw.githubusercontent.com/KanjiVG/kanjivg/master/kanji/",
    "https://fastly.jsdelivr.net/gh/KanjiVG/kanjivg/kanji/",
  ];

  async function fetchLocalStroke(ch) {
    try {
      const res = await fetch(`strokes/${charToHex(ch)}.json`);
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.paths && data.paths.length ? data : null;
    } catch (e) {
      return null;
    }
  }

  function parseKvgSvg(text) {
    const doc = new DOMParser().parseFromString(text, "image/svg+xml");
    const source = doc.querySelector("svg");
    const pathGroup = source.querySelector('g[id^="kvg:StrokePaths_"]');
    const numberGroup = source.querySelector('g[id^="kvg:StrokeNumbers_"]');
    if (!pathGroup) throw new Error("parse-error");
    const viewBox = source.getAttribute("viewBox") || "0 0 109 109";
    const paths = Array.from(pathGroup.querySelectorAll("path")).map((p) => p.getAttribute("d"));
    const numbers = [];
    if (numberGroup) {
      numberGroup.querySelectorAll("text").forEach((t) => {
        numbers.push({ transform: t.getAttribute("transform"), label: t.textContent });
      });
    }
    return { viewBox, paths, numbers };
  }

  async function fetchRemoteStroke(ch) {
    const hex = charToHex(ch);
    for (let attempt = 0; attempt < 3; attempt++) {
      for (const base of KVG_SOURCES) {
        try {
          const res = await fetch(`${base}${hex}.svg`);
          if (!res.ok) continue;
          return parseKvgSvg(await res.text());
        } catch (e) { /* 次の取得先へ */ }
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    return null;
  }

  function fetchKvg(ch) {
    if (kvgCache.has(ch)) return kvgCache.get(ch);
    const promise = (async () => {
      // 互換漢字などの異体字コードは正規化した字でも試す(例: 﨑→崎)
      const variants = [ch];
      const nf = ch.normalize("NFKC");
      if (nf !== ch) variants.push(nf);
      for (const v of variants) {
        const local = await fetchLocalStroke(v);
        if (local) return local;
      }
      for (const v of variants) {
        const remote = await fetchRemoteStroke(v);
        if (remote) return remote;
      }
      kvgCache.delete(ch); // 失敗はキャッシュしない
      return null;
    })();
    kvgCache.set(ch, promise);
    return promise;
  }

  function buildStrokeSvg(data, showNumbers) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", data.viewBox);

    const pathLayer = document.createElementNS(ns, "g");
    pathLayer.setAttribute("fill", "none");
    pathLayer.setAttribute("stroke", "#CBCBCB");
    pathLayer.setAttribute("stroke-width", "3");
    pathLayer.setAttribute("stroke-linecap", "round");
    pathLayer.setAttribute("stroke-linejoin", "round");
    data.paths.forEach((d) => {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      pathLayer.appendChild(p);
    });

    svg.appendChild(pathLayer);

    if (showNumbers) {
      const numberLayer = document.createElementNS(ns, "g");
      numberLayer.setAttribute("fill", "#2E5395");
      numberLayer.setAttribute("font-size", "9");
      numberLayer.setAttribute("font-family", "sans-serif");
      data.numbers.forEach((n) => {
        const t = document.createElementNS(ns, "text");
        t.setAttribute("transform", n.transform);
        t.textContent = n.label;
        numberLayer.appendChild(t);
      });
      svg.appendChild(numberLayer);
    }

    return svg;
  }

  function buildSentenceCol() {
    const col = document.createElement("div");
    col.className = "sentence-col";
    const label = document.createElement("div");
    label.className = "sentence-label";
    label.textContent = "例文";
    col.appendChild(label);

    const grid = document.createElement("div");
    grid.className = "sentence-grid";
    for (let r = 0; r < SENTENCE_ROWS; r++) {
      const row = document.createElement("div");
      row.className = "sentence-row";
      for (let c = 0; c < 2; c++) {
        const cell = document.createElement("div");
        cell.className = "sentence-cell";
        row.appendChild(cell);
      }
      grid.appendChild(row);
    }
    col.appendChild(grid);
    return col;
  }

  function buildUnit(word, slotNumber) {
    const unit = document.createElement("div");
    unit.className = "unit";

    const practiceCol = document.createElement("div");
    practiceCol.className = "practice-col";

    const cellSlots = buildCellSlots(word);
    const isPairMode = word.length === 4;
    const charTargets = []; // { container, ch, small } : KVGロード後にストローク表示へ差し替える対象
    for (let i = 0; i < MASU_PER_WORD; i++) {
      const masu = document.createElement("div");
      masu.className = "masu";
      const slot = cellSlots[i];
      if (slot && slot.length === 2) {
        // 送り仮名のペアは縦書き(上下スタック)で1マスに収める
        masu.classList.add("masu-paired");
        slot.forEach((ch) => {
          const half = document.createElement("div");
          half.className = "masu-half";
          const charEl = document.createElement("div");
          charEl.className = "masu-char masu-char-half";
          charEl.textContent = ch;
          half.appendChild(charEl);
          masu.appendChild(half);
          charTargets.push({ container: half, ch, small: true });
        });
      } else if (slot && slot.length === 1) {
        const ch = slot[0];
        // ペア化できず1文字だけ残った送り仮名は、ペア表示と揃えて小さい文字・上寄せにする
        const isLoneKana = isPairMode && isHiragana(ch);
        const charEl = document.createElement("div");
        charEl.className = "masu-char" + (isLoneKana ? " masu-char-lone-kana" : "");
        charEl.textContent = ch;
        masu.appendChild(charEl);
        charTargets.push({ container: masu, ch, small: isLoneKana });
      }
      if (i === 0) {
        // masuはoverflow:hiddenなので、欄外に丸数字を出すためラッパーで囲む
        const wrap = document.createElement("div");
        wrap.className = "masu-slot-wrap";
        wrap.appendChild(masu);
        const slotLabel = document.createElement("div");
        slotLabel.className = "masu-slot-number";
        slotLabel.textContent = slotNumber;
        wrap.appendChild(slotLabel);
        practiceCol.appendChild(wrap);
      } else {
        practiceCol.appendChild(masu);
      }
    }
    unit.appendChild(practiceCol);
    unit.appendChild(buildSentenceCol());

    charTargets.forEach(({ container, ch, small }) => {
      const showNumbers = isKanji(ch); // 番号表示は漢字のみ。ひらがな等も同じ線の細さで統一する
      const p = fetchKvg(ch).then((data) => {
        if (!data) return; // 取得失敗時はプレーンな文字表示のまま
        const charEl = container.querySelector(".masu-char");
        if (charEl) charEl.remove();
        const wrap = document.createElement("div");
        wrap.className = "masu-stroke" + (small ? " masu-stroke-small" : "");
        wrap.appendChild(buildStrokeSvg(data, showNumbers));
        container.appendChild(wrap);
      });
      pendingStrokeRenders.push(p);
    });

    return unit;
  }

  function buildPage(words, pageIndex, totalPages) {
    const page = document.createElement("div");
    page.className = "sheet-page";

    const inner = document.createElement("div");
    inner.className = "page-inner";

    const header = document.createElement("div");
    header.className = "page-header";
    const title = document.createElement("div");
    title.textContent = `かんじ れんしゅう シート（${pageIndex + 1}/${totalPages}）`;
    const kai = kaiInputEl.value.trim();
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `名前：　　　　　　　　　　第${kai || "　　"}回　　日付：　　年　　月　　日`;
    header.appendChild(title);
    header.appendChild(meta);
    inner.appendChild(header);

    const body = document.createElement("div");
    body.className = "page-body";
    words.forEach((w, i) => body.appendChild(buildUnit(w, pageIndex * PER_PAGE + i + 1)));
    inner.appendChild(body);

    page.appendChild(inner);
    return page;
  }

  // 用紙の印刷可能領域はプリンタ環境によってA4の規定サイズより狭くなることがあるため、
  // 実際のコンテンツ高さを測って収まらない場合のみ縮小し、必ず1ページに収める。
  // (.sheet-page自体のサイズをA4ぴったりにしないことの説明はstyle.css参照)
  // 縮小には transform: scale() ではなく zoom を使う。transform は見た目だけを変える
  // ペイント時の効果でレイアウト上の占有サイズは縮まらないため、zoomの方がブラウザ間で
  // 一貫した挙動になる。
  function fitPageToOnePage(pageEl) {
    const inner = pageEl.querySelector(".page-inner");
    if (!inner) return;
    inner.style.zoom = 1;
    const cs = getComputedStyle(pageEl);
    const paddingV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    // Safari対策の主な余裕は.sheet-page自体のサイズ(style.css参照)で確保済みなので、
    // ここでの余裕は印刷フォントレンダリング等の微小な誤差を吸収する程度で十分。
    const SAFETY_RATIO = 0.95;
    const availableHeight = (pageEl.clientHeight - paddingV) * SAFETY_RATIO;
    const innerHeight = inner.scrollHeight;
    if (innerHeight > availableHeight && availableHeight > 0) {
      const scale = availableHeight / innerHeight;
      inner.style.zoom = scale;
    }
  }

  function fitAllPages() {
    previewEl.querySelectorAll(".sheet-page").forEach(fitPageToOnePage);
  }

  // スマホのSafari/Chromeはブラウザの印刷エンジン側の余白・スケール処理が機種ごとに
  // ばらつき、CSSだけでは確実に1ページに収めきれない。そのため、画面に表示している
  // シートをそのままラスタライズしてPDFへ直接書き出す(=ブラウザの印刷ページ処理を経由しない)
  // ことで、印刷結果を確実に同じレイアウトにする。
  const PDF_PAGE_W_MM = 210; // A4
  const PDF_PAGE_H_MM = 297; // A4
  const SHEET_W_MM = 205; // .sheet-pageのwidth(20.5cm)と一致させる
  const SHEET_H_MM = 275; // .sheet-pageのheight(27.5cm)と一致させる
  // scale:2だとページ数が多い(特に21問=7ページ)場合にcanvas生成の負荷が積み重なり、
  // iPhone(特に非力な機種)でメインスレッドが詰まってフリーズする実例があったため、
  // 印刷用途で許容できる範囲まで下げる。
  const PDF_RENDER_SCALE = 1.5;

  async function buildPdfDoc(onProgress) {
    const pages = previewEl.querySelectorAll(".sheet-page");
    if (pages.length === 0) return null;
    // KVGストロークのfetch→DOM反映(pendingStrokeRenders)が終わる前にキャンバス化すると、
    // ストロークが未反映のまま出力されるだけでなく、大量のfetch/DOM書き換えと
    // html2canvasの重い処理が同時に走ってメインスレッドが詰まる一因にもなっていたため、
    // 必ず全て完了させてから進める。
    await Promise.all(pendingStrokeRenders);
    fitAllPages();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait" });
    const offsetX = (PDF_PAGE_W_MM - SHEET_W_MM) / 2;
    const offsetY = (PDF_PAGE_H_MM - SHEET_H_MM) / 2;
    for (let i = 0; i < pages.length; i++) {
      if (onProgress) onProgress(i + 1, pages.length);
      const canvas = await html2canvas(pages[i], {
        scale: PDF_RENDER_SCALE,
        backgroundColor: "#ffffff",
        // html2canvasは非標準CSSプロパティのzoomを解釈できず、fitPageToOnePage()が
        // 縮小に使っているzoomを無視して等倍(縮小前の実寸)でレイアウトしてしまう。
        // .sheet-pageはoverflow指定がないため、縮小されるはずだった分だけ本来より
        // 大きなキャンバスを生成しようとし、ページ数が多いほど(複数枚印刷するほど)
        // 積み重なってiPhoneのメモリを圧迫しフリーズしていた。キャプチャ用に複製された
        // DOMだけzoomをtransform:scaleへ置き換えることで、画面表示用のzoomはそのままに
        // html2canvasにも正しい縮小サイズでレンダリングさせる。
        onclone: (_doc, clonedPage) => {
          const clonedInner = clonedPage.querySelector(".page-inner");
          if (!clonedInner) return;
          const z = parseFloat(clonedInner.style.zoom);
          if (z && z !== 1) {
            clonedInner.style.zoom = 1;
            clonedInner.style.transform = `scale(${z})`;
            clonedInner.style.transformOrigin = "top left";
          }
        },
      });
      const imgData = canvas.toDataURL("image/jpeg", 0.92);
      // canvasを使い終わったらすぐサイズを0にして参照を解放する。ページ数が多いと
      // iOS SafariはGCが追いつかずメモリ逼迫でタブごと落ちる(フリーズに見える)ことがある。
      canvas.width = 0;
      canvas.height = 0;
      if (i > 0) pdf.addPage();
      pdf.addImage(imgData, "JPEG", offsetX, offsetY, SHEET_W_MM, SHEET_H_MM);
      // 1ページ処理するごとにメインスレッドを1度解放し、描画やGCに余裕を与える
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return pdf;
  }

  // PDF生成後にwindow.open()を呼ぶと、iOS Safariは非同期処理(await)を挟んだ後の
  // window.open()をユーザー操作起因と認識せずポップアップとしてブロックしてしまう。
  // そのためクリック直後(非同期処理が始まる前)の時点でいったん空のタブを同期的に
  // 開いておき、PDFが出来上がってからそのタブのlocationをPDFに差し替える。
  // こうすることでPCでは毎回ダウンロードされる煩わしさがなくなり、タブで開くだけになる。
  async function savePdf() {
    if (previewEl.querySelectorAll(".sheet-page").length === 0) {
      alert("漢字や単語を入力してください。");
      return;
    }
    const win = window.open("", "_blank");
    if (win) {
      win.document.write("<title>漢字練習シート</title><p style='font-family:sans-serif;padding:20px;color:#666;'>PDFを生成中です…</p>");
    }
    const originalLabel = pdfBtn.textContent;
    pdfBtn.disabled = true;
    pdfBtn.textContent = "準備中...";
    try {
      const pdf = await buildPdfDoc((done, total) => {
        pdfBtn.textContent = `準備中(${done}/${total})...`;
      });
      const url = URL.createObjectURL(pdf.output("blob"));
      if (win) {
        win.location.href = url;
      } else {
        // ポップアップとして開けなかった場合はダウンロードにフォールバックする
        const kai = kaiInputEl.value.trim();
        pdf.save(`漢字練習シート${kai ? "_第" + kai + "回" : ""}.pdf`);
      }
      setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
    } catch (e) {
      if (win) win.close();
      // PDFライブラリが読み込めない場合(オフライン等)は従来の印刷方法にフォールバックする
      fitAllPages();
      window.print();
    } finally {
      pdfBtn.disabled = false;
      pdfBtn.textContent = originalLabel;
    }
  }

  function render() {
    pendingStrokeRenders = [];
    const words = getWords();
    let lastFilled = -1;
    words.forEach((w, i) => { if (w) lastFilled = i; });

    previewEl.innerHTML = "";
    if (lastFilled < 0) {
      const msg = document.createElement("p");
      msg.className = "no-print";
      msg.style.color = "#999";
      msg.style.padding = "20px";
      msg.textContent = "漢字や単語を入力すると、ここにプレビューが表示されます。";
      previewEl.appendChild(msg);
      return;
    }

    const totalPages = Math.ceil((lastFilled + 1) / PER_PAGE);
    for (let p = 0; p < totalPages; p++) {
      const pageWords = words.slice(p * PER_PAGE, p * PER_PAGE + PER_PAGE);
      previewEl.appendChild(buildPage(pageWords, p, totalPages));
    }
    requestAnimationFrame(fitAllPages);
  }

  let debounceTimer = null;
  function scheduleRender() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(render, 350);
  }

  buildInputUI();
  inputGroupsEl.addEventListener("input", scheduleRender);
  kaiInputEl.addEventListener("input", scheduleRender);
  pdfBtn.addEventListener("click", savePdf);
  // 入力した漢字を漢字書き取りドリル①(同一ドメインの../kakitori-sheet/)へ渡す。
  // localStorageに保存してからドリルを開くと、ドリル側が受け取って入力欄に反映する。
  document.getElementById("copyDrillBtn").addEventListener("click", () => {
    const words = getWords().filter((w) => w);
    if (words.length === 0) {
      alert("コピーする漢字が入力されていません。");
      return;
    }
    try {
      localStorage.setItem("kanjiTools.copyToDrill1", JSON.stringify({ words, at: Date.now() }));
    } catch (e) {
      alert("コピーに失敗しました（ブラウザの保存機能が使えません）。");
      return;
    }
    window.open("../kakitori-sheet/", "_blank");
  });
  clearBtn.addEventListener("click", () => {
    inputGroupsEl.querySelectorAll("input").forEach((inp) => { inp.value = ""; });
    render();
  });
  window.addEventListener("beforeprint", fitAllPages);
  window.addEventListener("resize", () => requestAnimationFrame(fitAllPages));

  render();
})();
