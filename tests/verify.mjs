import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { inflateSync } from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const INDEX_PATH = path.join(ROOT, "index.html");
const APP_JS_PATH = path.join(ROOT, "app.js");
const STYLES_PATH = path.join(ROOT, "styles.css");
const MANIFEST_PATH = path.join(ROOT, "data", "manifest.json");
const DB_PATH = path.join(ROOT, "data", "courses.db");

const results = [];
function test(name, fn) {
  results.push({ name, fn });
}

function findPython() {
  const candidates = [
    "C:\\Users\\shiro\\AppData\\Local\\Programs\\Python\\Python313\\python.exe",
    "C:\\Users\\shiro\\AppData\\Local\\Programs\\Python\\Python312\\python.exe",
    "C:\\Users\\shiro\\AppData\\Local\\Programs\\Python\\Python311\\python.exe",
    "/usr/bin/python3",
    "python3",
    "python",
  ];
  for (const exe of candidates) {
    if (exe.includes("\\") || exe.includes("/")) {
      if (fs.existsSync(exe)) return exe;
    } else {
      const probe = spawnSync(exe, ["-c", "import sqlite3; print('ok')"], { encoding: "utf8" });
      if (probe.status === 0 && probe.stdout.includes("ok")) return exe;
    }
  }
  return null;
}

function loadSemesterBundle(semId) {
  const bundlePath = path.join(ROOT, "data", "semesters", `${semId}.js`);
  assert.ok(fs.existsSync(bundlePath), `Missing semester bundle: ${bundlePath}`);
  const code = fs.readFileSync(bundlePath, "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox, { filename: bundlePath });
  return sandbox.window.__FJU_SEMESTERS__[semId];
}

// 1. Code & Schema Checks
test("前端與後端程式碼語法皆正確", () => {
  new vm.Script(fs.readFileSync(APP_JS_PATH, "utf8"), { filename: APP_JS_PATH });
  const py = findPython();
  if (py) {
    const res = spawnSync(
      py,
      [
        "-m",
        "py_compile",
        path.join(ROOT, "scripts", "sync_semester.py"),
        path.join(ROOT, "scripts", "sync_syllabi.py"),
        path.join(ROOT, "server.py"),
      ],
      { encoding: "utf8" }
    );
    assert.equal(res.status, 0, `Python compile failed: ${res.stderr}`);
  }
});

test("不得殘留舊的合併「資管資工」標籤或樣式", () => {
  const combined =
    fs.readFileSync(INDEX_PATH, "utf8") +
    fs.readFileSync(STYLES_PATH, "utf8") +
    fs.readFileSync(APP_JS_PATH, "utf8");
  for (const re of [/資管資工/, /資管／資工/, /\bcat-ext\b/, /\bt-ext\b/]) {
    assert.equal(re.test(combined), false, `Found forbidden pattern: ${re}`);
  }
});

// 2027-01-02: 三款 App（財務居 Fg、居鑑 Hg、選課居 Cg）主畫面圖示須統一視覺重心置中與留白比例
test("選課居主畫面圖示已依視覺重心置中且留白比例與系列一致", () => {
  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  }
  function opticalMetrics(file) {
    const buf = fs.readFileSync(file);
    const chunks = [];
    let colourType = 0, width = 0, height = 0;
    for (let at = 8; at < buf.length; ) {
      const len = buf.readUInt32BE(at);
      const type = buf.toString("ascii", at + 4, at + 8);
      if (type === "IHDR") {
        width = buf.readUInt32BE(at + 8);
        height = buf.readUInt32BE(at + 12);
        colourType = buf[at + 8 + 9];
      }
      if (type === "IDAT") chunks.push(buf.subarray(at + 8, at + 8 + len));
      at += 12 + len;
    }
    const bpp = colourType === 6 ? 4 : 3;
    const raw = inflateSync(Buffer.concat(chunks));
    const stride = width * bpp;
    const pixels = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)];
      const srcOff = y * (stride + 1) + 1;
      const dstOff = y * stride;
      for (let i = 0; i < stride; i++) {
        const x = raw[srcOff + i];
        const a = i >= bpp ? pixels[dstOff + i - bpp] : 0;
        const b = y > 0 ? pixels[dstOff - stride + i] : 0;
        const c = y > 0 && i >= bpp ? pixels[dstOff - stride + i - bpp] : 0;
        pixels[dstOff + i] =
          (filter === 0 ? x : filter === 1 ? x + a : filter === 2 ? x + b : filter === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c)) & 0xff;
      }
    }
    const bgR = pixels[0], bgG = pixels[1], bgB = pixels[2];
    let wSum = 0, xSum = 0, ySum = 0, minY = height, maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * bpp;
        const dist = Math.hypot(pixels[o] - bgR, pixels[o + 1] - bgG, pixels[o + 2] - bgB);
        if (dist > 18) {
          const w = dist - 18;
          wSum += w; xSum += x * w; ySum += y * w;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    return { optX: (xSum / wSum / width) * 100, optY: (ySum / wSum / height) * 100, fillH: ((maxY - minY) / height) * 100 };
  }
  for (const rel of ["icons/cg-apple-touch-icon.png", "icons/cg-icon-maskable-512.png"]) {
    const m = opticalMetrics(path.join(ROOT, rel));
    assert.ok(m.optX >= 48 && m.optX <= 52, `${rel} 水平視覺重心應在 48..52%，實際 ${m.optX.toFixed(1)}%`);
    assert.ok(m.optY >= 48 && m.optY <= 52, `${rel} 垂直視覺重心應在 48..52%，實際 ${m.optY.toFixed(1)}%`);
    assert.ok(m.fillH >= 66 && m.fillH <= 78, `${rel} 高度占比應在 66..78%，實際 ${m.fillH.toFixed(1)}%`);
  }
});

test("SQLite 資料庫與 manifest 收錄多個學期且筆數一致", () => {
  assert.ok(fs.existsSync(DB_PATH), "Missing data/courses.db");
  assert.ok(fs.existsSync(MANIFEST_PATH), "Missing data/manifest.json");
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  assert.ok(manifest.semesters.length >= 2, `Expected >=2 semesters, got ${manifest.semesters.length}`);

  const semIds = manifest.semesters.map((s) => s.semId);
  assert.ok(semIds.includes("115-2"), "Missing 115-2 semester");
  assert.ok(semIds.includes("115-1"), "Missing 115-1 semester");

  const py = findPython();
  if (py) {
    const q = spawnSync(
      py,
      [
        "-c",
        `import json, sqlite3; c = sqlite3.connect(r'${DB_PATH}'); ` +
          `print(json.dumps(dict(c.execute('SELECT sem_id, COUNT(*) FROM courses GROUP BY sem_id').fetchall())))`,
      ],
      { encoding: "utf8" }
    );
    assert.equal(q.status, 0, q.stderr);
    const dbCounts = JSON.parse(q.stdout);
    for (const s of manifest.semesters) {
      assert.equal(dbCounts[s.semId], s.totalCourses, `SQLite vs manifest mismatch for ${s.semId}`);
      assert.ok(s.totalCourses > 5000, `Unexpectedly low course count for ${s.semId}: ${s.totalCourses}`);
    }
  }
});

test("115-2 資管與資工課程完整收錄且分類精確（含雲端學程合開班）", () => {
  const s1152 = loadSemesterBundle("115-2");
  assert.equal(s1152.courses.length, 5643);

  const ids = new Set();
  for (const c of s1152.courses) {
    assert.equal(ids.has(c.id), false, `Duplicate course id: ${c.id}`);
    ids.add(c.id);
    assert.ok(c.name && c.code, `Missing name/code on ${c.id}`);
  }

  const dayIm = s1152.courses.filter(
    (c) => c.div === "D" && (c.dpt === "74" || (c.mainCode || c.code).slice(1, 3) === "74")
  );
  const dayCsie = s1152.courses.filter(
    (c) => c.div === "D" && (c.dpt === "51" || (c.mainCode || c.code).slice(1, 3) === "51")
  );
  assert.ok(dayIm.length >= 60, `Expected >=60 daytime IM courses, got ${dayIm.length}`);
  assert.ok(dayCsie.length >= 55, `Expected >=55 daytime CSIE courses, got ${dayCsie.length}`);

  const cloud = dayIm.find((c) => c.code === "DK28019411");
  assert.ok(cloud, "Missing DK28019411 under IM");
  assert.equal(cloud.mainCode, "D740219411");
  assert.equal(cloud.extCap, 5);
  assert.ok(cloud.shortWhat, "DK28019411 should retain its exact-code curated warning");

  // DK cross-listed section of 服務科學 must NOT inherit regular D740324500 curated note
  const dkSvc = dayIm.find((c) => c.code === "DK05024500");
  assert.ok(dkSvc, "Missing DK05024500");
  assert.equal(dkSvc.shortWhat, undefined, "DK05024500 must not inherit regular section curated note");

  const tele = dayCsie.find((c) => c.code === "D510118916");
  assert.ok(tele, "Missing D510118916 under CSIE");
  assert.equal(tele.extCap, 40);
  assert.equal(dayCsie.filter((c) => c.extCap > 0).length, 1);

  // Verify official 115-2 syllabi & grading weights + teacher reviews are populated
  const withGrading = s1152.courses.filter((c) => c.grading);
  const withReview = s1152.courses.filter((c) => c.sweet && c.sweet !== "未確認");
  assert.ok(withGrading.length >= 500, `Expected >=500 courses with official grading weights, got ${withGrading.length}`);
  assert.ok(withReview.length >= 100, `Expected >=100 courses with verified teacher reviews, got ${withReview.length}`);

  const svc = dayIm.find((c) => c.code === "D740324500");
  assert.ok(svc?.grading?.includes("30%"), `Expected official grading on D740324500, got ${svc?.grading}`);
  assert.ok(Array.isArray(svc?.gItems) && svc.gItems.length >= 3, "Expected structured gItems for visual grading bar");
  assert.equal(svc?.sweet, "中偏甜");

  // Verify 115-1 bundle also loads cleanly
  const s1151 = loadSemesterBundle("115-1");
  assert.equal(s1151.courses.length, 5577);
});

// 2. Real Browser + Local Server E2E Suite
function findBrowser() {
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function runBrowserAndServerSuite(screenshotDir) {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log("SKIP: Browser E2E suite (no Chrome/Edge executable found)");
    return { skipped: true };
  }

  const py = findPython();
  const serverPort = 18765 + Math.floor(Math.random() * 400);
  let serverProc = null;
  if (py) {
    serverProc = spawn(py, ["-X", "utf8", path.join(ROOT, "server.py"), "--port", String(serverPort)], {
      stdio: "ignore",
    });
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${serverPort}/api/health`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  let browserProc = null;
  let target = null;
  let lastStderr = "";
  for (let attempt = 0; attempt < 2 && !target?.webSocketDebuggerUrl; attempt++) {
    const cdpPort = 9222 + Math.floor(Math.random() * 1500);
    const profileDir = path.join(os.tmpdir(), `fju_course_picker_e2e_${cdpPort}_${attempt}`);
    fs.mkdirSync(profileDir, { recursive: true });
    lastStderr = "";
    browserProc = spawn(
      browserPath,
      [
        "--headless=new",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-extensions",
        "--disable-background-networking",
        "--no-first-run",
        "--no-default-browser-check",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        "--window-size=1440,900",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] }
    );
    browserProc.stderr?.on("data", (buf) => {
      if (lastStderr.length < 2000) lastStderr += buf.toString();
    });

    for (let i = 0; i < 60; i++) {
      if (browserProc.exitCode !== null) break;
      try {
        const resp = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const pages = await resp.json();
        target = pages.find((p) => p.type === "page");
        if (target?.webSocketDebuggerUrl) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!target?.webSocketDebuggerUrl) {
      try {
        browserProc.kill();
      } catch {}
    }
  }

  let ws;
  try {
    assert.ok(target?.webSocketDebuggerUrl, `Failed to connect to browser CDP: ${lastStderr.slice(0, 400)}`);

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    let msgId = 0;
    const pending = new Map();
    const consoleErrors = [];
    const pageExceptions = [];

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        pageExceptions.push(msg.params.exceptionDetails?.text || "Runtime exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(" "));
      }
    });

    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++msgId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const evalJs = async (expression) => {
      const res = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      }
      return res.result.value;
    };

    const setViewport = async (width, height, mobile = false) => {
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      });
    };

    const snap = async (filename) => {
      if (!screenshotDir) return;
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(screenshotDir, filename), Buffer.from(data, "base64"));
    };

    await send("Page.enable");
    await send("Runtime.enable");
    await setViewport(1440, 900);

    // Part A: Test direct file:// mode (offline zero-server opening!)
    await send("Page.navigate", { url: pathToFileURL(INDEX_PATH).href });
    await new Promise((r) => setTimeout(r, 600));
    await evalJs(`localStorage.clear(); location.reload();`);
    await new Promise((r) => setTimeout(r, 700));

    const fileInit = await evalJs(`window.__FJU_PICKER__.getState()`);
    assert.equal(fileInit.currentSemId, "115-2");
    assert.equal(fileInit.totalCourses, 5643);
    assert.equal(fileInit.lockedIds.length, 5, `Expected 5 auto-locked 115-2 required courses, got ${fileInit.lockedIds.length}`);

    // Test legacy v2 localStorage migration
    await evalJs(`
      localStorage.clear();
      localStorage.setItem('fju_115_2_ephy3_picker_v2', JSON.stringify({
        ids: ['req_lab_b', 'dept_comp_phy', 'ge_gender', 'ext_svc_sci'],
        dark: true,
        hideD1: true
      }));
      location.reload();
    `);
    await new Promise((r) => setTimeout(r, 700));
    const migrated = await evalJs(`window.__FJU_PICKER__.getState()`);
    for (const expectedId of ["D1R0331445B", "D1R0314885", "DDTV800752", "D740324500"]) {
      assert.ok(migrated.selectedIds.includes(expectedId), `Legacy migration missing ${expectedId}`);
    }

    // Part B: Reset cleanly and verify excluded 資工 & 全校, clean IM tab, search, SIS import, PNG export, and semester switch
    await evalJs(`localStorage.clear(); location.reload();`);
    await new Promise((r) => setTimeout(r, 700));

    // Verify ONLY the 5 requested category pills exist and exclude 精選, 資工, 全校
    const scopeCheck = await evalJs(`(() => {
      const segs = [...document.querySelectorAll('#catPills .seg')].map(b => b.dataset.filter + ':' + b.textContent.trim());
      const legend = document.querySelector('.legend').textContent;
      const meter = document.querySelector('.meter').textContent;
      const firstCardBrief = document.querySelector('.card .c-brief')?.textContent || '';
      return { segs, legend, meter, firstCardBrief };
    })()`);
    // Verify 選課居 brand title, Cg icon, favicon, apple-touch-icon, and manifest assets all load cleanly
    const iconCheck = await evalJs(`(() => {
      const logo = document.querySelector('.brand-logo');
      const h1 = document.querySelector('.brand h1');
      const fav = document.querySelector('link[rel="icon"]');
      const apple = document.querySelector('link[rel="apple-touch-icon"]');
      const man = document.querySelector('link[rel="manifest"]');
      return {
        title: document.title,
        h1: h1?.textContent.trim() || '',
        logoLoaded: !!(logo && logo.complete && logo.naturalWidth >= 96),
        favHref: fav?.getAttribute('href') || '',
        appleHref: apple?.getAttribute('href') || '',
        manHref: man?.getAttribute('href') || '',
      };
    })()`);
    assert.ok(iconCheck.title.startsWith("選課居"), `Expected page title starting with 選課居, got ${iconCheck.title}`);
    assert.equal(iconCheck.h1, "選課居");
    assert.equal(iconCheck.logoLoaded, true, "Cg brand logo failed to load");
    assert.ok(iconCheck.favHref.startsWith("icons/cg-icon-96.png"));
    assert.ok(iconCheck.appleHref.startsWith("icons/cg-apple-touch-icon.png"));
    assert.equal(iconCheck.manHref, "manifest.webmanifest");

    assert.deepEqual(scopeCheck.segs, [
      "req:必修",
      "dept:系選",
      "im:資管",
      "core:體英國",
      "ge:通識",
    ]);
    assert.equal(scopeCheck.legend.includes("資工"), false, "Legend should not show 資工");
    assert.equal(scopeCheck.legend.includes("其他系"), false, "Legend should not show 其他系");
    assert.equal(scopeCheck.meter.includes("資工"), false, "Topbar meter should not show 資工");
    assert.ok(
      scopeCheck.firstCardBrief.includes("在幹嘛：") &&
        scopeCheck.firstCardBrief.includes("配分：") &&
        scopeCheck.firstCardBrief.includes("老師給分："),
      `Card missing required 3 info rows: ${scopeCheck.firstCardBrief}`
    );

    // Ensure dark mode & select IM x2 + Lab A + Dept + GE + PE, inspect IM tab + visual grading bar
    const pickRes = await evalJs(`(() => {
      if (!document.body.classList.contains('dark')) document.getElementById('themeBtn').click();
      const p = window.__FJU_PICKER__;
      p.toggleCourse('D1R0331445A');
      p.toggleCourse('D741202492');
      p.toggleCourse('D740311885');
      p.toggleCourse('D1R0336194');
      p.toggleCourse('DPTT816265');
      p.toggleCourse('DAT6500009A');
      document.querySelector('[data-filter="im"]').click();
      const names = [...document.querySelectorAll('.card .c-name')].map(e => e.textContent.trim());
      const tags = [...document.querySelectorAll('.card .tag.t-im')].length;
      const cards = document.querySelectorAll('.card').length;
      const gradingBars = document.querySelectorAll('.card .g-bar').length;
      const noteText = document.querySelector('.filter-note')?.textContent.trim();
      const hasJunk = names.some(n => n.includes('資訊系統專題') || n.includes('導師時間') || n.includes('產業實習'));

      document.getElementById('hideUnaddableBtn').click();
      const rawCountText = document.getElementById('resultCount').textContent;
      document.getElementById('hideUnaddableBtn').click();

      return {
        total: document.getElementById('statTotal').textContent.trim(),
        dept: document.getElementById('statDept').textContent.trim(),
        im: document.getElementById('statIm').textContent.trim(),
        imWarn: document.getElementById('statIm').classList.contains('warn'),
        tips: document.getElementById('tipBar').textContent.trim(),
        imBlocks: document.querySelectorAll('.blk.cat-im').length,
        topbarOverflow: document.querySelector('.topbar').scrollWidth > document.querySelector('.topbar').clientWidth,
        tags, cards, gradingBars, noteText, hasJunk, rawCountText,
      };
    })()`);

    assert.equal(pickRes.total, "21 / 25 學分");
    assert.equal(pickRes.dept, "+2");
    assert.equal(pickRes.im, "+6");
    assert.equal(pickRes.imWarn, true);
    assert.ok(pickRes.tips.includes("外系（資管）超出剩餘 3 學分額度"));
    assert.equal(pickRes.imBlocks, 2);
    assert.equal(pickRes.topbarOverflow, false, "Topbar overflows at 1440px");
    assert.equal(pickRes.hasJunk, false, "IM tab leaked 資訊系統專題 / 導師時間 / 產業實習 by default");
    assert.ok(pickRes.cards >= 30 && pickRes.cards <= 45, `Expected clean addable IM count, got ${pickRes.cards}`);
    assert.equal(pickRes.gradingBars, 0, `Cards should not render unnecessary grading bar line, got ${pickRes.gradingBars}`);
    assert.ok(pickRes.tags >= pickRes.cards);
    assert.ok(pickRes.noteText.includes("資管系 115-2") && pickRes.noteText.includes("已自動排除 22 門"));
    assert.equal(pickRes.noteText.includes("資工"), false, "IM note should not mention 資工");
    assert.ok(pickRes.rawCountText.includes("62") || pickRes.rawCountText.includes("65"), `Expected raw DB count when toggled off: ${pickRes.rawCountText}`);
    await new Promise((r) => setTimeout(r, 240));
    await snap("v6_desktop_dark_im_1440.png");

    // Verify ALL 11 <select> elements are upgraded to Apple custom pickers (zero native white boxes or double arrows)
    const desktopSelectAudit = await evalJs(`(() => {
      const sels = [...document.querySelectorAll('select')];
      const allHidden = sels.every(s => s.classList.contains('native-select-hidden'));
      const triggers = sels.map(s => document.querySelector('.apple-select-btn[data-for-select="' + s.id + '"]'));
      const allHaveSingleChev = triggers.every(t => t && t.querySelectorAll('.apple-select-chev').length === 1);
      const scheme = getComputedStyle(document.documentElement).colorScheme;
      // Open desktop semester popover & verify dark frosted surface + bounds
      document.querySelector('.apple-select-btn[data-for-select="semSelect"]').click();
      const panel = document.getElementById('pickerPanel');
      const r = panel.getBoundingClientRect();
      const bg = getComputedStyle(panel).backgroundColor;
      const opts = [...document.querySelectorAll('#pickerOptions .picker-opt')].map(b => b.textContent.trim());
      return {
        selectCount: sels.length,
        allHidden,
        allHaveSingleChev,
        scheme,
        open: !document.getElementById('pickerBackdrop').classList.contains('hidden'),
        bg,
        opts,
        inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
      };
    })()`);
    assert.equal(desktopSelectAudit.selectCount, 12, `Expected all 12 <select> elements, got ${desktopSelectAudit.selectCount}`);
    assert.equal(desktopSelectAudit.allHidden, true, "Every native <select> must be wrapped by custom Apple picker");
    assert.equal(desktopSelectAudit.allHaveSingleChev, true, "Every picker trigger must have exactly 1 crisp SVG chevron");
    assert.equal(desktopSelectAudit.scheme, "dark", "Dark mode must set color-scheme: dark");
    assert.equal(desktopSelectAudit.open, true, "Desktop semester popover failed to open");
    assert.equal(desktopSelectAudit.inViewport, true, "Desktop semester popover overflowed viewport");
    assert.ok(!desktopSelectAudit.bg.includes("255, 255, 255"), `Dark popover must not be stark white: ${desktopSelectAudit.bg}`);
    await new Promise((r) => setTimeout(r, 140));
    await snap("v10_desktop_sem_popover.png");
    await evalJs(`document.getElementById('pickerCloseBtn').click();`);

    // Verify GE tab 3-category mode (<=113 entry: 人文與藝術 / 自然與科技 / 社會科學, auto-mapping DTV8 & excluding DTD8)
    const geFilterRes = await evalJs(`(() => {
      document.querySelector('[data-filter="ge"]').click();
      const visibleGePills = [...document.querySelectorAll('#geSubPills .sub-seg')]
        .filter(b => !b.classList.contains('hidden'))
        .map(b => b.dataset.ge + ':' + b.textContent.trim());
      const allGeNames = [...document.querySelectorAll('.card .c-name')].map(e => e.textContent.trim());
      const hasInvalidDtd8 = allGeNames.some(n => n.includes('永續素養與風險管理') || n.includes('淨零碳規劃概論'));
      const allGe = allGeNames.length;

      // Click 社會科學 (ST) -> must include DTV8 性別關係 (officially maps to ST for <=113 entry!)
      document.querySelector('#geSubPills [data-ge="ST"]').click();
      const stNames = [...document.querySelectorAll('.card .c-name')].map(e => e.textContent.trim());
      const hasGenderInSt = stNames.includes('性別關係');

      // Reset back to all GE then test sweet + noExam
      document.querySelector('#geSubPills [data-ge="all"]').click();
      document.getElementById('onlySweetBtn').click();
      const sweetCards = [...document.querySelectorAll('.card')];
      const sweetAllHigh = sweetCards.every(c => !!c.querySelector('.t-sweet-high'));
      document.getElementById('onlyNoExamBtn').click();
      const sweetNoExamCards = [...document.querySelectorAll('.card')];
      const allNoExam = sweetNoExamCards.every(c => !!c.querySelector('.t-noexam'));
      return {
        visibleGePills,
        hasInvalidDtd8,
        hasGenderInSt,
        allGe,
        sweetCount: sweetCards.length,
        sweetAllHigh,
        sweetNoExamCount: sweetNoExamCards.length,
        allNoExam,
      };
    })()`);
    assert.deepEqual(
      geFilterRes.visibleGePills,
      ["all:全部通識", "PT:人文與藝術", "NT:自然與科技", "ST:社會科學"],
      `Expected exact 3 GE categories for <=113 entry, got ${JSON.stringify(geFilterRes.visibleGePills)}`
    );
    assert.equal(geFilterRes.hasInvalidDtd8, false, "DTD8 永續證照 must be auto-excluded for <=113 entry students");
    assert.equal(geFilterRes.hasGenderInSt, true, "DTV8 性別關係 must appear under 社會科學 (ST) for <=113 entry students");
    assert.ok(geFilterRes.allGe >= 50);
    assert.ok(geFilterRes.sweetCount >= 15, `Expected >=15 verified sweet GE courses, got ${geFilterRes.sweetCount}`);
    assert.equal(geFilterRes.sweetAllHigh, true, "onlySweet filter returned non-sweet course");
    assert.ok(geFilterRes.sweetNoExamCount >= 5, `Expected >=5 sweet + no-exam GE courses, got ${geFilterRes.sweetNoExamCount}`);
    assert.equal(geFilterRes.allNoExam, true, "onlyNoExam filter returned course with exams");
    await new Promise((r) => setTimeout(r, 150));
    await snap("v5_dark_115_2_ge_sweet_noexam_1440.png");

    // Reset sweet/noExam, test cross-5-tab search & verify CSIE / unrelated dept excluded
    const searchRes = await evalJs(`(async () => {
      document.getElementById('resetFiltersBtn').click();
      document.querySelector('[data-filter="dept"]').click();
      const inp = document.getElementById('searchInput');

      inp.value = '遠距醫療健康服務';
      inp.dispatchEvent(new Event('input'));
      await new Promise(r => setTimeout(r, 180));
      const csieHits = document.querySelectorAll('.card').length;

      inp.value = '老子';
      inp.dispatchEvent(new Event('input'));
      await new Promise(r => setTimeout(r, 180));
      const otherHits = document.querySelectorAll('.card').length;

      inp.value = '理財';
      inp.dispatchEvent(new Event('input'));
      await new Promise(r => setTimeout(r, 180));
      const geHits = document.querySelectorAll('.card').length;
      return { csieHits, otherHits, geHits };
    })()`);
    assert.equal(searchRes.csieHits, 0, "CSIE courses must be excluded from search results");
    assert.equal(searchRes.otherHits, 0, "Unrelated school-wide courses must be excluded from search results");
    assert.ok(searchRes.geHits >= 1, `Expected cross-5-tab search match for 理財, got ${searchRes.geHits}`);

    // Clear search & test FJU-SIS-MCP grade JSON import
    const sisImportRes = await evalJs(`(() => {
      document.getElementById('resetFiltersBtn').click();
      document.getElementById('settingsBtn').click();
      document.getElementById('sisGradesInput').value = JSON.stringify([
        { sbjNO: '36194', couCNa: '量子電腦概論', score: 92, credit: 2 },
        { sbjNO: '14885', couCNa: '計算物理', score: 45, credit: 3 }
      ]);
      document.getElementById('importGradesBtn').click();
      const summary = document.getElementById('passedSummary').textContent.trim();
      const tips = document.getElementById('tipBar').textContent.trim();
      return { summary, tips };
    })()`);
    assert.ok(sisImportRes.summary.includes("已匯入 1 門已修過課程"), `Unexpected summary: ${sisImportRes.summary}`);
    assert.ok(sisImportRes.tips.includes("量子電腦概論") && sisImportRes.tips.includes("已修過"));
    await new Promise((r) => setTimeout(r, 150));
    await snap("v3_settings_sis_modal.png");

    // Test human-friendly Chinese department & sibling chips (no raw department code input like "56")
    const sibCheck = await evalJs(`(() => {
      const noRawInput = !document.getElementById('prefSiblingDpts');
      const majorLabel = document.querySelector('.apple-select-btn[data-for-select="prefMajorDpt"] .apple-select-label').textContent.trim();
      const initChips = [...document.querySelectorAll('#siblingChipsBox .sib-chip')].map(el => el.dataset.sibCode + ':' + el.textContent.replace('×','').trim());

      // Test adding a sibling via Chinese search picker
      document.getElementById('addSiblingDptBtn').click();
      const inp = document.getElementById('pickerSearchInput');
      inp.value = '物理';
      inp.dispatchEvent(new Event('input'));
      const phyOpt = [...document.querySelectorAll('#pickerOptions .picker-opt')].find(b => b.dataset.optVal === '55');
      phyOpt.click();
      const afterAdd = [...document.querySelectorAll('#siblingChipsBox .sib-chip')].map(el => el.dataset.sibCode);
      // Remove added chip
      document.querySelector('#siblingChipsBox [data-rm-sib="55"]').click();
      const afterRm = [...document.querySelectorAll('#siblingChipsBox .sib-chip')].map(el => el.dataset.sibCode);

      // Test auto-pairing when changing major to 織品設計 (46) -> auto fills 服飾行銷 (48) & 服飾組 (69), then restore 1R
      const majorSel = document.getElementById('prefMajorDpt');
      majorSel.value = '46';
      majorSel.dispatchEvent(new Event('change', { bubbles: true }));
      const autoTextiles = [...document.querySelectorAll('#siblingChipsBox .sib-chip')].map(el => el.textContent.replace('×','').trim());
      majorSel.value = '1R';
      majorSel.dispatchEvent(new Event('change', { bubbles: true }));
      const restored = [...document.querySelectorAll('#siblingChipsBox .sib-chip')].map(el => el.textContent.replace('×','').trim());

      return { noRawInput, majorLabel, initChips, afterAdd, afterRm, autoTextiles, restored };
    })()`);
    assert.equal(sibCheck.noRawInput, true, "Raw sibling department code text input should be replaced by Chinese chip picker");
    assert.equal(sibCheck.majorLabel, "物理電物", `Major label should be plain Chinese without code prefix, got ${sibCheck.majorLabel}`);
    assert.deepEqual(sibCheck.initChips, ["56:光電"], `Expected Chinese 光電 chip, got ${JSON.stringify(sibCheck.initChips)}`);
    assert.deepEqual(sibCheck.afterAdd, ["56", "55"]);
    assert.deepEqual(sibCheck.afterRm, ["56"]);
    assert.deepEqual(sibCheck.autoTextiles, ["服飾行銷", "服飾組"]);
    assert.deepEqual(sibCheck.restored, ["光電"]);
    await new Promise((r) => setTimeout(r, 150));
    await snap("v11_desktop_settings_chips.png");

    // Test searchable department dropdown (#prefMajorDpt, 70+ items) inside Settings modal
    const dptPickerRes = await evalJs(`(() => {
      document.querySelector('.apple-select-btn[data-for-select="prefMajorDpt"]').click();
      const searchVisible = !document.getElementById('pickerSearchWrap').classList.contains('hidden');
      const totalOpts = document.querySelectorAll('#pickerOptions .picker-opt').length;
      const inp = document.getElementById('pickerSearchInput');
      inp.value = '資管';
      inp.dispatchEvent(new Event('input'));
      const filteredOpts = document.querySelectorAll('#pickerOptions .picker-opt').length;
      return { searchVisible, totalOpts, filteredOpts };
    })()`);
    assert.equal(dptPickerRes.searchVisible, true, "Department picker with 70+ options should show search box");
    assert.ok(dptPickerRes.totalOpts >= 40, `Expected >=40 department options, got ${dptPickerRes.totalOpts}`);
    assert.ok(dptPickerRes.filteredOpts >= 1 && dptPickerRes.filteredOpts <= 8, `Expected filtered 資管 matches, got ${dptPickerRes.filteredOpts}`);
    await new Promise((r) => setTimeout(r, 140));
    await snap("v10_desktop_dpt_search_popover.png");
    await evalJs(`document.getElementById('pickerCloseBtn').click();`);

    // Close modal & clear passed courses, then test PNG export
    const pngRes = await evalJs(`(() => {
      document.getElementById('clearPassedBtn').click();
      document.querySelector('[data-close-modal="settingsModal"]').click();
      let href = '', download = '';
      const orig = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function() { href = this.href; download = this.download; };
      try { window.__FJU_PICKER__.exportPng(); } finally { HTMLAnchorElement.prototype.click = orig; }
      return { href, download };
    })()`);
    assert.ok(pngRes.href.startsWith("data:image/png;base64,"));
    assert.ok(pngRes.download.includes("115-2") && pngRes.download.includes("21學分.png"));
    if (screenshotDir) {
      fs.writeFileSync(
        path.join(screenshotDir, "v3_exported_timetable.png"),
        Buffer.from(pngRes.href.slice("data:image/png;base64,".length), "base64")
      );
    }

    // Test Semester Switching (115-2 -> 115-1 -> 115-2) & Light Mode at 1280px
    await setViewport(1280, 800);
    const semSwitchRes = await evalJs(`(async () => {
      document.getElementById('themeBtn').click();
      await window.__FJU_PICKER__.switchSemester('115-1');
      const st1151 = window.__FJU_PICKER__.getState();
      document.querySelector('[data-filter="im"]').click();
      return {
        semId: st1151.currentSemId,
        totalCourses: st1151.totalCourses,
        lockedCount: st1151.lockedIds.length,
        topbarOverflow: document.querySelector('.topbar').scrollWidth > document.querySelector('.topbar').clientWidth,
      };
    })()`);
    assert.equal(semSwitchRes.semId, "115-1");
    assert.equal(semSwitchRes.totalCourses, 5577);
    assert.ok(semSwitchRes.lockedCount >= 3, `Expected auto-locked 115-1 required courses, got ${semSwitchRes.lockedCount}`);
    assert.equal(semSwitchRes.topbarOverflow, false, "Topbar overflows at 1280px");
    await new Promise((r) => setTimeout(r, 240));
    await snap("v5_light_115_1_1280.png");

    // Switch back to 115-2 and verify 115-2 selections survived!
    const backRes = await evalJs(`(async () => {
      await window.__FJU_PICKER__.switchSemester('115-2');
      return window.__FJU_PICKER__.getState();
    })()`);
    assert.equal(backRes.currentSemId, "115-2");
    assert.ok(backRes.selectedIds.includes("D741202492") && backRes.selectedIds.includes("D740311885"));

    // Part C: Test Local Server Mode (`server.py`) if Python was available
    if (serverProc) {
      const health = await (await fetch(`http://127.0.0.1:${serverPort}/api/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.dbExists, true);

      const dbq = await (
        await fetch(`http://127.0.0.1:${serverPort}/api/db/query?sem=115-2&q=${encodeURIComponent("量子")}`)
      ).json();
      assert.ok(dbq.rows.length >= 2, `Expected >=2 SQLite query matches for 量子, got ${dbq.rows.length}`);

      await setViewport(1440, 900);
      await send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/` });
      await new Promise((r) => setTimeout(r, 700));
      const srvUi = await evalJs(`(() => {
        document.getElementById('syncModalBtn').click();
        return {
          serverAvailable: window.__FJU_PICKER__.getState().serverInfo.available,
          runSyncVisible: !document.getElementById('serverSyncArea').classList.contains('hidden'),
          semItems: document.querySelectorAll('#semListBox .sem-item').length,
        };
      })()`);
      assert.equal(srvUi.serverAvailable, true);
      assert.equal(srvUi.runSyncVisible, true);
      assert.equal(srvUi.semItems, 2);
      await new Promise((r) => setTimeout(r, 150));
      await snap("v3_server_sync_modal.png");

      // Mobile Apple iOS 18 4-Tab Layout Verification (390x844, 2x Retina)
      await evalJs(`document.querySelector('[data-close-modal="syncModal"]').click();`);
      await send("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await new Promise((r) => setTimeout(r, 250));

      // Re-add rich 115-2 courses on server origin for realistic mobile preview
      const mobBrowse = await evalJs(`(() => {
        if (!document.body.classList.contains('dark')) document.getElementById('themeBtn').click();
        const p = window.__FJU_PICKER__;
        if (!p.getState().selectedIds.includes('D1R0331445B')) p.toggleCourse('D1R0331445B');
        if (!p.getState().selectedIds.includes('D560331414')) p.toggleCourse('D560331414');
        if (!p.getState().selectedIds.includes('D1R0314885')) p.toggleCourse('D1R0314885');
        if (!p.getState().selectedIds.includes('DPTT816265')) p.toggleCourse('DPTT816265');
        if (!p.getState().selectedIds.includes('D740311885')) p.toggleCourse('D740311885');
        if (!p.getState().selectedIds.includes('DAT6500009A')) p.toggleCourse('DAT6500009A');
        p.setMobileTab('browse');
        document.querySelector('[data-filter="im"]').click();
        const cardRects = [...document.querySelectorAll('.card')].slice(0, 3).map(el => {
          const r = el.getBoundingClientRect();
          return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
        });
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          tabbarVisible: getComputedStyle(document.getElementById('mobTabbar')).display === 'grid',
          bars: document.querySelectorAll('.card .g-bar').length,
          cardRects,
        };
      })()`);
      assert.equal(mobBrowse.overflow, false, "Horizontal overflow on mobile browse tab");
      assert.equal(mobBrowse.tabbarVisible, true, "Mobile bottom tab bar must be visible at 390px");
      assert.equal(mobBrowse.bars, 0, "Mobile cards should not render unnecessary grading bar line");
      assert.ok(
        mobBrowse.cardRects[0].top <= 230,
        `Option A regression: first mobile card pushed down too far (top=${mobBrowse.cardRects[0].top})`
      );
      assert.ok(
        mobBrowse.cardRects[2] && mobBrowse.cardRects[2].top < 760,
        `Option A regression: 3rd card should appear above tabbar, got ${JSON.stringify(mobBrowse.cardRects)}`
      );
      await new Promise((r) => setTimeout(r, 200));
      await snap("v7_mob_ios_dark_browse.png");

      // Verify tapping an unselected mobile browse card opens the full Bottom Sheet cleanly without grading bar
      const browseCardSheet = await evalJs(`(() => {
        document.querySelector('#browsePane .card').click();
        const open = !document.getElementById('courseSheetBackdrop').classList.contains('hidden');
        const hasGradingText = document.getElementById('sheetBody').textContent.includes('配分：');
        const hasBar = !!document.querySelector('#sheetBody .g-bar');
        document.getElementById('closeSheetBtn').click();
        return { open, hasGradingText, hasBar };
      })()`);
      assert.equal(browseCardSheet.open, true, "Tapping a mobile course card should open bottom sheet");
      assert.equal(browseCardSheet.hasGradingText, true, "Course sheet should show grading breakdown text");
      assert.equal(browseCardSheet.hasBar, false, "Course sheet should not show unnecessary grading bar");

      // Mobile Tab 1: Timetable (all 5 days fit inside 390px, ZERO horizontal scroll!)
      const mobTT = await evalJs(`(() => {
        document.querySelector('[data-mob-nav="timetable"]').click();
        const ttBox = document.querySelector('#timetablePane .tt-box');
        const heads = [...document.querySelectorAll('#ttGrid .tt-head')].map(h => ({
          text: h.textContent.trim(),
          right: Math.round(h.getBoundingClientRect().right),
        }));
        const sampleBlk = document.querySelector('#ttGrid .blk');
        const blkR = sampleBlk.getBoundingClientRect();
        const subR = sampleBlk.querySelector('.blk-sub').getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          ttScrollOverflow: ttBox.scrollWidth > ttBox.clientWidth + 2,
          heads,
          subNearBottom: blkR.bottom - subR.bottom <= 14,
          borderLeftWidth: getComputedStyle(sampleBlk).borderLeftWidth,
        };
      })()`);
      assert.equal(mobTT.overflow, false, "Horizontal overflow on mobile timetable tab");
      assert.equal(mobTT.ttScrollOverflow, false, "Mobile 5-day timetable should fit inside 390px without horizontal scroll");
      assert.ok(mobTT.heads.every((h) => h.right <= 390), `Timetable header overflows 390px: ${JSON.stringify(mobTT.heads)}`);
      assert.equal(mobTT.subNearBottom, true, "Option A regression: timetable room/teacher label should align to block bottom");
      assert.equal(mobTT.borderLeftWidth, "0px", "Option A regression: use straight ::before accent bar instead of curved border-left");
      await new Promise((r) => setTimeout(r, 200));
      await snap("v7_mob_ios_dark_timetable.png");

      // Tap a timetable block -> verify iOS Bottom Sheet opens with grading text & actions
      const sheetRes = await evalJs(`(() => {
        const blk = document.querySelector('.blk[data-open-sheet="D740311885"]');
        blk.click();
        return {
          open: !document.getElementById('courseSheetBackdrop').classList.contains('hidden'),
          title: document.getElementById('sheetTitle').textContent.trim(),
          hasGrading: document.getElementById('sheetBody').textContent.includes('配分：'),
          hasBar: !!document.querySelector('#sheetBody .g-bar'),
        };
      })()`);
      assert.equal(sheetRes.open, true, "Tapping mobile timetable block should open bottom sheet");
      assert.equal(sheetRes.title, "自然語言處理");
      assert.equal(sheetRes.hasGrading, true, "Course bottom sheet should show official grading text");
      assert.equal(sheetRes.hasBar, false, "Course bottom sheet should not render unnecessary grading bar");
      await new Promise((r) => setTimeout(r, 150));
      await snap("v7_mob_ios_dark_sheet.png");

      // Mobile Tab 3: Selected courses & code copy
      const mobSel = await evalJs(`(() => {
        document.getElementById('closeSheetBtn').click();
        document.querySelector('[data-mob-nav="selected"]').click();
        return {
          cards: document.querySelectorAll('#mobSelectedList .sel-card').length,
          badge: document.getElementById('mobSelCountBadge').textContent.trim(),
        };
      })()`);
      assert.ok(mobSel.cards >= 9, `Expected >=9 selected course cards, got ${mobSel.cards}`);
      assert.equal(Number(mobSel.badge), mobSel.cards);
      await new Promise((r) => setTimeout(r, 150));
      await snap("v7_mob_ios_dark_selected.png");

      // Mobile Tab 4: Settings (Light mode preview too!)
      await evalJs(`(() => {
        document.querySelector('[data-mob-nav="settings"]').click();
        document.getElementById('mobThemeRow').click();
      })()`);
      await new Promise((r) => setTimeout(r, 220));
      await snap("v7_mob_ios_light_settings.png");

      // Also snap Light Mode Browse on mobile to verify light theme + 3-category GE pills polish!
      await evalJs(`(() => {
        document.querySelector('[data-mob-nav="browse"]').click();
        document.querySelector('[data-filter="ge"]').click();
        document.getElementById('onlySweetBtn').click();
      })()`);
      await new Promise((r) => setTimeout(r, 180));
      await snap("v12_mob_ge_3cats_light.png");

      // === iOS Touch Emulation + Dynamic Island (59px) & Home Indicator (34px) Safe-Area + iPhone SE (375px) ===
      await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await send("Emulation.setDeviceMetricsOverride", {
        width: 393,
        height: 852,
        deviceScaleFactor: 3,
        mobile: true,
      });
      await evalJs(`(() => {
        if (!document.body.classList.contains('dark')) document.getElementById('mobThemeRow').click();
        document.documentElement.style.setProperty('--safe-top', '59px');
        document.documentElement.style.setProperty('--safe-bottom', '34px');
        document.querySelector('[data-mob-nav="browse"]').click();
        document.querySelector('[data-filter="im"]').click();
        document.getElementById('onlySweetBtn').click(); // turn off sweet filter to show full list
        document.getElementById('rightScroll').scrollTop = 0;
        document.querySelector('#browsePane .toggles').scrollLeft = 0;
      })()`);
      await new Promise((r) => setTimeout(r, 200));

      // Verify iOS Safari CSS protections + real Dynamic Island / Home Indicator geometry!
      const iosAudit = await evalJs(`(() => {
        const search = document.getElementById('searchInput');
        const semBtn = document.querySelector('.apple-select-btn[data-for-select="mobSemSelect"]');
        const title = document.querySelector('#browsePane .mob-title');
        const tabbar = document.getElementById('mobTabbar');
        const split = document.querySelector('.split');
        const scroller = document.getElementById('rightScroll');
        const firstTab = document.querySelector('#mobTabbar .mob-tab');
        return {
          searchFontPx: parseFloat(getComputedStyle(search).fontSize),
          semChevCount: semBtn ? semBtn.querySelectorAll('.apple-select-chev').length : 0,
          colorScheme: getComputedStyle(document.documentElement).colorScheme,
          touchAction: getComputedStyle(firstTab).touchAction,
          overscrollY: getComputedStyle(scroller).overscrollBehaviorY,
          titleTop: Math.round(title.getBoundingClientRect().top),
          tabbarHeight: Math.round(tabbar.getBoundingClientRect().height),
          tabbarPadBottom: parseFloat(getComputedStyle(tabbar).paddingBottom),
          splitBottomGap: Math.round(window.innerHeight - split.getBoundingClientRect().bottom),
          scrollOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      })()`);
      assert.ok(iosAudit.searchFontPx >= 16, `iOS Safari auto-zoom risk: search font-size is ${iosAudit.searchFontPx}px (<16px)`);
      assert.equal(iosAudit.semChevCount, 1, `Expected exactly 1 chevron on mobile sem trigger, got ${iosAudit.semChevCount}`);
      assert.equal(iosAudit.colorScheme, "dark", "Expected dark color-scheme on mobile dark mode");
      assert.equal(iosAudit.touchAction, "manipulation", "Expected touch-action:manipulation to prevent iOS 300ms delay");
      assert.equal(iosAudit.overscrollY, "contain", "Expected overscroll-behavior-y:contain on mobile scroller");
      assert.ok(iosAudit.titleTop >= 65, `Dynamic Island overlap! Title top=${iosAudit.titleTop}px (<59px notch)`);
      assert.ok(iosAudit.tabbarPadBottom >= 40, `Home Indicator overlap! Tabbar padBottom=${iosAudit.tabbarPadBottom}px`);
      assert.equal(iosAudit.scrollOverflow, false, "Horizontal overflow on iPhone 15 Pro (393x852)");
      await snap("v8_iphone15pro_safearea_browse.png");

      // Test opening mobile weekday picker (#mobDaySelect) -> iOS 18 Bottom Sheet!
      const mobDayOpen = await evalJs(`(() => {
        document.querySelector('.apple-select-btn[data-for-select="mobDaySelect"]').click();
        const panel = document.getElementById('pickerPanel');
        return {
          open: !document.getElementById('pickerBackdrop').classList.contains('hidden'),
          title: document.getElementById('pickerTitle').textContent.trim(),
          bg: getComputedStyle(panel).backgroundColor,
          padBottom: parseFloat(getComputedStyle(panel).paddingBottom),
          optCount: document.querySelectorAll('#pickerOptions .picker-opt').length,
        };
      })()`);
      assert.equal(mobDayOpen.open, true, "Mobile day picker bottom sheet failed to open");
      assert.equal(mobDayOpen.title, "星期篩選");
      assert.ok(mobDayOpen.padBottom >= 48, `Mobile picker sheet ignores 34px Home Indicator (${mobDayOpen.padBottom})`);
      assert.equal(mobDayOpen.optCount, 8);
      await new Promise((r) => setTimeout(r, 150));
      await snap("v10_mob_day_picker.png");
      await evalJs(`document.getElementById('pickerCloseBtn').click();`);

      // Test opening mobile Settings semester picker (#mobSettingsSemSelect - exact spot user flagged!)
      const mobSetSem = await evalJs(`(() => {
        document.querySelector('[data-mob-nav="settings"]').click();
        const btn = document.querySelector('.apple-select-btn[data-for-select="mobSettingsSemSelect"]');
        const chevCount = btn.querySelectorAll('.apple-select-chev').length;
        btn.click();
        const opts = [...document.querySelectorAll('#pickerOptions .picker-opt')].map(b => b.textContent.trim());
        const panel = document.getElementById('pickerPanel');
        return {
          chevCount,
          open: !document.getElementById('pickerBackdrop').classList.contains('hidden'),
          bg: getComputedStyle(panel).backgroundColor,
          opts,
        };
      })()`);
      assert.equal(mobSetSem.chevCount, 1, "Settings semester selector must have exactly 1 chevron (no double arrow)");
      assert.equal(mobSetSem.open, true, "Mobile settings semester bottom sheet failed to open");
      assert.ok(!mobSetSem.bg.includes("255, 255, 255"), `Mobile settings picker must be dark in dark mode: ${mobSetSem.bg}`);
      assert.ok(mobSetSem.opts.some(t => t.includes("115-2")) && mobSetSem.opts.some(t => t.includes("115-1")));
      await new Promise((r) => setTimeout(r, 150));
      await snap("v10_mob_settings_sem_picker.png");

      // Also snap Mobile Settings Preferences Modal showing Chinese sibling chips & zero horizontal overflow
      const mobModalOverflow = await evalJs(`(() => {
        document.getElementById('pickerCloseBtn').click();
        document.getElementById('mobOpenPrefsBtn').click();
        const modal = document.querySelector('#settingsModal .modal');
        return modal.scrollWidth > modal.clientWidth + 1;
      })()`);
      assert.equal(mobModalOverflow, false, "Mobile settings modal overflows horizontally");
      await new Promise((r) => setTimeout(r, 150));
      await snap("v11_mob_settings_chips.png");
      await evalJs(`(() => {
        document.querySelector('[data-close-modal="settingsModal"]').click();
        document.querySelector('.apple-select-btn[data-for-select="mobSettingsSemSelect"]').click();
      })()`);

      // Pick 115-1 directly through the custom bottom sheet, verify semester switched, then switch back to 115-2!
      const switchedBySheet = await evalJs(`(async () => {
        const opt1151 = [...document.querySelectorAll('#pickerOptions .picker-opt')].find(b => b.dataset.optVal === '115-1');
        opt1151.click();
        await new Promise(r => setTimeout(r, 350));
        const midSem = window.__FJU_PICKER__.getState().currentSemId;
        const midLabel = document.querySelector('.apple-select-btn[data-for-select="mobSettingsSemSelect"] .apple-select-label').textContent.trim();
        document.querySelector('.apple-select-btn[data-for-select="mobSettingsSemSelect"]').click();
        const opt1152 = [...document.querySelectorAll('#pickerOptions .picker-opt')].find(b => b.dataset.optVal === '115-2');
        opt1152.click();
        await new Promise(r => setTimeout(r, 350));
        document.querySelector('[data-mob-nav="browse"]').click();
        document.querySelector('[data-filter="im"]').click();
        document.getElementById('rightScroll').scrollTop = 0;
        document.querySelector('#browsePane .toggles').scrollLeft = 0;
        return { midSem, midLabel, backSem: window.__FJU_PICKER__.getState().currentSemId };
      })()`);
      assert.equal(switchedBySheet.midSem, "115-1", "Selecting 115-1 via custom picker did not switch semester");
      assert.ok(switchedBySheet.midLabel.includes("115-1"), `Trigger label did not update: ${switchedBySheet.midLabel}`);
      assert.equal(switchedBySheet.backSem, "115-2", "Switching back to 115-2 via custom picker failed");

      // Real finger touch drag (touchStart -> touchMove -> touchEnd) on vertical course list + horizontal filter strip
      const touchSwipe = async (x1, y1, x2, y2, steps = 14) => {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x1, y: y1, id: 1 }] });
        for (let s = 1; s <= steps; s++) {
          const x = Math.round(x1 + ((x2 - x1) * s) / steps);
          const y = Math.round(y1 + ((y2 - y1) * s) / steps);
          await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y, id: 1 }] });
          await new Promise((r) => setTimeout(r, 10));
        }
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };

      await touchSwipe(196, 620, 196, 280);
      await new Promise((r) => setTimeout(r, 250));
      const vTouch = await evalJs(`({
        scrollTop: document.getElementById('rightScroll').scrollTop,
        sheetOpen: !document.getElementById('courseSheetBackdrop').classList.contains('hidden'),
      })`);
      assert.ok(vTouch.scrollTop >= 180, `Real touch vertical scroll failed (scrollTop=${vTouch.scrollTop})`);
      assert.equal(vTouch.sheetOpen, false, "Swiping course list must not accidentally trigger card bottom sheet");

      const chipRowCenter = await evalJs(`(() => {
        const r = document.querySelector('#browsePane .toggles').getBoundingClientRect();
        return { x: Math.round(r.left + r.width * 0.8), y: Math.round(r.top + r.height / 2) };
      })()`);
      await touchSwipe(chipRowCenter.x, chipRowCenter.y, Math.max(24, chipRowCenter.x - 220), chipRowCenter.y, 12);
      await new Promise((r) => setTimeout(r, 200));
      const hScrolled = await evalJs(`document.querySelector('#browsePane .toggles').scrollLeft`);
      assert.ok(hScrolled >= 40, `Real touch horizontal filter scroll failed (scrollLeft=${hScrolled})`);

      // Check iPhone 15 Pro Timetable + Bottom Sheet with 59px/34px safe areas
      const safeTT = await evalJs(`(() => {
        document.querySelector('[data-mob-nav="timetable"]').click();
        const title = document.querySelector('#timetablePane .mob-title');
        const ttBox = document.querySelector('#timetablePane .tt-box');
        const tabbar = document.getElementById('mobTabbar');
        return {
          titleTop: Math.round(title.getBoundingClientRect().top),
          ttOverflow: ttBox.scrollWidth > ttBox.clientWidth + 2,
          ttBottom: Math.round(ttBox.getBoundingClientRect().bottom),
          tabbarTop: Math.round(tabbar.getBoundingClientRect().top),
        };
      })()`);
      assert.ok(safeTT.titleTop >= 65, `Timetable title overlaps Dynamic Island (top=${safeTT.titleTop})`);
      assert.equal(safeTT.ttOverflow, false, "Timetable overflows horizontally on iPhone 15 Pro");
      await new Promise((r) => setTimeout(r, 150));
      await snap("v8_iphone15pro_safearea_timetable.png");

      const safeSheet = await evalJs(`(() => {
        document.querySelector('.blk[data-open-sheet="D740311885"]').click();
        const sh = document.querySelector('.ios-sheet');
        return { padBottom: parseFloat(getComputedStyle(sh).paddingBottom) };
      })()`);
      assert.ok(safeSheet.padBottom >= 50, `Bottom sheet ignores 34px Home Indicator (padBottom=${safeSheet.padBottom})`);
      await new Promise((r) => setTimeout(r, 150));
      await snap("v8_iphone15pro_safearea_sheet.png");

      // Smallest modern iPhone SE (375x667) stress test (0px safe-area, tight screen!)
      await evalJs(`(() => {
        document.getElementById('closeSheetBtn').click();
        document.documentElement.style.setProperty('--safe-top', '0px');
        document.documentElement.style.setProperty('--safe-bottom', '0px');
      })()`);
      await send("Emulation.setDeviceMetricsOverride", {
        width: 375,
        height: 667,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await new Promise((r) => setTimeout(r, 200));
      const seCheck = await evalJs(`(() => {
        const ttBox = document.querySelector('#timetablePane .tt-box');
        const heads = [...document.querySelectorAll('#ttGrid .tt-head')].map(h => Math.round(h.getBoundingClientRect().right));
        return {
          docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          ttOverflow: ttBox.scrollWidth > ttBox.clientWidth + 2,
          maxHeadRight: Math.max(...heads),
        };
      })()`);
      assert.equal(seCheck.docOverflow, false, "Horizontal overflow on iPhone SE (375x667)");
      assert.equal(seCheck.ttOverflow, false, "Timetable horizontal overflow on iPhone SE (375x667)");
      assert.ok(seCheck.maxHeadRight <= 375, `Timetable header exceeds 375px on iPhone SE (${seCheck.maxHeadRight})`);
      await snap("v8_iphonese_375_timetable.png");
    }

    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join("; ")}`);
    assert.deepEqual(pageExceptions, [], `Page exceptions: ${pageExceptions.join("; ")}`);

    return { skipped: false, browserPath, testedServer: !!serverProc };
  } finally {
    try {
      ws?.close();
    } catch {}
    try {
      browserProc.kill();
    } catch {}
    try {
      serverProc?.kill();
    } catch {}
  }
}

async function main() {
  const shotArgIdx = process.argv.indexOf("--screenshots");
  const screenshotDir = shotArgIdx >= 0 ? process.argv[shotArgIdx + 1] : null;
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

  let passed = 0;
  for (const t of results) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}\n  ${err.message}`);
      process.exitCode = 1;
    }
  }

  try {
    const res = await runBrowserAndServerSuite(screenshotDir);
    if (!res.skipped) {
      console.log(
        `PASS: 真實瀏覽器多學期切換、資管/資工分離、全校搜尋、FJU-SIS 匯入、PNG 匯出與手機版面 (${path.basename(res.browserPath)}${res.testedServer ? " + server.py" : ""})`
      );
      passed++;
    }
  } catch (err) {
    console.error(`FAIL: 真實瀏覽器 E2E 測試\n  ${err.stack || err.message}`);
    process.exitCode = 1;
  }

  if (process.exitCode) {
    process.exit(process.exitCode);
  }
  console.log(`\nALL CHECKS PASSED (${passed} suites)`);
}

main();
