(function () {
  "use strict";

  const DATA = window.ROME_TRIP_DATA;
  if (!DATA) {
    console.error("Brak danych window.ROME_TRIP_DATA");
    return;
  }

  const PHOTO_BY_ID = new Map(DATA.photos.map((p) => [p.id, p]));
  const STOP_BY_ID = new Map(DATA.stops.map((s) => [s.id, s]));
  const DAY_BY_KEY = new Map(DATA.days.map((d) => [d.day, d]));

  const ROMAN_DAYS = { 1: "I", 2: "II", 3: "III", 4: "IV", 5: "V" };
  const GPS_LABELS = {
    exif: "GPS z EXIF",
    "time-matched": "Dopasowano czasem",
    "visual-inferred": "Weryfikacja wizualna",
  };
  const SPEEDS = [0.5, 1, 2, 4];
  const STORAGE_KEY = "rzym2026_cinema_selection_v1";

  function computeDefaultSelectionIds() {
    const ids = new Set();
    for (const s of DATA.stops) {
      const sPhotos = s.photoIds.map((id) => PHOTO_BY_ID.get(id)).filter(Boolean);
      if (!sPhotos.length) continue;
      const limit = sPhotos.length <= 2 ? sPhotos.length : s.photoCount >= 18 ? 4 : s.photoCount >= 8 ? 3 : 2;
      const chosen = [];
      const chosenIds = new Set();
      const allowed = new Set(sPhotos.map((p) => p.id));

      for (const fid of s.featuredPhotoIds) {
        if (allowed.has(fid) && chosen.length < limit && !chosenIds.has(fid)) {
          chosen.push(PHOTO_BY_ID.get(fid));
          chosenIds.add(fid);
        }
      }
      for (const p of sPhotos) {
        if (p.mediaType === "video" && !chosenIds.has(p.id)) {
          chosen.push(p);
          chosenIds.add(p.id);
        }
      }
      for (const p of sPhotos) {
        if (chosen.length >= limit) break;
        if (!chosenIds.has(p.id)) {
          chosen.push(p);
          chosenIds.add(p.id);
        }
      }
      for (const p of chosen) ids.add(p.id);
    }
    return ids;
  }

  const DEFAULT_SELECTION_IDS = computeDefaultSelectionIds();

  function encodeSelectionBitmask(idSet) {
    const n = DATA.photos.length;
    const bytes = new Uint8Array(Math.ceil(n / 8));
    for (let i = 0; i < n; i++) {
      if (idSet.has(DATA.photos[i].id)) {
        bytes[i >> 3] |= 1 << (i & 7);
      }
    }
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function decodeSelectionBitmask(encoded) {
    if (!encoded || !/^[A-Za-z0-9_-]{1,88}$/.test(encoded)) return null;
    try {
      const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
      const bin = atob(b64 + pad);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const ids = new Set();
      const n = DATA.photos.length;
      for (let i = 0; i < n; i++) {
        const bi = i >> 3;
        if (bi < bytes.length && ((bytes[bi] >> (i & 7)) & 1)) {
          ids.add(DATA.photos[i].id);
        }
      }
      return ids;
    } catch {
      return null;
    }
  }

  function loadInitialSelection() {
    let mode = "highlights";
    let fromShareUrl = false;
    try {
      const params = new URLSearchParams(window.location.search);
      let kinoParam = params.get("kino");
      if (!kinoParam && window.location.hash.startsWith("#kino=")) {
        kinoParam = window.location.hash.slice(6);
      }
      if (kinoParam === "all") {
        mode = "all";
      } else if (kinoParam) {
        const decoded = decodeSelectionBitmask(kinoParam);
        if (decoded) {
          fromShareUrl = true;
          return { ids: decoded, mode: "highlights", fromShareUrl };
        }
      }
    } catch {
      // Ignore URL parsing issues
    }

    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          const valid = new Set(arr.filter((id) => PHOTO_BY_ID.has(id)));
          return { ids: valid, mode, fromShareUrl };
        }
      }
    } catch {
      // Ignore storage access issues
    }

    return { ids: new Set(DEFAULT_SELECTION_IDS), mode, fromShareUrl };
  }

  const INITIAL_SEL = loadInitialSelection();
  const MOBILE_MQ = window.matchMedia("(max-width: 768px)");
  function isMobileViewport() {
    return MOBILE_MQ.matches;
  }

  const state = {
    view: "cinema", // "cinema" | "map" | "archive"
    day: "all",
    author: "all", // "all" | "Aber" | "Klaudia"
    mode: INITIAL_SEL.mode, // "highlights" | "all"
    selectedIds: INITIAL_SEL.ids,
    speedIdx: 1, // 1x
    playing: false,
    playlist: [],
    index: 0,
    pipCollapsed: isMobileViewport(),
    filmstripOpen: false,
    drawerOpen: false,
    drawerTab: "photo", // "photo" | "trip"
    archiveStop: "all",
    archiveGps: "all",
    archiveQuery: "",
    archiveSelectMode: false,
    archiveSelFilter: "all", // "all" | "selected" | "unselected"
    archiveFiltersOpen: false,
    lastToggledArchiveId: null,
    cleanCinemaView: false,
    fullMapScope: "rome", // "rome" | "all"
    fullMapSat: false,
    fullMapDots: false,
    selectedMapStopId: null,
  };

  let currentArchiveList = [];
  let toastTimer = null;
  let toastUndoFn = null;

  function isCustomSelection() {
    if (state.selectedIds.size !== DEFAULT_SELECTION_IDS.size) return true;
    for (const id of state.selectedIds) {
      if (!DEFAULT_SELECTION_IDS.has(id)) return true;
    }
    return false;
  }

  function persistSelection() {
    const custom = isCustomSelection();
    try {
      if (!custom) window.localStorage.removeItem(STORAGE_KEY);
      else window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...state.selectedIds]));
    } catch {
      // Ignore storage restrictions
    }
    // Keep URL ?kino= in sync if user arrived via a shared link
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("kino")) {
        if (custom) url.searchParams.set("kino", encodeSelectionBitmask(state.selectedIds));
        else url.searchParams.delete("kino");
        window.history.replaceState(null, "", url.toString());
      }
    } catch {
      // Ignore file:// URL history errors
    }
  }

  function buildShareUrl() {
    const base = `${window.location.origin}${window.location.pathname}`;
    return `${base}?kino=${encodeSelectionBitmask(state.selectedIds)}`;
  }

  function copyShareLink() {
    const url = buildShareUrl();
    const msg = `Skopiowano link do selekcji KINO (${state.selectedIds.size} kadrów)`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(url)
        .then(() => showToast(msg))
        .catch(() => fallbackCopy(url, msg));
    } else {
      fallbackCopy(url, msg);
    }
  }

  function fallbackCopy(text, msg) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast(msg);
    } catch {
      window.prompt("Skopiuj link do wybranej selekcji KINO:", text);
    }
    document.body.removeChild(ta);
  }

  function showToast(text, undoCallback = null) {
    const el = document.getElementById("cinemaToast");
    const txt = document.getElementById("cinemaToastText");
    const undoBtn = document.getElementById("cinemaToastUndo");
    if (!el || !txt || !undoBtn) return;

    txt.textContent = text;
    toastUndoFn = typeof undoCallback === "function" ? undoCallback : null;
    undoBtn.hidden = !toastUndoFn;
    el.hidden = false;

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
      toastUndoFn = null;
    }, toastUndoFn ? 5600 : 3200);
  }

  // Playback & map handles
  let slideRaf = null;
  let slideStartTs = 0;
  let slideDurMs = 3400;
  let pipMap = null;
  let pipTile = null;
  let pipStopsGroup = null;
  let pipDotsGroup = null;
  let pipPlaneMarker = null;
  let pipPinByStop = new Map();
  let lastCoords = null;
  let planeRaf = null;

  let fullMap = null;
  let fullTile = null;
  let fullStopsGroup = null;
  let fullDotsGroup = null;

  function esc(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function haversineKm(a, b, c, d) {
    const R = 6371;
    const rad = Math.PI / 180;
    const dLat = (c - a) * rad;
    const dLon = (d - b) * rad;
    const x =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(a * rad) * Math.cos(c * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }

  function calcBearing(a, b, c, d) {
    const rad = Math.PI / 180;
    const dLon = (d - b) * rad;
    const y = Math.sin(dLon) * Math.cos(c * rad);
    const x = Math.cos(a * rad) * Math.sin(c * rad) - Math.sin(a * rad) * Math.cos(c * rad) * Math.cos(dLon);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  function getFilteredStops() {
    return DATA.stops.filter((s) => {
      if (state.day !== "all" && s.day !== state.day) return false;
      if (state.author === "Aber" && s.aberCount === 0) return false;
      if (state.author === "Klaudia" && s.klaudiaCount === 0) return false;
      return true;
    });
  }

  function getStopPhotos(stop) {
    return stop.photoIds
      .map((id) => PHOTO_BY_ID.get(id))
      .filter((p) => p && (state.author === "all" || p.author === state.author));
  }

  function getFilteredPhotos(withArchiveFilters = false, ignoreSelFilter = false) {
    return DATA.photos.filter((p) => {
      if (state.day !== "all" && p.day !== state.day) return false;
      if (state.author !== "all" && p.author !== state.author) return false;
      if (withArchiveFilters) {
        if (state.archiveStop !== "all" && p.stopId !== state.archiveStop) return false;
        if (state.archiveGps !== "all" && p.gpsSource !== state.archiveGps) return false;
        if (state.archiveQuery) {
          const q = state.archiveQuery.toLowerCase();
          const hay = `${p.stopTitle} ${p.district} ${p.filename} ${p.author} ${p.gpsNote}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (!ignoreSelFilter) {
          if (state.archiveSelFilter === "selected" && !state.selectedIds.has(p.id)) return false;
          if (state.archiveSelFilter === "unselected" && state.selectedIds.has(p.id)) return false;
        }
      }
      return true;
    });
  }

  /* ==================== PLAYLIST BUILDER ==================== */
  function buildPlaylist(preservePhotoId = null) {
    const stops = getFilteredStops();
    const selected = [];
    const all = [];

    for (const s of stops) {
      const sPhotos = getStopPhotos(s);
      if (!sPhotos.length) continue;
      all.push(...sPhotos);
      for (const p of sPhotos) {
        if (state.selectedIds.has(p.id)) selected.push(p);
      }
    }

    const chosenList = state.mode === "highlights" ? selected : all;
    let cumFlight = 0;
    let cumRome = 0;
    let prevStop = null;
    let prevRome = null;

    state.playlist = chosenList.map((photo, idx) => {
      const stop = STOP_BY_ID.get(photo.stopId);
      const dayObj = DAY_BY_KEY.get(photo.day);
      const isNewStop = idx === 0 || chosenList[idx - 1].stopId !== photo.stopId;

      if (isNewStop && prevStop && stop.id !== prevStop.id) {
        const dKm = haversineKm(prevStop.lat, prevStop.lon, stop.lat, stop.lon);
        if (prevStop.region !== "rome" || stop.region !== "rome") cumFlight += dKm;
      }
      if (isNewStop && stop.region === "rome" && stop.category !== "transport") {
        if (prevRome && prevRome.day === stop.day) {
          cumRome += haversineKm(prevRome.lat, prevRome.lon, stop.lat, stop.lon);
        }
        prevRome = stop;
      }
      if (isNewStop) prevStop = stop;

      return {
        photo,
        stop,
        dayObj,
        isNewStop,
        cumFlightKm: Math.round(cumFlight),
        cumRomeKm: Number(cumRome.toFixed(1)),
      };
    });

    if (preservePhotoId) {
      const found = state.playlist.findIndex((e) => e.photo.id === preservePhotoId);
      state.index = found >= 0 ? found : Math.min(state.index, Math.max(0, state.playlist.length - 1));
    } else if (state.index >= state.playlist.length) {
      state.index = 0;
    }

    const totalAll = getFilteredPhotos(false).length;
    document.getElementById("archiveNavLabel").textContent = `${totalAll} KADRÓW`;
    renderScrubberTicks();
    renderFilmstrip();
  }

  function renderScrubberTicks() {
    const scrubber = document.getElementById("cinemaScrubber");
    const max = Math.max(0, state.playlist.length - 1);
    scrubber.max = String(max);
    scrubber.value = String(state.index);

    const ticksEl = document.getElementById("scrubberTicks");
    if (state.playlist.length <= 1) {
      ticksEl.innerHTML = "";
      return;
    }
    const dayStarts = [];
    let lastDay = null;
    state.playlist.forEach((e, i) => {
      if (e.photo.day !== lastDay) {
        if (i > 0) dayStarts.push(i);
        lastDay = e.photo.day;
      }
    });
    ticksEl.innerHTML = dayStarts
      .map((i) => `<span class="scrubber-tick" style="left:${(i / max) * 100}%"></span>`)
      .join("");
  }

  function renderFilmstrip() {
    const el = document.getElementById("cinemaFilmstrip");
    el.innerHTML = state.playlist
      .map(
        (e, i) => `
      <button class="strip-thumb ${i === state.index ? "is-active" : ""}" data-strip-idx="${i}" data-strip-photo="${esc(e.photo.id)}" title="#${e.stop.globalOrder} ${esc(e.stop.title)} · ${esc(e.photo.timeLabel)}">
        <img src="${esc(e.photo.thumb)}" alt="${esc(e.stop.title)}" loading="lazy" />
        ${e.photo.mediaType === "video" ? `<span class="strip-vid">▶</span>` : ""}
        ${state.mode === "all" && state.selectedIds.has(e.photo.id) ? `<span class="strip-star">★</span>` : ""}
      </button>
    `
      )
      .join("");
  }

  /* ==================== DARK PIP MAP (NO CONNECTING LINES!) ==================== */
  function initPipMap() {
    if (pipMap) {
      pipMap.invalidateSize();
      return;
    }
    const el = document.getElementById("pipMap");
    if (!el || typeof L === "undefined") return;
    el.classList.add("map-dark-tiles");

    pipMap = L.map(el, {
      zoomControl: false,
      attributionControl: false,
      scrollWheelZoom: true,
    }).setView([41.9015, 12.487], 14);

    pipTile = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(pipMap);
    pipDotsGroup = L.layerGroup().addTo(pipMap);
    pipStopsGroup = L.layerGroup().addTo(pipMap);
    rebuildPipPins();
  }

  function rebuildPipPins() {
    if (!pipMap) return;
    pipStopsGroup.clearLayers();
    pipPinByStop.clear();

    const firstFrameByStop = new Map();
    state.playlist.forEach((e, i) => {
      if (!firstFrameByStop.has(e.stop.id)) firstFrameByStop.set(e.stop.id, i);
    });

    for (const s of getFilteredStops()) {
      const icon = L.divIcon({
        className: "dark-pin-wrap",
        html: `<div class="dark-pin">${s.globalOrder}</div>`,
        iconSize: [22, 22],
        iconAnchor: [11, 11],
      });
      const m = L.marker([s.lat, s.lon], { icon, zIndexOffset: s.globalOrder * 5 });
      m.bindTooltip(`#${s.globalOrder} ${s.title}`, { direction: "top" });
      m.on("click", () => {
        const targetIdx = firstFrameByStop.get(s.id);
        if (targetIdx !== undefined) goToFrame(targetIdx, { animateMove: true });
      });
      m.addTo(pipStopsGroup);
      pipPinByStop.set(s.id, m);
    }
  }

  function updatePipMapForEntry(entry, animateMove) {
    if (!pipMap || state.pipCollapsed) return;
    const { photo: p, stop: s } = entry;

    // Highlight active numbered pin (no connecting lines!)
    pipPinByStop.forEach((marker, sid) => {
      const el = marker.getElement();
      if (!el) return;
      const pin = el.querySelector(".dark-pin");
      if (pin) pin.classList.toggle("is-active", sid === s.id);
      marker.setZIndexOffset(sid === s.id ? 800 : 10);
    });

    // Clickable sibling photo dots for active stop
    pipDotsGroup.clearLayers();
    const frameByPhotoId = new Map(state.playlist.map((e, i) => [e.photo.id, i]));
    for (const sib of getStopPhotos(s)) {
      const isCur = sib.id === p.id;
      const dot = L.circleMarker([sib.lat, sib.lon], {
        radius: isCur ? 5 : 3.5,
        color: "#0b0b0d",
        weight: 1,
        fillColor: isCur ? "#d9a05b" : sib.author === "Aber" ? "#e07a47" : "#4aa39b",
        fillOpacity: isCur ? 1 : 0.78,
      });
      dot.on("click", () => {
        const fIdx = frameByPhotoId.get(sib.id);
        if (fIdx !== undefined) goToFrame(fIdx, { animateMove: false });
      });
      dot.addTo(pipDotsGroup);
    }

    // Airplane icon ONLY during flight leg (Wrocław -> Czechia -> Rome approach)
    const target = [p.lat, p.lon];
    const prev = animateMove && lastCoords ? lastCoords : target;
    const distKm = haversineKm(prev[0], prev[1], target[0], target[1]);
    const isFlight =
      s.id === "d1_wroclaw" ||
      s.id === "d1_flight" ||
      s.id === "d1_approach" ||
      (animateMove && distKm > 40);

    if (planeRaf) {
      cancelAnimationFrame(planeRaf);
      planeRaf = null;
    }

    if (isFlight) {
      const deg = distKm > 0.05 ? calcBearing(prev[0], prev[1], target[0], target[1]) : 190;
      const planeIcon = L.divIcon({
        className: "dark-pin-wrap",
        html: `<div class="plane-pin" style="transform:rotate(${deg.toFixed(0)}deg)"><svg width="24" height="24" viewBox="0 0 24 24" fill="#d9a05b" stroke="#0b0b0d" stroke-width="1.2"><path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/></svg></div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15],
      });
      if (!pipPlaneMarker) {
        pipPlaneMarker = L.marker(target, { icon: planeIcon, zIndexOffset: 1000 }).addTo(pipMap);
      } else {
        pipPlaneMarker.setIcon(planeIcon);
      }
      if (animateMove && distKm > 1) {
        const t0 = performance.now();
        const dur = 750;
        const step = (now) => {
          const t = Math.min(1, (now - t0) / dur);
          const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          pipPlaneMarker.setLatLng([
            prev[0] + (target[0] - prev[0]) * ease,
            prev[1] + (target[1] - prev[1]) * ease,
          ]);
          if (t < 1) planeRaf = requestAnimationFrame(step);
          else planeRaf = null;
        };
        planeRaf = requestAnimationFrame(step);
      } else {
        pipPlaneMarker.setLatLng(target);
      }
    } else if (pipPlaneMarker) {
      pipMap.removeLayer(pipPlaneMarker);
      pipPlaneMarker = null;
    }

    const zoom =
      s.id === "d1_wroclaw"
        ? 10
        : s.id === "d1_flight"
        ? 5
        : s.id === "d1_approach"
        ? 11
        : s.id === "d1_appia"
        ? 12
        : 14;
    pipMap.invalidateSize(false);
    const sz = pipMap.getSize();
    if (animateMove && sz.x > 0 && sz.y > 0) {
      pipMap.flyTo(target, zoom, { duration: 0.65 });
    } else {
      pipMap.setView(target, zoom, { animate: false });
    }
    lastCoords = target;
  }

  /* ==================== CINEMA FRAME RENDERING ==================== */
  function currentSpeed() {
    return SPEEDS[state.speedIdx];
  }

  function computeDurationMs(entry) {
    const base = entry.photo.mediaType === "video" ? 6500 : entry.isNewStop ? 3800 : 2800;
    return Math.max(600, Math.round(base / currentSpeed()));
  }

  function syncModeTag() {
    const tag = document.getElementById("modeTag");
    if (!tag) return;
    if (state.mode === "all") {
      tag.textContent = "WSZYSTKIE";
      tag.classList.remove("is-custom");
    } else if (isCustomSelection()) {
      tag.textContent = "WŁASNA";
      tag.classList.add("is-custom");
    } else {
      tag.textContent = "SELEKCJA";
      tag.classList.remove("is-custom");
    }
  }

  function syncStarButtonForCurrent() {
    const btn = document.getElementById("btnStarCurrent");
    const glyph = document.getElementById("starGlyph");
    if (!btn || !glyph) return;
    const entry = state.playlist[state.index];
    if (!entry) {
      btn.disabled = true;
      btn.classList.remove("is-selected");
      glyph.textContent = "☆";
      btn.title = "Brak aktywnego kadru";
      return;
    }
    const isSel = state.selectedIds.has(entry.photo.id);
    btn.disabled = false;
    btn.classList.toggle("is-selected", isSel);
    glyph.textContent = isSel ? "★" : "☆";
    btn.title = isSel
      ? "W selekcji KINO — kliknij lub naciśnij S, aby usunąć"
      : "Poza selekcją KINO — kliknij lub naciśnij S, aby dodać";
  }

  function renderCinemaEmptyState() {
    pauseCinema();
    document.getElementById("cinemaCaption").hidden = true;
    document.getElementById("pipMapShell").hidden = true;
    document.getElementById("pipReopenBtn").hidden = true;
    document.getElementById("edgePrev").hidden = true;
    document.getElementById("edgeNext").hidden = true;
    document.getElementById("slideHairlineFill").style.width = "0%";
    document.getElementById("frameCounter").textContent = "0 / 0";
    syncModeTag();
    syncStarButtonForCurrent();
    document.getElementById("odometer").textContent = "✈ 0 km";
    document.getElementById("cinemaScrubber").max = "0";
    document.getElementById("cinemaScrubber").value = "0";
    document.getElementById("scrubberFill").style.width = "0%";

    const isTotallyEmpty = state.selectedIds.size === 0;
    const mediaEl = document.getElementById("cinemaMedia");
    mediaEl.innerHTML = `
      <div class="cinema-empty-state">
        <h2 class="cinema-empty-title">${isTotallyEmpty ? "Twoja selekcja KINO jest pusta" : "Brak wybranych kadrów dla tego filtra"}</h2>
        <p class="cinema-empty-desc">
          ${
            isTotallyEmpty
              ? "Zaznacz zdjęcia w zakładce 291 KADRÓW, aby ułożyć własny pokaz filmowy z wyprawy."
              : "Żadne z wyselekcjonowanych zdjęć nie pasuje do wybranego dnia lub autora."
          }
        </p>
        <div class="cinema-empty-actions">
          <button class="empty-btn primary" data-empty-action="curate">Wybierz zdjęcia w 291 KADRÓW</button>
          <button class="empty-btn" data-empty-action="all">Pokaż wszystkie w KINO</button>
          ${isCustomSelection() ? `<button class="empty-btn" data-empty-action="reset">Przywróć domyślną (${DEFAULT_SELECTION_IDS.size})</button>` : ""}
        </div>
      </div>
    `;
  }

  function shouldUseContainForStage(photo) {
    const photoAspect = photo.height ? photo.width / photo.height : 1.33;
    const frame = document.getElementById("cinemaFrame");
    const w = frame?.clientWidth || window.innerWidth;
    const h = frame?.clientHeight || window.innerHeight;
    const stageAspect = h > 0 ? w / h : 1.6;
    const mismatch = Math.max(photoAspect / stageAspect, stageAspect / photoAspect);
    return mismatch > 1.52;
  }

  function refreshCurrentPhotoFraming() {
    const entry = state.playlist[state.index];
    if (!entry || entry.photo.mediaType !== "image") return;
    const mediaEl = document.getElementById("cinemaMedia");
    const img = mediaEl?.querySelector(".cinema-img");
    if (!img || img.classList.contains("is-zoomed")) return;
    const useContain = shouldUseContainForStage(entry.photo);
    img.classList.toggle("fit-contain", useContain);
    img.classList.toggle("ken-burns", !useContain);
    let blurEl = mediaEl.querySelector(".cinema-blur-bg");
    if (useContain && !blurEl) {
      mediaEl.insertAdjacentHTML(
        "afterbegin",
        `<div class="cinema-blur-bg" style="background-image:url('${esc(entry.photo.thumb)}')"></div>`
      );
    } else if (!useContain && blurEl) {
      blurEl.remove();
    }
  }

  function goToFrame(idx, opts = {}) {
    if (!state.playlist.length) {
      renderCinemaEmptyState();
      return;
    }
    document.getElementById("cinemaCaption").hidden = false;
    document.getElementById("edgePrev").hidden = false;
    document.getElementById("edgeNext").hidden = false;
    document.getElementById("pipMapShell").hidden = state.pipCollapsed;
    document.getElementById("pipReopenBtn").hidden = !state.pipCollapsed;

    const clamped = Math.max(0, Math.min(state.playlist.length - 1, idx));
    state.index = clamped;
    const entry = state.playlist[clamped];
    const { photo: p, stop: s, dayObj: d } = entry;

    slideDurMs = computeDurationMs(entry);
    slideStartTs = performance.now();
    document.getElementById("slideHairlineFill").style.width = "0%";

    // 1. Orientation-aware Media Stage (portrait fills phones; landscape fits cleanly without harsh cropping!)
    const mediaEl = document.getElementById("cinemaMedia");
    if (p.mediaType === "video" && p.video) {
      mediaEl.innerHTML = `
        <div class="cinema-blur-bg" style="background-image:url('${esc(p.thumb)}')"></div>
        <video class="cinema-video" controls playsinline muted autoplay poster="${esc(p.full)}" src="${esc(p.video)}"></video>
      `;
      const vid = mediaEl.querySelector("video");
      if (vid) {
        vid.addEventListener("volumechange", () => {
          if (!vid.muted) pauseCinema();
        });
      }
    } else {
      const useContain = shouldUseContainForStage(p);
      mediaEl.innerHTML = `
        ${useContain ? `<div class="cinema-blur-bg" style="background-image:url('${esc(p.thumb)}')"></div>` : ""}
        <img class="cinema-img ${useContain ? "fit-contain" : "ken-burns"}" style="--slide-dur:${(slideDurMs / 1000 + 0.6).toFixed(2)}s" src="${esc(p.full)}" alt="${esc(s.title)}" />
      `;
    }

    // Preload next image cleanly
    const nxt = state.playlist[clamped + 1];
    if (nxt && nxt.photo.mediaType === "image") {
      const pre = new Image();
      pre.src = nxt.photo.full;
    }

    // 2. Editorial Caption Overlay
    const roman = ROMAN_DAYS[d.dayNumber] || d.dayNumber;
    const dayDateShort = d.dateLabel.replace(" 2026", "").toUpperCase();
    document.getElementById("capEyebrow").textContent = `DZIEŃ ${roman}  ·  ${dayDateShort}  ·  ${p.timeLabel}`;
    document.getElementById("capTitle").textContent = s.title;
    document.getElementById("capDistrict").textContent = s.district;
    document.getElementById("capAuthor").textContent = p.author;
    document.getElementById("capCamera").textContent = p.camera || "Aparat";
    document.getElementById("capGps").textContent = GPS_LABELS[p.gpsSource];

    // 3. PiP Coords & Reopen chip
    document.getElementById("pipCoords").textContent = `${p.lat.toFixed(4)}°N  ${p.lon.toFixed(4)}°E`;
    document.getElementById("pipReopenStop").textContent = `#${s.globalOrder}`;

    // 4. Bottom Bar Counter, Mode, Star, Odometer & Scrubber
    document.getElementById("frameCounter").textContent = `${clamped + 1} / ${state.playlist.length}`;
    syncModeTag();
    syncStarButtonForCurrent();
    document.getElementById("odometer").textContent =
      entry.cumRomeKm > 0
        ? `✈ ${entry.cumFlightKm} km · 🚶 ${entry.cumRomeKm.toFixed(1).replace(".", ",")} km`
        : `✈ ${entry.cumFlightKm} km`;

    const max = Math.max(1, state.playlist.length - 1);
    document.getElementById("cinemaScrubber").value = String(clamped);
    document.getElementById("scrubberFill").style.width = `${(clamped / max) * 100}%`;

    // 5. Filmstrip sync (horizontal-only scroll!)
    const strip = document.getElementById("cinemaFilmstrip");
    strip.querySelectorAll(".strip-thumb").forEach((btn, i) => {
      const act = i === clamped;
      btn.classList.toggle("is-active", act);
      if (act && state.filmstripOpen) {
        const left = btn.offsetLeft - strip.clientWidth / 2 + btn.clientWidth / 2;
        strip.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
      }
    });

    // 6. PiP Map sync
    updatePipMapForEntry(entry, opts.animateMove !== false);

    // 7. Drawer sync if open
    if (state.drawerOpen && state.drawerTab === "photo") {
      renderDrawerBody();
    }
  }

  function restoreSelectionSnapshot(prevSet, preservePhotoId = null) {
    state.selectedIds = new Set(prevSet);
    persistSelection();
    buildPlaylist(preservePhotoId);
    if (pipMap) rebuildPipPins();
    if (state.view === "cinema") {
      goToFrame(state.index, { animateMove: false });
    } else if (state.view === "archive") {
      renderArchive();
    } else if (state.view === "map" && state.selectedMapStopId) {
      selectFullMapStop(state.selectedMapStopId, false);
    }
    if (state.drawerOpen) renderDrawerBody();
    showToast(`Cofnięto zmianę (${state.selectedIds.size} w KINO)`);
  }

  function toggleCurrentPhotoSelection() {
    const entry = state.playlist[state.index];
    if (!entry) return;
    const pid = entry.photo.id;
    const prevSet = new Set(state.selectedIds);
    const prevIdx = state.index;
    const wasSelected = state.selectedIds.has(pid);

    if (wasSelected) state.selectedIds.delete(pid);
    else state.selectedIds.add(pid);
    persistSelection();

    if (state.mode === "highlights" && wasSelected) {
      pauseCinema();
      buildPlaylist();
      state.index = Math.min(prevIdx, Math.max(0, state.playlist.length - 1));
      if (pipMap) rebuildPipPins();
      goToFrame(state.index, { animateMove: false });
      showToast(`Usunięto kadr z selekcji KINO (${state.selectedIds.size})`, () =>
        restoreSelectionSnapshot(prevSet, pid)
      );
    } else {
      syncModeTag();
      syncStarButtonForCurrent();
      // Update filmstrip star pip in place
      const thumbBtn = document.querySelector(`#cinemaFilmstrip [data-strip-photo="${pid}"]`);
      if (thumbBtn && state.mode === "all") {
        const existingStar = thumbBtn.querySelector(".strip-star");
        if (!wasSelected && !existingStar) {
          thumbBtn.insertAdjacentHTML("beforeend", `<span class="strip-star">★</span>`);
        } else if (wasSelected && existingStar) {
          existingStar.remove();
        }
      }
      if (state.drawerOpen) renderDrawerBody();
      showToast(
        wasSelected
          ? `☆ Usunięto z selekcji KINO (${state.selectedIds.size})`
          : `★ Dodano do selekcji KINO (${state.selectedIds.size})`
      );
    }
  }

  function tickCinema(now) {
    if (!state.playing) return;
    const elapsed = now - slideStartTs;
    const pct = Math.min(100, (elapsed / slideDurMs) * 100);
    document.getElementById("slideHairlineFill").style.width = `${pct}%`;

    if (elapsed >= slideDurMs) {
      if (state.index < state.playlist.length - 1) {
        goToFrame(state.index + 1, { animateMove: true });
      } else {
        pauseCinema();
        document.getElementById("slideHairlineFill").style.width = "100%";
        return;
      }
    }
    slideRaf = requestAnimationFrame(tickCinema);
  }

  function playCinema() {
    if (!state.playlist.length) return;
    if (state.index >= state.playlist.length - 1) {
      goToFrame(0, { animateMove: false });
    }
    state.playing = true;
    slideStartTs = performance.now();
    updatePlayBtn();
    slideRaf = requestAnimationFrame(tickCinema);
  }

  function pauseCinema() {
    state.playing = false;
    if (slideRaf) {
      cancelAnimationFrame(slideRaf);
      slideRaf = null;
    }
    updatePlayBtn();
  }

  function togglePlay() {
    if (state.playing) pauseCinema();
    else playCinema();
  }

  function updatePlayBtn() {
    const btn = document.getElementById("btnPlay");
    const glyph = document.getElementById("playGlyph");
    btn.classList.toggle("is-playing", state.playing);
    glyph.textContent = state.playing ? "⏸" : "▶";
  }

  /* ==================== VIEW 2: FULL DARK MAP (NO CONNECTING LINES!) ==================== */
  function initFullMap() {
    if (fullMap) {
      fullMap.invalidateSize();
      return;
    }
    const el = document.getElementById("fullMap");
    if (!el || typeof L === "undefined") return;
    el.classList.add("map-dark-tiles");

    fullMap = L.map(el, { zoomControl: true, scrollWheelZoom: true }).setView([41.9015, 12.487], 13);
    setFullMapTiles(false);
    fullDotsGroup = L.layerGroup().addTo(fullMap);
    fullStopsGroup = L.layerGroup().addTo(fullMap);

    // Tapping map background on mobile dismisses the bottom sheet cleanly
    fullMap.on("click", () => {
      if (isMobileViewport() && state.selectedMapStopId) {
        document.getElementById("mapPostcard").hidden = true;
        state.selectedMapStopId = null;
        renderFullMapLayers(false);
      }
    });

    document.getElementById("fullMapLegend").innerHTML = DATA.days
      .map(
        (d) =>
          `<span class="legend-dot-item"><span class="legend-dot" style="background:${d.color}"></span>Dzień ${ROMAN_DAYS[d.dayNumber]}<span class="legend-date"> (${d.day.slice(8, 10)}.${d.day.slice(5, 7)})</span></span>`
      )
      .join("");

    renderFullMapLayers(true);
  }

  function setFullMapTiles(sat) {
    state.fullMapSat = sat;
    if (!fullMap) return;
    if (fullTile) fullMap.removeLayer(fullTile);
    const el = document.getElementById("fullMap");
    el.classList.toggle("map-dark-tiles", !sat);
    const url = sat
      ? "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
      : "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
    fullTile = L.tileLayer(url, {
      attribution: sat ? "Tiles &copy; Esri" : "&copy; OpenStreetMap",
      maxZoom: 19,
    }).addTo(fullMap);
    document.getElementById("fullMapSatBtn").classList.toggle("active", sat);
  }

  function renderFullMapLayers(fit = false) {
    if (!fullMap) return;
    fullStopsGroup.clearLayers();
    fullDotsGroup.clearLayers();

    const stops = getFilteredStops();
    for (const s of stops) {
      const d = DAY_BY_KEY.get(s.day);
      const isSel = state.selectedMapStopId === s.id;
      const icon = L.divIcon({
        className: "dark-pin-wrap",
        html: `<div class="dark-pin is-large ${isSel ? "is-active" : ""}" style="${isSel ? "" : `background:${d.color};color:#fff;border-color:rgba(255,255,255,0.85)`}">${s.globalOrder}</div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 13],
      });
      const m = L.marker([s.lat, s.lon], { icon, zIndexOffset: isSel ? 900 : s.globalOrder * 10 });
      m.bindTooltip(`#${s.globalOrder} ${s.title} (${s.timeRange})`, { direction: "top" });
      m.on("click", () => selectFullMapStop(s.id, true));
      m.addTo(fullStopsGroup);
    }

    if (state.fullMapDots) {
      for (const p of getFilteredPhotos(false)) {
        const dot = L.circleMarker([p.lat, p.lon], {
          radius: 4.5,
          color: "#0b0b0d",
          weight: 1,
          fillColor: p.author === "Aber" ? "#e07a47" : "#4aa39b",
          fillOpacity: 0.9,
        });
        dot.bindTooltip(`${p.author} · ${p.timeLabel} · ${p.stopTitle}`, { direction: "top" });
        dot.on("click", () => jumpToPhotoInCinema(p.id));
        dot.addTo(fullDotsGroup);
      }
    }

    if (fit) fitFullMapScope();
  }

  function fitFullMapScope() {
    if (!fullMap) return;
    const stops = getFilteredStops();
    const target =
      state.fullMapScope === "all"
        ? stops
        : stops.filter((s) => s.region === "rome" && s.category !== "transport");
    const coords = (target.length ? target : stops).map((s) => [s.lat, s.lon]);
    if (!coords.length) return;
    if (coords.length === 1) fullMap.setView(coords[0], 15);
    else fullMap.fitBounds(L.latLngBounds(coords), { padding: [46, 46], maxZoom: 16 });
  }

  function selectFullMapStop(stopId, fly = false) {
    state.selectedMapStopId = stopId;
    const s = STOP_BY_ID.get(stopId);
    if (!s) return;
    const d = DAY_BY_KEY.get(s.day);
    const photos = getStopPhotos(s);
    const cover = PHOTO_BY_ID.get(s.featuredPhotoIds[0]) || photos[0];

    renderFullMapLayers(false);
    if (fly && fullMap) {
      const zoom = s.region === "rome" ? 15 : 8;
      if (isMobileViewport()) {
        // Keep the glowing active pin centered in the upper visible map half above the bottom sheet
        const pt = fullMap.project([s.lat, s.lon], zoom);
        pt.y += Math.round(fullMap.getSize().y * 0.22);
        fullMap.flyTo(fullMap.unproject(pt, zoom), zoom, { duration: 0.6 });
      } else {
        fullMap.flyTo([s.lat, s.lon], zoom, { duration: 0.6 });
      }
    }

    const card = document.getElementById("mapPostcard");
    const body = document.getElementById("mapPostcardBody");
    const selInStop = photos.filter((p) => state.selectedIds.has(p.id)).length;
    const allInStop = photos.length > 0 && selInStop === photos.length;
    card.hidden = false;
    body.innerHTML = `
      ${cover ? `<img class="postcard-hero" src="${esc(cover.full)}" alt="${esc(s.title)}" data-jump-cinema-photo="${esc(cover.id)}" />` : ""}
      <div class="postcard-kicker">Punkt #${s.globalOrder} · Dzień ${ROMAN_DAYS[d.dayNumber]} · ${esc(s.timeRange)}</div>
      <h2 class="postcard-title">${esc(s.title)}</h2>
      <div class="postcard-district">${esc(s.district)} · ${photos.length} materiałów · ★ ${selInStop} w KINO</div>
      <p class="postcard-desc">${esc(s.description)}</p>
      <div class="postcard-thumbs">
        ${photos
          .slice(0, 12)
          .map(
            (p) => `
          <button class="postcard-thumb" data-jump-cinema-photo="${esc(p.id)}" title="${esc(p.author)} · ${esc(p.timeLabel)}${state.selectedIds.has(p.id) ? " · ★ W selekcji KINO" : ""}">
            <img src="${esc(p.thumb)}" alt="${esc(s.title)}" loading="lazy" />
            ${state.selectedIds.has(p.id) ? `<span class="postcard-thumb-star">★</span>` : ""}
          </button>`
          )
          .join("")}
      </div>
      ${cover ? `<button class="postcard-cta" data-jump-cinema-photo="${esc(cover.id)}">▶ Oglądaj w KINO (${photos.length})</button>` : ""}
      ${
        photos.length
          ? `<button class="postcard-curate-btn ${allInStop ? "all-selected" : ""}" data-curate-stop="${esc(s.id)}">
               ${
                 allInStop
                   ? `★ Wszystkie w KINO (${selInStop}/${photos.length}) · Usuń przystanek`
                   : `☆ W KINO: ${selInStop}/${photos.length} · Dodaj cały przystanek`
               }
             </button>`
          : ""
      }
    `;
  }

  /* ==================== VIEW 3: ARCHIVE (291 ITEMS) & DARKROOM CURATION ==================== */
  function populateArchiveDropdown() {
    const sel = document.getElementById("archiveStopSelect");
    const opts = [`<option value="all">Wszystkie lokalizacje (${DATA.stops.length})</option>`];
    for (const d of DATA.days) {
      opts.push(`<optgroup label="Dzień ${ROMAN_DAYS[d.dayNumber]} — ${esc(d.dateLabel)}">`);
      for (const sid of d.stopIds) {
        const s = STOP_BY_ID.get(sid);
        opts.push(`<option value="${s.id}">#${s.globalOrder} ${esc(s.title)} (${s.photoCount})</option>`);
      }
      opts.push(`</optgroup>`);
    }
    sel.innerHTML = opts.join("");
  }

  function updateCurationBar(baseList = null) {
    const base = baseList || getFilteredPhotos(true, true);
    const mobile = isMobileViewport();
    let selInBase = 0;
    for (const p of base) {
      if (state.selectedIds.has(p.id)) selInBase++;
    }
    const unselInBase = base.length - selInBase;

    const segAll = document.getElementById("segAllBtn");
    const segSel = document.getElementById("segSelBtn");
    const segUnsel = document.getElementById("segUnselBtn");
    if (segAll) segAll.textContent = mobile ? `Wsz (${base.length})` : `Wszystkie (${base.length})`;
    if (segSel) segSel.textContent = mobile ? `★ ${selInBase}` : `★ W KINO (${selInBase})`;
    if (segUnsel) segUnsel.textContent = mobile ? `Poza` : `Poza (${unselInBase})`;

    document.querySelectorAll("#archiveSelFilter [data-sel-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.selFilter === state.archiveSelFilter);
    });

    const toggleBtn = document.getElementById("btnArchiveSelectMode");
    const toggleLbl = document.getElementById("archiveSelectModeLabel");
    if (toggleBtn && toggleLbl) {
      toggleBtn.classList.toggle("active", state.archiveSelectMode);
      toggleLbl.textContent = mobile
        ? state.archiveSelectMode
          ? "Zaznaczam"
          : "Wybieraj"
        : state.archiveSelectMode
        ? "Wybieranie aktywne"
        : "Wybieraj do KINO";
    }

    const filterDot = document.getElementById("filterActiveDot");
    if (filterDot) {
      const hasFilter = Boolean(state.archiveQuery || state.archiveStop !== "all" || state.archiveGps !== "all");
      filterDot.hidden = !hasFilter;
    }

    const gridEl = document.getElementById("archiveGrid");
    if (gridEl) gridEl.classList.toggle("is-curating", state.archiveSelectMode);

    const playBtn = document.getElementById("btnPlaySelectedKino");
    if (playBtn) {
      playBtn.textContent = mobile ? `▶ KINO (${state.selectedIds.size})` : `▶ Oglądaj KINO (${state.selectedIds.size})`;
      playBtn.disabled = state.selectedIds.size === 0;
    }

    const resetBtn = document.getElementById("btnResetDefault");
    if (resetBtn) {
      resetBtn.textContent = mobile ? `${DEFAULT_SELECTION_IDS.size}` : `Domyślna (${DEFAULT_SELECTION_IDS.size})`;
      resetBtn.disabled = !isCustomSelection();
    }

    const addVisBtn = document.getElementById("btnAddVisible");
    const remVisBtn = document.getElementById("btnRemoveVisible");
    if (addVisBtn) addVisBtn.disabled = currentArchiveList.every((p) => state.selectedIds.has(p.id));
    if (remVisBtn) remVisBtn.disabled = currentArchiveList.every((p) => !state.selectedIds.has(p.id));

    const metaEl = document.getElementById("archiveMeta");
    if (metaEl) {
      const hint = state.archiveSelectMode
        ? "klikaj zdjęcia, aby zaznaczać (Shift+klik = zakres)"
        : "kliknij ★ aby wybrać do KINO · kliknij zdjęcie, aby otworzyć";
      metaEl.textContent = `${currentArchiveList.length} z ${DATA.trip.totalMedia} kadrów · ★ ${state.selectedIds.size} w KINO · ${hint}`;
    }
  }

  function renderArchive() {
    const baseList = getFilteredPhotos(true, true);
    const list =
      state.archiveSelFilter === "selected"
        ? baseList.filter((p) => state.selectedIds.has(p.id))
        : state.archiveSelFilter === "unselected"
        ? baseList.filter((p) => !state.selectedIds.has(p.id))
        : baseList;

    currentArchiveList = list;
    const gridEl = document.getElementById("archiveGrid");
    updateCurationBar(baseList);

    if (!list.length) {
      gridEl.innerHTML = `<div style="grid-column:1/-1;padding:44px 20px;text-align:center;color:var(--ink-muted);font-family:var(--font-mono);font-size:0.8rem;">Brak kadrów spełniających filtry.</div>`;
      return;
    }

    gridEl.innerHTML = list
      .map((p) => {
        const isSel = state.selectedIds.has(p.id);
        return `
      <div class="archive-tile ${isSel ? "is-selected" : ""}" role="button" tabindex="0" data-archive-photo="${esc(p.id)}" title="${esc(p.stopTitle)} · ${esc(p.author)} · ${esc(p.timeFullLabel)}">
        <img src="${esc(p.thumb)}" alt="${esc(p.stopTitle)}" loading="lazy" />
        <span class="archive-tile-author ${p.author.toLowerCase()}"></span>
        ${p.mediaType === "video" ? `<span class="archive-tile-vid">▶ 0:35</span>` : ""}
        <button type="button" class="tile-open-btn" data-open-photo="${esc(p.id)}" title="Podgląd pełnego kadru w KINO" aria-label="Podgląd w KINO">⤢</button>
        <button type="button" class="tile-star-btn ${isSel ? "is-selected" : ""}" data-star-photo="${esc(p.id)}" aria-pressed="${isSel}" title="${isSel ? "W selekcji KINO — kliknij, aby usunąć" : "Dodaj do selekcji KINO"}">${isSel ? "★" : "☆"}</button>
        <div class="archive-tile-ov">
          <span class="archive-tile-place">${esc(p.stopTitle)}</span>
          <span class="archive-tile-time">${esc(p.timeLabel)}</span>
        </div>
      </div>
    `;
      })
      .join("");
  }

  function toggleArchivePhotoSelection(photoId, shiftKey = false) {
    const wantSelected = !state.selectedIds.has(photoId);
    const affectedIds = [];

    if (shiftKey && state.lastToggledArchiveId && state.lastToggledArchiveId !== photoId) {
      const i1 = currentArchiveList.findIndex((p) => p.id === state.lastToggledArchiveId);
      const i2 = currentArchiveList.findIndex((p) => p.id === photoId);
      if (i1 >= 0 && i2 >= 0) {
        const lo = Math.min(i1, i2);
        const hi = Math.max(i1, i2);
        for (let i = lo; i <= hi; i++) {
          const id = currentArchiveList[i].id;
          if (wantSelected) state.selectedIds.add(id);
          else state.selectedIds.delete(id);
          affectedIds.push(id);
        }
      }
    }

    if (!affectedIds.length) {
      if (wantSelected) state.selectedIds.add(photoId);
      else state.selectedIds.delete(photoId);
      affectedIds.push(photoId);
    }

    state.lastToggledArchiveId = photoId;
    persistSelection();
    buildPlaylist(state.playlist[state.index]?.photo.id || null);

    // Instant in-place DOM update when showing all items (zero image flicker!)
    if (state.archiveSelFilter === "all") {
      const gridEl = document.getElementById("archiveGrid");
      for (const id of affectedIds) {
        const tile = gridEl.querySelector(`[data-archive-photo="${id}"]`);
        if (!tile) continue;
        tile.classList.toggle("is-selected", wantSelected);
        const starBtn = tile.querySelector(".tile-star-btn");
        if (starBtn) {
          starBtn.classList.toggle("is-selected", wantSelected);
          starBtn.textContent = wantSelected ? "★" : "☆";
          starBtn.setAttribute("aria-pressed", String(wantSelected));
          starBtn.title = wantSelected
            ? "W selekcji KINO — kliknij, aby usunąć"
            : "Dodaj do selekcji KINO";
        }
      }
      updateCurationBar();
    } else {
      renderArchive();
    }

    if (affectedIds.length > 1) {
      showToast(
        wantSelected
          ? `★ Dodano zakres ${affectedIds.length} kadrów (łącznie ${state.selectedIds.size} w KINO)`
          : `☆ Usunięto zakres ${affectedIds.length} kadrów (łącznie ${state.selectedIds.size} w KINO)`
      );
    }
  }

  function jumpToPhotoInCinema(photoId, forceMode = null) {
    pauseCinema();
    if (forceMode) {
      state.mode = forceMode;
    } else if (state.mode === "highlights" && !state.selectedIds.has(photoId)) {
      state.mode = "all";
    }
    lastCoords = null;
    buildPlaylist(photoId);
    setView("cinema", { skipRefresh: true });
    if (pipMap) {
      pipMap.invalidateSize(false);
      rebuildPipPins();
    }
    goToFrame(state.index, { animateMove: false });
  }

  function openArchiveForCuration() {
    state.archiveSelectMode = true;
    setView("archive");
  }

  /* ==================== SLIDE-OVER INFO & STATS DRAWER ==================== */
  function setDrawerOpen(open) {
    state.drawerOpen = open;
    const drawer = document.getElementById("infoDrawer");
    const backdrop = document.getElementById("drawerBackdrop");
    const btn = document.getElementById("btnToggleDrawer");
    drawer.classList.toggle("open", open);
    drawer.setAttribute("aria-hidden", String(!open));
    backdrop.hidden = !open;
    btn.classList.toggle("active", open);
    if (open) renderDrawerBody();
  }

  function renderDrawerBody() {
    const body = document.getElementById("drawerBody");
    if (state.drawerTab === "trip") {
      const t = DATA.trip;
      const custom = isCustomSelection();
      body.innerHTML = `
        <div class="drawer-box">
          <div class="drawer-label">Selekcja KINO · ${custom ? "Własna" : "Domyślna"}</div>
          <p class="drawer-text">
            Wybrano <strong>${state.selectedIds.size}</strong> z ${t.totalMedia} materiałów do pokazu KINO.
            Zmiany zapisują się automatycznie w tej przeglądarce — możesz też udostępnić dokładny link.
          </p>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">
            <button class="drawer-btn accent" data-drawer-action="curate">Wybierz zdjęcia</button>
            <button class="drawer-btn" data-drawer-action="share">Kopiuj link</button>
            ${custom ? `<button class="drawer-btn" data-drawer-action="reset">Domyślna (${DEFAULT_SELECTION_IDS.size})</button>` : ""}
          </div>
        </div>
        <div class="drawer-box">
          <div class="drawer-label">Cała wyprawa · 27.11 – 1.12.2026</div>
          <p class="drawer-text">
            <strong>${t.totalMedia}</strong> unikalnych materiałów (${t.aberCount} Aber · ${t.klaudiaCount} Klaudia · ${t.totalVideos} wideo),
            <strong>${t.stopsCount}</strong> odwiedzonych punktów (${t.romeStopsCount} w Rzymie i Watykanie),
            ~${t.flightKm} km lotu z Wrocławia i ~${t.romeRouteKm.toFixed(1).replace(".", ",")} km tras w Rzymie.
          </p>
        </div>
        <div class="drawer-box">
          <div class="drawer-label">Korelacja lokalizacji (100% pokrycia)</div>
          <div class="drawer-kv">
            <div class="drawer-kv-item"><dt>GPS z EXIF</dt><dd class="mono">${t.gpsStats.exif}</dd></div>
            <div class="drawer-kv-item"><dt>Czas Aber↔Klaudia</dt><dd class="mono">${t.gpsStats.timeMatched}</dd></div>
            <div class="drawer-kv-item"><dt>Wizualnie</dt><dd class="mono">${t.gpsStats.visualInferred}</dd></div>
            <div class="drawer-kv-item"><dt>Usunięte duplikaty</dt><dd class="mono">${t.duplicatesRemoved}</dd></div>
          </div>
        </div>
        <div class="drawer-box">
          <div class="drawer-label">Podsumowanie 5 dni</div>
          ${DATA.days
            .map(
              (d) => `
            <div class="day-stat-row">
              <div>
                <strong>Dzień ${ROMAN_DAYS[d.dayNumber]} · ${d.day.slice(8, 10)}.${d.day.slice(5, 7)}</strong><br/>
                <small>${esc(d.title)}</small>
              </div>
              <small>${d.photoCount} plików · ${d.stopCount} pkt</small>
            </div>`
            )
            .join("")}
        </div>
      `;
      return;
    }

    const entry = state.playlist[state.index];
    if (!entry) {
      body.innerHTML = `<div class="drawer-box"><div class="drawer-label">Brak aktywnego kadru</div><p class="drawer-text">Wybierz zdjęcia w zakładce 291 KADRÓW lub przełącz tryb na WSZYSTKIE.</p></div>`;
      return;
    }
    const { photo: p, stop: s, dayObj: d } = entry;
    const gmaps = `https://www.google.com/maps?q=${p.lat},${p.lon}`;
    const isSel = state.selectedIds.has(p.id);

    body.innerHTML = `
      <div>
        <div class="drawer-label">Punkt #${s.globalOrder} · Dzień ${ROMAN_DAYS[d.dayNumber]} · ${esc(p.dateLabel)} · ${esc(p.timeFullLabel)}</div>
        <h2 class="drawer-title">${esc(s.title)}</h2>
        <p class="drawer-text">${esc(s.description)}</p>
      </div>

      <button class="drawer-btn ${isSel ? "accent" : ""}" data-drawer-action="toggle-star">
        ${isSel ? `★ W selekcji KINO (${state.selectedIds.size}) — kliknij, aby usunąć` : `☆ Dodaj ten kadr do selekcji KINO (${state.selectedIds.size})`}
      </button>

      <div class="drawer-box">
        <div class="drawer-label">${esc(GPS_LABELS[p.gpsSource])}</div>
        <p class="drawer-text">${esc(p.gpsNote)}</p>
        <div style="font-family:var(--font-mono);font-size:0.72rem;color:var(--ink-muted);">
          ${p.lat.toFixed(5)}°N, ${p.lon.toFixed(5)}°E${p.altitude !== null ? ` · wys. ${p.altitude} m` : ""}
        </div>
        ${
          p.matchedTo
            ? `<button class="drawer-btn accent" data-drawer-jump-photo="${esc(p.matchedTo.uid)}">
                 Zobacz zdjęcie odniesienia (${esc(p.matchedTo.author)}: ${esc(p.matchedTo.filename)}) →
               </button>`
            : ""
        }
      </div>

      <dl class="drawer-kv" style="margin:0;">
        <div class="drawer-kv-item"><dt>Autor</dt><dd>${esc(p.author)}</dd></div>
        <div class="drawer-kv-item"><dt>Wymiary / waga</dt><dd class="mono">${p.width}×${p.height} · ${p.sizeMB} MB</dd></div>
        <div class="drawer-kv-item full"><dt>Aparat</dt><dd>${esc(p.camera || "Brak danych")}</dd></div>
        ${p.exifSummary ? `<div class="drawer-kv-item full"><dt>Ekspozycja</dt><dd class="mono">${esc(p.exifSummary)}</dd></div>` : ""}
        <div class="drawer-kv-item full"><dt>Plik źródłowy</dt><dd class="mono">${esc(p.filename)}</dd></div>
      </dl>

      <div style="display:flex;flex-direction:column;gap:8px;margin-top:4px;">
        <a class="drawer-btn" href="${esc(p.mediaType === "video" && p.video ? p.video : p.full)}" target="_blank" rel="noopener">Otwórz pełny kadr (HD)</a>
        <a class="drawer-btn" href="${esc(gmaps)}" target="_blank" rel="noopener">Otwórz współrzędne w Google Maps ↗</a>
      </div>
    `;
  }

  /* ==================== VIEW SWITCHING & GLOBAL FILTERS ==================== */
  function setView(viewName, opts = {}) {
    if (state.view === "cinema" && viewName !== "cinema") pauseCinema();
    state.view = viewName;

    document.querySelectorAll(".nav-link").forEach((b) => {
      const act = b.dataset.view === viewName;
      b.classList.toggle("active", act);
      b.setAttribute("aria-selected", String(act));
    });
    document.querySelectorAll(".view-pane").forEach((p) => {
      p.classList.toggle("active", p.id === `view-${viewName}`);
    });

    if (viewName === "cinema") {
      if (!opts.skipRefresh) {
        buildPlaylist(state.playlist[state.index]?.photo.id || null);
      }
      setTimeout(() => {
        if (!state.pipCollapsed) initPipMap();
        if (pipMap && !state.pipCollapsed) {
          pipMap.invalidateSize(false);
          rebuildPipPins();
        }
        if (!opts.skipRefresh) {
          goToFrame(state.index, { animateMove: false });
        } else if (pipMap && !state.pipCollapsed && state.playlist[state.index]) {
          updatePipMapForEntry(state.playlist[state.index], false);
        }
      }, 40);
    } else if (viewName === "map") {
      setTimeout(() => {
        initFullMap();
        if (fullMap) fullMap.invalidateSize();
        if (state.selectedMapStopId) selectFullMapStop(state.selectedMapStopId, false);
      }, 40);
    } else if (viewName === "archive") {
      renderArchive();
    }
  }

  function applyFilters() {
    pauseCinema();
    lastCoords = null;
    buildPlaylist();
    if (pipMap) rebuildPipPins();
    goToFrame(0, { animateMove: false });
    if (fullMap) renderFullMapLayers(true);
    if (state.view === "archive") renderArchive();
  }

  function resetToDefaultSelection() {
    const prevSet = new Set(state.selectedIds);
    state.selectedIds = new Set(DEFAULT_SELECTION_IDS);
    persistSelection();
    buildPlaylist(state.playlist[state.index]?.photo.id || null);
    if (pipMap) rebuildPipPins();
    if (state.view === "cinema") goToFrame(state.index, { animateMove: false });
    if (state.view === "archive") renderArchive();
    if (state.view === "map" && state.selectedMapStopId) selectFullMapStop(state.selectedMapStopId, false);
    if (state.drawerOpen) renderDrawerBody();
    showToast(`Przywrócono domyślną selekcję (${DEFAULT_SELECTION_IDS.size} kadrów)`, () =>
      restoreSelectionSnapshot(prevSet)
    );
  }

  function bindEvents() {
    document.getElementById("brandHomeBtn").addEventListener("click", () => {
      setView("cinema");
      goToFrame(0, { animateMove: false });
    });

    document.querySelectorAll(".nav-link").forEach((btn) => {
      btn.addEventListener("click", () => setView(btn.dataset.view));
    });

    document.getElementById("dayRomans").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-day]");
      if (!btn) return;
      state.day = btn.dataset.day;
      document.querySelectorAll(".roman-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.day === state.day);
      });
      applyFilters();
    });

    document.getElementById("authorCycleBtn").addEventListener("click", () => {
      const order = ["all", "Aber", "Klaudia"];
      state.author = order[(order.indexOf(state.author) + 1) % order.length];
      const lbl = state.author === "all" ? "Wszyscy" : state.author;
      document.getElementById("authorCycleLabel").textContent = lbl;
      const pip = document.getElementById("authorPip");
      pip.className = `author-pip ${state.author.toLowerCase()}`;
      applyFilters();
    });

    // Cinema controls
    document.getElementById("btnPlay").addEventListener("click", togglePlay);
    document.getElementById("edgePrev").addEventListener("click", () => goToFrame(state.index - 1, { animateMove: true }));
    document.getElementById("edgeNext").addEventListener("click", () => goToFrame(state.index + 1, { animateMove: true }));

    document.getElementById("btnToggleMode").addEventListener("click", () => {
      const curId = state.playlist[state.index]?.photo.id;
      pauseCinema();
      state.mode = state.mode === "highlights" ? "all" : "highlights";
      buildPlaylist(curId);
      if (pipMap) rebuildPipPins();
      goToFrame(state.index, { animateMove: false });
    });

    document.getElementById("btnStarCurrent").addEventListener("click", toggleCurrentPhotoSelection);
    document.getElementById("btnCurateKino").addEventListener("click", openArchiveForCuration);

    // Empty cinema state actions
    document.getElementById("cinemaMedia").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-empty-action]");
      if (!btn) return;
      const act = btn.dataset.emptyAction;
      if (act === "curate") {
        openArchiveForCuration();
      } else if (act === "all") {
        state.mode = "all";
        buildPlaylist();
        if (pipMap) rebuildPipPins();
        goToFrame(0, { animateMove: false });
      } else if (act === "reset") {
        resetToDefaultSelection();
      }
    });

    document.getElementById("cinemaScrubber").addEventListener("input", (e) => {
      goToFrame(Number(e.target.value), { animateMove: false });
    });

    document.getElementById("btnSpeed").addEventListener("click", () => {
      state.speedIdx = (state.speedIdx + 1) % SPEEDS.length;
      document.getElementById("btnSpeed").textContent = `${currentSpeed()}×`;
      if (state.playlist[state.index]) slideDurMs = computeDurationMs(state.playlist[state.index]);
    });

    document.getElementById("btnFilmstripToggle").addEventListener("click", () => {
      state.filmstripOpen = !state.filmstripOpen;
      document.getElementById("filmstripDrawer").hidden = !state.filmstripOpen;
      document.getElementById("btnFilmstripToggle").classList.toggle("active", state.filmstripOpen);
      setTimeout(() => {
        if (pipMap) pipMap.invalidateSize();
      }, 40);
    });

    document.getElementById("cinemaFilmstrip").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-strip-idx]");
      if (!btn) return;
      goToFrame(Number(btn.dataset.stripIdx), { animateMove: true });
    });

    // Toast Undo
    document.getElementById("cinemaToastUndo").addEventListener("click", () => {
      const fn = toastUndoFn;
      toastUndoFn = null;
      document.getElementById("cinemaToast").hidden = true;
      if (toastTimer) clearTimeout(toastTimer);
      if (fn) fn();
    });

    // PiP map controls
    document.getElementById("pipCollapseBtn").addEventListener("click", () => {
      state.pipCollapsed = true;
      document.getElementById("pipMapShell").hidden = true;
      document.getElementById("pipReopenBtn").hidden = false;
    });

    document.getElementById("pipReopenBtn").addEventListener("click", () => {
      state.pipCollapsed = false;
      document.getElementById("pipMapShell").hidden = false;
      document.getElementById("pipReopenBtn").hidden = true;
      setTimeout(() => {
        initPipMap();
        if (pipMap) {
          pipMap.invalidateSize(false);
          rebuildPipPins();
          if (state.playlist[state.index]) updatePipMapForEntry(state.playlist[state.index], false);
        }
      }, 40);
    });

    function openFullMapOnCurrent() {
      const curStopId = state.playlist[state.index]?.stop.id;
      setView("map");
      setTimeout(() => {
        if (curStopId) selectFullMapStop(curStopId, true);
      }, 90);
    }

    document.getElementById("pipExpandBtn").addEventListener("click", openFullMapOnCurrent);
    document.getElementById("btnOpenFullMap").addEventListener("click", openFullMapOnCurrent);

    document.getElementById("btnFullscreen").addEventListener("click", () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    });

    // Full Map controls
    document.getElementById("fullMapRomeBtn").addEventListener("click", () => {
      state.fullMapScope = "rome";
      document.getElementById("fullMapRomeBtn").classList.add("active");
      document.getElementById("fullMapAllBtn").classList.remove("active");
      fitFullMapScope();
    });
    document.getElementById("fullMapAllBtn").addEventListener("click", () => {
      state.fullMapScope = "all";
      document.getElementById("fullMapAllBtn").classList.add("active");
      document.getElementById("fullMapRomeBtn").classList.remove("active");
      fitFullMapScope();
    });
    document.getElementById("fullMapSatBtn").addEventListener("click", () => {
      setFullMapTiles(!state.fullMapSat);
    });
    document.getElementById("fullMapDotsBtn").addEventListener("click", () => {
      state.fullMapDots = !state.fullMapDots;
      document.getElementById("fullMapDotsBtn").classList.toggle("active", state.fullMapDots);
      renderFullMapLayers(false);
    });
    document.getElementById("postcardClose").addEventListener("click", () => {
      document.getElementById("mapPostcard").hidden = true;
      state.selectedMapStopId = null;
      renderFullMapLayers(false);
    });
    document.getElementById("mapPostcardBody").addEventListener("click", (e) => {
      const curateBtn = e.target.closest("[data-curate-stop]");
      if (curateBtn) {
        const stop = STOP_BY_ID.get(curateBtn.dataset.curateStop);
        if (!stop) return;
        const photos = getStopPhotos(stop);
        const prevSet = new Set(state.selectedIds);
        const allSelected = photos.every((p) => state.selectedIds.has(p.id));
        if (allSelected) {
          photos.forEach((p) => state.selectedIds.delete(p.id));
        } else {
          photos.forEach((p) => state.selectedIds.add(p.id));
        }
        persistSelection();
        buildPlaylist(state.playlist[state.index]?.photo.id || null);
        selectFullMapStop(stop.id, false);
        showToast(
          allSelected
            ? `Usunięto „${stop.title}” z selekcji KINO (${state.selectedIds.size})`
            : `Dodano „${stop.title}” (${photos.length}) do selekcji KINO (${state.selectedIds.size})`,
          () => restoreSelectionSnapshot(prevSet)
        );
        return;
      }
      const el = e.target.closest("[data-jump-cinema-photo]");
      if (!el) return;
      jumpToPhotoInCinema(el.dataset.jumpCinemaPhoto);
    });

    // Archive & Darkroom Curation controls
    document.getElementById("archiveSearch").addEventListener("input", (e) => {
      state.archiveQuery = e.target.value.trim();
      renderArchive();
    });
    document.getElementById("archiveStopSelect").addEventListener("change", (e) => {
      state.archiveStop = e.target.value;
      renderArchive();
    });
    document.getElementById("archiveGpsSelect").addEventListener("change", (e) => {
      state.archiveGps = e.target.value;
      renderArchive();
    });

    document.getElementById("btnArchiveSelectMode").addEventListener("click", () => {
      state.archiveSelectMode = !state.archiveSelectMode;
      updateCurationBar();
    });

    document.getElementById("archiveSelFilter").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-sel-filter]");
      if (!btn) return;
      state.archiveSelFilter = btn.dataset.selFilter;
      renderArchive();
    });

    document.getElementById("btnAddVisible").addEventListener("click", () => {
      if (!currentArchiveList.length) return;
      const prevSet = new Set(state.selectedIds);
      let added = 0;
      for (const p of currentArchiveList) {
        if (!state.selectedIds.has(p.id)) {
          state.selectedIds.add(p.id);
          added++;
        }
      }
      if (!added) return;
      persistSelection();
      buildPlaylist(state.playlist[state.index]?.photo.id || null);
      renderArchive();
      showToast(`★ Dodano ${added} kadrów do KINO (łącznie ${state.selectedIds.size})`, () =>
        restoreSelectionSnapshot(prevSet)
      );
    });

    document.getElementById("btnRemoveVisible").addEventListener("click", () => {
      if (!currentArchiveList.length) return;
      const prevSet = new Set(state.selectedIds);
      let removed = 0;
      for (const p of currentArchiveList) {
        if (state.selectedIds.delete(p.id)) removed++;
      }
      if (!removed) return;
      persistSelection();
      buildPlaylist(state.playlist[state.index]?.photo.id || null);
      renderArchive();
      showToast(`☆ Usunięto ${removed} kadrów z KINO (pozostało ${state.selectedIds.size})`, () =>
        restoreSelectionSnapshot(prevSet)
      );
    });

    document.getElementById("btnResetDefault").addEventListener("click", resetToDefaultSelection);
    document.getElementById("btnShareSelection").addEventListener("click", copyShareLink);

    document.getElementById("btnPlaySelectedKino").addEventListener("click", () => {
      if (!state.selectedIds.size) return;
      pauseCinema();
      state.mode = "highlights";
      state.index = 0;
      lastCoords = null;
      buildPlaylist();
      setView("cinema", { skipRefresh: true });
      if (pipMap) {
        pipMap.invalidateSize(false);
        rebuildPipPins();
      }
      goToFrame(0, { animateMove: false });
    });

    document.getElementById("archiveGrid").addEventListener("click", (e) => {
      const openBtn = e.target.closest("[data-open-photo]");
      if (openBtn) {
        e.stopPropagation();
        jumpToPhotoInCinema(openBtn.dataset.openPhoto);
        return;
      }
      const starBtn = e.target.closest("[data-star-photo]");
      if (starBtn) {
        e.stopPropagation();
        toggleArchivePhotoSelection(starBtn.dataset.starPhoto, e.shiftKey);
        return;
      }
      const tile = e.target.closest("[data-archive-photo]");
      if (!tile) return;
      if (state.archiveSelectMode || e.shiftKey) {
        toggleArchivePhotoSelection(tile.dataset.archivePhoto, e.shiftKey);
      } else {
        jumpToPhotoInCinema(tile.dataset.archivePhoto);
      }
    });

    document.getElementById("archiveGrid").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const tile = e.target.closest("[data-archive-photo]");
      if (!tile || e.target !== tile) return;
      e.preventDefault();
      if (state.archiveSelectMode) {
        toggleArchivePhotoSelection(tile.dataset.archivePhoto, e.shiftKey);
      } else {
        jumpToPhotoInCinema(tile.dataset.archivePhoto);
      }
    });

    // Info Drawer
    document.getElementById("btnToggleDrawer").addEventListener("click", () => setDrawerOpen(!state.drawerOpen));
    document.getElementById("drawerClose").addEventListener("click", () => setDrawerOpen(false));
    document.getElementById("drawerBackdrop").addEventListener("click", () => setDrawerOpen(false));
    document.querySelectorAll(".drawer-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.drawerTab = btn.dataset.drawerTab;
        document.querySelectorAll(".drawer-tab").forEach((b) => {
          b.classList.toggle("active", b.dataset.drawerTab === state.drawerTab);
        });
        renderDrawerBody();
      });
    });
    document.getElementById("drawerBody").addEventListener("click", (e) => {
      const actionBtn = e.target.closest("[data-drawer-action]");
      if (actionBtn) {
        const act = actionBtn.dataset.drawerAction;
        if (act === "toggle-star") toggleCurrentPhotoSelection();
        else if (act === "curate") {
          setDrawerOpen(false);
          openArchiveForCuration();
        } else if (act === "share") {
          copyShareLink();
        } else if (act === "reset") {
          resetToDefaultSelection();
        }
        return;
      }
      const jump = e.target.closest("[data-drawer-jump-photo]");
      if (!jump) return;
      setDrawerOpen(false);
      jumpToPhotoInCinema(jump.dataset.drawerJumpPhoto);
    });

    // Mobile Archive Filters collapsible toggle
    const filtersToggleBtn = document.getElementById("btnArchiveFiltersToggle");
    if (filtersToggleBtn) {
      filtersToggleBtn.addEventListener("click", () => {
        state.archiveFiltersOpen = !state.archiveFiltersOpen;
        const shell = document.querySelector(".archive-shell");
        if (shell) shell.classList.toggle("filters-open", state.archiveFiltersOpen);
        filtersToggleBtn.classList.toggle("active", state.archiveFiltersOpen);
        filtersToggleBtn.setAttribute("aria-expanded", String(state.archiveFiltersOpen));
      });
    }

    // Touch gestures in KINO: Swipe Left/Right, Double-Tap Zoom, Single-Tap Clean View (mobile)
    const cinemaMediaEl = document.getElementById("cinemaMedia");
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartTime = 0;
    let lastTapTime = 0;
    let singleTapTimer = null;

    function toggleImageZoom(clientX, clientY) {
      const img = cinemaMediaEl.querySelector(".cinema-img");
      if (!img) return;
      const zoomingIn = !img.classList.contains("is-zoomed");
      if (zoomingIn) {
        pauseCinema();
        const rect = img.getBoundingClientRect();
        const ox = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
        const oy = Math.max(0, Math.min(100, ((clientY - rect.top) / rect.height) * 100));
        img.style.transformOrigin = `${ox.toFixed(1)}% ${oy.toFixed(1)}%`;
        img.classList.add("is-zoomed");
      } else {
        img.classList.remove("is-zoomed");
        img.style.transformOrigin = "";
      }
    }

    cinemaMediaEl.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length !== 1) return;
        if (e.target.closest("video, button, .cinema-empty-state")) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        touchStartTime = Date.now();
      },
      { passive: true }
    );

    cinemaMediaEl.addEventListener(
      "touchend",
      (e) => {
        if (!touchStartTime || e.changedTouches.length !== 1) return;
        if (e.target.closest("video, button, .cinema-empty-state")) {
          touchStartTime = 0;
          return;
        }
        const t = e.changedTouches[0];
        const dx = t.clientX - touchStartX;
        const dy = t.clientY - touchStartY;
        const dt = Date.now() - touchStartTime;
        touchStartTime = 0;

        const img = cinemaMediaEl.querySelector(".cinema-img");
        const isZoomed = Boolean(img?.classList.contains("is-zoomed"));

        // Horizontal swipe -> navigate frames
        if (!isZoomed && Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.2 && dt < 750) {
          if (singleTapTimer) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
          }
          if (dx < 0) goToFrame(state.index + 1, { animateMove: true });
          else goToFrame(state.index - 1, { animateMove: true });
          return;
        }

        // Tap / Double-tap
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12 && dt < 350) {
          const now = Date.now();
          if (now - lastTapTime < 280) {
            lastTapTime = 0;
            if (singleTapTimer) {
              clearTimeout(singleTapTimer);
              singleTapTimer = null;
            }
            toggleImageZoom(t.clientX, t.clientY);
          } else {
            lastTapTime = now;
            if (isMobileViewport() && !isZoomed) {
              singleTapTimer = setTimeout(() => {
                singleTapTimer = null;
                state.cleanCinemaView = !state.cleanCinemaView;
                document.getElementById("cinemaFrame").classList.toggle("is-clean-view", state.cleanCinemaView);
              }, 260);
            }
          }
        }
      },
      { passive: true }
    );

    // Desktop double-click zoom on KINO photograph
    cinemaMediaEl.addEventListener("dblclick", (e) => {
      if (e.target.closest("video, button, .cinema-empty-state")) return;
      toggleImageZoom(e.clientX, e.clientY);
    });

    // Swipe-down to dismiss mobile bottom sheets (Map Postcard & Info Drawer)
    function attachSwipeDownDismiss(el, onDismiss) {
      if (!el) return;
      let startY = 0;
      el.addEventListener(
        "touchstart",
        (e) => {
          if (!isMobileViewport() || e.touches.length !== 1) return;
          if (el.scrollTop > 4) return;
          startY = e.touches[0].clientY;
        },
        { passive: true }
      );
      el.addEventListener(
        "touchend",
        (e) => {
          if (!startY || !isMobileViewport() || e.changedTouches.length !== 1) return;
          const dy = e.changedTouches[0].clientY - startY;
          startY = 0;
          if (dy > 64) onDismiss();
        },
        { passive: true }
      );
    }

    attachSwipeDownDismiss(document.getElementById("mapPostcard"), () => {
      document.getElementById("mapPostcard").hidden = true;
      state.selectedMapStopId = null;
      renderFullMapLayers(false);
    });
    attachSwipeDownDismiss(document.getElementById("infoDrawer"), () => setDrawerOpen(false));

    // Recalculate framing, labels, and map sizes smoothly on window resize / phone rotation
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        refreshCurrentPhotoFraming();
        if (state.view === "archive") updateCurationBar();
        if (pipMap && !state.pipCollapsed) pipMap.invalidateSize(false);
        if (fullMap && state.view === "map") fullMap.invalidateSize(false);
      }, 150);
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
      if (e.key === "Escape" && state.drawerOpen) {
        setDrawerOpen(false);
        return;
      }
      if (e.key === "i" || e.key === "I") {
        setDrawerOpen(!state.drawerOpen);
        return;
      }
      if (state.view === "cinema") {
        if (e.code === "Space") {
          e.preventDefault();
          togglePlay();
        } else if (e.key === "ArrowLeft") {
          goToFrame(state.index - 1, { animateMove: true });
        } else if (e.key === "ArrowRight") {
          goToFrame(state.index + 1, { animateMove: true });
        } else if ((e.key === "s" || e.key === "S") && !e.metaKey && !e.ctrlKey) {
          e.preventDefault();
          toggleCurrentPhotoSelection();
        }
      }
    });
  }

  /* ==================== INIT ==================== */
  populateArchiveDropdown();
  buildPlaylist();
  if (!state.pipCollapsed) initPipMap();
  bindEvents();
  goToFrame(0, { animateMove: false });
  if (INITIAL_SEL.fromShareUrl) {
    showToast(`Wczytano udostępnioną selekcję KINO (${state.selectedIds.size} kadrów)`);
  }
})();
