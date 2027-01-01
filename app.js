(() => {
  'use strict';

  const PREFS_KEY = 'fju_picker_v3_prefs';
  const SEM_KEY_PREFIX = 'fju_picker_v3_sem_';
  const LEGACY_V2_KEY = 'fju_115_2_ephy3_picker_v2';
  const PAGE_CHUNK = 60;

  const ALL_PERIODS = [
    { idx: 0, id: 'D1', label: 'D1', time: '08:10' },
    { idx: 1, id: 'D2', label: 'D2', time: '09:10' },
    { idx: 2, id: 'D3', label: 'D3', time: '10:10' },
    { idx: 3, id: 'D4', label: 'D4', time: '11:10' },
    { idx: 4, id: 'DN', label: 'DN', time: '12:40' },
    { idx: 5, id: 'D5', label: 'D5', time: '13:40' },
    { idx: 6, id: 'D6', label: 'D6', time: '14:40' },
    { idx: 7, id: 'D7', label: 'D7', time: '15:40' },
    { idx: 8, id: 'D8', label: 'D8', time: '16:40' },
    { idx: 9, id: 'E0', label: 'E0', time: '17:40' },
    { idx: 10, id: 'E1', label: 'E1', time: '18:40' },
    { idx: 11, id: 'E2', label: 'E2', time: '19:40' },
    { idx: 12, id: 'E3', label: 'E3', time: '20:40' },
    { idx: 13, id: 'E4', label: 'E4', time: '21:40' },
  ];
  const DAYS = ['一', '二', '三', '四', '五', '六', '日'];
  const GRADE_ZH = ['', '一', '二', '三', '四'];

  const LEGACY_V2_MAP = {
    req_lab_a: 'D1R0331445A',
    req_lab_b: 'D1R0331445B',
    dept_geo_opt: 'D560331414',
    ext_svc_sci: 'D740324500',
    ext_web_b: 'D742124496',
    ext_web_a: 'D741124496',
    pe_mon_1: 'DAT0100009A',
    ge_religion: 'DSTR805992',
    ge_gender: 'DDTV800752',
    ext_mis: 'D742302631',
    dept_comp_phy: 'D1R0314885',
    ext_net_mgmt: 'D740413587',
    ext_csie_tele: 'D510118916',
    dept_qc: 'D1R0336194',
    dept_phy_eng: 'D560330611',
    dept_sci_eng: 'D1R0319045',
    dept_qm2: 'D560322672',
    ext_ds: 'D741202492',
    eng_thu34: 'DFTO000765A',
    chi_thu78: 'DCTF000001B',
    ge_tw_song: 'DPTT816265',
    dept_biophot: 'D560323522',
    dept_seminar: 'D560319815',
    ext_nlp: 'D740311885',
    ext_cloud: 'DK28019411',
    ge_finance: 'DSTM836094',
    ge_emotion: 'DSTK822476',
    pe_zhang1: 'DAT6500009A',
    pe_zhang2: 'DAT6500009B',
    pe_liu: 'DAT1R00009B',
    dept_proj: 'D1R0304692C',
    dept_vacuum: 'D560306523',
  };

  const DEFAULT_PREFS = {
    dark: false,
    lastSem: '',
    majorDpt: '1R',
    siblingDpts: ['56'],
    grade: 3,
    targets: {
      maxCr: 25,
      minCr: 12,
      deptGoal: 10,
      extGoal: 3,
      geMax: 2,
    },
    passedCourses: [],
    personalNotes: {},
  };

  // Runtime state
  let manifest = null;
  const semesterCache = {};
  let currentSemId = '';
  let currentSemData = null;
  let courseById = new Map();
  let serverInfo = { available: false, fjusisAvailable: false };

  let prefs = loadPrefs();
  let selectedIds = new Set();
  let lockedIds = new Set();
  let hideD1 = true;

  // Filter state
  let activeCat = 'dept';
  let activeGeField = 'all';
  let searchQuery = '';
  let sortMode = 'smart';
  let divFilter = 'D';
  let dayFilter = 'all';
  let hideUnaddable = true;
  let onlySweet = false;
  let onlyNoExam = false;
  let onlyOpenExt = false;
  let onlyNoConflict = false;
  let activeSlotFilter = null; // { day, periodIdx } or null
  let visibleLimit = PAGE_CHUNK;

  const SWEET_RANK = {
    極甜: 5,
    甜: 4,
    中偏甜: 3,
    普通: 2,
    兩極: 1,
    未確認: 0,
    偏硬: -2,
  };

  // --- Utilities ---
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(window._fjuToastTimer);
    window._fjuToastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return structuredClone(DEFAULT_PREFS);
      const parsed = JSON.parse(raw);
      return {
        ...structuredClone(DEFAULT_PREFS),
        ...parsed,
        targets: { ...DEFAULT_PREFS.targets, ...(parsed.targets || {}) },
        siblingDpts: Array.isArray(parsed.siblingDpts) ? parsed.siblingDpts : [...DEFAULT_PREFS.siblingDpts],
        passedCourses: Array.isArray(parsed.passedCourses) ? parsed.passedCourses : [],
        personalNotes: parsed.personalNotes && typeof parsed.personalNotes === 'object' ? parsed.personalNotes : {},
      };
    } catch {
      return structuredClone(DEFAULT_PREFS);
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }

  function saveSemesterState() {
    if (!currentSemId) return;
    try {
      localStorage.setItem(
        SEM_KEY_PREFIX + currentSemId,
        JSON.stringify({
          selectedIds: [...selectedIds],
          lockedIds: [...lockedIds],
          hideD1,
          initialized: true,
        })
      );
    } catch {}
  }

  function hasD1(c) {
    return c.slots.some((s) => s[1] === 0);
  }

  function slotsOverlap(s1, s2) {
    for (const [d1, p1] of s1) {
      for (const [d2, p2] of s2) {
        if (d1 === d2 && p1 === p2) return true;
      }
    }
    return false;
  }

  function getMainCode(c) {
    return c.mainCode || c.code;
  }

  function isImCourse(c) {
    const mc = getMainCode(c);
    return c.dpt === '74' || (mc.length >= 3 && mc.slice(1, 3) === '74');
  }

  function isCsieCourse(c) {
    const mc = getMainCode(c);
    return c.dpt === '51' || (mc.length >= 3 && mc.slice(1, 3) === '51');
  }

  function isOwnMajorEthics(c) {
    return c.dpt === 'ET' && prefs.majorDpt && c.code.includes('ET' + prefs.majorDpt);
  }

  function classifyCourse(c) {
    const major = prefs.majorDpt;
    const siblings = prefs.siblingDpts || [];

    if ((major && c.dpt === major && c.reqSel === 'R') || isOwnMajorEthics(c)) {
      return 'req';
    }
    if ((major && c.dpt === major) || siblings.includes(c.dpt)) {
      return 'dept';
    }
    if (isImCourse(c)) return 'im';
    if (isCsieCourse(c)) return 'csie';
    if (c.reqSel === 'G' || ['NT', 'PT', 'ST', 'DT'].includes(c.dpt)) return 'ge';
    if (['AT', 'CT', 'FT'].includes(c.dpt)) return 'core';
    return 'other';
  }

  function isExcludedCategory(cat) {
    return cat === 'csie' || cat === 'other';
  }

  function getPassedLookup() {
    const sbjSet = new Set();
    const nameSet = new Set();
    for (const p of prefs.passedCourses || []) {
      if (p.sbj) sbjSet.add(String(p.sbj).trim());
      if (p.name) nameSet.add(normalizeCourseName(p.name));
    }
    return { sbjSet, nameSet };
  }

  function normalizeCourseName(name) {
    return String(name || '')
      .replace(/[（）()\s]/g, '')
      .toLowerCase();
  }

  function isAlreadyPassed(c, lookup) {
    if (!lookup || (lookup.sbjSet.size === 0 && lookup.nameSet.size === 0)) return false;
    if (c.sbj && lookup.sbjSet.has(c.sbj)) return true;
    const norm = normalizeCourseName(c.name);
    return norm.length >= 2 && lookup.nameSet.has(norm);
  }

  function getDefaultRequiredIds(semData) {
    const major = prefs.majorDpt;
    const gZh = GRADE_ZH[prefs.grade] || '';
    if (!major || !semData) return [];

    const candidates = semData.courses.filter((c) => {
      if (c.div !== 'D') return false;
      if (c.dpt === major && c.reqSel === 'R') {
        return !gZh || c.deptName.includes(gZh);
      }
      if (isOwnMajorEthics(c)) {
        return c.yMin <= prefs.grade && c.yMax >= prefs.grade;
      }
      return false;
    });

    // Skip multi-section required courses (like A/B lab splits with identical sbj) so user chooses one
    const sbjCounts = new Map();
    for (const c of candidates) {
      sbjCounts.set(c.sbj, (sbjCounts.get(c.sbj) || 0) + 1);
    }

    const picked = [];
    const occupied = [];
    for (const c of candidates) {
      if ((sbjCounts.get(c.sbj) || 0) > 1) continue;
      if (occupied.some((s) => slotsOverlap(s, c.slots))) continue;
      picked.push(c.id);
      if (c.slots.length) occupied.push(c.slots);
    }
    return picked;
  }

  // --- Data loading (supports BOTH file:// and http(s)://) ---
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => {
        s.remove();
        resolve();
      };
      s.onerror = () => {
        s.remove();
        reject(new Error(`無法載入資料檔：${src}`));
      };
      document.head.appendChild(s);
    });
  }

  async function loadManifest(forceReload = false) {
    if (!forceReload && window.__FJU_MANIFEST__) {
      manifest = window.__FJU_MANIFEST__;
      return manifest;
    }
    const bust = forceReload ? `?t=${Date.now()}` : '';
    if (location.protocol !== 'file:') {
      const resp = await fetch(`data/manifest.json${bust}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error('無法讀取 data/manifest.json');
      manifest = await resp.json();
      window.__FJU_MANIFEST__ = manifest;
      return manifest;
    }
    await loadScript(`data/manifest.js${bust}`);
    if (!window.__FJU_MANIFEST__) throw new Error('data/manifest.js 未包含有效清單');
    manifest = window.__FJU_MANIFEST__;
    return manifest;
  }

  async function loadSemesterData(semId, forceReload = false) {
    if (!forceReload && semesterCache[semId]) {
      return semesterCache[semId];
    }
    const bust = forceReload ? `?t=${Date.now()}` : '';
    await loadScript(`data/semesters/${encodeURIComponent(semId)}.js${bust}`);
    const data = window.__FJU_SEMESTERS__?.[semId];
    if (!data) throw new Error(`找不到學期 ${semId} 的課程資料`);
    semesterCache[semId] = data;
    return data;
  }

  async function probeLocalServer() {
    if (location.protocol === 'file:') return;
    try {
      const resp = await fetch('/api/health', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (data?.ok) {
        serverInfo = { available: true, fjusisAvailable: !!data.fjusisAvailable };
      }
    } catch {}
  }

  // --- Semester Activation & Migration ---
  function loadOrInitSemesterState(semId, semData) {
    selectedIds = new Set();
    lockedIds = new Set();
    hideD1 = true;

    const raw = localStorage.getItem(SEM_KEY_PREFIX + semId);
    if (raw) {
      try {
        const d = JSON.parse(raw);
        if (typeof d.hideD1 === 'boolean') hideD1 = d.hideD1;
        for (const id of d.selectedIds || []) {
          if (courseById.has(id)) selectedIds.add(id);
        }
        for (const id of d.lockedIds || []) {
          if (courseById.has(id)) {
            lockedIds.add(id);
            selectedIds.add(id);
          }
        }
        return;
      } catch {}
    }

    // One-time migration from legacy 115-2 single-file picker
    if (semId === '115-2') {
      const legacyRaw = localStorage.getItem(LEGACY_V2_KEY);
      if (legacyRaw) {
        try {
          const old = JSON.parse(legacyRaw);
          if (typeof old.dark === 'boolean') {
            prefs.dark = old.dark;
            savePrefs();
          }
          if (typeof old.hideD1 === 'boolean') hideD1 = old.hideD1;
          const defaults = getDefaultRequiredIds(semData);
          for (const id of defaults) {
            lockedIds.add(id);
            selectedIds.add(id);
          }
          for (const oldId of old.ids || []) {
            const mapped = LEGACY_V2_MAP[oldId];
            if (mapped && courseById.has(mapped)) selectedIds.add(mapped);
          }
          saveSemesterState();
          return;
        } catch {}
      }
    }

    // Fresh semester: auto-load default single-section required courses for major+grade
    const defaults = getDefaultRequiredIds(semData);
    for (const id of defaults) {
      lockedIds.add(id);
      selectedIds.add(id);
    }
    saveSemesterState();
  }

  async function switchSemester(semId, forceReload = false) {
    document.getElementById('resultCount').textContent = `載入 ${semId} 全校課程資料庫中...`;
    const data = await loadSemesterData(semId, forceReload);
    currentSemId = semId;
    currentSemData = data;
    courseById = new Map(data.courses.map((c) => [c.id, c]));

    prefs.lastSem = semId;
    savePrefs();

    loadOrInitSemesterState(semId, data);

    // Reset transient filters on semester switch
    activeSlotFilter = null;
    visibleLimit = PAGE_CHUNK;
    populateDepartmentSelects(data);
    renderSemSelect();
    document.title = `輔大排課 ${semId}｜課程評鑑與配分`;
    render();
  }

  function populateDepartmentSelects(semData) {
    const prefMajorSel = document.getElementById('prefMajorDpt');
    const majorOpts = [];
    for (const d of semData.departments || []) {
      majorOpts.push(
        `<option value="${escapeHtml(d.dpt)}">${escapeHtml(d.dpt)} ${escapeHtml(d.label)}</option>`
      );
    }
    prefMajorSel.innerHTML = majorOpts.join('');
    if (semData.departments.some((d) => d.dpt === prefs.majorDpt)) {
      prefMajorSel.value = prefs.majorDpt;
    }
  }

  function renderSemSelect() {
    const sel = document.getElementById('semSelect');
    sel.innerHTML = (manifest?.semesters || [])
      .map(
        (s) =>
          `<option value="${escapeHtml(s.semId)}">${escapeHtml(s.semId)}（${s.totalCourses.toLocaleString()} 門）</option>`
      )
      .join('');
    sel.value = currentSemId;
  }

  // --- Selection & Conflict Logic ---
  function getConflicts(course) {
    if (!course.slots.length) return [];
    const conflicts = [];
    for (const id of selectedIds) {
      if (id === course.id) continue;
      const other = courseById.get(id);
      if (other && slotsOverlap(course.slots, other.slots)) {
        conflicts.push(other);
      }
    }
    return conflicts;
  }

  function toggleCourse(id) {
    const c = courseById.get(id);
    if (!c) return;
    if (selectedIds.has(id)) {
      if (lockedIds.has(id)) {
        showToast(`「${c.name}」已鎖定，請先點課表上的鎖頭解鎖`);
        return;
      }
      selectedIds.delete(id);
      saveSemesterState();
      render();
      return;
    }

    const conflicts = getConflicts(c);
    const lockedConflict = conflicts.find((o) => lockedIds.has(o.id));
    if (lockedConflict) {
      showToast(`與已鎖定必修「${lockedConflict.name}」衝堂，無法直接取代`);
      return;
    }

    if (conflicts.length) {
      for (const o of conflicts) selectedIds.delete(o.id);
      selectedIds.add(id);
      showToast(`已改選「${c.name}」（換掉 ${conflicts.map((x) => x.name).join('、')}）`);
    } else {
      selectedIds.add(id);
    }
    saveSemesterState();
    render();
  }

  function toggleLock(id) {
    const c = courseById.get(id);
    if (!c) return;
    if (lockedIds.has(id)) {
      lockedIds.delete(id);
      showToast(`已解鎖「${c.name}」`);
    } else {
      lockedIds.add(id);
      selectedIds.add(id);
      showToast(`已鎖定「${c.name}」`);
    }
    saveSemesterState();
    render();
  }

  function loadDefaultRequired() {
    if (!currentSemData) return;
    const defaults = getDefaultRequiredIds(currentSemData);
    if (!defaults.length) {
      showToast(`在 ${currentSemId} 找不到系所 ${prefs.majorDpt}（${GRADE_ZH[prefs.grade]}年級）的單班必修`);
      return;
    }
    let added = 0;
    for (const id of defaults) {
      const c = courseById.get(id);
      if (!c) continue;
      // Remove any unlocked conflicting course so required fits cleanly
      for (const o of getConflicts(c)) {
        if (!lockedIds.has(o.id)) selectedIds.delete(o.id);
      }
      if (!selectedIds.has(id)) added++;
      selectedIds.add(id);
      lockedIds.add(id);
    }
    saveSemesterState();
    render();
    showToast(`已鎖定帶入 ${defaults.length} 門本系必修（新增 ${added} 門）`);
  }

  function isUnaddableCourse(c) {
    // Keep already-selected or own-major grade-matched required courses visible in req/timetable
    if (selectedIds.has(c.id)) return false;
    const isOwnMajorReq = c.dpt === prefs.majorDpt && c.reqSel === 'R';
    if (activeCat === 'req' && isOwnMajorReq) {
      return (c.yMin > 0 && prefs.grade < c.yMin) || (c.yMax > 0 && prefs.grade > c.yMax);
    }
    // System explicitly rejects adding (e.g. 拒退拒加 / 可退拒加: 資訊系統專題、專題(一)、導師時間、產業實習)
    if (c.kind && c.kind.includes('拒加')) return true;
    // Grade restriction mismatch (only applies to undergraduate D/C divisions; G/T use grad years 1-2)
    if (c.div === 'D' || c.div === 'C') {
      if (c.yMin > 0 && prefs.grade < c.yMin) return true;
      if (c.yMax > 0 && prefs.grade > c.yMax) return true;
    }
    // Other departments' advisor time / capstone thesis / internship with 0 external seats
    if (c.dpt !== prefs.majorDpt && c.extCap === 0 && (c.name === '導師時間' || /專題[（(]?[一二三四]/.test(c.name) || /產業實習|畢業製作|畢業論文/.test(c.name))) {
      return true;
    }
    return false;
  }

  function isSweetCourse(c) {
    return c.sweet === '極甜' || c.sweet === '甜' || c.sweet === '中偏甜';
  }

  function isNoBigExam(c) {
    return c.sylStatus === 'ok' && typeof c.examPct === 'number' && c.examPct === 0;
  }

  function getRecommendationScore(c, hasLockedConflict) {
    let score = 0;
    if (hasLockedConflict) score -= 60;
    const sw = SWEET_RANK[c.sweet || '未確認'] ?? 0;
    score += sw * 7;
    if (c.sylStatus === 'ok' && typeof c.examPct === 'number') {
      if (c.examPct === 0) score += 14;
      else if (c.examPct <= 40) score += 6;
      else if (c.examPct >= 65) score -= 6;
    }
    if (c.extCap > 0 || c.dpt === prefs.majorDpt) score += 15;
    if (c.shortWhat || c.sylSummary) score += 4;
    if (c.term === '學年' && currentSemData?.ht === 2 && c.dpt !== prefs.majorDpt) score -= 18;
    if (c.code.startsWith('DK')) score -= 9;
    return score;
  }

  // --- Filtering & Sorting across the 5 focused categories ---
  function getFilteredCourses() {
    if (!currentSemData) return [];
    const q = searchQuery.trim().toLowerCase();
    const crossTabSearch = Boolean(q || activeSlotFilter);

    const matches = [];
    for (const c of currentSemData.courses) {
      if (divFilter !== 'ALL' && c.div !== divFilter) continue;
      if (hideUnaddable && isUnaddableCourse(c)) continue;
      if (hideD1 && hasD1(c)) continue;
      if (onlySweet && !isSweetCourse(c)) continue;
      if (onlyNoExam && !isNoBigExam(c)) continue;
      if (onlyOpenExt && c.extCap <= 0) continue;

      const cat = classifyCourse(c);
      if (isExcludedCategory(cat)) continue;

      if (!crossTabSearch) {
        if (activeCat === 'req' && cat !== 'req') continue;
        else if (activeCat === 'dept' && cat !== 'dept') continue;
        else if (activeCat === 'im' && cat !== 'im') continue;
        else if (activeCat === 'core' && cat !== 'core') continue;
        else if (activeCat === 'ge') {
          if (cat !== 'ge') continue;
          if (activeGeField !== 'all' && c.dpt !== activeGeField) continue;
        }
      }

      if (activeSlotFilter) {
        const { day, periodIdx } = activeSlotFilter;
        if (!c.slots.some(([d, p]) => d === day && p === periodIdx)) continue;
      } else if (dayFilter !== 'all') {
        if (dayFilter === 'none') {
          if (c.slots.length > 0) continue;
        } else {
          const dNum = Number(dayFilter);
          if (!c.slots.some(([d]) => d === dNum)) continue;
        }
      }

      if (onlyNoConflict && !selectedIds.has(c.id)) {
        if (getConflicts(c).length > 0) continue;
      }

      if (q) {
        const hay = `${c.name} ${c.teacher} ${c.code} ${c.mainCode || ''} ${c.deptName} ${c.room} ${c.geGroup || ''} ${c.shortWhat || ''} ${c.sylSummary || ''} ${c.grading || ''} ${c.review || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }

      matches.push(c);
    }

    const lockedConflictSet = new Set();
    for (const c of matches) {
      if (!selectedIds.has(c.id) && getConflicts(c).some((o) => lockedIds.has(o.id))) {
        lockedConflictSet.add(c.id);
      }
    }

    matches.sort((a, b) => {
      const aSlot = a.slots.length ? a.slots[0][0] * 100 + a.slots[0][1] : 9999;
      const bSlot = b.slots.length ? b.slots[0][0] * 100 + b.slots[0][1] : 9999;

      if (sortMode === 'time') {
        return aSlot - bSlot || a.code.localeCompare(b.code);
      }
      if (sortMode === 'openSeats') {
        if (b.extCap !== a.extCap) return b.extCap - a.extCap;
        return getRecommendationScore(b, lockedConflictSet.has(b.id)) - getRecommendationScore(a, lockedConflictSet.has(a.id));
      }
      if (sortMode === 'sweet') {
        const aSw = SWEET_RANK[a.sweet || '未確認'] ?? 0;
        const bSw = SWEET_RANK[b.sweet || '未確認'] ?? 0;
        if (bSw !== aSw) return bSw - aSw;
        return getRecommendationScore(b, lockedConflictSet.has(b.id)) - getRecommendationScore(a, lockedConflictSet.has(a.id));
      }
      if (sortMode === 'lessExam') {
        const aEx = a.sylStatus === 'ok' && typeof a.examPct === 'number' ? a.examPct : 101;
        const bEx = b.sylStatus === 'ok' && typeof b.examPct === 'number' ? b.examPct : 101;
        if (aEx !== bEx) return aEx - bEx;
        return getRecommendationScore(b, lockedConflictSet.has(b.id)) - getRecommendationScore(a, lockedConflictSet.has(a.id));
      }

      // Default: 'smart' comprehensive recommendation (sweetness + low exam + open seats + no locked conflict)
      const diff =
        getRecommendationScore(b, lockedConflictSet.has(b.id)) -
        getRecommendationScore(a, lockedConflictSet.has(a.id));
      if (diff !== 0) return diff;
      if (aSlot !== bSlot) return aSlot - bSlot;
      return a.code.localeCompare(b.code);
    });

    return matches;
  }

  // --- Render ---
  function render() {
    document.body.classList.toggle('dark', !!prefs.dark);
    document.getElementById('themeBtn').textContent = prefs.dark ? '淺色' : '深色';

    if (!currentSemData) return;

    const allActive = [...selectedIds].map((id) => courseById.get(id)).filter(Boolean);
    const passedLookup = getPassedLookup();

    // Credit & category breakdown
    let totalCr = 0;
    let deptCr = 0;
    let imCr = 0;
    let csieCr = 0;
    let otherExtCr = 0;
    const geList = [];
    const peList = [];
    const passedSelected = [];

    for (const c of allActive) {
      totalCr += c.cr;
      const cat = classifyCourse(c);
      if (cat === 'dept') deptCr += c.cr;
      else if (cat === 'im') imCr += c.cr;
      else if (cat === 'csie') csieCr += c.cr;
      else if (cat === 'other') otherExtCr += c.cr;
      else if (cat === 'ge') geList.push(c);
      if (c.dpt === 'AT') peList.push(c);
      if (isAlreadyPassed(c, passedLookup)) passedSelected.push(c);
    }
    const extCr = imCr + csieCr + otherExtCr;
    const T = prefs.targets;

    const totEl = document.getElementById('statTotal');
    totEl.textContent = `${totalCr} / ${T.maxCr} 學分`;
    totEl.className = `credit-pill ${totalCr > T.maxCr ? 'err' : totalCr >= T.minCr ? 'ok' : ''}`;

    document.getElementById('statDept').textContent = `+${deptCr}`;
    document.getElementById('lblDeptGoal').textContent = String(T.deptGoal);

    const imEl = document.getElementById('statIm');
    imEl.textContent = `+${extCr}`;
    imEl.className = extCr > T.extGoal ? 'warn' : '';
    document.getElementById('lblExtGoal').textContent = String(T.extGoal);

    const geEl = document.getElementById('statGe');
    geEl.textContent = String(geList.length);
    geEl.className = geList.length > T.geMax ? 'err' : '';
    document.getElementById('lblGeMax').textContent = String(T.geMax);

    // Warnings
    const tips = [];
    if (totalCr > T.maxCr) tips.push(`已超過學分上限 ${T.maxCr}（目前 ${totalCr}）`);
    else if (totalCr < T.minCr) tips.push(`低於最低學分 ${T.minCr}（還差 ${T.minCr - totalCr} 學分）`);
    if (extCr > T.extGoal) {
      tips.push(`外系（資管）超出剩餘 ${T.extGoal} 學分額度（多出 ${extCr - T.extGoal} 學分）`);
    }
    if (geList.length > T.geMax) tips.push(`通識超過每學期 ${T.geMax} 科上限`);
    if (peList.length > 1) tips.push('體育每學期最多選 1 門');
    if (passedSelected.length) {
      tips.push(`注意：${passedSelected.map((c) => c.name).join('、')} 在匯入紀錄中已修過`);
    }

    const tipBar = document.getElementById('tipBar');
    if (tips.length) {
      tipBar.innerHTML = tips.map((t) => `<span>• ${escapeHtml(t)}</span>`).join('');
      tipBar.classList.remove('hidden');
    } else {
      tipBar.classList.add('hidden');
    }

    // Filter controls active state
    document.querySelectorAll('#catPills .seg').forEach((b) => {
      b.classList.toggle('active', b.dataset.filter === activeCat);
    });
    const geSub = document.getElementById('geSubPills');
    geSub.classList.toggle('hidden', activeCat !== 'ge');
    geSub.querySelectorAll('.sub-seg').forEach((b) => {
      b.classList.toggle('active', b.dataset.ge === activeGeField);
    });
    document.querySelectorAll('#dayGroup .day-btn').forEach((b) => {
      b.classList.toggle('active', !activeSlotFilter && b.dataset.day === dayFilter);
    });
    const unaddBtn = document.getElementById('hideUnaddableBtn');
    unaddBtn.classList.toggle('active', hideUnaddable);
    unaddBtn.textContent = hideUnaddable ? '✓ 排除不可加選' : '排除不可加選';
    const d1Btn = document.getElementById('hideD1Btn');
    d1Btn.classList.toggle('active', hideD1);
    d1Btn.textContent = hideD1 ? '✓ 排除早八' : '排除早八';
    document.getElementById('onlySweetBtn').classList.toggle('active', onlySweet);
    document.getElementById('onlyNoExamBtn').classList.toggle('active', onlyNoExam);
    document.getElementById('onlyOpenBtn').classList.toggle('active', onlyOpenExt);
    document.getElementById('noConflictBtn').classList.toggle('active', onlyNoConflict);

    const slotChip = document.getElementById('slotChip');
    if (activeSlotFilter) {
      const pObj = ALL_PERIODS[activeSlotFilter.periodIdx];
      slotChip.textContent = `時段篩選：週${DAYS[activeSlotFilter.day]} ${pObj.label} ×`;
      slotChip.classList.remove('hidden');
    } else {
      slotChip.classList.add('hidden');
    }

    renderTimetable(allActive);
    renderCourseList(passedLookup);
  }

  function renderTimetable(allActive) {
    const showD1 = !hideD1 || allActive.some((c) => hasD1(c));
    let maxEvening = 8; // default up to D8
    let maxDay = 4; // Mon..Fri
    for (const c of allActive) {
      for (const [d, p] of c.slots) {
        if (p > maxEvening) maxEvening = p;
        if (d > maxDay) maxDay = d;
      }
    }
    const dayCount = Math.min(Math.max(maxDay + 1, 5), 7);
    const periods = ALL_PERIODS.filter((p) => (p.idx !== 0 || showD1) && p.idx <= maxEvening);
    const rowByPeriodIdx = new Map(periods.map((p, r) => [p.idx, r + 2]));

    const grid = document.getElementById('ttGrid');
    grid.style.gridTemplateColumns = `58px repeat(${dayCount}, minmax(82px, 1fr))`;
    grid.style.gridTemplateRows = `30px repeat(${periods.length}, minmax(46px, 1fr))`;
    grid.innerHTML = '';

    const corner = document.createElement('div');
    corner.className = 'tt-head';
    corner.style.gridColumn = '1';
    corner.style.gridRow = '1';
    corner.textContent = '節次';
    grid.appendChild(corner);

    for (let d = 0; d < dayCount; d++) {
      const dc = allActive
        .filter((c) => c.slots.length && c.slots[0][0] === d)
        .reduce((s, c) => s + c.cr, 0);
      const h = document.createElement('div');
      h.className = 'tt-head';
      h.style.gridColumn = String(d + 2);
      h.style.gridRow = '1';
      h.innerHTML = `週${DAYS[d]} <span>${dc}</span>`;
      grid.appendChild(h);
    }

    periods.forEach((p, r) => {
      const tc = document.createElement('div');
      tc.className = `tt-time ${p.id === 'DN' ? 'noon' : ''}`;
      tc.style.gridColumn = '1';
      tc.style.gridRow = String(r + 2);
      tc.innerHTML = `<b>${p.label}</b><small>${p.time}</small>`;
      grid.appendChild(tc);

      for (let d = 0; d < dayCount; d++) {
        const cell = document.createElement('div');
        const isActiveSlot =
          activeSlotFilter && activeSlotFilter.day === d && activeSlotFilter.periodIdx === p.idx;
        cell.className = `tt-cell ${p.id === 'DN' ? 'noon' : ''} ${isActiveSlot ? 'slot-active' : ''}`;
        cell.style.gridColumn = String(d + 2);
        cell.style.gridRow = String(r + 2);
        cell.title = `點擊篩選「週${DAYS[d]} ${p.label}」有開的課`;
        cell.onclick = () => {
          if (activeSlotFilter && activeSlotFilter.day === d && activeSlotFilter.periodIdx === p.idx) {
            activeSlotFilter = null;
          } else {
            activeSlotFilter = { day: d, periodIdx: p.idx };
          }
          visibleLimit = PAGE_CHUNK;
          document.getElementById('rightScroll').scrollTop = 0;
          render();
        };
        grid.appendChild(cell);
      }
    });

    const floating = [];
    for (const c of allActive) {
      if (!c.slots.length) {
        floating.push(c);
        continue;
      }
      const cat = classifyCourse(c);
      const blockCls = cat === 'req' && c.cr === 0 ? 'zero' : cat;
      const isLocked = lockedIds.has(c.id);

      const byDay = {};
      for (const [d, p] of c.slots) {
        (byDay[d] = byDay[d] || []).push(p);
      }
      for (const [dayStr, pArr] of Object.entries(byDay)) {
        const d = Number(dayStr);
        pArr.sort((a, b) => a - b);
        // Split into contiguous vertical runs if a day has non-adjacent periods
        const runs = [];
        let run = [pArr[0]];
        for (let i = 1; i < pArr.length; i++) {
          if (pArr[i] === pArr[i - 1] + 1) run.push(pArr[i]);
          else {
            runs.push(run);
            run = [pArr[i]];
          }
        }
        runs.push(run);

        for (const rArr of runs) {
          const startRow = rowByPeriodIdx.get(rArr[0]);
          if (startRow == null) continue;
          const wrap = document.createElement('div');
          wrap.className = 'blk-wrap';
          wrap.style.gridColumn = String(d + 2);
          wrap.style.gridRow = `${startRow} / span ${rArr.length}`;
          wrap.innerHTML = `
            <div class="blk cat-${blockCls}" title="${escapeHtml(`${c.name}｜${c.code}｜${c.teacher}｜${c.room}`)}">
              <div>
                <div class="blk-top">
                  <span class="blk-name">${escapeHtml(c.name)}</span>
                  <span class="blk-btns">
                    <button class="blk-x lock ${isLocked ? 'locked' : ''}" data-lock="${escapeHtml(c.id)}" title="${isLocked ? '解除鎖定' : '鎖定此課'}">${isLocked ? '🔒' : '🔓'}</button>
                    ${isLocked ? '' : `<button class="blk-x" data-rm="${escapeHtml(c.id)}" title="移除">×</button>`}
                  </span>
                </div>
                <div class="blk-sub">${escapeHtml(c.teacher)} · ${escapeHtml(c.room)}</div>
              </div>
              <div class="blk-cr">
                <span>${c.cr} 學分</span>
                <span>${escapeHtml(c.kind === '不代入' ? '不代入' : c.deptName)}</span>
              </div>
            </div>`;
          grid.appendChild(wrap);
        }
      }
    }

    grid.querySelectorAll('[data-rm]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleCourse(btn.dataset.rm);
      };
    });
    grid.querySelectorAll('[data-lock]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleLock(btn.dataset.lock);
      };
    });

    const fb = document.getElementById('floatingBox');
    if (floating.length) {
      fb.innerHTML =
        '<span>不佔節次：</span>' +
        floating
          .map(
            (c) =>
              `<span class="chip">${escapeHtml(c.name)} (${c.cr}) <button class="blk-x" data-rm="${escapeHtml(c.id)}">×</button></span>`
          )
          .join('');
      fb.querySelectorAll('[data-rm]').forEach((btn) => {
        btn.onclick = () => toggleCourse(btn.dataset.rm);
      });
      fb.classList.remove('hidden');
    } else {
      fb.classList.add('hidden');
    }
  }

  function renderCourseList(passedLookup) {
    const matches = getFilteredCourses();
    const scroller = document.getElementById('rightScroll');
    const prevScroll = scroller.scrollTop;
    scroller.innerHTML = '';

    const shown = Math.min(matches.length, visibleLimit);
    const crossHint = searchQuery.trim() || activeSlotFilter ? '跨 5 類搜尋｜' : '';
    document.getElementById('resultCount').textContent =
      `${crossHint}顯示 ${shown} / 共 ${matches.length.toLocaleString()} 門（${currentSemId}）`;

    // Contextual info banner for IM tab
    if (activeCat === 'im' && !searchQuery.trim() && !activeSlotFilter) {
      const allIm = currentSemData.courses.filter((c) => (divFilter === 'ALL' || c.div === divFilter) && classifyCourse(c) === 'im');
      const addableIm = allIm.filter((c) => !c.kind.includes('拒加'));
      const openIm = addableIm.filter((c) => c.extCap > 0);
      const note = document.createElement('div');
      note.className = 'filter-note';
      note.innerHTML = `<b>資管系 ${escapeHtml(currentSemId)} 開課現況：</b>資料庫共 ${allIm.length} 門（已自動排除 ${allIm.length - addableIm.length} 門拒加／資訊系統專題／導師時間）；可加選 <b>${addableIm.length}</b> 門中，<b>${openIm.length}</b> 門開放外系名額，已依甜度、考試比例與名額排序。`;
      scroller.appendChild(note);
    }

    if (!matches.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `沒有符合條件的課程。<br><button id="searchAllFallbackBtn" type="button" class="btn" style="margin-top:10px">重設篩選條件</button>`;
      scroller.appendChild(empty);
      empty.querySelector('#searchAllFallbackBtn').onclick = () => {
        searchQuery = '';
        onlySweet = false;
        onlyNoExam = false;
        onlyOpenExt = false;
        onlyNoConflict = false;
        dayFilter = 'all';
        activeSlotFilter = null;
        visibleLimit = PAGE_CHUNK;
        document.getElementById('searchInput').value = '';
        render();
      };
      return;
    }

    const tags = {
      req: { text: '必修', cls: 't-req' },
      dept: { text: '系選', cls: 't-dept' },
      im: { text: '資管', cls: 't-im' },
      csie: { text: '資工', cls: 't-csie' },
      core: { text: '體英國', cls: 't-core' },
      ge: { text: '通識', cls: 't-ge' },
      other: { text: '外系', cls: 't-other' },
    };

    const frag = document.createDocumentFragment();
    for (let i = 0; i < shown; i++) {
      const c = matches[i];
      const cat = classifyCourse(c);
      const tg = tags[cat];
      const checked = selectedIds.has(c.id);
      const isLocked = lockedIds.has(c.id);
      const conflicts = !checked ? getConflicts(c) : [];
      const hasLockedConflict = conflicts.some((o) => lockedIds.has(o.id));
      const passed = isAlreadyPassed(c, passedLookup);
      const userNote = prefs.personalNotes[c.code] || '';

      let seatLabel;
      let seatCls;
      if (c.dpt === prefs.majorDpt) {
        seatLabel = `外系 ${c.extCap} (本組 ${c.cap})`;
        seatCls = 'seat-own';
      } else if (c.extCap === 0) {
        seatLabel = `外系 0 / ${c.cap}`;
        seatCls = 'seat-zero';
      } else if (c.extCap <= 15) {
        seatLabel = `外系 ${c.extCap} / ${c.cap}`;
        seatCls = 'seat-low';
      } else {
        seatLabel = `外系 ${c.extCap} / ${c.cap}`;
        seatCls = 'seat-open';
      }

      const geTagExtra = cat === 'ge' && c.dpt ? `・${c.dpt}` : '';
      const langBadge = c.lang && c.lang !== '中文' ? `<span class="tag t-meta">${escapeHtml(c.lang)}</span>` : '';
      const kindBadge =
        c.kind === '不代入' || (c.kind && c.kind.includes('拒加'))
          ? `<span class="tag t-req">${escapeHtml(c.kind)}</span>`
          : '';
      const dkBadge = c.code.startsWith('DK') ? '<span class="tag t-im" title="學分學程合開班，選課前請確認是否另收學分費">學程合開(留意學分費)</span>' : '';
      const passedBadge = passed ? '<span class="tag t-passed">✓ 已修過</span>' : '';
      const termBadge = c.term === '學年' ? '<span class="tag t-meta">學年課</span>' : '';

      // Teacher grading generosity badge
      const sw = c.sweet || '未確認';
      let sweetCls = 't-sweet-unk';
      let sweetLabel = '給分未確認';
      if (sw === '極甜' || sw === '甜' || sw === '中偏甜') {
        sweetCls = 't-sweet-high';
        sweetLabel = sw === '極甜' ? '給分極甜' : sw === '甜' ? '給分甜' : '給分中偏甜';
      } else if (sw === '普通' || sw === '兩極') {
        sweetCls = 't-sweet-mid';
        sweetLabel = sw === '兩極' ? '評價兩極' : '給分普通';
      } else if (sw === '偏硬') {
        sweetCls = 't-sweet-hard';
        sweetLabel = '給分偏硬';
      }
      const sweetBadge = `<span class="tag ${sweetCls}" title="綜合公開學生評價（Dcard／PTT）">${sweetLabel}</span>`;

      // Official exam proportion quick badge
      let examBadge = '';
      if (c.sylStatus === 'ok' && typeof c.examPct === 'number') {
        if (c.examPct === 0) {
          examBadge = '<span class="tag t-noexam" title="官方大綱期中與期末考配分為 0%">無期中期末考</span>';
        } else {
          examBadge = `<span class="tag t-meta" title="官方大綱期中考＋期末考合計佔比">期中/期末 ${c.examPct}%</span>`;
        }
      }

      // Build the 3 core visible lines: (1) 在幹嘛 (2) 官方配分 (3) 老師給分口碑
      const whatText = c.shortWhat || c.sylSummary || (c.sylStatus === 'empty' ? `官方 ${currentSemId} 大綱尚未上傳（未確認）` : `尚未同步官方大綱（未確認）`);
      let gradeText = '';
      let gradeHasOfficial = false;
      if (c.grading) {
        gradeHasOfficial = true;
        gradeText = c.grading;
      } else if (c.shortGrade) {
        gradeText = `${c.shortGrade}`;
      } else if (c.sylStatus === 'empty') {
        gradeText = `官方 ${currentSemId} 配分尚未填寫（未確認）`;
      } else {
        gradeText = '尚未同步官方配分（未確認）';
      }

      let reviewText = '尚無公開評價（未確認）';
      let reviewCls = '';
      if (c.review) {
        const loadPart = c.load && c.load !== '未確認' ? `・${c.load}` : '';
        const srcPart = c.reviewSrc ? `（${c.reviewSrc}）` : '';
        reviewText = `【${sw}${loadPart}】${c.review}${srcPart}`;
        if (sw === '極甜' || sw === '甜' || sw === '中偏甜') reviewCls = 'rev-high';
        else if (sw === '偏硬') reviewCls = 'rev-hard';
      }

      const card = document.createElement('div');
      card.className = `card ${checked ? 'checked' : ''}`;
      card.innerHTML = `
        <label class="card-main">
          <input type="checkbox" ${checked ? 'checked' : ''} ${isLocked ? 'disabled' : ''} />
          <div class="c-body">
            <div class="c-row1">
              <div class="c-title-wrap">
                <span class="c-name">${escapeHtml(c.name)}</span>
                <span class="tag ${tg.cls}">${tg.text}${escapeHtml(geTagExtra)}</span>
                ${sweetBadge}${examBadge}${kindBadge}${dkBadge}${termBadge}${langBadge}${passedBadge}
              </div>
              <div class="c-right">
                <span class="seat-pill ${seatCls}" title="系統外系名額／總人數">${escapeHtml(seatLabel)}</span>
                <span class="c-cr">${c.cr} 學分</span>
              </div>
            </div>
            <div class="c-meta">${escapeHtml(c.deptName)} · ${escapeHtml(c.teacher)} · ${escapeHtml(c.timeText)} · ${escapeHtml(c.room)}</div>
            <div class="c-brief">
              <div class="c-brief-row"><b>在幹嘛：</b><span>${escapeHtml(whatText)}</span></div>
              <div class="c-brief-row"><b>配分：</b><span class="${gradeHasOfficial ? 'grade-strong' : ''}">${escapeHtml(gradeText)}</span></div>
              <div class="c-brief-row"><b>老師給分：</b><span class="${reviewCls}">${escapeHtml(reviewText)}</span></div>
              ${userNote ? `<div class="c-brief-row"><b>我的筆記：</b><span>${escapeHtml(userNote)}</span></div>` : ''}
            </div>
            ${
              conflicts.length
                ? `<div class="c-swap">${
                    hasLockedConflict
                      ? `⛔ 與已鎖定必修「${escapeHtml(conflicts.filter((x) => lockedIds.has(x.id)).map((x) => x.name).join('、'))}」衝堂`
                      : `↺ 勾選將自動換掉「${escapeHtml(conflicts.map((x) => x.name).join('、'))}」`
                  }</div>`
                : ''
            }
          </div>
        </label>
        <details class="c-more">
          <summary>完整大綱、配分細則與筆記 ▾</summary>
          <div class="more-box">
            <div><b>選課代碼：</b><span class="mono">${escapeHtml(c.code)}</span>${
              c.mainCode ? `（主開 <span class="mono">${escapeHtml(c.mainCode)}</span>）` : ''
            }｜<b>必選修：</b>${escapeHtml(c.reqAbr)}（${escapeHtml(c.term)}）｜<b>加減選：</b>${escapeHtml(c.kind)}</div>
            <div><b>修課年級：</b>${c.yMin}–${c.yMax} 年級｜<b>名額：</b>總 ${c.cap}／外系 ${c.extCap}${
              c.prio ? `｜<b>優先順序：</b>${escapeHtml(c.prio)}` : ''
            }</div>
            ${c.geGroup ? `<div><b>通識領域：</b>${escapeHtml(c.geField)} — ${escapeHtml(c.geGroup)}</div>` : ''}
            ${c.sylFull ? `<div><b>官方課程目標：</b>${escapeHtml(c.sylFull)}</div>` : ''}
            ${c.gradingExplain ? `<div><b>官方評量說明：</b>${escapeHtml(c.gradingExplain)}</div>` : ''}
            ${c.norms ? `<div><b>課堂規範：</b>${escapeHtml(c.norms)}</div>` : ''}
            ${c.book ? `<div><b>指定用書：</b>${escapeHtml(c.book)}</div>` : ''}
            ${c.note ? `<div><b>官方備註：</b>${escapeHtml(c.note)}</div>` : ''}
            ${c.detail ? `<div><b>補充整理：</b>${escapeHtml(c.detail)}</div>` : ''}
            ${c.skill ? `<div><b>教師專長：</b>${escapeHtml(c.skill)}</div>` : ''}
            <div class="more-actions">
              <button type="button" class="btn" data-copy-code="${escapeHtml(c.code)}">複製代碼</button>
              <a href="https://outline.fju.edu.tw/#/outLineSearch/searchView" target="_blank" rel="noopener">開啟輔大課程大綱查詢 ↗</a>
            </div>
            <input type="text" class="note-input" data-note-code="${escapeHtml(c.code)}" value="${escapeHtml(userNote)}" placeholder="寫一筆個人筆記（自動儲存在本機瀏覽器）..." />
          </div>
        </details>`;

      card.querySelector('input[type="checkbox"]').onchange = () => toggleCourse(c.id);
      card.querySelector('[data-copy-code]').onclick = () => copyText(c.code, `已複製代碼 ${c.code}`);
      card.querySelector('[data-note-code]').onchange = (e) => {
        const val = e.target.value.trim();
        if (val) prefs.personalNotes[c.code] = val;
        else delete prefs.personalNotes[c.code];
        savePrefs();
        showToast('已儲存個人筆記');
      };
      frag.appendChild(card);
    }

    scroller.appendChild(frag);

    if (matches.length > shown) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'load-more';
      moreBtn.textContent = `載入更多課程（還有 ${(matches.length - shown).toLocaleString()} 門）`;
      moreBtn.onclick = () => {
        visibleLimit += PAGE_CHUNK;
        renderCourseList(passedLookup);
      };
      scroller.appendChild(moreBtn);
    }

    scroller.scrollTop = prevScroll;
  }

  // --- Copy & PNG Export ---
  function copyText(text, successMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast(successMsg))
        .catch(() => fallbackCopy(text, successMsg));
    } else {
      fallbackCopy(text, successMsg);
    }
  }

  function fallbackCopy(text, successMsg) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(successMsg);
    } catch {
      prompt('請手動複製：', text);
    }
    document.body.removeChild(ta);
  }

  function copyAllCodes() {
    const all = [...selectedIds].map((id) => courseById.get(id)).filter(Boolean);
    if (!all.length) {
      showToast('目前課表還沒有選課');
      return;
    }
    const text = all
      .map((c) => `${c.code} ${c.name} (${c.cr}學分｜${c.timeText}｜${c.deptName}｜${c.kind})`)
      .join('\n');
    copyText(text, `已複製 ${all.length} 門課選課代碼`);
  }

  function exportPng() {
    const allActive = [...selectedIds].map((id) => courseById.get(id)).filter(Boolean);
    const totalCr = allActive.reduce((s, c) => s + c.cr, 0);
    const showD1 = !hideD1 || allActive.some((c) => hasD1(c));
    let maxEvening = 8;
    let maxDay = 4;
    for (const c of allActive) {
      for (const [d, p] of c.slots) {
        if (p > maxEvening) maxEvening = p;
        if (d > maxDay) maxDay = d;
      }
    }
    const dayCount = Math.min(Math.max(maxDay + 1, 5), 7);
    const periods = ALL_PERIODS.filter((p) => (p.idx !== 0 || showD1) && p.idx <= maxEvening);
    const periodIdxToRow = new Map(periods.map((p, r) => [p.idx, r]));

    const dpr = 2;
    const W = dayCount > 5 ? 1480 : 1320;
    const rowH = 82;
    const headH = 40;
    const gy = 92;
    const H = gy + headH + periods.length * rowH + 56;
    const canvas = document.createElement('canvas');
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 23px "Microsoft JhengHei", sans-serif';
    ctx.fillText(`輔大 ${currentSemId} 課表｜共 ${totalCr} 學分`, 28, 42);
    ctx.fillStyle = '#64748b';
    ctx.font = '13px "Microsoft JhengHei", sans-serif';
    ctx.fillText('紅＝必修｜藍＝系選｜橘＝資管｜紫＝體英國｜綠＝通識', 28, 68);

    const gx = 28;
    const timeW = 92;
    const colW = (W - 56 - timeW) / dayCount;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(gx, gy, W - 56, headH + periods.length * rowH);
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(gx, gy, W - 56, headH + periods.length * rowH);

    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(gx, gy, W - 56, headH);
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 14px "Microsoft JhengHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('節次', gx + timeW / 2, gy + 25);

    for (let idx = 0; idx < dayCount; idx++) {
      const dc = allActive
        .filter((c) => c.slots.length && c.slots[0][0] === idx)
        .reduce((s, c) => s + c.cr, 0);
      const x = gx + timeW + idx * colW;
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, gy);
      ctx.lineTo(x, gy + headH + periods.length * rowH);
      ctx.stroke();
      ctx.fillStyle = '#0f172a';
      ctx.fillText(`星期${DAYS[idx]} (${dc}學分)`, x + colW / 2, gy + 25);
    }

    periods.forEach((p, r) => {
      const y = gy + headH + r * rowH;
      if (p.id === 'DN') {
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(gx, y, W - 56, rowH);
      }
      ctx.strokeStyle = '#e2e8f0';
      ctx.beginPath();
      ctx.moveTo(gx, y);
      ctx.lineTo(gx + W - 56, y);
      ctx.stroke();
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 13.5px "Microsoft JhengHei", sans-serif';
      ctx.fillText(p.label, gx + timeW / 2, y + 34);
      ctx.fillStyle = '#64748b';
      ctx.font = '11.5px "Microsoft JhengHei", sans-serif';
      ctx.fillText(p.time, gx + timeW / 2, y + 54);
    });

    const styles = {
      req: { bg: '#fff1f2', border: '#e11d48', text: '#be123c' },
      dept: { bg: '#eff6ff', border: '#2563eb', text: '#1d4ed8' },
      im: { bg: '#fffbeb', border: '#d97706', text: '#b45309' },
      csie: { bg: '#ecfeff', border: '#0891b2', text: '#0e7490' },
      core: { bg: '#f5f3ff', border: '#7c3aed', text: '#6d28d9' },
      ge: { bg: '#ecfdf5', border: '#059669', text: '#047857' },
      other: { bg: '#fdf2f8', border: '#db2777', text: '#be185d' },
      zero: { bg: '#f1f5f9', border: '#64748b', text: '#475569' },
    };

    ctx.textAlign = 'left';
    const floating = [];
    for (const c of allActive) {
      if (!c.slots.length) {
        floating.push(c);
        continue;
      }
      const cat = classifyCourse(c);
      const st = styles[cat === 'req' && c.cr === 0 ? 'zero' : cat] || styles.other;
      const byDay = {};
      for (const [d, p] of c.slots) (byDay[d] = byDay[d] || []).push(p);
      for (const [dayStr, pArr] of Object.entries(byDay)) {
        const d = Number(dayStr);
        pArr.sort((a, b) => a - b);
        const rowIdx = periodIdxToRow.get(pArr[0]);
        if (rowIdx == null) continue;
        const x = gx + timeW + d * colW + 5;
        const y = gy + headH + rowIdx * rowH + 5;
        const w = colW - 10;
        const h = pArr.length * rowH - 10;
        ctx.fillStyle = st.bg;
        ctx.fillRect(x, y, w, h);
        ctx.fillStyle = st.border;
        ctx.fillRect(x, y, 4.5, h);
        ctx.fillStyle = '#0f172a';
        ctx.font = 'bold 13px "Microsoft JhengHei", sans-serif';
        ctx.fillText(c.name.slice(0, 14), x + 11, y + 22);
        ctx.fillStyle = '#475569';
        ctx.font = '11.5px "Microsoft JhengHei", sans-serif';
        ctx.fillText(`${c.teacher} · ${c.room}`.slice(0, 20), x + 11, y + 41);
        ctx.fillStyle = st.text;
        ctx.font = 'bold 11.5px "Microsoft JhengHei", sans-serif';
        ctx.fillText(`${c.cr} 學分`, x + 11, y + 59);
        ctx.fillStyle = '#64748b';
        ctx.font = '10.5px Consolas, monospace';
        ctx.fillText(c.code, x + 11, y + h - 9);
      }
    }

    ctx.fillStyle = '#475569';
    ctx.font = '12px "Microsoft JhengHei", sans-serif';
    const foot = floating.length
      ? `不佔節次：${floating.map((c) => `${c.name}(${c.code}・${c.cr}學分)`).join('、')}`
      : `學期資料庫：${currentSemId}（同步時間：${currentSemData.syncedAt.slice(0, 16).replace('T', ' ')}）`;
    ctx.fillText(foot, 28, H - 18);

    const a = document.createElement('a');
    a.download = `輔大_${currentSemId}_課表_${totalCr}學分.png`;
    a.href = canvas.toDataURL('image/png');
    a.click();
  }

  // --- Modals: Semester Sync & Settings / FJU-SIS-MCP ---
  function openSyncModal() {
    const box = document.getElementById('semListBox');
    box.innerHTML = (manifest?.semesters || [])
      .map(
        (s) => `
        <div class="sem-item">
          <div>
            <b>${escapeHtml(s.semId)}</b> ${escapeHtml(s.label)}
            <div style="font-size:11px;color:var(--muted)">共 ${s.totalCourses.toLocaleString()} 門（日間部 ${s.dayCourses.toLocaleString()} 門）· 同步：${escapeHtml(s.syncedAt.slice(0, 16).replace('T', ' '))}</div>
          </div>
          <button type="button" class="btn" data-switch-sem="${escapeHtml(s.semId)}">${s.semId === currentSemId ? '使用中' : '切換'}</button>
        </div>`
      )
      .join('');
    box.querySelectorAll('[data-switch-sem]').forEach((b) => {
      b.onclick = async () => {
        const target = b.dataset.switchSem;
        closeModal('syncModal');
        if (target !== currentSemId) {
          await switchSemester(target);
          showToast(`已切換至 ${target} 學期資料庫`);
        }
      };
    });

    document.getElementById('serverSyncArea').classList.toggle('hidden', !serverInfo.available);
    document.getElementById('staticSyncArea').classList.toggle('hidden', serverInfo.available);
    updateSyncCmdPreview();
    document.getElementById('syncModal').classList.remove('hidden');
  }

  function updateSyncCmdPreview() {
    const hy = document.getElementById('syncHyInput').value || '116';
    const ht = document.getElementById('syncHtSelect').value || '1';
    document.getElementById('syncCmdText').textContent = `py scripts/sync_semester.py ${hy}-${ht}`;
  }

  function openSettingsModal() {
    document.getElementById('prefMajorDpt').value = prefs.majorDpt;
    document.getElementById('prefGrade').value = String(prefs.grade);
    document.getElementById('prefSiblingDpts').value = (prefs.siblingDpts || []).join(',');
    document.getElementById('prefMaxCr').value = String(prefs.targets.maxCr);
    document.getElementById('prefMinCr').value = String(prefs.targets.minCr);
    document.getElementById('prefDeptGoal').value = String(prefs.targets.deptGoal);
    document.getElementById('prefExtGoal').value = String(prefs.targets.extGoal);
    document.getElementById('prefGeMax').value = String(prefs.targets.geMax);

    updatePassedSummary();
    document.getElementById('fetchFjusisBtn').classList.toggle('hidden', !serverInfo.available);
    document.getElementById('settingsModal').classList.remove('hidden');
  }

  function updatePassedSummary() {
    const n = (prefs.passedCourses || []).length;
    document.getElementById('passedSummary').textContent =
      n > 0 ? `已匯入 ${n} 門已修過課程（存在本機瀏覽器）` : '尚未匯入已修課程';
  }

  function parseFjuSisGrades(payload) {
    let rows = [];
    if (Array.isArray(payload)) rows = payload;
    else if (payload && Array.isArray(payload.grades)) rows = payload.grades;
    else if (payload && Array.isArray(payload.result)) rows = payload.result;
    else if (payload && Array.isArray(payload.data)) rows = payload.data;
    else throw new Error('JSON 格式不符，請貼上 `fjusis grades --json` 的陣列或物件結果');

    const passed = [];
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const name = String(r.couCNa || r.couCna || r.name || r.courseName || '').trim();
      const sbj = String(r.sbjNO || r.sbjNo || r.sbj || '').trim();
      const code = String(r.avaNO || r.jAvaNO || r.code || '').trim();
      if (!name && !sbj) continue;

      const rawScore = r.score ?? r.sco ?? r.grade ?? r.scr;
      const numScore = rawScore !== undefined && rawScore !== null && rawScore !== '' ? Number(rawScore) : NaN;
      const statusText = String(r.passFlag || r.status || r.scoreText || rawScore || '').toUpperCase();

      let isPass = true;
      if (!Number.isNaN(numScore)) {
        isPass = numScore >= 60;
      } else if (statusText.includes('不及格') || statusText === 'F' || statusText === 'N' || statusText.includes('扣考') || statusText.includes('停修')) {
        isPass = false;
      }
      if (!isPass) continue;

      passed.push({
        sbj,
        code,
        name,
        credit: Number(r.credit || r.cr || 0),
      });
    }
    return passed;
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  // --- Event Binding ---
  function bindEvents() {
    document.getElementById('semSelect').onchange = async (e) => {
      try {
        await switchSemester(e.target.value);
        showToast(`已切換至 ${e.target.value} 學期資料庫`);
      } catch (err) {
        showToast(err.message);
      }
    };

    document.getElementById('themeBtn').onclick = () => {
      prefs.dark = !prefs.dark;
      savePrefs();
      render();
    };

    document.getElementById('copyAllBtn').onclick = copyAllCodes;
    document.getElementById('exportPngBtn').onclick = exportPng;
    document.getElementById('loadReqBtn').onclick = loadDefaultRequired;

    document.getElementById('clearBtn').onclick = () => {
      for (const id of [...selectedIds]) {
        if (!lockedIds.has(id)) selectedIds.delete(id);
      }
      saveSemesterState();
      render();
      showToast('已清空所有未鎖定自選課程');
    };

    document.querySelectorAll('#catPills .seg').forEach((b) => {
      b.onclick = () => {
        activeCat = b.dataset.filter;
        visibleLimit = PAGE_CHUNK;
        document.getElementById('rightScroll').scrollTop = 0;
        render();
      };
    });

    document.querySelectorAll('#geSubPills .sub-seg').forEach((b) => {
      b.onclick = () => {
        activeGeField = b.dataset.ge;
        visibleLimit = PAGE_CHUNK;
        document.getElementById('rightScroll').scrollTop = 0;
        render();
      };
    });

    let searchTimer = null;
    document.getElementById('searchInput').oninput = (e) => {
      searchQuery = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        visibleLimit = PAGE_CHUNK;
        document.getElementById('rightScroll').scrollTop = 0;
        render();
      }, 90);
    };

    document.getElementById('sortSelect').onchange = (e) => {
      sortMode = e.target.value;
      visibleLimit = PAGE_CHUNK;
      document.getElementById('rightScroll').scrollTop = 0;
      render();
    };

    document.getElementById('divSelect').onchange = (e) => {
      divFilter = e.target.value;
      visibleLimit = PAGE_CHUNK;
      document.getElementById('rightScroll').scrollTop = 0;
      render();
    };

    document.querySelectorAll('#dayGroup .day-btn').forEach((b) => {
      b.onclick = () => {
        activeSlotFilter = null;
        dayFilter = b.dataset.day;
        visibleLimit = PAGE_CHUNK;
        document.getElementById('rightScroll').scrollTop = 0;
        render();
      };
    });

    document.getElementById('hideUnaddableBtn').onclick = () => {
      hideUnaddable = !hideUnaddable;
      visibleLimit = PAGE_CHUNK;
      render();
      showToast(hideUnaddable ? '已隱藏拒加、他系專題／導師時間與年級不符課程' : '已顯示包含不可加選在內的全部課程');
    };

    document.getElementById('hideD1Btn').onclick = () => {
      hideD1 = !hideD1;
      saveSemesterState();
      visibleLimit = PAGE_CHUNK;
      render();
      showToast(hideD1 ? '已排除早八 D1 課程' : '已顯示早八 D1 課程');
    };

    document.getElementById('onlySweetBtn').onclick = () => {
      onlySweet = !onlySweet;
      visibleLimit = PAGE_CHUNK;
      render();
    };

    document.getElementById('onlyNoExamBtn').onclick = () => {
      onlyNoExam = !onlyNoExam;
      visibleLimit = PAGE_CHUNK;
      render();
    };

    document.getElementById('onlyOpenBtn').onclick = () => {
      onlyOpenExt = !onlyOpenExt;
      visibleLimit = PAGE_CHUNK;
      render();
    };

    document.getElementById('noConflictBtn').onclick = () => {
      onlyNoConflict = !onlyNoConflict;
      visibleLimit = PAGE_CHUNK;
      render();
    };

    document.getElementById('slotChip').onclick = () => {
      activeSlotFilter = null;
      visibleLimit = PAGE_CHUNK;
      render();
    };

    document.getElementById('resetFiltersBtn').onclick = () => {
      searchQuery = '';
      sortMode = 'smart';
      divFilter = 'D';
      dayFilter = 'all';
      activeGeField = 'all';
      hideUnaddable = true;
      onlySweet = false;
      onlyNoExam = false;
      onlyOpenExt = false;
      onlyNoConflict = false;
      activeSlotFilter = null;
      visibleLimit = PAGE_CHUNK;
      document.getElementById('searchInput').value = '';
      document.getElementById('sortSelect').value = 'smart';
      document.getElementById('divSelect').value = 'D';
      render();
    };

    // Modals
    document.getElementById('syncModalBtn').onclick = openSyncModal;
    document.getElementById('settingsBtn').onclick = openSettingsModal;
    document.querySelectorAll('[data-close-modal]').forEach((b) => {
      b.onclick = () => closeModal(b.dataset.closeModal);
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.onclick = (e) => {
        if (e.target === bg) bg.classList.add('hidden');
      };
    });

    document.getElementById('syncHyInput').oninput = updateSyncCmdPreview;
    document.getElementById('syncHtSelect').onchange = updateSyncCmdPreview;
    document.getElementById('copySyncCmdBtn').onclick = () => {
      copyText(document.getElementById('syncCmdText').textContent, '已複製同步指令');
    };

    document.getElementById('runSyncBtn').onclick = async () => {
      const hy = document.getElementById('syncHyInput').value.trim();
      const ht = document.getElementById('syncHtSelect').value;
      const sem = `${hy}-${ht}`;
      const btn = document.getElementById('runSyncBtn');
      const status = document.getElementById('syncStatusText');
      btn.disabled = true;
      status.textContent = `正在從輔大 SIS 同步 ${sem} 全部開課（約 15 秒）...`;
      try {
        const resp = await fetch('/api/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ semester: sem }),
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || '同步失敗');
        manifest = data.manifest;
        window.__FJU_MANIFEST__ = manifest;
        delete semesterCache[sem];
        status.textContent = `同步完成：${sem} 共 ${data.synced.totalCourses.toLocaleString()} 門課！`;
        await switchSemester(sem, true);
        openSyncModal();
        showToast(`已同步並切換至 ${sem}（${data.synced.totalCourses.toLocaleString()} 門課）`);
      } catch (err) {
        status.textContent = `失敗：${err.message}`;
      } finally {
        btn.disabled = false;
      }
    };

    document.getElementById('savePrefsBtn').onclick = () => {
      prefs.majorDpt = document.getElementById('prefMajorDpt').value;
      prefs.grade = Number(document.getElementById('prefGrade').value) || 3;
      prefs.siblingDpts = document
        .getElementById('prefSiblingDpts')
        .value.split(/[,，\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      prefs.targets = {
        maxCr: Number(document.getElementById('prefMaxCr').value) || 25,
        minCr: Number(document.getElementById('prefMinCr').value) || 12,
        deptGoal: Number(document.getElementById('prefDeptGoal').value) || 0,
        extGoal: Number(document.getElementById('prefExtGoal').value) || 0,
        geMax: Number(document.getElementById('prefGeMax').value) || 2,
      };
      savePrefs();
      if (currentSemData) populateDepartmentSelects(currentSemData);
      closeModal('settingsModal');
      render();
      showToast('已更新個人設定');
    };

    document.getElementById('importGradesBtn').onclick = () => {
      const raw = document.getElementById('sisGradesInput').value.trim();
      if (!raw) {
        showToast('請先貼上 fjusis grades --json 輸出內容');
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        const passed = parseFjuSisGrades(parsed);
        prefs.passedCourses = passed;
        savePrefs();
        updatePassedSummary();
        render();
        showToast(`成功匯入 ${passed.length} 門已修過課程`);
      } catch (err) {
        showToast(`解析失敗：${err.message}`);
      }
    };

    document.getElementById('fetchFjusisBtn').onclick = async () => {
      const btn = document.getElementById('fetchFjusisBtn');
      btn.disabled = true;
      try {
        const resp = await fetch('/api/fju-sis/grades', { cache: 'no-store' });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || '無法從本機 fjusis 讀取成績');
        const passed = parseFjuSisGrades(data.grades);
        prefs.passedCourses = passed;
        savePrefs();
        updatePassedSummary();
        render();
        showToast(`已從本機 fjusis 匯入 ${passed.length} 門已修過課程`);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    };

    document.getElementById('clearPassedBtn').onclick = () => {
      prefs.passedCourses = [];
      savePrefs();
      updatePassedSummary();
      render();
      showToast('已清除匯入的已修課程紀錄');
    };

    document.getElementById('exportBackupBtn').onclick = () => {
      const schedules = {};
      for (const s of manifest?.semesters || []) {
        const raw = localStorage.getItem(SEM_KEY_PREFIX + s.semId);
        if (raw) schedules[s.semId] = JSON.parse(raw);
      }
      const blob = new Blob([JSON.stringify({ prefs, schedules }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.download = `fju_course_picker_backup_${new Date().toISOString().slice(0, 10)}.json`;
      a.href = URL.createObjectURL(blob);
      a.click();
      URL.revokeObjectURL(a.href);
    };

    document.getElementById('importBackupInput').onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (data.prefs) {
          prefs = { ...structuredClone(DEFAULT_PREFS), ...data.prefs };
          savePrefs();
        }
        if (data.schedules && typeof data.schedules === 'object') {
          for (const [sem, st] of Object.entries(data.schedules)) {
            localStorage.setItem(SEM_KEY_PREFIX + sem, JSON.stringify(st));
          }
        }
        await switchSemester(currentSemId);
        closeModal('settingsModal');
        showToast('已還原排課備份');
      } catch (err) {
        showToast(`匯入備份失敗：${err.message}`);
      } finally {
        e.target.value = '';
      }
    };
  }

  // Expose minimal hooks for automated verification tests
  window.__FJU_PICKER__ = {
    getState: () => ({
      currentSemId,
      totalCourses: currentSemData?.totalCourses || 0,
      selectedIds: [...selectedIds],
      lockedIds: [...lockedIds],
      activeCat,
      serverInfo,
    }),
    toggleCourse,
    toggleLock,
    switchSemester,
    exportPng,
    parseFjuSisGrades,
  };

  async function init() {
    bindEvents();
    try {
      await Promise.all([loadManifest(), probeLocalServer()]);
      const targetSem =
        prefs.lastSem && manifest.semesters.some((s) => s.semId === prefs.lastSem)
          ? prefs.lastSem
          : manifest.defaultSemester;
      if (!targetSem) throw new Error('資料庫中尚無任何學期資料，請先執行 sync_semester.py');
      await switchSemester(targetSem);
    } catch (err) {
      document.getElementById('resultCount').textContent = `載入失敗：${err.message}`;
      showToast(err.message);
    }
  }

  init();
})();
