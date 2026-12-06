// 共通基盤: KanjiVGストローク取得/描画、PDF生成・印刷、1ページ収め、丸数字、タブ切替。
// renshu-sheet/script.js のロジックをほぼそのまま移植し、ページ向き(縦/横)を引数化して汎用化している。
(() => {
  const KVG_BASE = "https://cdn.jsdelivr.net/gh/KanjiVG/kanjivg/kanji/";
  const kvgCache = new Map(); // char -> Promise<{viewBox, paths:[d...], numbers:[{transform,label}]} | null>

  function charToHex(ch) {
    return ch.codePointAt(0).toString(16).padStart(5, "0");
  }

  function isKanji(ch) {
    return /[一-鿿㐀-䶿]/.test(ch);
  }

  function isHiragana(ch) {
    return /[぀-ゟ]/.test(ch);
  }

  // Promise自体を同期的にすぐキャッシュすることで、同じ文字への短時間の重複fetchを防ぐ
  // (renshu-sheetで、重複fetchのどちらかが原因不明に失敗する問題があったための対策を踏襲)。
  // 取得順: ①同一サイト内の同梱データ(../renshu-sheet/strokes/*.json。練習シートと共用) →
  // ②複数CDNのKanjiVG(3回まで再試行)。全て失敗した場合のみnullを返し、その失敗は
  // キャッシュしない(次回の描画で再挑戦する。renshu-sheetと同じ対策)。
  const LOCAL_STROKE_DIR = "../renshu-sheet/strokes/";
  const KVG_SOURCES = [
    KVG_BASE,
    "https://raw.githubusercontent.com/KanjiVG/kanjivg/master/kanji/",
    "https://fastly.jsdelivr.net/gh/KanjiVG/kanjivg/kanji/",
  ];

  async function fetchLocalStroke(ch) {
    try {
      const res = await fetch(`${LOCAL_STROKE_DIR}${charToHex(ch)}.json`);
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

  // 文字1つを「うすいグレーの手本」としてcontainerへ描画する。KVG取得成功時はストローク、
  // 失敗時はプレーンテキスト(masu-char)のままにする。呼び出し側はcontainer内に
  // 先にmasu-char(プレーンテキスト)を用意しておくこと。
  function renderModelChar(container, ch, opts) {
    const small = !!(opts && opts.small);
    const showNumbers = isKanji(ch);
    fetchKvg(ch).then((data) => {
      if (!data) return;
      const charEl = container.querySelector(".masu-char");
      if (charEl) charEl.remove();
      const wrap = document.createElement("div");
      wrap.className = "masu-stroke" + (small ? " masu-stroke-small" : "");
      wrap.appendChild(buildStrokeSvg(data, showNumbers));
      container.appendChild(wrap);
    });
  }

  // 漢字→読み(カタカナ)の自動推定。kuromoji.js(形態素解析)の辞書構築・実行は重い同期処理で、
  // メインスレッドで行うとページが固まって見えるため、専用のWeb Workerに完全に切り出す。
  // あくまで手入力の手間を減らすための下書き用途で、精度の保証はしない(呼び出し側で修正可能にする)。
  let worker = null;
  let nextRequestId = 1;
  const pendingRequests = new Map();

  function getWorker() {
    if (worker) return worker;
    worker = new Worker("kuromoji-worker.js");
    worker.onmessage = (e) => {
      const { id, tokens } = e.data;
      const resolve = pendingRequests.get(id);
      if (resolve) {
        resolve(tokens || []);
        pendingRequests.delete(id);
      }
    };
    worker.onerror = () => {
      pendingRequests.forEach((resolve) => resolve([]));
      pendingRequests.clear();
    };
    return worker;
  }

  // textをまとめて形態素解析し、[{surface, reading}, ...] を返す。
  // 1文字ずつ個別に引くと単語としての文脈を失う(「興味」の「味」だけを見ると
  // 「あじ」になる等)ため、呼び出し側は意味のあるまとまり単位でこれを呼ぶこと。
  function guessReadingTokens(text) {
    return new Promise((resolve) => {
      try {
        const w = getWorker();
        const id = nextRequestId++;
        pendingRequests.set(id, resolve);
        w.postMessage({ id, text });
      } catch (e) {
        resolve([]);
      }
    });
  }

  // カタカナの読みを「モーラ(拍)」単位に分割する。拗音(ゃゅょ等)や長音(ー)は
  // 直前のモーラにくっつける(例: "キョウミ" → ["キョ","ウ","ミ"])。
  const SMALL_KANA = new Set(["ァ", "ィ", "ゥ", "ェ", "ォ", "ャ", "ュ", "ョ", "ヮ", "ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "ゃ", "ゅ", "ょ", "ゎ"]);
  function splitMorae(text) {
    const chars = Array.from(text || "");
    const morae = [];
    chars.forEach((ch) => {
      if ((ch === "ー" || SMALL_KANA.has(ch)) && morae.length > 0) {
        morae[morae.length - 1] += ch;
      } else {
        morae.push(ch);
      }
    });
    return morae;
  }

  // 与えられたモーラ列を、weights(各文字のおおよその音の長さ)の比率でN個に分配する。
  // 例: モーラ["キョ","ウ","ミ"](3), weights=[2,2] → ["キョウ","ミ"]
  // weightsにnull(単独では読みが取れず長さ不明の文字)が混ざる場合は、既知分の
  // モーラ数を差し引いた残りを不明な文字どうしで均等に割る(不明な文字も含めて
  // 全体を比率配分すると、平均的な重みに引きずられて既知の文字の分配まで
  // ズレてしまうため)。
  function distributeMorae(morae, weights) {
    const n = weights.length;
    const knownSum = weights.reduce((sum, w) => sum + (w != null ? w : 0), 0);
    const unknownCount = weights.filter((w) => w == null).length;
    let counts;
    if (unknownCount > 0) {
      const remaining = Math.max(unknownCount, morae.length - knownSum);
      const base = Math.floor(remaining / unknownCount);
      let extra = remaining - base * unknownCount;
      counts = weights.map((w) => {
        if (w != null) return w;
        const c = base + (extra > 0 ? 1 : 0);
        if (extra > 0) extra -= 1;
        return Math.max(1, c);
      });
    } else {
      const totalWeight = knownSum || n;
      counts = weights.map((w) => Math.max(1, Math.round((w / totalWeight) * morae.length)));
    }
    let diff = morae.length - counts.reduce((a, b) => a + b, 0);
    let idx = n - 1;
    while (diff !== 0 && idx >= 0) {
      if (diff > 0) {
        counts[idx] += 1;
        diff -= 1;
      } else if (counts[idx] > 1) {
        counts[idx] -= 1;
        diff += 1;
      } else {
        idx -= 1;
      }
    }
    const result = [];
    let pos = 0;
    counts.forEach((c) => {
      result.push(morae.slice(pos, pos + c).join(""));
      pos += c;
    });
    return result;
  }

  // 各文字を単独でtokenizeした際の読みのモーラ数を、その文字のおおよその
  // 「音の長さ」の目安として使う(読みの中身自体は不正確な場合があっても、
  // 長さはそれなりに参考になることが多い)。単独では未知語になり読みが
  // 取れない文字(「以」等、接続語的な漢字に多い)はnullのまま返す。
  // ここを他の文字の平均モーラ数で埋めてしまうと、実際には短い(1モーラ程度の)
  // ことが多い未知語の文字が過大に見積もられ、既知の文字の分配までズレる
  // (例:「以降」で降=2モーラのところ平均2で埋めた「以」と半分ずつになり、
  // 「以→イコ」「降→ウ」のように誤る)ため、不明なものは呼び出し側
  // (distributeMorae)で「残りのモーラ数を均等に割る」形で扱う。
  async function guessMoraCountsForChars(chars) {
    const raw = [];
    for (const ch of chars) {
      const tokens = await guessReadingTokens(ch);
      const reading = tokens.length > 0 ? tokens[0].reading || "" : "";
      const count = splitMorae(reading).length;
      raw.push(count > 0 ? count : null);
    }
    return raw;
  }

  // --- 漢字ごとの音訓辞書による読みの区切り補正 ---
  // 形態素の読み全体(「未来→ミライ」)を文字ごとに分けるとき、各漢字単独の読みの長さだけで
  // 比率配分すると「ミラ|イ」のように境目がずれる。kanji-readings.json(学年漢字・常用漢字の
  // 音読み/訓読みの語幹)を使い、全ての区切り方を列挙して「各文字の既知の読みと一致する数」が
  // 最大のものを選ぶ。連濁(ハ→バ)・促音化(ガク→ガッ)の変形も一致とみなす。
  let readingDictPromise = null;
  function loadReadingDict() {
    if (!readingDictPromise) {
      readingDictPromise = fetch("kanji-readings.json")
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({}));
    }
    return readingDictPromise;
  }

  const DAKUTEN = { カ: "ガ", キ: "ギ", ク: "グ", ケ: "ゲ", コ: "ゴ", サ: "ザ", シ: "ジ", ス: "ズ", セ: "ゼ", ソ: "ゾ",
    タ: "ダ", チ: "ヂ", ツ: "ヅ", テ: "デ", ト: "ド", ハ: "バ", ヒ: "ビ", フ: "ブ", ヘ: "ベ", ホ: "ボ" };
  const HANDAKUTEN = { ハ: "パ", ヒ: "ピ", フ: "プ", ヘ: "ペ", ホ: "ポ" };

  // その漢字の「あり得る読み」の集合(連濁・促音化の変形を含む)を返す。
  function candidateReadings(info) {
    const set = new Set();
    if (!info) return set;
    const base = [...(info[0] ? info[0].split("/") : []), ...(info[1] ? info[1].split("/") : [])];
    base.forEach((r) => {
      if (!r) return;
      set.add(r);
      const first = r[0];
      if (DAKUTEN[first]) set.add(DAKUTEN[first] + r.slice(1));
      if (HANDAKUTEN[first]) set.add(HANDAKUTEN[first] + r.slice(1));
      const last = r[r.length - 1];
      if (r.length >= 2 && "クツキチ".includes(last)) {
        set.add(r.slice(0, -1) + "ッ");
        if (DAKUTEN[first]) set.add(DAKUTEN[first] + r.slice(1, -1) + "ッ");
        if (HANDAKUTEN[first]) set.add(HANDAKUTEN[first] + r.slice(1, -1) + "ッ");
      }
    });
    return set;
  }

  // morae(読みのモーラ配列)をn個に区切る全ての方法を列挙し、辞書との一致数が最大の
  // 区切りを返す。一致数が同点なら、従来の比率配分(fallback)に最も近いものを選ぶ。
  // 辞書で全く判断できない(全文字が辞書に無い)場合はnullを返し、従来の配分に任せる。
  function splitByDictionary(morae, segChars, dict, fallback) {
    const n = segChars.length;
    if (morae.length < n || n > 5) return null;
    const cands = segChars.map((ch) => candidateReadings(dict[ch]));
    if (cands.every((c) => c.size === 0)) return null;
    let best = null;
    let bestScore = -1;
    const parts = [];
    function rec(start, k) {
      if (k === n - 1) {
        parts.push(morae.slice(start).join(""));
        evaluate();
        parts.pop();
        return;
      }
      for (let end = start + 1; end <= morae.length - (n - 1 - k); end++) {
        parts.push(morae.slice(start, end).join(""));
        rec(end, k + 1);
        parts.pop();
      }
    }
    function evaluate() {
      let score = 0;
      parts.forEach((p, i) => { if (cands[i].has(p)) score += 10; });
      parts.forEach((p, i) => { if (p === fallback[i]) score += 1; }); // 同点時は従来の配分に近い方を優先
      if (score > bestScore) {
        bestScore = score;
        best = parts.slice();
      }
    }
    rec(0, 0);
    return best;
  }

  // 文字配列(1単語ぶん)を受け取り、各文字位置に対応する読みの配列を返す。
  // ひらがな(送り仮名)はそのまま、それ以外は「連続する非ひらがなのまとまり」ごとに
  // まとめてtokenizeする(1文字ずつ個別に引くと「興味」の「味」だけを見て
  // 「あじ」と誤読するため)。形態素の文字数と読みの文字数が一致すれば1文字ずつ、
  // 一致しなければ(「興味→キョウミ」のように)モーラ単位で各文字の音の長さの
  // 比率に応じて分配する(「興→キョウ」「味→ミ」のように)。
  //
  // 送り仮名つきの単語(「座った」等)は、漢字だけを切り出して解析すると文脈を失い、
  // 音読みになってしまう(「座」→「ザ」。正しくは訓読みの「スワ」)。そのため、まず単語全体を
  // 解析し、各形態素の読みから送り仮名ぶん(「座っ」の「ッ」等)を差し引いて漢字部分の読みだけを
  // 取り出す。うまく対応づけできなかった場合のみ、従来の「漢字のまとまりごと」の方法に戻す。
  const toKatakana = (s) => (s || "").replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));

  // 漢字(非ひらがな)のまとまり1つぶんの読みを、1文字ずつに分配する。
  async function assignRunReadings(runChars, runReading) {
    if (!runReading) return runChars.map(() => "");
    if (runChars.length === 1) return [runReading];
    const readingChars = Array.from(runReading);
    if (runChars.length === readingChars.length) return readingChars;
    const morae = splitMorae(runReading);
    const weights = await guessMoraCountsForChars(runChars);
    const fallback = distributeMorae(morae, weights);
    const dict = await loadReadingDict();
    return splitByDictionary(morae, runChars, dict, fallback) || fallback;
  }

  // 1つの形態素(表層形surface、カタカナ読みreading)から、各文字の読みを求める。
  // ひらがなの文字はそのまま。漢字のまとまりの読みは、後続の送り仮名の位置でreadingを区切って得る。
  async function readingsForToken(surfaceChars, reading) {
    const out = new Array(surfaceChars.length).fill("");
    // 表層形を「ひらがな/それ以外」の連続ごとの区間に分ける
    const segs = [];
    surfaceChars.forEach((ch, idx) => {
      const h = isHiragana(ch);
      const last = segs[segs.length - 1];
      if (last && last.h === h) last.idx.push(idx);
      else segs.push({ h, idx: [idx] });
    });
    const R = toKatakana(reading);
    let ptr = 0;
    for (let s = 0; s < segs.length; s++) {
      const seg = segs[s];
      const text = seg.idx.map((k) => surfaceChars[k]).join("");
      if (seg.h) {
        seg.idx.forEach((k) => { out[k] = surfaceChars[k]; });
        const hk = toKatakana(text);
        if (R.startsWith(hk, ptr)) ptr += hk.length;
        continue;
      }
      let runReading;
      const next = segs[s + 1];
      if (next) {
        const hk = toKatakana(next.idx.map((k) => surfaceChars[k]).join(""));
        const isFinal = s + 1 === segs.length - 1;
        let at = -1;
        if (isFinal) {
          if (R.endsWith(hk) && R.length - hk.length > ptr) at = R.length - hk.length;
        } else {
          at = R.indexOf(hk, ptr + 1);
        }
        if (at < 0) return null; // 対応づけ失敗 → 呼び出し側で従来方式に戻す
        runReading = R.slice(ptr, at);
        ptr = at;
      } else {
        runReading = R.slice(ptr);
        ptr = R.length;
      }
      const runChars = seg.idx.map((k) => surfaceChars[k]);
      const parts = await assignRunReadings(runChars, runReading);
      seg.idx.forEach((k, n) => { out[k] = parts[n] || ""; });
    }
    return out;
  }

  async function guessReadingsForChars(chars) {
    if (chars.some((ch) => !isHiragana(ch)) && chars.some(isHiragana)) {
      // 送り仮名を含む単語は、全体を解析して文脈つきで読みを求める。
      const tokens = await guessReadingTokens(chars.join(""));
      const surfaces = tokens.map((t) => t.surface || "").join("");
      if (tokens.length > 0 && surfaces === chars.join("")) {
        const readings = new Array(chars.length).fill("");
        let offset = 0;
        let ok = true;
        for (const t of tokens) {
          const segChars = Array.from(t.surface || "");
          if (segChars.length === 0) continue;
          const part = await readingsForToken(segChars, t.reading || "");
          if (!part) { ok = false; break; }
          part.forEach((r, k) => { readings[offset + k] = r; });
          offset += segChars.length;
        }
        if (ok) return readings;
      }
    }
    return guessReadingsByRuns(chars);
  }

  async function guessReadingsByRuns(chars) {
    const readings = new Array(chars.length).fill("");
    let i = 0;
    while (i < chars.length) {
      if (isHiragana(chars[i])) {
        readings[i] = chars[i];
        i += 1;
        continue;
      }
      let j = i;
      while (j < chars.length && !isHiragana(chars[j])) j += 1;
      const runChars = chars.slice(i, j);
      const runText = runChars.join("");
      const tokens = await guessReadingTokens(runText);
      let offset = i;
      for (const t of tokens) {
        const segChars = Array.from(t.surface || "");
        const segReadingChars = Array.from(t.reading || "");
        if (segChars.length === 0) {
          continue;
        } else if (segChars.length === 1) {
          // 1文字の形態素は、読みが複数文字(複数モーラ)でもそのまま丸ごと割り当てる。
          // segReadingChars[0]だけを取ると「窓(マド)」が「マ」に切り詰められてしまう。
          readings[offset] = t.reading || "";
        } else if (segChars.length === segReadingChars.length) {
          segChars.forEach((ch, k) => { readings[offset + k] = segReadingChars[k] || ""; });
        } else {
          const morae = splitMorae(t.reading || "");
          const weights = await guessMoraCountsForChars(segChars);
          const fallback = distributeMorae(morae, weights);
          const dict = await loadReadingDict();
          const parts = splitByDictionary(morae, segChars, dict, fallback) || fallback;
          parts.forEach((p, k) => { readings[offset + k] = p; });
        }
        offset += segChars.length;
      }
      i = j;
    }
    return readings;
  }

  // 縦書き表示: CSSの writing-mode: vertical-rl はPDF化に使うhtml2canvasで
  // 正しく描画されない(PC上のプレビューでは縦書きに見えても、PDF化すると
  // 横書きになってしまう)ため、CSSのwriting-modeには頼らず、1文字ずつ
  // 要素に分けてflex-direction:columnで縦に積むことで縦書きを再現する。
  function buildVerticalText(text, className) {
    const wrap = document.createElement("div");
    wrap.className = "kd-vertical-text" + (className ? " " + className : "");
    Array.from(text || "").forEach((ch) => {
      const charEl = document.createElement("div");
      charEl.className = "kd-vertical-text-char";
      charEl.textContent = ch;
      wrap.appendChild(charEl);
    });
    return wrap;
  }

  // 読み入力欄は「興味→キョウミ」のような複数文字の読みが1つの欄に入ることがあるため、
  // 内容に応じて幅を伸ばす。文字数の概算ではなく、実際のフォントでの描画幅を
  // canvasで計測して決める(全角カタカナの文字幅は概算だと誤差が出て見切れやすいため)。
  // 最小幅は既存のデザインに合わせて64pxのまま。
  let measureCanvas = null;
  function autoSizeYomiInput(inp) {
    const text = inp.value || inp.placeholder || "";
    if (!measureCanvas) measureCanvas = document.createElement("canvas");
    const ctx = measureCanvas.getContext("2d");
    const cs = getComputedStyle(inp);
    ctx.font = `${cs.fontSize} ${cs.fontFamily}`;
    const textWidth = ctx.measureText(text).width;
    inp.style.width = Math.max(64, Math.ceil(textWidth) + 28) + "px";
  }

  function circledNumber(n) {
    if (n >= 1 && n <= 20) return String.fromCodePoint(0x2460 + n - 1); // ①..⑳
    return `(${n})`;
  }

  // 用紙の印刷可能領域はプリンタ環境によってA4の規定サイズより狭くなることがあるため、
  // 実際のコンテンツ高さを測って収まらない場合のみ zoom で縮小し、必ず1ページに収める。
  function fitPageToOnePage(pageEl) {
    const inner = pageEl.querySelector(".page-inner");
    if (!inner) return;
    inner.style.zoom = 1;
    const cs = getComputedStyle(pageEl);
    const paddingV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const paddingH = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const SAFETY_RATIO = 0.95;
    const availableHeight = (pageEl.clientHeight - paddingV) * SAFETY_RATIO;
    const availableWidth = (pageEl.clientWidth - paddingH) * SAFETY_RATIO;
    const innerHeight = inner.scrollHeight;
    const innerWidth = inner.scrollWidth;
    const scaleH = innerHeight > availableHeight && availableHeight > 0 ? availableHeight / innerHeight : 1;
    const scaleW = innerWidth > availableWidth && availableWidth > 0 ? availableWidth / innerWidth : 1;
    const scale = Math.min(scaleH, scaleW);
    if (scale < 1) inner.style.zoom = scale;
  }

  function fitAllPages(previewEl) {
    previewEl.querySelectorAll(".sheet-page").forEach(fitPageToOnePage);
  }

  // A4ぴったりのサイズだとSafariが@page margin:0を完全に尊重せず、内容量に関係なく
  // 用紙からあふれて2ページ目(ほぼ白紙)が生成されることがあるため、十分小さいサイズにする
  // (renshu-sheetで縦向きは実機検証済み。横向きの値は本アプリで新規に用意したもので、
  //  実機Safariでの確認がまだのため要注意)。
  // sheetW/sheetHはjsPDFの unit:"mm" 設定に合わせてmm単位で持つ(CSS側は20.5cm等のcm指定)。
  // 以前ここをcmの数値のままmmとして渡してしまい、PDF上で1/10サイズ(A4の中央に
  // 豆粒のように小さく)描画されるバグがあったため、必ずmm単位で統一する。
  const PAGE_CONFIG = {
    portrait: { orientation: "portrait", pdfW: 210, pdfH: 297, sheetW: 205, sheetH: 275 },
    landscape: { orientation: "landscape", pdfW: 297, pdfH: 210, sheetW: 285, sheetH: 195 },
  };

  async function buildPdfDoc(previewEl, pageConfig) {
    const pages = previewEl.querySelectorAll(".sheet-page");
    if (pages.length === 0) return null;
    fitAllPages(previewEl);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ unit: "mm", format: "a4", orientation: pageConfig.orientation });
    const offsetX = (pageConfig.pdfW - pageConfig.sheetW) / 2;
    const offsetY = (pageConfig.pdfH - pageConfig.sheetH) / 2;
    for (let i = 0; i < pages.length; i++) {
      const canvas = await html2canvas(pages[i], { scale: 2, backgroundColor: "#ffffff" });
      const imgData = canvas.toDataURL("image/jpeg", 0.92);
      if (i > 0) pdf.addPage();
      pdf.addImage(imgData, "JPEG", offsetX, offsetY, pageConfig.sheetW, pageConfig.sheetH);
    }
    return pdf;
  }

  // PDF生成後にwindow.open()を呼ぶと、iOS Safariは非同期処理を挟んだ後のwindow.open()を
  // ユーザー操作起因と認識せずブロックすることがあるため、クリック直後に空タブを同期的に開いておき、
  // PDFが出来上がってからそのタブのlocationを差し替える。
  async function savePdf(previewEl, pageConfig, filename, pdfBtn) {
    if (previewEl.querySelectorAll(".sheet-page").length === 0) {
      alert("内容を入力してください。");
      return;
    }
    const win = window.open("", "_blank");
    if (win) {
      win.document.write("<title>漢字書き取りドリル</title><p style='font-family:sans-serif;padding:20px;color:#666;'>PDFを生成中です…</p>");
    }
    const originalLabel = pdfBtn.textContent;
    pdfBtn.disabled = true;
    pdfBtn.textContent = "準備中...";
    try {
      const pdf = await buildPdfDoc(previewEl, pageConfig);
      const url = URL.createObjectURL(pdf.output("blob"));
      if (win) {
        win.location.href = url;
      } else {
        pdf.save(filename);
      }
      setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
    } catch (e) {
      if (win) win.close();
      fitAllPages(previewEl);
      window.print();
    } finally {
      pdfBtn.disabled = false;
      pdfBtn.textContent = originalLabel;
    }
  }

  // タブ切替: 3パターン分のinput-areaを常にDOMに保持したままhiddenで表示切替し、
  // #previewは1つを共有して切替のたびに現在パターンのrender()を呼び直す。
  function initTabs(patterns, previewEl, pageSizeStyleEl) {
    let current = patterns[0].key;

    function applyPageSizeRule() {
      const cfg = patterns.find((p) => p.key === current).pageConfig;
      pageSizeStyleEl.textContent = `@page { size: A4 ${cfg.orientation}; margin: 0; }`;
    }

    function switchTo(key) {
      current = key;
      patterns.forEach((p) => {
        p.tabBtn.classList.toggle("active", p.key === key);
        p.inputAreaEl.hidden = p.key !== key;
      });
      applyPageSizeRule();
      previewEl.innerHTML = "";
      patterns.find((p) => p.key === key).render();
    }

    patterns.forEach((p) => {
      p.tabBtn.addEventListener("click", () => switchTo(p.key));
    });

    applyPageSizeRule();
    return { switchTo, getCurrent: () => patterns.find((p) => p.key === current) };
  }

  window.KD = {
    isKanji,
    isHiragana,
    fetchKvg,
    buildStrokeSvg,
    renderModelChar,
    guessReadingTokens,
    guessReadingsForChars,
    autoSizeYomiInput,
    buildVerticalText,
    circledNumber,
    fitPageToOnePage,
    fitAllPages,
    PAGE_CONFIG,
    buildPdfDoc,
    savePdf,
    initTabs,
  };

  // Workerを早めに起動しておき、実際にユーザーが入力を始める頃には
  // 辞書構築(Worker内、メインスレッドとは無関係)が終わっている可能性を高める。
  const idle = window.requestIdleCallback || ((cb) => setTimeout(cb, 300));
  idle(() => { getWorker(); });
})();
