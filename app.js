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

  const state = {
    view: "cinema", // "cinema" | "map" | "archive"
    day: "all",
    author: "all", // "all" | "Aber" | "Klaudia"
    mode: "highlights", // "highlights" | "all"
    speedIdx: 1, // 1x
    playing: false,
    playlist: [],
    index: 0,
    pipCollapsed: false,
    filmstripOpen: false,
    drawerOpen: false,
    drawerTab: "photo", // "photo" | "trip"
    archiveStop: "all",
    archiveGps: "all",
    archiveQuery: "",
    fullMapScope: "rome", // "rome" | "all"
    fullMapSat: false,
    fullMapDots: false,
    selectedMapStopId: null,
  };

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

  function getFilteredPhotos(withArchiveFilters = false) {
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
      }
      return true;
    });
  }

  /* ==================== PLAYLIST BUILDER ==================== */
  function buildPlaylist(preservePhotoId = null) {
    const stops = getFilteredStops();
    const highlights = [];
    const all = [];

    for (const s of stops) {
      const sPhotos = getStopPhotos(s);
      if (!sPhotos.length) continue;
      all.push(...sPhotos);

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
      chosen.sort((a, b) => a.index - b.index);
      highlights.push(...chosen);
    }

    const chosenList = state.mode === "highlights" ? highlights : all;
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
      state.index = found >= 0 ? found : 0;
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
      <button class="strip-thumb ${i === state.index ? "is-active" : ""}" data-strip-idx="${i}" title="#${e.stop.globalOrder} ${esc(e.stop.title)} · ${esc(e.photo.timeLabel)}">
        <img src="${esc(e.photo.thumb)}" alt="${esc(e.stop.title)}" loading="lazy" />
        ${e.photo.mediaType === "video" ? `<span class="strip-vid">▶</span>` : ""}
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

  function goToFrame(idx, opts = {}) {
    if (!state.playlist.length) return;
    const clamped = Math.max(0, Math.min(state.playlist.length - 1, idx));
    state.index = clamped;
    const entry = state.playlist[clamped];
    const { photo: p, stop: s, dayObj: d } = entry;

    slideDurMs = computeDurationMs(entry);
    slideStartTs = performance.now();
    document.getElementById("slideHairlineFill").style.width = "0%";

    // 1. Media Stage (edge-to-edge cover for normal landscape; contain + ambient blur for portrait/panoramas!)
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
      const aspect = p.height ? p.width / p.height : 1.33;
      const useContain = aspect < 1.15 || aspect > 1.95;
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

    // 4. Bottom Bar Counter, Odometer & Scrubber
    document.getElementById("frameCounter").textContent = `${clamped + 1} / ${state.playlist.length}`;
    document.getElementById("modeTag").textContent = state.mode === "highlights" ? "SELEKCJA" : "WSZYSTKIE";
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

    document.getElementById("fullMapLegend").innerHTML = DATA.days
      .map(
        (d) =>
          `<span class="legend-dot-item"><span class="legend-dot" style="background:${d.color}"></span>Dzień ${ROMAN_DAYS[d.dayNumber]} (${d.day.slice(8, 10)}.${d.day.slice(5, 7)})</span>`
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
      fullMap.flyTo([s.lat, s.lon], s.region === "rome" ? 15 : 8, { duration: 0.6 });
    }

    const card = document.getElementById("mapPostcard");
    const body = document.getElementById("mapPostcardBody");
    card.hidden = false;
    body.innerHTML = `
      ${cover ? `<img class="postcard-hero" src="${esc(cover.full)}" alt="${esc(s.title)}" data-jump-cinema-photo="${esc(cover.id)}" />` : ""}
      <div class="postcard-kicker">Punkt #${s.globalOrder} · Dzień ${ROMAN_DAYS[d.dayNumber]} · ${esc(s.timeRange)}</div>
      <h2 class="postcard-title">${esc(s.title)}</h2>
      <div class="postcard-district">${esc(s.district)} · ${photos.length} materiałów</div>
      <p class="postcard-desc">${esc(s.description)}</p>
      <div class="postcard-thumbs">
        ${photos
          .slice(0, 12)
          .map(
            (p) => `
          <button class="postcard-thumb" data-jump-cinema-photo="${esc(p.id)}" title="${esc(p.author)} · ${esc(p.timeLabel)}">
            <img src="${esc(p.thumb)}" alt="${esc(s.title)}" loading="lazy" />
          </button>`
          )
          .join("")}
      </div>
      ${cover ? `<button class="postcard-cta" data-jump-cinema-photo="${esc(cover.id)}">▶ Oglądaj w KINO (${photos.length})</button>` : ""}
    `;
  }

  /* ==================== VIEW 3: ARCHIVE (291 ITEMS) ==================== */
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

  function renderArchive() {
    const list = getFilteredPhotos(true);
    const metaEl = document.getElementById("archiveMeta");
    const gridEl = document.getElementById("archiveGrid");
    metaEl.textContent = `${list.length} z ${DATA.trip.totalMedia} materiałów · kliknij kadr, aby otworzyć w KINO`;

    if (!list.length) {
      gridEl.innerHTML = `<div style="grid-column:1/-1;padding:40px;text-align:center;color:var(--ink-muted);font-family:var(--font-mono);font-size:0.8rem;">Brak kadrów spełniających filtry.</div>`;
      return;
    }

    gridEl.innerHTML = list
      .map(
        (p) => `
      <button class="archive-tile" data-archive-photo="${esc(p.id)}" title="${esc(p.stopTitle)} · ${esc(p.author)} · ${esc(p.timeFullLabel)}">
        <img src="${esc(p.thumb)}" alt="${esc(p.stopTitle)}" loading="lazy" />
        <span class="archive-tile-author ${p.author.toLowerCase()}"></span>
        ${p.mediaType === "video" ? `<span class="archive-tile-vid">▶ 0:35</span>` : ""}
        <div class="archive-tile-ov">
          <span class="archive-tile-place">${esc(p.stopTitle)}</span>
          <span class="archive-tile-time">${esc(p.timeLabel)}</span>
        </div>
      </button>
    `
      )
      .join("");
  }

  function jumpToPhotoInCinema(photoId) {
    pauseCinema();
    state.mode = "all";
    lastCoords = null;
    buildPlaylist(photoId);
    setView("cinema");
    if (pipMap) {
      pipMap.invalidateSize(false);
      rebuildPipPins();
    }
    goToFrame(state.index, { animateMove: false });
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
      body.innerHTML = `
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
    if (!entry) return;
    const { photo: p, stop: s, dayObj: d } = entry;
    const gmaps = `https://www.google.com/maps?q=${p.lat},${p.lon}`;

    body.innerHTML = `
      <div>
        <div class="drawer-label">Punkt #${s.globalOrder} · Dzień ${ROMAN_DAYS[d.dayNumber]} · ${esc(p.dateLabel)} · ${esc(p.timeFullLabel)}</div>
        <h2 class="drawer-title">${esc(s.title)}</h2>
        <p class="drawer-text">${esc(s.description)}</p>
      </div>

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
  function setView(viewName) {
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
      setTimeout(() => {
        initPipMap();
        if (pipMap) pipMap.invalidateSize();
      }, 40);
    } else if (viewName === "map") {
      setTimeout(() => {
        initFullMap();
        if (fullMap) fullMap.invalidateSize();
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
    if (state.playlist.length) goToFrame(0, { animateMove: false });
    if (fullMap) renderFullMapLayers(true);
    if (state.view === "archive") renderArchive();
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
        if (pipMap) {
          pipMap.invalidateSize();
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
      const el = e.target.closest("[data-jump-cinema-photo]");
      if (!el) return;
      jumpToPhotoInCinema(el.dataset.jumpCinemaPhoto);
    });

    // Archive controls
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
    document.getElementById("archiveGrid").addEventListener("click", (e) => {
      const tile = e.target.closest("[data-archive-photo]");
      if (!tile) return;
      jumpToPhotoInCinema(tile.dataset.archivePhoto);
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
      const jump = e.target.closest("[data-drawer-jump-photo]");
      if (!jump) return;
      setDrawerOpen(false);
      jumpToPhotoInCinema(jump.dataset.drawerJumpPhoto);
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
        }
      }
    });
  }

  /* ==================== INIT ==================== */
  populateArchiveDropdown();
  buildPlaylist();
  initPipMap();
  bindEvents();
  if (state.playlist.length) {
    // Open on the iconic Piazza della Repubblica sunset or frame 0? Start chronologically at frame 0 (Wrocław snow!)
    goToFrame(0, { animateMove: false });
  }
})();
